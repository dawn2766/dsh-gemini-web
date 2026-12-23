/**
 * The Harness LLM adapter for a Gemini-Web site.
 *
 * An ordinary turn translates one StreamGenerate RPC to Harness chunks.
 * Replay summaries, recovery and private tool rounds can add requests.
 *
 * The adapter imports no `@deepseek-ai/*` package. A bundle installed from
 * GitHub resolves none of them, and the published copies are different module
 * instances than the running Host's, so the Harness `LlmAdapter` base class
 * cannot be extended and its `LlmError` cannot be constructed here. What the
 * runtime actually requires is the method set and a failure carrying an own
 * `code` and `failure` snapshot, which `GeminiWebError` provides.
 *
 * Three site properties shape the translation:
 *
 *   - The thinking panel arrives as a growing list of step titles seconds
 *     before any answer text, so it streams as one reasoning block while the
 *     answer streams as a separate text block.
 *   - There is no tool protocol. Tools are bridged by asking for one strict
 *     JSON envelope in the prompt head and parsing it back out of the answer.
 *   - A fallback reply can indicate either a dead thread or an oversized
 *     replay. It permits a bounded retry. Only failures attributed to a
 *     particular car affect the shared pool's cooldowns.
 *
 * @module dsh-gemini-web/adapter
 */

import { createHash } from 'node:crypto'
import { attachmentsOf, mergeAttachments, resolveAttachMediaCall, uploadAttachments } from './attachments.mjs'
import {
  IMAGE_TOKENS, assistantDigestOf, assistantMessageDigest, historyDigest, imagePricing,
  isDirectUserMessage, isEphemeralTimestamp, renderMessages, stepBoundary, systemPromptOf, textOf,
} from './context.mjs'
import { CODES, GeminiWebError, asFailure, raceSignal } from './failure.mjs'
import { INVALID_URL_TOKEN, extractInvalidUrlSnippets, latestDirectUserText } from './links.mjs'
import { AnswerStream, classifyCannedResponse } from './stream.mjs'
import { OutputCut, outputControl } from './output.mjs'
import { inspectToolReply } from './tools.mjs'
import {
  DOWNLOAD_CONCURRENCY, PRESENT_CALL_ID_PREFIX, buildPresentToolCall, formatMediaNote, isZhLocale,
  saveGeneratedMedia, workingDirectoryOf,
} from './media.mjs'
import { buildInner, defaultSiteClient, levelOf, modeOf, sleep } from './site.mjs'
import { capSummary, finalReplayPrompt, fitsSingleTurn, planReplay, summaryPrompt, wrapTag } from './replay.mjs'
import { SESSION_TTL_MS, carCooldownFor } from './session.mjs'
import { LARGE_REPLAY_APOLOGY_BYTES, RecoveryBudget, cannedFailure } from './recovery.mjs'

/** Model id prefix; the suffix is the site's own model name. */
const PREFIX = 'gemini-'

/** The models this adapter offers, keyed by suffix. */
const MODELS = {
  auto: { name: 'Gemini Auto', description: 'Automatic model choice.' },
  helium: { name: 'Gemini Helium', description: 'Faster answers, lighter reasoning.' },
  neon: { name: 'Gemini Neon', description: 'Deeper reasoning on harder questions.' },
}

export { LARGE_REPLAY_APOLOGY_BYTES }
export { restoreLocalLinks } from './links.mjs'

// Re-export the pure sizing helpers for existing callers and protocol tests.
export { MAX_REPLAY_IMAGE_LOOKBACK_TURNS } from './context.mjs'
export {
  MAX_AUX_REPLAY_CHUNKS, MAX_REPLAY_CHUNKS, MAX_REPLAY_ESCAPED_BYTES, MAX_REPLAY_PROMPT_BYTES,
  REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES, ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES,
  doubleEscapedBytes, splitReplayChunks, splitReplayEntriesTail, splitReplayTail, truncateToLimits,
} from './replay.mjs'

/** How many upstream turns one thread serves before history is replayed instead. */
const MAX_THREAD_TURNS = 200

/** Defaults for DSH's context and completion reservations. */
export const DEFAULT_CONTEXT_WINDOW = 400_000
export const DEFAULT_MAX_TOKENS = 128_000

/** Recover partial settings without reserving the entire window for output. */
export function modelLimits({ contextWindow, maxTokens }, defaults = {}) {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 2) contextWindow = defaults.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) maxTokens = defaults.maxTokens ?? DEFAULT_MAX_TOKENS
  if (maxTokens >= contextWindow) {
    maxTokens = Math.max(1, Math.min(DEFAULT_MAX_TOKENS, Math.floor(contextWindow * (DEFAULT_MAX_TOKENS / DEFAULT_CONTEXT_WINDOW))))
  }
  return { contextWindow, maxTokens }
}

/** Maximum content-filter respell retries per turn when multiple words are flagged. */
const MAX_MASK_RETRIES = 3

/** Maximum internal virtual-tool rounds executed inside a single `generate()` turn. */
const MAX_INTERNAL_TOOL_ROUNDS = 4

/**
 * Provider-private virtual tools exposed ONLY to Gemini-Web models.
 *
 * They are injected into Gemini-Web's prompt preamble and executed entirely
 * inside `GeminiWebAdapter.generate()`, so they never appear in DSH's global
 * tool registry, never pollute session history, and never affect other model
 * providers.
 */
const INTERNAL_TOOLS = [
  {
    name: 'attach_media',
    description: 'Attach local video, audio, or PDF files (max 100 MiB each) to this Gemini-Web turn so you can view, listen to, or read them directly. Use this for video, audio, or PDF files instead of read or read_image.',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          description: 'Local file paths (absolute or relative to the current working directory) of video, audio, or PDF files to attach.',
          items: { type: 'string' },
        },
      },
      required: ['paths'],
    },
  },
  {
    name: 'switch_car',
    description: 'Switch to another Gemini-Web account instance (car) and retry in a fresh upstream session. Call this immediately instead of apologizing when image, video, or music generation (or another request) fails due to quota limits, rate limits, or account/region/feature restrictions on the current car, or when the user asks to switch cars.',
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Short reason for switching (e.g. "image generation quota reached", "video generation limit", "music generation restricted").',
        },
        car_id: {
          type: 'string',
          description: 'Optional specific car id to switch to. Omit to automatically pick the best other available car.',
        },
      },
    },
  },
]

/** Compact reminder sent on threaded turns instead of repeating the full head. */
const THREADED_TOOLS_REMINDER = 'Client tool bridge is active: to run a declared tool locally, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} or brief user-facing prose followed by a trailing ```tool_calls fenced JSON block (escape backslashes/quotes/newlines in JSON strings). Stop immediately after the JSON or closing fence. The client runs the calls and supplies the result. Otherwise reply in prose.'

/**
 * Concise host-environment alignment sent once at the tail of `head` for non-auxiliary turns.
 *
 * Overrides Gemini-Web's built-in web-app assumptions (cloud sandbox, Canvas/web UI)
 * while preserving native image/video/audio generation.
 */
const HOST_ENVIRONMENT_NOTE = 'This session runs through a local client bridge on the user\'s machine. The user cannot see Gemini\'s web UI or Canvas, so do not refer to them. Attachments and deliverables pass through the client, which automatically saves and displays your native generated images, video, and audio locally.'

/** Client tool-bridge note, appended only when tools are actually declared in `<available_tools>`. */
const HOST_TOOL_BRIDGE_NOTE = 'Any tools declared in <available_tools> are executed by that client (not your built-in runtime), so they are intentionally absent from your native tool list. When you reply with ONLY a {"tool_calls":[...]} JSON object — or brief user-facing prose followed by a trailing ```tool_calls fenced JSON block — the client intercepts it, runs those calls locally under session permissions, and returns the real results; use them directly for local files, shell commands, and host actions.'

/** Independent Markdown link formatting rule for Gemini-Web's backslash stripping, aligned with DSH `<...>` link syntax. */
const MARKDOWN_LINK_NOTE = 'In Markdown file links, always use forward slashes (/) even for Windows paths (e.g., [file](<C:/Users/name/.dir/file>)) so backslashes before punctuation like \\. are not stripped.'

/** Escape rule shared by prose `[invalid URL]` retry prompts; client restores `\u002e` and `\u003a` before display. */
const PROSE_INVALID_URL_ESCAPE_RULE = 'Escape "." as \\u002e and ":" as \\u003a inside any IP, URL, domain, filename, or dotted identifier that could trigger the filter (e.g. http\\u003a//127\\u002e0\\u002e0\\u002e1\\u003a7897, config\\u002emd); the client restores them automatically. If "[invalid URL]" was intentional, keep it as-is.'

/** One-shot corrective prompt when the upstream URL filter corrupts prose output with `[invalid URL]`. */
function proseInvalidUrlRetryPrompt(deliveredTail = '', snippets = []) {
  const where = snippets.length > 0 ? ` Affected excerpt(s): ${snippets.map((s) => `"${s}"`).join('; ')}.` : ''
  if (deliveredTail.length === 0) {
    return `The upstream URL filter replaced a token in your previous response with "[invalid URL]".${where} Reply again with the complete answer directly without apologizing or mentioning this retry. ${PROSE_INVALID_URL_ESCAPE_RULE}`
  }
  return `The upstream URL filter replaced a token with "[invalid URL]" after the already-delivered text ending with:\n${wrapTag('delivered_tail', deliveredTail)}${where}\nContinue seamlessly right after that ending without repeating delivered text, apologizing, or mentioning this retry. ${PROSE_INVALID_URL_ESCAPE_RULE}`
}

/**
 * Reasoning efforts the named models accept.
 *
 * `auto` lets the site choose a model, and a thinking level on it was verified
 * to be accepted but ignored, so it declares none. `off` is absent on purpose:
 * the site's "no thinking" path is the same as asking for its fastest level.
 */
const EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
]

/** The suffix of a model id. */
function suffixOf(model) {
  return model.startsWith(PREFIX) ? model.slice(PREFIX.length) : model
}

/**
 * Legacy compatibility retry for terms named in a site rejection. Zero-width
 * separators change the literal input, including any matching code or paths.
 *
 * @param {string} text - the prompt to repair.
 * @param {Set<string>} words - words to respell.
 * @returns {string} the prompt with those words respelled.
 */
function maskWords(text, words) {
  let out = text
  for (const word of words) {
    const chars = [...word]
    if (chars.length < 2) continue
    const respelled = chars.join('\u200b')
    out = out.split(word).join(respelled)
  }
  return out
}

/**
 * The tools preamble.
 *
 * The site has no `tools` field, so describing a tool in the prompt and asking
 * for one strict envelope is the only way to make it callable. "ONLY" matters:
 * a model that wraps an ordinary answer in this JSON costs a whole turn.
 * @param {readonly { name: string, description?: string, parameters?: unknown }[] | undefined} tools - the offered tools.
 * @returns {string} the head text; empty when nothing is offered.
 */
function toolsPreamble(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const specs = tools.map((tool) => JSON.stringify({
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }))
  return [
    'You can call these tools:',
    ...specs,
    '',
    'When you need a tool, either reply with ONLY a JSON object in this exact shape:',
    '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    'or write a brief user-facing progress note first and put the JSON object in a trailing ```tool_calls fenced block at the very end (nothing after the closing ```):',
    '```tool_calls',
    '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    '```',
    'End your reply immediately after the JSON or closing fence. The client supplies the result. Omit end markers, simulated results and waiting messages.',
    'You may batch multiple independent calls in one tool_calls array. Escape backslashes as \\\\, double quotes as \\", and newlines as \\n inside JSON string values.',
    'If no tool is needed, answer normally in prose.',
  ].join('\n')
}

/** Build the prompt head with explicit XML boundaries: system_instructions first, then available_tools. */
function buildHead(tools, systemText, isAuxiliary) {
  const hasTools = Array.isArray(tools) && tools.length > 0
  const sysParts = []
  if (typeof systemText === 'string' && systemText !== '') sysParts.push(systemText)
  if (!isAuxiliary) {
    sysParts.push(HOST_ENVIRONMENT_NOTE)
    if (hasTools) sysParts.push(HOST_TOOL_BRIDGE_NOTE)
    sysParts.push(MARKDOWN_LINK_NOTE)
  }
  const parts = []
  if (sysParts.length > 0) parts.push(wrapTag('system_instructions', sysParts.join('\n\n')))
  const preamble = toolsPreamble(tools)
  if (preamble !== '') parts.push(wrapTag('available_tools', preamble))
  return parts.join('\n\n')
}

/** Format a threaded incremental prompt with explicit current_turn boundaries. */
function formatThreadedPrompt(body, hasTools) {
  const wrapped = wrapTag('current_turn', body)
  if (!hasTools) return wrapped
  return wrapped === '' ? THREADED_TOOLS_REMINDER : THREADED_TOOLS_REMINDER + '\n\n' + wrapped
}

function estimateTextTokens(text) {
  return Math.ceil(Buffer.byteLength(text) / 4)
}

function requireTextSummary(turn) {
  if (turn.pending || turn.jobAccepted) {
    throw new GeminiWebError('Gemini-Web returned a background job instead of a summary', CODES.MALFORMED)
  }
  if (turn.media?.length) {
    throw new GeminiWebError('Gemini-Web returned media for a text-only summary', CODES.UNSUPPORTED_CONTENT)
  }
}

/** Format adapter-internal virtual tool exchanges as individual transcript entries. */
function formatInternalExchangeEntries(exchanges, latestOnly) {
  const parts = []
  for (const entry of exchanges) {
    if (!latestOnly) {
      parts.push(`Assistant called ${entry.call.name} [${entry.call.id}](${entry.call.arguments})`)
    }
    const label = entry.isError ? 'Tool error from' : 'Tool result from'
    parts.push(`${label} ${entry.call.name} (${entry.call.id}):\n${entry.resultText}`)
  }
  return parts
}

/**
 * The adapter. It is a plain object with the method set the registry calls;
 * see the module note for why it cannot extend the published base class.
 */
export class GeminiWebAdapter {
  /**
   * @param {object} options - wiring.
   * @param {import('./session.mjs').SessionManager} options.sessions - the site session.
   * @param {() => Promise<{ language?: string } | undefined>} options.readAccount - the per-machine configuration.
   * @param {(ref: object) => Promise<{ data: Uint8Array, mediaType: string } | undefined>} options.readImage - attachment reader.
   */
  constructor(options) {
    this.options = options
    this.site = options.site ?? defaultSiteClient
    /** One upstream thread per DSH session, with a content key for legacy callers. */
    this.threads = new Map()
    /** Pending media summary notes keyed by synthetic `present` tool call id. */
    this.pendingMediaNotes = new Map()
    /** Mixed tool batches, keyed by session and matched to the external call ID on return. */
    this.pendingAttachments = new Map()
    /** End calls still bound to old settings when the account changes. */
    this.accountController = new AbortController()
    /** Number of concurrent turns in flight, so background refresh waits for idle. */
    this.activeTurns = 0
  }

  /**
   * @param {string} provider - the registered route.
   * @returns {{ id: string, name: string }} the route metadata.
   */
  providerInfo(provider) {
    return { id: provider, name: 'Gemini-Web' }
  }

  /**
   * The retry policy this route asks for.
   *
   * Keep the Harness default of five retries for transient service or
   * network failures. A normal attempt already includes car recovery.
   * Empty answers and broken envelopes have their own local recovery and
   * must not restart the whole step on exhaustion. DSH routes by code.
   *
   * The backoff fields are **flat**, matching what the registry's own
   * `resolveRetryPolicy()` returns: it validates the nested `backoff` object a
   * config file carries, then spreads it into this shape. A route's value skips
   * that resolution, so returning a nested `backoff` here left the retry loop
   * reading `initialDelayMs` off the top level, computing `NaN` as the delay, and
   * failing the turn on a durable event that held a non-JSON number.
   * @param {string} _provider - the registered route.
   * @returns {object} the resolved policy.
   */
  providerRetryPolicy(_provider) {
    return {
      mode: 'normal',
      maxRetries: 5,
      retryableCodes: [CODES.RATE_LIMIT, CODES.SERVER, CODES.TIMEOUT, CODES.TRANSPORT],
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.2,
    }
  }

  /** Synchronous per-occurrence estimates for DSH's context meter and spill policy. */
  imageRequestPricing(_provider, _model) {
    return imagePricing
  }

  /**
   * The image projection this route sends: unchanged.
   *
   * The attachment store supplies normalized bytes. No additional resize is requested.
   * @param {string} _provider - the registered route.
   * @param {string} _model - the exact model id.
   * @param {{ width: number, height: number, bytes: number }} image - normalized image reference.
   * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }} the target.
   */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  /**
   * @param {string} provider - the registered route.
   * @returns {Promise<object[]>} the offered models, in selector order.
   */
  async listModels(provider) {
    return Object.entries(MODELS).map(([suffix, model]) => ({
      provider,
      id: `${PREFIX}${suffix}`,
      name: model.name,
      description: model.description,
      inputModalities: ['text', 'image'],
    }))
  }

  /**
   * @param {string} provider - the registered route.
   * @param {string} model - the model id.
   * @returns {Promise<object>} the exact model metadata.
   */
  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted()
    const suffix = suffixOf(model)
    if (!Object.hasOwn(MODELS, suffix)) throw new GeminiWebError(`Gemini-Web has no model "${model}"`, CODES.UNKNOWN_MODEL)
    const declared = MODELS[suffix]
    const account = (await raceSignal(this.options.readAccount?.(), signal)) ?? {}
    signal?.throwIfAborted()
    const { contextWindow, maxTokens } = modelLimits(account)
    return {
      provider,
      id: model,
      name: declared.name,
      description: declared.description,
      inputModalities: ['text', 'image'],
      context: { contextWindow },
      defaultMaxTokens: maxTokens,
      // `auto` lets the site pick the model, which ignores a thinking level.
      ...suffix === 'auto' ? {} : { reasoning: { efforts: EFFORTS, defaultEffort: 'high' } },
    }
  }

  /**
   * @param {string} provider - the registered route.
   * @param {string} model - the model id.
   * @returns {Promise<{ model: object, stream: (options: object) => AsyncIterable<object> }>} the bound call.
   */
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.generate({ ...options, provider, model }) }
  }

  /** Standard LlmAdapter stream entry point. */
  stream(options) {
    return this.generate(options)
  }

  /** Forget every upstream conversation; a rebuilt session invalidates all of them. */
  clearThreads() {
    this.threads.clear()
  }

  /** A different account must not inherit an old turn, local file batch or media note. */
  clearAccountState() {
    this.accountController.abort(new GeminiWebError('Gemini-Web account changed', CODES.ABORTED))
    this.accountController = new AbortController()
    this.clearThreads()
    this.pendingAttachments.clear()
    this.pendingMediaNotes.clear()
  }

  /**
   * One turn, translated into stream chunks as the site produces it.
   * @param {object} options - the Harness request.
   * @returns {AsyncGenerator<object>} chunks.
   */
  async * generate(options) {
    const { signal } = options
    const suffix = suffixOf(options.model)
    if (!Object.hasOwn(MODELS, suffix)) {
      throw new GeminiWebError(`Gemini-Web has no model "${options.model}"`, CODES.UNKNOWN_MODEL)
    }
    const turnController = new AbortController()
    const turnSignal = AbortSignal.any([turnController.signal, this.accountController.signal, ...(signal ? [signal] : [])])
    this.activeTurns++
    try {
      turnSignal.throwIfAborted()
      yield* this.generateTurn(options, suffix, turnSignal)
    } catch (error) {
      if (!turnSignal.aborted) throw error
      throw new GeminiWebError(turnSignal.reason?.message ?? 'The operation was aborted.', CODES.ABORTED, { cause: error })
    } finally {
      turnController.abort()
      this.activeTurns--
      this.options.sessions.warm(this.activeTurns === 0)
    }
  }

  async * generateTurn(options, suffix, turnSignal) {
    const mode = modeOf(suffix)
    const level = levelOf(options.reasoningEffort)
    const account = (await raceSignal(this.options.readAccount(), turnSignal)) ?? {}
    turnSignal.throwIfAborted()
    const language = account.language ?? 'zh-CN'
    const isAuxiliary = typeof options.purpose === 'string' && options.purpose.length > 0
    const isCompaction = options.purpose === 'compaction'
    const maxTokens = Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0
      ? options.maxTokens : modelLimits(account).maxTokens
    const summaryBudget = isCompaction && options.maxTokens !== undefined ? maxTokens : undefined
    // DSH passes its schemas to compaction for native prefix caching only.
    // Here they would add conflicting instructions and spend the summary budget.
    const callerTools = !isCompaction && Array.isArray(options.tools) ? options.tools : []
    const internalTools = !isAuxiliary && callerTools.length > 0
      ? INTERNAL_TOOLS.filter((tool) => !callerTools.some((offered) => offered?.name === tool.name))
      : []
    const internalToolNames = new Set(internalTools.map((tool) => tool.name))
    const offeredTools = internalTools.length > 0 ? [...callerTools, ...internalTools] : callerTools
    const hasTools = offeredTools.length > 0
    const systemText = systemPromptOf(options)
    const head = buildHead(offeredTools, summaryBudget
      ? [systemText, `Keep the checkpoint under ${summaryBudget} tokens. Return text only.`].filter(Boolean).join('\n\n')
      : systemText, isAuxiliary)
    const headHash = createHash('sha256').update(options.model).update('\0').update(head).digest('hex').slice(0, 32)
    const key = this.threadKey(options.messages, options.sessionId)
    const fresh = options.messages.slice(stepBoundary(options.messages) + 1)
    const presentResults = fresh.filter(m => !isEphemeralTimestamp(m) && m.role !== 'developer' && m.role !== 'system')
    if (
      !isAuxiliary && presentResults.length > 0
      && presentResults.every((m) => m.role === 'tool' && typeof m.toolCallId === 'string' && m.toolCallId.startsWith(PRESENT_CALL_ID_PREFIX))
    ) {
      const notes = presentResults
        .map(m => this.pendingMediaNotes.get(m.toolCallId))
        .filter((note) => typeof note === 'string' && note.length > 0)
      const isZh = isZhLocale(language)
      if (presentResults.some(result => result.isError)) {
        notes.push(isZh ? '媒体展示失败，请查看工具返回的错误。' : 'Media presentation failed. Check the tool result for details.')
      }
      const summary = notes.join('\n\n') || (isZh ? '已保存并展示生成的媒体文件。' : 'Saved and presented the generated media files.')
      turnSignal.throwIfAborted()
      yield { type: 'block-start', index: 0, blockType: 'text' }
      turnSignal.throwIfAborted()
      yield { type: 'text-delta', index: 0, text: summary }
      turnSignal.throwIfAborted()
      yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
      turnSignal.throwIfAborted()
      for (const result of presentResults) this.pendingMediaNotes.delete(result.toolCallId)
      // Preserve the image-editing thread only if the presented result belongs to it.
      const prev = this.threads.get(key)
      if (prev && this.threadOf(key, headHash, options.messages, options.provider, undefined, undefined, options.model)) {
        prev.inputDigest = historyDigest(options.messages)
        prev.assistantDigest = assistantDigestOf(summary)
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const directories = new Map()
    const resolvedCwd = workingDirectoryOf(systemText, options.messages, this.options.mediaDir, directories)
    let session = await this.options.sessions.ensure(turnSignal)
    turnSignal.throwIfAborted()
    let thread = isAuxiliary ? undefined : this.threadOf(key, headHash, options.messages, options.provider, session.carId, session.epoch, options.model)
    const originalThread = this.threads.get(key)
    let threaded = thread !== undefined
    let attachmentsFullReplay = !threaded
    let mixedSwitched = false
    // Keep a batch until its matching result succeeds. A rewind or foreign step
    // must not receive files that were loaded for an abandoned tool call.
    const pendingBatch = isAuxiliary ? undefined : this.pendingAttachments.get(key)
    const queued = pendingBatch && fresh.some(m => m.role === 'tool' && pendingBatch.callIds.includes(m.toolCallId))
      ? pendingBatch : undefined
    if (pendingBatch && !queued) this.pendingAttachments.delete(key)
    let turnAttachedFiles = []
    let nextBatch
    const attachmentOptions = {
      directories,
      missingAttachments: new Set(),
      readImage: this.options.readImage,
      readFile: this.options.readFile,
      imageHostPath: this.options.imageHostPath,
      fileHostPath: this.options.fileHostPath,
      mapHostPath: this.options.mapHostPath,
      readLocalFile: this.options.readLocalFile,
      cwd: resolvedCwd.isWorkspace ? resolvedCwd.cwd : undefined,
      log: this.options.log,
    }
    const collectAttachments = async () => mergeAttachments(
      await attachmentsOf(options.messages, threaded, attachmentOptions, turnSignal),
      turnAttachedFiles,
    )
    let images
    let uploaded = []
    let uploadedFor
    let lastPromptBytes = 0
    let lastUsage
    let lastCompacted = false
    /** History of adapter-internal virtual tool exchanges during this `generate()` call. */
    const internalExchanges = []
    const attach = async (call, cwd) => {
      const { files, isError, text } = await resolveAttachMediaCall(call, { ...attachmentOptions, cwd, signal: turnSignal })
      turnAttachedFiles = mergeAttachments(turnAttachedFiles, files)
      return { exchange: { call, cwd, isError, resultText: text }, files }
    }
    /** Threaded follow-up prompt produced by the immediately preceding internal tool round. */
    let pendingThreadedPrompt
    /** In-flight media downloads started as soon as StreamGenerate emits a media frame. */
    let prefetchedMedia = new Map()
    /** Per-attempt abort controller so retries cancel stale prefetch downloads. */
    let attemptController

    /** Chunks the running turn pushes; the loop below drains them. */
    const pending = []
    /** @type {(() => void) | undefined} */
    let notify
    let failure
    let result
    let settled = false

    const userText = latestDirectUserText(options.messages)
    const allowInvalidUrlToken = userText.includes(INVALID_URL_TOKEN)
    let proseInvalidUrlRetried = false
    /** Original turn + undelivered tail saved before a prose `[invalid URL]` retry for fail-safe fallback. */
    let proseRetryFallback
    /** Per-turn cache of filesystem existence checks for link restoration. */
    const linkExistsCache = new Map()
    const linkOptsFor = (prefix = '') => ({
      base: session?.base,
      cwd: resolvedCwd.isWorkspace ? resolvedCwd.cwd : undefined,
      existsCache: linkExistsCache,
      prefix,
    })
    const push = (chunk) => {
      pending.push(chunk)
      const wake = notify
      notify = undefined
      wake?.()
    }

    const stream = new AnswerStream(push, { hasTools, allowInvalidUrlToken, linkOptions: linkOptsFor })
    let responseCookies, controlOutput
    const onGrow = (update, cookies, cookieUpdates) => {
      turnSignal.throwIfAborted()
      if (cookieUpdates) responseCookies = { cookies, cookieUpdates }
      if (isCompaction) requireTextSummary(update)
      const text = controlOutput(update.text)
      // Start downloading generated media as soon as its frame arrives so
      // network transfer overlaps with the remainder of StreamGenerate.
      if (Array.isArray(update.media) && update.media.length > 0 && typeof this.site.downloadMedia === 'function') {
        const dlSignal = attemptController === undefined ? turnSignal : AbortSignal.any([turnSignal, attemptController.signal])
        const downloadSession = cookies ? { ...session, cookies } : session
        for (const item of update.media) {
          if (prefetchedMedia.size >= DOWNLOAD_CONCURRENCY) break
          if (prefetchedMedia.has(item.url)) continue
          const pendingDownload = Promise.resolve().then(() => this.site.downloadMedia(downloadSession, item, dlSignal))
          pendingDownload.catch(() => {})
          prefetchedMedia.set(item.url, pendingDownload)
        }
      }
      stream.grow(text === update.text ? update : { ...update, text })
    }

    /** Request-scoped car avoidance so transient switches never poison global cooldown. */
    const avoidCarIds = new Set()
    const budget = new RecoveryBudget(this.options.sessions)
    /** Words the content filter objected to, respelled for the next attempt. */
    const masked = new Set()
    // A replay plan is local to this step. Transport retries and car switches
    // can resume completed summaries, but changed inputs require a new plan.
    let replayPlan, previousPlan, pendingCorrection
    const invalidateReplay = () => {
      if (replayPlan?.next) previousPlan = replayPlan
      replayPlan = undefined
    }
    const applyMask = text => masked.size === 0 ? text : maskWords(text, masked)
    const refreshCookies = ({ cookies, cookieUpdates }) => {
      if (!Array.isArray(cookies) || !cookies.length) return
      const merged = this.options.sessions.updateCookies?.(session.carId, cookieUpdates ?? cookies, session.epoch)
      session = { ...session, cookies: Array.isArray(merged) ? merged : cookies }
    }
    const render = () => {
      const content = renderMessages(options.messages, threaded, attachmentOptions)
      content.currentEntries.push(...formatInternalExchangeEntries(internalExchanges, threaded))
      if (!threaded && pendingCorrection) {
        // A replacement conversation never saw the failed batch. Keep its
        // valid siblings and the correction together, without executing it.
        content.currentEntries.push(`Assistant draft (no calls executed):\n${pendingCorrection.draft}`, pendingCorrection.instruction)
      }
      return content
    }
    const preparePrompt = async () => {
      lastCompacted = false
      if (threaded) {
        const incremental = applyMask(pendingThreadedPrompt ?? formatThreadedPrompt(render().currentEntries.join('\n\n'), hasTools))
        if (fitsSingleTurn(incremental)) return incremental
        // A single large tool result can itself exceed the site limit. Replay it
        // through the same bounded planner instead of asking DSH to prune it again.
        resetThread()
      }
      if (!replayPlan) {
        const content = render()
        if (masked.size) {
          content.historyEntries = content.historyEntries.map(applyMask)
          content.currentEntries = content.currentEntries.map(applyMask)
        }
        // DSH appends a separate user directive after the region to compact.
        // A legacy caller can also supply just one huge body with no directive.
        const preserveLast = isCompaction && options.messages.at(-1)?.role === 'user'
          && content.historyEntries.length + content.currentEntries.length > 1
        replayPlan = planReplay(applyMask(head), content, { isAuxiliary, hasTools, preserveLast, latestRequest: applyMask(userText) })
        // Each summary prompt includes its index and the total chunk count.
        // Only identical completed excerpts with the same count can resume.
        if (previousPlan && replayPlan.chunks?.length === previousPlan.chunks.length
          && previousPlan.chunks.slice(0, previousPlan.next).every((chunk, i) => chunk === replayPlan.chunks[i])) {
          replayPlan.summary = previousPlan.summary
          replayPlan.next = previousPlan.next
        }
        previousPlan = undefined
      }
      if (replayPlan.prompt !== undefined) return replayPlan.prompt
      lastCompacted = true
      const sumLevel = suffix === 'auto' ? undefined : levelOf('low')
      while (replayPlan.next < replayPlan.chunks.length) {
        const prompt = summaryPrompt(replayPlan)
        const turn = await this.site.streamTurn(session, {
          inner: buildInner(prompt, undefined, { mode, level: sumLevel, language }),
          mode, level: sumLevel, language,
        }, undefined, turnSignal, { pollTimeoutMs: 0 }) // Background media cannot yield a usable summary.
        turnSignal.throwIfAborted()
        refreshCookies(turn)
        requireTextSummary(turn)
        const summary = (turn.text ?? '').trim()
        const label = `Rolling compaction summary (${replayPlan.next + 1}/${replayPlan.chunks.length})`
        if (!summary) throw new GeminiWebError(`${label} returned empty text`, CODES.CONTEXT_WINDOW_EXCEEDED)
        const canned = classifyCannedResponse(summary)
        if (canned) {
          await switchForCanned(canned, summary, true, Buffer.byteLength(prompt))
          continue
        }
        replayPlan.summary = capSummary(summary)
        replayPlan.next++
      }
      return finalReplayPrompt(replayPlan, masked.size ? capSummary(applyMask(replayPlan.summary)) : replayPlan.summary)
    }

    /** Run the payload against the current session and thread. */
    const turnOnce = async () => {
      attemptController?.abort()
      attemptController = new AbortController()
      prefetchedMedia = new Map()
      responseCookies = undefined
      stream.beginAttempt()
      let finalPrompt = await preparePrompt()
      // Validate the plan and finish any summaries before reading local bytes.
      // A missing attachment changes only its marker. Recheck both budgets in
      // that case, including when a larger marker forces a full replay.
      while (images === undefined) {
        const missing = attachmentOptions.missingAttachments
        const hadMissing = missing.size > 0
        missing.clear()
        images = await collectAttachments()
        attachmentsFullReplay = !threaded
        if (hadMissing || missing.size) {
          invalidateReplay()
          finalPrompt = await preparePrompt()
        }
      }
      lastPromptBytes = Buffer.byteLength(finalPrompt)
      if (uploadedFor !== session) {
        uploaded = await uploadAttachments(this.site, session, images, turnSignal)
        uploadedFor = session
      }
      turnSignal.throwIfAborted()
      const inner = buildInner(finalPrompt, threaded ? thread : undefined, {
        mode, level, language, images: uploaded.length ? uploaded : undefined,
      })
      controlOutput = outputControl(maxTokens, options.stop, hasTools, stream.committed)
      let turn
      try {
        turn = await this.site.streamTurn(session, { inner, mode, level, language }, onGrow, turnSignal)
        if (isCompaction) requireTextSummary(turn)
        controlOutput(turn.text, true)
      } catch (error) {
        if (!(error instanceof OutputCut)) throw error
        attemptController.abort()
        turn = { ...error.turn, ...(turn?.cookies ? { cookies: turn.cookies, cookieUpdates: turn.cookieUpdates } : responseCookies) }
      }
      // Only the final conversation survives. Stateless summaries have their
      // own inputs, which are never present on the returned conversation ID.
      const inputTokens = Math.ceil(lastPromptBytes / 4) + images.filter(image => image.mediaType?.startsWith('image/')).length * IMAGE_TOKENS
      const cacheReadTokens = thread?.contextTokens ?? 0
      lastUsage = {
        inputTokens, cacheReadTokens, turns: (thread?.turns ?? 0) + 1,
        contextTokens: cacheReadTokens + inputTokens + estimateTextTokens(turn.text),
      }
      return turn
    }

    /** Drop only this conversation's upstream thread and replay on the same car. */
    const resetThread = () => {
      if (!isAuxiliary && originalThread && this.threads.get(key) === originalThread) this.threads.delete(key)
      thread = undefined
      threaded = false
      pendingThreadedPrompt = undefined
      stream.decodeEscapes = false
      uploadedFor = undefined
      if (!attachmentsFullReplay) images = undefined
    }

    /** Advance into a threaded follow-up turn with only the new attachments. */
    const continueThreaded = (turn, prompt, nextImages = []) => {
      thread = { conv: turn.conv, resp: turn.resp, contextTokens: lastUsage.contextTokens, turns: lastUsage.turns }
      threaded = true
      pendingThreadedPrompt = prompt
      images = nextImages
      attachmentsFullReplay = false
      uploadedFor = undefined
    }

    /** Rebuild on a different car, keeping automatic and manual switches on the same path. */
    const switchCar = async (reason, ttlMs = 0, explicit = false) => {
      const prevSession = session
      if (session?.carId !== undefined) avoidCarIds.add(session.carId)
      const dropped = this.options.sessions.invalidate(reason, session)
      if (dropped !== false && ttlMs > 0) this.options.sessions.discardCar?.(session.carId, ttlMs)
      resetThread()
      try {
        session = dropped === false
          ? await this.options.sessions.ensure(turnSignal)
          : await this.options.sessions.rebuild({ signal: turnSignal, avoidCarIds })
        turnSignal.throwIfAborted()
        return session
      } catch (error) {
        if (turnSignal.aborted) throw error
        // When no alternative is available, restore a healthy session and let
        // the caller surface the original failure.
        if (error?.poolExhausted === true) {
          if (ttlMs === 0 && dropped !== false) {
            const restored = this.options.sessions.restoreSession?.(prevSession)
            if (explicit && restored === false) {
              // A newer session won the race, or the old login expired. The
              // next private round needs a live session even on the same car.
              session = await this.options.sessions.ensure(turnSignal)
              return session
            }
          }
          return
        }
        throw error
      }
    }

    // Summary and final candidates share one alternative. A canned reply
    // provides no evidence for the server-error streak of a healthy car.
    const switchForCanned = async (kind, preview, large, bytes) => {
      if (budget.switchedCanned || !(await switchCar(`the car returned a canned ${kind}`))) {
        throw cannedFailure(kind, preview, large, bytes)
      }
      budget.switchedCanned = true
    }

    const run = async () => {
      // A mixed batch holds only the original request and directory. Read its
      // bytes once the matching external result arrives, never for a rewind.
      for (const exchange of queued?.exchanges ?? []) {
        internalExchanges.push(exchange.resultText !== undefined
          ? exchange : (await attach(exchange.call, exchange.cwd)).exchange)
      }
      let maskRetries = 0
      let internalRounds = 0
      let internalLimitWarned = false
      const corrections = new Set()
      const fallbackProseRetry = (reason) => {
        if (proseRetryFallback === undefined || stream.round.length > 0) return undefined
        this.options.log?.(`prose ${INVALID_URL_TOKEN} retry ${reason}; falling back to original response`)
        stream.decodeEscapes = false
        stream.overlap = false
        stream.beginAttempt()
        const { turn: origTurn, tail, usage } = proseRetryFallback
        lastUsage = usage
        proseRetryFallback = undefined
        return { ...origTurn, text: tail, restored: true }
      }
      // The current round can only be replayed before any of its answer text
      // is visible. A previous private exchange is already part of render().
      const nextTurn = async () => {
        for (;;) {
          let turn
          try {
            turn = await turnOnce()
            turnSignal.throwIfAborted()
          } catch (error) {
            if (turnSignal.aborted || stream.round || error?.jobAccepted || error?.code === CODES.UNSUPPORTED_CONTENT) throw error
            if (error?.code === CODES.TRANSPORT && !budget.retriedTransport) {
              budget.retriedTransport = true
              await sleep(Math.round(400 + Math.random() * 400), turnSignal)
              continue
            }
            const fallback = fallbackProseRetry(error?.message ?? 'failed')
            if (fallback) return fallback
            if (stream.committed && !internalExchanges.length && !pendingCorrection) throw error
            if (error?.code === CODES.CONTENT_REFUSED && maskRetries < MAX_MASK_RETRIES) {
              const newly = (error.refusedWords ?? []).filter(word => [...word].length >= 2 && !masked.has(word))
              if (newly.length) {
                maskRetries++
                for (const word of newly) masked.add(word)
                invalidateReplay()
                continue
              }
            }
            if (error && budget.takeThreadReset(threaded, error)) {
              resetThread()
              continue
            }
            if (error?.code === CODES.AUTH && !budget.reauthenticated) {
              budget.reauthenticated = true
              const dropped = this.options.sessions.invalidate('upstream rejected the held session', session, { dropAuth: true })
              session = dropped === false
                ? await this.options.sessions.ensure(turnSignal)
                : await this.options.sessions.rebuild({ signal: turnSignal })
              resetThread()
              continue
            }
            const ttl = budget.switchCooldown(error, session)
            if (ttl !== undefined && await switchCar(error.message, ttl)) continue
            throw error
          }
          refreshCookies(turn)
          if (turn.localFinish) return turn
          if (!turn.pending && !turn.jobAccepted && !stream.round && !turn.media?.length) {
            if (!turn.text.trim()) {
              const fallback = fallbackProseRetry('returned empty')
              if (fallback) return fallback
              if (budget.takeThreadReset(threaded)) {
                resetThread()
                continue
              }
              const empty = new GeminiWebError('Gemini-Web returned no content', CODES.EMPTY, { retryable: true })
              const ttl = budget.switchCooldown(empty, session)
              if (ttl !== undefined && await switchCar(empty.message, ttl)) continue
              throw empty
            }
            const kind = classifyCannedResponse(turn.text)
            if (kind) {
              const fallback = fallbackProseRetry(`returned canned ${kind}`)
              if (fallback) return fallback
              const large = !threaded && (lastCompacted || lastPromptBytes >= LARGE_REPLAY_APOLOGY_BYTES)
              const preview = turn.text.trim().slice(0, 80).replace(/\s+/g, ' ')
              this.options.log?.(`canned ${kind} on car ${session.carId ?? 'unknown'} (threaded=${threaded}, bytes=${lastPromptBytes}): ${preview}`)
              // Resetting a stale thread spends the same-car retry. A large
              // replay skips that extra attempt and tries one other car.
              if (budget.takeThreadReset(threaded)) {
                budget.retriedCanned = true
                resetThread()
                continue
              }
              if (!large && !budget.retriedCanned) {
                budget.retriedCanned = true
                continue
              }
              await switchForCanned(kind, preview, large, lastPromptBytes)
              continue
            }
          }
          budget.succeeded(session)
          return turn
        }
      }

      // Only settled, usable answers reach tool inspection. A URL fallback is
      // already projected, so a second correction cannot reinterpret it.
      for (;;) {
        const turn = await nextTurn()
        if (turn.localFinish || turn.restored || turn.pending || turn.jobAccepted) return turn
        const hasMedia = turn.media?.length > 0
        const { calls: turnCalls, fence, correction } = inspectToolReply(turn, offeredTools, {
          userText, linkOptions: linkOptsFor(), corrections, log: this.options.log,
        })
        // A URL repair may choose a tool. Once that happens, a later failure
        // must never restore an old draft or its pre-switch conversation IDs.
        if (turnCalls || correction) proseRetryFallback = undefined
        const commitFenceProse = (paragraph = false) => stream.commit(stream.beforeTool(turn.text, fence), paragraph)
        if (correction) {
          commitFenceProse()
          pendingCorrection = { draft: turn.text, instruction: correction }
          invalidateReplay()
          continueThreaded(turn, wrapTag('current_turn', correction))
          continue
        }
        pendingCorrection = undefined
        if (
          !hasMedia
          && turnCalls === undefined
          && !proseInvalidUrlRetried
          && !allowInvalidUrlToken
          && turn.conv
          && turn.resp
          && turn.text.includes(INVALID_URL_TOKEN)
        ) {
          const restored = stream.restore(turn.text)
          if (restored.includes(INVALID_URL_TOKEN)) {
            proseInvalidUrlRetried = true
            stream.decodeEscapes = true
            stream.holdInvalidUrl = false
            proseRetryFallback = { turn, tail: restored.slice(stream.round.length), usage: lastUsage }
            stream.commit(stream.round)
            this.options.log?.(`retrying prose corrupted by upstream ${INVALID_URL_TOKEN} once${stream.committed.length > 0 ? ' (continuation)' : ''}`)
            continueThreaded(turn, wrapTag('current_turn', proseInvalidUrlRetryPrompt(stream.committed.slice(-160), extractInvalidUrlSnippets(restored))))
            continue
          }
        }
        const internalCalls = turnCalls?.filter(call => internalToolNames.has(call.name))
        if (!internalCalls?.length) return { ...turn, calls: turnCalls, fence }
        const externalCalls = turnCalls.filter((call) => !internalToolNames.has(call.name))
        if (internalRounds >= MAX_INTERNAL_TOOL_ROUNDS) {
          if (internalLimitWarned && !externalCalls.length) {
            throw new GeminiWebError('internal tool call limit exceeded for this turn', CODES.UNKNOWN, { retryable: false })
          }
          internalLimitWarned = true
          const limitExchanges = internalCalls.map((call) => ({
            call,
            isError: true,
            resultText: 'Internal tool call limit reached for this turn. Answer the user directly without calling attach_media or switch_car.',
          }))
          if (externalCalls.length > 0) {
            nextBatch = { callIds: externalCalls.map(call => call.id), exchanges: limitExchanges }
            return { ...turn, calls: externalCalls, fence }
          }
          internalExchanges.push(...limitExchanges)
          invalidateReplay()
          if (turn.conv && turn.resp) {
            continueThreaded(turn, formatThreadedPrompt(formatInternalExchangeEntries(limitExchanges, true).join('\n\n'), true))
          } else {
            resetThread()
            images = undefined
          }
          commitFenceProse(true)
          stream.beginRound()
          continue
        }
        internalRounds++
        // Make the complete progress paragraph visible before a potentially
        // slow file read or car change. Mixed replies are finalized below.
        if (!externalCalls.length) commitFenceProse(true)
        const roundExchanges = []
        const newFiles = []
        let restart = false
        for (const call of internalCalls) {
          if (call.name === 'attach_media') {
            if (externalCalls.length > 0) {
              roundExchanges.push({ call, cwd: attachmentOptions.cwd })
              continue
            }
            const { exchange, files } = await attach(call, attachmentOptions.cwd)
            newFiles.push(...files)
            roundExchanges.push(exchange)
          } else if (call.name === 'switch_car') {
            const outcome = await budget.switchForTool(call, session, turnSignal, switchCar)
            session = outcome.session
            restart ||= outcome.restart
            roundExchanges.push(outcome.exchange)
          }
        }
        turnSignal.throwIfAborted()
        if (restart) resetThread()
        if (externalCalls.length > 0) {
          nextBatch = {
            callIds: externalCalls.map(call => call.id),
            exchanges: restart
              ? [...internalExchanges.map(item => item.call.name === 'attach_media' && !item.isError
                ? { call: item.call, cwd: item.cwd } : item), ...roundExchanges]
              : roundExchanges,
          }
          mixedSwitched = restart
          return { ...turn, calls: externalCalls, fence }
        }
        internalExchanges.push(...roundExchanges)
        if (restart) {
          if (newFiles.length > 0) images = undefined
        } else if (turn.conv && turn.resp) {
          continueThreaded(turn, formatThreadedPrompt(formatInternalExchangeEntries(roundExchanges, true).join('\n\n'), true), newFiles)
        } else {
          resetThread()
          images = undefined
        }
        stream.beginRound()
        stream.decodeEscapes = false
        budget.beginRound()
        corrections.clear()
        invalidateReplay()
      }
    }

    const task = raceSignal(run(), turnSignal)
    task.then(turn => { result = turn }, error => { failure = asFailure(error, CODES.SERVER) }).finally(() => {
      settled = true
      const wake = notify
      notify = undefined
      wake?.()
    })

    // Drain what the running turn pushes.
    for (;;) {
      for (const event of pending) {
        turnSignal.throwIfAborted()
        yield event
      }
      pending.length = 0
      if (settled) break
      await new Promise(resolve => { notify = resolve })
    }
    turnSignal.throwIfAborted()
    if (failure !== undefined) {
      // Only auth or strict-allowlist car failures drop/cool the held session.
      if (failure.code === CODES.AUTH) {
        this.options.sessions.invalidate(failure.message, session, { dropAuth: true })
      } else {
        const ttl = carCooldownFor(failure.code, failure.upstreamCode, { carScoped: failure.carScoped })
        if (ttl > 0) {
          // Fence discardCar behind invalidate so an already-replaced session never overwrites a car's TTL.
          const dropped = this.options.sessions.invalidate(failure.message, session)
          if (dropped !== false) {
            this.options.sessions.discardCar?.(session.carId, ttl)
          }
        }
      }
      // DSH retains failure.code, but not our retryable flag. Both its retry
      // plugin and overflow compaction can repeat an entire failed step.
      if ((stream.committed || stream.round) && (failure.code === CODES.CONTEXT_WINDOW_EXCEEDED
        || this.providerRetryPolicy(options.provider).retryableCodes.includes(failure.code))) {
        throw new GeminiWebError(`Response interrupted after partial output (${failure.code}): ${failure.message}`,
          CODES.STREAM_CLOSED, { cause: failure, upstreamCode: failure.upstreamCode })
      }
      throw failure
    }

    const { calls, fence } = result
    const tail = calls ? stream.beforeTool(result.text, fence) : result.restored ? result.text : stream.restore(result.text)
    let answer = stream.committed + tail
    let presentCall, presentNote
    if (!calls && result.media?.length) {
      const { saved, failed } = await saveGeneratedMedia({
        site: this.site,
        session,
        items: result.media,
        cwd: resolvedCwd.cwd,
        isWorkspace: resolvedCwd.isWorkspace,
        fs: resolvedCwd.isWorkspace ? this.options.workspaceFs?.() : undefined,
        signal: turnSignal,
        log: this.options.log,
        prefetched: prefetchedMedia,
      })
      turnSignal.throwIfAborted()
      const mediaNote = formatMediaNote(saved, failed, language)
      presentCall = buildPresentToolCall(saved, callerTools, language)
      if (presentCall !== undefined) {
        presentNote = mediaNote
      } else if (mediaNote.length > 0) {
        if (answer.length === 0) {
          answer = mediaNote
        } else {
          const sep = answer.endsWith('\n\n') ? '' : (answer.endsWith('\n') ? '\n' : '\n\n')
          answer = `${answer}${sep}${mediaNote}`
        }
      }
    }
    const emittedCalls = calls ?? (presentCall === undefined ? undefined : [presentCall])
    if (!answer && !emittedCalls && !result.localFinish) throw new GeminiWebError('Gemini-Web returned no content', CODES.EMPTY, { retryable: true })
    stream.close(answer, emittedCalls)
    for (const event of pending) {
      turnSignal.throwIfAborted()
      yield event
    }
    turnSignal.throwIfAborted()
    // The site exposes no confirmed hard output cap. A checkpoint that
    // overshoots the requested budget must not replace the original surface.
    const overBudget = summaryBudget !== undefined && estimateTextTokens(stream.text) > summaryBudget
    const reason = { kind: overBudget ? 'max-tokens' : result.localFinish ?? (emittedCalls ? 'tool-calls' : 'stop') }

    const reasoningTokens = estimateTextTokens(stream.reasoning)
    const outputTokens = estimateTextTokens(result.text.length >= answer.length ? result.text : answer) + reasoningTokens
    yield {
      type: 'usage',
      // DSH reserves totalTokens for authoritative counts. The site only
      // supplies text and thread IDs, so these fields are estimates.
      usage: {
        inputTokens: lastUsage.inputTokens,
        cacheReadTokens: lastUsage.cacheReadTokens,
        outputTokens,
        ...reasoningTokens > 0 ? { reasoningTokens } : {},
      },
    }
    turnSignal.throwIfAborted()
    if (presentNote) {
      this.pendingMediaNotes.set(presentCall.id, presentNote)
      while (this.pendingMediaNotes.size > 32) this.pendingMediaNotes.delete(this.pendingMediaNotes.keys().next().value)
    }
    // DSH may resubmit this step after lowering the output cap. Keep only the
    // deferred calls for the matching results, never the uploaded file bytes.
    if (queued && reason.kind !== 'max-tokens' && this.pendingAttachments.get(key) === queued) this.pendingAttachments.delete(key)
    if (nextBatch) {
      this.pendingAttachments.set(key, nextBatch)
      while (this.pendingAttachments.size > 32) this.pendingAttachments.delete(this.pendingAttachments.keys().next().value)
    }
    const currentEpoch = this.options.sessions.current?.epoch
    const sessionStillLive = !('current' in this.options.sessions) || session.epoch === undefined || currentEpoch === session.epoch
    if (!isAuxiliary && !mixedSwitched && sessionStillLive && result.conv && result.resp) {
      this.threads.delete(key)
      this.threads.set(key, {
        conv: result.conv,
        resp: result.resp,
        headDigest: headHash,
        carId: session.carId,
        sessionEpoch: session.epoch,
        inputDigest: historyDigest(options.messages),
        assistantDigest: assistantDigestOf(stream.text, emittedCalls ?? []),
        turns: lastUsage.turns,
        contextTokens: lastUsage.contextTokens,
        at: Date.now(),
      })
      this.pruneThreads()
    }
    yield { type: 'finish', reason }
  }

  /**
   * The key identifying one upstream conversation.
   *
   * Prefer the stable DSH session id. Legacy callers fall back to a digest of
   * the first direct user message and attachment. Validate the full prefix
   * and last answer separately before allowing any incremental use.
   * @param {readonly object[]} messages - the request history.
   * @returns {string} the conversation digest.
   */
  threadKey(messages, sessionId) {
    if (typeof sessionId === 'string' && sessionId.length > 0) return `session:${sessionId}`
    const first = messages.find(isDirectUserMessage)
      ?? messages.find((message) => message.role === 'user')
    const attachment = Array.isArray(first?.content)
      ? first.content.find((block) => block?.type === 'image' || block?.type === 'file')?.attachment?.attachmentId
      : undefined
    return createHash('sha256').update(`${textOf(first)}\u0000${attachment ?? ''}`).digest('hex').slice(0, 32)
  }

  /**
   * The thread to continue, when it is still valid for this exact head and
   * conversation prefix.
   *
   * A thread started under a different tools preamble, system prompt, car, or
   * diverged history (e.g. another provider answered an intervening turn, DSH
   * compacted or pruned the surface, or the chat was rewound) cannot be
   * continued incrementally: it is dropped so the full surface is replayed.
   * @param {string} key - the conversation key.
   * @param {string} headHash - digest of the model, system text and current tools.
   * @param {readonly object[]} [messages] - request history.
   * @param {string} [provider] - current provider route.
   * @param {string} [carId] - current car id.
   * @param {number} [sessionEpoch] - current session generation.
   * @param {string} [model] - routed model id.
   * @returns {object | undefined} the validated upstream conversation and its occupancy.
   */
  threadOf(key, headHash, messages, provider, carId, sessionEpoch, model) {
    const thread = this.threads.get(key)
    if (thread === undefined) return undefined
    if (
      thread.headDigest !== headHash
      || thread.turns >= MAX_THREAD_TURNS
      || Date.now() - thread.at > SESSION_TTL_MS
      || (carId !== undefined && thread.carId !== undefined && thread.carId !== carId)
      || (sessionEpoch !== undefined && thread.sessionEpoch !== undefined && thread.sessionEpoch !== sessionEpoch)
    ) {
      this.threads.delete(key)
      return undefined
    }
    if (Array.isArray(messages)) {
      if (thread.inputDigest !== undefined) {
        const lastAssistantIdx = stepBoundary(messages)
        const lastAssistant = messages[lastAssistantIdx]
        if (lastAssistant?.role !== 'assistant') {
          this.threads.delete(key)
          return undefined
        }
        if ((provider && lastAssistant.source?.provider && lastAssistant.source.provider !== provider)
          || (model && lastAssistant.source?.model && lastAssistant.source.model !== model)) {
          this.threads.delete(key)
          return undefined
        }
        if (historyDigest(messages, lastAssistantIdx) !== thread.inputDigest) {
          this.threads.delete(key)
          return undefined
        }
        if (thread.assistantDigest !== undefined && assistantMessageDigest(lastAssistant) !== thread.assistantDigest) {
          this.threads.delete(key)
          return undefined
        }
      }
    }
    return thread
  }

  /** Drop expired and oldest threads, keeping the map bounded. */
  pruneThreads() {
    const now = Date.now()
    for (const [key, thread] of this.threads) {
      if (now - thread.at > SESSION_TTL_MS) this.threads.delete(key)
    }
    while (this.threads.size > 200) this.threads.delete(this.threads.keys().next().value)
  }
}

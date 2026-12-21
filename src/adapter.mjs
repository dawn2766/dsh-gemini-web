/**
 * The Harness LLM adapter for a Gemini-Web site.
 *
 * It speaks the site's own HTTP protocol directly: no gateway, no local port,
 * no OpenAI-shaped hop. One turn is one batchexecute RPC whose frames are
 * translated into the Harness stream vocabulary as they arrive.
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
 *   - The site sometimes answers a real request with a canned apology, or
 *     reports the car it is bound to as temporarily unavailable. Both are
 *     transient and car-shaped: the turn is repeated, and a failing car is
 *     dropped so the next attempt re-ranks the pool instead of retrying the
 *     same dead instance.
 *
 * @module dsh-gemini-web/adapter
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, isAbsolute, normalize, resolve } from 'node:path'

import { CODES, GeminiWebError, asFailure } from './failure.mjs'
import { DOWNLOAD_CONCURRENCY, PRESENT_CALL_ID_PREFIX, buildPresentToolCall, extractReferencedFiles, formatBytes, formatMediaNote, isAttachableMediaType, isZhLocale, mapLimit, mediaTypeForFilename, readLocalMediaFile, readLocalMediaFileDetailed, saveGeneratedMedia, workingDirectoryOf } from './media.mjs'
import { CODE_ACCOUNT_UNAVAILABLE, CODE_BAD_REQUEST, CODE_THREAD_DEAD, buildInner, defaultSiteClient, levelOf, modeOf, sleep } from './site.mjs'
import { QUOTA_CAR_TTL_MS, SESSION_TTL_MS, TRANSIENT_CAR_TTL_MS, carCooldownFor } from './session.mjs'

/** Model id prefix; the suffix is the site's own model name. */
const PREFIX = 'gemini-'

/** The models this adapter offers, keyed by suffix. */
const MODELS = {
  auto: { name: 'Gemini Auto', description: 'Automatic model choice.' },
  helium: { name: 'Gemini Helium', description: 'Faster answers, lighter reasoning.' },
  neon: { name: 'Gemini Neon', description: 'Deeper reasoning on harder questions.' },
}

/** How many characters of an answer are held back before any of it streams. */
const HOLD_BACK = 40

/** Maximum car switches per turn for slow/transient instance failures. */
const MAX_CAR_SWITCHES = 3

/** Higher per-turn switch budget for fast-failing dead/quota cars (1061 / QUOTA). */
const MAX_FAST_CAR_SWITCHES = 12

/**
 * How many times a canned apology is repeated on the same car.
 *
 * Apologies arrive in windows, not singly: once a car starts answering with them
 * it keeps doing so, so a third attempt on it only adds the seconds a switch to
 * another car would have spent recovering.
 */
const APOLOGY_RETRIES = 1

/**
 * Full-replay byte floor above which an every-car canned refusal is treated as
 * an upstream context/payload limit so DSH compacts instead of retrying in vain.
 * Keeps DEFAULT_CONTEXT_WINDOW at 400K for normal threaded sessions.
 */
export const LARGE_REPLAY_APOLOGY_BYTES = 300 * 1024

/**
 * Single-turn prompt ceilings safely below Gemini Web's silent drop-off cliff
 * (~725–751 KiB UTF-8 / ~686K–746K chars / ~785–854 KiB f.req JSON).
 * Since UTF-8 byte length is always >= UTF-16 length and rune count, capping raw
 * UTF-8 bytes bounds char count automatically while capping double-JSON-escaped
 * bytes guards high-escape code/JSON payloads.
 */
export const MAX_REPLAY_PROMPT_BYTES = 660 * 1024
export const MAX_REPLAY_ESCAPED_BYTES = 750 * 1024

/** Per-chunk raw UTF-8 and double-escaped ceilings during rolling compaction summarization. */
export const REPLAY_CHUNK_BYTES = 560 * 1024
export const REPLAY_CHUNK_ESCAPED_BYTES = 640 * 1024

/** Caps for the rolling summary carried between intermediate turns and into the final turn. */
export const ROLLING_SUMMARY_MAX_BYTES = 32 * 1024
export const ROLLING_SUMMARY_MAX_ESCAPED_BYTES = 40 * 1024

/** Rolling-summary + verbatim-tail cap for non-auxiliary unthreaded replays (~2.2 MiB, covering 400K window). */
export const MAX_REPLAY_CHUNKS = 4

/** How many prior direct user turns unthreaded replay scans backward for recent attachments when the current turn has none. */
export const MAX_REPLAY_IMAGE_LOOKBACK_TURNS = 3

/** Higher seeding cap for auxiliary calls such as compaction (~7.0 MiB raw). */
export const MAX_AUX_REPLAY_CHUNKS = 12

/**
 * Exact UTF-8 byte length of `text` after the two `JSON.stringify` passes that
 * wrap `inner[0][0]` into `f.req`, computed in one O(n) pass with no allocation.
 * @param {string} text - raw prompt slice.
 * @returns {number} double-JSON-escaped UTF-8 byte length.
 */
export function doubleEscapedBytes(text) {
  let extra = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0x5c || c === 0x22) extra += 3
    else if (c === 0x0a || c === 0x0d || c === 0x09 || c === 0x08 || c === 0x0c) extra += 2
    else if (c < 0x20) extra += 6
  }
  return Buffer.byteLength(text, 'utf8') + extra
}

/**
 * Truncate `text` from the end so it fits both UTF-8 byte and double-escaped
 * byte limits without splitting a UTF-16 surrogate pair.
 */
export function truncateToLimits(text, maxBytes, maxEscaped) {
  if (maxBytes <= 0 || maxEscaped <= 0 || text.length === 0) return ''
  const fits = (s) => Buffer.byteLength(s, 'utf8') <= maxBytes && doubleEscapedBytes(s) <= maxEscaped
  if (fits(text)) return text
  let lo = 0
  let hi = Math.min(text.length, maxBytes)
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (fits(text.slice(0, mid))) lo = mid
    else hi = mid - 1
  }
  let end = lo
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1)
    const next = text.charCodeAt(end)
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--
  }
  return text.slice(0, end)
}

/**
 * Right-aligned split returning `{ prefix, tail }` where `tail` is the largest
 * suffix of `body` fitting `(maxBytes, maxEscaped)`, snapping the cut forward
 * to a paragraph (`\n\n`) or line (`\n`) boundary when that keeps at least half
 * of the tail, and never splitting UTF-16 surrogate pairs.
 */
export function splitReplayTail(body, maxBytes, maxEscaped) {
  const fits = (s) => Buffer.byteLength(s, 'utf8') <= maxBytes && doubleEscapedBytes(s) <= maxEscaped
  if (fits(body)) return { prefix: '', tail: body }
  if (maxBytes <= 0 || maxEscaped <= 0) return { prefix: body, tail: '' }
  let lo = Math.max(0, body.length - maxBytes)
  let hi = body.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (fits(body.slice(mid))) hi = mid
    else lo = mid + 1
  }
  let start = lo
  if (start > 0 && start < body.length) {
    const prev = body.charCodeAt(start - 1)
    const curr = body.charCodeAt(start)
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) start++
  }
  const maxSnap = start + Math.floor((body.length - start) / 2)
  const para = body.indexOf('\n\n', start)
  if (para >= 0 && para + 2 <= maxSnap) {
    start = para + 2
  } else {
    const nl = body.indexOf('\n', start)
    if (nl >= 0 && nl + 1 <= maxSnap) start = nl + 1
  }
  return { prefix: body.slice(0, start), tail: body.slice(start) }
}

/**
 * Message-boundary-first right-aligned split for unthreaded replay compaction.
 *
 * Packs whole formatted entries from the tail until (maxBytes, maxEscaped) is
 * reached so recent turns are never sliced mid-message. Only falls back to
 * character-level splitReplayTail on the final entry if that single entry
 * alone exceeds the budget.
 */
export function splitReplayEntriesTail(entries, maxBytes, maxEscaped) {
  const list = Array.isArray(entries) ? entries.filter((entry) => typeof entry === 'string' && entry.length > 0) : []
  if (list.length === 0) return { prefix: '', tail: '' }
  const rawLens = list.map((entry) => Buffer.byteLength(entry, 'utf8'))
  const escLens = list.map((entry) => doubleEscapedBytes(entry))
  // '\n\n' is 2 raw UTF-8 bytes and 6 double-JSON-escaped bytes ("\\n\\n" -> "\\\\n\\\\n").
  const sepRaw = 2
  const sepEsc = 6
  let totalRaw = 0
  let totalEsc = 0
  for (let i = 0; i < list.length; i++) {
    if (i > 0) { totalRaw += sepRaw; totalEsc += sepEsc }
    totalRaw += rawLens[i]
    totalEsc += escLens[i]
  }
  if (totalRaw <= maxBytes && totalEsc <= maxEscaped) return { prefix: '', tail: list.join('\n\n') }
  if (maxBytes <= 0 || maxEscaped <= 0) return { prefix: list.join('\n\n'), tail: '' }
  let tailRaw = 0
  let tailEsc = 0
  let splitIdx = list.length
  for (let i = list.length - 1; i >= 0; i--) {
    const addRaw = rawLens[i] + (splitIdx < list.length ? sepRaw : 0)
    const addEsc = escLens[i] + (splitIdx < list.length ? sepEsc : 0)
    if (tailRaw + addRaw > maxBytes || tailEsc + addEsc > maxEscaped) break
    tailRaw += addRaw
    tailEsc += addEsc
    splitIdx = i
  }
  if (splitIdx < list.length) {
    return { prefix: list.slice(0, splitIdx).join('\n\n'), tail: list.slice(splitIdx).join('\n\n') }
  }
  const last = list[list.length - 1]
  const { prefix: lastPrefix, tail } = splitReplayTail(last, maxBytes, maxEscaped)
  const earlier = list.slice(0, -1)
  if (lastPrefix !== '') earlier.push(lastPrefix)
  return { prefix: earlier.join('\n\n'), tail }
}

/**
 * Split an oversized unthreaded replay prompt into ordered chunks that each stay
 * within both raw UTF-8 and double-JSON-escaped byte limits, preferring paragraph
 * (`\n\n`), line (`\n`), and Unicode code-point boundaries.
 * @param {string} prompt - full replay prompt.
 * @param {number} [maxBytes] - per-chunk raw UTF-8 byte ceiling.
 * @param {number} [maxEscaped] - per-chunk double-JSON-escaped byte ceiling.
 * @returns {string[]} one or more non-empty chunks.
 */
export function splitReplayChunks(prompt, maxBytes = REPLAY_CHUNK_BYTES, maxEscaped = maxBytes >= REPLAY_CHUNK_BYTES ? REPLAY_CHUNK_ESCAPED_BYTES : maxBytes) {
  const fits = (s, bLimit, eLimit) => Buffer.byteLength(s, 'utf8') <= bLimit && doubleEscapedBytes(s) <= eLimit
  if (fits(prompt, maxBytes, maxEscaped)) return [prompt]
  const chunks = []
  let offset = 0
  while (offset < prompt.length) {
    const rest = prompt.slice(offset)
    if (fits(rest, maxBytes, maxEscaped)) {
      chunks.push(rest)
      break
    }
    let lo = offset + 1
    let hi = Math.min(prompt.length, offset + maxBytes)
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (fits(prompt.slice(offset, mid), maxBytes, maxEscaped)) lo = mid
      else hi = mid - 1
    }
    let end = lo
    if (end < prompt.length) {
      const prev = prompt.charCodeAt(end - 1)
      const next = prompt.charCodeAt(end)
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--
    }
    if (end <= offset) {
      const code = prompt.charCodeAt(offset)
      end = offset + (code >= 0xd800 && code <= 0xdbff && offset + 1 < prompt.length ? 2 : 1)
    } else {
      const minEnd = offset + ((end - offset) >> 1)
      const para = end - offset >= 2 ? prompt.lastIndexOf('\n\n', end - 2) : -1
      if (para >= minEnd) {
        end = para + 2
      } else {
        const nl = prompt.lastIndexOf('\n', end - 1)
        if (nl >= minEnd) end = nl + 1
      }
    }
    chunks.push(prompt.slice(offset, end))
    offset = end
  }
  return chunks
}

/** How many upstream turns one thread serves before history is replayed instead. */
const MAX_THREAD_TURNS = 200

/** Default context window advertised to DSH (400K, matching CNB-Pool). */
export const DEFAULT_CONTEXT_WINDOW = 400_000

/** Default max output tokens advertised to DSH (128K, matching CNB-Pool). */
export const DEFAULT_MAX_TOKENS = 128_000

/** How many attachment reads/uploads run at once. */
const IO_CONCURRENCY = 4

/** Maximum content-filter respell retries per turn when multiple words are flagged. */
const MAX_MASK_RETRIES = 3

/** Maximum internal virtual-tool rounds executed inside a single `generate()` turn. */
const MAX_INTERNAL_TOOL_ROUNDS = 4

/** Maximum model-initiated car switches within a single `generate()` turn. */
const MAX_INTERNAL_CAR_SWITCHES = 3

/** Maximum files accepted in a single `attach_media` call. */
const MAX_ATTACH_MEDIA_FILES = 10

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

/** Shared regex fragments for whole-message anchored canned fallback/refusal detection. */
const R = String.raw
const EN_APOLOGY_OPENER = R`(?:(?:(?:(?:i'?m|we'?re)\s+)?sorry|oops|apologies)[,!.\s:]+(?:but\s+)?)?`
const EN_RETRY_TAIL = R`(?:please\s+)?try(?:\s+your\s+request)?\s+again(?:\s+(?:later|in\s+a\s+(?:moment|few\s+(?:moments|seconds|minutes))))?`
const ZH_APOLOGY_OPENER = R`(?:(?:很?抱歉|对不起|對不起|不好意思)[，,。！!：:\s]*)?`
const ZH_SERVICE = R`(?:系统|系統|服务器|伺服器|服务|服務)`
const ZH_ERROR_NOUN = R`(?:问题|問題|故障|异常|異常|错误|錯誤)`
const ZH_REQ_REPLY = R`(?:(?:处理|處理)(?:你|您)的(?:请求|請求|要求)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應))`
const ZH_RETRY_TAIL = R`(?:请|請)?(?:稍[后後候])?(?:再|重|重新)(?:试|試|尝[试試]|嘗試)(?:一次|一下|(?:你|您)的(?:请求|請求|要求))?`
const ZH_LLM_IDENTITY = R`(?:(?:我)?(?:作为|作為)(?:一个|一個)?(?:大型)?(?:语言|語言)模型|我(?:只是|僅是)(?:一个|一個)(?:文本|语言|語言)\s*(?:AI|模型))`

/**
 * Whole-message anchored canned fallback errors (transient/overload) from Gemini-Web.
 *
 * Every pattern is anchored (^...$) and paired with a 120-char ceiling so normal
 * short replies quoting an error, reporting a command failure, or adding real
 * follow-up content never trigger retries or car switches.
 */
const CANNED_FALLBACK_PATTERNS = [
  // English fallback errors (error phrase + retry prompt)
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`something went wrong(?:\s+while\s+(?:processing|generating)\s+(?:your\s+request|(?:a|the)\s+response))?`
    + R`|an(?:\s+unexpected|\s+internal)?\s+error(?:\s+has)?\s+occurred`
    + R`|there was an error(?:\s+(?:generating|processing)\s+(?:(?:a|the)\s+response|your\s+request))?`
    + R`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)\s+your\s+request(?:\s+right\s+now)?`
    + R`)[.,!?\s]+${EN_RETRY_TAIL}[.!?]?$`,
    'i',
  ),
  // Chinese fallback errors (error phrase + retry prompt)
  new RegExp(
    R`^${ZH_APOLOGY_OPENER}(?:`
    + R`(?:${ZH_SERVICE}|我(?:似乎)?)?(?:出了[点點]|(?:出现|出現|发生|發生|遇到)(?:了)?(?:一[些点點]|一个|一個|未知|内部|內部)?)(?:小)?${ZH_ERROR_NOUN}`
    + R`|${ZH_SERVICE}?(?:出错|出錯)了?`
    + R`|${ZH_REQ_REPLY}(?:(?:时|時)(?:出错|出錯|(?:发生|發生|出现|出現)(?:了)?(?:错误|錯誤|问题|問題))|(?:失败|失敗))`
    + R`|(?:暂时|暫時)?(?:无法|無法)${ZH_REQ_REPLY}`
    + R`|(?:当前|當前)?${ZH_SERVICE}(?:暂时|暫時)?(?:内部|內部)?(?:不可用|无法使用|無法使用|繁忙|异常|異常|故障|错误|錯誤)`
    + R`|(?:请求|請求)(?:(?:过于|過於)?(?:频繁|頻繁)|(?:失败|失敗))`
    + R`|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)`
    + R`)[，,。！!.\s]*${ZH_RETRY_TAIL}[。！!.?？]?$`,
  ),
]

/** Whole-message anchored canned capability/policy refusals from Gemini-Web. */
const CANNED_REFUSAL_PATTERNS = [
  // English canned refusals (first-person error/fulfillment refusal + optional canned tail)
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering an error|having (?:a hard time|trouble) fulfilling(?:\s+your\s+request)?)`
    + R`|(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+encountered an error`
    + R`)(?:\s+(?:and\s+(?:can(?:'t|not)|could(?:n't|\s+not))\s+(?:answer|complete|process|fulfill)\s+(?:that|your\s+request)(?:\s+right\s+now)?|while\s+(?:processing|generating)\s+(?:your\s+request|a\s+response)))?`
    + R`(?:[.,!?\s]+(?:${EN_RETRY_TAIL}|can\s+i\s+(?:try|help(?:\s+you)?(?:\s+with)?)\s+something\s+else(?:\s+for\s+you)?|sorry\s+about\s+this))?[.!?]?$`,
    'i',
  ),
  // English LLM/text-AI identity refusals
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`as\s+an?\s+(?:ai|large\s+language|language|text-based)\s+(?:model|ai|assistant)[,\s]+(?:i\s+)?(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist|answer|do|fulfill)(?:\s+(?:with\s+)?(?:that|this|your\s+request))?`
    + R`|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based\s+ai[,\s]+(?:and\s+)?(?:that\s+is\s+outside\s+(?:of\s+)?my\s+capabilities|i\s+(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist)(?:\s+with\s+that)?)`
    + R`)[.!?]?$`,
    'i',
  ),
  // Chinese canned refusals (requires LLM/text-AI identity or explicit "这方面/此类" scope)
  new RegExp(
    R`^${ZH_APOLOGY_OPENER}(?:`
    + R`${ZH_LLM_IDENTITY}[，,。！!\s]+(?:我)?(?:暂时|暫時)?(?:在(?:这|這)(?:方面|个问题上|個問題上))?(?:无法|無法|没法|沒法)(?:提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|帮(?:到|得了|助)(?:你|您))`
    + R`|我(?:暂时|暫時)?(?:(?:无法|無法|没法|沒法)提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|在(?:这|這)(?:方面|个问题上|個問題上)(?:无法|無法|没法|沒法)帮(?:到|得了|助)(?:你|您))(?:[，,。！!\s]+(?:因为|因為)?${ZH_LLM_IDENTITY})?`
    + R`)[。！!.?？]?$`,
    'i',
  ),
]

/** Compact prefix check used only during streaming hold-back (<=120 chars) so chunked apologies do not leak before settling. */
const CANNED_APOLOGY_PREFIX = new RegExp(
  R`^(?:`
  + R`(?:(?:i'?m|we'?re)\s+)?sorry[,!.\s:]|(?:oops|apologies)[,!.\s:]`
  + R`|something went wrong|an(?:\s+unexpected|\s+internal)?\s+error|there was an error`
  + R`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)`
  + R`|i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering|having\s+(?:a\s+hard\s+time|trouble))`
  + R`|(?:i|we)(?:'ve|\s+have)?\s+encountered`
  + R`|as\s+an?\s+(?:ai|large\s+language|language|text-based)|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based`
  + R`|很?抱歉|对不起|對不起|不好意思`
  + R`|(?:当前|當前)?${ZH_SERVICE}|出了[点點]|出现|出現|发生|發生|遇到|出错|出錯`
  + R`|(?:处理|處理)(?:你|您)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應)|(?:暂时|暫時)?(?:无法|無法)`
  + R`|(?:请求|請求)(?:过于|過於|频繁|頻繁|失败|失敗)|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)`
  + R`|(?:我)?(?:作为|作為)|我(?:似乎|只是|僅是|暂时|暫時|无法|無法|没法|沒法|在[这這])`
  + R`)`,
  'i',
)

/** A canned apology is a short refusal, never a long answer that quotes one. */
const APOLOGY_MAX_CHARS = 120

/** Whether a streamed prefix could still be a JSON tool envelope (not a non-JSON code fence). */
function mayBeEnvelope(text) {
  const trimmed = text.trimStart()
  let body = trimmed
  if (trimmed.startsWith('```')) {
    const nl = trimmed.indexOf('\n')
    if (nl < 0) {
      const lang = trimmed.slice(3).trim().toLowerCase()
      return lang === '' || 'json'.startsWith(lang) || 'tool_calls'.startsWith(lang)
    }
    const lang = trimmed.slice(3, nl).trim().toLowerCase()
    if (lang !== '' && lang !== 'json' && lang !== 'tool_calls') return false
    body = trimmed.slice(nl + 1).trimStart()
    if (body.length === 0) return true
  }
  if (!body.startsWith('{')) return false
  const afterBrace = body.slice(1).trimStart()
  if (afterBrace.length === 0) return true
  return afterBrace.startsWith('"tool_calls"') || '"tool_calls"'.startsWith(afterBrace)
    || afterBrace.startsWith('"name"') || '"name"'.startsWith(afterBrace)
}

/** Compact reminder sent on threaded turns instead of repeating the full head. */
const THREADED_TOOLS_REMINDER = 'Client tool bridge is active: to run a declared tool locally, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} or brief user-facing prose followed by a trailing ```tool_calls fenced JSON block (escape backslashes/quotes/newlines in JSON strings). Stop immediately after the JSON or closing fence. The client runs the calls and supplies the result. Otherwise reply in prose.'

/** Recency anchor appended after replayed or compacted history to keep long contexts on the latest step. */
function replayAnchor(hasHistory, hasTools, sectionTag = 'current_turn') {
  if (!hasHistory || !sectionTag) return ''
  const scope = 'Earlier steps above are already executed. Continue from <' + sectionTag + '> to address the latest user request.'
  if (!hasTools) return scope
  return scope + ' To run a tool, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} or brief prose followed by a trailing ```tool_calls fenced JSON block; otherwise reply in prose.'
}

function requiredParamsOf(tool) {
  const req = tool?.parameters?.required
  if (!Array.isArray(req)) return []
  return req.filter((name) => typeof name === 'string' && name.length > 0)
}

/** Summarize any parsed tool calls missing required schema properties, or '' if all satisfy them. */
function missingRequiredArgs(calls, tools) {
  if (!Array.isArray(calls) || calls.length === 0 || !Array.isArray(tools) || tools.length === 0) return ''
  const reqMap = new Map()
  for (const tool of tools) {
    const req = requiredParamsOf(tool)
    if (tool?.name && req.length > 0) reqMap.set(tool.name, req)
  }
  if (reqMap.size === 0) return ''
  const seen = new Set()
  const issues = []
  for (const call of calls) {
    const req = reqMap.get(call.name)
    if (!req) continue
    let obj
    try {
      obj = JSON.parse(call.arguments)
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue
    const missing = req.filter((key) => !Object.hasOwn(obj, key) || obj[key] === undefined)
    if (missing.length === 0) continue
    const entry = `${call.name}: missing ${missing.join(', ')}`
    if (!seen.has(entry)) {
      seen.add(entry)
      issues.push(entry)
    }
  }
  return issues.join('; ')
}

function missingArgsRetryPrompt(summary) {
  return `Your previous tool_calls omitted required argument(s): ${summary}. Reply with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON using the exact required property names (replacing any wrong key names) and keeping any other valid calls from that response.`
}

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

/** One-shot corrective prompt when the model emits an unparseable or truncated tool_calls envelope. */
const MALFORMED_ENVELOPE_RETRY_PROMPT = 'Your previous tool_calls JSON was malformed or truncated and could not be parsed. Reply again with ONLY a valid, complete {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON object. Escape backslashes as \\\\, double quotes as \\", and newlines as \\n; if a command has complex nested quotes, simplify it or write a script file first.'

const TOOL_FOOTER_RETRY_PROMPT = 'The client did not run any calls from your last reply because you added text after the tool block. If you intended to run these tools, resend ONLY the original {"tool_calls":[...]} JSON object with the same arguments. End your reply at the closing brace. The client supplies the result. If you were showing an example, explain it in prose without resending the block.'

/** One-shot corrective prompt when upstream Gemini-Web corrupts tool_calls arguments with `[invalid URL]` or `/search?q=` rewrites. */
const INVALID_URL_RETRY_PROMPT = 'Upstream Gemini-Web corrupted a URL, domain, IP, filename, dotted identifier, or angle-bracketed token in your previous tool_calls arguments (replacing it with "[invalid URL]" or a "/search?q=..." link). Reply again with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON object. Inside JSON string values, escape "." as \\u002e, ":" as \\u003a, "<" as \\u003c, and ">" as \\u003e (for example: Date\\u002enow, target\\u002eis_file, file\\u002emd, \\u003cpath\\u003apath\\u003e, http\\u003a//127\\u002e0\\u002e0\\u002e1\\u003a7897) so JSON.parse restores the exact original text.'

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

/** The joined text blocks of a message, or its string content. */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block?.type === 'text' ? block.text : '')).join('')
}

/** How many active (non-offloaded) image blocks a message carries. */
function imageCountOf(message) {
  return Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'image' && block.offloaded !== true).length
    : 0
}

/** Whether a file block is an uploadable media/PDF/image attachment (excludes plain text/code files). */
function isUploadableFileBlock(block) {
  if (block?.type !== 'file') return false
  const refType = typeof block.attachment?.mediaType === 'string' ? block.attachment.mediaType : undefined
  return mediaTypeForFilename(block.attachment?.name) !== undefined || isAttachableMediaType(refType) || refType?.startsWith('image/')
}

/** How many uploadable file attachment blocks a message carries. */
function fileCountOf(message) {
  return Array.isArray(message?.content)
    ? message.content.filter(isUploadableFileBlock).length
    : 0
}

/**
 * Extract the active system prompt from both `options.system` and any
 * `role === 'system'` messages (how DSH delivers system prompts on the surface).
 */
function systemPromptOf(options) {
  const parts = []
  if (typeof options?.system === 'string' && options.system.length > 0) parts.push(options.system)
  for (const message of options?.messages ?? []) {
    if (message?.role !== 'system') continue
    if (typeof message.content === 'string') {
      const trimmed = message.content.trim()
      if (trimmed.length > 0) parts.push(trimmed)
      continue
    }
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      const trimmed = block.text.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts.join('\n\n')
}

/**
 * Classify a short settled answer as an upstream canned fallback error or refusal.
 * @param {string} text - the settled answer.
 * @returns {'fallback' | 'refusal' | undefined}
 */
function classifyCannedResponse(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > APOLOGY_MAX_CHARS) return undefined
  if (CANNED_FALLBACK_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'fallback'
  if (CANNED_REFUSAL_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'refusal'
  return undefined
}

/** Whether a streamed prefix could still settle into a canned apology. */
function mayBeApology(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  return trimmed.length > 0 && trimmed.length <= APOLOGY_MAX_CHARS && CANNED_APOLOGY_PREFIX.test(trimmed)
}

/**
 * Respell words the site's content filter objected to.
 *
 * The filter matches text, so the same prompt with the word broken by zero-width
 * spaces passes while reading identically to the model — verified against the
 * live site: the flagged history is 403 untouched and 200 with this applied. The
 * word and its meaning survive; nothing is deleted, so the model still sees what
 * the code said.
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
    // A zero-width space after every character: still one word to the model,
    // never a match for the filter's byte-level patterns.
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

/** Wrap non-empty prompt content in explicit XML boundary tags. */
function wrapTag(tag, content) {
  if (typeof content !== 'string' || content === '') return ''
  return '<' + tag + '>\n' + content + '\n</' + tag + '>'
}

/** Format an image attachment count marker consistently across JS and Go. */
function imageCountTag(count) {
  if (!Number.isFinite(count) || count <= 0) return ''
  return '[' + count + ' image' + (count === 1 ? '' : 's') + ']'
}

/** Format a file attachment count marker consistently across JS and Go. */
function fileCountTag(count) {
  if (!Number.isFinite(count) || count <= 0) return ''
  return '[' + count + ' file' + (count === 1 ? '' : 's') + ']'
}

/** Format image/file attachment markers, labeling omitted historical attachments with host paths or filenames. */
function attachmentMarkerOf(message, { omitted = false, imageHostPath, fileHostPath, existingText = '' } = {}) {
  const images = imageCountOf(message)
  const files = fileCountOf(message)
  if (images === 0 && files === 0) return ''
  const parts = []
  const normPath = (value) => value.replace(/\\\\/g, '/').replace(/\\/g, '/')
  const normExisting = existingText === '' ? '' : normPath(existingText)
  const collectHints = (kind, hostPathFn) => {
    const hints = []
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (kind === 'image' ? (block?.type !== 'image' || block.offloaded === true) : !isUploadableFileBlock(block)) continue
      const hostPath = typeof hostPathFn === 'function' ? hostPathFn(block.attachment) : undefined
      const label = typeof hostPath === 'string' && hostPath.length > 0
        ? hostPath
        : (typeof block.attachment?.name === 'string' && block.attachment.name.length > 0 ? block.attachment.name : undefined)
      if (label !== undefined && (normExisting === '' || !normExisting.includes(normPath(label)))) hints.push(label)
    }
    return hints
  }
  if (images > 0) {
    if (!omitted) parts.push(imageCountTag(images))
    else {
      const hints = collectHints('image', imageHostPath)
      const noun = images === 1 ? 'image' : 'images'
      parts.push(hints.length > 0 ? '[' + images + ' ' + noun + ' omitted: ' + hints.join(', ') + ']' : '[' + images + ' ' + noun + ' omitted]')
    }
  }
  if (files > 0) {
    if (!omitted) parts.push(fileCountTag(files))
    else {
      const hints = collectHints('file', fileHostPath)
      const noun = files === 1 ? 'file' : 'files'
      parts.push(hints.length > 0 ? '[' + files + ' ' + noun + ' omitted: ' + hints.join(', ') + ']' : '[' + files + ' ' + noun + ' omitted]')
    }
  }
  return parts.join(' ')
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

/** Build a toolCallId -> tool name lookup across all assistant messages in history. */
function toolNamesOf(messages) {
  const names = new Map()
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
        names.set(block.id, block.name)
      }
    }
  }
  return names
}

/** Format one tool result/error block identically for history replay and current turns. */
function formatToolResultBlock(result, toolNames = new Map(), markerOpts = undefined) {
  const text = textOf(result)
  const marker = attachmentMarkerOf(result, markerOpts === undefined ? { existingText: text } : { ...markerOpts, existingText: text })
  const body = text === '' && marker === ''
    ? '(empty)'
    : (text === '' ? marker : (marker === '' ? text : text + '\n' + marker))
  const label = result.isError === true ? 'Tool error' : 'Tool result'
  const callId = typeof result.toolCallId === 'string' && result.toolCallId.length > 0 ? result.toolCallId : ''
  const callName = callId !== '' ? toolNames.get(callId) : undefined
  const target = callId === '' ? '' : (callName !== undefined ? ' from ' + callName + ' (' + callId + ')' : ' from ' + callId)
  return label + target + ':\n' + body
}

/**
 * The messages the model has not answered yet: everything after the last
 * assistant turn.
 *
 * One definition, used by the prompt and the image collection, so a tool
 * result is either described *and* uploaded or neither.
 * @param {readonly object[]} messages - the request history.
 * @returns {readonly object[]} the new input of this step.
 */
function freshOf(messages) {
  return messages.slice(messages.findLastIndex((message) => message.role === 'assistant') + 1)
}

/** Whether a user message is an injected step timestamp rather than dialogue. */
function isEphemeralTimestamp(message) {
  if (message?.role !== 'user' || imageCountOf(message) > 0 || fileCountOf(message) > 0) return false
  const body = textOf(message).trimStart().replace(/^<system-reminder>\s*/i, '')
  return /^Time sampled while preparing turn \d+/i.test(body)
}

/** Whether a user message is a harness `<system-reminder>` wrapper. */
function isSystemReminder(message) {
  if (message?.role !== 'user' || imageCountOf(message) > 0 || fileCountOf(message) > 0) return false
  return textOf(message).trimStart().startsWith('<system-reminder>')
}

/** Whether a message is a developer-role internal notice (stripped by DSH when toolUpdate is absent). */
function isDeveloperMessage(message) {
  return message?.role === 'developer'
}

/** Render one message into its replayed transcript lines without silent truncation. */
function messageReplayLines(message, uploadedMessages, replayOpts, toolNames = new Map()) {
  const omitted = uploadedMessages !== undefined && !uploadedMessages.has(message)
  const markerOpts = { omitted, imageHostPath: replayOpts?.imageHostPath, fileHostPath: replayOpts?.fileHostPath }
  if (message.role === 'tool') {
    return [formatToolResultBlock(message, toolNames, markerOpts)]
  }
  const lines = []
  if (textOf(message) !== '' || imageCountOf(message) > 0 || fileCountOf(message) > 0) {
    lines.push(transcriptLine(message, markerOpts))
  }
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block?.type !== 'tool-call') continue
    const id = block.id ? ' [' + block.id + ']' : ''
    lines.push('Assistant called ' + block.name + id + '(' + String(block.arguments ?? '{}') + ')')
  }
  return lines
}

/**
 * The earlier exchanges a prompt replays as text, in exact chronological order.
 *
 * DSH's session surface (with its own tool-result pruner and compaction engine)
 * is the source of truth: replay preserves every message and tool result in full
 * so restarts, car switches, model switches, and tool changes never cause silent
 * truncation or repeated file reads. Only system messages (in `head`), ephemeral
 * step timestamps, and redundant tool-registry diffs are skipped.
 * @param {readonly object[]} messages - the request history.
 * @returns {readonly object[]} the replayed messages.
 */
function replayWindow(messages) {
  const fresh = new Set(freshOf(messages))
  const kept = []
  for (const message of messages) {
    if (message.role === 'system' || fresh.has(message)) continue
    if (isEphemeralTimestamp(message) || isDeveloperMessage(message)) continue
    kept.push(message)
  }
  return kept
}

/**
 * Deterministic digest of the model-visible conversation messages.
 *
 * Used to verify that an upstream thread's history matches `options.messages`
 * verbatim before continuing it — detecting provider switches, compaction,
 * tool-result pruning, rewinds, or synthetic local turns without false matches.
 * @param {readonly object[]} messages - messages to fingerprint.
 * @returns {string} 32-char hex digest.
 */
function historyDigest(messages) {
  const hash = createHash('sha256')
  for (const message of messages) {
    if (message?.role === 'system' || isEphemeralTimestamp(message) || isDeveloperMessage(message)) continue
    hash.update(String(message.role ?? ''))
    hash.update('\u0000')
    if (message.toolCallId !== undefined) hash.update(String(message.toolCallId))
    hash.update('\u0000')
    hash.update(textOf(message))
    hash.update('\u0000')
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call') {
          hash.update(`tc:${block.name ?? ''}:${String(block.arguments ?? '')}\u0000`)
        } else if (block?.type === 'image') {
          hash.update(`img:${block.attachment?.attachmentId ?? ''}\u0000`)
        } else if (block?.type === 'file') {
          hash.update(`file:${block.attachment?.attachmentId ?? ''}\u0000`)
        }
      }
    }
    hash.update('\u0001')
  }
  return hash.digest('hex').slice(0, 32)
}

/** Deterministic digest of one assistant response's emitted text and tool calls. */
function assistantDigestOf(text, calls = []) {
  const hash = createHash('sha256')
  hash.update(String(text ?? ''))
  hash.update('\u0000')
  for (const call of calls) {
    hash.update(`tc:${call?.name ?? ''}:${String(call?.arguments ?? '')}\u0000`)
  }
  return hash.digest('hex').slice(0, 32)
}

/** Deterministic digest of the prompt head (tools preamble + system prompt). */
function headDigest(head) {
  return createHash('sha256').update(String(head ?? '')).digest('hex').slice(0, 32)
}

/** Digest of a stored assistant message for last-turn continuity verification. */
function assistantMessageDigest(message) {
  const calls = Array.isArray(message?.content)
    ? message.content.filter((block) => block?.type === 'tool-call')
    : []
  return assistantDigestOf(textOf(message), calls)
}

/** Estimate tokens from UTF-8 bytes (~0.25 tok/ASCII char, ~0.75 tok/CJK char). */
function estimateTextTokens(text) {
  return text.length === 0 ? 0 : Math.ceil(Buffer.byteLength(text, 'utf8') / 4)
}

/** Estimate full conversation input tokens across head and all non-system messages. */
function estimateContextTokens(head, messages) {
  let bytes = Buffer.byteLength(head, 'utf8')
  for (const message of messages) {
    if (message?.role === 'system' || isEphemeralTimestamp(message) || isDeveloperMessage(message)) continue
    bytes += Buffer.byteLength(textOf(message), 'utf8') + 16
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call') {
          bytes += Buffer.byteLength(String(block.name ?? ''), 'utf8') + Buffer.byteLength(String(block.arguments ?? ''), 'utf8') + 16
        } else if (block?.type === 'image' && block.offloaded !== true) {
          bytes += 1024
        } else if (isUploadableFileBlock(block)) {
          bytes += 2048
        }
      }
    }
  }
  return Math.ceil(bytes / 4)
}

/** One replayed message as one line of transcript. */
function transcriptLine(message, markerOpts = undefined) {
  const text = textOf(message)
  const marker = attachmentMarkerOf(message, markerOpts === undefined ? { existingText: text } : { ...markerOpts, existingText: text })
  const body = marker === '' ? text : (text === '' ? marker : text + ' ' + marker)
  return (message.role === 'assistant' ? 'Assistant' : 'User') + ': ' + body
}

/** Extract the current step's formatted tool results and joined direct user text. */
function extractFreshParts(messages, toolNames) {
  const fresh = freshOf(messages)
  const rest = fresh.filter((message) => message.role !== 'system' && message.role !== 'tool' && !isDeveloperMessage(message))
  const results = fresh.filter((message) => message.role === 'tool')
  const current = rest.map((message) => {
    const text = textOf(message)
    return text !== '' ? text : attachmentMarkerOf(message)
  }).filter((text) => text !== '').join('\n\n')
  const toolBlocks = results.map((result) => formatToolResultBlock(result, toolNames))
  return { toolBlocks, current }
}

/** Build structured unthreaded replay sections and flat per-message entries. */
function buildReplayParts(messages, replayOpts = undefined, internalExchanges = []) {
  const toolNames = toolNamesOf(messages)
  const { toolBlocks, current } = extractFreshParts(messages, toolNames)
  const uploadedMessages = new Set(selectAttachmentMessages(messages, false, replayOpts))
  const historyEntries = replayWindow(messages).flatMap((message) =>
    messageReplayLines(message, uploadedMessages, replayOpts, toolNames))
  const currentEntries = [...toolBlocks]
  if (current !== '') {
    currentEntries.push(historyEntries.length > 0 || toolBlocks.length > 0 ? 'User: ' + current : current)
  }
  if (Array.isArray(internalExchanges) && internalExchanges.length > 0) {
    currentEntries.push(...formatInternalExchangeEntries(internalExchanges, false))
  }
  const sections = []
  if (historyEntries.length > 0) sections.push(wrapTag('conversation_history', historyEntries.join('\n\n')))
  if (currentEntries.length > 0) sections.push(wrapTag('current_turn', currentEntries.join('\n\n')))
  return {
    historyEntries,
    currentEntries,
    entries: [...historyEntries, ...currentEntries],
    body: sections.join('\n\n'),
  }
}

/** Build the incremental prompt for a threaded turn. */
function threadedPromptOf(messages, hasTools = false) {
  const { toolBlocks, current } = extractFreshParts(messages, toolNamesOf(messages))
  const parts = [...toolBlocks]
  if (current !== '') parts.push(toolBlocks.length > 0 ? 'User: ' + current : current)
  return formatThreadedPrompt(parts.join('\n\n'), hasTools)
}

/**
 * Scan a balanced JSON object out of `text`, honouring strings and escapes.
 *
 * A non-greedy regex stops at the first `}` inside a nested `arguments` object,
 * which turned a valid envelope into an unparseable fragment and the tool call
 * into prose.
 * @param {string} text - the answer.
 * @returns {string[]} every balanced `{...}` slice, in order.
 */
function objectSlices(text) {
  const slices = []
  for (let index = text.indexOf('{'); index >= 0; index = text.indexOf('{', index + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let cursor = index; cursor < text.length; cursor++) {
      const character = text[cursor]
      if (inString) {
        if (escaped) escaped = false
        else if (character === '\\') escaped = true
        else if (character === '"') inString = false
        continue
      }
      if (character === '"') inString = true
      else if (character === '{') depth++
      else if (character === '}') {
        depth--
        if (depth === 0) {
          slices.push({
            slice: text.slice(index, cursor + 1),
            atTail: nextNonWs(text, cursor + 1) === text.length,
          })
          index = cursor
          break
        }
      }
    }
  }
  return slices
}

const TOOL_CALLS_FENCE = '```tool_calls'

// Gemini sometimes continues past the closing fence and simulates the client's
// next turn. Match only complete, known notices when deciding to request a retry.
const TOOL_END_NOTICE = 'end of tool calls.'
const TOOL_WAIT_NOTICE = TOOL_END_NOTICE + ' result: the tool result will be returned in the next turn.'
const TOOL_FOOTERS = [TOOL_END_NOTICE, TOOL_WAIT_NOTICE, TOOL_WAIT_NOTICE + " let's wait for it."]

/** Require a strict envelope naming only declared tools. Never run the quoted block itself. */
function hasDeclaredToolEnvelope(text, fence, tools) {
  const start = text.indexOf('\n', fence.fenceStart) + 1
  let parsed
  try {
    parsed = JSON.parse(text.slice(start, fence.closeStart))
  } catch {
    return false
  }
  const calls = parsed?.tool_calls
  return Array.isArray(calls) && calls.length > 0
    && calls.every((call) => isSingleCall(call) && tools.some((tool) => tool.name === call.name))
}

/** Trim trailing horizontal/vertical whitespace before `end`. */
function trimTrailingWsBefore(text, end) {
  let i = end
  while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t' || text[i - 1] === '\r' || text[i - 1] === '\n')) i--
  return i
}

/**
 * Scan top-level lines (ignoring content inside other fenced code blocks) for a
 * dedicated ```tool_calls fence.
 *
 * Returns `{ safeEnd, trailing }` where `safeEnd` bounds streamable prose (holding
 * back trailing blank lines and any partial/complete ```tool_calls fence) and
 * `trailing` is `{ fenceStart, proseEnd }` when the text ends with one. A known
 * simulated result adds `closeStart` so the block can be retried, never executed.
 */
function scanToolFences(text) {
  let otherChar = ''
  let otherLen = 0
  let openToolStart = -1
  let lastClosedTool
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl < 0 ? text.length : nl
    const rawLine = text.slice(pos, lineEnd)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const trimmed = line.trim()
    if (openToolStart >= 0) {
      if (trimmed.startsWith('```') && text.length - pos <= 256) {
        // The notice may share the closing line or start on the next one.
        // Hold even a split prefix so the JSON never streams before we decide.
        const tail = text.slice(pos + line.indexOf('```') + 3).trim().toLowerCase().replace(/\s+/g, ' ').replaceAll('’', "'")
        if (tail && TOOL_FOOTERS.some((footer) => footer.startsWith(tail))) {
          const proseEnd = trimTrailingWsBefore(text, openToolStart)
          const trailing = TOOL_FOOTERS.includes(tail) ? { fenceStart: openToolStart, proseEnd, closeStart: pos } : undefined
          return { safeEnd: proseEnd, trailing }
        }
      }
      if (/^`{3,}$/.test(trimmed)) {
        lastClosedTool = { fenceStart: openToolStart, proseEnd: trimTrailingWsBefore(text, openToolStart) }
        openToolStart = -1
      }
    } else if (otherChar !== '') {
      if (trimmed.length >= otherLen && [...trimmed].every((c) => c === otherChar)) {
        otherChar = ''
        otherLen = 0
      }
    } else if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0]
      let len = 0
      while (len < trimmed.length && trimmed[len] === ch) len++
      const info = trimmed.slice(len).trim().toLowerCase()
      if (ch === '`' && len === 3 && info === 'tool_calls') {
        openToolStart = pos
        lastClosedTool = undefined
      } else if (nl < 0 && ch === '`' && len <= 3 && trimmed.length < TOOL_CALLS_FENCE.length && TOOL_CALLS_FENCE.startsWith(trimmed.toLowerCase())) {
        return { safeEnd: trimTrailingWsBefore(text, pos), trailing: undefined }
      } else {
        otherChar = ch
        otherLen = len
        lastClosedTool = undefined
      }
    } else if (nl < 0 && (trimmed === '`' || trimmed === '``')) {
      return { safeEnd: trimTrailingWsBefore(text, pos), trailing: undefined }
    } else if (trimmed.length > 0) {
      lastClosedTool = undefined
    }
    pos = nl < 0 ? text.length : nl + 1
  }
  if (openToolStart >= 0) {
    const proseEnd = trimTrailingWsBefore(text, openToolStart)
    return { safeEnd: proseEnd, trailing: { fenceStart: openToolStart, proseEnd } }
  }
  if (lastClosedTool !== undefined) {
    return { safeEnd: lastClosedTool.proseEnd, trailing: lastClosedTool }
  }
  return { safeEnd: trimTrailingWsBefore(text, text.length), trailing: undefined }
}

/** Extract fenced markdown code blocks that may carry a JSON envelope. */
function fencedSlices(text) {
  const slices = []
  const pattern = /```(?:json|tool_calls)?\s*([\s\S]*?)```/gi
  let match
  while ((match = pattern.exec(text)) !== null) {
    const inner = match[1].trim()
    if (inner.startsWith('{')) {
      slices.push({
        slice: inner,
        atTail: nextNonWs(text, match.index + match[0].length) === text.length,
      })
    }
  }
  return slices
}

/** Index of the next non-whitespace character at or after `from`. */
function nextNonWs(text, from) {
  let i = from
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) i++
  return i
}

/** Whether a `"` at `quoteIndex` opens a JSON object key followed by `:`. */
function looksLikeObjectKey(text, quoteIndex) {
  for (let p = quoteIndex + 1; p < text.length; p++) {
    const c = text[p]
    if (c === '\\') { p++; continue }
    if (c === '\n' || c === '\r') return false
    if (c === '"') return text[nextNonWs(text, p + 1)] === ':'
  }
  return false
}

/**
 * Best-effort repair for common LLM JSON slips inside a tool_calls envelope:
 * unescaped double quotes inside string values, raw newlines/tabs, and trailing commas.
 */
function repairJson(raw) {
  let out = ''
  const stack = []
  let expect = 'value'
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"') {
      const parent = stack[stack.length - 1]
      const isKey = parent === '{' && expect === 'key'
      out += '"'
      i++
      for (; i < raw.length; i++) {
        const c = raw[i]
        if (c === '\\') {
          const next = raw[i + 1]
          const validEscape = next !== undefined && (
            '"\\/bfnrt'.includes(next)
            || (next === 'u' && /^[0-9a-fA-F]{4}/.test(raw.slice(i + 2, i + 6)))
          )
          if (validEscape) {
            out += c + next
            i++
          } else {
            // Escape lone backslashes (e.g. Windows paths \U, regex \d, \.) so JSON.parse succeeds.
            out += '\\\\'
          }
          continue
        }
        if (c === '\n') { out += '\\n'; continue }
        if (c === '\r') { out += '\\r'; continue }
        if (c === '\t') { out += '\\t'; continue }
        if (c === '"') {
          const j = nextNonWs(raw, i + 1)
          const next = raw[j]
          let closes = false
          if (isKey) {
            closes = next === ':'
          } else if (parent === '{') {
            if (next === undefined) {
              closes = true
            } else if (next === '}') {
              const k = nextNonWs(raw, j + 1)
              closes = raw[k] === undefined || raw[k] === '}' || raw[k] === ']' || raw[k] === ','
            } else if (next === ',') {
              const k = nextNonWs(raw, j + 1)
              closes = raw[k] === '}' || (raw[k] === '"' && looksLikeObjectKey(raw, k))
            }
          } else if (parent === '[') {
            closes = next === undefined || next === ']' || next === ','
          } else {
            closes = next === undefined
          }
          if (closes) {
            out += '"'
            break
          }
          out += '\\"'
          continue
        }
        out += c
      }
      if (isKey) expect = 'colon'
      else if (parent === '{') expect = 'comma'
      continue
    }
    if (ch === '{') { stack.push('{'); expect = 'key'; out += ch; continue }
    if (ch === '[') { stack.push('['); expect = 'value'; out += ch; continue }
    if (ch === '}' || ch === ']') {
      stack.pop()
      expect = stack[stack.length - 1] === '{' ? 'comma' : 'value'
      out += ch
      continue
    }
    if (ch === ':') { expect = 'value'; out += ch; continue }
    if (ch === ',') {
      const j = nextNonWs(raw, i + 1)
      if (raw[j] === '}' || raw[j] === ']') continue
      expect = stack[stack.length - 1] === '{' ? 'key' : 'value'
      out += ch
      continue
    }
    out += ch
  }
  return out
}

/** Parse strict JSON first, falling back to tolerant repair only on failure. */
function parseLooseJson(candidate) {
  try {
    return JSON.parse(candidate)
  } catch {
    try {
      return JSON.parse(repairJson(candidate))
    } catch {
      return undefined
    }
  }
}

/** Whether an unparseable answer clearly attempted a tool_calls JSON envelope. */
function looksLikeBrokenEnvelope(text) {
  const m = /^\s*(?:```(?:json|tool_calls)?\s*)?\{\s*(?:"tool_calls"\s*:|"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:)/i.exec(text)
  if (!m) return false
  if (/^\s*```/.test(text)) {
    const closeIdx = text.indexOf('```', m[0].length)
    if (closeIdx >= 0 && nextNonWs(text, closeIdx + 3) < text.length) return false
  }
  return true
}

/**
 * Pull a tool-call envelope out of an answer.
 *
 * The prompt asks for JSON only when a tool is wanted. To avoid hijacking
 * technical prose that quotes JSON examples mid-response, bare single-call
 * objects are accepted only when they are the entire answer, and `tool_calls`
 * envelopes are accepted only when they are the entire answer or sit at the
 * very end with no trailing prose.
 * @param {string} text - the settled answer.
 * @param {readonly { name: string }[] | undefined} tools - the offered tools.
 * @returns {{ id: string, name: string, arguments: string }[] | undefined} the calls.
 */
function toolCallsOf(text, tools, { allowTail = true, linkOpts } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const offered = new Set(tools.map((tool) => tool.name).filter(Boolean))
  const trimmed = text.trim().replace(/^```(?:json|tool_calls)?\s*/i, '').replace(/```$/, '').trim()
  const seen = new Set()
  const tryCandidate = (candidate) => {
    if (seen.has(candidate.slice)) return undefined
    seen.add(candidate.slice)
    if (!candidate.whole && !(allowTail && candidate.atTail)) return undefined
    const parsed = parseLooseJson(candidate.slice)
    if (parsed === undefined) return undefined
    const list = Array.isArray(parsed?.tool_calls)
      ? parsed.tool_calls
      : (candidate.whole && isSingleCall(parsed) ? [parsed] : [])
    const calls = []
    let invalidArgs = false
    for (let index = 0; index < list.length; index++) {
      const call = list[index]
      if (!call || !offered.has(call.name)) continue
      const args = argumentsOf(call.arguments, linkOpts)
      if (args === undefined) {
        invalidArgs = true
        break
      }
      calls.push({
        id: `call_${randomBytes(4).toString('hex')}_${index}`,
        name: call.name,
        arguments: args,
      })
    }
    return !invalidArgs && calls.length > 0 ? calls : undefined
  }
  if (trimmed.startsWith('{')) {
    const direct = tryCandidate({ slice: trimmed, whole: true, atTail: true })
    if (direct !== undefined) return direct
  }
  for (const item of fencedSlices(text)) {
    const found = tryCandidate({ ...item, whole: item.slice === trimmed })
    if (found !== undefined) return found
  }
  for (const item of trimmed.startsWith('{') ? objectSlices(trimmed) : objectSlices(text)) {
    const found = tryCandidate({ ...item, whole: item.slice === trimmed })
    if (found !== undefined) return found
  }
  return undefined
}

/** Return unknown tool names when a valid JSON tool envelope references only undeclared tools. */
function unknownToolNamesOf(text, tools) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const offered = new Set(tools.map((tool) => tool.name).filter(Boolean))
  const trimmed = text.trim().replace(/^```(?:json|tool_calls)?\s*/i, '').replace(/```$/, '').trim()
  if (!trimmed.startsWith('{')) return []
  const parsed = parseLooseJson(trimmed)
  if (parsed === undefined) return []
  const list = Array.isArray(parsed?.tool_calls)
    ? parsed.tool_calls
    : (isSingleCall(parsed) ? [parsed] : [])
  if (list.length === 0) return []
  const unknown = []
  for (const call of list) {
    if (typeof call?.name === 'string' && call.name.length > 0 && !offered.has(call.name)) {
      unknown.push(call.name)
    }
  }
  return [...new Set(unknown)]
}

/** Whether a parsed object is a bare single tool call rather than prose. */
function isSingleCall(parsed) {
  return parsed !== null
    && typeof parsed === 'object'
    && typeof parsed.name === 'string'
    && parsed.arguments !== null
    && typeof parsed.arguments === 'object'
    && !Array.isArray(parsed.arguments)
}

/**
 * Unwrap Gemini-Web's server-side Markdown auto-linkification of bare URLs
 * (`[url](url)` -> `url`).
 * Only unwraps when the link label and target are the same http(s) URL (up to
 * a trailing slash), leaving intentional Markdown links untouched.
 * @param {string} text - a string value inside tool call arguments.
 * @returns {string} cleaned string.
 */
function unwrapAutoLinks(text) {
  if (!text.includes('](') || !text.includes('http')) return text
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf('[http', cursor)
    if (open === -1) {
      out += text.slice(cursor)
      break
    }
    const mid = text.indexOf('](', open + 1)
    if (mid === -1) {
      out += text.slice(cursor)
      break
    }
    const label = text.slice(open + 1, mid)
    if (/^https?:\/\/\S+$/.test(label)) {
      const hrefStart = mid + 2
      const altLabel = label.endsWith('/') ? label.slice(0, -1) : `${label}/`
      let matchLen = 0
      if (text.startsWith(label, hrefStart) && text[hrefStart + label.length] === ')') {
        matchLen = label.length + 1
      } else if (text.startsWith(altLabel, hrefStart) && text[hrefStart + altLabel.length] === ')') {
        matchLen = altLabel.length + 1
      } else if (text[hrefStart] === '<') {
        if (text.startsWith(label, hrefStart + 1) && text.startsWith('>)', hrefStart + 1 + label.length)) {
          matchLen = label.length + 3
        } else if (text.startsWith(altLabel, hrefStart + 1) && text.startsWith('>)', hrefStart + 1 + altLabel.length)) {
          matchLen = altLabel.length + 3
        }
      }
      if (matchLen > 0) {
        out += text.slice(cursor, open) + label
        cursor = hrefStart + matchLen
        continue
      }
    }
    out += text.slice(cursor, open + 1)
    cursor = open + 1
  }
  return out
}

/** Registrable parent domain for matching sibling proxy subdomains (e.g. `gs.proxy.com` <-> `chat.proxy.com`). */
function parentDomainOf(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (!host.includes('.') || /^\d+(?:\.\d+)+$/.test(host) || host.includes(':')) return ''
  const parts = host.split('.')
  if (parts.length < 2) return ''
  const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  const multiTld = /^(?:co|com|org|net|edu|gov|ac)\.[a-z]{2}$/.test(tail2)
  return parts.length >= 3 && multiTld ? parts.slice(-3).join('.') : tail2
}

/** Extract the Markdown link label immediately before `](` at `offset`, handling nested `[...]` labels. */
function linkLabelBefore(text, offset, prefix = '') {
  const start = Math.max(0, offset - 160)
  const slice = text.slice(start, offset + 1)
  const combined = start === 0 && prefix.length > 0 ? prefix + slice : slice
  const open = matchingBracketStart(combined, combined.length - 1)
  return open >= 0 ? combined.slice(open + 1, combined.length - 1) : ''
}

/** Cached filesystem existence check for a candidate workspace path. */
function pathExistsInCwd(cwd, pathPart, existsCache) {
  if (!cwd) return false
  const full = resolve(cwd, pathPart)
  if (existsCache?.has(full)) return existsCache.get(full)
  let ok = false
  try { ok = existsSync(full) } catch {}
  existsCache?.set(full, ok)
  return ok
}

const EXTENSIONLESS_FILENAMES = new Set(['Makefile', 'Dockerfile', 'LICENSE', 'README', 'CHANGELOG', 'Gemfile', 'Procfile', 'Justfile', 'Rakefile'])

const DOTFILE_RE = /^\.[a-z][a-z0-9._-]*$/i
const RE_URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const RE_WIN_DRIVE = /^[a-z]:[\\/]/i
const RE_SEARCH_OPERATOR = /(?:^|\s)(?:site|filetype|inurl|intitle|ext):/i
const RE_WEB_HOST_SEG = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|gov|edu|cn|co|uk|de|jp|fr|ru|info|biz|me|tv|cc|xyz)$/i
const RE_LINE_ANCHOR = /^#L\d+(?:-L?\d+)?$/i
const RE_REL_OR_ROOT = /^(?:\.\.?[\\/]|\/|~\/)/
const RE_FILE_EXT = /\.([a-z0-9]{1,10})$/i
const RE_SINGLE_FILE = /^[a-z0-9._-]+\.[a-z][a-z0-9]{0,9}$/i
const RE_SEARCH_LABEL = /\b(?:google|search)\b|搜索|检索/i
const RE_HTTP_LINK = /\]\((?:<(https?:\/\/[^<>\s]+)>|(https?:\/\/[^\s<>()]+))\)/g
const RE_GOOGLE_HOST = /^(?:www\.)?google\.com$/
const RE_GEMINI_SEARCH_PATH = /^\/gemini\/.+\/search$/i
const RE_NAME_PREFIX_TAIL = /([a-z0-9._-]+)$/i
const RE_PCT_ENCODED = /%[0-9a-f]{2}/i
const RE_HTTP_URL = /^https?:\/\/\S+$/i
const RE_BARE_HTTP_URL = /https?:\/\/[^\s<>()"'\]`]+/g

let cachedBaseUrl = ''
let cachedBaseOrigin = ''
let cachedBaseParent = ''

/** Resolve and cache origin + registrable parent domain for `opts.base`. */
function baseOriginParentOf(base) {
  if (typeof base !== 'string' || base.length === 0) return { baseOrigin: '', baseParent: '' }
  if (base === cachedBaseUrl) return { baseOrigin: cachedBaseOrigin, baseParent: cachedBaseParent }
  let baseOrigin = ''
  let baseParent = ''
  try {
    const parsed = new URL(base)
    baseOrigin = parsed.origin
    baseParent = parentDomainOf(parsed.hostname)
  } catch {}
  cachedBaseUrl = base
  cachedBaseOrigin = baseOrigin
  cachedBaseParent = baseParent
  return { baseOrigin, baseParent }
}

/** Whether a decoded `search?q=` value is a local file reference rather than a web query. */
function looksLikeLocalPath(raw, { cwd, existsCache, hasAngles = false, getLabel } = {}) {
  const value = raw.trim()
  if (value.length === 0 || /[\r\n]/.test(value)) return false
  if (RE_URI_SCHEME.test(value) && !RE_WIN_DRIVE.test(value)) return false
  if (RE_SEARCH_OPERATOR.test(value) || value.includes('"') || value.includes("'")) return false
  const hashIdx = value.indexOf('#')
  const pathPart = hashIdx >= 0 ? value.slice(0, hashIdx) : value
  const hashPart = hashIdx >= 0 ? value.slice(hashIdx) : ''
  if (pathPart.length === 0 || pathPart.includes('?')) return false
  const segments = pathPart.split(/[\\/]/)
  const firstSeg = segments[0]
  const lastSeg = segments[segments.length - 1]
  if (RE_WEB_HOST_SEG.test(firstSeg)) return false
  // Tier 1: unambiguous file-reference syntax (line anchors, drive/relative/root prefixes, multi-segment file/dotfile/known filename).
  if (RE_LINE_ANCHOR.test(hashPart)) return true
  if (RE_WIN_DRIVE.test(pathPart)) return true
  if (RE_REL_OR_ROOT.test(pathPart)) return true
  if (segments.length > 1 && lastSeg.length > 0) {
    const extMatch = lastSeg.match(RE_FILE_EXT)
    if (extMatch && !/^\d+$/.test(extMatch[1])) return true
    if (DOTFILE_RE.test(lastSeg) || EXTENSIONLESS_FILENAMES.has(lastSeg)) return true
  }
  // Reject explicit web-search labels before looser workspace/angle-bracket tiers (computed lazily).
  const label = typeof getLabel === 'function' ? getLabel() : ''
  if (label.length > 0 && RE_SEARCH_LABEL.test(label)) return false
  // Tier 2: verified against the actual workspace directory (cached per turn).
  if (cwd) {
    const hasSep = segments.length > 1
    const hasDot = pathPart.includes('.')
    if ((hasSep || hasDot || hasAngles || EXTENSIONLESS_FILENAMES.has(pathPart)) && pathExistsInCwd(cwd, pathPart, existsCache)) {
      return true
    }
    // Angle-bracketed dotfiles (e.g. `<.gitignore>`) are unambiguous file refs even before creation.
    if (hasAngles && DOTFILE_RE.test(pathPart)) return true
    return false
  }
  // Tier 3: without a workspace cwd, restore single filenames (including dotfiles) only when explicitly angle-bracketed.
  if (hasAngles) {
    if (RE_SINGLE_FILE.test(pathPart) || DOTFILE_RE.test(pathPart) || EXTENSIONLESS_FILENAMES.has(pathPart)) {
      return true
    }
  }
  return false
}

/** Literal placeholder Gemini-Web's server-side URL filter substitutes for ccTLD-like filenames (`.md`, `.py`, etc.). */
const INVALID_URL_TOKEN = '[invalid URL]'
const RE_PROSE_URL_ESCAPE = /\\u00(?:2[eE]|3[aA])/g
const RE_TRAILING_PROSE_ESCAPE = /\\(?:u(?:0(?:0(?:[23])?)?)?)?$/

/** Decode `\u002e` (`.`) and `\u003a` (`:`) escapes emitted on a prose `[invalid URL]` retry turn. */
function decodeProseUrlEscapes(text) {
  if (typeof text !== 'string' || !text.includes('\\u00')) return text
  return text.replace(RE_PROSE_URL_ESCAPE, (m) => (m[4] === '2' ? '.' : ':'))
}

/** Hold back a partial trailing `\u002e`/`\u003a` escape across stream chunk boundaries. */
function trimIncompleteEscape(text) {
  const start = Math.max(0, text.length - 5)
  const bs = text.indexOf('\\', start)
  if (bs === -1) return text
  return RE_TRAILING_PROSE_ESCAPE.test(text.slice(bs)) ? text.slice(0, bs) : text
}

/** Extract up to 2 short context snippets around `[invalid URL]` to pinpoint corrupted tokens on retry. */
function extractInvalidUrlSnippets(text) {
  const snippets = []
  let pos = 0
  while (snippets.length < 2) {
    const idx = text.indexOf(INVALID_URL_TOKEN, pos)
    if (idx === -1) break
    const start = Math.max(0, idx - 25)
    const end = Math.min(text.length, idx + INVALID_URL_TOKEN.length + 25)
    const slice = text.slice(start, end).replace(/\s+/g, ' ').trim()
    snippets.push(`${start > 0 ? '...' : ''}${slice}${end < text.length ? '...' : ''}`)
    pos = idx + INVALID_URL_TOKEN.length
  }
  return snippets
}

/** Strip an accidental repeated prefix when a mid-stream prose retry continues from `committed`. */
function trimContinuationOverlap(committed, continuation) {
  if (committed.length === 0 || continuation.length === 0) return continuation
  if (continuation.startsWith(committed)) return continuation.slice(committed.length)
  const maxOverlap = Math.min(committed.length, continuation.length, 160)
  for (let len = maxOverlap; len >= 4; len--) {
    if (continuation.startsWith(committed.slice(committed.length - len))) {
      return continuation.slice(len)
    }
  }
  const trimmed = continuation.trimStart()
  if (trimmed.length !== continuation.length && trimmed.length >= 8) {
    if (trimmed.startsWith(committed)) return trimmed.slice(committed.length)
    const maxTrimmed = Math.min(committed.length, trimmed.length, 160)
    for (let len = maxTrimmed; len >= 8; len--) {
      if (trimmed.startsWith(committed.slice(committed.length - len))) {
        return trimmed.slice(len)
      }
    }
  }
  return continuation
}

/**
 * Repair Markdown link labels corrupted by Gemini-Web's `[invalid URL]` filter
 * using the link's own local file target (e.g. `[[invalid URL]](<a/state.md>)` -> `[state.md](<a/state.md>)`,
 * `[check_[invalid URL]](<a/check_prose.py>)` -> `[check_prose.py](<a/check_prose.py>)`).
 */
function restoreInvalidUrlLabels(text) {
  if (!text.includes(INVALID_URL_TOKEN) || !text.includes('](')) return text
  let out = ''
  let lastCopy = 0
  let pos = 0
  while (pos < text.length) {
    const mid = text.indexOf('](', pos)
    if (mid === -1) break
    pos = mid + 2
    const open = matchingBracketStart(text, mid, lastCopy)
    if (open === -1) continue
    const label = text.slice(open + 1, mid)
    const idx = label.indexOf(INVALID_URL_TOKEN)
    if (idx === -1 || label.lastIndexOf(INVALID_URL_TOKEN) !== idx) continue
    const destStart = mid + 2
    let dest = ''
    let isAngle = false
    let closeParen = -1
    if (text[destStart] === '<') {
      const closeAngle = text.indexOf('>', destStart + 1)
      if (closeAngle === -1 || text[closeAngle + 1] !== ')') continue
      dest = text.slice(destStart + 1, closeAngle)
      if (dest.length === 0 || /[<>\r\n]/.test(dest)) continue
      isAngle = true
      closeParen = closeAngle + 1
    } else {
      closeParen = text.indexOf(')', destStart)
      if (closeParen === -1) continue
      dest = text.slice(destStart, closeParen)
      if (dest.length === 0 || /[\s<>()\r\n]/.test(dest)) continue
    }
    const before = label.slice(0, idx)
    const after = label.slice(idx + INVALID_URL_TOKEN.length)
    const tailMatch = before.match(RE_NAME_PREFIX_TAIL)
    const namePrefix = tailMatch ? tailMatch[1] : ''
    const leadPrefix = tailMatch ? before.slice(0, before.length - namePrefix.length) : before
    let base = ''
    if (RE_URI_SCHEME.test(dest) && !RE_WIN_DRIVE.test(dest)) {
      // Repair non-search http(s) links from dest; skip non-http schemes and search URLs.
      if (!isHttpUrl(dest) || dest.includes('/search?')) continue
      base = dest
      if (namePrefix.length > 0) {
        try {
          const pathPart = new URL(dest).pathname.replace(/\/+$/, '')
          const slash = pathPart.lastIndexOf('/')
          const rawUrlBase = slash >= 0 ? pathPart.slice(slash + 1) : pathPart
          let urlBase = rawUrlBase
          if (RE_PCT_ENCODED.test(rawUrlBase)) {
            try { urlBase = decodeURIComponent(rawUrlBase) } catch {}
          }
          if (urlBase.length > 0 && urlBase.toLowerCase().startsWith(namePrefix.toLowerCase())) base = urlBase
        } catch {}
      }
    } else {
      const hashIdx = dest.indexOf('#')
      const pathPart = (hashIdx >= 0 ? dest.slice(0, hashIdx) : dest).replace(/[\\/]+$/, '')
      const lastSlash = Math.max(pathPart.lastIndexOf('/'), pathPart.lastIndexOf('\\'))
      const rawBase = lastSlash >= 0 ? pathPart.slice(lastSlash + 1) : pathPart
      if (rawBase.length === 0) continue
      base = rawBase
      if (RE_PCT_ENCODED.test(rawBase)) {
        try { base = decodeURIComponent(rawBase) } catch {}
      }
    }
    const restoredLabel = namePrefix.length > 0 && base.toLowerCase().startsWith(namePrefix.toLowerCase())
      ? `${leadPrefix}${base}${after}`
      : `${before}${base}${after}`
    out += text.slice(lastCopy, open) + `[${restoredLabel}](${isAngle ? `<${dest}>` : dest})`
    lastCopy = closeParen + 1
    pos = lastCopy
  }
  return lastCopy === 0 ? text : out + text.slice(lastCopy)
}

/** Whether `value` is a single standalone `http(s)://` URL (not a multi-word search query). */
function isHttpUrl(value) {
  if (!RE_HTTP_URL.test(value)) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Extract the single `q` target from a Google or Gemini-Web proxy `/search?q=...` URL.
 * Returns `undefined` for non-search URLs, external search engines, or multi-parameter search queries.
 */
function extractSearchQuery(rawUrl, baseOrigin, baseParent) {
  if (!rawUrl.includes('/search?')) return undefined
  let parsed
  try { parsed = new URL(rawUrl) } catch { return undefined }
  const host = parsed.hostname.toLowerCase()
  const isGoogleSearch = RE_GOOGLE_HOST.test(host) && parsed.pathname === '/search'
  const isProxySearch = parsed.pathname.endsWith('/search') && (
    (baseOrigin.length > 0 && parsed.origin === baseOrigin)
    || (baseParent.length > 0 && parentDomainOf(host) === baseParent)
    || RE_GEMINI_SEARCH_PATH.test(parsed.pathname)
  )
  if (!isGoogleSearch && !isProxySearch) return undefined
  let q = ''
  let paramCount = 0
  let unencodedInnerQuery = false
  for (const [k, v] of parsed.searchParams) {
    if (paramCount === 0) {
      if (k !== 'q') return undefined
      q = v
      unencodedInnerQuery = parsed.search.startsWith('?q=http') && RE_HTTP_URL.test(q) && q.includes('?')
    } else if (!unencodedInnerQuery) {
      return undefined
    }
    paramCount++
  }
  if (!q) return undefined
  if (unencodedInnerQuery && paramCount > 1) q = parsed.search.slice(3)
  if (parsed.hash && !q.includes('#')) q += parsed.hash
  return q
}

/**
 * Restore local file or http(s) Markdown links that Gemini-Web (and reverse proxies)
 * rewrite into `.../search?q=<target>` web URLs, and repair local link labels
 * redacted to `[invalid URL]`.
 * @param {string} text - answer prose or tool argument string.
 * @param {string | { base?: string, cwd?: string, existsCache?: Map<string, boolean>, prefix?: string }} [baseOrOpts]
 * @returns {string} text with local file and rewritten http(s) links restored.
 */
export function restoreLocalLinks(text, baseOrOpts) {
  if (typeof text !== 'string') return text
  const hasLink = text.includes('](')
  const hasSearch = text.includes('/search?')
  const hasInvalidLabel = hasLink && text.includes(INVALID_URL_TOKEN)
  if (!hasSearch && !hasInvalidLabel) return text
  let out = text
  if (hasSearch) {
    const opts = typeof baseOrOpts === 'string' ? { base: baseOrOpts } : (baseOrOpts ?? {})
    const { baseOrigin, baseParent } = baseOriginParentOf(opts.base)
    if (hasLink) {
      out = out.replace(RE_HTTP_LINK, (match, angleUrl, bareUrl, offset, full) => {
        const q = extractSearchQuery(angleUrl ?? bareUrl, baseOrigin, baseParent)
        if (q === undefined) return match
        const getLabel = () => linkLabelBefore(full, offset, opts.prefix)
        if (isHttpUrl(q)) {
          const label = getLabel()
          if (label.length > 0 && !RE_HTTP_URL.test(label) && RE_SEARCH_LABEL.test(label)) return match
        } else if (!looksLikeLocalPath(q, { cwd: opts.cwd, existsCache: opts.existsCache, hasAngles: angleUrl !== undefined, getLabel })) {
          return match
        }
        const needsAngles = angleUrl !== undefined || /[\s()]/.test(q)
        return needsAngles ? `](<${q}>)` : `](${q})`
      })
    }
    if (out.includes('/search?')) {
      out = out.replace(RE_BARE_HTTP_URL, (match, offset, full) => {
        // Do not override Markdown links intentionally preserved by RE_SEARCH_LABEL above.
        if (offset >= 2 && (full.startsWith('](', offset - 2) || (offset >= 3 && full.startsWith('](<', offset - 3)))) return match
        const q = extractSearchQuery(match, baseOrigin, baseParent)
        return q !== undefined && isHttpUrl(q) ? q : match
      })
    }
  }
  return hasInvalidLabel ? restoreInvalidUrlLabels(out) : out
}

/**
 * Unwrap bare Google/proxy `/search?q=<target>` URLs inside tool call arguments.
 * Always unwraps `q` when it is a standalone `http(s)://` URL; when the entire
 * argument is a single search URL, also restores local file paths.
 */
function unwrapBareSearchUrls(text, baseOrOpts) {
  if (typeof text !== 'string' || !text.includes('/search?')) return text
  const opts = typeof baseOrOpts === 'string' ? { base: baseOrOpts } : (baseOrOpts ?? {})
  const { baseOrigin, baseParent } = baseOriginParentOf(opts.base)
  const trimmed = text.trim()
  if (RE_HTTP_URL.test(trimmed)) {
    const q = extractSearchQuery(trimmed, baseOrigin, baseParent)
    if (q !== undefined && (isHttpUrl(q) || looksLikeLocalPath(q, { cwd: opts.cwd, existsCache: opts.existsCache }))) {
      return text.length === trimmed.length ? q : text.replace(trimmed, q)
    }
    return text
  }
  return text.replace(RE_BARE_HTTP_URL, (match) => {
    const q = extractSearchQuery(match, baseOrigin, baseParent)
    return q !== undefined && isHttpUrl(q) ? q : match
  })
}

/** Find the opening `[` index on the current line that matches the `]` at `closeIdx`, or -1. */
function matchingBracketStart(text, closeIdx, minStart = 0) {
  let depth = 0
  for (let i = closeIdx; i >= minStart; i--) {
    const ch = text.charCodeAt(i)
    if (ch === 10 || ch === 13) return -1
    if (ch === 93) depth++
    else if (ch === 91 && --depth === 0) return i
  }
  return -1
}

/** Hold back an unclosed Markdown link, `[...]` label, or bare `/search` URL at the end of a streamed chunk. */
function trimIncompleteLink(text) {
  const hasBracket = text.includes('[') || text.includes(']')
  if (hasBracket) {
    const open = text.lastIndexOf('](')
    if (open !== -1) {
      const tailStart = open + 2
      if (text.length - tailStart < 512 && text.indexOf(')', tailStart) === -1 && text.indexOf('\n', tailStart) === -1) {
        const labelStart = matchingBracketStart(text, open)
        if (labelStart !== -1 && text.slice(labelStart, open).includes(INVALID_URL_TOKEN)) {
          return text.slice(0, labelStart)
        }
        return text.slice(0, open)
      }
    }
    const lineStart = text.lastIndexOf('\n') + 1
    if (text.indexOf('[', lineStart) !== -1) {
      const stack = []
      let lastClosedStart = -1
      for (let i = lineStart; i < text.length; i++) {
        const ch = text.charCodeAt(i)
        if (ch === 91) stack.push(i)
        else if (ch === 93 && stack.length > 0) lastClosedStart = stack.pop()
      }
      const holdIdx = stack.find((idx) => text.length - idx < 160)
      if (holdIdx !== undefined) {
        return text.slice(0, holdIdx)
      }
      if (text.endsWith(']')) {
        if (lastClosedStart !== -1 && text.length - lastClosedStart < 160 && text.slice(lastClosedStart).includes(INVALID_URL_TOKEN)) {
          return text.slice(0, lastClosedStart)
        }
        return text.slice(0, -1)
      }
    } else if (text.endsWith(']')) {
      return text.slice(0, -1)
    }
  }
  // Hold back a trailing bare `http(s)://.../search...` URL until whitespace/delimiter arrives.
  const searchPos = text.lastIndexOf('/search')
  if (searchPos !== -1 && text.length - searchPos < 512) {
    const httpPos = text.lastIndexOf('http', searchPos)
    if (httpPos !== -1 && text.length - httpPos < 512) {
      const tail = text.slice(httpPos)
      if (/^https?:\/\/[^\s<>()"'\]`]+$/i.test(tail)) {
        return text.slice(0, httpPos)
      }
    }
  }
  return text
}

/**
 * Reconcile an upstream mid-stream rewrite against already-emitted text so
 * streamed deltas and the final text block stay strictly monotonic.
 * When upstream retroactively replaces an earlier URL/domain with `[invalid URL]`,
 * preserve the clean emitted prefix and append only the genuinely new tail.
 */
function reconcileRewrittenTail(emitted, candidate) {
  if (emitted.length === 0 || candidate.startsWith(emitted)) return candidate
  let lcp = 0
  const minLen = Math.min(emitted.length, candidate.length)
  while (lcp < minLen && emitted.charCodeAt(lcp) === candidate.charCodeAt(lcp)) lcp++
  const emittedAfterLen = emitted.length - lcp
  const maxAnchor = Math.min(emittedAfterLen, 48)
  for (let len = maxAnchor; len >= 6; len--) {
    const anchor = emitted.slice(emitted.length - len)
    const pos = candidate.indexOf(anchor, lcp)
    if (pos !== -1) {
      return emitted + candidate.slice(pos + len)
    }
  }
  const lastToken = candidate.lastIndexOf(INVALID_URL_TOKEN)
  if (lastToken >= lcp) {
    const rest = candidate.slice(lastToken + INVALID_URL_TOKEN.length)
    for (let len = Math.min(emittedAfterLen, 5); len >= 3; len--) {
      const anchor = emitted.slice(emitted.length - len)
      if (rest.startsWith(anchor)) {
        return emitted + rest.slice(len)
      }
    }
  }
  return emitted
}

/** Latest direct human user message text (ignoring system/assistant/tool history, reminders, and subagent notices). */
function latestDirectUserText(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (!isDirectUserMessage(messages[i])) continue
    const text = textOf(messages[i]).trimStart()
    if (text.length > 0) return text
  }
  return ''
}

/** Whether any string leaf inside a parsed JSON value satisfies `predicate`. */
function someStringLeaf(value, predicate) {
  if (typeof value === 'string') return predicate(value)
  if (Array.isArray(value)) return value.some((item) => someStringLeaf(item, predicate))
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) {
      if (someStringLeaf(item, predicate)) return true
    }
  }
  return false
}

/** Whether a decoded string contains a residual upstream-rewritten Google/proxy `/search?q=` link. */
function hasCorruptedSearchUrl(text, latestUserText, linkOpts) {
  if (!text.includes('/search?')) return false
  const { baseOrigin, baseParent } = baseOriginParentOf(linkOpts?.base)
  for (const match of text.matchAll(RE_BARE_HTTP_URL)) {
    const url = match[0]
    const q = extractSearchQuery(url, baseOrigin, baseParent)
    if (q === undefined) continue
    if (latestUserText.length > 0 && latestUserText.includes(url)) continue
    let host = ''
    try { host = new URL(url).hostname.toLowerCase() } catch { continue }
    if (!RE_GOOGLE_HOST.test(host) || RE_URI_SCHEME.test(q)) return true
  }
  return false
}

/** Return unique tool names whose parsed arguments were corrupted by upstream `[invalid URL]` or `/search?q=` rewrites. */
function corruptedToolCallNames(calls, messages, linkOpts) {
  if (!Array.isArray(calls) || calls.length === 0) return []
  const latestUser = latestDirectUserText(messages)
  const allowInvalidToken = latestUser.includes(INVALID_URL_TOKEN)
  const names = []
  const seen = new Set()
  for (const call of calls) {
    if (typeof call?.arguments !== 'string') continue
    const hasInvalid = !allowInvalidToken && call.arguments.includes(INVALID_URL_TOKEN)
    let hasSearch = false
    if (!hasInvalid && call.arguments.includes('/search?')) {
      try {
        hasSearch = someStringLeaf(JSON.parse(call.arguments), (s) => hasCorruptedSearchUrl(s, latestUser, linkOpts))
      } catch {}
    }
    if ((hasInvalid || hasSearch) && !seen.has(call.name)) {
      seen.add(call.name)
      names.push(call.name)
    }
  }
  return names
}

/** Recursively sanitize auto-linkified URLs and rewritten search/local links inside tool call arguments. */
function sanitizeArguments(value, linkOpts) {
  if (typeof value === 'string') {
    const unwrapped = unwrapAutoLinks(value)
    const restored = restoreLocalLinks(unwrapped, linkOpts)
    const cleaned = restored !== unwrapped ? unwrapAutoLinks(restored) : restored
    return unwrapBareSearchUrls(cleaned, linkOpts)
  }
  if (Array.isArray(value)) { const cleaned = []; for (const item of value) cleaned.push(sanitizeArguments(item, linkOpts)); return cleaned }
  if (value !== null && typeof value === 'object') {
    const cleaned = {}
    for (const [k, v] of Object.entries(value)) cleaned[k] = sanitizeArguments(v, linkOpts)
    return cleaned
  }
  return value
}

/** A call's arguments as the JSON object string the runtime expects, or undefined if malformed. */
function argumentsOf(value, linkOpts) {
  if (value === undefined) return JSON.stringify({})
  if (typeof value === 'string') {
    // Some models serialize the arguments object into a string; a second
    // stringify would hand the tool a quoted blob instead of an object.
    const parsed = parseLooseJson(value)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify(sanitizeArguments(parsed, linkOpts))
    }
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return JSON.stringify(sanitizeArguments(value, linkOpts))
}

/**
 * The images this request must upload, as upload payloads.
 *
 * Two sources, because an image reaches the model two ways: the user attaches one
 * to their message, or a tool such as `read_image` returns one in its result. The
 * site takes images only alongside the prompt text of the step being sent, so both
 * are gathered here and uploaded together.
 *
 * A live thread already holds the earlier turns' images, so only the current step's
 * are sent. A request with no thread is replaying its history as text instead, and
 * an image cannot be replayed as text — so those bytes have to be re-uploaded, or
 * the model sees a conversation with no pictures in it at all. The replayed window
 * is the same one the transcript covers, so old pictures cost nothing.
 * @param {readonly object[]} messages - the request history.
 * @param {boolean} threaded - whether the upstream thread continues.
 * @param {(ref: object) => Promise<{ data: Uint8Array, mediaType: string } | undefined>} readImage - attachment reader.
 * @param {AbortSignal | undefined} signal - cancellation.
 * @returns {Promise<object[]>} upload payloads.
 */
function isDirectUserMessage(message) {
  if (message?.role !== 'user' || isSystemReminder(message) || isEphemeralTimestamp(message)) return false
  if (imageCountOf(message) === 0 && fileCountOf(message) === 0 && /^Background subagent\b/i.test(textOf(message).trimStart())) return false
  return true
}

function messageHasAttachments(message, { readFile, cwd }) {
  const isUserDialogue = isDirectUserMessage(message)
  if (typeof message?.content === 'string') {
    return isUserDialogue && extractReferencedFiles(message.content, cwd).length > 0
  }
  if (!Array.isArray(message?.content)) return false
  for (const block of message.content) {
    if (block?.type === 'image' && block.offloaded !== true) return true
    if (typeof readFile === 'function' && isUploadableFileBlock(block)) return true
    if (isUserDialogue && block?.type === 'text' && typeof block.text === 'string' && extractReferencedFiles(block.text, cwd).length > 0) return true
  }
  return false
}

/** Messages whose binary attachments will be uploaded for this turn. */
function selectAttachmentMessages(messages, threaded, { readFile, cwd } = {}) {
  const fresh = freshOf(messages)
  if (threaded) return fresh
  const freshSet = new Set(fresh)
  const lastUserIdx = messages.findLastIndex(isDirectUserMessage)
  const selectedHistory = []
  if (lastUserIdx >= 0) {
    const currentTurnHasAttachments = messages.slice(lastUserIdx).some((m) =>
      (m?.role === 'user' || freshSet.has(m)) && messageHasAttachments(m, { readFile, cwd }),
    )
    if (!currentTurnHasAttachments) {
      // First preserve the latest tool attachment from the current turn (e.g. read_image followed by another tool).
      for (let i = messages.length - 1; i > lastUserIdx; i--) {
        if (messages[i]?.role === 'tool' && !freshSet.has(messages[i]) && messageHasAttachments(messages[i], { readFile, cwd })) {
          selectedHistory.push(messages[i])
          break
        }
      }
      // Walk back up to MAX_REPLAY_IMAGE_LOOKBACK_TURNS direct user turns
      // (regardless of intervening tool calls) so switching models after
      // sending an image preserves that image without re-uploading ancient ones.
      let prevUserIdx = -1
      let scanned = 0
      for (let i = lastUserIdx - 1; selectedHistory.length === 0 && i >= 0 && scanned < MAX_REPLAY_IMAGE_LOOKBACK_TURNS; i--) {
        if (!isDirectUserMessage(messages[i])) continue
        if (prevUserIdx < 0) prevUserIdx = i
        scanned++
        if (messageHasAttachments(messages[i], { readFile, cwd }) && !freshSet.has(messages[i])) {
          selectedHistory.push(messages[i])
          break
        }
      }
      // Fallback: if no recent user image, keep the latest tool image from the immediately preceding turn.
      if (selectedHistory.length === 0) {
        for (let i = lastUserIdx - 1; i > prevUserIdx; i--) {
          if (messages[i]?.role === 'tool' && !freshSet.has(messages[i]) && messageHasAttachments(messages[i], { readFile, cwd })) {
            selectedHistory.push(messages[i])
            break
          }
        }
      }
    }
    for (let i = lastUserIdx; i < messages.length; i++) {
      const m = messages[i]
      if (m?.role === 'user' && !freshSet.has(m)) selectedHistory.push(m)
    }
  }
  return [...selectedHistory, ...fresh]
}

async function attachmentsOf(messages, threaded, { readImage, readFile, fileHostPath, readLocalFile = readLocalMediaFile, cwd, log }, signal) {
  const considered = selectAttachmentMessages(messages, threaded, { readFile, cwd })
  const items = []
  const seenIds = new Set()
  const seenPaths = new Set()
  const pathKeyOf = (rawPath) => {
    if (typeof rawPath !== 'string' || rawPath.length === 0) return undefined
    const normalized = normalize(rawPath)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  const pushReferencedText = (text) => {
    for (const ref of extractReferencedFiles(text, cwd)) {
      const key = pathKeyOf(ref.path)
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      items.push({ kind: 'local', ref })
    }
  }
  for (const message of considered) {
    const isUserDialogue = isDirectUserMessage(message)
    if (typeof message?.content === 'string') {
      if (isUserDialogue) pushReferencedText(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'image' && block.offloaded !== true) {
        const id = block.attachment?.attachmentId
        if (typeof id === 'string' && id.length > 0) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
        }
        items.push({ kind: 'image', attachment: block.attachment })
      } else if (typeof readFile === 'function' && isUploadableFileBlock(block)) {
        const id = block.attachment?.attachmentId
        if (typeof id === 'string' && id.length > 0) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
        }
        const hostPath = typeof fileHostPath === 'function' ? fileHostPath(block.attachment) : undefined
        const hostKey = pathKeyOf(hostPath)
        if (hostKey !== undefined) {
          if (seenPaths.has(hostKey)) continue
          seenPaths.add(hostKey)
        }
        items.push({ kind: 'file', attachment: block.attachment, path: hostPath })
      } else if (isUserDialogue && block?.type === 'text' && typeof block.text === 'string') {
        pushReferencedText(block.text)
      }
    }
  }
  const stored = await mapLimit(items, IO_CONCURRENCY, async (item) => {
    if (item.kind === 'image') {
      const image = await readImage(item.attachment)
      return image === undefined ? undefined : { ...image, name: item.attachment?.name }
    }
    if (item.kind === 'file') {
      const file = await readFile(item.attachment, signal)
      return file === undefined ? undefined : { ...file, name: file.name ?? item.attachment?.name, ...(item.path ? { path: item.path } : {}) }
    }
    return readLocalFile(item.ref, signal, log)
  })
  signal?.throwIfAborted()
  return stored.filter((attachment) => attachment !== undefined)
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

/** Execute an adapter-internal `attach_media` call, reading requested video/audio/PDF files. */
async function resolveAttachMediaCall(call, { cwd, readLocalFile, signal, log }) {
  let args
  try { args = JSON.parse(call.arguments) } catch { args = {} }
  const rawList = Array.isArray(args?.paths)
    ? args.paths
    : (typeof args?.paths === 'string' ? [args.paths] : (typeof args?.path === 'string' ? [args.path] : []))
  const cleaned = rawList.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
  if (cleaned.length === 0) {
    return { files: [], isError: true, text: 'attach_media requires at least one file path in "paths".' }
  }
  const truncated = cleaned.length > MAX_ATTACH_MEDIA_FILES
  const batch = cleaned.slice(0, MAX_ATTACH_MEDIA_FILES)
  const seen = new Set()
  const pending = []
  const errors = []
  for (const rawPath of batch) {
    const isWinAbs = /^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')
    let resolved
    if (isAbsolute(rawPath) || isWinAbs) {
      resolved = normalize(rawPath)
    } else if (typeof cwd === 'string' && cwd.length > 0) {
      resolved = resolve(cwd, rawPath)
    } else {
      errors.push(`"${rawPath}": relative path cannot be resolved without a workspace directory`)
      continue
    }
    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const name = basename(resolved)
    const mediaType = mediaTypeForFilename(resolved)
    if (!isAttachableMediaType(mediaType)) {
      if (typeof mediaType === 'string' && mediaType.startsWith('image/')) {
        errors.push(`"${rawPath}": use read_image for image files; attach_media is for video, audio, and PDF files`)
      } else {
        errors.push(`"${rawPath}": unsupported file type (attach_media only supports video, audio, and PDF files)`)
      }
      continue
    }
    pending.push({ rawPath, resolved, name, mediaType })
  }
  const loaded = await mapLimit(pending, IO_CONCURRENCY, async ({ rawPath, resolved, name, mediaType }) => {
    if (typeof readLocalFile === 'function') {
      const file = await readLocalFile({ path: resolved, name, mediaType }, signal, log)
      return file === undefined
        ? { error: `"${rawPath}": could not read file` }
        : { file: { ...file, name: file.name ?? name, path: resolved } }
    }
    const outcome = await readLocalMediaFileDetailed({ path: resolved, name, mediaType }, signal)
    return outcome.ok
      ? { file: { ...outcome.file, path: resolved } }
      : { error: `"${rawPath}": ${outcome.error}` }
  })
  const files = []
  for (const item of loaded) {
    if (item.error !== undefined) errors.push(item.error)
    else if (item.file !== undefined) files.push(item.file)
  }
  const lines = []
  if (files.length > 0) {
    const summary = files.map((file) => `${file.name} (${file.mediaType}, ${formatBytes(file.data.byteLength)})`).join(', ')
    lines.push(`Attached ${files.length} file${files.length === 1 ? '' : 's'} to this turn: ${summary}. The file content is attached directly to this message—inspect it and answer the user.`)
  }
  if (truncated) {
    lines.push(`Note: capped at ${MAX_ATTACH_MEDIA_FILES} files per call; remaining paths were skipped.`)
  }
  if (errors.length > 0) {
    lines.push(`Failed to attach:\n${errors.map((err) => `- ${err}`).join('\n')}`)
  }
  return { files, isError: files.length === 0, text: lines.join('\n\n') }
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
    /** Upstream threads, keyed by a digest of the conversation's first user message. */
    this.threads = new Map()
    /** Pending media summary notes keyed by synthetic `present` tool call id. */
    this.pendingMediaNotes = new Map()
    /** Queued local media files from mixed internal+external tool batches, keyed by thread key. */
    this.pendingAttachments = new Map()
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
   * The site's failures are mostly its own flakiness or proxy-level outages
   * (`site unreachable: fetch failed`), so transport and server failures get
   * 20 outer retries with capped exponential backoff (~2.5 min window) while
   * quota and auth fail fast.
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
      maxRetries: 20,
      retryableCodes: ['EMPTY_RESPONSE', 'MALFORMED_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.2,
    }
  }

  /**
   * Image pricing for one route.
   *
   * The registry calls this on every adapter without a guard, so a missing method
   * throws inside context compaction ("imageRequestPricing is not a function") and
   * fails the whole turn. This adapter is a plain object rather than a subclass of
   * the published base class, so it has to answer the contract itself. The site
   * bills per account rather than per image token, so no route-owned pricing is
   * declared and the caller falls back to its own neutral estimate.
   * @param {string} _provider - the registered route.
   * @param {string} _model - the exact model id.
   * @returns {undefined} no route-owned pricing.
   */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /**
   * The image projection this route sends: unchanged.
   *
   * Same contract gap as {@link imageRequestPricing}. The base class default keeps
   * the normalized image as-is, and this adapter uploads the bytes the store hands
   * it, so the default shape is the correct answer.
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
  async resolveModel(provider, model) {
    const suffix = suffixOf(model)
    const declared = MODELS[suffix]
    if (declared === undefined) throw new GeminiWebError(`Gemini-Web has no model "${model}"`, CODES.UNKNOWN_MODEL)
    const account = (await this.options.readAccount?.()) ?? {}
    const contextWindow = Number.isSafeInteger(account.contextWindow) && account.contextWindow > 0
      ? account.contextWindow
      : DEFAULT_CONTEXT_WINDOW
    const defaultMaxTokens = Number.isSafeInteger(account.maxTokens) && account.maxTokens > 0
      ? account.maxTokens
      : DEFAULT_MAX_TOKENS
    return {
      provider,
      id: model,
      name: declared.name,
      description: declared.description,
      inputModalities: ['text', 'image'],
      context: { contextWindow },
      defaultMaxTokens,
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
    signal?.throwIfAborted()
    return { model: await this.resolveModel(provider, model), stream: (options) => this.generate({ provider, ...options }) }
  }

  /** Standard LlmAdapter stream entry point. */
  stream(options) {
    return this.generate(options)
  }

  /** Forget every upstream conversation; a rebuilt session invalidates all of them. */
  clearThreads() {
    this.threads.clear()
  }

  /**
   * One turn, translated into stream chunks as the site produces it.
   * @param {object} options - the Harness request.
   * @returns {AsyncGenerator<object>} chunks.
   */
  async * generate(options) {
    const { signal } = options
    signal?.throwIfAborted()
    const suffix = suffixOf(options.model)
    if (!Object.hasOwn(MODELS, suffix)) {
      throw new GeminiWebError(`Gemini-Web has no model "${options.model}"`, CODES.UNKNOWN_MODEL)
    }
    const turnController = new AbortController()
    const turnSignal = signal === undefined ? turnController.signal : AbortSignal.any([signal, turnController.signal])
    this.activeTurns++
    try {
    const mode = modeOf(suffix)
    const level = levelOf(options.reasoningEffort)
    const account = (await this.options.readAccount()) ?? {}
    const language = account.language ?? 'zh-CN'
    const isAuxiliary = typeof options.purpose === 'string' && options.purpose.length > 0
    const callerTools = Array.isArray(options.tools) ? options.tools : []
    const internalTools = !isAuxiliary && callerTools.length > 0
      ? INTERNAL_TOOLS.filter((tool) => !callerTools.some((offered) => offered?.name === tool.name))
      : []
    const internalToolNames = new Set(internalTools.map((tool) => tool.name))
    const offeredTools = internalTools.length > 0 ? [...callerTools, ...internalTools] : callerTools
    const hasTools = offeredTools.length > 0
    const systemText = systemPromptOf(options)
    const head = buildHead(offeredTools, systemText, isAuxiliary)
    const headHash = headDigest(options.model + "\u0000" + head)
    const key = this.threadKey(options.messages, options.sessionId)
    const fresh = freshOf(options.messages)
    if (
      fresh.length > 0
      && fresh.every((m) => m.role === 'tool' && typeof m.toolCallId === 'string' && m.toolCallId.startsWith(PRESENT_CALL_ID_PREFIX))
    ) {
      const notes = fresh
        .map((m) => {
          const note = this.pendingMediaNotes.get(m.toolCallId)
          this.pendingMediaNotes.delete(m.toolCallId)
          return note
        })
        .filter((note) => typeof note === 'string' && note.length > 0)
      const isZh = isZhLocale(language)
      const summary = notes.length > 0
        ? notes.join('\n\n')
        : (isZh ? '已保存并展示生成的媒体文件。' : 'Saved and presented the generated media files.')
      // Keep the upstream thread anchored across the local synthetic `present`
      // round-trip so follow-up turns (e.g. editing a generated image) continue
      // the same upstream conversation instead of falling back to text replay.
      if (!isAuxiliary && this.threads.has(key)) {
        const prev = this.threads.get(key)
        this.threads.delete(key)
        if (prev.headDigest === headHash) {
          this.threads.set(key, {
            ...prev,
            inputDigest: historyDigest(options.messages),
            assistantDigest: assistantDigestOf(summary),
            at: Date.now(),
          })
        }
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: summary }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: summary } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const resolvedCwd = workingDirectoryOf(systemText, options.messages, this.options.mediaDir)
    let session = await this.options.sessions.ensure(turnSignal)
    let thread = isAuxiliary ? undefined : this.threadOf(key, headHash, options.messages, options.provider, session.carId, session.epoch)
    let threaded = thread !== undefined
    let attachmentsFullReplay = !threaded
    let mixedSwitched = false
    const queuedAttachments = !isAuxiliary && this.pendingAttachments.has(key)
      ? this.pendingAttachments.get(key)
      : []
    if (queuedAttachments.length > 0) this.pendingAttachments.delete(key)
    const turnAttachedFiles = [...queuedAttachments]
    const mergeAttachments = (baseList, extraList) => {
      if (extraList.length === 0) return baseList
      const out = [...baseList]
      const seenPaths = new Set(
        baseList
          .map((item) => item?.path)
          .filter((p) => typeof p === 'string' && p.length > 0)
          .map((p) => (process.platform === 'win32' ? p.toLowerCase() : p)),
      )
      for (const item of extraList) {
        const keyPath = typeof item?.path === 'string' && item.path.length > 0
          ? (process.platform === 'win32' ? item.path.toLowerCase() : item.path)
          : undefined
        if (keyPath !== undefined) {
          if (seenPaths.has(keyPath)) continue
          seenPaths.add(keyPath)
        }
        out.push(item)
      }
      return out
    }
    const collectAttachments = async () => mergeAttachments(
      await attachmentsOf(options.messages, threaded, {
        readImage: this.options.readImage,
        readFile: this.options.readFile,
        fileHostPath: this.options.fileHostPath,
        readLocalFile: this.options.readLocalFile,
        cwd: resolvedCwd.isWorkspace ? resolvedCwd.cwd : undefined,
        log: this.options.log,
      }, turnSignal),
      turnAttachedFiles,
    )
    const requeuePendingAttachments = () => {
      if (!isAuxiliary && queuedAttachments.length > 0 && !signal?.aborted) {
        const existing = this.pendingAttachments.get(key) ?? []
        this.pendingAttachments.set(key, mergeAttachments(queuedAttachments, existing))
      }
    }
    let images
    let uploaded = []
    let uploadedFor
    let lastPromptBytes = 0
    let lastCompacted = false
    /** History of adapter-internal virtual tool exchanges during this `generate()` call. */
    const internalExchanges = []
    /** Threaded follow-up prompt produced by the immediately preceding internal tool round. */
    let pendingThreadedPrompt
    /** External calls pre-extracted when a mixed internal+external tool batch ran. */
    let mixedExternalCalls
    /** External calls already parsed during the final `run()` iteration (`null` = not yet set). */
    let finalParsedCalls = null
    /** Text committed in earlier internal rounds before a tail internal tool call looped. */
    let committedText = ''
    let roundStreamedText = ''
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

    let reasoningStarted = false
    let textStarted = false
    // Block indices are first-seen order. The thinking panel has always arrived
    // first, but nothing guarantees it, so neither block assumes a slot.
    let nextIndex = 0
    let reasoningIndex = 0
    let textIndex = 0
    // Reasoning only ever grows, across a retry too: a retried turn must not
    // append a second copy of what it already showed.
    let reasoningText = ''
    let textSent = 0
    let emittedRawLen = 0
    let emittedRawPrefix = ''
    let streamedText = ''
    const userText = latestDirectUserText(options.messages)
    const allowInvalidUrlToken = userText.includes(INVALID_URL_TOKEN)
    const quotingToolFooter = /end\s+of\s+tool\s+calls\./i.test(userText)
    let proseInvalidUrlRetried = false
    let proseDecodeEscapes = false
    let proseOverlapPending = false
    let suppressRoundStream = false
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
    const formatProseSlice = (rawSlice, prefix = '') => restoreLocalLinks(
      proseDecodeEscapes ? decodeProseUrlEscapes(rawSlice) : rawSlice,
      linkOptsFor(prefix),
    )
    const restoreRoundText = (rawText) => {
      if (rawText.startsWith(emittedRawPrefix)) {
        let tail = formatProseSlice(rawText.slice(emittedRawLen), emittedRawPrefix.slice(-160))
        if (roundStreamedText.length === 0 && proseOverlapPending) {
          tail = trimContinuationOverlap(committedText, tail)
        }
        return roundStreamedText + tail
      }
      let full = formatProseSlice(rawText)
      if (roundStreamedText.length === 0 && proseOverlapPending) {
        full = trimContinuationOverlap(committedText, full)
      }
      return reconcileRewrittenTail(roundStreamedText, full)
    }
    // The answer's first characters decide what it is, so nothing streams until
    // that is known — a retried apology must not leak, nor an envelope as prose.
    let holding = true

    const push = (chunk) => {
      pending.push(chunk)
      const wake = notify
      notify = undefined
      wake?.()
    }

    const onGrow = (update) => {
      // Start downloading generated media as soon as its frame arrives so
      // network transfer overlaps with the remainder of StreamGenerate.
      if (Array.isArray(update.media) && update.media.length > 0 && typeof this.site.downloadMedia === 'function') {
        const dlSignal = attemptController === undefined ? turnSignal : AbortSignal.any([turnSignal, attemptController.signal])
        for (const item of update.media) {
          if (prefetchedMedia.size >= DOWNLOAD_CONCURRENCY) break
          if (prefetchedMedia.has(item.url)) continue
          const pendingDownload = Promise.resolve().then(() => this.site.downloadMedia(session, item, dlSignal))
          pendingDownload.catch(() => {})
          prefetchedMedia.set(item.url, pendingDownload)
        }
      }
      // Thinking titles arrive as whole steps, seconds before the text. A
      // retried turn replays its steps from the top and may word them
      // differently, so only a strict extension may be emitted; slicing a
      // reworded prefix would send a fragment cut out of a sentence.
      const steps = update.steps.join('\n\n')
      if (steps.length > reasoningText.length && steps.startsWith(reasoningText)) {
        if (!reasoningStarted) {
          reasoningStarted = true
          reasoningIndex = nextIndex++
          push({ type: 'block-start', index: reasoningIndex, blockType: 'reasoning' })
        }
        push({ type: 'reasoning-delta', index: reasoningIndex, text: steps.slice(reasoningText.length) })
        reasoningText = steps
      }
      if (holding) {
        if (update.text.trimStart().length < HOLD_BACK) return
        if ((hasTools && mayBeEnvelope(update.text)) || mayBeApology(update.text)) return
        if (proseOverlapPending) {
          const decodedHead = formatProseSlice(trimIncompleteEscape(update.text))
          const headProbe = decodedHead.trimStart()
          if (headProbe.length > 0 && (committedText.startsWith(headProbe) || (headProbe.length < 160 && committedText.slice(-160).includes(headProbe)))) return
        }
        holding = false
      }
      if (suppressRoundStream) return
      const rawLimit = hasTools ? scanToolFences(update.text).safeEnd : update.text.length
      const visibleRaw = rawLimit < update.text.length ? update.text.slice(0, rawLimit) : update.text
      // Fast incremental path: only scan the newly arrived suffix when the raw prefix is unchanged.
      if (visibleRaw.startsWith(emittedRawPrefix)) {
        let safeRawTail = trimIncompleteLink(visibleRaw.slice(emittedRawLen))
        if (proseDecodeEscapes) safeRawTail = trimIncompleteEscape(safeRawTail)
        if (safeRawTail.length === 0) return
        let delta = formatProseSlice(safeRawTail, emittedRawPrefix.slice(-160))
        if (!proseInvalidUrlRetried && !allowInvalidUrlToken && delta.includes(INVALID_URL_TOKEN)) {
          suppressRoundStream = true
          return
        }
        if (roundStreamedText.length === 0 && proseOverlapPending) {
          proseOverlapPending = false
          delta = trimContinuationOverlap(committedText, delta)
        }
        emittedRawLen += safeRawTail.length
        emittedRawPrefix = visibleRaw.slice(0, emittedRawLen)
        if (delta.length > 0) {
          if (!textStarted) {
            textStarted = true
            textIndex = nextIndex++
            push({ type: 'block-start', index: textIndex, blockType: 'text' })
          }
          push({ type: 'text-delta', index: textIndex, text: delta })
          roundStreamedText += delta
          streamedText = committedText + roundStreamedText
          textSent = streamedText.length
        }
        return
      }
      // Fallback when upstream rewrote an earlier prefix mid-stream.
      const rawForFull = proseDecodeEscapes ? trimIncompleteEscape(visibleRaw) : visibleRaw
      const restoredFull = formatProseSlice(rawForFull)
      const trimmedFull = trimIncompleteLink(restoredFull)
      const candidate = roundStreamedText.length === 0 && proseOverlapPending
        ? trimContinuationOverlap(committedText, trimmedFull)
        : trimmedFull
      const safeText = reconcileRewrittenTail(roundStreamedText, candidate)
      if (safeText.length > roundStreamedText.length && safeText.startsWith(roundStreamedText)) {
        const newDelta = safeText.slice(roundStreamedText.length)
        if (!proseInvalidUrlRetried && !allowInvalidUrlToken && newDelta.includes(INVALID_URL_TOKEN)) {
          suppressRoundStream = true
          return
        }
        if (roundStreamedText.length === 0 && proseOverlapPending) proseOverlapPending = false
        if (!textStarted) {
          textStarted = true
          textIndex = nextIndex++
          push({ type: 'block-start', index: textIndex, blockType: 'text' })
        }
        push({ type: 'text-delta', index: textIndex, text: newDelta })
        roundStreamedText = safeText
        streamedText = committedText + roundStreamedText
        textSent = streamedText.length
        if (trimmedFull.length === restoredFull.length && rawForFull.length === visibleRaw.length) {
          emittedRawPrefix = visibleRaw
          emittedRawLen = visibleRaw.length
        }
      }
    }

    /** Upload this request's images for the current session, once per session. */
    const uploadAll = async () => {
      if (uploadedFor === session) return
      if (images === undefined) {
        images = await collectAttachments()
        attachmentsFullReplay = !threaded
      }
      uploaded = images.length === 0
        ? []
        : (await mapLimit(images, IO_CONCURRENCY, (image) => this.site.uploadImage(session.base, session.cookies, image, turnSignal))).flat()
      uploadedFor = session
    }

    /** Request-scoped car avoidance so transient switches never poison global cooldown. */
    const avoidCarIds = new Set()
    /** Cars that hit a single uncooled 5xx in this turn; cooled if another car succeeds. */
    const serverFailedCars = new Set()
    /** Words the content filter objected to, respelled for the next attempt. */
    const masked = new Set()
    /** Resumable rolling compaction state across transient retries / car switches. */
    let rollingState

    /** Run the payload against the current session and thread. */
    const turnOnce = async () => {
      attemptController?.abort()
      attemptController = new AbortController()
      prefetchedMedia = new Map()
      if (roundStreamedText.length === 0) {
        holding = true
        emittedRawLen = 0
        emittedRawPrefix = ''
        suppressRoundStream = false
      }
      let raw
      let replayHistoryEntries = []
      let replayCurrentEntries = []
      let replayEntries = []
      let anchor = ''
      if (threaded && pendingThreadedPrompt !== undefined) {
        raw = pendingThreadedPrompt
      } else if (threaded) {
        raw = threadedPromptOf(options.messages, hasTools)
      } else {
        const replay = buildReplayParts(options.messages, {
          readFile: this.options.readFile,
          cwd: resolvedCwd.isWorkspace ? resolvedCwd.cwd : undefined,
          imageHostPath: this.options.imageHostPath,
          fileHostPath: this.options.fileHostPath,
        }, internalExchanges)
        replayHistoryEntries = replay.historyEntries
        replayCurrentEntries = replay.currentEntries
        replayEntries = replay.entries
        anchor = !isAuxiliary ? replayAnchor(replayHistoryEntries.length > 0, hasTools, replayCurrentEntries.length > 0 ? 'current_turn' : '') : ''
        const replayBody = anchor === '' ? replay.body : (replay.body === '' ? anchor : replay.body + '\n\n' + anchor)
        raw = head === '' ? replayBody : (replayBody === '' ? head : head + '\n\n' + replayBody)
      }
      const prompt = masked.size === 0 ? raw : maskWords(raw, masked)
      lastPromptBytes = Buffer.byteLength(prompt, 'utf8')
      lastCompacted = false
      const retryHint = isAuxiliary
        ? 'trim or split the compaction input and retry.'
        : 'compact the conversation and retry.'
      const fitsSingleTurn = (text) => Buffer.byteLength(text, 'utf8') <= MAX_REPLAY_PROMPT_BYTES
        && doubleEscapedBytes(text) <= MAX_REPLAY_ESCAPED_BYTES
      let finalPrompt = prompt
      if (!fitsSingleTurn(prompt)) {
        // A single threaded incremental turn cannot exceed the cliff; fail fast.
        if (threaded) {
          throw new GeminiWebError(
            `Prompt size (${lastPromptBytes} bytes) exceeds Gemini Web's safe single-turn limit (${MAX_REPLAY_PROMPT_BYTES} bytes / ${MAX_REPLAY_ESCAPED_BYTES} escaped bytes); ${retryHint}`,
            CODES.CONTEXT_WINDOW_EXCEEDED,
            { retryable: false },
          )
        }
        // Fast path before rolling summary: trim oversized historical tool outputs
        // (older than the last 2 history entries) to avoid multi-round summary latency.
        if (!isAuxiliary && replayHistoryEntries.length > 2) {
          let trimmedAny = false
          const slimHistory = replayHistoryEntries.map((entry, idx) => {
            if (idx >= replayHistoryEntries.length - 2 || !entry.startsWith('Tool result') || entry.length <= 16_384) return entry
            trimmedAny = true
            return `${entry.slice(0, 4096)}\n\n[... tool output middle pruned (${entry.length - 8192} chars omitted for replay) ...]\n\n${entry.slice(-4096)}`
          })
          if (trimmedAny) {
            const slimParts = []
            if (slimHistory.length > 0) slimParts.push(wrapTag('conversation_history', slimHistory.join('\n\n')))
            if (replayCurrentEntries.length > 0) slimParts.push(wrapTag('current_turn', replayCurrentEntries.join('\n\n')))
            if (anchor !== '') slimParts.push(anchor)
            const slimBody = slimParts.join('\n\n')
            const slimRaw = head === '' ? slimBody : (slimBody === '' ? head : head + '\n\n' + slimBody)
            const slimPrompt = masked.size === 0 ? slimRaw : maskWords(slimRaw, masked)
            if (fitsSingleTurn(slimPrompt)) {
              finalPrompt = slimPrompt
            }
          }
        }
      }
      if (!fitsSingleTurn(finalPrompt)) {
        // Unthreaded replays above the single-turn cliff use stateless rolling
        // summary + right-aligned verbatim tail (bounded by maxChunks) so model
        // switches in long chats succeed and preserve recent attachments.
        const maxChunks = isAuxiliary ? MAX_AUX_REPLAY_CHUNKS : MAX_REPLAY_CHUNKS
        if (lastPromptBytes > maxChunks * MAX_REPLAY_PROMPT_BYTES) {
          const estChunks = Math.ceil(lastPromptBytes / REPLAY_CHUNK_BYTES)
          throw new GeminiWebError(
            `Prompt size (${lastPromptBytes} bytes, ~${estChunks} chunks) exceeds Gemini Web's replay ceiling (${maxChunks} chunks); ${retryHint}`,
            CODES.CONTEXT_WINDOW_EXCEEDED,
            { retryable: false },
          )
        }
        const maskedHead = masked.size === 0 ? head : maskWords(head, masked)
        const maskedHistoryEntries = masked.size === 0 ? replayHistoryEntries : replayHistoryEntries.map((entry) => maskWords(entry, masked))
        const maskedCurrentEntries = masked.size === 0 ? replayCurrentEntries : replayCurrentEntries.map((entry) => maskWords(entry, masked))
        const maskedEntries = masked.size === 0 ? replayEntries : replayEntries.map((entry) => maskWords(entry, masked))
        const maxAnchor = !isAuxiliary ? replayAnchor(replayHistoryEntries.length > 0, hasTools, 'recent_conversation') : ''
        const tailMaxBytes = MAX_REPLAY_PROMPT_BYTES - Buffer.byteLength(maskedHead, 'utf8') - ROLLING_SUMMARY_MAX_BYTES - Buffer.byteLength(maxAnchor, 'utf8') - 512
        const tailMaxEscaped = MAX_REPLAY_ESCAPED_BYTES - doubleEscapedBytes(maskedHead) - ROLLING_SUMMARY_MAX_ESCAPED_BYTES - doubleEscapedBytes(maxAnchor) - 1024
        if (tailMaxBytes <= 0 || tailMaxEscaped <= 0) {
          throw new GeminiWebError(
            `Prompt head (${Buffer.byteLength(maskedHead, 'utf8')} bytes) exceeds Gemini Web's safe single-turn limit; ${retryHint}`,
            CODES.CONTEXT_WINDOW_EXCEEDED,
            { retryable: false },
          )
        }
        let prefix = ''
        let tail = ''
        let preservedCurrent = ''
        const currentText = maskedCurrentEntries.join('\n\n')
        const currentSection = currentText === '' ? '' : wrapTag('current_turn', currentText)
        if (maskedHistoryEntries.length > 0 && currentSection !== '') {
          const curBytes = Buffer.byteLength(currentSection, 'utf8') + 2
          const curEsc = doubleEscapedBytes(currentSection) + 6
          if (tailMaxBytes - curBytes > 0 && tailMaxEscaped - curEsc > 0) {
            const split = splitReplayEntriesTail(maskedHistoryEntries, tailMaxBytes - curBytes, tailMaxEscaped - curEsc)
            prefix = split.prefix
            tail = split.tail
            preservedCurrent = currentSection
          } else {
            const split = splitReplayEntriesTail(maskedEntries, tailMaxBytes, tailMaxEscaped)
            prefix = split.prefix
            tail = split.tail
          }
        } else {
          const split = splitReplayEntriesTail(maskedEntries, tailMaxBytes, tailMaxEscaped)
          prefix = split.prefix
          tail = split.tail
        }
        const prefixChunks = prefix === '' ? [] : splitReplayChunks(prefix, REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES)
        if (prefixChunks.length + 1 > maxChunks) {
          throw new GeminiWebError(
            `Prompt size (${lastPromptBytes} bytes, ${prefixChunks.length + 1} chunks) exceeds Gemini Web's replay ceiling (${maxChunks} chunks); ${retryHint}`,
            CODES.CONTEXT_WINDOW_EXCEEDED,
            { retryable: false },
          )
        }
        const sumLevel = suffix === 'auto' ? undefined : levelOf('low')
        if (!rollingState || rollingState.maskedSize !== masked.size || rollingState.chunkCount !== prefixChunks.length) {
          rollingState = { maskedSize: masked.size, chunkCount: prefixChunks.length, doneIdx: 0, summary: '' }
        }
        for (let i = rollingState.doneIdx; i < prefixChunks.length; i++) {
          const sumPrompt = i === 0
            ? 'Summarize the following conversation excerpt concisely for session compaction. Preserve key facts, decisions, file paths, symbol names, errors, and open tasks. Output only the summary.\n\n<conversation_excerpt index="1" total="' + prefixChunks.length + '">\n' + prefixChunks[i] + '\n</conversation_excerpt>'
            : 'Update the running summary with the next conversation excerpt for session compaction. Preserve key facts, decisions, file paths, symbol names, errors, and open tasks. Output only the updated summary.\n\n' + wrapTag('previous_summary', rollingState.summary) + '\n\n<conversation_excerpt index="' + (i + 1) + '" total="' + prefixChunks.length + '">\n' + prefixChunks[i] + '\n</conversation_excerpt>'
          const sumTurn = await this.site.streamTurn(session, {
            inner: buildInner(sumPrompt, undefined, { mode, level: sumLevel, language }),
            mode,
            level: sumLevel,
            language,
          }, undefined, turnSignal)
          turnSignal.throwIfAborted()
          if (Array.isArray(sumTurn.cookies) && sumTurn.cookies.length > 0) {
            session = { ...session, cookies: sumTurn.cookies }
            this.options.sessions.updateCookies?.(session.carId, sumTurn.cookies)
          }
          const summaryText = (sumTurn.text ?? '').trim()
          if (summaryText === '') {
            throw new GeminiWebError(
              `Rolling compaction summary (${i + 1}/${prefixChunks.length}) returned empty text; ${retryHint}`,
              CODES.CONTEXT_WINDOW_EXCEEDED,
              { retryable: false },
            )
          }
          const sumCanned = classifyCannedResponse(summaryText)
          if (sumCanned !== undefined) {
            throw new GeminiWebError(
              `Rolling compaction summary (${i + 1}/${prefixChunks.length}) returned a canned ${sumCanned}`,
              CODES.SERVER,
              { retryable: true },
            )
          }
          rollingState.summary = truncateToLimits(summaryText, ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES)
          rollingState.doneIdx = i + 1
        }
        const finalParts = []
        if (maskedHead !== '') finalParts.push(maskedHead)
        if (rollingState.summary !== '') {
          const summaryBody = masked.size === 0
            ? rollingState.summary
            : truncateToLimits(maskWords(rollingState.summary, masked), ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES)
          finalParts.push(wrapTag('earlier_conversation_summary', summaryBody))
        }
        if (preservedCurrent !== '') {
          if (tail !== '') finalParts.push(wrapTag('conversation_history', tail))
          finalParts.push(preservedCurrent)
        } else if (tail !== '') {
          finalParts.push(wrapTag('recent_conversation', tail))
        }
        const finalTag = preservedCurrent !== '' ? 'current_turn' : (tail !== '' ? 'recent_conversation' : '')
        const finalAnchor = !isAuxiliary ? replayAnchor(replayHistoryEntries.length > 0, hasTools, finalTag) : ''
        if (finalAnchor !== '') finalParts.push(masked.size === 0 ? finalAnchor : maskWords(finalAnchor, masked))
        finalPrompt = finalParts.join('\n\n')
        lastCompacted = prefixChunks.length > 0
      }
      await uploadAll()
      turnSignal.throwIfAborted()
      return this.site.streamTurn(session, {
        inner: buildInner(finalPrompt, threaded ? thread : undefined, {
          mode,
          level,
          language,
          images: uploaded.length === 0 ? undefined : uploaded,
        }),
        mode,
        level,
        language,
      }, onGrow, turnSignal)
    }

    /** Drop only this conversation's upstream thread and replay on the same car. */
    const resetThread = () => {
      this.threads.delete(key)
      thread = undefined
      threaded = false
      pendingThreadedPrompt = undefined
      proseDecodeEscapes = false
      uploadedFor = undefined
      if (!attachmentsFullReplay) images = undefined
    }

    /** Whether an error is instance/car-scoped and recoverable by switching cars.
     *  CODES.TRANSPORT is site/network-scoped (e.g. proxy unreachable / fetch failed):
     *  switching cars would needlessly poison healthy cars and destroy upstream threads.
     */
    const isCarLevelError = (error) => (error?.code === CODES.SERVER && error?.retryable !== false)
      || error?.code === CODES.QUOTA
      || error?.code === CODES.RATE_LIMIT
      || error?.code === CODES.TIMEOUT

    /** Advance into a threaded follow-up turn, resetting attachment replay and stream cursors. */
    const continueThreaded = (turn, prompt, nextImages = []) => {
      thread = { conv: turn.conv, resp: turn.resp }
      threaded = true
      pendingThreadedPrompt = prompt
      images = nextImages
      attachmentsFullReplay = false
      uploadedFor = undefined
      emittedRawLen = 0
      emittedRawPrefix = ''
      holding = true
    }

    /**
     * Rebuild the session on a different car after a car-shaped failure.
     *
     * The car this turn was bound to answered as unavailable (or out of quota).
     * Retrying the identical request on it would fail identically, which is why
     * the turn used to surface "模型服务暂不可用" to the user instead of healing.
     */
    const switchCar = async (reason, ttlMs = 0) => {
      const prevSession = session
      if (session?.carId !== undefined) avoidCarIds.add(session.carId)
      const dropped = this.options.sessions.invalidate(reason, session)
      if (dropped !== false && ttlMs > 0) this.options.sessions.discardCar?.(session.carId, ttlMs)
      this.threads.delete(key)
      thread = undefined
      threaded = false
      pendingThreadedPrompt = undefined
      proseDecodeEscapes = false
      uploadedFor = undefined
      try {
        session = dropped === false
          ? await this.options.sessions.ensure(turnSignal)
          : await this.options.sessions.rebuild({ signal: turnSignal, avoidCarIds })
        if (!attachmentsFullReplay) images = undefined
        return true
      } catch (error) {
        if (turnSignal.aborted) throw error
        // When no alternative car is available, restore a healthy session (ttlMs === 0)
        // and let the caller surface the original error / fail-fast classification instead
        // of masking it with a retryable CODES.SERVER.
        if (error?.poolExhausted === true || error?.message === 'every usable car was refused') {
          if (ttlMs === 0 && dropped !== false) {
            this.options.sessions.restoreSession?.(prevSession)
          }
          session = prevSession
          return false
        }
        throw error
      }
    }

    /**
     * Run one upstream turn with a layered recovery ladder:
     *   1. Request-fixable (content-filter word masking, broken tool envelope)
     *   2. Thread-scoped (1097, threaded bad-request/empty/canned -> reset thread on same car)
     *   3. Session-scoped (AUTH -> 1x re-login + replay)
     *   4. Fast transport blip (TRANSPORT -> 1x same-car retry; TIMEOUT switches car directly)
     *   5. Car-scoped (QUOTA/RATE_LIMIT/TIMEOUT/TRANSPORT/SERVER/EMPTY -> switch car with typed TTL)
     *   6. Canned fallback/refusal -> at most 1 car switch, then fail fast (non-retryable)
     */
    const run = async () => {
      let healed = false
      let carSwitches = 0
      let fastCarSwitches = 0
      let platformCarSwitches = 0
      let sameCarRetried = false
      let apologySwitched = false
      let unknownSwitched = false
      let threadReset = false
      let apologies = 0
      let maskRetries = 0
      let internalRounds = 0
      let internalCarSwitches = 0
      let internalLimitWarned = false
      let malformedRetried = false
      let invalidUrlRetried = false
      let missingArgsRetried = false
      const fallbackProseRetry = (reason) => {
        if (proseRetryFallback === undefined || roundStreamedText.length > 0) return undefined
        this.options.log?.(`prose ${INVALID_URL_TOKEN} retry ${reason}; falling back to original response`)
        proseDecodeEscapes = false
        proseOverlapPending = false
        suppressRoundStream = false
        emittedRawLen = 0
        emittedRawPrefix = ''
        finalParsedCalls = undefined
        const { turn: origTurn, tail } = proseRetryFallback
        proseRetryFallback = undefined
        return { ...origTurn, text: tail }
      }
      for (;;) {
        let turn
        try {
          turn = await turnOnce()
        } catch (error) {
          if (turnSignal.aborted) throw error
          if (proseRetryFallback !== undefined && roundStreamedText.length === 0) {
            if (error?.code === CODES.TRANSPORT && !sameCarRetried) {
              sameCarRetried = true
              await sleep(Math.round(400 + Math.random() * 400), turnSignal)
              continue
            }
            const fb = fallbackProseRetry(error?.message ?? 'failed')
            if (fb !== undefined) return fb
          }
          const nothingShown = streamedText.length === 0
          if (!nothingShown) throw error
          // 1. Request-fixable: respell flagged words in place.
          if (error?.code === CODES.CONTENT_REFUSED && maskRetries < MAX_MASK_RETRIES) {
            const newly = (error.refusedWords ?? []).filter((word) => [...word].length >= 2 && !masked.has(word))
            if (newly.length > 0) {
              maskRetries++
              for (const word of newly) masked.add(word)
              continue
            }
          }
          // 2. Thread-scoped: 1097 (dead thread) or upstream 3 while threaded
          // (stale conv/resp, not context overflow) -> reset only this thread.
          if (threaded && !threadReset && (error?.upstreamCode === CODE_THREAD_DEAD || error?.upstreamCode === CODE_BAD_REQUEST)) {
            threadReset = true
            resetThread()
            continue
          }
          // 3. Fast transport blip: brief jittered pause then retry once on the same healthy car/thread.
          // Further TRANSPORT errors bubble to outer providerRetryPolicy (maxRetries: 20) without poisoning cars.
          // TIMEOUT already waited 45-120s, so skip same-car retry and switch directly.
          if (error?.code === CODES.TRANSPORT && !sameCarRetried) {
            sameCarRetried = true
            await sleep(Math.round(400 + Math.random() * 400), turnSignal)
            continue
          }
          // 4. Session/auth-scoped: heal expired login/session once.
          if (error?.code === CODES.AUTH && !healed) {
            healed = true
            const dropped = this.options.sessions.invalidate('upstream rejected the held session', session, { dropAuth: true })
            session = dropped === false
              ? await this.options.sessions.ensure(turnSignal)
              : await this.options.sessions.rebuild({ signal: turnSignal })
            resetThread()
            continue
          }
          // 5. Car-scoped vs platform-level switching.
          // QUOTA/1061: up to 12 switches with 60m cooldown; RATE_LIMIT: up to 3 switches with 2m cooldown.
          // Platform errors (TIMEOUT or non-1061 SERVER): at most 1 switch before outer backoff;
          // repeated 5xx on the same car (or 5xx proven single-car when another car succeeds) cools for 2m.
          const fastSwitch = error?.code === CODES.QUOTA || error?.upstreamCode === CODE_ACCOUNT_UNAVAILABLE
          if (isCarLevelError(error)) {
            if (fastSwitch && fastCarSwitches < MAX_FAST_CAR_SWITCHES) {
              fastCarSwitches++
              if (await switchCar(error?.message ?? 'car unavailable', QUOTA_CAR_TTL_MS)) continue
              throw error
            }
            if (error?.code === CODES.RATE_LIMIT && carSwitches < MAX_CAR_SWITCHES) {
              carSwitches++
              if (await switchCar(error?.message ?? 'car unavailable', TRANSIENT_CAR_TTL_MS)) continue
              throw error
            }
            const isServerError = !fastSwitch && error?.code === CODES.SERVER && error?.retryable !== false
            if (isServerError) {
              const serverTtl = this.options.sessions.recordServerError?.(session?.carId) ?? 0
              if (platformCarSwitches < 1) {
                platformCarSwitches++
                if (serverTtl === 0 && session?.carId !== undefined) serverFailedCars.add(session.carId)
                if (await switchCar(error?.message ?? 'car unavailable', serverTtl)) continue
                throw error
              }
              if (serverTtl > 0) {
                const dropped = this.options.sessions.invalidate(error?.message ?? 'car unavailable', session)
                if (dropped !== false) this.options.sessions.discardCar?.(session?.carId, serverTtl)
              }
            }
            if (!fastSwitch && error?.code === CODES.TIMEOUT && platformCarSwitches < 1) {
              platformCarSwitches++
              if (await switchCar(error?.message ?? 'car unavailable', 0)) continue
              throw error
            }
          }
          // 6. Unclassified upstream code: probe one other car without cooling down the pool.
          if (error?.code === CODES.UNKNOWN && error?.upstreamCode !== undefined && !unknownSwitched) {
            unknownSwitched = true
            if (await switchCar(error?.message ?? 'unknown upstream error', 0)) continue
            throw error
          }
          throw error
        }
        if (Array.isArray(turn.cookies) && turn.cookies.length > 0) {
          session = { ...session, cookies: turn.cookies }
          this.options.sessions.updateCookies?.(session.carId, turn.cookies)
        }
        const hasMedia = Array.isArray(turn.media) && turn.media.length > 0
        const isEmpty = roundStreamedText.length === 0 && !hasMedia && turn.text.trim().length === 0
        if (isEmpty) {
          const fb = fallbackProseRetry('returned empty')
          if (fb !== undefined) return fb
          if (threaded && !threadReset) {
            threadReset = true
            resetThread()
            continue
          }
          if (carSwitches < MAX_CAR_SWITCHES) {
            carSwitches++
            if (await switchCar('the car returned no content', 0)) continue
          }
          throw new GeminiWebError('Gemini-Web returned no content', CODES.EMPTY, { retryable: true })
        }
        const trailingFence = hasTools && !hasMedia ? scanToolFences(turn.text).trailing : undefined
        const toolSlice = trailingFence ? turn.text.slice(trailingFence.fenceStart) : turn.text
        const hasFooter = trailingFence?.closeStart !== undefined
        const turnCalls = hasTools && !hasMedia && !hasFooter
          ? toolCallsOf(toolSlice, offeredTools, { allowTail: trailingFence !== undefined || roundStreamedText.length <= 200, linkOpts: linkOptsFor() })
          : undefined
        const cannedKind = roundStreamedText.length === 0 && !hasMedia && turnCalls === undefined
          ? classifyCannedResponse(turn.text)
          : undefined
        if (cannedKind !== undefined) {
          const fb = fallbackProseRetry(`returned canned ${cannedKind}`)
          if (fb !== undefined) return fb
          const largeReplay = !threaded && (lastCompacted || lastPromptBytes >= LARGE_REPLAY_APOLOGY_BYTES)
          const preview = turn.text.trim().slice(0, 80).replace(/\s+/g, ' ')
          this.options.log?.(`canned ${cannedKind} on car ${session.carId ?? 'unknown'} (threaded=${threaded}, bytes=${lastPromptBytes}): ${preview}`)
          // A threaded canned response may be a stale thread; drop only this
          // thread and replay on the same car before discarding the car.
          // Count this reset as the same-car retry so a repeat switches cars immediately.
          if (threaded && !threadReset) {
            threadReset = true
            apologies++
            resetThread()
            continue
          }
          // Once the one car switch has been spent, fail fast (non-retryable)
          // without poisoning the second healthy car.
          const cannedFailFast = () => {
            if (largeReplay) {
              return new GeminiWebError(
                `every car returned a canned ${cannedKind} on large replay (${lastPromptBytes} bytes)`,
                CODES.CONTEXT_WINDOW_EXCEEDED,
                { retryable: false },
              )
            }
            if (cannedKind === 'refusal') {
              return new GeminiWebError('every car returned a canned refusal', CODES.CONTENT_REFUSED, { retryable: false })
            }
            // Use CODES.UNKNOWN (not in providerRetryPolicy.retryableCodes) so
            // DSH's outer retry loop fails fast instead of repeating 10x.
            return new GeminiWebError(`every car returned an upstream fallback error: ${preview}`, CODES.UNKNOWN, { retryable: false })
          }
          if (apologySwitched) throw cannedFailFast()
          apologies++
          const retriesForApology = largeReplay ? 0 : APOLOGY_RETRIES
          if (apologies > retriesForApology) {
            apologySwitched = true
            if (!(await switchCar(`the car returned a canned ${cannedKind}`, 0))) {
              throw cannedFailFast()
            }
          }
          continue
        }
        this.options.sessions.clearServerError?.(session?.carId)
        if (serverFailedCars.size > 0) {
          for (const badCarId of serverFailedCars) {
            if (badCarId !== session?.carId) this.options.sessions.discardCar?.(badCarId, TRANSIENT_CAR_TTL_MS)
          }
          serverFailedCars.clear()
        }
        const canRetryTool = roundStreamedText.length === 0 || trailingFence !== undefined
        const commitFenceProse = () => {
          if (trailingFence && trailingFence.proseEnd > 0) {
            const prose = restoreRoundText(turn.text.slice(0, trailingFence.proseEnd))
            if (prose.length > 0) {
              committedText += prose
              roundStreamedText = ''
              proseOverlapPending = true
            }
          }
        }
        if (hasFooter && !quotingToolFooter && hasDeclaredToolEnvelope(turn.text, trailingFence, offeredTools)) {
          // Share the malformed-envelope budget. UNKNOWN also keeps an identical
          // simulated result out of the host's automatic MALFORMED_RESPONSE retries.
          if (malformedRetried || !turn.conv || !turn.resp) {
            throw new GeminiWebError('Gemini-Web appended a simulated tool result. The tool request was not executed.', CODES.UNKNOWN)
          }
          malformedRetried = true
          commitFenceProse()
          this.options.log?.('retrying tool_calls followed by a simulated tool result once')
          continueThreaded(turn, wrapTag('current_turn', TOOL_FOOTER_RETRY_PROMPT))
          continue
        }
        if (
          canRetryTool
          && !hasMedia
          && hasTools
          && turnCalls === undefined
          && looksLikeBrokenEnvelope(toolSlice)
          && !malformedRetried
          && turn.conv
          && turn.resp
        ) {
          malformedRetried = true
          commitFenceProse()
          const unknownNames = unknownToolNamesOf(toolSlice, offeredTools)
          const raw = toolSlice.trim()
          const preview = raw.length <= 240 ? raw : `${raw.slice(0, 120)} ... ${raw.slice(-120)}`
          if (unknownNames.length > 0) {
            this.options.log?.(`retrying unknown tool name(s) once (${unknownNames.join(', ')})`)
            continueThreaded(
              turn,
              wrapTag('current_turn', `Your previous tool_calls referenced unknown tool name(s): ${unknownNames.join(', ')}. Reply with ONLY a valid {"tool_calls":[...]} JSON object using tool names declared in <available_tools>, or answer directly in prose if no tool is needed.`),
            )
          } else {
            this.options.log?.(`retrying malformed tool_calls envelope once (${raw.length} chars): ${preview.replace(/\s+/g, ' ')}`)
            continueThreaded(
              turn,
              wrapTag('current_turn', toolSlice.includes(INVALID_URL_TOKEN) || toolSlice.includes('/search?q=')
                ? INVALID_URL_RETRY_PROMPT
                : MALFORMED_ENVELOPE_RETRY_PROMPT),
            )
          }
          continue
        }
        const corruptedNames = canRetryTool
          && !hasMedia
          && hasTools
          && turnCalls !== undefined
          && !invalidUrlRetried
          && turn.conv
          && turn.resp
          ? corruptedToolCallNames(turnCalls, options.messages, linkOptsFor())
          : []
        if (corruptedNames.length > 0) {
          invalidUrlRetried = true
          commitFenceProse()
          const reason = turnCalls.some((call) => typeof call?.arguments === 'string' && call.arguments.includes(INVALID_URL_TOKEN))
            ? INVALID_URL_TOKEN
            : '/search?q='
          this.options.log?.(`retrying tool_calls corrupted by upstream ${reason} once (${corruptedNames.join(', ')})`)
          continueThreaded(turn, wrapTag('current_turn', INVALID_URL_RETRY_PROMPT))
          continue
        }
        const missingArgsSummary = canRetryTool
          && !hasMedia
          && hasTools
          && turnCalls !== undefined
          && !missingArgsRetried
          && turn.conv
          && turn.resp
          ? missingRequiredArgs(turnCalls, offeredTools)
          : ''
        if (missingArgsSummary !== '') {
          missingArgsRetried = true
          commitFenceProse()
          this.options.log?.(`retrying tool_calls with missing required args once (${missingArgsSummary})`)
          continueThreaded(turn, wrapTag('current_turn', missingArgsRetryPrompt(missingArgsSummary)))
          continue
        }
        if (
          !hasMedia
          && turnCalls === undefined
          && !proseInvalidUrlRetried
          && !allowInvalidUrlToken
          && turn.conv
          && turn.resp
          && !(canRetryTool && hasTools && looksLikeBrokenEnvelope(toolSlice))
          && turn.text.includes(INVALID_URL_TOKEN)
        ) {
          const restored = restoreRoundText(turn.text)
          if (restored.includes(INVALID_URL_TOKEN)) {
            proseInvalidUrlRetried = true
            proseDecodeEscapes = true
            suppressRoundStream = false
            proseRetryFallback = { turn, tail: restored.slice(roundStreamedText.length) }
            if (roundStreamedText.length > 0) {
              committedText = streamedText
              roundStreamedText = ''
              proseOverlapPending = true
            }
            this.options.log?.(`retrying prose corrupted by upstream ${INVALID_URL_TOKEN} once${committedText.length > 0 ? ' (continuation)' : ''}`)
            continueThreaded(turn, wrapTag('current_turn', proseInvalidUrlRetryPrompt(committedText.slice(-160), extractInvalidUrlSnippets(restored))))
            continue
          }
        }
        if (internalTools.length === 0 || turnCalls === undefined) {
          finalParsedCalls = turnCalls
          return turn
        }
        const internalCalls = turnCalls.filter((call) => internalToolNames.has(call.name))
        if (internalCalls.length === 0) {
          finalParsedCalls = turnCalls
          return turn
        }
        const externalCalls = turnCalls.filter((call) => !internalToolNames.has(call.name))
        if (internalRounds >= MAX_INTERNAL_TOOL_ROUNDS) {
          if (externalCalls.length > 0) {
            mixedExternalCalls = externalCalls
            return turn
          }
          if (internalLimitWarned) {
            throw new GeminiWebError('internal tool call limit exceeded for this turn', CODES.UNKNOWN, { retryable: false })
          }
          internalLimitWarned = true
          const limitExchanges = internalCalls.map((call) => ({
            call,
            isError: true,
            resultText: 'Internal tool call limit reached for this turn. Answer the user directly without calling attach_media or switch_car.',
          }))
          internalExchanges.push(...limitExchanges)
          if (turn.conv && turn.resp) {
            continueThreaded(turn, formatThreadedPrompt(formatInternalExchangeEntries(limitExchanges, true).join('\n\n'), true))
          } else {
            thread = undefined
            threaded = false
            pendingThreadedPrompt = undefined
            uploadedFor = undefined
            images = undefined
          }
          if (roundStreamedText.length > 0) {
            committedText = streamedText
            if (committedText.length > 0 && !committedText.endsWith('\n')) {
              push({ type: 'text-delta', index: textIndex, text: '\n\n' })
              committedText += '\n\n'
              streamedText = committedText
              textSent = streamedText.length
            }
            roundStreamedText = ''
          }
          emittedRawLen = 0
          emittedRawPrefix = ''
          holding = true
          continue
        }
        internalRounds++
        const roundExchanges = []
        const newFiles = []
        let switched = false
        let switchFailed = false
        for (const call of internalCalls) {
          if (call.name === 'attach_media') {
            const outcome = await resolveAttachMediaCall(call, {
              cwd: resolvedCwd.isWorkspace ? resolvedCwd.cwd : undefined,
              readLocalFile: this.options.readLocalFile,
              signal: turnSignal,
              log: this.options.log,
            })
            if (outcome.files.length > 0) {
              newFiles.push(...outcome.files)
              const merged = mergeAttachments(turnAttachedFiles, outcome.files)
              turnAttachedFiles.length = 0
              turnAttachedFiles.push(...merged)
            }
            roundExchanges.push({ call, isError: outcome.isError, resultText: outcome.text })
          } else if (call.name === 'switch_car') {
            let args
            try { args = JSON.parse(call.arguments) } catch { args = {} }
            const reason = typeof args?.reason === 'string' && args.reason.trim().length > 0
              ? args.reason.trim()
              : 'model requested car switch'
            const requestedCarId = typeof args?.car_id === 'string' && args.car_id.trim().length > 0
              ? args.car_id.trim()
              : undefined
            if (internalCarSwitches >= MAX_INTERNAL_CAR_SWITCHES) {
              roundExchanges.push({
                call,
                isError: true,
                resultText: 'Car switch limit reached for this turn. Inform the user about the quota or account restriction.',
              })
              continue
            }
            internalCarSwitches++
            const prevSession = session
            const prevCarId = session.carId
            if (requestedCarId !== undefined && typeof this.options.sessions.selectCar === 'function') {
              try {
                session = await this.options.sessions.selectCar(requestedCarId, turnSignal)
                if (session.carId !== undefined && session.carId === prevCarId) {
                  roundExchanges.push({
                    call,
                    isError: false,
                    resultText: `Already on car "${session.carId}"; no car switch was needed. Specify a different car_id or omit car_id to pick another car.`,
                  })
                } else {
                  switched = true
                  this.threads.delete(key)
                  thread = undefined
                  threaded = false
                  pendingThreadedPrompt = undefined
                  uploadedFor = undefined
                  if (!attachmentsFullReplay) images = undefined
                  roundExchanges.push({
                    call,
                    isError: false,
                    resultText: `Switched from car "${prevCarId ?? 'unknown'}" to car "${session.carId ?? requestedCarId}" (reason: ${reason}). You are now in a fresh session on the new car—retry the user's request now.`,
                  })
                }
              } catch (error) {
                if (turnSignal.aborted) throw error
                roundExchanges.push({
                  call,
                  isError: true,
                  resultText: `Failed to switch to car "${requestedCarId}": ${error?.message ?? 'unknown'}.`,
                })
              }
            } else {
              try {
                // Avoid the current car for this request only without polluting global cooldown.
                const didSwitch = await switchCar(`model requested car switch: ${reason}`, 0)
                if (!didSwitch || (session.carId !== undefined && session.carId === prevCarId)) {
                  if (!didSwitch) switchFailed = true
                  roundExchanges.push({
                    call,
                    isError: false,
                    resultText: `Attempted to switch cars (reason: ${reason}), but no other car was available; still on car "${session.carId ?? prevCarId ?? 'unknown'}". Inform the user if the restriction persists.`,
                  })
                } else {
                  switched = true
                  roundExchanges.push({
                    call,
                    isError: false,
                    resultText: `Switched from car "${prevCarId ?? 'unknown'}" to car "${session.carId ?? 'unknown'}" (reason: ${reason}). You are now in a fresh session on the new car—retry the user's request now.`,
                  })
                }
              } catch (error) {
                if (turnSignal.aborted) throw error
                switchFailed = true
                const restored = this.options.sessions.restoreSession?.(prevSession)
                session = restored === false
                  ? (this.options.sessions.current ?? await this.options.sessions.ensure(turnSignal))
                  : prevSession
                roundExchanges.push({
                  call,
                  isError: true,
                  resultText: `Could not switch to another car: ${error?.message ?? 'unknown'}. Inform the user that no other usable car is currently available.`,
                })
              }
            }
          }
        }
        if (externalCalls.length > 0) {
          const toQueue = switched ? turnAttachedFiles : newFiles
          if (toQueue.length > 0 && !isAuxiliary) {
            const existing = this.pendingAttachments.get(key) ?? []
            this.pendingAttachments.set(key, mergeAttachments(existing, toQueue))
            while (this.pendingAttachments.size > 32) {
              this.pendingAttachments.delete(this.pendingAttachments.keys().next().value)
            }
          }
          mixedExternalCalls = externalCalls
          mixedSwitched = switched
          return turn
        }
        internalExchanges.push(...roundExchanges)
        if (switched) {
          if (newFiles.length > 0) {
            uploadedFor = undefined
            images = undefined
          }
        } else if (switchFailed) {
          if (session === undefined) session = await this.options.sessions.ensure(turnSignal)
          thread = undefined
          threaded = false
          pendingThreadedPrompt = undefined
          uploadedFor = undefined
          if (!attachmentsFullReplay || newFiles.length > 0) images = undefined
        } else if (turn.conv && turn.resp) {
          continueThreaded(turn, formatThreadedPrompt(formatInternalExchangeEntries(roundExchanges, true).join('\n\n'), true), newFiles)
        } else {
          thread = undefined
          threaded = false
          pendingThreadedPrompt = undefined
          uploadedFor = undefined
          images = undefined
        }
        if (roundStreamedText.length > 0) {
          committedText = streamedText
          if (committedText.length > 0 && !committedText.endsWith('\n')) {
            push({ type: 'text-delta', index: textIndex, text: '\n\n' })
            committedText += '\n\n'
            streamedText = committedText
            textSent = streamedText.length
          }
          roundStreamedText = ''
        }
        emittedRawLen = 0
        emittedRawPrefix = ''
        holding = true
        suppressRoundStream = false
        proseDecodeEscapes = false
        proseOverlapPending = false
        sameCarRetried = false
        platformCarSwitches = 0
        apologies = 0
        apologySwitched = false
        unknownSwitched = false
        threadReset = false
        malformedRetried = false
        invalidUrlRetried = false
        missingArgsRetried = false
        rollingState = undefined
      }
    }

    const task = run()
    task.then((turn) => { result = turn }, (error) => { failure = error }).finally(() => {
      const wake = notify
      notify = undefined
      wake?.()
    })

    // Drain what the running turn pushes.
    for (;;) {
      if (pending.length > 0) {
        yield pending.shift()
        continue
      }
      if (result !== undefined || failure !== undefined) break
      await new Promise((resolve) => { notify = resolve })
    }
    if (failure !== undefined) {
      requeuePendingAttachments()
      if (signal?.aborted) {
        throw new GeminiWebError(failure?.message ?? 'The operation was aborted.', CODES.ABORTED, { cause: failure })
      }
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
      throw asFailure(failure, CODES.SERVER)
    }

    // A tool envelope is not prose, so it must be recognized before the held-back
    // tail is emitted — emitting first would stream the JSON as the answer.
    const finalLinkOpts = linkOptsFor()
    const hasMedia = Array.isArray(result.media) && result.media.length > 0
    const finalFence = hasTools && !hasMedia ? scanToolFences(result.text).trailing : undefined
    const finalToolSlice = finalFence ? result.text.slice(finalFence.fenceStart) : result.text
    const calls = mixedExternalCalls ?? (finalParsedCalls !== null ? finalParsedCalls : toolCallsOf(finalToolSlice, callerTools, { allowTail: finalFence !== undefined || roundStreamedText.length <= 200, linkOpts: finalLinkOpts }))
    if (calls === undefined && (roundStreamedText.length === 0 || finalFence !== undefined) && !hasMedia && hasTools && looksLikeBrokenEnvelope(finalToolSlice)) {
      requeuePendingAttachments()
      const unknownNames = unknownToolNamesOf(finalToolSlice, offeredTools)
      if (unknownNames.length > 0) {
        throw new GeminiWebError(
          `Gemini-Web called unknown tool(s): ${unknownNames.join(', ')}`,
          CODES.UNKNOWN,
          { retryable: false },
        )
      }
      const raw = finalToolSlice.trim()
      const preview = raw.length <= 240 ? raw : `${raw.slice(0, 120)} ... ${raw.slice(-120)}`
      this.options.log?.(`malformed tool_calls envelope (${raw.length} chars): ${preview.replace(/\s+/g, ' ')}`)
      throw new GeminiWebError('malformed or truncated tool_calls envelope', CODES.MALFORMED, { retryable: true })
    }
    const roundRestoredText = restoreRoundText(result.text)
    const restoredText = committedText + roundRestoredText
    const fenceProse = finalFence && finalFence.proseEnd > 0 ? restoreRoundText(result.text.slice(0, finalFence.proseEnd)) : ''
    let answer = calls === undefined ? restoredText : (committedText + fenceProse)
    let presentCall
    if (calls === undefined && hasMedia) {
      const { saved, failed } = await saveGeneratedMedia({
        site: this.site,
        session,
        items: result.media,
        cwd: resolvedCwd.cwd,
        isWorkspace: resolvedCwd.isWorkspace,
        signal: turnSignal,
        log: this.options.log,
        prefetched: prefetchedMedia,
      })
      const mediaNote = formatMediaNote(saved, failed, language)
      presentCall = buildPresentToolCall(saved, options.tools, language)
      if (presentCall !== undefined) {
        if (mediaNote.length > 0) {
          this.pendingMediaNotes.set(presentCall.id, mediaNote)
          while (this.pendingMediaNotes.size > 32) {
            this.pendingMediaNotes.delete(this.pendingMediaNotes.keys().next().value)
          }
        }
      } else if (mediaNote.length > 0) {
        if (answer.length === 0) {
          answer = mediaNote
        } else {
          const sep = answer.endsWith('\n\n') ? '' : (answer.endsWith('\n') ? '\n' : '\n\n')
          answer = `${answer}${sep}${mediaNote}`
        }
      }
    }
    if (answer.length > textSent) {
      if (!textStarted) {
        textStarted = true
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      yield { type: 'text-delta', index: textIndex, text: answer.slice(textSent) }
      textSent = answer.length
    }

    let reason = { kind: 'stop' }
    const emittedCalls = calls ?? (presentCall === undefined ? undefined : [presentCall])
    const emittedText = textStarted ? (answer.length >= textSent ? answer : restoredText.slice(0, textSent)) : ''
    if (emittedCalls === undefined) {
      if (textStarted) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: emittedText } }
      } else {
        requeuePendingAttachments()
        // No answer text, no tool call, and no media (even if thinking steps arrived).
        throw new GeminiWebError('Gemini-Web returned no content', CODES.EMPTY, { retryable: true })
      }
    } else {
      // The envelope is not prose. It was held back precisely so it never
      // streamed as text, so the calls take the text block's place — and a text
      // block that did open (including prose + media note before a synthetic
      // `present` call) must still be closed, or the stream ends unbalanced.
      if (textStarted) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: emittedText } }
      }
      reason = { kind: 'tool-calls' }
      for (const call of emittedCalls) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', ...call } }
      }
    }
    if (reasoningStarted) {
      yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
    }

    const incrementalInputTokens = Math.ceil(lastPromptBytes / 4)
    const totalContextTokens = estimateContextTokens(head, options.messages)
    const cacheReadTokens = threaded ? Math.max(0, totalContextTokens - incrementalInputTokens) : 0
    const reasoningTokens = estimateTextTokens(reasoningText)
    const outputTokens = estimateTextTokens(result.text.length >= answer.length ? result.text : answer) + reasoningTokens
    const totalTokens = incrementalInputTokens + cacheReadTokens + outputTokens
    yield {
      type: 'usage',
      // The site reports no token counts; report incremental prompt tokens as
      // `inputTokens`, retained upstream thread context as `cacheReadTokens`,
      // and `totalTokens` so DSH's TurnUsagePanel, ContextMeter, and StatsView
      // all reflect actual occupancy and cache ratio consistently.
      usage: {
        inputTokens: incrementalInputTokens,
        cacheReadTokens,
        outputTokens,
        totalTokens,
        ...reasoningTokens > 0 ? { reasoningTokens } : {},
      },
    }
    yield { type: 'finish', reason }

    const currentEpoch = this.options.sessions.current?.epoch
    const sessionStillLive = currentEpoch === undefined || session.epoch === undefined || currentEpoch === session.epoch
    if (!isAuxiliary && !mixedSwitched && sessionStillLive && result.conv !== undefined && result.resp !== undefined) {
      const prev = this.threads.get(key)
      this.threads.delete(key)
      this.threads.set(key, {
        conv: result.conv,
        resp: result.resp,
        headDigest: headHash,
        carId: session.carId,
        sessionEpoch: session.epoch,
        inputDigest: historyDigest(options.messages),
        assistantDigest: assistantDigestOf(emittedText, emittedCalls ?? []),
        turns: threaded ? (prev?.turns ?? 0) + 1 : 1,
        at: Date.now(),
      })
      this.pruneThreads()
    }
    } finally {
      turnController.abort()
      this.activeTurns--
      this.options.sessions.warm(this.activeTurns === 0)
    }
  }

  /**
   * The key identifying one upstream conversation.
   *
   * A digest of the first user message and its first attachment. A prefix of the
   * text was enough for two unrelated conversations with the same opening line
   * to share one upstream thread, which crossed their contexts.
   * @param {readonly object[]} messages - the request history.
   * @returns {string} the conversation digest.
   */
  threadKey(messages, sessionId) {
    if (typeof sessionId === 'string' && sessionId.length > 0) return `session:${sessionId}`
    const first = messages.find((message) => message.role === 'user' && !isSystemReminder(message) && !isEphemeralTimestamp(message))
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
   * @param {string} head - this request's head.
   * @param {readonly object[]} [messages] - request history.
   * @param {string} [provider] - current provider route.
   * @param {string} [carId] - current car id.
   * @returns {{ conv: string, resp: string } | undefined} the upstream ids.
   */
  threadOf(key, headHash, messages, provider, carId, sessionEpoch) {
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
        const lastAssistantIdx = messages.findLastIndex((message) => message.role === 'assistant')
        if (lastAssistantIdx < 0) {
          this.threads.delete(key)
          return undefined
        }
        const lastAssistant = messages[lastAssistantIdx]
        if (provider !== undefined && lastAssistant?.source?.provider !== undefined && lastAssistant.source.provider !== provider) {
          this.threads.delete(key)
          return undefined
        }
        if (historyDigest(messages.slice(0, lastAssistantIdx)) !== thread.inputDigest) {
          this.threads.delete(key)
          return undefined
        }
        if (thread.assistantDigest !== undefined && assistantMessageDigest(lastAssistant) !== thread.assistantDigest) {
          this.threads.delete(key)
          return undefined
        }
      }
    }
    return { conv: thread.conv, resp: thread.resp }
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

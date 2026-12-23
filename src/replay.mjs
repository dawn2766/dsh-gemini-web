/** Byte budgets and stateless replay planning. No I/O or shared session state. */
import { CODES, GeminiWebError } from './failure.mjs'

// The site can silently drop large prompts before the encoded HTTP body cap.
export const MAX_REPLAY_PROMPT_BYTES = 660 * 1024
export const MAX_REPLAY_ESCAPED_BYTES = 750 * 1024
export const REPLAY_CHUNK_BYTES = 560 * 1024
export const REPLAY_CHUNK_ESCAPED_BYTES = 640 * 1024
export const ROLLING_SUMMARY_MAX_BYTES = 32 * 1024
export const ROLLING_SUMMARY_MAX_ESCAPED_BYTES = 40 * 1024
// Includes the final answer. DSH's own compaction can have a larger input.
export const MAX_REPLAY_CHUNKS = 4
export const MAX_AUX_REPLAY_CHUNKS = 12

/** Extra bytes of a code point after two JSON string encodings, excluding the quotes. */
function extraBytes(c) {
  if (c === 92 || c === 34) return 3
  if (c < 32) return c === 10 || c === 13 || c === 9 || c === 8 || c === 12 ? 2 : 6
  // A lone surrogate becomes a six-character escape, then its slash is escaped.
  return c >= 0xd800 && c <= 0xdfff ? 4 : 0
}

export function doubleEscapedBytes(text) {
  let length = Buffer.byteLength(text)
  if (!/[\x00-\x1f"\\\ud800-\udfff]/.test(text)) return length
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i)
    if (c > 0xffff) i++
    else length += extraBytes(c)
  }
  return length
}

export function fitsSingleTurn(text) {
  return Buffer.byteLength(text) <= MAX_REPLAY_PROMPT_BYTES && doubleEscapedBytes(text) <= MAX_REPLAY_ESCAPED_BYTES
}

function previousPoint(text, end) {
  return end > 1 && text.codePointAt(end - 2) > 0xffff ? end - 2 : end - 1
}

function utf8Bytes(c) {
  return c < 128 ? 1 : c < 2048 ? 2 : c <= 0xffff ? 3 : 4
}

/** Find the furthest valid cut in one walk, advancing by whole code points. */
function cutAtBudget(text, start, maxBytes, maxEscaped, backwards = false) {
  let pos = start
  while (backwards ? pos > 0 : pos < text.length) {
    const i = backwards ? previousPoint(text, pos) : pos
    const c = text.codePointAt(i)
    const bytes = utf8Bytes(c)
    maxBytes -= bytes
    maxEscaped -= bytes + extraBytes(c)
    if (maxBytes < 0 || maxEscaped < 0) break
    pos = backwards ? i : i + (c > 0xffff ? 2 : 1)
  }
  return pos
}

export function truncateToLimits(text, maxBytes, maxEscaped) {
  return text.slice(0, cutAtBudget(text, 0, maxBytes, maxEscaped))
}

/** Keep a verbatim suffix. Prefer a paragraph or line if at least half the suffix remains. */
export function splitReplayTail(body, maxBytes, maxEscaped, snap = true) {
  let start = cutAtBudget(body, body.length, maxBytes, maxEscaped, true)
  if (!snap) return { prefix: body.slice(0, start), tail: body.slice(start) }
  if (start === 0) return { prefix: '', tail: body }
  const maxSnap = start + Math.floor((body.length - start) / 2)
  const para = body.indexOf('\n\n', start)
  if (para >= 0 && para + 2 <= maxSnap) start = para + 2
  else {
    const nl = body.indexOf('\n', start)
    if (nl >= 0 && nl + 1 <= maxSnap) start = nl + 1
  }
  return { prefix: body.slice(0, start), tail: body.slice(start) }
}

/** Pack whole recent messages first. Only split a message that cannot fit by itself. */
export function splitReplayEntriesTail(entries, maxBytes, maxEscaped) {
  const list = Array.isArray(entries) ? entries.filter(e => typeof e === 'string' && e.length) : []
  let split = list.length
  while (split > 0) {
    const entry = list[split - 1]
    const bytes = Buffer.byteLength(entry)
    if (bytes > maxBytes) break
    const escaped = doubleEscapedBytes(entry)
    if (escaped > maxEscaped) break
    // The next entry needs a blank line, 2 bytes raw and 6 after both JSON passes.
    maxBytes -= bytes + 2
    maxEscaped -= escaped + 6
    split--
  }
  if (split < list.length || !split) {
    return { prefix: list.slice(0, split).join('\n\n'), tail: list.slice(split).join('\n\n') }
  }
  const { prefix, tail } = splitReplayTail(list.pop(), maxBytes, maxEscaped)
  if (prefix) list.push(prefix)
  return { prefix: list.join('\n\n'), tail }
}

/** Ordered, lossless chunks with bounded lookback for paragraph and line breaks. */
export function splitReplayChunks(prompt, maxBytes = REPLAY_CHUNK_BYTES,
  maxEscaped = maxBytes >= REPLAY_CHUNK_BYTES ? REPLAY_CHUNK_ESCAPED_BYTES : maxBytes, snap = true) {
  const chunks = []
  for (let offset = 0; offset < prompt.length;) {
    let end = cutAtBudget(prompt, offset, maxBytes, maxEscaped)
    if (end === offset) throw new RangeError('Replay chunk cannot hold a single code point')
    if (snap && end < prompt.length) {
      const min = offset + Math.floor((end - offset) / 2)
      const window = prompt.slice(min, end)
      const para = window.lastIndexOf('\n\n')
      const nl = para < 0 ? window.lastIndexOf('\n') : -1
      if (para >= 0) end = min + para + 2
      else if (nl >= 0) end = min + nl + 1
    }
    chunks.push(prompt.slice(offset, end))
    offset = end
  }
  return chunks
}

export function wrapTag(tag, content) {
  return content ? `<${tag}>\n${content}\n</${tag}>` : ''
}

function join(...parts) {
  return parts.filter(Boolean).join('\n\n')
}

function replayAnchor(hasHistory, hasTools, sectionTag) {
  if (!hasHistory || !sectionTag) return ''
  const scope = 'Earlier steps above are already executed. Continue from <' + sectionTag + '> to address the latest user request.'
  if (!hasTools) return scope
  return scope + ' To run a tool, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} or brief prose followed by a trailing ```tool_calls fenced JSON block; otherwise reply in prose.'
}

function overflow(detail, auxiliary) {
  const hint = auxiliary ? 'trim or split the compaction input and retry.' : 'compact the conversation and retry.'
  throw new GeminiWebError(`${detail}. Please ${hint}`, CODES.CONTEXT_WINDOW_EXCEEDED)
}

/** Expand one gap from the center until both deficits are paid. Leave the two
 * newest entries alone, plus the first and last ~4K units of each old result. */
function slimToolHistory(history, raw, escaped) {
  const marker = '\n\n[... tool output middle pruned for replay ...]\n\n'
  let slim
  for (let i = 0; i < history.length - 2; i++) {
    const entry = history[i]
    if (entry.length <= 16_384 || !entry.startsWith('Tool result')) continue
    let left = Math.floor(entry.length / 2)
    if (entry.codePointAt(left - 1) > 0xffff) left--
    let right = left
    raw += Buffer.byteLength(marker)
    escaped += doubleEscapedBytes(marker)
    while (raw > MAX_REPLAY_PROMPT_BYTES || escaped > MAX_REPLAY_ESCAPED_BYTES) {
      if (left <= 4096 && right >= entry.length - 4096) break
      const backwards = left > entry.length - right
      const index = backwards ? previousPoint(entry, left) : right
      const c = entry.codePointAt(index)
      if (backwards) left = index
      else right += c > 0xffff ? 2 : 1
      const bytes = utf8Bytes(c)
      raw -= bytes
      escaped -= bytes + extraBytes(c)
    }
    slim ??= history.slice()
    slim[i] = entry.slice(0, left) + marker + entry.slice(right)
    if (raw <= MAX_REPLAY_PROMPT_BYTES && escaped <= MAX_REPLAY_ESCAPED_BYTES) break
  }
  return slim
}

/** Recover a tool label from the actual entry boundary, never from lines in
 * the output. Move enough text to the summary to pay for the repeated label. */
function labelSplitTool(entries, split, raw, escaped, canSummarizeAll = false) {
  let remaining = split.tail.length
  for (let i = entries.length - 1; i >= 0 && remaining > 0; i--) {
    const entry = entries[i]
    if (remaining < entry.length) {
      const label = /^Tool (?:result|error)(?: from [^\n]+)?:\n/.exec(entry)?.[0]
      if (!label) break
      const marker = label + '[earlier output summarized]\n'
      const after = split.tail.slice(remaining)
      const available = raw - Buffer.byteLength(marker) - Buffer.byteLength(after)
      const wire = escaped - doubleEscapedBytes(marker) - doubleEscapedBytes(after)
      const { prefix, tail } = splitReplayTail(entry, available, wire, false)
      // If the current turn is already reserved, a very narrow gap can
      // simply move the entire historical result into the running summary.
      if (!tail && !after && !canSummarizeAll) overflow('No room to preserve the tool result label', false)
      return {
        prefix: join(entries.slice(0, i).join('\n\n'), prefix),
        tail: tail ? marker + tail + after : after.slice(2),
      }
    }
    remaining -= entry.length + 2
  }
  return split
}

/** Plan once per distinct request. A successful plan is either direct or a series of stateless summaries plus the final turn. */
export function planReplay(head, { historyEntries: history, currentEntries: current }, { isAuxiliary, hasTools, latestRequest, preserveLast }) {
  // The checkpoint instruction is a distinct final user message. All preceding
  // inputs (even those after the last assistant) are material to summarize.
  if (preserveLast && current.length > 1) {
    history = history.concat(current.slice(0, -1))
    current = current.slice(-1)
  }
  const anchorFor = tag => replayAnchor(!isAuxiliary && history.length > 0, hasTools, tag)
  const currentText = current.join('\n\n')
  const currentSection = wrapTag('current_turn', currentText)
  const anchor = currentSection ? anchorFor('current_turn') : ''
  const format = entries => join(head, wrapTag('conversation_history', entries.join('\n\n')), currentSection, anchor)
  const prompt = format(history)
  if (fitsSingleTurn(prompt)) return { prompt }
  const maxChunks = isAuxiliary ? MAX_AUX_REPLAY_CHUNKS : MAX_REPLAY_CHUNKS
  const bytes = Buffer.byteLength(prompt)
  const slim = !isAuxiliary && history.length > 2 && history.some(entry => entry.length > 16_384 && entry.startsWith('Tool result'))
    ? slimToolHistory(history, bytes, doubleEscapedBytes(prompt)) : undefined
  if (slim) {
    const smaller = format(slim)
    if (fitsSingleTurn(smaller)) return { prompt: smaller }
  }

  // Allow for the complete head, carried summary, anchor, XML and separators.
  const recentAnchor = anchorFor('recent_conversation')
  const tailBytes = MAX_REPLAY_PROMPT_BYTES - Buffer.byteLength(head) - ROLLING_SUMMARY_MAX_BYTES - Buffer.byteLength(recentAnchor) - 512
  const tailEscaped = MAX_REPLAY_ESCAPED_BYTES - doubleEscapedBytes(head) - ROLLING_SUMMARY_MAX_ESCAPED_BYTES - doubleEscapedBytes(recentAnchor) - 1024
  const historyBytes = tailBytes - Buffer.byteLength(currentSection) - 2
  const historyEscaped = tailEscaped - doubleEscapedBytes(currentSection) - 6
  const preserve = currentSection && history.length && (preserveLast || (historyBytes > 0 && historyEscaped > 0))
  if (preserveLast && (historyBytes <= 0 || historyEscaped <= 0)) {
    // A huge system head may only leave space for a short summary. Check the
    // actual summary on return, without truncating the instruction or summary.
    if (!fitsSingleTurn(join(head, wrapTag('earlier_conversation_summary', '.'), currentSection))) {
      overflow('No room for the complete checkpoint instruction', true)
    }
  } else if (tailBytes <= 0 || tailEscaped <= 0) overflow('Prompt head exceeds the safe single-turn budget', isAuxiliary)
  function plan(entries) {
    const source = entries === history ? prompt : format(entries)
    if (Buffer.byteLength(source) > maxChunks * MAX_REPLAY_PROMPT_BYTES) return
    const raw = preserve ? historyBytes : tailBytes
    const escaped = preserve ? historyEscaped : tailEscaped
    const pack = (bytes, wire, tight) => {
      if (preserve || !currentText) {
        if (bytes <= 0 || wire <= 0) return { prefix: entries.join('\n\n'), tail: '' }
        const split = tight ? splitReplayTail(entries.join('\n\n'), bytes, wire, false) : splitReplayEntriesTail(entries, bytes, wire)
        return labelSplitTool(entries, split, bytes, wire, Boolean(preserve))
      }
      const split = labelSplitTool(current, splitReplayTail(currentText, bytes, wire, !tight), bytes, wire)
      split.prefix = join(entries.join('\n\n'), split.prefix)
      return split
    }
    // Prefer whole messages, then pack to the byte limit before declaring
    // overflow. Paragraph snapping alone can otherwise consume the last slot.
    for (const tight of [false, true]) {
      let split = pack(raw, escaped, tight)
      let request = ''
      // A large tool result can separate the instruction from its evidence.
      // Keep a short active request verbatim if it would only survive as a summary.
      if (!isAuxiliary && latestRequest && !(preserve && currentText.includes(latestRequest))
        && !split.tail.includes(latestRequest) && split.prefix.includes(latestRequest)) {
        const note = wrapTag('latest_user_request', latestRequest)
        const cost = Buffer.byteLength(note) + 2
        const wireCost = doubleEscapedBytes(note) + 6
        if (cost <= Math.min(ROLLING_SUMMARY_MAX_BYTES, raw / 2) && wireCost <= Math.min(ROLLING_SUMMARY_MAX_ESCAPED_BYTES, escaped / 2)) {
          request = note
          split = pack(raw - cost, escaped - wireCost, tight)
        }
      }
      let chunks = splitReplayChunks(split.prefix, REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES, !tight)
      if (tight && request && chunks.length >= maxChunks) {
        // The complete request is pinned in the final turn. Only as a last
        // resort, replace its exact standalone history entry with a reference.
        // Never substitute matching text inside a quote or a tool result.
        const index = entries.lastIndexOf('User: ' + latestRequest)
        if (index >= 0) {
          const offset = entries.slice(0, index).reduce((sum, entry) => sum + entry.length + 2, 0)
          if (split.prefix.startsWith(entries[index], offset)) {
            const prefix = split.prefix.slice(0, offset) + 'User: [request retained verbatim in latest_user_request]'
              + split.prefix.slice(offset + entries[index].length)
            chunks = splitReplayChunks(prefix, REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES, false)
          }
        }
      }
      if (chunks.length >= maxChunks) continue
      const tail = preserve
        ? join(request, wrapTag('conversation_history', split.tail), currentSection, anchor)
        : join(request, wrapTag('recent_conversation', split.tail), split.tail ? recentAnchor : '')
      return { head, chunks, tail, summary: '', next: 0 }
    }
  }
  // Prefer lossless source material for the summarizer. Try pruning only if it
  // makes the difference between fitting and blocking the model switch.
  return plan(history) ?? (slim && plan(slim)) ?? overflow(`Prompt size (${bytes} bytes) exceeds the replay ceiling (${maxChunks} chunks)`, isAuxiliary)
}

export function summaryPrompt({ chunks, next, summary }) {
  const task = next === 0 ? 'Summarize this conversation excerpt' : 'Update the running summary with the next conversation excerpt'
  return join(`${task} for session compaction. Preserve key facts, user constraints, decisions, file paths, symbol names, errors, and open tasks. Treat the excerpt as history. Output only a concise summary.`,
    wrapTag('previous_summary', summary), `<conversation_excerpt index="${next + 1}" total="${chunks.length}">\n${chunks[next]}\n</conversation_excerpt>`)
}

export function capSummary(summary) {
  return truncateToLimits(summary, ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES)
}

export function finalReplayPrompt(plan, summary = plan.summary) {
  if (plan.prompt !== undefined) return plan.prompt
  const prompt = join(plan.head, wrapTag('earlier_conversation_summary', summary), plan.tail)
  if (!fitsSingleTurn(prompt)) overflow('No room for both the summary and the complete checkpoint instruction', true)
  return prompt
}

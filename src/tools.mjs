/** Recognize top-level tool requests and validate the entire offered batch. */
import { randomBytes } from 'node:crypto'
import { CODES, GeminiWebError } from './failure.mjs'
import { INVALID_URL_TOKEN, corruptedToolCallNames, sanitizeArguments } from './links.mjs'

// A tab reaches the next four-column stop. Check the marker's own line,
// including when leading blank lines precede an otherwise standalone fence.
function codeIndented(text, leftTrimmed) {
  const end = text.length - leftTrimmed.length
  return end > 0 && /(?: {4}|\t {0,3})$/.test(text.slice(Math.max(0, end - 4), end))
}

/** Whether a streamed prefix could still be a JSON tool envelope (not a non-JSON code fence). */
export function mayBeEnvelope(text) {
  const trimmed = text.trimStart()
  if (codeIndented(text, trimmed)) return false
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
export function scanToolFences(text, cache) {
  // Compare all completed lines before reusing them. Slice equality keeps the
  // full rewrite check cheap even for thousands of cumulative snapshots.
  const saved = cache?.prefix && text.slice(0, cache.prefix.length) === cache.prefix ? cache : undefined
  let { otherChar = '', otherLen = 0, openToolStart = -1, lastClosedTool } = saved ?? {}
  let pos = saved?.prefix.length ?? 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl < 0 ? text.length : nl
    const rawLine = text.slice(pos, lineEnd)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const leftTrimmed = line.trimStart()
    const trimmed = leftTrimmed.trimEnd()
    if (codeIndented(line, leftTrimmed)) {
      // Indented code cannot open a tool block or close an enclosing example.
      if (trimmed) lastClosedTool = undefined
    } else if (openToolStart >= 0) {
      if (trimmed.startsWith('```') && text.length - pos <= 256) {
        // The notice may share the closing line or start on the next one.
        // Hold even a split prefix so the JSON never streams before we decide.
        const tail = text.slice(pos + line.indexOf('```') + 3).trim().toLowerCase().replace(/\s+/g, ' ').replaceAll('’', "'")
        // Keep the closing line provisional: a notice can arrive a frame later.
        if (!tail) {
          const proseEnd = trimTrailingWsBefore(text, openToolStart)
          return { safeEnd: proseEnd, trailing: { fenceStart: openToolStart, proseEnd } }
        }
        if (TOOL_FOOTERS.some((footer) => footer.startsWith(tail))) {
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
      if (trimmed.length >= otherLen && trimmed[0] === otherChar && (otherChar === '`' ? /^`+$/.test(trimmed) : /^~+$/.test(trimmed))) {
        otherChar = ''
        otherLen = 0
      }
    } else if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0]
      let len = 0
      while (len < trimmed.length && trimmed[len] === ch) len++
      const info = trimmed.slice(len).trim()
      const lang = ch === '`' && len === 3 && info.length <= 'tool_calls'.length ? info.toLowerCase() : undefined
      if (nl >= 0 && ch === '`' && info.includes('`')) {
        // A backtick fence's info string cannot contain a backtick (e.g. a code span).
        lastClosedTool = undefined
      } else if (lang === 'tool_calls') {
        openToolStart = pos
        lastClosedTool = undefined
      } else if (nl < 0 && lang !== undefined && 'tool_calls'.startsWith(lang)) {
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
    if (cache && nl >= 0) {
      cache.prefix = text.slice(0, pos)
      cache.otherChar = otherChar
      cache.otherLen = otherLen
      cache.openToolStart = openToolStart
      cache.lastClosedTool = lastClosedTool
    }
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

/** Only an entire response or a top-level trailing tool_calls fence can request an action. */
function envelopeBody(text) {
  const start = text.trimStart()
  if (codeIndented(text, start)) return ''
  if (!start.startsWith('```')) return start.trimEnd()
  const trimmed = start.trimEnd()
  const body = trimmed.replace(/^```[ \t]*(?:json|tool_calls)?[ \t]*\r?\n/i, '')
  // Backticks inside a JSON string are not a closing Markdown line.
  if (/\n[ \t]*`{3,}(?!`)[ \t]*\s*\S/.test(body)) return ''
  return body.replace(/`{3,}$/, '').trim()
}

function missingArgsRetryPrompt(summary) {
  return `Your previous tool_calls omitted required argument(s): ${summary}. Reply with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON using the exact required property names (replacing any wrong key names) and keeping any other valid calls from that response.`
}

/** One-shot corrective prompt when the model emits an unparseable or truncated tool_calls envelope. */
const MALFORMED_ENVELOPE_RETRY_PROMPT = 'Your previous tool_calls JSON was malformed or truncated and could not be parsed. Reply again with ONLY a valid, complete {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON object. Escape backslashes as \\\\, double quotes as \\", and newlines as \\n; if a command has complex nested quotes, simplify it or write a script file first.'

const TOOL_FOOTER_RETRY_PROMPT = 'The client did not run any calls from your last reply because you added text after the tool block. If you intended to run these tools, resend ONLY the original {"tool_calls":[...]} JSON object with the same arguments. End your reply at the closing brace. The client supplies the result. If you were showing an example, explain it in prose without resending the block.'

/** One-shot corrective prompt when upstream Gemini-Web corrupts tool_calls arguments with `[invalid URL]` or `/search?q=` rewrites. */
const INVALID_URL_RETRY_PROMPT = 'Upstream Gemini-Web corrupted a URL, domain, IP, filename, dotted identifier, or angle-bracketed token in your previous tool_calls arguments (replacing it with "[invalid URL]" or a "/search?q=..." link). Reply again with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON object. Inside JSON string values, escape "." as \\u002e, ":" as \\u003a, "<" as \\u003c, and ">" as \\u003e (for example: Date\\u002enow, target\\u002eis_file, file\\u002emd, \\u003cpath\\u003apath\\u003e, http\\u003a//127\\u002e0\\u002e0\\u002e1\\u003a7897) so JSON.parse restores the exact original text.'

/** A valid example followed by an explanation is prose, even when it starts on line one. */
function hasTextAfterObject(text) {
  let depth = 0, quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted && ch === '\\') i++
    else if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '{') depth++
    else if (!quoted && ch === '}' && --depth === 0) return i + 1 < text.length
  }
  return false
}

/** Parse once and validate the whole batch before executing any private or external tool. */
export function inspectToolReply(turn, tools, { userText, linkOptions, corrections, log }) {
  if (!tools.length || turn.media?.length) return {}
  const { text } = turn
  const fence = scanToolFences(text).trailing
  const retry = (kind, prompt, diagnostic, message, code = CODES.UNKNOWN) => {
    if (corrections.has(kind) || !turn.conv || !turn.resp) {
      throw new GeminiWebError(message, code, { retryable: code === CODES.MALFORMED })
    }
    corrections.add(kind)
    log?.(`retrying ${diagnostic}`)
    return { fence, correction: prompt }
  }
  if (fence?.closeStart !== undefined) {
    if (/end\s+of\s+tool\s+calls\./i.test(userText) || !hasDeclaredToolEnvelope(text, fence, tools)) return {}
    return retry('format', TOOL_FOOTER_RETRY_PROMPT, 'tool_calls followed by a simulated tool result once',
      'Gemini-Web appended a simulated tool result. The tool request was not executed.')
  }
  const body = envelopeBody(fence ? text.slice(fence.fenceStart) : text)
  if (!/^\{\s*(?:"tool_calls"\s*:|"name"\s*:)/.test(body)) return {}
  const parsed = parseLooseJson(body)
  if (!parsed && hasTextAfterObject(body)) return {}
  const offered = new Set(tools.map(tool => tool.name))
  const single = isSingleCall(parsed)
  // Generic JSON can describe a function, a configuration or a test case.
  // Outside the dedicated fence keep the legacy shorthand only for an exact
  // call to a declared tool. Never execute a field embedded in a larger record.
  if (!fence && parsed) {
    const keys = Object.keys(parsed)
    if (Object.hasOwn(parsed, 'tool_calls') ? keys.length !== 1
      : !single || keys.length !== 2 || !offered.has(parsed.name)) return {}
  }
  if (!single && !/^\{\s*(?:"tool_calls"\s*:|"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:)/.test(body)) return {}
  const list = Array.isArray(parsed?.tool_calls) ? parsed.tool_calls : single ? [parsed] : []
  const unknown = [...new Set(list.map(call => call?.name).filter(name => typeof name === 'string' && name && !offered.has(name)))]
  if (unknown.length) {
    const names = unknown.join(', ')
    return retry('format', `Your previous tool_calls referenced unknown tool name(s): ${names}. Reply with ONLY a valid {"tool_calls":[...]} JSON object using tool names declared in <available_tools>, or answer directly in prose if no tool is needed.`,
      `unknown tool name(s) once (${names})`, `Gemini-Web called unknown tool(s): ${names}`)
  }
  const calls = []
  for (const call of list) {
    if (!call || !offered.has(call.name)) break
    const args = argumentsOf(call.arguments, linkOptions)
    if (args === undefined) break
    calls.push({ id: `call_${randomBytes(8).toString('hex')}_${calls.length}`, name: call.name, arguments: args })
  }
  if (!calls.length || calls.length !== list.length) {
    const damaged = body.includes(INVALID_URL_TOKEN) || body.includes('/search?q=')
    return retry('format', damaged ? INVALID_URL_RETRY_PROMPT : MALFORMED_ENVELOPE_RETRY_PROMPT,
      `malformed tool_calls envelope once (${body.length} chars)`, 'malformed or truncated tool_calls envelope', CODES.MALFORMED)
  }
  const corrupt = corruptedToolCallNames(calls, userText, linkOptions)
  if (corrupt.length) {
    const reason = calls.some(call => call.arguments.includes(INVALID_URL_TOKEN)) ? INVALID_URL_TOKEN : '/search?q='
    return retry('url', INVALID_URL_RETRY_PROMPT, `tool_calls corrupted by upstream ${reason} once (${corrupt.join(', ')})`,
      `Gemini-Web returned damaged tool arguments (${corrupt.join(', ')}). No calls from this batch were run.`, CODES.INVALID_TOOL_ARGUMENTS)
  }
  const missing = missingRequiredArgs(calls, tools)
  if (missing) {
    return retry('required', missingArgsRetryPrompt(missing), `tool_calls with missing required args once (${missing})`,
      `Gemini-Web returned incomplete tool arguments (${missing}). No calls from this batch were run.`, CODES.INVALID_TOOL_ARGUMENTS)
  }
  return { fence, calls }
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

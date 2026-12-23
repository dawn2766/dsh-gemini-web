/**
 * The Gemini-Web site client.
 *
 * Every step is a plain HTTP call the site's own browser bundle makes: password
 * login, car (instance) entry, the page-token scrape, image upload, and the
 * batchexecute StreamGenerate RPC. Nothing here parses or drives a web page.
 *
 * State that survives a restart — the session cookies and the car they are
 * bound to — is the caller's to persist; this module only mints it.
 *
 * @module dsh-gemini-web/site
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

import { CODES, GeminiWebError, raceSignal } from './failure.mjs'

// Keep the site's existing compatibility prefix and identify the actual plugin
// using DSH's public product/version (+url) convention on every provider call.
const { version } = createRequire(import.meta.url)('../package.json')
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  + ` dsh-gemini-web/${version} (+https://github.com/dawn2766/dsh-gemini-web)`

/** StreamGenerate path; the frontend service name is stable across deployments. */
const RPC_PATH = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'

/** Generic batchexecute path (used to poll async video generation turns via `hNvQHb`). */
const BATCHEXECUTE_PATH = '/_/BardChatUi/data/batchexecute'

/** Model id → the `x-goog-ext-525001261-jspb` slot-14 mode code. */
const MODES = { auto: 6, helium: 1, neon: 3 }

/** Thinking level → `inner[80]` and header slot 15. */
const LEVELS = { low: 1, medium: 4, high: 2, max: 2 }

/** The site's code for "this account cannot use Gemini" (account/policy/region blocked on this car). */
export const CODE_ACCOUNT_UNAVAILABLE = 1061

/** The site's codes for a quota stop on this car (1003 account quota, 1173 model tier quota). */
const QUOTA_CODES = new Set([1003, 1173])

/** The site's code for an uncontinuable thread (start a new conversation). */
export const CODE_THREAD_DEAD = 1097

/** The site's code for too many requests on a car (rate limit). */
const CODE_RATE_LIMIT = 1155

/**
 * Standard gRPC status codes surfaced in `wrb.fr` error rows (`row[5][0]`) when
 * no localized `BardErrorInfo` message is present (e.g. `upstream 8: upstream error`
 * carrying `BardErrorInfo [1095]`, or `upstream 13: upstream error`).
 */
const CODE_DEADLINE_EXCEEDED = 4
const CODE_RESOURCE_EXHAUSTED = 8
const CODE_INTERNAL = 13
const CODE_UNAVAILABLE = 14
const CODE_UNAUTHENTICATED = 16

/**
 * The site's code for a request it will not take as shaped (gRPC
 * INVALID_ARGUMENT). It arrives with no message at all, which is what an
 * oversized prompt looks like here — `upstream 3: upstream error`.
 *
 * Classifying it as CONTEXT_WINDOW_EXCEEDED is what lets DSH compact and retry.
 * A genuinely malformed request then costs one wasted compaction before the
 * same error surfaces; leaving it UNKNOWN instead killed the turn outright and
 * made the following model switch fail too.
 */
export const CODE_BAD_REQUEST = 3

/**
 * The site's content filter, which refuses a whole request with HTTP 403 and a
 * JSON `request_failed` body naming the word it objected to.
 *
 * It arrives as 403, so it used to be classified AUTH: the user was told the
 * key was invalid, re-logged in, and it failed again, because nothing about the
 * login was ever wrong. A replayed history keeps the offending word, so the
 * refusal is permanent for that prompt — retrying or re-authenticating cannot
 * help, and only the caller choosing different words can.
 */
const CONTENT_REFUSAL_RE = /敏感词|违禁内容|sensitive words?|prohibited content/i

/** Whether a non-OK StreamGenerate body is the site's content filter answering. */
function isContentRefusal(text) {
  return typeof text === 'string' && CONTENT_REFUSAL_RE.test(text)
}

/** The words a refusal body names, so the prompt can show them differently. */
export function refusedWordsOf(text) {
  return [...String(text ?? '').matchAll(/【([^】]{1,40})】/gu)].map((match) => match[1])
}

/**
 * Largest request body this client will send.
 *
 * The site takes 10MiB: a body 20000 bytes under it is answered, one 20000 over
 * fails with `r.Request.ParseForm failed: http: POST too large`. That brackets
 * the cap to a round 10MiB, so only a sliver of headroom is left — enough that a
 * body is never uploaded just to bounce off the real limit and come back as a
 * 500 that reads like a site fault.
 *
 * It applies to the encoded `f.req` body, not to the prompt: each UTF-8 byte of
 * prompt becomes `%XX`, so a prompt grows up to ~3.4x on the way out.
 */
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024 - 1024

/** Heuristic for upstream errors indicating the prompt exceeded context/payload limits. */
const CONTEXT_OVERFLOW_RE = /context.{0,24}(?:length|window|limit|exceed)|prompt.{0,20}too\s+long|(?:payload|POST)\s+too\s+large|request\s+entity\s+too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:token|length|size|context)|输入过长|上下文超限|超出.{0,12}(?:长度|限制|上限)/i

/** Some gateways encode HTTP failures as JSON under an HTTP 200 response. */
function isHttpFailure(code) {
  return Number.isInteger(code) && code >= 400 && code < 600
}

/** Accept numeric statuses and decimal strings without coercing null, false or arrays to a verdict. */
function gatewayCode(body) {
  const code = body?.code
  return typeof code === 'string' && /^\d+$/.test(code) ? Number(code) : code
}

/** Heuristic for JSON/RPC error messages indicating expired or rejected auth. */
const AUTH_MSG_RE = /login|auth|unauthoriz|token|session|登录|认证|凭证/i

/** Whether a JSON error code/message indicates authentication failure. */
function isAuthPayload(code, detail) {
  return code === 401 || code === 403 || (typeof detail === 'string' && AUTH_MSG_RE.test(detail))
}

/**
 * Single HTTP non-OK status classifier shared across all site endpoints.
 * Content filter (HTTP 403) is always checked ahead of AUTH when enabled.
 */
function classifyHttpError(status, body, what, { checkFilter = false, checkOverflow = false } = {}) {
  const snippet = typeof body === 'string' && body.length > 0 ? `: ${body.slice(0, 200)}` : ''
  if (checkFilter && isContentRefusal(body)) {
    return new GeminiWebError(`the site's content filter refused this request${snippet}`, CODES.CONTENT_REFUSED, { refusedWords: refusedWordsOf(body) })
  }
  if (status === 401 || status === 403) {
    return new GeminiWebError(`${what} unauthorized (HTTP ${status})${snippet}`, CODES.AUTH)
  }
  if (checkOverflow && (status === 413 || ((status === 400 || status >= 500) && isContextOverflowText(body)))) {
    return new GeminiWebError(`${what} payload/context exceeded (HTTP ${status})${snippet}`, CODES.CONTEXT_WINDOW_EXCEEDED)
  }
  if (status === 429) {
    return new GeminiWebError(`${what} rate limited (HTTP 429)${snippet}`, CODES.RATE_LIMIT, { retryable: true })
  }
  if (status === 408) {
    return new GeminiWebError(`${what} timed out (HTTP 408)${snippet}`, CODES.TIMEOUT, { retryable: true })
  }
  return new GeminiWebError(`${what} HTTP ${status}${snippet}`, status >= 500 ? CODES.SERVER : CODES.UNKNOWN, { retryable: status >= 500 })
}

/** Both generation and history polling use the same two error row shapes. */
function rpcFault(row) {
  if (row[0] === 'er') {
    const code = row[5]
    if (typeof code === 'number' && code !== 0) {
      return { code, er: true, message: typeof row[6] === 'string' ? row[6].slice(0, 160) : `batchexecute error ${code}` }
    }
    return
  }
  if (row[0] !== 'wrb.fr' || typeof row[2] === 'string') return
  const match = JSON.stringify(row).match(/BardErrorInfo[^[]*\[(\d+)[^"\]]*"([^"]+)"/)
  if (match) return { code: Number(match[1]), message: match[2] }
  if (!Array.isArray(row[5]) || typeof row[5][0] !== 'number' || row[5][0] === 0) return
  const message = typeof row[6] === 'string' ? row[6] : typeof row[5][1] === 'string' ? row[5][1] : 'upstream error'
  return { code: row[5][0], message: message.slice(0, 160) }
}

/** Single classifier for batchexecute `er` / `wrb.fr` upstream error frames. */
function classifyUpstreamError(upstream) {
  const { code, message, er } = upstream
  if (code === 413 || isContextOverflowText(message)) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.CONTEXT_WINDOW_EXCEEDED, { upstreamCode: code })
  }
  // Ahead of 401/403 so a content refusal is never misreported as a credential failure.
  if (isContentRefusal(message)) {
    return new GeminiWebError(`the site's content filter refused this request: ${message}`, CODES.CONTENT_REFUSED, { upstreamCode: code, refusedWords: refusedWordsOf(message) })
  }
  if (code === 401 || code === 403 || code === CODE_UNAUTHENTICATED || (er && code === 400)) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.AUTH, { upstreamCode: code })
  }
  if (QUOTA_CODES.has(code)) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.QUOTA, { upstreamCode: code })
  }
  if (code === CODE_RATE_LIMIT || code === CODE_RESOURCE_EXHAUSTED || code === 429) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.RATE_LIMIT, { retryable: true, upstreamCode: code })
  }
  if (code === CODE_DEADLINE_EXCEEDED || code === 408) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.TIMEOUT, { retryable: true, upstreamCode: code })
  }
  // Account and thread refusals retain the numeric code for local recovery.
  // SERVER would restart the entire car budget in DSH on every failure.
  if (code === CODE_INTERNAL || code === CODE_UNAVAILABLE || (code >= 500 && code < 600)) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.SERVER, { retryable: true, upstreamCode: code })
  }
  if (code === CODE_BAD_REQUEST) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.CONTEXT_WINDOW_EXCEEDED, { upstreamCode: code })
  }
  return new GeminiWebError(`upstream ${code}: ${message}`, CODES.UNKNOWN, { upstreamCode: code })
}

/** Whether an upstream error message indicates context or payload overflow. */
function isContextOverflowText(text) {
  return typeof text === 'string' && text.length > 0 && CONTEXT_OVERFLOW_RE.test(text)
}

/** How long a body may stay silent before the turn is treated as lost. */
const STALL_MS = 90_000

/** Idle read timeout for bounded non-streaming body reads (app shell HTML, media downloads). */
const BODY_READ_IDLE_MS = 30_000

/** Retain enough error text for gateway classification without downloading a whole error page. */
const MAX_ERROR_CHARS = 16 * 1024

/** Default polling interval while Gemini finishes rendering a video or audio track (HTTP 206). */
const MEDIA_POLL_MS = 5_000

/** Maximum time spent waiting for a generated video or audio track to settle. */
const MEDIA_POLL_TIMEOUT_MS = 180_000

/** Maximum time spent polling an async generation job (e.g. Veo video) via `hNvQHb`. */
const ASYNC_POLL_TIMEOUT_MS = 240_000

/** Upper bound on a single downloaded media file, in bytes (150 MiB). */
const MEDIA_MAX_BYTES = 150 * 1024 * 1024

/** Internal Google placeholder lines emitted alongside generated media. */
const CARD_CONTENT_RE = /^\s*https?:\/\/googleusercontent\.com\/card_content\/[\w-]+/
const ARTIFACTS_RE = /[ \t]*https?:\/\/googleusercontent\.com\/[\w-]+\/[\w-]+(?:\?[^\s]*)?[ \t]*\n*/g

/** Precompiled token matchers for the app shell HTML. */
const RE_TOKEN_AT = /"SNlM0e":"([^"]+)"/
const RE_TOKEN_FSID = /"FdrFJe":"([^"]+)"/
const RE_TOKEN_BL = /"cfb2h":"([^"]+)"/

function abortErrorOf(signal, fallback) {
  return signal?.reason ?? fallback ?? new DOMException('The operation was aborted.', 'AbortError')
}

/** Extract underlying transport cause (e.g. ECONNRESET / UND_ERR_SOCKET) when fetch collapses it to "fetch failed". */
function causeDetail(error) {
  const msg = error?.message ?? 'unknown'
  const cause = error?.cause
  const detail = cause?.code ?? cause?.message
  return detail && !msg.includes(String(detail)) ? `${msg} (${detail})` : msg
}

// A discarded stream can be one branch of a tee. Waiting for cancel() would
// then block retries or early returns until the other branch also finishes.
async function discard(body) {
  try { await body?.cancel?.() } catch { /* best effort */ }
}

// Only failures at the reader boundary can be superseded by a complete RPC
// error or a confirmed job ID. Never swallow an exception from a consumer.
class ResponseReadError extends GeminiWebError {}

/** Guard each read, keeping consumer exceptions separate from socket failures. */
async function readChunks(response, what, signal, consume, timeoutMs = BODY_READ_IDLE_MS) {
  if (signal?.aborted) {
    discard(response.body)
    throw abortErrorOf(signal)
  }
  const reader = response.body.getReader()
  let done = false
  let idle = false
  const cancel = () => { void discard(reader) }
  const onIdle = () => { idle = true; cancel() }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      const timer = setTimeout(onIdle, timeoutMs)
      let outcome
      try {
        outcome = await reader.read()
      } catch (error) {
        if (!idle && !signal?.aborted) {
          if (error instanceof GeminiWebError) throw error
          throw new ResponseReadError(`${what} read failed: ${causeDetail(error)}`, CODES.TRANSPORT, { cause: error, retryable: true })
        }
      } finally {
        clearTimeout(timer)
      }
      // cancel() can resolve read() as a clean EOF.
      if (signal?.aborted) throw abortErrorOf(signal)
      if (idle) throw new ResponseReadError(`${what} read stalled for ${timeoutMs}ms`, CODES.TIMEOUT, { retryable: true })
      done = outcome.done
      if (done || consume(outcome.value) === true) break
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!done && !idle && !signal?.aborted) cancel()
    reader.releaseLock?.()
  }
}

/** Decode across byte boundaries. Returning true from consume discards the unread tail. */
async function readTextChunks(response, what, signal, consume, timeoutMs) {
  if (typeof response.body?.getReader !== 'function') {
    signal?.throwIfAborted()
    const text = await response.text()
    signal?.throwIfAborted()
    consume(text)
    return
  }
  const decoder = new TextDecoder()
  await readChunks(response, what, signal, bytes => consume(decoder.decode(bytes, { stream: true })), timeoutMs)
  const tail = decoder.decode()
  if (tail) consume(tail)
}

async function readTextWithTimeout(response, what, signal, limit = response.ok ? Infinity : MAX_ERROR_CHARS) {
  let text = ''
  try {
    await readTextChunks(response, what, signal, chunk => {
      text += chunk.slice(0, limit - text.length)
      return text.length >= limit
    })
  } catch (error) {
    // A failed diagnostic read does not supersede an HTTP failure.
    if (response.ok || signal?.aborted) throw error
  }
  return text
}

export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortErrorOf(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Session calls accept either a signal or the documented { signal, tries } shorthand. */
function requestOptions(signal, options) {
  if (signal && typeof signal.addEventListener !== 'function') {
    options = { ...signal, ...options }
    signal = options.signal
  }
  return { signal, tries: options?.tries, fetch: options?.fetch }
}

/**
 * True for a failure a repeated request can survive: a dropped socket, a
 * timeout, a 5xx. Everything else is the site's answer.
 * @param {unknown} error - a caught value.
 * @returns {boolean} whether the request is worth repeating.
 */
export function isRetryable(error) {
  return error?.retryable === true
}

/**
 * One request with a deadline, retried while the failure is transport-level.
 *
 * The site drops TLS connections and stalls far more often than a normal API,
 * so every call gets a deadline; without one a stuck socket holds a whole
 * session build open.
 *
 * @param {string} url - absolute URL.
 * @param {RequestInit} init - fetch options.
 * @param {{ tries?: number, timeoutMs?: number, fetch?: typeof fetch, returnServerError?: boolean }} [options] - transport and retry controls.
 * @returns {Promise<Response>} the first non-retryable response.
 * @throws {GeminiWebError} `TRANSPORT`, `TIMEOUT` or `SERVER` after exhausting retries.
 */
export async function request(url, init = {}, options = {}) {
  const tries = options.tries ?? 4
  const timeoutMs = options.timeoutMs ?? 20_000
  const fetchImpl = options.fetch ?? fetch
  let last
  for (let attempt = 0; attempt < tries; attempt++) {
    if (init.signal?.aborted) throw abortErrorOf(init.signal)
    // The deadline covers the wait for headers only: a StreamGenerate body
    // legitimately runs for minutes and is guarded by its own idle timer.
    const controller = new AbortController()
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let pending
    try {
      // An injected transport can ignore abort or resolve concurrently with it.
      pending = Promise.resolve(fetchImpl(url, { ...init, signal }))
      const response = await raceSignal(pending, signal)
      signal.throwIfAborted()
      // A 5xx is the site failing, not answering; a 4xx is an answer.
      if (response.status < 500 || (options.returnServerError === true && attempt === tries - 1)) return response
      discard(response.body)
      last = new GeminiWebError(`site returned HTTP ${response.status}`, CODES.SERVER, { retryable: true })
    } catch (error) {
      if (signal.aborted) void pending?.then(response => discard(response?.body), () => {})
      if (init.signal?.aborted) throw abortErrorOf(init.signal, error)
      const timedOut = controller.signal.aborted
      last = new GeminiWebError(
        timedOut ? `site timed out after ${timeoutMs}ms` : `site unreachable: ${causeDetail(error)}`,
        timedOut ? CODES.TIMEOUT : CODES.TRANSPORT,
        { cause: error, retryable: true },
      )
    } finally {
      clearTimeout(timer)
    }
    if (attempt < tries - 1) {
      const delay = Math.round(300 * (attempt + 1) * (0.8 + Math.random() * 0.4))
      await sleep(delay, init.signal)
    }
  }
  throw last
}

/**
 * The `name=value` pairs of every `Set-Cookie` on a response.
 * @param {Response} response - the response.
 * @returns {string[]} cookie pairs, ready to join with `; `.
 */
export function cookiePairs(response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0].trim()).filter(Boolean)
}

/** Merge cookie jars, keeping the newest value per cookie name. */
export function mergeCookies(base, incoming) {
  const jar = new Map()
  for (const cookie of [...base, ...incoming]) {
    const pair = String(cookie ?? '').split(';')[0].trim()
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair)
  }
  return [...jar.values()]
}

/** Accumulate only the cookies changed by this turn for concurrent commits.
 * Keep the complete request-local jar for polls and media prefetch. */
function updateResponseCookies(turn, response) {
  const incoming = typeof response.headers?.getSetCookie === 'function' ? cookiePairs(response) : []
  if (!incoming.length) return
  turn.cookies = mergeCookies(turn.cookies, incoming)
  turn.cookieUpdates = mergeCookies(turn.cookieUpdates ?? [], incoming)
}

/** The cookie header value for a jar. */
const cookieHeader = (cookies) => cookies.join('; ')

/**
 * Read a bounded JSON body, or throw a classified failure.
 * @param {Response} response - the response.
 * @param {string} what - what was being read, for the message.
 * @returns {Promise<any>} the parsed body.
 */
async function jsonOf(response, what, signal) {
  const body = await readTextWithTimeout(response, what, signal)
  if (!response.ok) throw classifyHttpError(response.status, body, what)
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    if (body.trimStart().startsWith('<')) {
      throw new GeminiWebError(`${what} returned HTML instead of JSON (session may have expired)`, CODES.AUTH, { cause: error })
    }
    throw new GeminiWebError(`${what} returned non-JSON: ${body.slice(0, 200)}`, CODES.MALFORMED, { cause: error })
  }
  const code = gatewayCode(parsed)
  if (code !== undefined) {
    if (!Number.isInteger(code)) throw new GeminiWebError(`${what} returned an invalid status code`, CODES.MALFORMED)
    if (isHttpFailure(code)) throw classifyHttpError(code, String(parsed.msg ?? parsed.message ?? ''), what)
    parsed.code = code
  }
  return parsed
}

/**
 * Password login. The site mints a session cookie good for about a day, which
 * is why the caller persists it instead of logging in again.
 * @param {string} base - site origin, no trailing slash.
 * @param {{ userToken: string, password: string }} account - the configured account.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signalOrOptions] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the cookie jar.
 */
export async function login(base, account, signalOrOptions, options) {
  const { signal, ...reqOpts } = requestOptions(signalOrOptions, options)
  const response = await request(`${base}/frontend-api/login`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ userToken: account.userToken, password: account.password }),
  }, reqOpts)
  const body = await jsonOf(response, 'login', signal)
  // The site answers 200 with a code for a wrong password, so a status check
  // alone would report success and then fail on the first RPC.
  if (body?.code === undefined) throw new GeminiWebError('login response has no status code', CODES.MALFORMED)
  if (body.code !== 1) throw new GeminiWebError(`login rejected: ${body.msg ?? 'no reason given'}`, CODES.AUTH)
  const cookies = mergeCookies([], cookiePairs(response))
  if (cookies.length === 0) throw new GeminiWebError('login returned no session cookie', CODES.AUTH)
  return cookies
}

/**
 * Extract the Gemini subscription plan summary from `/frontend-api/getme` data.
 * @param {any} data - `body.data` returned by `/frontend-api/getme`.
 * @returns {{ expireTime: string | null, active: boolean, isLongTerm: boolean, tier: 'Ultra' | 'Pro' | null } | null}
 */
export function parseGeminiPlan(data) {
  if (data === null || typeof data !== 'object') return null
  const gemini = data.products && typeof data.products === 'object' ? data.products.gemini : undefined
  const clean = (value) => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 && trimmed !== '未订阅' ? trimmed : null
  }
  const expireTime = clean(gemini?.expireTime) ?? clean(data.geminiExpireTime) ?? clean(gemini?.queueEndTime)
  const isLongTerm = gemini?.isLongTerm === true
  let active = typeof gemini?.active === 'boolean' ? gemini.active : undefined
  if (active === undefined) {
    if (isLongTerm) active = true
    else if (expireTime !== null) {
      const ms = Date.parse(expireTime.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})$/, '$1T$2'))
      active = Number.isFinite(ms) ? ms > Date.now() : true
    } else active = false
  }
  const tier = data.isGeminiUltra === true || gemini?.isMax === true
    ? 'Ultra'
    : (data.isGeminiPro === true || gemini?.isPlus === true ? 'Pro' : null)
  return { expireTime, active, isLongTerm, tier }
}

/**
 * Read the authenticated account profile from `/frontend-api/getme`.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signalOrOptions] - cancellation or options.
 * @param {{ tries?: number, fetch?: typeof fetch }} [options] - request options.
 * @returns {Promise<ReturnType<typeof parseGeminiPlan>>} parsed Gemini plan summary.
 */
export async function getProfile(base, cookies, signalOrOptions, options) {
  const { signal, ...reqOpts } = requestOptions(signalOrOptions, options)
  const response = await request(`${base}/frontend-api/getme`, {
    method: 'GET',
    signal,
    headers: { 'user-agent': UA, cookie: cookieHeader(cookies) },
  }, reqOpts)
  const body = await jsonOf(response, 'profile', signal)
  if (body?.code !== undefined && body.code !== 1 && body.code !== 200) {
    const detail = String(body?.msg ?? body?.message ?? '')
    if (isAuthPayload(body.code, detail)) {
      throw new GeminiWebError(`profile unauthorized: ${detail || `code ${body.code}`}`, CODES.AUTH)
    }
    throw new GeminiWebError(`profile failed: ${detail || `code ${body.code}`}`, body.code === 0 ? CODES.UNKNOWN : CODES.SERVER)
  }
  return parseGeminiPlan(body?.data)
}

/**
 * List the account's cars (model instances), each with its quota reading.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signalOrOptions] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<any[]>} the car entries as the site reports them.
 */
export async function listCars(base, cookies, signalOrOptions, options) {
  const { signal, ...reqOpts } = requestOptions(signalOrOptions, options)
  const pageSize = 200
  const maxPages = 10
  const all = []
  for (let page = 1; page <= maxPages; page++) {
    const response = await request(`${base}/frontend-api/geminiCarpage`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', 'user-agent': UA, cookie: cookieHeader(cookies) },
      body: JSON.stringify({ page, size: pageSize }),
    }, reqOpts)
    const body = await jsonOf(response, 'car list', signal)
    const list = body?.data?.list
    if (!list?.length && body?.code !== undefined && body.code !== 1 && body.code !== 200) {
      const detail = String(body?.msg ?? body?.message ?? '')
      if (isAuthPayload(body.code, detail)) {
        throw new GeminiWebError(`car list unauthorized: ${detail || `code ${body.code}`}`, CODES.AUTH)
      }
      const refused = body.code === 0
      throw new GeminiWebError(`car list failed: ${detail || `code ${body.code}`}`,
        refused ? CODES.UNKNOWN : CODES.SERVER, { retryable: !refused })
    }
    if (!Array.isArray(list)) throw new GeminiWebError('car list response has no list', CODES.MALFORMED)
    all.push(...list)
    const total = Number(body?.data?.pagination?.total ?? body?.data?.total ?? 0)
    if (list.length === 0 || !(total > all.length)) break
  }
  return all
}

/**
 * Classify one car entry into its upstream group using structured flags
 * (`isUltra`, `isPro`, `accountType`) rather than `carID` naming.
 * @param {any} car - entry from {@link listCars}.
 * @returns {'ultra' | 'pro' | 'free' | null}
 */
export function carTier(car) {
  const type = typeof car?.accountType === 'string' ? car.accountType.trim().toLowerCase() : ''
  if (car?.isUltra === true || type === 'ultra') return 'ultra'
  if (car?.isPro === true || type === 'pro') return 'pro'
  if (car?.isPro === false || type === 'free') return 'free'
  return null
}

/**
 * Whether a car entry is eligible for an account of `tier`.
 * Pro excludes Ultra and Free; Ultra excludes Free; unknown/free excludes Ultra.
 * @param {any} car - entry from {@link listCars}.
 * @param {'Ultra' | 'Pro' | null | undefined} tier - account tier.
 * @returns {boolean}
 */
export function carAllowedForTier(car, tier) {
  const ct = carTier(car)
  if (tier === 'Ultra') return ct !== 'free'
  if (tier === 'Pro') return ct !== 'ultra' && ct !== 'free'
  return ct !== 'ultra'
}

/**
 * The cars this account can actually use, best first.
 *
 * Filters by the account's subscription tier: Pro accounts exclude both Ultra
 * (refused with `您不是Ultra用户`) and Free cars (which cannot run Neon); Ultra
 * accounts exclude Free cars and prefer Ultra before Pro; unknown/free accounts
 * exclude Ultra cars. Cars reporting a pending quota reset or zero quota are
 * skipped.
 * @param {any[]} cars - entries from {@link listCars}.
 * @param {'Ultra' | 'Pro' | null} [tier] - account tier from {@link getProfile}.
 * @returns {any[]} usable cars, most remaining quota first.
 */
export function usableCars(cars, tier) {
  const remaining = (car) => {
    const five = car?.usage?.five_hour
    const weekly = car?.usage?.weekly
    return Math.min(
      five == null ? 100 : Number(five.remaining_percent ?? 100),
      weekly == null ? 100 : Number(weekly.remaining_percent ?? 100),
    )
  }
  return cars
    .filter((car) => car?.carID
      && Number(car.status) === 1
      && !(Number(car.clears_in_usage) > 0)
      && carAllowedForTier(car, tier)
      && remaining(car) > 0)
    .sort((a, b) => {
      if (tier === 'Ultra') {
        const diff = (carTier(b) === 'ultra' ? 1 : 0) - (carTier(a) === 'ultra' ? 1 : 0)
        if (diff !== 0) return diff
      }
      return remaining(b) - remaining(a)
    })
}

/**
 * Enter one car, binding the session cookies to it.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar from login.
 * @param {string} carId - the car to enter.
 * @param {string} carType - the site's car family (`gemini`).
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signalOrOptions] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the jar, now carrying the car binding.
 */
export async function enterCar(base, cookies, carId, carType, signalOrOptions, options) {
  const { signal, ...reqOpts } = requestOptions(signalOrOptions, options)
  const response = await request(
    `${base}/auth/loginSession?carid=${encodeURIComponent(carId)}&carType=${encodeURIComponent(carType)}`,
    { signal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    reqOpts,
  )
  const body = await jsonOf(response, `enter car ${carId}`, signal)
  // Success answers {"code":1,"data":"/app"}; a refusal answers code 0 with a
  // reason, and that reason is the only thing that says which car to avoid.
  if (body?.code === undefined) throw new GeminiWebError('car entry response has no status code', CODES.MALFORMED)
  if (body.code !== 1) {
    const detail = String(body?.msg ?? body?.message ?? '')
    if (isAuthPayload(body?.code, detail)) {
      throw new GeminiWebError(`enter car ${carId} unauthorized: ${detail || `code ${body?.code}`}`, CODES.AUTH)
    }
    // A definite refusal may trigger a different car inside the session
    // manager. Repeating the entire DSH step cannot fix it on this car.
    if (body.code === 0) throw new GeminiWebError(`car ${carId} unusable: ${detail || 'no reason given'}`, CODES.UNKNOWN, { carScoped: true })
    throw new GeminiWebError(`car entry failed: ${detail || `code ${body.code}`}`, CODES.UNKNOWN)
  }
  return mergeCookies(cookies, cookiePairs(response))
}

/**
 * Scrape the three page tokens every RPC needs from the app shell.
 *
 * The shell is about a megabyte and the site ignores `Range`, so stop as soon
 * as the three tokens arrive. The tokens belong to the car session, so
 * they are persisted beside it and a restart does not pay for this again.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar, after car entry.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signalOrOptions] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<{ tokens: { at: string, fsid: string, bl: string }, cookies: string[] }>} tokens and the jar.
 */
export async function pageTokens(base, cookies, signalOrOptions, options) {
  const { signal, ...reqOpts } = requestOptions(signalOrOptions, options)
  const response = await request(
    `${base}/app/`,
    { signal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    reqOpts,
  )
  if (!response.ok) {
    discard(response.body)
    throw classifyHttpError(response.status, '', 'app shell')
  }
  const tokens = { at: undefined, fsid: undefined, bl: undefined }
  const scanTokens = (text) => {
    if (!tokens.at) tokens.at = text.match(RE_TOKEN_AT)?.[1]
    if (!tokens.fsid) tokens.fsid = text.match(RE_TOKEN_FSID)?.[1]
    if (!tokens.bl) tokens.bl = text.match(RE_TOKEN_BL)?.[1]
    return Boolean(tokens.at && tokens.fsid && tokens.bl)
  }
  // Stop reading the app shell as soon as all three tokens land.
  let windowBuf = ''
  let head = ''
  await readTextChunks(response, 'app shell', signal, chunk => {
    if (head.length < MAX_ERROR_CHARS) head += chunk.slice(0, MAX_ERROR_CHARS - head.length)
    windowBuf += chunk
    if (scanTokens(windowBuf)) return true
    // Keep a small tail so a token split across two chunks still matches.
    if (windowBuf.length > 512) windowBuf = windowBuf.slice(-512)
  })
  if (!tokens.at || !tokens.fsid || !tokens.bl) {
    if (head.trimStart().startsWith('{')) throw gatewayError(head, 'app shell')
    throw new GeminiWebError('app shell carries no page tokens; the session is not authenticated', CODES.AUTH)
  }
  return { tokens, cookies: mergeCookies(cookies, cookiePairs(response)) }
}

/** Some gateways wrap an HTTP error code in a successful JSON response. */
function uploadError(body, phase) {
  let code
  try { code = gatewayCode(JSON.parse(body)) } catch { /* unexpected upload response */ }
  if (isHttpFailure(code)) return classifyHttpError(code, body, phase)
  return new GeminiWebError(`${phase} failed: ${body.slice(0, 160)}`, code === 0 ? CODES.FILES_API : CODES.MALFORMED)
}

/**
 * Upload one image and return the blob reference the RPC body expects.
 *
 * A two-step resumable upload: `start` answers the upload URL in a header, then
 * the bytes are finalized against it. The body references the uploaded path,
 * never the bytes.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {{ data: Uint8Array, mediaType: string, name?: string }} image - bytes and type.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<unknown>} the `inner[0][3]` entry.
 */
export async function uploadImage(base, cookies, image, signal, fetchImpl) {
  const name = image.name ?? `image.${image.mediaType.split('/')[1] ?? 'png'}`
  const byteLength = image.data.byteLength ?? image.data.length
  const reqOpts = fetchImpl ? { fetch: fetchImpl } : undefined
  const uploadTimeoutMs = Math.max(30_000, Math.min(300_000, 20_000 + Math.ceil(byteLength / (512 * 1024)) * 1_000))
  const shared = {
    'user-agent': UA,
    origin: base,
    referer: `${base}/`,
    'push-id': 'feeds/mcudyrk2a4khkz',
    'x-tenant-id': 'bard-storage',
    'x-goog-upload-protocol': 'resumable',
  }
  const start = await request(`${base}/gemini/push/upload/`, {
    method: 'POST',
    signal,
    headers: {
      ...shared,
      cookie: cookieHeader(cookies),
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(byteLength),
    },
    body: `File name: ${name}`,
  }, reqOpts)
  if (!start.ok) {
    discard(start.body)
    throw classifyHttpError(start.status, '', 'image upload start')
  }
  const uploadUrl = start.headers.get('x-goog-upload-url')
  if (!uploadUrl) {
    const body = await readTextWithTimeout(start, 'image upload start', signal, MAX_ERROR_CHARS)
    throw uploadError(body, 'image upload start')
  }
  discard(start.body)
  const target = resolveMediaUrl(uploadUrl, base)
  const done = await request(target.href, {
    method: 'POST',
    signal,
    headers: {
      ...shared,
      ...sessionCookieHeaders(target, base, cookies),
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
      'x-goog-upload-command': 'upload, finalize',
      'x-goog-upload-offset': '0',
    },
    body: image.data,
  }, { ...reqOpts, tries: 2, timeoutMs: uploadTimeoutMs })
  // A broken error body must not turn a definitive 4xx into a retryable read failure.
  if (!done.ok) {
    discard(done.body)
    throw classifyHttpError(done.status, '', 'image upload finalize')
  }
  const blob = (await readTextWithTimeout(done, 'image upload finalize', signal)).trim()
  if (!blob.startsWith('/')) throw uploadError(blob, 'image upload finalize')
  // Exactly the shape the page's own client builds for inner[0][3].
  return [[[blob, 1, null, image.mediaType, randomUUID()], name, null, null, null, null, null, null, [0]]]
}

/** The `x-goog-ext-525001261-jspb` mode header. */
function modeHeader(mode, level, language) {
  const header = new Array(20).fill(null)
  header[0] = 1
  header[6] = language
  header[14] = mode
  header[15] = level > 0 ? level : null
  header[16] = randomUUID().toUpperCase()
  return JSON.stringify(header)
}

/**
 * Build the `inner` request array.
 *
 * A 99-slot sparse array is what the page's own client sends. Every slot not
 * set here is either per-session experiment noise the site accepts as null or a
 * value derived server-side from the mode header, verified by holding the body
 * fixed and varying only that header.
 * @param {string} prompt - the user-facing text.
 * @param {{ conv?: string, resp?: string } | undefined} thread - upstream ids to continue.
 * @param {{ mode: number, level: number, language: string, images?: unknown[] }} options - request shape.
 * @returns {unknown[]} the inner array.
 */
export function buildInner(prompt, thread, options) {
  const inner = new Array(99).fill(null)
  inner[0] = [prompt, 0, null, options.images ?? null, null, null, 0]
  inner[1] = [options.language]
  if (thread !== undefined) inner[2] = [thread.conv, thread.resp]
  inner[6] = [1]
  inner[7] = 1
  inner[10] = 1
  inner[11] = 0
  inner[18] = 0
  inner[27] = 1
  inner[30] = [4, 27, 28, 16, 19, 12]
  inner[41] = [2]
  inner[49] = 0
  inner[53] = 0
  inner[61] = []
  inner[68] = 2
  if (options.level > 0) {
    inner[80] = options.level
    // `inner[96]` is 1 only on the request right after the thinking picker was
    // touched; replaying it keeps an explicit level accepted and is harmless.
    inner[96] = 1
  }
  return inner
}

/** Maximum buffered bytes for a single batchexecute frame (matches Go maxFrameBytes). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024

/**
 * Incremental O(N) JSON frame scanner for the response body.
 *
 * The body is `)]}'` then length-prefixed blocks, but the lengths are not
 * reliable, so each block is found by scanning to its balanced closing bracket
 * while preserving parser state across chunks.
 * @param {(frame: unknown[] | undefined) => void} onFrame - undefined marks a dropped frame.
 * @returns {(chunk: string) => boolean} whether the stream ends between frames.
 */
function createFrameScanner(onFrame) {
  let parts = []
  let bytes = 0
  let depth = 0
  let inString = false
  let escaped = false
  return (chunk) => {
    let i = 0
    while (i < chunk.length) {
      if (depth === 0) {
        i = chunk.indexOf('[', i)
        if (i < 0) break
      }
      const start = i
      while (i < chunk.length) {
        const character = chunk[i++]
        if (inString) {
          if (escaped) escaped = false
          else if (character === '\\') escaped = true
          else if (character === '"') inString = false
        } else if (character === '"') inString = true
        else if (character === '[') depth++
        else if (character === ']' && --depth === 0) break
      }
      // TextDecoder emits whole code points. Count wire bytes, not UTF-16 units.
      if (bytes <= MAX_FRAME_BYTES) {
        const part = chunk.slice(start, i)
        bytes += Buffer.byteLength(part)
        if (bytes <= MAX_FRAME_BYTES) parts.push(part)
        else parts = []
      }
      if (depth !== 0) break
      let frame
      if (bytes <= MAX_FRAME_BYTES) {
        try { frame = JSON.parse(parts.length === 1 ? parts[0] : parts.join('')) } catch { /* skip bad frame */ }
      }
      parts = []
      bytes = 0
      onFrame(frame)
    }
    return depth === 0
  }
}

/** A gateway can return a JSON error object with HTTP 200 instead of RPC frames. */
function gatewayError(head, what) {
  let parsed
  try { parsed = JSON.parse(head) } catch { /* truncated JSON */ }
  const detail = typeof parsed?.msg === 'string' ? parsed.msg : typeof parsed?.message === 'string' ? parsed.message : head
  const snippet = detail.slice(0, 200)
  const code = gatewayCode(parsed)
  if (code === 413 || isContextOverflowText(detail)) {
    return new GeminiWebError(`${what} context/payload exceeded: ${snippet}`, CODES.CONTEXT_WINDOW_EXCEEDED)
  }
  if (isContentRefusal(detail)) {
    return new GeminiWebError(`the site's content filter refused this request: ${snippet}`, CODES.CONTENT_REFUSED, { refusedWords: refusedWordsOf(detail) })
  }
  if (isHttpFailure(code)) return classifyHttpError(code, snippet, what)
  const auth = isAuthPayload(code, detail)
  const classification = auth ? CODES.AUTH : code === 0 ? CODES.UNKNOWN : CODES.SERVER
  return new GeminiWebError(`${what} returned JSON error: ${snippet}`, classification, { retryable: classification === CODES.SERVER })
}

/** Stream both RPCs without buffering a second copy of the full conversation. */
async function readRpcFrames(response, what, signal, onFrame, timeoutMs) {
  const type = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase()
  const htmlError = () => new GeminiWebError(`${what} returned HTML instead of RPC stream (session may have expired)`, CODES.AUTH)
  if (type === 'text/html' || type === 'application/xhtml+xml') {
    discard(response.body)
    throw htmlError()
  }
  if (response.body === null) throw new GeminiWebError(`${what} returned no body`, CODES.TRANSPORT, { retryable: true })
  const scan = createFrameScanner(onFrame)
  let complete = true
  let started = false
  let head = ''
  await readTextChunks(response, what, signal, chunk => {
    if (!started) {
      if (!head) chunk = chunk.trimStart()
      if (!chunk) return
      if (!head && chunk.startsWith('<')) throw htmlError()
      if (head || chunk.startsWith('{')) {
        head += chunk.slice(0, MAX_ERROR_CHARS - head.length)
        return head.length === MAX_ERROR_CHARS
      }
      started = true
    }
    complete = scan(chunk)
  }, timeoutMs)
  if (head) throw gatewayError(head, what)
  return complete
}

/**
 * Step titles from the response's collapsible thinking panel.
 * Splits blank-line-joined summary entries before deduplicating in first-seen
 * order so upstream adjacent, cyclic, or combined repeats do not replay earlier
 * titles while preserving monotonic prefix growth.
 * @param {unknown} candidate - the turn candidate.
 * @returns {string[]} the unique step titles, in order.
 */
function stepsOf(candidate) {
  const list = candidate?.[37]?.[1]
  if (!Array.isArray(list)) return []
  return [...new Set(list.flatMap((step) => String(step?.[0] ?? '').split(/\r?\n\s*\r?\n/)).map((s) => s.trim()).filter(Boolean))]
}

/**
 * Extract user-facing answer text from a candidate, stripping internal
 * googleusercontent artifact placeholders emitted alongside generated media.
 * @param {unknown} candidate - the turn candidate.
 * @returns {string} cleaned answer text.
 */
function answerOf(candidate) {
  let raw = typeof candidate?.[1]?.[0] === 'string' ? candidate[1][0] : ''
  if (CARD_CONTENT_RE.test(raw) && typeof candidate?.[22]?.[0] === 'string' && candidate[22][0].length > 0) {
    raw = candidate[22][0]
  }
  if (!raw.includes('googleusercontent')) return raw
  const cleaned = raw.replace(ARTIFACTS_RE, '').replace(/\n{3,}/g, '\n\n')
  return cleaned.trim().length === 0 ? '' : cleaned
}

/**
 * Extract generated images, videos, and music/audio resources from a Gemini candidate.
 *
 * Slot map (matching BardFrontendService StreamGenerate responses):
 *   - Images (plain):        `candidate[12][7][0]` -> `entry[0][3][3]` (url), `entry[0][3][2]` (alt), `entry[1][0]` (id)
 *   - Images (img-to-img):   `candidate[12][0]["8"][0]` -> same shape
 *   - Videos (Veo):          `candidate[12][59]` / `candidate[12][0]["60"]` -> `[i][0][0][0][7]` = `[thumbnail, mp4Url, ...]`
 *   - Music/Media (Lyria):   `candidate[12][86]` / `candidate[12][0]["87"]` -> `[0][1][7]` = `[mp3Thumb, mp3Url, ...]`, `[1][1][7]` = `[mp4Thumb, mp4Url, ...]`
 * @param {unknown} candidate - the turn candidate.
 * @param {{ cid?: string, rid?: string, rcid?: string }} [ids] - conversation identifiers.
 * @returns {Array<{ kind: 'image' | 'video' | 'audio', url: string, alt: string, thumbnail?: string, imageId?: string, cid?: string, rid?: string, rcid?: string }>} extracted media items.
 */
export function extractMedia(candidate, ids = {}) {
  const items = []
  const seen = new Set()
  const push = (item) => {
    if (typeof item.url !== 'string' || item.url.trim().length === 0) return
    const url = item.url.trim()
    if (seen.has(url)) return
    seen.add(url)
    items.push({ ...item, url })
  }

  // 1. Generated images (text-to-image + image-to-image).
  const plainImages = Array.isArray(candidate?.[12]?.[7]?.[0]) ? candidate[12][7][0] : []
  const editImages = Array.isArray(candidate?.[12]?.[0]?.['8']?.[0]) ? candidate[12][0]['8'][0] : []
  for (const entry of [...plainImages, ...editImages]) {
    const url = entry?.[0]?.[3]?.[3]
    if (typeof url !== 'string' || url.trim().length === 0) continue
    const alt = typeof entry?.[0]?.[3]?.[2] === 'string' ? entry[0][3][2].trim() : ''
    const imageId = typeof entry?.[1]?.[0] === 'string' ? entry[1][0] : undefined
    push({ kind: 'image', url, alt, ...imageId ? { imageId } : {}, ...ids })
  }

  // 2. Generated videos (Veo — legacy slot 59 and protobuf extension map slot "60").
  const videoGroups = [
    ...(Array.isArray(candidate?.[12]?.[59]) ? candidate[12][59] : []),
    ...(Array.isArray(candidate?.[12]?.[0]?.['60']) ? candidate[12][0]['60'] : []),
  ]
  for (const group of videoGroups) {
    const info = group?.[0]?.[0]
    const urls = info?.[0]?.[7]
    if (!Array.isArray(urls)) continue
    const url = urls.length >= 2 ? urls[1] : urls[0]
    const thumbnail = urls.length >= 2 && typeof urls[0] === 'string' ? urls[0] : ''
    if (typeof url === 'string' && url.trim().length > 0) {
      push({ kind: 'video', url, alt: '', ...thumbnail ? { thumbnail } : {}, ...ids })
    }
  }

  // 3. Generated music / audio and companion music video (Lyria — legacy slot 86 and extension map slot "87").
  const mediaLists = [candidate?.[12]?.[86], candidate?.[12]?.[0]?.['87']].filter(Array.isArray)
  for (const mediaData of mediaLists) {
    const mp3List = mediaData?.[0]?.[1]?.[7]
    if (Array.isArray(mp3List) && mp3List.length >= 2 && typeof mp3List[1] === 'string' && mp3List[1].trim().length > 0) {
      const thumbnail = typeof mp3List[0] === 'string' ? mp3List[0] : ''
      push({ kind: 'audio', url: mp3List[1], alt: '', ...thumbnail ? { thumbnail } : {}, ...ids })
    }
    const mp4List = mediaData?.[1]?.[1]?.[7]
    if (Array.isArray(mp4List) && mp4List.length >= 2 && typeof mp4List[1] === 'string' && mp4List[1].trim().length > 0) {
      const thumbnail = typeof mp4List[0] === 'string' ? mp4List[0] : ''
      push({ kind: 'video', url: mp4List[1], alt: 'music-video', ...thumbnail ? { thumbnail } : {}, ...ids })
    }
  }

  return items
}

/** Maximum consecutive transient poll failures before aborting `hNvQHb` polling early. */
const MAX_POLL_ERRORS = 3

/** Once the site has assigned a background job, only the status lookup is
 * repeatable. DSH retries by failure code, even for a non-retryable error. */
function acceptedJobError(error) {
  const code = isRetryable(error) || error.code === CODES.CONTEXT_WINDOW_EXCEEDED ? CODES.UNKNOWN : error.code
  const failure = new GeminiWebError(`Background job accepted, but its result could not be confirmed: ${error.message}`, code,
    { cause: error, upstreamCode: error.upstreamCode })
  failure.jobAccepted = true
  return failure
}

/** One budget covers sleep, header retries and body reads. Caller aborts always propagate. */
async function withPollDeadline(signal, timeoutMs, poll) {
  signal?.throwIfAborted()
  if (timeoutMs <= 0) return undefined
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  try {
    return await poll(signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal)
  } catch (error) {
    signal?.throwIfAborted()
    if (!deadline.signal.aborted) throw error
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** Poll only the two newest turns, carrying refreshed cookies within this turn. */
async function pollPendingTurn(session, { conv, resp, language, pendingNotice }, signal, options) {
  const { base, tokens } = session
  const body = new URLSearchParams({
    at: tokens.at,
    'f.req': JSON.stringify([[['hNvQHb', JSON.stringify([conv, 2, null, 1, [1], [4], null, 1]), null, 'generic']]]),
  }).toString()
  let consecutiveErrors = 0
  for (;;) {
    await sleep(options.pollIntervalMs ?? MEDIA_POLL_MS, signal)
    const url = `${base}${BATCHEXECUTE_PATH}?rpcids=hNvQHb&bl=${encodeURIComponent(tokens.bl)}&f.sid=${encodeURIComponent(tokens.fsid)}`
      + `&hl=${encodeURIComponent(language || 'en')}&_reqid=${Math.floor(100000 + Math.random() * 900000)}&rt=c`
    let parsed, fault
    try {
      const response = await request(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
          'user-agent': UA,
          cookie: cookieHeader(session.cookies),
          origin: base,
          referer: `${base}/app/`,
          'x-same-domain': '1',
        },
        body,
      }, { tries: 2, timeoutMs: 25_000, fetch: options.fetch })
      updateResponseCookies(session, response)
      if (!response.ok) {
        discard(response.body)
        const error = classifyHttpError(response.status, '', 'hNvQHb')
        if (error.code !== CODES.AUTH && !isRetryable(error)) return undefined
        throw error
      }
      const complete = await readRpcFrames(response, 'hNvQHb', signal, frame => {
        if (!frame) {
          parsed = undefined
          return
        }
        for (const row of frame) {
          if (!Array.isArray(row)) continue
          if (row[0] !== 'er' && !(row[0] === 'wrb.fr' && row[1] === 'hNvQHb')) continue
          const error = rpcFault(row)
          if (error) {
            fault = error
            parsed = undefined
          } else if (row[0] === 'wrb.fr' && typeof row[2] === 'string') {
            try { parsed = JSON.parse(row[2]) } catch { parsed = undefined }
            if (Array.isArray(parsed?.[0])) fault = undefined
          }
        }
      })
      if (!complete) parsed = undefined
    } catch (error) {
      if (signal.aborted || !isRetryable(error)) throw error
      parsed = undefined
    }
    if (!Array.isArray(parsed?.[0])) {
      if (fault) {
        const error = classifyUpstreamError(fault)
        if (error.code === CODES.AUTH) throw error
        if (!isRetryable(error)) return undefined
      }
      if (++consecutiveErrors >= MAX_POLL_ERRORS) return undefined
      continue
    }
    consecutiveErrors = 0
    const turns = parsed[0]
    const turn = resp
      ? (turns.find(t => t?.[0]?.[1] === resp) ?? (turns[0]?.[0]?.[1] ? undefined : turns[0]))
      : turns[0]
    if (turn?.[0]?.[0] && turn[0][0] !== conv) continue
    const candidate = turn?.[3]?.[0]?.[0]
    if (!Array.isArray(candidate)) continue
    const rcid = typeof candidate[0] === 'string' && candidate[0].length > 0 ? candidate[0] : undefined
    const text = answerOf(candidate)
    const media = extractMedia(candidate, { cid: conv, rid: resp, rcid })
    const trimmed = text.trim()
    if (media.length > 0 || (trimmed && trimmed !== pendingNotice)) return { text, media, rcid }
  }
}

/**
 * Call StreamGenerate and decode the turn as it arrives.
 *
 * The site genuinely streams: thinking titles land seconds before any answer
 * text, so both are reported as they grow. A body that stops producing frames
 * is a lost turn — the site can hold a dead socket open for minutes — so an
 * idle gap fails it instead of leaving the caller blank.
 * @param {{ base: string, cookies: string[], tokens: { at: string, fsid: string, bl: string } }} session - the live session.
 * @param {{ inner: unknown[], mode: number, level: number, language: string }} payload - the request.
 * @param {(update: { steps: string[], text: string, media: ReturnType<typeof extractMedia>, jobAccepted?: boolean }, cookies: string[], cookieUpdates?: string[]) => void} [onGrow] - request-local jar and response delta.
 * @param {AbortSignal} [signal] - cancellation.
 * @param {typeof fetch} [fetchImpl] - injected transport.
 * @param {{ headerTimeoutMs?: number, pollIntervalMs?: number, pollTimeoutMs?: number }} [options] - deadlines and polling.
 * @returns {Promise<{ text: string, steps: string[], conv?: string, resp?: string, rcid?: string, media: ReturnType<typeof extractMedia>, cookies?: string[], cookieUpdates?: string[], pending?: boolean, jobAccepted?: boolean }>} the settled turn.
 */
export async function streamTurn(session, payload, onGrow, signal, fetchImpl, options = {}) {
  signal?.throwIfAborted()
  const { base, cookies, tokens } = session
  const url = `${base}${RPC_PATH}?bl=${encodeURIComponent(tokens.bl)}&f.sid=${encodeURIComponent(tokens.fsid)}`
    + `&hl=${encodeURIComponent(payload.language)}&_reqid=${Math.floor(100000 + Math.random() * 900000)}&rt=c`
  const body = new URLSearchParams({ at: tokens.at, 'f.req': JSON.stringify([null, JSON.stringify(payload.inner)]) }).toString()
  // Refused by the site with `POST too large`, which is a real, recoverable
  // size limit — sized here rather than trusted to the server's 500.
  if (body.length > MAX_REQUEST_BYTES) {
    throw new GeminiWebError(
      `request body (${body.length} bytes) exceeds the site's ${MAX_REQUEST_BYTES}-byte upload limit`,
      CODES.CONTEXT_WINDOW_EXCEEDED,
    )
  }
  // Large-context replays (200K+ tokens) and attached video/audio files take longer to prefill/transcode before headers arrive.
  const hasHeavyMedia = Array.isArray(payload.inner?.[0]?.[3])
    && payload.inner[0][3].some((entry) => typeof entry?.[0]?.[3] === 'string' && !entry[0][3].startsWith('image/'))
  const minHeaderTimeoutMs = hasHeavyMedia ? 90_000 : 45_000
  const headerTimeoutMs = options?.headerTimeoutMs ?? Math.min(120_000, Math.max(minHeaderTimeoutMs, 45_000 + Math.floor(body.length / 20_000) * 1_000))
  const response = await request(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
      'user-agent': UA,
      cookie: cookieHeader(cookies),
      origin: base,
      referer: `${base}/app/`,
      'x-same-domain': '1',
      'x-goog-ext-525001261-jspb': modeHeader(payload.mode, payload.level, payload.language),
      'x-goog-ext-73010989-jspb': '[0]',
      'x-goog-ext-73010990-jspb': '[0,0,0]',
    },
    body,
  }, { tries: 1, timeoutMs: headerTimeoutMs, returnServerError: true, ...fetchImpl ? { fetch: fetchImpl } : {} })
  if (!response.ok) {
    const body = await readTextWithTimeout(response, 'StreamGenerate', signal)
    if (signal?.aborted) throw abortErrorOf(signal)
    throw classifyHttpError(response.status, body, 'StreamGenerate', { checkFilter: true, checkOverflow: true })
  }
  const turnSession = { base, tokens, cookies }
  updateResponseCookies(turnSession, response)

  let text = ''
  let steps = []
  let conv
  let resp
  let rcid
  let upstream
  let pendingNotice
  let malformed = false
  const emit = (media, confirmed = false) => {
    // Status text between acceptance and a broken trailer is provisional.
    // Keep streaming step titles and prefetch media while it settles.
    const update = pendingNotice && conv ? { steps, text: confirmed ? text : '', media, jobAccepted: true } : { steps, text, media }
    onGrow?.(update, turnSession.cookies, turnSession.cookieUpdates)
    signal?.throwIfAborted()
  }
  const mediaByUrl = new Map()
  const handle = (frame) => {
    if (!frame) {
      malformed = true
      return
    }
    for (const row of frame) {
      if (!Array.isArray(row)) continue
      const fault = rpcFault(row)
      if (fault) {
        // A legacy er 500 trailer can follow a complete candidate. Do not
        // clear damage, earlier errors or subsequent reader failures.
        if (fault.er && fault.code === 500 && (text.trim() || mediaByUrl.size)
          && !isContextOverflowText(fault.message) && !isContentRefusal(fault.message)) continue
        upstream = fault
        continue
      }
      if (row[0] !== 'wrb.fr' || typeof row[2] !== 'string') continue
      let data
      try {
        data = JSON.parse(row[2])
      } catch {
        malformed = true
        continue
      }
      if (Array.isArray(data?.[1])) {
        conv = data[1][0] || conv
        resp = data[1][1] || resp
      }
      const asyncInfo = data?.[2]?.['7']
      if (Array.isArray(asyncInfo) && typeof asyncInfo[0] === 'string' && asyncInfo[0].trim().length > 0) {
        pendingNotice = asyncInfo[0].trim()
        if (!steps.includes(pendingNotice)) {
          steps = [...steps, pendingNotice]
          emit([])
        }
      }
      const candidate = data?.[4]?.[0]
      if (!Array.isArray(candidate)) continue
      if (typeof candidate[0] === 'string' && candidate[0].length > 0) rcid = candidate[0]
      const newMedia = []
      for (const item of extractMedia(candidate, { cid: conv, rid: resp, rcid })) {
        if (!mediaByUrl.has(item.url)) newMedia.push(item)
        mediaByUrl.set(item.url, item)
      }
      const titles = stepsOf(candidate)
      const rawAnswer = answerOf(candidate)
      const answer = pendingNotice && rawAnswer.trim() === pendingNotice ? '' : rawAnswer
      // A later usable candidate can recover from an earlier bad row. An error
      // after the last usable candidate must not silently commit partial text.
      if ((upstream || malformed) && (answer.trim() || newMedia.length > 0)) {
        upstream = undefined
        malformed = false
      }
      const nextSteps = titles.length > steps.length
        || (titles.length === steps.length && titles.length > 0 && titles[titles.length - 1].length > steps[steps.length - 1].length)
        ? titles
        : steps
      const nextText = answer.length > 0 && answer !== text ? answer : text
      if (nextSteps === steps && nextText === text && newMedia.length === 0) continue
      steps = nextSteps
      text = nextText
      emit(newMedia)
    }
  }

  let complete = false
  try {
    complete = await readRpcFrames(response, 'StreamGenerate', signal, handle, STALL_MS)
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof ResponseReadError)) throw error
    // Never resubmit a known background job after a broken socket. A normal
    // partial answer still fails, even when it arrived in a complete frame.
    if (!upstream && !(pendingNotice && conv)) throw error
  }
  signal?.throwIfAborted()
  // An acknowledgement survives an intervening progress candidate or a
  // repeated notice. Polling eligibility and safe resubmission are distinct.
  const jobAccepted = Boolean(pendingNotice && conv)
  const damaged = !complete || malformed
  const pending = pendingNotice && !mediaByUrl.size && (damaged || !text.trim() || text.trim() === pendingNotice)
  if (upstream !== undefined) {
    const error = classifyUpstreamError(upstream)
    throw jobAccepted ? acceptedJobError(error) : error
  }
  // A confirmed background job can still be resolved by ID after a broken
  // trailer. Replaying StreamGenerate here would submit a duplicate job.
  if (damaged && !jobAccepted) {
    throw new GeminiWebError('StreamGenerate ended with an incomplete or invalid frame', CODES.TRANSPORT, { retryable: true })
  }
  if (pending) {
    let settled
    if (conv) {
      const job = { conv, resp, language: payload.language, pendingNotice }
      const pollOptions = { fetch: fetchImpl, pollIntervalMs: options?.pollIntervalMs }
      try {
        settled = await withPollDeadline(signal, options?.pollTimeoutMs ?? ASYNC_POLL_TIMEOUT_MS,
          pollSignal => pollPendingTurn(turnSession, job, pollSignal, pollOptions))
      } catch (error) {
        signal?.throwIfAborted()
        throw error instanceof GeminiWebError ? acceptedJobError(error) : error
      }
    }
    signal?.throwIfAborted()
    if (settled) {
      rcid = settled.rcid || rcid
      text = settled.text
      for (const item of settled.media) mediaByUrl.set(item.url, item)
      emit(settled.media, true)
    } else {
      text = pendingNotice
    }
  } else if (jobAccepted && text) {
    // The final candidate arrived on the original stream. Its media was
    // already announced for prefetch while we waited for a clean trailer.
    emit([], true)
  }
  return {
    text,
    steps,
    conv,
    resp,
    rcid,
    media: [...mediaByUrl.values()],
    ...(jobAccepted ? { jobAccepted: true } : {}),
    ...(pending && text === pendingNotice && !mediaByUrl.size ? { pending: true } : {}),
    ...(turnSession.cookieUpdates ? { cookies: turnSession.cookies, cookieUpdates: turnSession.cookieUpdates } : {}),
  }
}

/** MIME type → canonical file extension for generated media. */
const MIME_EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/webm': '.webm',
}

/** Default MIME type and extension per media kind when response headers omit them. */
const KIND_DEFAULTS = {
  image: { mediaType: 'image/png', ext: '.png' },
  video: { mediaType: 'video/mp4', ext: '.mp4' },
  audio: { mediaType: 'audio/mpeg', ext: '.mp3' },
}

/** Check whether `data` starts with ASCII `text` at `offset`. */
function hasAscii(data, offset, text) {
  if (data.byteLength < offset + text.length) return false
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

/**
 * Sniff the actual media MIME type from magic bytes so a misleading upstream
 * Content-Type header (e.g. `image/jpeg` on PNG bytes) does not produce a
 * mismatched file extension.
 * @param {Uint8Array} data - downloaded bytes.
 * @param {'image' | 'video' | 'audio'} kind - expected media kind.
 * @returns {string | undefined} detected MIME type, or undefined if unrecognized.
 */
export function sniffMediaType(data, kind = 'image') {
  if (!(data instanceof Uint8Array) || data.byteLength < 3) return undefined
  if (data.byteLength >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png'
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (hasAscii(data, 0, 'GIF87a') || hasAscii(data, 0, 'GIF89a')) return 'image/gif'
  if (hasAscii(data, 0, 'RIFF') && hasAscii(data, 8, 'WEBP')) return 'image/webp'
  if (hasAscii(data, 0, 'RIFF') && hasAscii(data, 8, 'WAVE')) return 'audio/wav'
  if (hasAscii(data, 0, 'OggS')) return 'audio/ogg'
  if (hasAscii(data, 0, 'fLaC')) return 'audio/flac'
  if (hasAscii(data, 0, 'ID3') || (data[0] === 0xff && (data[1] === 0xfb || data[1] === 0xf3 || data[1] === 0xf2))) {
    return 'audio/mpeg'
  }
  if (data.byteLength >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return kind === 'audio' ? 'audio/webm' : 'video/webm'
  }
  if (hasAscii(data, 4, 'ftyp') && data.byteLength >= 12) {
    if (hasAscii(data, 8, 'avif') || hasAscii(data, 8, 'avis')) return 'image/avif'
    if (hasAscii(data, 8, 'M4A ')) return 'audio/mp4'
    if (hasAscii(data, 8, 'qt  ')) return 'video/quicktime'
    return kind === 'audio' ? 'audio/mp4' : 'video/mp4'
  }
  return undefined
}

/**
 * Resolve a candidate media URL against the configured site origin.
 * @param {string} rawUrl - absolute or site-relative URL.
 * @param {string} base - site origin.
 * @returns {URL} validated http(s) URL.
 */
export function resolveMediaUrl(rawUrl, base) {
  let parsed
  try {
    parsed = new URL(rawUrl, base || undefined)
  } catch (error) {
    throw new GeminiWebError(`invalid media URL: ${String(rawUrl).slice(0, 120)}`, CODES.MALFORMED, { cause: error })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GeminiWebError(`unsupported media URL scheme: ${parsed.protocol}`, CODES.MALFORMED)
  }
  return parsed
}

/**
 * Upgrade a Google generated-image preview URL to its full-size variant (`=s2048-rj`).
 * Leaves URLs with query parameters or existing size/download flags untouched.
 * @param {string} url - resolved image URL.
 * @returns {string} upgraded URL or the original URL.
 */
export function fullSizeImageUrl(url) {
  if (url.includes('?')) return url
  if (url.includes('=s1024-rj')) return url.replace('=s1024-rj', '=s2048-rj')
  if (url.includes('=s2048-rj') || url.includes('=s0') || url.includes('=d')) return url
  try {
    const parsed = new URL(url)
    if (/(?:^|\.)(?:googleusercontent|ggpht)\.com$/i.test(parsed.hostname) || /\/gg(?:-dl)?\//i.test(parsed.pathname)) {
      return `${url}=s2048-rj`
    }
  } catch {
    return url
  }
  return url
}

/** The configured site's cookie jar belongs to that origin alone. External
 * upload and download URLs must work with their own authorization. */
function sessionCookieHeaders(target, base, cookies) {
  return cookies.length && base && target.origin === new URL(base).origin ? { cookie: cookieHeader(cookies) } : {}
}

/** Read a bounded binary response body so a runaway stream cannot exhaust memory. */
async function readBoundedBytes(response, maxBytes, signal) {
  const lengthHeader = Number(response.headers.get('content-length'))
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    discard(response.body)
    throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
  }
  if (response.body === null || typeof response.body?.getReader !== 'function') {
    signal?.throwIfAborted()
    const buf = new Uint8Array(await response.arrayBuffer())
    signal?.throwIfAborted()
    if (buf.byteLength > maxBytes) throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
    return buf
  }
  const chunks = []
  let total = 0
  await readChunks(response, 'media download', signal, value => {
    total += value.byteLength
    if (total > maxBytes) throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
    chunks.push(value)
  })
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Download one generated image, video, or audio resource with session auth.
 *
 * Videos and audio tracks generated by Veo/Lyria may answer HTTP 206 while
 * Gemini is still rendering them; this polls until HTTP 200 or timeout.
 * @param {{ base: string, cookies: string[] }} session - the live session.
 * @param {{ kind: 'image' | 'video' | 'audio', url: string }} item - extracted media item.
 * @param {AbortSignal} [signal] - cancellation.
 * @param {{ pollIntervalMs?: number, pollTimeoutMs?: number, maxBytes?: number, fetch?: typeof fetch }} [options] - download controls.
 * @returns {Promise<{ data: Uint8Array, mediaType: string, ext: string, url: string }>} downloaded asset.
 */
export async function downloadMedia(session, item, signal, options = {}) {
  const pollIntervalMs = options.pollIntervalMs ?? MEDIA_POLL_MS
  const pollTimeoutMs = options.pollTimeoutMs ?? MEDIA_POLL_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? MEDIA_MAX_BYTES
  const fetchImpl = options.fetch
  const base = session?.base ?? ''
  const cookies = Array.isArray(session?.cookies) ? session.cookies : []
  const resolved = resolveMediaUrl(item.url, base)
  const candidateUrls = item.kind === 'image'
    ? [...new Set([fullSizeImageUrl(resolved.href), resolved.href])]
    : [resolved.href]

  const fetchOnce = async (href, requestSignal) => {
    const target = resolveMediaUrl(href, base)
    const headers = {
      'user-agent': UA,
      ...base ? { referer: `${base}/` } : {},
      ...sessionCookieHeaders(target, base, cookies),
    }
    return request(target.href, { method: 'GET', signal: requestSignal, headers }, {
      tries: 2,
      timeoutMs: 30_000,
      ...fetchImpl ? { fetch: fetchImpl } : {},
    })
  }

  let lastError
  for (let i = 0; i < candidateUrls.length; i++) {
    const href = candidateUrls[i]
    const hasFallback = i + 1 < candidateUrls.length
    const startedAt = Date.now()
    let response
    try {
      response = await fetchOnce(href, signal)
      if (response.status === 206 && (item.kind === 'video' || item.kind === 'audio')) {
        discard(response.body)
        // Stop the generation deadline at the final headers. Downloading a large
        // ready file can legitimately take longer and has its own idle timeout.
        const remaining = pollTimeoutMs - (Date.now() - startedAt)
        response = await withPollDeadline(signal, remaining, async pollSignal => {
          for (;;) {
            await sleep(pollIntervalMs, pollSignal)
            const next = await fetchOnce(href, pollSignal)
            if (next.status !== 206) return next
            discard(next.body)
          }
        })
        if (!response) throw new GeminiWebError(`media ${item.kind} timed out while still generating (HTTP 206)`, CODES.TIMEOUT, { retryable: true })
      }
    } catch (error) {
      if (signal?.aborted || !hasFallback) throw error
      lastError = error
      continue
    }
    if (!response.ok) {
      discard(response.body)
      lastError = classifyHttpError(response.status, '', 'media download')
      if (response.status === 401 || response.status === 403 || response.status === 429 || response.status === 408) throw lastError
      continue
    }
    const rawType = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (rawType === 'text/html' || rawType === 'application/xhtml+xml') {
      discard(response.body)
      throw new GeminiWebError('media download returned HTML instead of binary data (session may have expired)', CODES.AUTH)
    }
    let data, sniffed
    try {
      data = await readBoundedBytes(response, maxBytes, signal)
      if (data.byteLength === 0) throw new GeminiWebError('media download returned empty body', CODES.EMPTY)
      sniffed = sniffMediaType(data, item.kind)
      // Some gateways retain the original image MIME type on a JSON error.
      if (!sniffed) {
        const head = new TextDecoder().decode(data.subarray(0, 256)).trimStart()
        if (rawType === 'application/json' || rawType.endsWith('+json') || rawType.startsWith('text/')
          || /^\{\s*"/.test(head) || /^<(?:!doctype html|html)\b/i.test(head)) {
          throw new GeminiWebError('media download returned a text response instead of binary data', CODES.MALFORMED)
        }
      }
    } catch (error) {
      if (signal?.aborted || !hasFallback) throw error
      lastError = error
      continue
    }
    const fallback = KIND_DEFAULTS[item.kind] ?? KIND_DEFAULTS.image
    const mediaType = sniffed ?? (rawType && rawType !== 'application/octet-stream' ? rawType : fallback.mediaType)
    const ext = MIME_EXTENSIONS[mediaType] ?? fallback.ext
    return { data, mediaType, ext, url: href }
  }
  throw lastError ?? new GeminiWebError('media download failed', CODES.SERVER)
}

/**
 * The wire mode code for a model suffix.
 * @param {string} model - the model suffix (`auto`, `helium`, `neon`).
 * @returns {number} the slot-14 code.
 */
export function modeOf(model) {
  return MODES[model] ?? MODES.auto
}

/**
 * The wire thinking level for an effort id.
 * @param {string | undefined} effort - the selected effort id.
 * @returns {number} the `inner[80]` value; 0 when there is no level.
 */
export function levelOf(effort) {
  return effort === undefined ? 0 : (LEVELS[effort] ?? 0)
}

/**
 * Build a bound site service client.
 *
 * Keeps session management and the Harness adapter decoupled from global fetch
 * and wire helpers so callers and tests can inject a custom transport.
 * @param {typeof fetch} [fetchImpl] - fetch implementation; defaults to global fetch.
 * @returns {{ login: typeof login, listCars: typeof listCars, enterCar: typeof enterCar, pageTokens: typeof pageTokens, uploadImage: typeof uploadImage, streamTurn: typeof streamTurn, downloadMedia: typeof downloadMedia }}
 */
export function createSiteClient(fetchImpl) {
  if (fetchImpl === undefined) {
    return {
      login,
      getProfile,
      listCars,
      enterCar,
      pageTokens,
      uploadImage,
      streamTurn: (session, payload, onGrow, signal, options) => streamTurn(session, payload, onGrow, signal, undefined, options),
      downloadMedia,
    }
  }
  const withFetch = (options) => ({ ...options, fetch: fetchImpl })
  return {
    login: (base, account, signal, options) => login(base, account, signal, withFetch(options)),
    getProfile: (base, cookies, signal, options) => getProfile(base, cookies, signal, withFetch(options)),
    listCars: (base, cookies, signal, options) => listCars(base, cookies, signal, withFetch(options)),
    enterCar: (base, cookies, carId, carType, signal, options) => enterCar(base, cookies, carId, carType, signal, withFetch(options)),
    pageTokens: (base, cookies, signal, options) => pageTokens(base, cookies, signal, withFetch(options)),
    uploadImage: (base, cookies, image, signal) => uploadImage(base, cookies, image, signal, fetchImpl),
    streamTurn: (session, payload, onGrow, signal, options) => streamTurn(session, payload, onGrow, signal, fetchImpl, options),
    downloadMedia: (session, item, signal, options) => downloadMedia(session, item, signal, withFetch(options)),
  }
}

/** Default site client backed by global fetch. */
export const defaultSiteClient = createSiteClient()

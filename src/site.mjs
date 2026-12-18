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

import { CODES, GeminiWebError } from './failure.mjs'

/** Browser user agent. The site refuses requests its own client would not make. */
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** StreamGenerate path; the frontend service name is stable across deployments. */
const RPC_PATH = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'

/** Generic batchexecute path (used to poll async video generation turns via `hNvQHb`). */
const BATCHEXECUTE_PATH = '/_/BardChatUi/data/batchexecute'

/** Model id → the `x-goog-ext-525001261-jspb` slot-14 mode code. */
const MODES = { auto: 6, hydrogen: 1, neon: 3 }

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
const CONTEXT_OVERFLOW_RE = /context.{0,24}(?:length|window|limit|exceed)|prompt.{0,20}too\s+long|payload\s+too\s+large|request\s+entity\s+too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:token|length|size|context)|输入过长|上下文超限|超出.{0,12}(?:长度|限制|上限)/i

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

/** Single classifier for batchexecute `er` / `wrb.fr` upstream error frames. */
function classifyUpstreamError(upstream) {
  const { code, message, er } = upstream
  if (isContextOverflowText(message)) {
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
  if (code === CODE_DEADLINE_EXCEEDED) {
    return new GeminiWebError(`upstream ${code}: ${message}`, CODES.TIMEOUT, { retryable: true, upstreamCode: code })
  }
  if (code === CODE_ACCOUNT_UNAVAILABLE || code === CODE_THREAD_DEAD || code === CODE_INTERNAL || code === CODE_UNAVAILABLE || (code >= 500 && code < 600)) {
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

/** Read a non-streaming response body as UTF-8 text with an idle timeout and abort handling. */
async function readTextWithTimeout(response, what, signal, timeoutMs = BODY_READ_IDLE_MS) {
  if (signal?.aborted) throw abortErrorOf(signal)
  if (response.body === null || typeof response.body?.getReader !== 'function') {
    return response.text()
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let idle = false
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const timer = setTimeout(() => { idle = true; void reader.cancel().catch(() => {}) }, timeoutMs)
      let outcome
      try { outcome = await reader.read() } finally { clearTimeout(timer) }
      if (signal?.aborted) throw abortErrorOf(signal)
      if (idle) throw new GeminiWebError(`${what} body read stalled for ${timeoutMs}ms`, CODES.TIMEOUT, { retryable: true })
      if (outcome.done) break
      text += decoder.decode(outcome.value, { stream: true })
    }
    text += decoder.decode()
    return text
  } catch (error) {
    if (error instanceof GeminiWebError) throw error
    if (signal?.aborted) throw abortErrorOf(signal, error)
    if (idle) throw new GeminiWebError(`${what} body read stalled for ${timeoutMs}ms`, CODES.TIMEOUT, { retryable: true })
    throw new GeminiWebError(`${what} body read failed: ${causeDetail(error)}`, CODES.TRANSPORT, { cause: error, retryable: true })
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock?.()
  }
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

/** Build `request()` options from optional per-call overrides. */
function requestOptions(options) {
  if (!options) return {}
  return {
    ...options.tries === undefined ? {} : { tries: options.tries },
    ...options.fetch ? { fetch: options.fetch } : {},
  }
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
 * @param {{ tries?: number, timeoutMs?: number }} [options] - retry budget and per-try deadline.
 * @returns {Promise<Response>} the first non-retryable response.
 * @throws {GeminiWebError} `TRANSPORT` when every try failed, `SERVER` for a 5xx.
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
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(url, {
        ...init,
        signal: init.signal === undefined ? controller.signal : AbortSignal.any([init.signal, controller.signal]),
      })
      // A 5xx is the site failing, not answering; a 4xx is an answer.
      if (response.status < 500 || (options.returnServerError === true && attempt === tries - 1)) return response
      await response.body?.cancel?.().catch(() => {})
      last = new GeminiWebError(`site returned HTTP ${response.status}`, CODES.SERVER, { retryable: true })
    } catch (error) {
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
  try {
    return JSON.parse(body)
  } catch (error) {
    if (body.trimStart().startsWith('<')) {
      throw new GeminiWebError(`${what} returned HTML instead of JSON (session may have expired)`, CODES.AUTH, { cause: error })
    }
    throw new GeminiWebError(`${what} returned non-JSON: ${body.slice(0, 200)}`, CODES.SERVER, { cause: error })
  }
}

/**
 * Password login. The site mints a session cookie good for about a day, which
 * is why the caller persists it instead of logging in again.
 * @param {string} base - site origin, no trailing slash.
 * @param {{ userToken: string, password: string }} account - the configured account.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the cookie jar.
 */
export async function login(base, account, signal, options) {
  const response = await request(`${base}/frontend-api/login`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ userToken: account.userToken, password: account.password }),
  }, requestOptions(options))
  const body = await jsonOf(response, 'login', signal)
  // The site answers 200 with a code for a wrong password, so a status check
  // alone would report success and then fail on the first RPC.
  if (body?.code !== 1) throw new GeminiWebError(`login rejected: ${body?.msg ?? 'no reason given'}`, CODES.AUTH)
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
 * @param {AbortSignal} [signal] - cancellation.
 * @param {{ tries?: number, fetch?: typeof fetch }} [options] - request options.
 * @returns {Promise<ReturnType<typeof parseGeminiPlan>>} parsed Gemini plan summary.
 */
export async function getProfile(base, cookies, signal, options) {
  const response = await request(`${base}/frontend-api/getme`, {
    method: 'GET',
    signal,
    headers: { 'user-agent': UA, cookie: cookieHeader(cookies) },
  }, requestOptions(options))
  const body = await jsonOf(response, 'profile', signal)
  if (body?.code !== undefined && body.code !== 1 && body.code !== 200) {
    const detail = String(body?.msg ?? body?.message ?? '')
    if (isAuthPayload(body.code, detail)) {
      throw new GeminiWebError(`profile unauthorized: ${detail || `code ${body.code}`}`, CODES.AUTH)
    }
    throw new GeminiWebError(`profile failed: ${detail || `code ${body.code}`}`, CODES.SERVER)
  }
  return parseGeminiPlan(body?.data)
}

/**
 * List the account's cars (model instances), each with its quota reading.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<any[]>} the car entries as the site reports them.
 */
export async function listCars(base, cookies, signal, options) {
  const reqOpts = requestOptions(options)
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
    const list = Array.isArray(body?.data?.list) ? body.data.list : []
    if (list.length === 0 && body?.code !== undefined && body.code !== 1 && body.code !== 200) {
      const detail = String(body?.msg ?? body?.message ?? '')
      if (isAuthPayload(body.code, detail)) {
        throw new GeminiWebError(`car list unauthorized: ${detail || `code ${body.code}`}`, CODES.AUTH)
      }
      throw new GeminiWebError(
        `car list failed: ${detail || `code ${body.code}`}`,
        body.code === 429 ? CODES.RATE_LIMIT : CODES.SERVER,
        { retryable: true },
      )
    }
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
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<string[]>} the jar, now carrying the car binding.
 */
export async function enterCar(base, cookies, carId, carType, signal, options) {
  const response = await request(
    `${base}/auth/loginSession?carid=${encodeURIComponent(carId)}&carType=${encodeURIComponent(carType)}`,
    { signal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    requestOptions(options),
  )
  const body = await jsonOf(response, `enter car ${carId}`, signal)
  // Success answers {"code":1,"data":"/app"}; a refusal answers code 0 with a
  // reason, and that reason is the only thing that says which car to avoid.
  if (body?.code !== 1) {
    const detail = String(body?.msg ?? body?.message ?? '')
    const numCode = Number(body?.code)
    if (isAuthPayload(body?.code, detail)) {
      throw new GeminiWebError(`enter car ${carId} unauthorized: ${detail || `code ${body?.code}`}`, CODES.AUTH)
    }
    if (numCode === 429) {
      throw new GeminiWebError(`enter car ${carId} rate limited: ${detail || 'code 429'}`, CODES.RATE_LIMIT, { retryable: true })
    }
    if (numCode >= 500) {
      throw new GeminiWebError(`enter car ${carId} server error: ${detail || `code ${numCode}`}`, CODES.SERVER, { retryable: true })
    }
    throw new GeminiWebError(`car ${carId} unusable: ${detail || 'no reason given'}`, CODES.SERVER, { carScoped: true })
  }
  return mergeCookies(cookies, cookiePairs(response))
}

/**
 * Scrape the three page tokens every RPC needs from the app shell.
 *
 * The shell is about a megabyte and the site ignores `Range`, so this is one
 * full read. The tokens belong to the car session rather than to a request, so
 * they are persisted beside it and a restart does not pay for this again.
 * @param {string} base - site origin.
 * @param {string[]} cookies - the cookie jar, after car entry.
 * @param {AbortSignal | { signal?: AbortSignal, tries?: number }} [signal] - cancellation or options.
 * @param {{ tries?: number }} [options] - optional request options.
 * @returns {Promise<{ tokens: { at: string, fsid: string, bl: string }, cookies: string[] }>} tokens and the jar.
 */
export async function pageTokens(base, cookies, signal, options) {
  const response = await request(
    `${base}/app/`,
    { signal, headers: { cookie: cookieHeader(cookies), 'user-agent': UA } },
    requestOptions(options),
  )
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    throw classifyHttpError(response.status, '', 'app shell')
  }
  const tokens = { at: undefined, fsid: undefined, bl: undefined }
  const scanTokens = (text) => {
    if (!tokens.at) tokens.at = text.match(RE_TOKEN_AT)?.[1]
    if (!tokens.fsid) tokens.fsid = text.match(RE_TOKEN_FSID)?.[1]
    if (!tokens.bl) tokens.bl = text.match(RE_TOKEN_BL)?.[1]
    return Boolean(tokens.at && tokens.fsid && tokens.bl)
  }
  if (response.body !== null && typeof response.body?.getReader === 'function') {
    // Stop reading the ~1 MB app shell as soon as all three tokens land.
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let windowBuf = ''
    let idle = false
    const onAbort = () => { void reader.cancel().catch(() => {}) }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        const timer = setTimeout(() => { idle = true; void reader.cancel().catch(() => {}) }, BODY_READ_IDLE_MS)
        let outcome
        try { outcome = await reader.read() } finally { clearTimeout(timer) }
        if (signal?.aborted) throw abortErrorOf(signal)
        if (idle) throw new GeminiWebError(`app shell read stalled for ${BODY_READ_IDLE_MS}ms`, CODES.TIMEOUT, { retryable: true })
        const { done, value } = outcome
        if (done) break
        windowBuf += decoder.decode(value, { stream: true })
        if (scanTokens(windowBuf)) {
          await reader.cancel().catch(() => {})
          break
        }
        // Keep a small tail so a token split across two chunks still matches.
        if (windowBuf.length > 512) windowBuf = windowBuf.slice(-512)
      }
      if (!tokens.at || !tokens.fsid || !tokens.bl) scanTokens(windowBuf + decoder.decode())
    } catch (error) {
      if (error instanceof GeminiWebError) throw error
      if (signal?.aborted) throw abortErrorOf(signal, error)
      if (idle) throw new GeminiWebError(`app shell read stalled for ${BODY_READ_IDLE_MS}ms`, CODES.TIMEOUT, { retryable: true })
      throw new GeminiWebError(`app shell read failed: ${causeDetail(error)}`, CODES.TRANSPORT, { cause: error, retryable: true })
    } finally {
      signal?.removeEventListener('abort', onAbort)
      reader.releaseLock?.()
    }
  } else {
    scanTokens(await response.text())
  }
  if (!tokens.at || !tokens.fsid || !tokens.bl) {
    throw new GeminiWebError('app shell carries no page tokens; the session is not authenticated', CODES.AUTH)
  }
  return { tokens, cookies: mergeCookies(cookies, cookiePairs(response)) }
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
    cookie: cookieHeader(cookies),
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
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(byteLength),
    },
    body: `File name: ${name}`,
  }, reqOpts)
  const uploadUrl = start.headers.get('x-goog-upload-url')
  await start.body?.cancel?.().catch(() => {})
  if (!start.ok) throw classifyHttpError(start.status, '', 'image upload')
  if (uploadUrl === null) {
    throw new GeminiWebError(`image upload refused (HTTP ${start.status})`, CODES.SERVER)
  }
  const done = await request(uploadUrl, {
    method: 'POST',
    signal,
    headers: {
      ...shared,
      'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
      'x-goog-upload-command': 'upload, finalize',
      'x-goog-upload-offset': '0',
    },
    body: image.data,
  }, { ...reqOpts, tries: 2, timeoutMs: uploadTimeoutMs })
  const blob = (await readTextWithTimeout(done, 'image upload', signal)).trim()
  if (!done.ok) throw classifyHttpError(done.status, blob, 'image upload')
  if (!blob.startsWith('/')) {
    throw new GeminiWebError(`image upload failed (HTTP ${done.status}): ${blob.slice(0, 160)}`, CODES.SERVER)
  }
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
 * @param {(frame: unknown[]) => void} onFrame - receives each complete frame.
 * @returns {(chunk: string) => void} push function for decoded chunks.
 */
function createFrameScanner(onFrame) {
  let parts = []
  let frameSize = 0
  let active = false
  let depth = 0
  let inString = false
  let escaped = false
  let discarding = false
  const reset = () => {
    parts = []
    frameSize = 0
    active = false
    depth = 0
    inString = false
    escaped = false
    discarding = false
  }
  return (chunk) => {
    if (!chunk) return
    let i = 0
    while (i < chunk.length) {
      if (!active) {
        const found = chunk.indexOf('[', i)
        if (found < 0) return
        i = found
        active = true
        parts = []
        frameSize = 0
        depth = 0
        inString = false
        escaped = false
        discarding = false
      }
      const sliceStart = i
      let closed = false
      for (; i < chunk.length; i++) {
        const character = chunk[i]
        if (inString) {
          if (escaped) escaped = false
          else if (character === '\\') escaped = true
          else if (character === '"') inString = false
          continue
        }
        if (character === '"') inString = true
        else if (character === '[') depth++
        else if (character === ']') {
          depth--
          if (depth === 0) {
            const end = i + 1
            if (!discarding) {
              const seg = chunk.slice(sliceStart, end)
              if (frameSize + seg.length <= MAX_FRAME_BYTES) {
                parts.push(seg)
                const raw = parts.length === 1 ? parts[0] : parts.join('')
                try {
                  onFrame(JSON.parse(raw))
                } catch {
                  // A malformed frame contributes nothing; later frames still carry
                  // the answer, so it never fails the turn.
                }
              }
            }
            reset()
            i = end
            closed = true
            break
          }
        }
      }
      if (!closed) {
        if (!discarding) {
          const seg = chunk.slice(sliceStart)
          frameSize += seg.length
          if (frameSize > MAX_FRAME_BYTES) {
            parts = []
            discarding = true
          } else {
            parts.push(seg)
          }
        }
      }
    }
  }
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

/**
 * Call StreamGenerate and decode the turn as it arrives.
 *
 * The site genuinely streams: thinking titles land seconds before any answer
 * text, so both are reported as they grow. A body that stops producing frames
 * is a lost turn — the site can hold a dead socket open for minutes — so an
 * idle gap fails it instead of leaving the caller blank.
 * @param {{ base: string, cookies: string[], tokens: { at: string, fsid: string, bl: string } }} session - the live session.
 * @param {{ inner: unknown[], mode: number, level: number, language: string }} payload - the request.
 * @param {(update: { steps: string[], text: string }) => void} [onGrow] - called on every growth.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<{ text: string, steps: string[], conv?: string, resp?: string, rcid?: string, media: ReturnType<typeof extractMedia> }>} the settled turn.
 */
/** Maximum consecutive transient poll failures before aborting `hNvQHb` polling early. */
const MAX_POLL_ERRORS = 3

/**
 * Poll `batchexecute` (`hNvQHb`) until an asynchronous generation turn (e.g. Veo
 * video) settles with answer text or generated media.
 */
async function pollPendingTurn(session, { conv, resp, language }, signal, options = {}) {
  const { base, cookies, tokens } = session
  const pollIntervalMs = options.pollIntervalMs ?? MEDIA_POLL_MS
  const pollTimeoutMs = options.pollTimeoutMs ?? ASYNC_POLL_TIMEOUT_MS
  const fetchImpl = options.fetch
  const startedAt = Date.now()
  let consecutiveErrors = 0
  for (;;) {
    await sleep(pollIntervalMs, signal)
    signal?.throwIfAborted()
    const url = `${base}${BATCHEXECUTE_PATH}?rpcids=hNvQHb&bl=${encodeURIComponent(tokens.bl)}&f.sid=${encodeURIComponent(tokens.fsid)}`
      + `&hl=${encodeURIComponent(language || 'en')}&_reqid=${Math.floor(100000 + Math.random() * 900000)}&rt=c`
    let response
    try {
      response = await request(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
          'user-agent': UA,
          cookie: cookieHeader(cookies),
          origin: base,
          referer: `${base}/app/`,
          'x-same-domain': '1',
        },
        body: new URLSearchParams({
          at: tokens.at,
          // Fetch only the 2 newest turns instead of 10 (avoids downloading multi-MB history every 5s).
          'f.req': JSON.stringify([[['hNvQHb', JSON.stringify([conv, 2, null, 1, [1], [4], null, 1]), null, 'generic']]]),
        }).toString(),
      }, { tries: 2, timeoutMs: 25_000, ...fetchImpl ? { fetch: fetchImpl } : {} })
    } catch (error) {
      if (signal?.aborted) throw error
      if (!isRetryable(error)) throw error
      if (++consecutiveErrors >= MAX_POLL_ERRORS || Date.now() - startedAt >= pollTimeoutMs) return undefined
      continue
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {})
      throw new GeminiWebError(`hNvQHb unauthorized (HTTP ${response.status})`, CODES.AUTH)
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      // Non-retryable 4xx (e.g. HTTP 400 er frame / 404) will not recover by polling for 240s.
      if (response.status !== 408 && response.status !== 429 && response.status < 500) return undefined
      if (++consecutiveErrors >= MAX_POLL_ERRORS || Date.now() - startedAt >= pollTimeoutMs) return undefined
      continue
    }
    const rawType = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (rawType === 'text/html' || rawType === 'application/xhtml+xml') {
      await response.body?.cancel?.().catch(() => {})
      throw new GeminiWebError('hNvQHb returned HTML instead of RPC response (session may have expired)', CODES.AUTH)
    }
    let raw
    try {
      raw = await readTextWithTimeout(response, 'hNvQHb', signal)
    } catch (error) {
      if (signal?.aborted) throw error
      if (!isRetryable(error)) throw error
      if (++consecutiveErrors >= MAX_POLL_ERRORS || Date.now() - startedAt >= pollTimeoutMs) return undefined
      continue
    }
    let parsed
    let rpcError
    const scan = createFrameScanner((frame) => {
      for (const row of frame) {
        if (!Array.isArray(row)) continue
        if (row[0] === 'er') {
          rpcError = { code: typeof row[5] === 'number' ? row[5] : 0, er: true }
          continue
        }
        if (row[0] === 'wrb.fr' && row[1] === 'hNvQHb') {
          if (typeof row[2] === 'string') {
            try { parsed = JSON.parse(row[2]) } catch { /* ignore malformed row */ }
          } else if (Array.isArray(row[5]) && typeof row[5][0] === 'number') {
            rpcError = { code: row[5][0], er: false }
          }
        }
      }
    })
    scan(raw)
    if (parsed === undefined) {
      if (rpcError !== undefined) {
        if (rpcError.code === 401 || rpcError.code === 403 || rpcError.code === CODE_UNAUTHENTICATED) {
          throw new GeminiWebError(`hNvQHb upstream error ${rpcError.code}`, CODES.AUTH)
        }
        const transient = rpcError.code === 429 || rpcError.code === CODE_RATE_LIMIT || rpcError.code === CODE_RESOURCE_EXHAUSTED || rpcError.code === CODE_DEADLINE_EXCEEDED || rpcError.code === CODE_INTERNAL || rpcError.code === CODE_UNAVAILABLE || (rpcError.code >= 500 && rpcError.code < 600)
        if (!transient) return undefined
      }
      if (++consecutiveErrors >= MAX_POLL_ERRORS || Date.now() - startedAt >= pollTimeoutMs) return undefined
      continue
    }
    consecutiveErrors = 0
    const turns = Array.isArray(parsed?.[0]) ? parsed[0] : []
    const turn = resp
      ? (turns.find((t) => t?.[0]?.[1] === resp) ?? (turns[0]?.[0]?.[1] ? undefined : turns[0]))
      : turns[0]
    const candidate = turn?.[3]?.[0]?.[0]
    if (Array.isArray(candidate)) {
      const rcid = typeof candidate[0] === 'string' && candidate[0].length > 0 ? candidate[0] : undefined
      const text = answerOf(candidate)
      const media = extractMedia(candidate, { cid: conv, rid: resp, rcid })
      if (media.length > 0 || text.length > 0) return { text, media, rcid }
    }
    if (Date.now() - startedAt >= pollTimeoutMs) return undefined
  }
}

export async function streamTurn(session, payload, onGrow, signal, fetchImpl, options = {}) {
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
    const body = await readTextWithTimeout(response, 'StreamGenerate', signal).catch(() => '')
    if (signal?.aborted) throw abortErrorOf(signal)
    throw classifyHttpError(response.status, body, 'StreamGenerate', { checkFilter: true, checkOverflow: true })
  }
  const rawType = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (rawType === 'text/html' || rawType === 'application/xhtml+xml') {
    await response.body?.cancel?.().catch(() => {})
    throw new GeminiWebError('StreamGenerate returned HTML instead of RPC stream (session may have expired)', CODES.AUTH)
  }
  if (response.body === null) throw new GeminiWebError('StreamGenerate returned no body', CODES.TRANSPORT, { retryable: true })
  const incomingCookies = typeof response.headers?.getSetCookie === 'function' ? cookiePairs(response) : []
  const updatedCookies = incomingCookies.length > 0 ? mergeCookies(session.cookies, incomingCookies) : undefined

  let text = ''
  let steps = []
  let conv
  let resp
  let rcid
  let upstream
  let pendingNotice
  let rawHead = ''
  const mediaByUrl = new Map()
  const handle = (frame) => {
    for (const row of frame) {
      if (!Array.isArray(row)) continue
      if (row[0] === 'er') {
        const code = typeof row[5] === 'number' ? row[5] : undefined
        if (code !== undefined) {
          upstream = {
            code,
            message: typeof row[6] === 'string' ? row[6].slice(0, 160) : `batchexecute error ${code}`,
            er: true,
          }
        }
        continue
      }
      if (row[0] !== 'wrb.fr') continue
      if (typeof row[2] !== 'string') {
        const match = JSON.stringify(row).match(/BardErrorInfo[^[]*\[(\d+)[^"\]]*"([^"]+)"/)
        if (match) {
          upstream = { code: Number(match[1]), message: match[2] }
        } else if (Array.isArray(row[5]) && typeof row[5][0] === 'number') {
          const msg = typeof row[6] === 'string'
            ? row[6]
            : (typeof row[5][1] === 'string' ? row[5][1] : 'upstream error')
          upstream = { code: row[5][0], message: msg.slice(0, 160) }
        }
        continue
      }
      let data
      try {
        data = JSON.parse(row[2])
      } catch {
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
          onGrow?.({ steps, text, media: [] })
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
      const answer = answerOf(candidate)
      const nextSteps = titles.length > steps.length
        || (titles.length === steps.length && titles.length > 0 && titles[titles.length - 1].length > steps[steps.length - 1].length)
        ? titles
        : steps
      const nextText = answer.length > 0 && answer !== text ? answer : text
      if (nextSteps === steps && nextText === text && newMedia.length === 0) continue
      steps = nextSteps
      text = nextText
      onGrow?.({ steps, text, media: newMedia })
    }
  }

  const scan = createFrameScanner(handle)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let idle = false
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      // One idle deadline per read: a turn that stopped talking is already lost.
      const timer = setTimeout(() => {
        idle = true
        void reader.cancel().catch(() => {})
      }, STALL_MS)
      let outcome
      try {
        outcome = await reader.read()
      } finally {
        clearTimeout(timer)
      }
      if (outcome.done) break
      const decoded = decoder.decode(outcome.value, { stream: true })
      if (rawHead.length < 512) rawHead += decoded.slice(0, 512 - rawHead.length)
      scan(decoded)
    }
    if (!idle && !signal?.aborted) {
      const tail = decoder.decode()
      if (rawHead.length < 512) rawHead += tail.slice(0, 512 - rawHead.length)
      scan(tail)
    }
  } catch (error) {
    if (signal?.aborted) throw abortErrorOf(signal, error)
    if (idle) throw new GeminiWebError(`upstream stream stalled for ${STALL_MS}ms`, CODES.TIMEOUT, { retryable: true })
    // A cancelled reader surfaces whatever the socket did; the turn is unusable
    // either way, so a reset leaves as a retryable transport failure.
    throw new GeminiWebError(`stream broke: ${causeDetail(error)}`, CODES.TRANSPORT, { cause: error, retryable: true })
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock?.()
  }
  if (signal?.aborted) throw abortErrorOf(signal)
  if (idle) throw new GeminiWebError(`upstream stream stalled for ${STALL_MS}ms`, CODES.TIMEOUT, { retryable: true })
  if (upstream !== undefined && text.length === 0 && mediaByUrl.size === 0) {
    throw classifyUpstreamError(upstream)
  }
  if (text.length === 0 && mediaByUrl.size === 0 && pendingNotice !== undefined && conv !== undefined) {
    const settled = await pollPendingTurn(session, { conv, resp, language: payload.language }, signal, {
      fetch: fetchImpl,
      pollIntervalMs: options?.pollIntervalMs,
      pollTimeoutMs: options?.pollTimeoutMs,
    })
    if (settled !== undefined) {
      rcid = settled.rcid || rcid
      text = settled.text
      const newMedia = []
      for (const item of settled.media) {
        if (!mediaByUrl.has(item.url)) newMedia.push(item)
        mediaByUrl.set(item.url, item)
      }
      if (text.length > 0 || newMedia.length > 0) {
        onGrow?.({ steps, text, media: newMedia })
      }
    } else {
      // Timed out waiting for background generation; surface Gemini's status
      // message instead of failing as empty and re-triggering another job.
      text = pendingNotice
    }
  }
  if (text.length === 0 && steps.length === 0 && mediaByUrl.size === 0) {
    const trimmedHead = rawHead.trimStart()
    if (trimmedHead.startsWith('<')) {
      throw new GeminiWebError('StreamGenerate returned HTML instead of RPC stream (session may have expired)', CODES.AUTH)
    }
    if (trimmedHead.startsWith('{')) {
      let parsed
      try { parsed = JSON.parse(trimmedHead) } catch { /* truncated JSON */ }
      const detail = typeof parsed?.msg === 'string'
        ? parsed.msg
        : typeof parsed?.message === 'string'
          ? parsed.message
          : trimmedHead.slice(0, 160)
      if (parsed?.code === 413 || isContextOverflowText(detail)) {
        throw new GeminiWebError(`StreamGenerate context/payload exceeded: ${detail}`, CODES.CONTEXT_WINDOW_EXCEEDED)
      }
      if (isContentRefusal(detail)) {
        throw new GeminiWebError(`the site's content filter refused this request: ${detail}`, CODES.CONTENT_REFUSED, { refusedWords: refusedWordsOf(detail) })
      }
      if (parsed?.code === 429) {
        throw new GeminiWebError(`StreamGenerate rate limited: ${detail}`, CODES.RATE_LIMIT, { retryable: true })
      }
      const isAuth = isAuthPayload(parsed?.code, detail)
      throw new GeminiWebError(
        `StreamGenerate returned JSON error: ${detail}`,
        isAuth ? CODES.AUTH : CODES.SERVER,
        { retryable: !isAuth },
      )
    }
  }
  return {
    text,
    steps,
    conv,
    resp,
    rcid,
    media: [...mediaByUrl.values()],
    ...(updatedCookies === undefined ? {} : { cookies: updatedCookies }),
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
  if (url.includes('=s1024-rj')) return url.replace('=s1024-rj', '=s2048-rj')
  if (url.includes('=s2048-rj') || url.includes('=s0') || url.includes('=d')) return url
  if (url.includes('?')) return url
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

/** Whether session cookies should be sent when downloading from `target`. */
function shouldAttachCookies(target, base) {
  try {
    if (base && target.origin === new URL(base).origin) return true
  } catch {
    // ignore invalid base
  }
  return /(?:^|\.)(?:google|googleusercontent|gstatic)\.com$/i.test(target.hostname)
}

/** Read a bounded binary response body so a runaway stream cannot exhaust memory. */
async function readBoundedBytes(response, maxBytes, signal) {
  const lengthHeader = Number(response.headers.get('content-length'))
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    await response.body?.cancel?.().catch(() => {})
    throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
  }
  if (response.body === null || typeof response.body?.getReader !== 'function') {
    const buf = new Uint8Array(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
    return buf
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let idle = false
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const timer = setTimeout(() => { idle = true; void reader.cancel().catch(() => {}) }, BODY_READ_IDLE_MS)
      let outcome
      try { outcome = await reader.read() } finally { clearTimeout(timer) }
      if (signal?.aborted) throw abortErrorOf(signal)
      if (idle) throw new GeminiWebError(`media download stalled for ${BODY_READ_IDLE_MS}ms`, CODES.TIMEOUT, { retryable: true })
      const { done, value } = outcome
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new GeminiWebError(`media file exceeds ${maxBytes} byte limit`, CODES.SERVER)
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof GeminiWebError) throw error
    if (signal?.aborted) throw abortErrorOf(signal, error)
    if (idle) throw new GeminiWebError(`media download stalled for ${BODY_READ_IDLE_MS}ms`, CODES.TIMEOUT, { retryable: true })
    throw new GeminiWebError(`media download failed: ${causeDetail(error)}`, CODES.TRANSPORT, { cause: error, retryable: true })
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock?.()
  }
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

  const fetchOnce = async (href) => {
    const target = resolveMediaUrl(href, base)
    const headers = {
      'user-agent': UA,
      ...base ? { referer: `${base}/` } : {},
      ...cookies.length > 0 && shouldAttachCookies(target, base) ? { cookie: cookieHeader(cookies) } : {},
    }
    return request(target.href, { method: 'GET', signal, headers }, {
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
    for (;;) {
      signal?.throwIfAborted()
      let response
      try {
        response = await fetchOnce(href)
      } catch (error) {
        if (signal?.aborted) throw error
        if (hasFallback) {
          lastError = error
          break
        }
        throw error
      }
      if (response.status === 206 && (item.kind === 'video' || item.kind === 'audio')) {
        await response.body?.cancel?.().catch(() => {})
        if (Date.now() - startedAt >= pollTimeoutMs) {
          throw new GeminiWebError(`media ${item.kind} timed out while still generating (HTTP 206)`, CODES.TIMEOUT, { retryable: true })
        }
        await sleep(pollIntervalMs, signal)
        continue
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {})
        if (response.status === 401 || response.status === 403 || response.status === 429 || response.status === 408) {
          throw classifyHttpError(response.status, '', 'media download')
        }
        lastError = classifyHttpError(response.status, '', 'media download')
        // Fall back to the next candidate URL (e.g. raw image URL when =s2048-rj is rejected).
        break
      }
      const rawType = String(response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (rawType === 'text/html' || rawType === 'application/xhtml+xml') {
        await response.body?.cancel?.().catch(() => {})
        throw new GeminiWebError('media download returned HTML instead of binary data (session may have expired)', CODES.AUTH)
      }
      let data
      try {
        data = await readBoundedBytes(response, maxBytes, signal)
        if (data.byteLength === 0) {
          throw new GeminiWebError('media download returned empty body', CODES.EMPTY)
        }
      } catch (error) {
        if (signal?.aborted) throw error
        if (hasFallback) {
          lastError = error
          break
        }
        throw error
      }
      const fallback = KIND_DEFAULTS[item.kind] ?? KIND_DEFAULTS.image
      const sniffed = sniffMediaType(data, item.kind)
      const mediaType = sniffed ?? (rawType && rawType !== 'application/octet-stream' ? rawType : fallback.mediaType)
      const ext = MIME_EXTENSIONS[mediaType] ?? fallback.ext
      return { data, mediaType, ext, url: href }
    }
  }
  throw lastError ?? new GeminiWebError('media download failed', CODES.SERVER)
}

/**
 * The wire mode code for a model suffix.
 * @param {string} model - the model suffix (`auto`, `hydrogen`, `neon`).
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

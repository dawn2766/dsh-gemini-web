/**
 * Failures that survive the Harness boundary without importing it.
 *
 * A bundle installed from GitHub resolves no `@deepseek-ai/*` package, and the
 * published copies are different module instances than the running Host's, so
 * `instanceof` cannot be relied on anyway. The runtime's own normalization
 * reads cross-package errors through own data properties — an own `failure`
 * snapshot plus an own `code` that agrees with it — and keeps that code.
 *
 * These errors carry exactly those two properties, so a failure raised here
 * reaches the agent loop as its real class instead of `UNKNOWN`. A browser-
 * facing page also reads `code`, which is why it is a short stable string.
 *
 * @module dsh-gemini-web/failure
 */

/** Failure codes this plugin raises, spelled as the Harness spells them. */
export const CODES = {
  /** No site address or account has been configured yet. */
  CONFIG: 'MISSING_CREDENTIAL',
  /** The site refused the configured account. */
  AUTH: 'AUTH',
  /** The site answered, but with nothing usable. */
  EMPTY: 'EMPTY_RESPONSE',
  /** The site answered with a broken or truncated tool envelope. */
  MALFORMED: 'MALFORMED_RESPONSE',
  /** Tool arguments still fail validation after the corrective turn. */
  INVALID_TOOL_ARGUMENTS: 'INVALID_TOOL_ARGUMENTS',
  /** A text-only compaction request produced media. */
  UNSUPPORTED_CONTENT: 'UNSUPPORTED_CONTENT',
  /** The site throttled the request. */
  RATE_LIMIT: 'RATE_LIMIT',
  /** The request timed out waiting for the site. */
  TIMEOUT: 'TIMEOUT',
  /** The site stopped talking mid-answer. */
  TRANSPORT: 'TRANSPORT',
  /** Part of this answer was already delivered, so DSH must not repeat the step. */
  STREAM_CLOSED: 'STREAM_CLOSED',
  /** The file service rejected the upload at the application layer. */
  FILES_API: 'FILES_API',
  /** The site's own quota stop. */
  QUOTA: 'QUOTA',
  /** The prompt exceeded the upstream context or payload limit. */
  CONTEXT_WINDOW_EXCEEDED: 'CONTEXT_WINDOW_EXCEEDED',
  /** The caller aborted the request. */
  ABORTED: 'ABORTED',
  /** The requested model id is not offered by this provider. */
  UNKNOWN_MODEL: 'UNKNOWN_MODEL',
  /** The site's content filter refused the prompt; different words can succeed. */
  CONTENT_REFUSED: 'CONTENT_REFUSED',
  /** Backward-compatible alias for {@link CONTENT_REFUSED}. */
  CONTENT_FILTERED: 'CONTENT_REFUSED',
  /** Anything the site reported that this adapter cannot classify. */
  SERVER: 'SERVER',
  UNKNOWN: 'UNKNOWN',
}

const VALID_CODES = new Set(Object.values(CODES))

/**
 * The error this plugin raises.
 *
 * `code` and `failure` deliberately duplicate the message: `code` is what a
 * browser page switches on, `failure` is the snapshot the Harness keeps.
 */
export class GeminiWebError extends Error {
  /**
   * @param {string} message - what failed, in words.
   * @param {string} code - a {@link CODES} value.
   * @param {{ cause?: unknown, retryable?: boolean, upstreamCode?: number, refusedWords?: string[], carScoped?: boolean, poolExhausted?: boolean }} [options] - failure detail.
   */
  constructor(message, code, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GeminiWebError'
    /** Stable, machine-routable class. */
    this.code = code
    /** The snapshot the Harness reads across a package boundary. */
    this.failure = { message, code }
    /** Whether repeating the identical request can succeed. */
    this.retryable = options.retryable === true
    if (options.upstreamCode !== undefined) this.upstreamCode = options.upstreamCode
    if (options.carScoped === true) this.carScoped = true
    if (options.poolExhausted === true) this.poolExhausted = true
    // The content filter names what it objected to; the adapter needs them to
    // resend the same prompt with those words disguised rather than fail.
    if (options.refusedWords !== undefined) this.refusedWords = options.refusedWords
  }
}

/**
 * Classify a caught value as a failure that can be rethrown across the boundary.
 * @param {unknown} error - the caught value.
 * @param {string} fallback - the code to use when the value carries none.
 * @returns {GeminiWebError} the classified failure.
 */
export function asFailure(error, fallback = CODES.UNKNOWN) {
  if (error instanceof GeminiWebError) return error
  const message = error?.message ?? 'Gemini-Web request failed'
  const code = typeof error?.code === 'string' && VALID_CODES.has(error.code) ? error.code : fallback
  return new GeminiWebError(message, code, {
    cause: error,
    retryable: error?.retryable === true,
    upstreamCode: error?.upstreamCode,
    carScoped: error?.carScoped === true,
    poolExhausted: error?.poolExhausted === true,
    refusedWords: error?.refusedWords,
  })
}

/**
 * Wait on a shared promise while letting an individual caller cancel without
 * aborting the underlying single-flight build for other waiters.
 * @template T
 * @param {Promise<T>} promise - the shared task.
 * @param {AbortSignal | undefined} signal - caller cancellation signal.
 * @param {() => void} [cancel] - release this caller's interest.
 * @returns {Promise<T>}
 */
export function raceSignal(promise, signal, cancel) {
  if (signal === undefined) return promise
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      cancel?.()
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

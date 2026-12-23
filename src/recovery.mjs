/** A retry must target the layer that failed. Keep per-round limits separate
 * from the limits shared by every private-tool round of one DSH request. */
import { CODES, GeminiWebError } from './failure.mjs'
import { CODE_ACCOUNT_UNAVAILABLE, CODE_BAD_REQUEST, CODE_THREAD_DEAD } from './site.mjs'
import { QUOTA_CAR_TTL_MS, TRANSIENT_CAR_TTL_MS } from './session.mjs'

/** A large first replay can hit the site's silent input cap. */
export const LARGE_REPLAY_APOLOGY_BYTES = 300 * 1024
const MAX_FAST_SWITCHES = 12
const MAX_SLOW_SWITCHES = 3
const MAX_TOOL_SWITCHES = 3

export class RecoveryBudget {
  constructor(sessions) {
    this.sessions = sessions
    this.slowSwitches = 0
    this.fastSwitches = 0
    this.toolSwitches = 0
    this.reauthenticated = false
    this.serverFailures = new Set()
    this.beginRound()
  }

  beginRound() {
    this.retriedTransport = false
    this.resetThread = false
    this.triedPlatformSwitch = false
    this.triedUnknownSwitch = false
    this.retriedCanned = false
    this.switchedCanned = false
  }

  /** An invalid conversation ID can look like an oversized request. */
  takeThreadReset(threaded, error) {
    if (!threaded || this.resetThread) return false
    if (error && error.upstreamCode !== CODE_THREAD_DEAD && error.upstreamCode !== CODE_BAD_REQUEST) return false
    this.resetThread = true
    return true
  }

  /** A switch cooldown of zero means avoid this car only for this request.
   * Undefined ends local recovery. A timeout and a 5xx share one probe. */
  switchCooldown(error, session) {
    const { code, upstreamCode } = error ?? {}
    if (code === CODES.QUOTA || upstreamCode === CODE_ACCOUNT_UNAVAILABLE) {
      if (this.fastSwitches++ < MAX_FAST_SWITCHES) return QUOTA_CAR_TTL_MS
      return
    }
    if (code === CODES.RATE_LIMIT || code === CODES.EMPTY) {
      if (this.slowSwitches++ < MAX_SLOW_SWITCHES) return code === CODES.EMPTY ? 0 : TRANSIENT_CAR_TTL_MS
      return
    }
    if (code === CODES.UNKNOWN && upstreamCode !== undefined && !this.triedUnknownSwitch) {
      this.triedUnknownSwitch = true
      return 0
    }
    const server = code === CODES.SERVER && error.retryable !== false
    if (!server && code !== CODES.TIMEOUT) return
    const { sessions } = this
    const current = !('current' in sessions) || session.epoch === undefined || sessions.current?.epoch === session.epoch
    const ttl = server && current ? sessions.recordServerError?.(session.carId) ?? 0 : 0
    if (!this.triedPlatformSwitch) {
      this.triedPlatformSwitch = true
      if (server && current && !ttl && session.carId !== undefined) this.serverFailures.add(session.carId)
      return ttl
    }
    if (ttl && sessions.invalidate(error.message, session) !== false) sessions.discardCar?.(session.carId, ttl)
  }

  /** Cool a single 5xx only when a different car has proved usable. */
  succeeded(session) {
    this.sessions.clearServerError?.(session.carId)
    for (const carId of this.serverFailures) {
      if (carId !== session.carId) this.sessions.discardCar?.(carId, TRANSIENT_CAR_TTL_MS)
    }
    this.serverFailures.clear()
  }

  /** A named selection keeps the old session on failure. An automatic switch
   * invalidates it first, so a failed rebuild must restore or reacquire it. */
  async switchForTool(call, previous, signal, selectOther) {
    const result = (resultText, { session = previous, restart = false, isError = false } = {}) =>
      ({ session, restart, exchange: { call, isError, resultText } })
    if (this.toolSwitches++ >= MAX_TOOL_SWITCHES) {
      return result('Car switch limit reached for this turn. Inform the user about the quota or account restriction.', { isError: true })
    }
    const args = JSON.parse(call.arguments) // validated by inspectToolReply
    const reason = (typeof args.reason === 'string' && args.reason.trim()) || 'model requested car switch'
    const id = typeof args.car_id === 'string' ? args.car_id.trim() : undefined
    const { sessions } = this
    const named = id && typeof sessions.selectCar === 'function'
    const from = previous.carId ?? 'unknown'
    try {
      const session = named ? await sessions.selectCar(id, signal) : await selectOther(`model requested car switch: ${reason}`, 0, true)
      signal.throwIfAborted()
      if (session && (session.carId !== previous.carId || session.epoch !== previous.epoch)) {
        return result(`Switched from car "${from}" to car "${session.carId || id || 'unknown'}" (reason: ${reason}). Retry the user's request in this fresh session.`,
          { session, restart: true })
      }
      if (named) return result(`Already on car "${from}". Specify a different car_id or omit car_id to pick another car.`, { session })
      return result(`No other car was available. Still on car "${from}". Inform the user if the restriction persists.`, { session, restart: !session })
    } catch (error) {
      signal.throwIfAborted()
      if (named) return result(`Failed to switch to car "${id}": ${error?.message ?? 'unknown'}.`, { isError: true })
      const session = sessions.restoreSession?.(previous) === false ? sessions.current ?? await sessions.ensure(signal) : previous
      return result(`Could not switch to another car: ${error?.message ?? 'unknown'}. Inform the user if the restriction persists.`,
        { session, restart: true, isError: true })
    }
  }
}

/** DSH retries by code. A settled refusal must not re-enter the outer loop. */
export function cannedFailure(kind, preview, largeReplay, bytes) {
  if (largeReplay) {
    return new GeminiWebError(`large replay returned a canned ${kind} (${bytes} bytes)`, CODES.CONTEXT_WINDOW_EXCEEDED)
  }
  return kind === 'refusal'
    ? new GeminiWebError('Gemini-Web returned a canned refusal', CODES.CONTENT_REFUSED)
    : new GeminiWebError(`Gemini-Web returned an upstream fallback error: ${preview}`, CODES.UNKNOWN)
}

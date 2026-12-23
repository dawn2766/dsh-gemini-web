/**
 * The site session: one login, held as long as the site honours it.
 *
 * Three measured facts set the shape of this:
 *
 *   - A login answers cookies whose own lifetime is about a day, so logging in
 *     per turn is pure cost. The jar is persisted and reused across restarts.
 *   - The page tokens (`at`, `f.sid`, `bl`) belong to the car session rather
 *     than to a request, so they are scraped once per car entry and persisted
 *     beside the jar.
 *   - Entering a car costs a round trip and mints a *new* conversation space,
 *     which makes threads minted under the previous car unreachable. A car that
 *     works is therefore kept, and switched only after it refuses.
 *
 * @module dsh-gemini-web/session
 */

import { createHash } from 'node:crypto'
import { CODES, GeminiWebError, raceSignal } from './failure.mjs'
import { carAllowedForTier, carTier, CODE_ACCOUNT_UNAVAILABLE, defaultSiteClient, mergeCookies, usableCars } from './site.mjs'

/**
 * How long a stored session is trusted, in milliseconds.
 *
 * The site's own cookie is good for about a day; this stops short of that, so a
 * rebuild happens on an idle machine rather than in the middle of a turn. A
 * session the site actually rejects is dropped immediately regardless of this.
 */
const SESSION_TTL_MS = 20 * 60 * 60 * 1000

/** Maximum fallback cars attempted per build before giving up. */
const MAX_CAR_ATTEMPTS = 5

/** Maximum cars probed when every usable car is in local cooldown. */
const MAX_COOLDOWN_PROBES = 2

/** Per-car retry budget during fallback probing. */
const CAR_TRIES = 2

/**
 * How long a dropped car stays out of the running, in milliseconds.
 *
 * Long enough to move a turn past a dead instance, short enough that a car whose
 * quota window reset is usable again without a restart.
 */
const DEAD_CAR_TTL_MS = 10 * 60 * 1000

/**
 * How long a quota-exhausted car stays out of the running, in milliseconds.
 *
 * Per-model quota stops (e.g. upstream 1173) are not reflected in the car
 * list's generic usage meter, so a short TTL bounces straight back to the same
 * exhausted instance.
 */
export const QUOTA_CAR_TTL_MS = 60 * 60 * 1000

/**
 * How long a transiently rate-limited or repeatedly failing car is deprioritized.
 *
 * Short enough that a healthy car that briefly returned HTTP 429, upstream 1155,
 * or repeated server errors is eligible again soon. A timeout alone never cools a car.
 */
export const TRANSIENT_CAR_TTL_MS = 2 * 60 * 1000

/** Consecutive retryable 5xx hits on the same car within TRANSIENT_CAR_TTL_MS before cooling it. */
const SERVER_ERROR_COOLDOWN_THRESHOLD = 2

/**
 * Strict allowlist mapping a confirmed car-level failure to its local cooldown.
 * Platform/transient errors (TRANSPORT, TIMEOUT, non-carScoped SERVER, EMPTY,
 * UNKNOWN) return 0 and never write global cooldown.
 * @param {string | undefined} code - {@link CODES} value.
 * @param {number | undefined} [upstreamCode] - optional upstream numeric code.
 * @param {{ carScoped?: boolean }} [options] - optional failure flags.
 * @returns {number} cooldown in milliseconds (0 = no cooldown).
 */
export function carCooldownFor(code, upstreamCode, options) {
  // 1061 means the car's Google account cannot access Gemini; cool it like quota (60m).
  if (code === CODES.QUOTA || upstreamCode === CODE_ACCOUNT_UNAVAILABLE) return QUOTA_CAR_TTL_MS
  if (code === CODES.RATE_LIMIT) return TRANSIENT_CAR_TTL_MS
  if (options?.carScoped === true) return DEAD_CAR_TTL_MS
  return 0
}

/** How long a fetched subscription plan summary is cached in memory. */
const PLAN_TTL_MS = 5 * 60 * 1000

function isFresh(at, ttl = SESSION_TTL_MS) {
  if (!Number.isFinite(at)) return false
  const age = Date.now() - at
  return age >= 0 && age < ttl
}

/**
 * Build a diagnostic message when the site itself reports zero usable cars.
 * @param {any[]} cars - raw car list returned by the site.
 * @returns {string} human-readable error message with filter counts.
 */
function noUsableCarMessage(cars, tier) {
  let ultra = 0
  let free = 0
  let stopped = 0
  let clearing = 0
  let outOfQuota = 0
  for (const car of cars) {
    if (!car?.carID) continue
    if (!carAllowedForTier(car, tier)) {
      if (carTier(car) === 'free') free++
      else ultra++
      continue
    }
    if (Number(car.status) !== 1) { stopped++; continue }
    if (Number(car.clears_in_usage) > 0) { clearing++; continue }
    outOfQuota++
  }
  const freePart = free > 0 ? `, free=${free}` : ''
  return `the account has no usable car (total=${cars.length}, ultra=${ultra}${freePart}, stopped=${stopped}, clearing=${clearing}, outOfQuota=${outOfQuota})`
}

/**
 * Short non-reversible digest of the account password for snapshot matching.
 * @param {string} password - raw password.
 * @returns {string} 16-char hex digest.
 */
export function credHash(password) {
  return createHash('sha256').update(String(password ?? '')).digest('hex').slice(0, 16)
}

/** Stable non-secret identity key for an account or persisted snapshot. */
function accountKeyOf(account, hash = credHash(account.password)) {
  return [account.base, account.userToken, hash, account.carType].join('\u0000')
}

/** A shared read or explicit selection stops when its last caller cancels. */
function share(lifecycle, start, done) {
  const controller = new AbortController()
  const signal = AbortSignal.any([lifecycle, controller.signal])
  const task = raceSignal(start(signal), signal).finally(done)
  let waiters = 0
  return {
    task, signal,
    cancel: (reason) => controller.abort(reason),
    join(caller) {
      waiters++
      return raceSignal(task, caller, () => {
        if (--waiters === 0) controller.abort(caller.reason)
      })
    },
  }
}

/**
 * One remembered session, persisted between runs.
 * @typedef {{
 *   base: string,
 *   userToken: string,
 *   carType: string,
 *   credHash: string,
 *   carId: string,
 *   cookies: string[],
 *   tokens: { at: string, fsid: string, bl: string },
 *   at: number,
 *   epoch?: number,
 * }} Snapshot
 */

/**
 * Manages the single upstream session this plugin uses.
 *
 * Every public method is single-flight. The agent loop issues one request at a
 * time, but a title generator or a compaction summarizer can run beside a turn,
 * and two concurrent logins would mint two cars and two unrelated conversation
 * spaces.
 */
export class SessionManager {
  /**
   * @param {object} options - wiring.
   * @param {() => Promise<{ base: string, userToken: string, password: string, carType: string, language: string, snapshot?: Snapshot } | undefined>} options.readAccount - current per-machine configuration.
   * @param {(snapshot: Snapshot) => Promise<void>} options.writeSnapshot - persist a session for the next run.
   * @param {() => void} [options.onRebuild] - notified when a rebuild invalidates upstream threads.
   * @param {(message: string) => void} [options.log] - diagnostic sink.
   */
  constructor(options) {
    this.options = options
    this.site = options.site ?? defaultSiteClient
    /** @type {Snapshot | undefined} */
    this.current = undefined
    /** @type {Promise<Snapshot> | undefined} */
    this.pending = undefined
    /** The generation the pending build belongs to. */
    this.pendingGen = -1
    this.selection = undefined
    this.accountRead = undefined
    this.reads = new Map()
    this.writing = false
    this.queuedSnapshot = undefined
    this.restoreEpoch = undefined
    /** The car this manager prefers, kept across rebuilds to avoid re-ranking. */
    this.carId = undefined
    /** The account the held session was built for. */
    this.accountKey = undefined
    /** Reusable account login cookies (kept across car switches until AUTH failure or TTL). */
    this.authCookies = undefined
    /** Timestamp when {@link authCookies} was minted or adopted. */
    this.authAt = 0
    /** Set when a held session was rejected, so the rebuild logs in instead. */
    this.discardStored = false
    /** Whether this manager has previously established a session. */
    this.hasEntered = false
    /** Monotonic counter incremented on invalidation/disposal to fence stale commits. */
    this.generation = 0
    /** Shared by all work for this account. Rotated on reset and permanently aborted on disposal. */
    this.controller = new AbortController()
    /** Cars recently found dead, with when, so a rebuild skips them. */
    this.rejectedCars = new Map()
    /** Per-car consecutive retryable 5xx streaks: carId -> { count, at }. */
    this.serverErrors = new Map()
    /** Cached Gemini subscription plan summary from `/frontend-api/getme`. */
    this.plan = undefined
    /** Timestamp when {@link plan} was fetched. */
    this.planAt = 0
    /** Single-flight login promise shared across concurrent callers. */
    this.loginPending = undefined
    /** Account key and generation bound to {@link loginPending} to prevent stale cookie bleed. */
    this.loginPendingKey = undefined
    this.loginPendingGen = -1
    /** Monotonic counter incremented on every enter() so same-car rebuilds are distinguishable. */
    this.sessionEpoch = 0
  }

  /** Whether a held session is still young enough to trust. */
  get live() {
    return this.current !== undefined && isFresh(this.current.at)
  }

  /** What is currently held, for the settings page. */
  status() {
    const session = this.current
    if (session === undefined) return { live: false }
    return { live: this.live, car: session.carId, since: session.at, expires: session.at + SESSION_TTL_MS }
  }

  /** Cached Gemini subscription plan summary, when fetched. */
  planStatus() {
    return this.plan
  }

  /**
   * The session to use, building one only when the held one cannot serve.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @returns {Promise<Snapshot>} a usable session.
   */
  async ensure(signal) {
    this._check(this.generation, signal)
    // Join an in-flight rebuild (e.g. background warm()) so a new turn does not
    // use a session that is about to be replaced mid-flight.
    if (this.pending !== undefined && this.pendingGen === this.generation) {
      const { selection, generation } = this
      try {
        return await raceSignal(this.pending, signal)
      } catch (error) {
        // A failed manual selection belongs to its caller. Other requests can
        // still use the original live session if no newer generation owns it.
        if (!selection) throw error
        this._check(generation, signal)
        if (this.live) return this.current
        if (selection.signal.aborted) return this.ensure(signal)
        throw error
      }
    }
    if (this.live) return /** @type {Snapshot} */ (this.current)
    return this.rebuild({ signal })
  }

  /**
   * Drop the held session so the next call rebuilds.
   * @param {string} reason - why, for the log.
   * @param {Snapshot} [expectedSession] - when supplied, only drop if this exact session is still active.
   */
  invalidate(reason, expectedSession, { dropAuth = false } = {}) {
    if (this.controller.signal.aborted) return false
    if (expectedSession !== undefined) {
      const sameSession = expectedSession.epoch !== undefined && this.current?.epoch !== undefined
        ? this.current.epoch === expectedSession.epoch
        : this.current === expectedSession
      if (!sameSession) return false
    }
    if (this.current !== undefined) this.options.log?.(`session dropped: ${reason}`)
    // The persisted copy is the same dead session, so it must not be adopted
    // again by the rebuild this invalidation is asking for.
    this.discardStored = true
    this.restoreEpoch = this.current?.epoch
    this.current = undefined
    this.queuedSnapshot = undefined
    if (dropAuth) {
      this._forgetAuth()
      this.plan = undefined
      this.planAt = 0
    }
    // A previous generation may still be settling, but may no longer commit.
    this.generation++
    return true
  }

  /** A rejected login must not be resurrected by storage or switch rollback. */
  _forgetAuth() {
    this.authCookies = undefined
    this.authAt = 0
    this.discardStored = true
    this.restoreEpoch = undefined
  }

  /**
   * Forget the car this manager prefers, so the next build re-ranks the pool.
   *
   * A car that answered "temporarily unavailable" is bound to that instance, not
   * to the request: retrying the same one fails identically. Dropping the memory
   * is what makes the next attempt pick a different car — and the id is also
   * remembered as rejected for a while, because quota ranking would otherwise
   * hand the same broken car back when it has the most room left.
   * @param {string | undefined} carId - the car to cool down and forget if remembered.
   */
  discardCar(carId, ttlMs = DEAD_CAR_TTL_MS) {
    if (this.controller.signal.aborted || carId === undefined || !(ttlMs > 0)) return
    if (this.carId === carId) this.carId = undefined
    this.rejectedCars.set(carId, Date.now() + ttlMs)
    this.serverErrors.delete(carId)
  }

  /**
   * Record a retryable 5xx/server failure on one car.
   * Returns TRANSIENT_CAR_TTL_MS once the same car hits consecutive 5xx within
   * the window; a single 5xx returns 0 so one-shot platform outages do not
   * poison the pool.
   * @param {string | undefined} carId - failing car id.
   * @returns {number} cooldown in milliseconds (0 until threshold is reached).
   */
  recordServerError(carId) {
    if (this.controller.signal.aborted || !carId) return 0
    const now = Date.now()
    const prev = this.serverErrors.get(carId)
    const count = prev !== undefined && now - prev.at <= TRANSIENT_CAR_TTL_MS ? prev.count + 1 : 1
    if (count >= SERVER_ERROR_COOLDOWN_THRESHOLD) {
      this.serverErrors.delete(carId)
      return TRANSIENT_CAR_TTL_MS
    }
    this.serverErrors.set(carId, { count, at: now })
    return 0
  }

  /** Clear consecutive server-error tracking for a car after a successful turn. */
  clearServerError(carId) {
    if (carId) this.serverErrors.delete(carId)
  }

  /**
   * Merge response deltas into the latest jar, even when overlapping turns
   * started with the same snapshot. The epoch fences re-entry on the same car.
   * @returns {string[] | undefined} the updated jar, or undefined for a stale or empty update.
   */
  updateCookies(carId, updates, expectedEpoch = undefined) {
    if (!carId || !Array.isArray(updates) || updates.length === 0) return
    if (!this.live || this.current.carId !== carId) return
    if (expectedEpoch !== undefined && expectedEpoch !== this.current.epoch) return
    this.current = { ...this.current, cookies: mergeCookies(this.current.cookies ?? [], updates) }
    void this._persist(this.current)
    return this.current.cookies
  }

  /** Serialize writes off the request path and coalesce superseded updates. */
  async _persist(snapshot) {
    if (this.writing) {
      this.queuedSnapshot = snapshot
      return
    }
    this.writing = true
    try {
      await this.options.writeSnapshot(snapshot)
    } catch (error) {
      this.options.log?.(`could not persist the session: ${error?.message ?? 'unknown'}`)
    } finally {
      this.writing = false
      const next = this.queuedSnapshot
      this.queuedSnapshot = undefined
      if (next && next === this.current) void this._persist(next)
    }
  }

  /**
   * Clear the local car cooldown map (e.g. on manual reconnect or account save).
   */
  clearRejectedCars() {
    this.rejectedCars.clear()
    this.serverErrors.clear()
  }

  /**
   * Restore a previously held session when an explicit car switch finds no alternative car.
   * @param {Snapshot | undefined} snapshot - previous session to reinstate.
   * @returns {boolean} whether the session was restored.
   */
  restoreSession(snapshot) {
    if (this.controller.signal.aborted || !snapshot || this.current !== undefined) return false
    if (this.pending && this.pendingGen === this.generation) return false
    if (this.discardStored && (this.restoreEpoch === undefined || snapshot.epoch !== this.restoreEpoch)) return false
    if (this.accountKey !== undefined && accountKeyOf(snapshot, snapshot.credHash) !== this.accountKey) return false
    if (!isFresh(snapshot.at)) return false
    this.current = snapshot
    this.carId = snapshot.carId
    this.discardStored = false
    if (snapshot.carId !== undefined) this.rejectedCars.delete(snapshot.carId)
    return true
  }

  /** Check both successful and failed continuations before touching shared state. */
  _check(gen, signal, cookies) {
    this.controller.signal.throwIfAborted()
    signal?.throwIfAborted()
    // A settings read may have replaced the login without changing the account.
    if (gen !== this.generation || (cookies !== undefined && this.accountKey !== undefined && cookies !== this.authCookies)) {
      throw new GeminiWebError('session operation superseded', CODES.ABORTED)
    }
  }

  /** Bind the caller to the generation established by its own account read. */
  async _requireAccount(signal, gen = this.generation, building = false) {
    this._check(gen, signal)
    if (this.accountRead?.gen !== gen) this.accountRead = { gen, task: this.options.readAccount(), waiters: 0 }
    const read = this.accountRead
    read.waiters++
    try {
      const account = await raceSignal(read.task, signal)
      this._check(read.context?.gen ?? gen, signal)
      read.context ??= this._syncAccount(account)
      if (building && this.pendingGen === gen) this.pendingGen = read.context.gen
      return read.context
    } finally {
      if (--read.waiters === 0 && this.accountRead === read) this.accountRead = undefined
    }
  }

  /** Run an authenticated site call, retrying once via single-flight login on AUTH failure. */
  async _withAuthRetry({ account, hash, gen }, signal, fn) {
    this._check(gen, signal)
    let { cookies, fresh } = await this._authCookiesFor(account, signal, hash)
    this._check(gen, signal)
    try {
      return await fn(cookies, fresh)
    } catch (error) {
      this._check(gen, signal)
      if (error?.code !== CODES.AUTH || (fresh && this.authCookies === cookies)) throw error
      cookies = await this._refreshLogin(account, cookies, signal)
      this._check(gen, signal)
      return fn(cookies, true)
    }
  }

  /** Reuse a concurrent refresh, or join/start one login for the rejected jar. */
  _refreshLogin(account, rejected, signal) {
    if (this.authCookies === rejected) this._forgetAuth()
    if (this.authCookies !== undefined && isFresh(this.authAt)) return this.authCookies
    return this._login(account, signal)
  }

  /** Single-flight login shared across concurrent callers (e.g. listAvailableCars + getPlanInfo). */
  _login(account, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    if (this.controller.signal.aborted) return Promise.reject(this.controller.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    const key = accountKeyOf(account)
    const gen = this.generation
    if (this.loginPending !== undefined && this.loginPendingKey === key && this.loginPendingGen === gen) {
      return raceSignal(this.loginPending, signal)
    }
    const task = this.site.login(account.base, account, this.controller.signal).then((cookies) => {
      if (this.generation === gen && this.accountKey === key) {
        this.authCookies = cookies
        this.authAt = Date.now()
      }
      return cookies
    }).finally(() => {
      if (this.loginPending === task) {
        this.loginPending = undefined
        this.loginPendingKey = undefined
        this.loginPendingGen = -1
      }
    })
    task.catch(() => {})
    this.loginPending = task
    this.loginPendingKey = key
    this.loginPendingGen = gen
    return raceSignal(task, signal)
  }

  /** Validate one shared read and reset account-bound state exactly once. */
  _syncAccount(account) {
    if (!account?.base || !account.userToken || !account.password) {
      throw new GeminiWebError('no site account is configured; enter the site address, user name and password in Settings → Gemini-Web', CODES.CONFIG)
    }
    const hash = credHash(account.password)
    const key = accountKeyOf(account, hash)
    if (this.accountKey !== undefined && this.accountKey !== key) {
      this.invalidate('account changed', undefined, { dropAuth: true })
      this.carId = undefined
      this.clearRejectedCars()
    }
    this.accountKey = key
    return { account, hash, gen: this.generation }
  }

  /** Return account.snapshot when it matches the active account and is still within SESSION_TTL_MS. */
  _validStoredSnapshot(account, hash) {
    const stored = account.snapshot
    if (this.discardStored
      || !stored
      || stored.base !== account.base
      || stored.userToken !== account.userToken
      || stored.carType !== account.carType
      || stored.credHash !== hash
      || !isFresh(stored.at)) {
      return undefined
    }
    return stored
  }

  /**
   * Obtain reusable login cookies for the current account without disturbing an
   * active session.
   * @param {object} account - configured account.
   * @param {AbortSignal | undefined} signal - cancellation signal.
   * @param {string} hash - digest from this account read.
   * @returns {Promise<{ cookies: string[], fresh: boolean }>} cookie jar and whether a fresh login was performed.
   */
  async _authCookiesFor(account, signal, hash) {
    if (this.authCookies !== undefined && isFresh(this.authAt)) {
      return { cookies: this.authCookies, fresh: false }
    }
    const stored = this._validStoredSnapshot(account, hash)
    if (stored !== undefined) {
      this.authCookies = stored.cookies
      this.authAt = stored.at
      return { cookies: stored.cookies, fresh: false }
    }
    const cookies = await this._login(account, signal)
    return { cookies, fresh: true }
  }

  /** Return cached plan when fresh for this account. */
  _cachedPlan(account) {
    return this.accountKey === accountKeyOf(account) && this.plan !== undefined && isFresh(this.planAt, PLAN_TTL_MS)
      ? this.plan
      : undefined
  }

  /** Share only overlapping reads made with the very same login and generation. */
  _readSite(method, account, cookies, signal, gen) {
    this._check(gen, signal)
    let flight = this.reads.get(method)
    if (!flight || flight.gen !== gen || flight.cookies !== cookies || flight.signal.aborted) {
      flight = share(this.controller.signal,
        async (shared) => {
          const options = method === 'getProfile' ? { tries: 2 } : undefined
          const result = await this.site[method](account.base, cookies, shared, options)
          if (method !== 'listCars') return result
          // Normalize once per shared list, before ranking, exclusions and persistence.
          return result.map(car => Number.isFinite(car?.carID) ? { ...car, carID: String(car.carID) } : car)
        },
        () => { if (this.reads.get(method) === flight) this.reads.delete(method) })
      this.reads.set(method, Object.assign(flight, { gen, cookies }))
    }
    return flight.join(signal)
  }

  /** Fetch profile with an existing cookie jar and cache it under the generation fence. */
  async _loadPlan(account, cookies, signal, gen = this.generation) {
    if (typeof this.site.getProfile !== 'function') return null
    const plan = await this._readSite('getProfile', account, cookies, signal, gen)
    this._check(gen, signal)
    if (plan !== null && this.authCookies === cookies) {
      this.plan = plan
      this.planAt = Date.now()
    }
    return plan
  }

  /** Best-effort tier lookup; falls back to last known tier on transient profile errors. */
  async _tierFor(account, cookies, signal, gen = this.generation) {
    const cached = this._cachedPlan(account)
    if (cached !== undefined) return cached.tier ?? null
    try {
      return (await this._loadPlan(account, cookies, signal, gen))?.tier ?? this.plan?.tier ?? null
    } catch {
      this._check(gen, signal)
      return this.plan?.tier ?? null
    }
  }

  /**
   * List currently usable cars for the configured account without disturbing
   * the active session or auto-switch state.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @returns {Promise<Array<{ carId: string, fiveHourRemaining: number | null, weeklyRemaining: number | null, cooldownUntil: number | null }>>}
   */
  async listAvailableCars(signal) {
    const combinedSignal = signal === undefined ? this.controller.signal : AbortSignal.any([signal, this.controller.signal])
    const context = await this._requireAccount(combinedSignal)
    const { account, gen } = context
    const [allCars, tier] = await this._withAuthRetry(context, combinedSignal, (cookies) => Promise.all([
      this._readSite('listCars', account, cookies, combinedSignal, gen),
      this._tierFor(account, cookies, combinedSignal, gen),
    ]))
    this._check(gen, combinedSignal)
    this.deadCars()
    const now = Date.now()
    const pct = (meter) => {
      if (meter == null || meter.remaining_percent == null) return null
      const n = Number(meter.remaining_percent)
      return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null
    }
    return usableCars(allCars, tier).map((car) => {
      const carId = car.carID
      const until = this.rejectedCars.get(carId)
      return {
        carId,
        fiveHourRemaining: pct(car?.usage?.five_hour),
        weeklyRemaining: pct(car?.usage?.weekly),
        cooldownUntil: typeof until === 'number' && until > now ? until : null,
      }
    })
  }

  /**
   * Fetch and cache the account's Gemini subscription plan summary.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @param {{ force?: boolean }} [options] - bypass the in-memory cache when true.
   * @returns {Promise<{ expireTime: string | null, active: boolean, isLongTerm: boolean, tier: 'Ultra' | 'Pro' | null } | null>}
   */
  async getPlanInfo(signal, { force = false } = {}) {
    const combinedSignal = signal === undefined ? this.controller.signal : AbortSignal.any([signal, this.controller.signal])
    const context = await this._requireAccount(combinedSignal)
    const { account, gen } = context
    this._check(gen, combinedSignal)
    if (typeof this.site.getProfile !== 'function') return null
    if (!force) {
      const cached = this._cachedPlan(account)
      if (cached !== undefined) return cached
    }
    return this._withAuthRetry(context, combinedSignal, (cookies) => this._loadPlan(account, cookies, combinedSignal, gen))
  }

  /**
   * Manually switch the active session to a specific car.
   *
   * Does not lock out automatic car switching on later turn failures, and leaves
   * any currently live session intact if entering the requested car fails.
   * @param {string} carId - target car id.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @returns {Promise<Snapshot>} the active session on the selected car.
   */
  async selectCar(carId, signal) {
    this._check(this.generation, signal)
    const target = typeof carId === 'string' ? carId.trim() : ''
    if (target.length === 0) throw new GeminiWebError('carId is required', CODES.CONFIG)
    const active = this.pendingGen === this.generation ? this.selection : undefined
    if (active?.target === target && !active.signal.aborted) return active.join(signal)
    if (active) active.cancel(new GeminiWebError('selection superseded', CODES.ABORTED))
    if (this.live && this.current.carId === target) {
      if (active) this.generation++
      return this.current
    }
    // Reserve the slot before the account read so ensure() sees the switch immediately.
    const gen = ++this.generation
    const selection = share(this.controller.signal, async (shared) => {
      const context = await this._requireAccount(shared, gen, true)
      return this._withAuthRetry(context, shared, (jar, fresh) =>
        this.enter(context.account, jar, target, shared, context.gen, { freshLogin: fresh }))
    }, () => {
      if (this.pending === selection.task) {
        this.pending = undefined
        this.selection = undefined
      }
    })
    this.selection = { ...selection, target }
    this.pending = selection.task
    this.pendingGen = gen
    return selection.join(signal)
  }

  /** End the old account's work, including shared logins that outlive individual callers. */
  resetAccount(reason) {
    if (this.controller.signal.aborted) return
    const previous = this.controller
    this.controller = new AbortController()
    this._clearAccount()
    previous.abort(new GeminiWebError(reason, CODES.ABORTED))
  }

  /** Cancel in-flight work permanently on plugin teardown. */
  dispose() {
    this.controller.abort(new Error('session manager disposed'))
    this._clearAccount()
  }

  /** Keep epochs monotonic and let any started snapshot write drain in order. */
  _clearAccount() {
    this.generation++
    this.current = undefined
    this.hasEntered = false
    this.pending = undefined
    this.pendingGen = -1
    this.selection = undefined
    this.accountRead = undefined
    this.queuedSnapshot = undefined
    this.reads.clear()
    this.carId = undefined
    this.accountKey = undefined
    this._forgetAuth()
    this.plan = undefined
    this.planAt = 0
    this.clearRejectedCars()
    this.loginPending = undefined
    this.loginPendingKey = undefined
    this.loginPendingGen = -1
  }

  /**
   * Build a session, or join the build already in flight.
   * @param {{ force?: boolean, signal?: AbortSignal }} [options] - build options.
   * @returns {Promise<Snapshot>} the new session.
   */
  rebuild({ force = false, signal, avoidCarIds } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    if (this.controller.signal.aborted) return Promise.reject(this.controller.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    // Join a build of the same generation only: after an invalidation the running
    // build is answering about a session that no longer exists.
    if (this.pending !== undefined && this.pendingGen === this.generation) return raceSignal(this.pending, signal)
    const gen = this.generation
    // Bind the underlying build only to the account lifecycle signal so one
    // caller aborting or timing out does not kill concurrent waiters.
    const lifecycle = this.controller.signal
    const task = raceSignal(this.build(force, lifecycle, gen, avoidCarIds), lifecycle).finally(() => {
      // Identity, not equality: a newer build may already own the slot.
      if (this.pending === task) this.pending = undefined
    })
    this.selection = undefined
    this.pending = task
    this.pendingGen = gen
    return raceSignal(task, signal)
  }

  /**
   * Establish a session.
   *
   * A persisted snapshot is adopted directly, with no network call: entering a
   * car and scraping the app shell together cost about 3.4s, and both answers
   * are already in the snapshot. A snapshot the site has since stopped
   * honouring is discovered on the first RPC, which the adapter heals by
   * dropping the session and repeating the turn once.
   * @param {boolean} [force] - skip stored snapshot adoption and log in fresh.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session.
   */
  async build(force = false, signal, gen = this.generation, avoidCarIds) {
    const context = await this._requireAccount(signal, gen, true)
    const { account, hash } = context
    gen = context.gen
    this._check(gen, signal)
    const stored = force ? undefined : this._validStoredSnapshot(account, hash)
    // The store may still be writing the newer in-memory session.
    if (stored && this.live && !avoidCarIds?.has(this.current.carId)) return this.current
    if (stored && !this.current && !avoidCarIds?.has(stored.carId)) {
      const adopted = { ...stored, epoch: ++this.sessionEpoch }
      this.current = adopted
      this.carId = adopted.carId
      this.authCookies = adopted.cookies
      this.authAt = adopted.at
      this.hasEntered = true
      this.options.log?.(`session adopted from the last run (car ${adopted.carId})`)
      return adopted
    }

    // Reuse the existing login cookie when switching cars so we avoid creating
    // redundant device logins and paying an extra login round trip. Fall back
    // to a fresh login automatically if the site reports AUTH.
    const reuse = !force && this.authCookies !== undefined && isFresh(this.authAt)
    const cookies = reuse ? this.authCookies : await this._login(account, signal)
    this._check(gen, signal)
    try {
      return await this.enterWithFallback(account, cookies, new Set(), signal, gen, avoidCarIds, !reuse)
    } catch (error) {
      // An account reset, a newer selection or cancellation always wins. Within
      // this generation a profile refresh may have superseded even a new login.
      this._check(gen, signal)
      const replaced = this.authCookies !== cookies
      const expired = error?.code === CODES.AUTH && (reuse || replaced)
      if (!expired && !(replaced && error?.code === CODES.ABORTED)) throw error
      const refreshed = await this._refreshLogin(account, cookies, signal)
      this._check(gen, signal)
      return this.enterWithFallback(account, refreshed, new Set(), signal, gen, avoidCarIds, true)
    }
  }

  /**
   * Enter the remembered car, falling back through the usable pool.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {Set<string>} rejected - cars already found unusable in this build.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session, ready for RPC calls.
   */
  async enterWithFallback(account, cookies, rejected, signal, gen = this.generation, avoidCarIds, freshLogin = false) {
    // Only evidence specific to a car warrants trying another instance. In
    // particular, an unclassified HTTP 4xx usually applies to the endpoint.
    const refuse = (carId, error) => {
      this._check(gen, signal, cookies)
      const ttl = carCooldownFor(error?.code, error?.upstreamCode, { carScoped: error?.carScoped })
      if (!ttl) throw error
      this.discardCar(carId, ttl)
      rejected.add(carId)
      this.options.log?.(`car ${carId} refused: ${error?.message ?? 'unknown'}`)
    }
    const wanted = this.carId
    // Skip cars in cooldown, already rejected in this build, or request-avoided.
    const dead = new Set([...rejected, ...this.deadCars(), ...(avoidCarIds ?? [])])
    if (wanted !== undefined && !dead.has(wanted)) {
      try {
        return await this.enter(account, cookies, wanted, signal, gen, { freshLogin })
      } catch (error) {
        refuse(wanted, error)
        dead.add(wanted)
      }
    }
    // Ranking the pool costs a round trip, so it happens only when no
    // remembered car is left — not on every session build.
    const [allCars, tier] = await Promise.all([
      this._readSite('listCars', account, cookies, signal, gen),
      this._tierFor(account, cookies, signal, gen),
    ])
    this._check(gen, signal, cookies)
    const usable = usableCars(allCars, tier)
    if (usable.length === 0) {
      throw new GeminiWebError(noUsableCarMessage(allCars, tier), CODES.QUOTA)
    }
    let candidates = usable.filter((car) => !dead.has(car.carID))
    let maxAttempts = MAX_CAR_ATTEMPTS
    if (candidates.length === 0) {
      // The site still lists these cars as usable, so a local cooldown may only order the
      // pool, never veto it: probe up to MAX_COOLDOWN_PROBES earliest-expiring cars.
      candidates = usable
        .filter((car) => !rejected.has(car.carID) && !avoidCarIds?.has(car.carID))
        .sort((a, b) => (this.rejectedCars.get(a.carID) ?? 0) - (this.rejectedCars.get(b.carID) ?? 0))
      if (candidates.length === 0) throw new GeminiWebError('every usable car was refused', CODES.UNKNOWN, { poolExhausted: true })
      maxAttempts = MAX_COOLDOWN_PROBES
      this.options.log?.(`all ${usable.length} usable cars are in local cooldown; retrying the earliest-expiring ones`)
    }
    let lastError
    for (const car of candidates.slice(0, maxAttempts)) {
      try {
        return await this.enter(account, cookies, car.carID, signal, gen, { freshLogin })
      } catch (error) {
        refuse(car.carID, error)
        lastError = error
      }
    }
    throw lastError ?? new GeminiWebError('every usable car was refused', CODES.UNKNOWN, { poolExhausted: true })
  }

  /**
   * The cars dropped as dead recently.
   *
   * The memory is short: a car that was out of quota is useful again after its
   * window resets, and a car that was merely unlucky should not be shunned for a
   * whole session.
   * @returns {Set<string>} car ids to skip.
   */
  deadCars() {
    const now = Date.now()
    for (const [carId, until] of this.rejectedCars) {
      if (until <= now) this.rejectedCars.delete(carId)
    }
    return new Set(this.rejectedCars.keys())
  }

  /**
   * Enter one car, read its page tokens, then publish and persist the session.
   * @param {object} account - the configured account.
   * @param {string[]} cookies - the cookie jar.
   * @param {string} carId - the car to enter.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @param {number} [gen] - generation captured when this build began.
   * @returns {Promise<Snapshot>} the session.
   */
  async enter(account, cookies, carId, signal, gen = this.generation, { freshLogin = false } = {}) {
    this._check(gen, signal, cookies)
    const at = this.authCookies === cookies ? this.authAt : Date.now()
    const bound = await this.site.enterCar(account.base, cookies, carId, account.carType, signal, { tries: CAR_TRIES })
    this._check(gen, signal, cookies)
    let tokens
    let all
    try {
      ({ tokens, cookies: all } = await this.site.pageTokens(account.base, bound, signal, { tries: CAR_TRIES }))
    } catch (error) {
      // After a fresh proxy login and successful enterCar, missing /app/ tokens indicate this car's Google session is dead.
      if (freshLogin && error?.code === CODES.AUTH) {
        throw new GeminiWebError(`car ${carId} has no valid Gemini session: ${error.message}`, CODES.UNKNOWN, { carScoped: true, cause: error })
      }
      throw error
    }
    this._check(gen, signal, cookies)
    if (!isFresh(at)) throw new GeminiWebError('session expired during entry', CODES.AUTH)
    /** @type {Snapshot} */
    const snapshot = {
      base: account.base,
      userToken: account.userToken,
      carType: account.carType,
      credHash: credHash(account.password),
      carId,
      cookies: all,
      tokens,
      at,
      epoch: ++this.sessionEpoch,
    }
    const wasEntered = this.hasEntered
    this.current = snapshot
    this.carId = carId
    this.hasEntered = true
    this.discardStored = false
    this.rejectedCars.delete(carId)
    // Any re-entry after the initial session invalidates upstream conversation
    // spaces (even on the same car), so threads must be cleared and replayed.
    if (wasEntered) this.options.onRebuild?.()
    void this._persist(snapshot)
    return snapshot
  }

  /**
   * Refresh in the background, before the TTL runs out mid-turn.
   *
   * Only between turns: a login can invalidate the car a running turn uses.
   * @param {boolean} idle - whether no turn is in flight.
   */
  warm(idle) {
    if (!idle || this.current === undefined || (this.pending && this.pendingGen === this.generation)) return
    // Two thirds of the TTL: early enough that no turn pays for the rebuild.
    if (Date.now() - this.current.at < SESSION_TTL_MS * 0.66) return
    void this.rebuild({ force: true }).catch((error) => this.options.log?.(`background refresh failed: ${error?.message ?? 'unknown'}`))
  }
}

export { SESSION_TTL_MS }

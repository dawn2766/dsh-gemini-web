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
import { CODES, GeminiWebError } from './failure.mjs'
import { carTier, CODE_ACCOUNT_UNAVAILABLE, defaultSiteClient, usableCars } from './site.mjs'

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
 * How long a transiently rate-limited or timed-out car stays out of the running.
 *
 * Short enough that a healthy car that briefly returned HTTP 429, upstream 1155,
 * or a timeout is eligible again soon without poisoning the pool.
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
    const ct = carTier(car)
    if (ct === 'ultra' && tier !== 'Ultra') { ultra++; continue }
    if (ct === 'free' && (tier === 'Pro' || tier === 'Ultra')) { free++; continue }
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

/**
 * Wait on a shared promise while letting an individual caller cancel without
 * aborting the underlying single-flight build for other waiters.
 * @template T
 * @param {Promise<T>} promise - the shared task.
 * @param {AbortSignal | undefined} signal - caller cancellation signal.
 * @returns {Promise<T>}
 */
function raceSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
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
    /** Lifecycle abort controller cancelled on dispose(). */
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
    return this.current !== undefined && Date.now() - this.current.at < SESSION_TTL_MS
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
    // Join an in-flight rebuild (e.g. background warm()) so a new turn does not
    // use a session that is about to be replaced mid-flight.
    if (this.pending !== undefined && this.pendingGen === this.generation) return raceSignal(this.pending, signal)
    if (this.live) return /** @type {Snapshot} */ (this.current)
    return this.rebuild({ signal })
  }

  /**
   * Drop the held session so the next call rebuilds.
   * @param {string} reason - why, for the log.
   * @param {Snapshot} [expectedSession] - when supplied, only drop if this exact session is still active.
   */
  invalidate(reason, expectedSession, { dropAuth = false } = {}) {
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
    this.current = undefined
    if (dropAuth) {
      this.authCookies = undefined
      this.authAt = 0
      this.plan = undefined
      this.planAt = 0
    }
    // An in-flight build is left to finish: its commit is fenced by generation,
    // and clearing the single-flight slot here would start a second login beside
    // the one already running.
    this.generation++
    return true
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
    if (carId === undefined || !(ttlMs > 0)) return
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
    if (!carId) return 0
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

  /** Merge refreshed response cookies into the active session if carId still owns it. */
  updateCookies(carId, cookies) {
    if (!carId || !Array.isArray(cookies) || cookies.length === 0) return
    if (this.current?.carId !== carId) return
    this.current = { ...this.current, cookies }
    void this.options.writeSnapshot(this.current).catch(() => {})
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
    if (this.controller.signal.aborted || snapshot === undefined || this.current !== undefined) return false
    if (this.accountKey !== undefined && typeof snapshot.credHash === 'string') {
      const snapKey = [snapshot.base, snapshot.userToken, snapshot.credHash, snapshot.carType].join('\u0000')
      if (snapKey !== this.accountKey) return false
    }
    if (typeof snapshot.at === 'number' && Date.now() - snapshot.at >= SESSION_TTL_MS) return false
    this.current = snapshot
    this.carId = snapshot.carId
    this.discardStored = false
    if (snapshot.carId !== undefined) this.rejectedCars.delete(snapshot.carId)
    return true
  }

  /** Read and validate that a complete account is configured. */
  async _requireAccount() {
    const account = await this.options.readAccount()
    if (account === undefined
      || account.base.length === 0
      || account.userToken.length === 0
      || account.password.length === 0) {
      throw new GeminiWebError('no site account is configured; enter the site address, user name and password in Settings → Gemini-Web', CODES.CONFIG)
    }
    return account
  }

  /** Run an authenticated site call, retrying once via single-flight login on AUTH failure. */
  async _withAuthRetry(account, signal, fn) {
    let { cookies, fresh } = await this._authCookiesFor(account, signal)
    try {
      return await fn(cookies, fresh)
    } catch (error) {
      if (fresh || error?.code !== CODES.AUTH || signal?.aborted) throw error
      if (this.authCookies === cookies) {
        this.authCookies = undefined
        this.authAt = 0
      }
      if (this.authCookies !== undefined && Date.now() - this.authAt < SESSION_TTL_MS) {
        cookies = this.authCookies
      } else {
        cookies = await this._login(account, signal)
      }
      return fn(cookies, true)
    }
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

  /** Reset cached state when the configured account changes and return its key + password hash. */
  _syncAccount(account) {
    const hash = credHash(account.password)
    const key = accountKeyOf(account, hash)
    if (this.accountKey !== undefined && this.accountKey !== key) {
      this.current = undefined
      this.carId = undefined
      this.authCookies = undefined
      this.authAt = 0
      this.plan = undefined
      this.planAt = 0
      this.discardStored = true
      this.rejectedCars.clear()
      this.generation++
    }
    this.accountKey = key
    return { hash, key }
  }

  /** Return account.snapshot when it matches the active account and is still within SESSION_TTL_MS. */
  _validStoredSnapshot(account, hash) {
    const stored = account.snapshot
    if (this.discardStored
      || stored === undefined
      || stored.base !== account.base
      || stored.userToken !== account.userToken
      || stored.carType !== account.carType
      || stored.credHash !== hash
      || Date.now() - stored.at >= SESSION_TTL_MS) {
      return undefined
    }
    return stored
  }

  /**
   * Obtain reusable login cookies for the current account without disturbing an
   * active session.
   * @param {object} account - configured account.
   * @param {AbortSignal} [signal] - cancellation signal.
   * @returns {Promise<{ cookies: string[], fresh: boolean }>} cookie jar and whether a fresh login was performed.
   */
  async _authCookiesFor(account, signal) {
    const { hash } = this._syncAccount(account)
    if (this.authCookies !== undefined && Date.now() - this.authAt < SESSION_TTL_MS) {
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

  /**
   * List currently usable cars for the configured account without disturbing
   * the active session or auto-switch state.
   * @param {AbortSignal} [signal] - optional cancellation signal.
   * @returns {Promise<Array<{ carId: string, fiveHourRemaining: number | null, weeklyRemaining: number | null, cooldownUntil: number | null }>>}
   */
  /**
   * Best-effort subscription tier lookup using an existing cookie jar.
   * Returns cached `this.plan.tier` immediately when fresh; otherwise fetches
   * `/frontend-api/getme` without blocking car selection on profile errors.
   */
  async _tierFor(account, cookies, signal, gen = this.generation) {
    const key = accountKeyOf(account)
    if (this.accountKey === key && this.plan !== undefined && Date.now() - this.planAt < PLAN_TTL_MS) {
      return this.plan.tier ?? null
    }
    if (typeof this.site.getProfile !== 'function') return this.plan?.tier ?? null
    try {
      const plan = await this.site.getProfile(account.base, cookies, signal, { tries: 2 })
      if (plan !== null && !this.controller.signal.aborted && this.generation === gen && this.accountKey === key) {
        this.plan = plan
        this.planAt = Date.now()
      }
      return plan?.tier ?? this.plan?.tier ?? null
    } catch {
      return this.plan?.tier ?? null
    }
  }

  async listAvailableCars(signal) {
    const account = await this._requireAccount()
    const combinedSignal = signal === undefined ? this.controller.signal : AbortSignal.any([signal, this.controller.signal])
    const [allCars, tier] = await this._withAuthRetry(account, combinedSignal, (cookies) => Promise.all([
      this.site.listCars(account.base, cookies, combinedSignal),
      this._tierFor(account, cookies, combinedSignal),
    ]))
    this.deadCars()
    const now = Date.now()
    const pct = (meter) => {
      if (meter == null || meter.remaining_percent == null) return null
      const n = Number(meter.remaining_percent)
      return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null
    }
    return usableCars(allCars, tier).map((car) => {
      const carId = String(car.carID)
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
    const account = await this._requireAccount()
    if (typeof this.site.getProfile !== 'function') return null
    const key = accountKeyOf(account)
    if (!force && this.accountKey === key && this.plan !== undefined && Date.now() - this.planAt < PLAN_TTL_MS) {
      return this.plan
    }
    const gen = this.generation
    const combinedSignal = signal === undefined ? this.controller.signal : AbortSignal.any([signal, this.controller.signal])
    const plan = await this._withAuthRetry(account, combinedSignal, (cookies) => this.site.getProfile(account.base, cookies, combinedSignal, { tries: 2 }))
    if (plan !== null && !this.controller.signal.aborted && this.generation === gen && this.accountKey === key) {
      this.plan = plan
      this.planAt = Date.now()
    }
    return plan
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
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    const target = typeof carId === 'string' ? carId.trim() : ''
    if (target.length === 0) throw new GeminiWebError('carId is required', CODES.CONFIG)
    if (this.live && this.current?.carId === target) return /** @type {Snapshot} */ (this.current)
    const account = await this._requireAccount()
    // Advance generation so an in-flight background rebuild cannot overwrite this explicit selection.
    const gen = ++this.generation
    const combinedSignal = signal === undefined ? this.controller.signal : AbortSignal.any([signal, this.controller.signal])
    const enterTarget = (jar, fresh) => this.enter(account, jar, target, combinedSignal, gen, { freshLogin: fresh })
    const task = this._withAuthRetry(account, combinedSignal, enterTarget).finally(() => {
      if (this.pending === task) this.pending = undefined
    })
    this.pending = task
    this.pendingGen = gen
    return task
  }

  /**
   * Cancel in-flight builds and clear held session state on plugin teardown.
   */
  dispose() {
    this.controller.abort(new Error('session manager disposed'))
    this.generation++
    this.current = undefined
    this.pending = undefined
    this.carId = undefined
    this.accountKey = undefined
    this.authCookies = undefined
    this.authAt = 0
    this.plan = undefined
    this.planAt = 0
    this.rejectedCars.clear()
    this.serverErrors.clear()
    this.loginPending = undefined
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
    // Bind the underlying build only to the manager lifecycle signal so one
    // caller aborting or timing out does not kill concurrent waiters.
    const task = this.build(force, this.controller.signal, gen, avoidCarIds).finally(() => {
      // Identity, not equality: a newer build may already own the slot.
      if (this.pending === task) this.pending = undefined
    })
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
    const account = await this._requireAccount()
    const { hash } = this._syncAccount(account)
    const stored = force ? undefined : this._validStoredSnapshot(account, hash)
    if (stored !== undefined && !avoidCarIds?.has(stored.carId)) {
      const adopted = { ...stored, epoch: ++this.sessionEpoch }
      if (gen === this.generation) {
        this.current = adopted
        this.carId = adopted.carId
        this.authCookies = adopted.cookies
        this.authAt = adopted.at
        this.hasEntered = true
      }
      this.options.log?.(`session adopted from the last run (car ${adopted.carId})`)
      return adopted
    }

    // Reuse the existing login cookie when switching cars so we avoid creating
    // redundant device logins and paying an extra login round trip. Fall back
    // to a fresh login automatically if the site reports AUTH.
    const rejected = new Set()
    if (!force && this.authCookies !== undefined && Date.now() - this.authAt < SESSION_TTL_MS) {
      try {
        return await this.enterWithFallback(account, this.authCookies, rejected, signal, gen, avoidCarIds, false)
      } catch (error) {
        if (error?.code !== CODES.AUTH || signal?.aborted) throw error
        this.authCookies = undefined
        this.authAt = 0
        rejected.clear()
        this.options.log?.('held login cookie expired; logging in again')
      }
    }

    // Nothing usable persisted (or forced refresh / expired login): one login, then a car.
    const loginCookies = await this._login(account, signal)
    return this.enterWithFallback(account, loginCookies, rejected, signal, gen, avoidCarIds, true)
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
    // Platform-level failures (abort, auth, transport, timeout, non-carScoped 5xx/server)
    // must stop immediately rather than cycling through and cooling down healthy cars.
    const shouldStop = (error) => Boolean(signal?.aborted)
      || error?.code === CODES.AUTH
      || error?.code === CODES.TRANSPORT
      || error?.code === CODES.TIMEOUT
      || (error?.code === CODES.SERVER && error?.carScoped !== true && error?.upstreamCode !== CODE_ACCOUNT_UNAVAILABLE)
    const wanted = this.carId
    // Skip cars in cooldown, already rejected in this build, or request-avoided.
    const dead = new Set([...rejected, ...this.deadCars(), ...(avoidCarIds ?? [])])
    if (wanted !== undefined && !dead.has(wanted)) {
      try {
        return await this.enter(account, cookies, wanted, signal, gen, { freshLogin })
      } catch (error) {
        if (shouldStop(error)) throw error
        const ttl = carCooldownFor(error?.code, error?.upstreamCode, { carScoped: error?.carScoped })
        if (ttl > 0) this.discardCar(wanted, ttl)
        dead.add(wanted)
        rejected.add(wanted)
        this.options.log?.(`car ${wanted} refused: ${error?.message ?? 'unknown'}`)
      }
    }
    // Ranking the pool costs a round trip, so it happens only when no
    // remembered car is left — not on every session build.
    const [allCars, tier] = await Promise.all([
      this.site.listCars(account.base, cookies, signal),
      this._tierFor(account, cookies, signal, gen),
    ])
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
      if (candidates.length === 0) throw new GeminiWebError('every usable car was refused', CODES.SERVER, { poolExhausted: true })
      maxAttempts = MAX_COOLDOWN_PROBES
      this.options.log?.(`all ${usable.length} usable cars are in local cooldown; retrying the earliest-expiring ones`)
    }
    let lastError
    for (const car of candidates.slice(0, maxAttempts)) {
      try {
        return await this.enter(account, cookies, car.carID, signal, gen, { freshLogin })
      } catch (error) {
        lastError = error
        if (shouldStop(error)) throw error
        const ttl = carCooldownFor(error?.code, error?.upstreamCode, { carScoped: error?.carScoped })
        if (ttl > 0) this.discardCar(car.carID, ttl)
        rejected.add(car.carID)
        this.options.log?.(`car ${car.carID} refused: ${error?.message ?? 'unknown'}`)
      }
    }
    throw lastError ?? new GeminiWebError('every usable car was refused', CODES.SERVER, { poolExhausted: true })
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
    const bound = await this.site.enterCar(account.base, cookies, carId, account.carType, signal, { tries: CAR_TRIES })
    let tokens
    let all
    try {
      ({ tokens, cookies: all } = await this.site.pageTokens(account.base, bound, signal, { tries: CAR_TRIES }))
    } catch (error) {
      // After a fresh proxy login and successful enterCar, missing /app/ tokens indicate this car's Google session is dead.
      if (freshLogin && error?.code === CODES.AUTH) {
        throw new GeminiWebError(`car ${carId} has no valid Gemini session: ${error.message}`, CODES.SERVER, { carScoped: true, cause: error })
      }
      throw error
    }
    /** @type {Snapshot} */
    const snapshot = {
      base: account.base,
      userToken: account.userToken,
      carType: account.carType,
      credHash: credHash(account.password),
      carId,
      cookies: all,
      tokens,
      at: this.authAt > 0 ? this.authAt : Date.now(),
      epoch: ++this.sessionEpoch,
    }
    if (gen !== this.generation) return snapshot
    const wasEntered = this.hasEntered
    this.current = snapshot
    this.carId = carId
    this.hasEntered = true
    this.discardStored = false
    this.rejectedCars.delete(carId)
    // Any re-entry after the initial session invalidates upstream conversation
    // spaces (even on the same car), so threads must be cleared and replayed.
    if (wasEntered) this.options.onRebuild?.()
    void this.options.writeSnapshot(snapshot).catch((error) => {
      this.options.log?.(`could not persist the session: ${error?.message ?? 'unknown'}`)
    })
    return snapshot
  }

  /**
   * Refresh in the background, before the TTL runs out mid-turn.
   *
   * Only between turns: a login can invalidate the car a running turn uses.
   * @param {boolean} idle - whether no turn is in flight.
   */
  warm(idle) {
    if (!idle || this.pending !== undefined || this.current === undefined) return
    // Two thirds of the TTL: early enough that no turn pays for the rebuild.
    if (Date.now() - this.current.at < SESSION_TTL_MS * 0.66) return
    void this.rebuild({ force: true }).catch((error) => this.options.log?.(`background refresh failed: ${error?.message ?? 'unknown'}`))
  }
}

export { SESSION_TTL_MS }

/**
 * Host half of the Gemini-Web bundle.
 *
 * It owns four things:
 *   1. the per-machine account document — site address, user name, password,
 *      and the session minted from them — in the Harness credential store;
 *   2. one same-origin `webServer` route the Settings page calls;
 *   3. the site session itself, built once and reused until it expires;
 *   4. the `gemini-web` LLM route, which sends requests directly from the
 *      DSH process to the configured site.
 *
 * The account is machine state, not plugin state: it is one credential record,
 * so it is never written into this package, the profile, or a shipped file.
 * Installing the bundle from GitHub therefore provisions nothing secret.
 *
 * @module dsh-gemini-web
 */

import { GeminiWebAdapter, modelLimits } from './src/adapter.mjs'
import { raceSignal } from './src/failure.mjs'
import { isAttachableMediaType, MAX_UPLOAD_FILE_BYTES, mediaTypeForFilename, readLocalMediaFile } from './src/media.mjs'
import { credHash, SessionManager } from './src/session.mjs'
import { defaultSiteClient } from './src/site.mjs'

export const name = 'dsh-gemini-web'
// `attachments` is here because the image path reads through it: without it the
// adapter's `ctx.get('attachments')` stays undefined and every image is silently
// dropped before it reaches the site.
export const inject = ['llm', 'credentials', 'attachments']

/** The provider route this bundle owns. */
const PROVIDER = 'gemini-web'

/** Route the Settings page calls. */
const ROUTE = '/__dsh-gemini-web/api'

/** Credential-record scope; the plugin's own registered name. */
const SCOPE = 'dsh-gemini-web'

/** Record id holding the account document. */
const RECORD_ID = 'account'

/** Largest request body this route buffers, in bytes. */
const BODY_LIMIT = 16 * 1024

/** How long a request body may take to arrive before it is refused. */
const BODY_TIMEOUT_MS = 10_000

/**
 * Deadline for a login the Settings page waits on.
 *
 * Shorter than the 65 s the page waits, so the Host returns a structured
 * `login-failed` message before the browser times out the request.
 */
const LOGIN_DEADLINE_MS = 55_000

/**
 * Site address when the account names none — that is, not configured yet.
 *
 * The address is per-machine configuration the user supplies in Settings, not
 * something this package ships with: a bundle installed from GitHub carries no
 * endpoint of its own.
 */
const DEFAULT_BASE = ''

/** The site's car family for this product. */
const DEFAULT_CAR_TYPE = 'gemini'

/**
 * Read a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} request - the request.
 * @param {AbortSignal} signal - plugin lifetime.
 * @returns {Promise<Record<string, unknown>>} the parsed object.
 */
function readJsonBody(request, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const timer = setTimeout(() => fail(Object.assign(new Error('body-timeout'), { code: 'body-timeout' })), BODY_TIMEOUT_MS)
    const settle = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onDispose)
      chunks.length = 0
      callback(value)
    }
    const fail = (error) => settle(reject, error)
    const onDispose = () => fail(signal.reason)
    signal.addEventListener('abort', onDispose, { once: true })
    request.on('data', (chunk) => {
      if (settled) return
      if (typeof chunk === 'string') chunk = Buffer.from(chunk)
      size += chunk.length
      if (size > BODY_LIMIT) {
        // Drain the rest so an oversized upload cannot hold this connection open.
        request.resume()
        fail(Object.assign(new Error('body-too-large'), { code: 'body-too-large' }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim().length === 0) {
        settle(resolve, {})
        return
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        fail(Object.assign(new Error('bad-json'), { code: 'bad-json' }))
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(Object.assign(new Error('bad-json'), { code: 'bad-json' }))
        return
      }
      settle(resolve, parsed)
    })
    request.on('error', fail)
    request.on('aborted', () => fail(Object.assign(new Error('aborted'), { code: 'aborted' })))
  })
}

/**
 * Write one JSON response.
 *
 * A long `save` can outlive the page that asked for it, so a client that has
 * already gone is not an error worth writing to.
 * @param {import('node:http').ServerResponse} response - the response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON payload.
 */
function respond(response, status, body) {
  if (response.writableEnded === true || response.destroyed === true) return
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

/**
 * The credential seam, when this Host has one, read live.
 *
 * Cordis returns `undefined` from `ctx.get()` until the provider fibre is
 * active, so this is resolved per call rather than captured at apply time.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {any} the credential service, or undefined.
 */
function credentialsOf(ctx) {
  let found
  try {
    found = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  } catch {
    return undefined
  }
  if (found === null || typeof found !== 'object') return undefined
  if (typeof found.readRecord !== 'function' || typeof found.modifyRecord !== 'function') return undefined
  return found
}

/**
 * Build one record's key, tolerating a seam without the brand helper.
 * @param {any} seam - the credential service.
 * @param {string} id - record id within this plugin's scope.
 * @returns {unknown} the key.
 */
function recordKeyFor(seam, id) {
  return typeof seam?.credentialKey === 'function' ? seam.credentialKey(SCOPE, id) : `${SCOPE}/${id}`
}

/** Parse a positive safe integer from a number or digit-only string. */
function parsePositiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

/** Recover partial defaults and older records. Explicit edits are validated separately. */
function readLimits(fields, defaults) {
  return modelLimits({
    contextWindow: parsePositiveInt(fields?.contextWindow),
    maxTokens: parsePositiveInt(fields?.maxTokens),
  }, defaults)
}

/**
 * Coerce a stored record into the account document, dropping anything unknown.
 *
 * Only the fields this build models survive, so a record written by an older
 * or newer build cannot leak a field into the page or into a write.
 * @param {unknown} record - the stored record, or undefined.
 * @param {{ contextWindow: number, maxTokens: number }} [defaults] - default window limits.
 * @returns {{ base: string, userToken: string, password: string, carType: string, language: string, contextWindow: number, maxTokens: number, snapshot?: object }} the document.
 */
function readDocument(record, defaults) {
  const value = record?.kind === 'grant' ? record.payload : undefined
  const payload = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const text = (value, fallback) => (typeof value === 'string' && value.length > 0 ? value : fallback)
  return {
    base: typeof payload.base === 'string' ? payload.base.replace(/\/+$/, '') : DEFAULT_BASE,
    userToken: typeof payload.userToken === 'string' ? payload.userToken : '',
    password: typeof payload.password === 'string' ? payload.password : '',
    carType: text(payload.carType, DEFAULT_CAR_TYPE),
    language: text(payload.language, 'zh-CN'),
    ...readLimits(payload, defaults),
    ...isSnapshot(payload.snapshot) ? { snapshot: payload.snapshot } : {},
  }
}

/**
 * Validate a stored session snapshot, which is opaque to the page.
 * @param {unknown} value - a candidate snapshot.
 * @returns {boolean} whether it carries everything a session needs.
 */
function isSnapshot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const snapshot = /** @type {any} */ (value)
  return typeof snapshot.base === 'string'
    && typeof snapshot.carId === 'string'
    && typeof snapshot.userToken === 'string'
    && typeof snapshot.at === 'number'
    && Array.isArray(snapshot.cookies)
    && snapshot.cookies.every((cookie) => typeof cookie === 'string')
    && snapshot.tokens !== null
    && typeof snapshot.tokens === 'object'
    && typeof snapshot.tokens.at === 'string'
    && typeof snapshot.tokens.fsid === 'string'
    && typeof snapshot.tokens.bl === 'string'
}

/**
 * Whether a snapshot still describes exactly this account.
 *
 * The password is compared through its digest, because a stored session built
 * with a password that has since been changed is another login, not this one.
 * @param {any} snapshot - the candidate snapshot.
 * @param {ReturnType<typeof readDocument>} document - the configured account.
 * @returns {boolean} whether the snapshot belongs to this account.
 */
function snapshotMatches(snapshot, document) {
  return snapshot !== undefined
    && snapshot.base === document.base
    && snapshot.userToken === document.userToken
    && snapshot.carType === document.carType
    && snapshot.credHash === credHash(document.password)
}

/**
 * The browser-safe view: what the page may know about this machine's account.
 *
 * The password never crosses this boundary. The user name is returned only so
 * the page can show which account is configured without the user retyping it.
 * @param {ReturnType<typeof readDocument>} document - the stored document.
 * @param {{ live: boolean, car?: string, since?: number, expires?: number }} session - the live session state.
 * @returns {Record<string, unknown>} the redacted state.
 */
function publicState(document, session, plan) {
  return {
    base: document.base,
    userToken: document.userToken,
    hasPassword: document.password.length > 0,
    configured: document.base.length > 0 && document.userToken.length > 0 && document.password.length > 0,
    carType: document.carType,
    contextWindow: document.contextWindow,
    maxTokens: document.maxTokens,
    session,
    ...plan === undefined ? {} : { plan },
  }
}

/** Validate and apply window limits without touching account credentials or session. */
function normalizeLimits(input, current) {
  const hasWindow = input?.contextWindow !== undefined
  const hasMax = input?.maxTokens !== undefined
  const contextWindow = hasWindow ? parsePositiveInt(input.contextWindow) : current.contextWindow
  if (contextWindow === undefined || contextWindow < 2) return { error: 'context-window-invalid', field: 'contextWindow' }
  const maxTokens = hasMax ? parsePositiveInt(input.maxTokens) : current.maxTokens
  if (maxTokens === undefined) return { error: 'max-tokens-invalid', field: 'maxTokens' }
  if (maxTokens >= contextWindow) return { error: 'max-tokens-exceeds-window', field: 'maxTokens' }
  return { document: { ...current, contextWindow, maxTokens } }
}

/**
 * Normalize submitted settings. Only the saved origin can reuse a blank password.
 * @param {Record<string, unknown>} input - submitted fields.
 * @param {ReturnType<typeof readDocument>} current - the stored document.
 * @returns {{ document?: ReturnType<typeof readDocument>, error?: string, field?: string }} the outcome.
 */
function normalizeAccount(input, current) {
  const userToken = typeof input?.userToken === 'string' ? input.userToken.trim() : current.userToken
  const base = typeof input?.base === 'string' ? input.base.trim() : current.base
  // The address has no built-in default: this package ships no endpoint, so an
  // account with no address is an account that has not been configured.
  if (base.length === 0) return { error: 'base-required', field: 'base' }
  if (userToken.length === 0) return { error: 'user-token-required', field: 'userToken' }
  let url
  try {
    url = new URL(base)
  } catch {
    return { error: 'base-invalid', field: 'base' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'base-invalid', field: 'base' }
  // A path, query, fragment, or embedded credentials would be parsed away by the
  // site client, which only ever builds `${origin}/...` URLs. Store the origin.
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return { error: 'base-invalid', field: 'base' }
  }
  const origin = url.origin
  const password = typeof input?.password === 'string' && input.password.length > 0
    ? input.password : origin === current.base ? current.password : ''
  if (!password) return { error: 'password-required', field: 'password' }
  const limits = normalizeLimits(input, current)
  if (limits.error !== undefined) return limits
  // A changed account or origin invalidates the held session: it belongs to the
  // previous login, and reusing it would answer as the wrong user.
  const sameAccount = origin === current.base && userToken === current.userToken && password === current.password
  return {
    document: {
      base: origin,
      userToken,
      password,
      carType: current.carType,
      // Not user-facing: it only picks the site's own UI language for the RPC.
      language: current.language,
      contextWindow: limits.document.contextWindow,
      maxTokens: limits.document.maxTokens,
      ...sameAccount && current.snapshot !== undefined ? { snapshot: current.snapshot } : {},
    },
  }
}

/**
 * Register the route and the provider adapter.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 */
export function apply(ctx, config) {
  const defaults = readLimits(config)
  const log = (message) => ctx.logger?.warn?.(`[dsh-gemini-web] ${message}`)
  let warnedNoCredentials = false
  /** Cancels this plugin's in-flight network work when the fibre is disposed. */
  const lifecycle = new AbortController()
  /** Settings requests and attachment reads belong to one saved account. */
  let accountCalls = new AbortController()
  /** @type {GeminiWebAdapter | undefined} */
  let adapter

  /** Cached document: the session manager reads it on nearly every turn. */
  let cached
  let cacheVersion = 0
  const readAccount = async () => {
    if (lifecycle.signal.aborted) return undefined
    if (cached !== undefined) return cached
    const seam = credentialsOf(ctx)
    if (seam === undefined) return undefined
    // Share cold reads. If a write or disposal won the race, even callers that
    // were already waiting must see the replacement, not the old record.
    const pending = Promise.resolve(seam.readRecord(recordKeyFor(seam, RECORD_ID))).then((record) => {
      if (cached !== pending) return readAccount()
      cached = readDocument(record, defaults)
      return cached
    })
    cached = pending
    try {
      return await pending
    } catch (error) {
      if (cached === pending) cached = undefined
      throw error
    }
  }

  /** Apply one mutation inside the seam's exclusive write path. */
  const updateAccount = async (mutate) => {
    lifecycle.signal.throwIfAborted()
    const seam = credentialsOf(ctx)
    if (seam === undefined) throw Object.assign(new Error('no credential store'), { code: 'no-credentials' })
    ++cacheVersion
    cached = undefined
    let appliedVersion = -1
    const next = await seam.modifyRecord(recordKeyFor(seam, RECORD_ID), async (record) => {
      // The store may have queued this callback behind another writer.
      if (lifecycle.signal.aborted) return undefined
      appliedVersion = ++cacheVersion
      const document = mutate(readDocument(record, defaults))
      if (document === undefined) return undefined
      return { kind: 'grant', payload: document }
    })
    lifecycle.signal.throwIfAborted()
    const resolved = next === undefined ? undefined : readDocument(next, defaults)
    if (appliedVersion === cacheVersion) cached = resolved
    return resolved
  }

  const sessions = new SessionManager({
    site: defaultSiteClient,
    readAccount: async () => {
      const document = await readAccount()
      if (document === undefined) return undefined
      return {
        base: document.base,
        userToken: document.userToken,
        password: document.password,
        carType: document.carType,
        language: document.language,
        ...document.snapshot === undefined ? {} : { snapshot: document.snapshot },
      }
    },
    writeSnapshot: async (snapshot) => {
      await updateAccount((current) => sessions.current === snapshot && snapshotMatches(snapshot, current) ? { ...current, snapshot } : undefined)
    },
    onRebuild: () => {
      // A rebuilt session means a new upstream conversation space: every thread
      // minted under the old one is unreachable.
      adapter?.clearThreads()
      log('session rebuilt; upstream conversations will be replayed as text')
    },
    log,
  })

  /** Resolve an image attachment to bytes the site can be given. */
  const readImage = async (ref, signal = accountCalls.signal) => {
    signal.throwIfAborted()
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.readImage !== 'function') {
      // A silent skip here used to surface as "the model cannot see images",
      // which sent the search in the wrong direction; name the real cause.
      log('no attachment store is mounted, so an image was dropped from the request')
      return undefined
    }
    try {
      const stored = await raceSignal(attachments.readImage(ref, signal), signal)
      signal.throwIfAborted()
      // The store answers `{ ref, data }`; the media type lives on the nested ref.
      // Reading it off the top level yielded undefined, which the upload then sent
      // as the MIME type, so the site refused the image and the model saw nothing.
      const mediaType = stored.ref?.mediaType ?? stored.mediaType
      if (typeof mediaType !== 'string') {
        log('image attachment carried no media type, so it was dropped from the request')
        return undefined
      }
      return { data: stored.data, mediaType }
    } catch (error) {
      signal.throwIfAborted()
      log(`could not read image attachment: ${error?.message ?? 'unknown'}`)
      return undefined
    }
  }

  /** Host paths support local deduplication. Model-visible hints need the tool filesystem's mapping. */
  const attachmentHostPath = (method) => (ref) => {
    try {
      const hostPath = ctx.get('attachments')?.[method]?.(ref)
      return typeof hostPath === 'string' && hostPath.length > 0 ? hostPath : undefined
    } catch {
      return undefined
    }
  }
  const mapHostPath = (path) => {
    try {
      return ctx.get('fs')?.processPathFromHostPath?.(path)
    } catch {
      return undefined
    }
  }

  /** Resolve a verbatim file attachment to bytes when it is an uploadable media/PDF type. */
  const readFile = async (ref, signal = accountCalls.signal) => {
    signal.throwIfAborted()
    const attachments = ctx.get('attachments')
    if (attachments === undefined) return undefined
    const refType = typeof ref?.mediaType === 'string' ? ref.mediaType : undefined
    const mediaType = mediaTypeForFilename(ref?.name) ?? (isAttachableMediaType(refType) || refType?.startsWith('image/') ? refType : undefined)
    if (mediaType === undefined) return undefined
    try {
      const hostPath = typeof attachments.fileHostPath === 'function' ? attachments.fileHostPath(ref) : undefined
      if (typeof hostPath === 'string' && hostPath.length > 0) {
        return await readLocalMediaFile({ path: hostPath, name: ref.name, mediaType }, signal, log)
      }
      if (typeof attachments.readFileStream === 'function') {
        if (typeof ref?.bytes === 'number' && ref.bytes > MAX_UPLOAD_FILE_BYTES) {
          log(`skipping upload of ${ref.name}: exceeds ${MAX_UPLOAD_FILE_BYTES}-byte limit`)
          return undefined
        }
        const chunks = []
        let total = 0
        const source = attachments.readFileStream(ref, signal)
        // DSH accepts a signal. Also stop a legacy Node stream blocked on its
        // next chunk, where checking only inside the loop would be too late.
        const stop = () => source.destroy?.()
        signal.addEventListener('abort', stop, { once: true })
        try {
          for await (const chunk of source) {
            signal.throwIfAborted()
            total += chunk.byteLength
            if (total > MAX_UPLOAD_FILE_BYTES) {
              log(`skipping upload of ${ref.name}: exceeds ${MAX_UPLOAD_FILE_BYTES}-byte limit`)
              return undefined
            }
            chunks.push(chunk)
          }
        } finally {
          signal.removeEventListener('abort', stop)
        }
        signal.throwIfAborted()
        if (total === 0) return undefined
        const buf = Buffer.concat(chunks, total)
        return { data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mediaType, name: ref.name }
      }
    } catch (error) {
      signal.throwIfAborted()
      log(`could not read file attachment: ${error?.message ?? 'unknown'}`)
    }
    return undefined
  }

  // DSH projects file blocks to paths in its execution environment. A file
  // with the same name on the Harness host might have different contents.
  const readWorkspaceFile = async (ref, signal) => {
    const fs = ctx.get('fs')
    if (!fs?.resolve || !fs.readBytes) return readLocalMediaFile(ref, signal, log)
    const target = await fs.resolve(ref.path, { signal })
    signal.throwIfAborted()
    const data = await fs.readBytes(target, signal, MAX_UPLOAD_FILE_BYTES)
    signal.throwIfAborted()
    if (!data.byteLength) throw new Error('file is empty')
    return { ...ref, data }
  }

  adapter = new GeminiWebAdapter({
    site: defaultSiteClient,
    sessions,
    readAccount,
    readImage,
    readFile,
    readLocalFile: readWorkspaceFile,
    workspaceFs: () => ctx.get('fs'),
    imageHostPath: attachmentHostPath('imageHostPath'),
    fileHostPath: attachmentHostPath('fileHostPath'),
    mapHostPath,
    log,
  })
  // The selector reads this route directly. The generic Settings → Models form
  // cannot edit this account, so it needs no registerConfigurableProviders entry.
  ctx.effect(
    () => ctx.llm.registerAdapter([PROVIDER], /** @type {GeminiWebAdapter} */ (adapter)),
    'dsh-gemini-web: llm route',
  )
  ctx.effect(() => () => {
    // Nothing this plugin started may outlive it: a half-finished login would
    // otherwise write a snapshot for an unloaded plugin, and a held session would
    // keep its cookies in memory.
    lifecycle.abort(new Error('plugin disposed'))
    accountCalls.abort(lifecycle.signal.reason)
    sessions.dispose()
    adapter?.clearAccountState()
    cacheVersion++
    cached = undefined
  }, 'dsh-gemini-web: lifecycle')

  const view = (document) => publicState(document, sessions.status(), sessions.planStatus())

  // A catalog listener failure cannot undo a committed settings change.
  const notifyModels = async () => {
    try {
      await ctx.emit?.('llm/models-updated', PROVIDER)
    } catch {
      log('llm/models-updated notification failed')
    }
  }

  const resetAccount = (reason) => {
    accountCalls.abort()
    accountCalls = new AbortController()
    sessions.resetAccount(reason)
    adapter?.clearAccountState()
    void notifyModels()
  }

  /** Never combine one account's async result with another account's live status. */
  const withSession = async (failure, run, disconnected) => {
    const account = accountCalls.signal
    const signals = [account, AbortSignal.timeout(LOGIN_DEADLINE_MS)]
    if (disconnected) signals.push(disconnected)
    const signal = AbortSignal.any(signals)
    let current, result
    try {
      current = await raceSignal(readAccount(), signal)
      signal.throwIfAborted()
      if (current === undefined) return { ok: false, error: 'no-credentials' }
      if (!current.base || !current.userToken || !current.password) return { ok: false, error: 'not-configured' }
      const fields = await run(signal)
      if (fields?.ok === false) return fields
      result = { ok: true, ...fields }
    } catch (error) {
      if (!current) return { ok: false, error: signal.aborted ? failure : 'internal' }
      // A site may echo submitted text in its rejection message.
      const message = typeof error?.message === 'string' ? error.message.replaceAll(current.password, '••••') : 'unknown'
      result = { ok: false, error: failure, message }
    }
    if (account.aborted) return { ok: false, error: failure }
    return { ...result, ...view(current) }
  }

  const reconnect = async (signal) => {
    await sessions.rebuild({ force: true, signal })
    try {
      await sessions.getPlanInfo(signal)
    } catch {
      // Plan data is optional on some sites. A successful login is still useful.
    }
  }

  const operations = {
    async read(_input, disconnected) {
      const signal = AbortSignal.any([lifecycle.signal, disconnected, AbortSignal.timeout(LOGIN_DEADLINE_MS)])
      const document = await raceSignal(readAccount(), signal)
      if (document === undefined) return { ok: false, error: 'no-credentials' }
      return { ok: true, ...view(document) }
    },
    plan(input, disconnected) {
      return withSession('plan-failed', async (signal) => {
        await sessions.getPlanInfo(signal, { force: input.force === true || input.force === 'true' })
      }, disconnected)
    },
    async save(input) {
      // Validate inside the store's exclusive write so concurrent snapshot updates survive.
      let outcome
      await updateAccount((current) => {
        outcome = normalizeAccount(input, current)
        return outcome.document
      })
      if (outcome.error !== undefined) return { ok: false, ...outcome }
      resetAccount('account saved')
      return withSession('login-failed', reconnect)
    },
    async saveLimits(input) {
      let outcome
      const written = await updateAccount((current) => {
        outcome = normalizeLimits(input, current)
        return outcome.document
      })
      if (outcome.error !== undefined) return { ok: false, ...outcome }
      void notifyModels()
      return { ok: true, ...view(written ?? outcome.document) }
    },
    async forget() {
      const written = await updateAccount((current) => ({
        base: current.base,
        userToken: '',
        password: '',
        carType: current.carType,
        language: current.language,
        contextWindow: current.contextWindow,
        maxTokens: current.maxTokens,
      }))
      resetAccount('account cleared')
      return { ok: true, ...view(written ?? await readAccount() ?? readDocument(undefined, defaults)) }
    },
    test() {
      return withSession('login-failed', (signal) => {
        sessions.clearRejectedCars()
        sessions.invalidate('connection test', undefined, { dropAuth: true })
        adapter?.clearThreads()
        return reconnect(signal)
      })
    },
    listCars(_input, disconnected) {
      return withSession('cars-failed', async (signal) => ({ cars: await sessions.listAvailableCars(signal) }), disconnected)
    },
    selectCar(input) {
      return withSession('car-switch-failed', async (signal) => {
        const carId = typeof input.carId === 'string' ? input.carId.trim() : ''
        if (!carId) return { ok: false, error: 'car-required' }
        await sessions.selectCar(carId, signal)
      })
    },
  }

  /** Operations that write the credential record or mutate the active session. */
  const MUTATING = new Set(['save', 'saveLimits', 'forget', 'test', 'selectCar'])

  const handle = async (request, response, peer) => {
    const unavailable = () => respond(response, 503, { ok: false, error: 'internal' })
    if (lifecycle.signal.aborted) return unavailable()
    if (peer?.principal?.kind !== 'owner') {
      respond(response, 403, { ok: false, error: 'forbidden' })
      return
    }
    const method = request.method ?? 'GET'
    if (method !== 'GET' && method !== 'POST') {
      respond(response, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    if (credentialsOf(ctx) === undefined) {
      if (!warnedNoCredentials) {
        warnedNoCredentials = true
        log('no credential store is mounted; the account cannot be read or saved')
      }
      respond(response, 503, { ok: false, error: 'no-credentials' })
      return
    }
    let input
    if (method === 'POST') {
      // A cross-origin form post cannot set a JSON content type without a CORS
      // preflight; rejecting non-JSON bodies is defense-in-depth alongside
      // `webServer` `auth: 'required'` and the `owner` Peer gate above.
      const contentType = String(request.headers?.['content-type'] ?? '')
      if (contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        respond(response, 415, { ok: false, error: 'unsupported-media-type' })
        return
      }
      try {
        input = await readJsonBody(request, lifecycle.signal)
      } catch (error) {
        if (lifecycle.signal.aborted) return unavailable()
        const tooLarge = error?.code === 'body-too-large'
        const timedOut = error?.code === 'body-timeout'
        respond(response, tooLarge ? 413 : timedOut ? 408 : 400, {
          ok: false,
          error: tooLarge ? 'body-too-large' : timedOut ? 'body-timeout' : 'bad-json',
        })
        return
      }
    } else {
      let url
      try {
        url = new URL(request.url ?? ROUTE, 'http://localhost')
      } catch {
        respond(response, 400, { ok: false, error: 'bad-json' })
        return
      }
      input = Object.fromEntries(url.searchParams.entries())
    }
    const operation = typeof input.op === 'string' ? input.op : ''
    const run = Object.hasOwn(operations, operation) ? operations[operation] : undefined
    if (run === undefined) {
      respond(response, 400, { ok: false, error: 'unknown-operation' })
      return
    }
    // A GET is a read. One image tag must not be able to rewrite the account.
    if (method === 'GET' && MUTATING.has(operation)) {
      respond(response, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // A closed page no longer needs its lookups. Committed writes must still
    // complete their account cleanup and catalog notification.
    const query = MUTATING.has(operation) ? undefined : new AbortController()
    const onClose = () => query.abort()
    if (query) {
      if (response.destroyed || response.writableEnded) return
      response.once?.('close', onClose)
    }
    try {
      if (lifecycle.signal.aborted) return unavailable()
      const result = await run(input, query?.signal)
      if (lifecycle.signal.aborted) return unavailable()
      respond(response, 200, result)
    } catch (error) {
      if (lifecycle.signal.aborted) return unavailable()
      const code = error?.code === 'no-credentials' ? 'no-credentials' : 'internal'
      log(`${operation} failed: ${error?.message ?? 'unknown error'}`)
      respond(response, code === 'no-credentials' ? 503 : 500, { ok: false, error: code })
    } finally {
      if (query) response.off?.('close', onClose)
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', auth: 'required', path: ROUTE, handler: handle }),
      'dsh-gemini-web: settings route',
    )
  })

  // Warm the session at startup so the first turn does not pay for it. A machine
  // with no account configured simply has nothing to warm.
  void (async () => {
    const signal = accountCalls.signal
    try {
      const document = await readAccount()
      if (signal.aborted) return
      if (document === undefined
        || document.base.length === 0
        || document.userToken.length === 0
        || document.password.length === 0) return
      await sessions.ensure(signal)
      if (signal.aborted) return
      log(`ready on car ${sessions.status().car ?? 'unknown'}`)
    } catch (error) {
      if (signal.aborted) return
      log(`warm-up skipped: ${error?.message ?? 'unknown'}`)
    }
  })()
}

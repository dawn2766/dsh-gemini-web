/**
 * Host-side integration check: `apply()` wired to a stand-in Cordis context.
 *
 * It proves the wiring the running Harness depends on — the published LLM route,
 * the browser-safe account view, the Settings route's admission and validation,
 * and that the password never crosses the route.
 *
 * Nothing here touches the network: the credential seam and the session are
 * stand-ins, so this runs in a second instead of paying for a login.
 *
 * Run with `node test-host.mjs`.
 */

import assert from 'node:assert/strict'
import { test as check } from 'node:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { apply, inject, name } from './index.js'

// A synthetic rejection exercises the normal login verdict without transport
// retries or backoff. No request leaves this process.
const realFetch = globalThis.fetch
globalThis.fetch = async () => Response.json({ code: 0, msg: 'offline rejection' })

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

/** Successful settings operations run through the real session manager, entirely in memory. */
function fakeSite() {
  return {
    login: async () => [],
    getProfile: async () => ({ tier: 'Pro', active: true, isLongTerm: true, expireTime: null }),
    listCars: async () => [{ carID: 'first', status: 1 }, { carID: 'second', status: 1 }],
    enterCar: async () => [],
    pageTokens: async () => ({ cookies: [], tokens: { at: '', bl: '', fsid: '' } }),
  }
}

/** A credential store with the seam's own read/modify semantics. */
function fakeCredentials(payload) {
  const records = new Map()
  if (payload) records.set('dsh-gemini-web/account', { kind: 'grant', payload })
  return {
    readRecord: async (key) => records.get(key),
    modifyRecord: async (key, mutate) => {
      const next = await mutate(records.get(key))
      if (next === undefined) return records.get(key)
      records.set(key, next)
      return next
    },
    credentialKey: (scope, id) => `${scope}/${id}`,
    /** Test-only view. */
    raw: records,
  }
}

/** The smallest Cordis context `apply()` actually uses. */
function fakeContext(options = {}) {
  const disposers = []
  const routes = []
  const registered = []
  const ctx = {
    logger: { warn: (message) => options.logs?.push(message) },
    get(name) {
      if (name === 'credentials') return options.credentials
      if (name === 'attachments') return options.attachments
      if (name === 'fs') return options.fs
      return undefined
    },
    effect(factory, label) {
      const dispose = factory()
      disposers.push({ dispose, label })
      return () => {
        const index = disposers.findIndex((entry) => entry.dispose === dispose)
        if (index >= 0) disposers.splice(index, 1)
        dispose?.()
      }
    },
    llm: {
      registerAdapter(providers, adapter) {
        if (options.site) adapter.options.sessions.site = options.site
        registered.push({ providers, adapter })
        return () => {
          const index = registered.findIndex((entry) => entry.adapter === adapter)
          if (index >= 0) registered.splice(index, 1)
        }
      },
      // Present but unused by design: the plugin must not declare a provider
      // directory entry, and the checks below read this list to prove it.
      registerConfigurableProviders(entries) {
        registered.push({ directory: entries })
        return () => {
          const index = registered.findIndex((entry) => entry.directory === entries)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    settings: {
      configure(presentation) {
        registered.push({ presentation })
        return () => {
          const index = registered.findIndex((entry) => entry.presentation === presentation)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    inject(names, run) {
      if (names.includes('webServer') && options.webServer !== undefined) run(ctx)
    },
  }
  const webServer = {
    register(registration) {
      routes.push(registration)
      return () => {
        const index = routes.indexOf(registration)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  // Cordis hands `inject` the same context with the service mounted on it, so
  // the plugin reaches `webCtx.webServer` and `webCtx.effect`.
  ctx.webServer = webServer
  if (options.webServer === undefined) {
    // Without a web server there is no route to mount; the plugin must still
    // wire its LLM route.
    ctx.inject = (names, run) => {
      if (!names.includes('webServer')) run(ctx)
    }
  }
  return { ctx, disposers, registered, routes }
}

/** A stand-in HTTP request carrying `body`. */
function fakeRequest(method, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const listeners = new Map()
  return {
    method,
    url: '/__dsh-gemini-web/api',
    headers: { 'content-type': 'application/json' },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return this
    },
    resume() {},
    async start() {
      // Deliver asynchronously, the way a real stream does.
      for (const chunk of chunks) for (const handler of listeners.get('data') ?? []) handler(chunk)
      for (const handler of listeners.get('end') ?? []) handler()
    },
  }
}

/** A stand-in HTTP response that records what was written. */
function fakeResponse() {
  return Object.assign(new EventEmitter(), {
    status: undefined,
    headers: undefined,
    payload: '',
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(payload) {
      this.payload = payload
      this.writableEnded = true
    },
  })
}

/** Admitted owner Peer passed by DSH webServer on `auth: 'required'` routes. */
const OWNER_PEER = { principal: { kind: 'owner' } }

/** Call the Settings route and read its JSON answer. */
async function callRoute(route, method, body, peer = OWNER_PEER) {
  const resolvedPeer = peer === null ? undefined : peer
  const request = fakeRequest(method, body)
  const response = fakeResponse()
  const handled = route.handler(request, response, resolvedPeer)
  await request.start()
  await handled
  return { status: response.status, body: response.payload === '' ? undefined : JSON.parse(response.payload), response }
}

console.log('registration')

await check('the LLM route is published once, under its own id', async () => {
  assert.equal(name, 'dsh-gemini-web')
  assert.deepEqual(inject, ['llm', 'credentials', 'attachments'])
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  const route = registered.filter((entry) => entry.providers !== undefined)
  assert.equal(route.length, 1)
  assert.deepEqual(route[0].providers, ['gemini-web'])
  const info = route[0].adapter.providerInfo('gemini-web')
  assert.deepEqual(info, { id: 'gemini-web', name: 'Gemini-Web' })
})

await check('the provider stays out of Settings → Models', async () => {
  // That page edits rows through a generic provider form that only understands the
  // adapter families DSH ships with, so a third-party route shows there as an
  // uneditable card. This provider is configured on the plugin's own page instead,
  // so declaring a directory entry would only offer a row nobody can configure.
  const { Config } = await import('./index.js')
  assert.equal(Config, undefined, 'no settings namespace is declared')
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  assert.equal(registered.filter((item) => item.directory !== undefined).length, 0)
  assert.equal(registered.filter((item) => item.presentation !== undefined).length, 0)
})

await check('disposal withdraws the route', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered, disposers } = fakeContext({ credentials })
  apply(ctx)
  assert.equal(registered.length, 1)
  const effect = disposers.find((entry) => entry.label === 'dsh-gemini-web: llm route')
  assert.ok(effect !== undefined)
  effect.dispose()
  // The adapter is gone; a later turn cannot reach a disposed route.
  assert.equal(registered.length, 0)
})

await check('disposal stops the session and forgets upstream threads', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered, disposers } = fakeContext({ credentials })
  apply(ctx)
  const adapter = registered[0].adapter
  adapter.threads.set('stale', { conv: 'c', resp: 'r', head: '', messages: 1, turns: 1, at: Date.now() })
  const lifecycle = disposers.find((entry) => entry.label === 'dsh-gemini-web: lifecycle')
  assert.ok(lifecycle !== undefined, 'the plugin registers a teardown')
  lifecycle.dispose()
  // Nothing this plugin started may outlive it — including held upstream threads.
  assert.equal(adapter.threads.size, 0)
})

await check('omitted attachment hints use the execution path, or a name when the host object is not mounted', async () => {
  for (const mapped of [true, false]) {
    const attachments = { imageHostPath: () => 'C:/host/store/object' }
    const fs = mapped ? { processPathFromHostPath(path) {
      assert.equal(path, 'C:/host/store/object')
      return '/mounted/object'
    } } : undefined
    const { ctx, registered } = fakeContext({ credentials: fakeCredentials(), attachments, fs })
    apply(ctx)
    const adapter = registered[0].adapter
    adapter.options.sessions = { ensure: async () => ({}), warm() {} }
    let prompt
    adapter.site = { async streamTurn(_, { inner }) { prompt = inner[0][0]; return { text: 'ok' } } }
    const block = { type: 'image', offloaded: true, attachment: { name: 'example.png', attachmentId: 'demo' } }
    for await (const _ of adapter.stream({ model: 'gemini-auto', messages: [{ role: 'user', content: [block] }] })) {}
    assert.ok(prompt.includes(mapped ? '/mounted/object' : 'example.png'))
    assert.doesNotMatch(prompt, /C:\/host/)
  }
})

await check('projected handles, @mentions and private reads use DSH file targets and the same 100 MiB limit', async () => {
  const paths = [], uploads = [], prompts = []
  const fs = {
    async resolve(path, { signal }) {
      paths.push(path)
      return { path, signal }
    },
    async readBytes(target, signal, limit) {
      assert.equal(target.signal, signal)
      assert.equal(signal.aborted, false)
      assert.equal(limit, 100 * 1024 * 1024)
      if (target.path.endsWith('/denied.pdf')) throw new Error('workspace denied access')
      return Uint8Array.of(123, 45)
    },
  }
  const { ctx, registered } = fakeContext({ credentials: fakeCredentials(), fs })
  apply(ctx)
  const adapter = registered[0].adapter
  adapter.options.sessions = { ensure: async () => ({}), warm() {} }
  adapter.site = {
    async uploadImage(_base, _cookies, file) { uploads.push(file.name); return file.name },
    async streamTurn(_session, { inner }) {
      prompts.push(inner[0][0])
      return { text: prompts.length > 1 ? 'done' : JSON.stringify({ tool_calls: [
        { name: 'attach_media', arguments: { paths: ['/work/track.wav', '/work/denied.pdf'] } },
      ] }), conv: 'c', resp: 'r' }
    },
  }
  const content = '[File "report.pdf" (2 bytes, sha256:abcd): verbatim read-only copy saved at "/mounted/store/abc".] @/work/cover.png'
  const messages = [{ role: 'user', content }]
  for await (const _ of adapter.stream({ model: 'gemini-auto', tools: [{ name: 'read' }], messages })) {}
  assert.deepEqual(paths, ['/mounted/store/abc', '/work/cover.png', '/work/track.wav', '/work/denied.pdf'])
  assert.deepEqual(uploads, ['report.pdf', 'cover.png', 'track.wav'])
  assert.match(prompts[1], /workspace denied access/)
})

await check('generated files use the execution filesystem, exclusive creation and its canonical present path', async () => {
  const writes = []
  const fs = {
    async resolve(path, { cwd, signal }) {
      assert.match(path, /^gemini-media\/gemini-image-.+\.png$/)
      assert.equal(cwd, '/remote/session')
      return { signal, path: `/canonical/${path}` }
    },
    processPath(target) { return target.path },
    async writeBytes(target, data, expected, signal) {
      assert.equal(target.signal, signal)
      assert.deepEqual(expected, { kind: 'createIfAbsent' })
      assert.equal(data.byteLength, 1)
      writes.push(target.path)
      if (data[0] === 2) throw new Error('workspace write refused')
    },
  }
  const { ctx, registered } = fakeContext({ credentials: fakeCredentials(), fs })
  apply(ctx)
  const adapter = registered[0].adapter
  adapter.options.sessions = { ensure: async () => ({}), warm() {} }
  adapter.site = {
    async streamTurn() { return { text: '', media: [{ kind: 'image', url: 'first' }, { kind: 'image', url: 'second' }] } },
    async downloadMedia(_, item) { return { data: Uint8Array.of(item.url === 'first' ? 1 : 2), mediaType: 'image/png', ext: '.png' } },
  }
  const messages = [{ role: 'user', content: 'generate' }]
  const options = { model: 'gemini-auto', system: 'Current working directory: "/remote/session".', tools: [{ name: 'present' }], messages }
  const blocks = []
  for await (const event of adapter.stream(options)) if (event.type === 'block-end') blocks.push(event.block)
  assert.equal(writes.length, 2)
  assert.equal(blocks[0].name, 'present')
  assert.deepEqual(JSON.parse(blocks[0].arguments).files.map(file => file.path), [writes[0]])
  messages.push({ role: 'assistant', content: blocks }, { role: 'tool', toolCallId: blocks[0].id, content: 'ok' })
  let note = ''
  for await (const event of adapter.stream(options)) if (event.type === 'text-delta') note += event.text
  assert.match(note, /workspace write refused/)
})

await check('cancelled attachment reads do not open a stream or return a late image', async () => {
  let streams = 0
  let image = deferred()
  const attachments = {
    async *readFileStream() { streams++; yield Buffer.from('offline') },
    readImage: () => image.promise,
  }
  const { ctx, routes, registered, disposers } = fakeContext({ credentials: fakeCredentials(), attachments, webServer: {} })
  apply(ctx)
  const { readFile, readImage } = registered[0].adapter.options
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(readFile({ name: 'test.pdf' }, controller.signal), { name: 'AbortError' })
  assert.equal(streams, 0)
  const file = await readFile({ name: 'test.pdf' })
  assert.equal(file.mediaType, 'application/pdf')
  assert.equal(Buffer.from(file.data).toString(), 'offline')
  const stale = readImage({})
  await callRoute(routes[0], 'POST', { op: 'forget' })
  image.resolve({ ref: { mediaType: 'image/png' }, data: Uint8Array.of(1) })
  await assert.rejects(stale, { name: 'AbortError' })
  image = deferred()
  const pending = readImage({})
  for (const effect of disposers.reverse()) effect.dispose()
  image.resolve({ ref: { mediaType: 'image/png' }, data: Uint8Array.of(1) })
  await assert.rejects(pending, /plugin disposed/)
})

await check('the three models are advertised for the selector', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  const models = await registered[0].adapter.listModels('gemini-web')
  assert.deepEqual(models.map((model) => model.id), ['gemini-auto', 'gemini-helium', 'gemini-neon'])
  // A non-empty list is what puts the models in the GUI at all.
  assert.ok(models.every((model) => typeof model.name === 'string' && model.name.length > 0))
})

await check('the settings route is mounted at the documented path', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'exact')
  assert.equal(routes[0].auth, 'required')
  assert.equal(routes[0].path, '/__dsh-gemini-web/api')
})

await check('teardown withdraws both routes and cancels a queued settings write', async () => {
  const credentials = fakeCredentials()
  const started = deferred()
  const resume = deferred()
  const modify = credentials.modifyRecord
  credentials.modifyRecord = async (...args) => {
    started.resolve()
    await resume.promise
    return modify(...args)
  }
  const events = []
  const { ctx, routes, registered, disposers } = fakeContext({ credentials, webServer: {} })
  ctx.emit = (...args) => events.push(args)
  apply(ctx)
  const pending = callRoute(routes[0], 'POST', { op: 'saveLimits', maxTokens: 100 })
  await started.promise
  for (const effect of disposers.reverse()) effect.dispose()
  resume.resolve()
  const result = await pending
  assert.equal(routes.length, 0)
  assert.equal(registered.length, 0)
  assert.equal(credentials.raw.size, 0)
  assert.equal(events.length, 0)
  assert.equal(result.body.ok, false)
})

await check('teardown settles an unfinished request body, and late data has no effect', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes, disposers } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const request = fakeRequest('POST', { op: 'saveLimits', maxTokens: 100 })
  const response = fakeResponse()
  const handling = routes[0].handler(request, response, OWNER_PEER)
  for (const effect of disposers.reverse()) effect.dispose()
  await handling
  assert.equal(response.status, 503)
  await request.start()
  assert.equal(credentials.raw.size, 0)
})

await check('only account saves, clears and disposal reset account state, while tests and rebuilds clear threads', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes, registered, disposers } = fakeContext({ credentials, webServer: {}, site: fakeSite() })
  apply(ctx)
  const { adapter } = registered[0]
  const resets = []
  adapter.clearAccountState = () => resets.push('account')
  adapter.clearThreads = () => resets.push('threads')
  const post = async (op, input) => (await callRoute(routes[0], 'POST', { op, ...input })).body
  assert.equal((await post('save', { base: '' })).ok, false)
  assert.equal((await post('saveLimits', { maxTokens: 1024 })).ok, true)
  assert.deepEqual(resets, [])
  for (const userToken of ['alice', 'bob']) {
    const saved = await post('save', { base: 'https://example.test', userToken, password: 'offline' })
    assert.equal(saved.ok, true)
    assert.equal(saved.session.live, true)
    assert.equal(saved.userToken, userToken)
    assert.equal(saved.plan.tier, 'Pro')
    assert.equal(saved.maxTokens, 1024)
    assert.equal(resets.shift(), 'account')
    assert.ok(resets.every((reset) => reset === 'threads'))
    resets.length = 0
  }
  assert.equal((await post('test')).session.live, true)
  assert.ok(resets.length > 0 && resets.every((reset) => reset === 'threads'))
  resets.length = 0
  assert.equal((await post('selectCar', { carId: 'second' })).session.car, 'second')
  assert.deepEqual(resets, ['threads'])
  resets.length = 0
  assert.equal((await post('forget')).configured, false)
  assert.deepEqual(resets, ['account'])
  for (const effect of disposers.reverse()) effect.dispose()
  assert.deepEqual(resets, ['account', 'account'])
})

console.log('account document')

await check('partial defaults and older records keep output within the window on all models', async () => {
  for (const payload of [undefined, { contextWindow: '8192', maxTokens: 64000 }]) {
    const credentials = fakeCredentials(payload)
    const { ctx, routes, registered } = fakeContext({ credentials, webServer: {} })
    apply(ctx, { contextWindow: '32000' })
    const expected = payload ? 8192 : 32000
    const { body } = await callRoute(routes[0], 'POST', { op: 'read' })
    assert.equal(body.contextWindow, expected)
    const reservation = Math.floor(expected * 0.32)
    assert.equal(body.maxTokens, reservation)
    const { adapter } = registered[0]
    for (const { provider, id } of await adapter.listModels('gemini-web')) {
      assert.equal(provider, 'gemini-web')
      const model = await adapter.resolveModel(provider, id)
      assert.equal(model.context.contextWindow, expected)
      assert.equal(model.defaultMaxTokens, reservation)
    }
    const invalid = await callRoute(routes[0], 'POST', { op: 'saveLimits', maxTokens: expected + 1 })
    assert.equal(invalid.body.error, 'max-tokens-exceeds-window')
    const equal = await callRoute(routes[0], 'POST', { op: 'saveLimits', maxTokens: expected })
    assert.equal(equal.body.error, 'max-tokens-exceeds-window')
    const tiny = await callRoute(routes[0], 'POST', { op: 'saveLimits', contextWindow: 1, maxTokens: 1 })
    assert.equal(tiny.body.error, 'context-window-invalid')
    assert.equal(credentials.raw.size, payload ? 1 : 0)
  }
})

await check('warm-up and concurrent model lookups share one read and ignore a superseded result', async () => {
  const credentials = fakeCredentials()
  const gate = deferred()
  let reads = 0
  credentials.readRecord = async () => { reads++; return gate.promise }
  const { ctx, registered, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const { adapter } = registered[0]
  const lookups = (await adapter.listModels('gemini-web')).map(({ provider, id }) => adapter.resolveModel(provider, id))
  const updated = await callRoute(routes[0], 'POST', { op: 'saveLimits', maxTokens: 1024 })
  assert.equal(updated.body.ok, true)
  gate.resolve(undefined)
  const models = await Promise.all(lookups)
  assert.equal(reads, 1)
  assert.deepEqual(models.map((model) => model.defaultMaxTokens), [1024, 1024, 1024])
})

await check('a rejected startup read can be retried', async () => {
  const credentials = fakeCredentials()
  let reads = 0
  credentials.readRecord = async () => { if (++reads === 1) throw new Error('offline store busy') }
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await new Promise(setImmediate)
  assert.equal((await callRoute(routes[0], 'POST', { op: 'read' })).body.ok, true)
  assert.equal(reads, 2)
})

await check('a delayed startup read cannot repeat a failed manual connection', async () => {
  const gate = deferred()
  const credentials = fakeCredentials()
  credentials.readRecord = () => gate.promise
  const site = fakeSite()
  let attempts = 0
  site.login = async () => { attempts++; throw new Error('offline refusal') }
  const { ctx, routes } = fakeContext({ credentials, webServer: {}, site })
  apply(ctx)
  const saved = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 'test-only' })
  assert.equal(saved.body.error, 'login-failed')
  gate.resolve(undefined)
  await new Promise(setImmediate)
  assert.equal(attempts, 1)
})

await check('an unconfigured machine reads as unconfigured, with no secret', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.equal(answer.body.configured, false)
  // No endpoint ships with the package: an unconfigured machine has no address
  // to talk to, and the page must show an empty field rather than a default.
  assert.equal(answer.body.base, '')
  // The password field never leaves the Host; only its presence does.
  assert.equal('password' in answer.body, false)
  assert.equal(answer.body.hasPassword, false)
  assert.equal(answer.body.contextWindow, 400_000)
  assert.equal(answer.body.maxTokens, 128_000)
})

await check('window limits can be configured, validated, and reflected in resolveModel', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes, registered } = fakeContext({ credentials, webServer: {} })
  apply(ctx, { contextWindow: 350_000, maxTokens: 64_000 })
  const initial = await callRoute(routes[0], 'POST', { op: 'read' })
  assert.equal(initial.body.contextWindow, 350_000)
  assert.equal(initial.body.maxTokens, 64_000)
  const badWindow = await callRoute(routes[0], 'POST', { op: 'saveLimits', contextWindow: 0, maxTokens: 64_000 })
  assert.equal(badWindow.body.ok, false)
  assert.equal(badWindow.body.error, 'context-window-invalid')
  const exceeds = await callRoute(routes[0], 'POST', { op: 'saveLimits', contextWindow: 100_000, maxTokens: 200_000 })
  assert.equal(exceeds.body.ok, false)
  assert.equal(exceeds.body.error, 'max-tokens-exceeds-window')
  const updated = await callRoute(routes[0], 'POST', { op: 'saveLimits', contextWindow: 400_000, maxTokens: 128_000 })
  assert.equal(updated.body.ok, true)
  assert.equal(updated.body.contextWindow, 400_000)
  assert.equal(updated.body.maxTokens, 128_000)
  const model = await registered[0].adapter.resolveModel('gemini-web', 'gemini-neon')
  assert.equal(model.context.contextWindow, 400_000)
  assert.equal(model.defaultMaxTokens, 128_000)
})

await check('saving stores the account and never returns the password', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const saved = await callRoute(routes[0], 'POST', {
    op: 'save', base: 'https://gemini.example.test/', userToken: 'alice', password: 's3cret',
  })
  // The save also tries to log in, which no network is available for here, so
  // the answer reports the login failure — but the account was stored first,
  // which is what the page then shows.
  assert.equal(saved.body.ok, false)
  assert.equal(saved.body.error, 'login-failed')
  assert.equal('password' in saved.body, false)
  assert.equal(saved.body.hasPassword, true)
  assert.equal(saved.body.configured, true)
  // The stored record holds the grant, and the trailing slash was normalized.
  const record = [...credentials.raw.values()][0]
  assert.equal(record.kind, 'grant')
  assert.equal(record.payload.password, 's3cret')
  assert.equal(record.payload.base, 'https://gemini.example.test')
})

await check('a blank password keeps the stored one only for the same normalized origin', async () => {
  const credentials = fakeCredentials()
  const site = fakeSite()
  const origins = []
  site.login = async base => { origins.push(base); return ['demo=login'] }
  const { ctx, routes } = fakeContext({ credentials, webServer: {}, site })
  apply(ctx)
  const save = fields => callRoute(routes[0], 'POST', { op: 'save', ...fields })
  await save({ base: 'https://first.test', userToken: 'alice', password: 'original' })
  const same = await save({ base: 'https://FIRST.test:443/path', password: '' })
  assert.equal(same.body.base, 'https://first.test')
  assert.equal(same.body.hasPassword, true)
  for (const base of ['https://second.test', 'http://first.test', 'https://first.test:8080']) {
    const change = await save({ base })
    assert.equal(change.body.error, 'password-required')
    assert.equal(change.body.field, 'password')
    const record = [...credentials.raw.values()][0].payload
    assert.equal(record.base, 'https://first.test')
    assert.equal(record.password, 'original')
  }
  assert.deepEqual(origins, ['https://first.test', 'https://first.test'])
  const change = await save({ base: 'https://second.test', password: 'replacement' })
  assert.equal(change.body.ok, true)
  assert.equal(origins.at(-1), 'https://second.test')
  assert.equal([...credentials.raw.values()][0].payload.password, 'replacement')
})

await check('a save with no address is refused rather than stored blank', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', userToken: 'alice', password: 's3cret' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'base-required')
  assert.equal(answer.body.field, 'base')
  // The package ships no default endpoint, so this must never fall back to one.
  assert.equal(credentials.raw.size, 0)
})

await check('a rejected address is reported against its field', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', base: 'ftp://nope', userToken: 'a', password: 'b' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'base-invalid')
  assert.equal(answer.body.field, 'base')
  // Nothing was written, so a bad address cannot overwrite a good one.
  assert.equal(credentials.raw.size, 0)
})

await check('an address with a path or query is normalized to its origin', async () => {
  // The site client only ever builds `${origin}/...` URLs, so storing a path or
  // query would silently drop it or break every request built from it.
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test/sub', userToken: 'a', password: 'b' })
  assert.equal(answer.body.base, 'https://example.test')
  const query = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test/?x=1', userToken: 'a', password: 'b' })
  assert.equal(query.body.error, 'base-invalid')
  assert.equal(credentials.raw.size, 1)
})

await check('a missing user name is reported, not stored', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: '   ', password: 'b' })
  assert.equal(answer.body.error, 'user-token-required')
  assert.equal(credentials.raw.size, 0)
})

await check('clearing forgets both secrets', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  const cleared = await callRoute(routes[0], 'POST', { op: 'forget' })
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.hasPassword, false)
  assert.equal(cleared.body.configured, false)
  const record = [...credentials.raw.values()][0]
  assert.equal(record.payload.password, '')
  assert.equal(record.payload.userToken, '')
})

await check('testing an account with no address says it is not configured', async () => {
  const credentials = fakeCredentials({ userToken: 'alice', password: 'offline' })
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'test' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'not-configured')
})

console.log('route safety')

await check('a GET cannot mutate the account', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  // An <img> tag or a link is a GET. Even naming a mutating operation in its
  // query string must not run it.
  const request = fakeRequest('GET', undefined)
  request.url = '/__dsh-gemini-web/api?op=forget'
  const response = fakeResponse()
  await routes[0].handler(request, response, OWNER_PEER)
  assert.equal(response.status, 405)
  assert.equal([...credentials.raw.values()][0].payload.password, 's3cret')
})

await check('an unknown operation is refused', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'drop-tables' })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error, 'unknown-operation')
  for (const op of [['read'], { toString: 'read' }, null]) {
    const invalid = await callRoute(routes[0], 'POST', { op })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error, 'unknown-operation')
  }
})

await check('a malformed body is refused', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const request = {
    method: 'POST',
    url: '/__dsh-gemini-web/api',
    headers: { 'content-type': 'application/json' },
    on(event, handler) {
      if (event === 'data') handler(Buffer.from('{not json'))
      if (event === 'end') handler()
      return this
    },
    resume() {},
  }
  const response = fakeResponse()
  await routes[0].handler(request, response, OWNER_PEER)
  assert.equal(response.status, 400)
})

await check('a non-JSON body is refused before it is parsed', async () => {
  // A cross-origin form post cannot set a JSON content type without a preflight;
  // defense-in-depth alongside `webServer` `auth: 'required'` and the `owner` Peer gate.
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const request = fakeRequest('POST', { op: 'forget' })
  request.headers = { 'content-type': 'text/plain' }
  const response = fakeResponse()
  await routes[0].handler(request, response, OWNER_PEER)
  assert.equal(response.status, 415)
  assert.equal(credentials.raw.size, 0)
})

await check('a missing or non-owner peer is refused before the body is read', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const missing = await callRoute(routes[0], 'POST', { op: 'read' }, null)
  assert.equal(missing.status, 403)
  assert.equal(missing.body.error, 'forbidden')
  const viewer = await callRoute(routes[0], 'POST', { op: 'read' }, { principal: { kind: 'share-viewer' } })
  assert.equal(viewer.status, 403)
  assert.equal(viewer.body.error, 'forbidden')
})

await check('a missing credential store fails closed, not open', async () => {
  const { ctx, routes } = fakeContext({ credentials: undefined, webServer: {} })
  apply(ctx)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  // Without the seam there is nowhere to keep a secret, so the page must say so
  // rather than silently accept a password it cannot store.
  assert.equal(answer.status, 503)
  assert.equal(answer.body.error, 'no-credentials')
})

console.log('redaction')

await check('a synthetic site rejection cannot echo the submitted password to the page', async () => {
  const site = fakeSite()
  site.login = async () => { throw new Error('offline refusal for test-value-123') }
  const { ctx, routes } = fakeContext({ credentials: fakeCredentials(), webServer: {}, site })
  apply(ctx)
  const saved = await callRoute(routes[0], 'POST', {
    op: 'save', base: 'https://example.test', userToken: 'alice', password: 'test-value-123',
  })
  assert.equal(saved.body.error, 'login-failed')
  assert.match(saved.body.message, /offline refusal/)
  assert.ok(!saved.response.payload.includes('test-value-123'))
})

await check('the read view carries no password field on a configured machine', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const saved = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  assert.equal(saved.body.configured, true)
  assert.equal(saved.body.hasPassword, true)
  const answer = await callRoute(routes[0], 'POST', { op: 'read' })
  const serialized = JSON.stringify(answer.body)
  assert.equal(serialized.includes('s3cret'), false)
  assert.equal('password' in answer.body, false)
})

await check('account mutations emit llm/models-updated for DSH catalog refresh', async () => {
  const emitted = []
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  ctx.emit = (event, payload) => emitted.push({ event, payload })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 'pw' })
  await callRoute(routes[0], 'POST', { op: 'saveLimits', contextWindow: 300_000, maxTokens: 64_000 })
  await callRoute(routes[0], 'POST', { op: 'forget' })
  assert.equal(emitted.filter((e) => e.event === 'llm/models-updated' && e.payload === 'gemini-web').length, 3)
})

await check('a failing catalog listener cannot skip account cleanup or turn a committed change into a failure', async () => {
  const logs = []
  const { ctx, routes, registered } = fakeContext({ credentials: fakeCredentials(), webServer: {}, site: fakeSite(), logs })
  apply(ctx)
  const adapter = registered[0].adapter
  let resets = 0
  adapter.clearAccountState = () => { resets++ }
  let observed
  ctx.emit = () => { observed = resets; throw new Error('offline listener failed') }
  const result = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 'offline' })
  assert.equal(observed, 1)
  assert.equal(result.body.ok, true)
  ctx.emit = async () => { throw new Error('offline listener rejected') }
  const limits = await callRoute(routes[0], 'POST', { op: 'saveLimits', maxTokens: 100 })
  assert.equal(limits.body.maxTokens, 100)
  assert.equal((await callRoute(routes[0], 'POST', { op: 'forget' })).body.configured, false)
  await new Promise(setImmediate)
  assert.equal(resets, 2)
  assert.equal(logs.filter((message) => message.includes('llm/models-updated')).length, 3)
})

await check('a pending car query never pairs old account details with the cleared session', async () => {
  const site = fakeSite()
  const { ctx, routes } = fakeContext({ credentials: fakeCredentials(), webServer: {}, site })
  apply(ctx)
  const post = async (op, input) => (await callRoute(routes[0], 'POST', { op, ...input })).body
  assert.equal((await post('save', { base: 'https://example.test', userToken: 'alice', password: 'offline' })).ok, true)
  const started = deferred()
  const gate = deferred()
  site.listCars = async () => { started.resolve(); return gate.promise }
  const pending = post('listCars')
  await started.promise
  assert.equal((await post('forget')).configured, false)
  gate.resolve([{ carID: 'old', status: 1 }])
  const late = await pending
  assert.equal(late.ok, false)
  assert.notEqual(late.configured, true)
  assert.notEqual(late.userToken, 'alice')
  assert.equal(late.cars, undefined)
})

await check('disposal unblocks stalled attachment streams and reports the abort to the DSH store', async () => {
  const source = new Readable({ read() {} })
  let observed
  const attachments = { readFileStream(_ref, signal) { observed = signal; return source } }
  const { ctx, registered, disposers } = fakeContext({ credentials: fakeCredentials(), attachments })
  apply(ctx)
  const result = registered[0].adapter.options.readFile({ name: 'doc.pdf' })
  source.push(Buffer.from([1]))
  await new Promise(setImmediate)
  for (const effect of disposers.reverse()) effect.dispose()
  await assert.rejects(result, /plugin disposed/)
  assert.ok(observed.aborted)
  assert.ok(source.destroyed)
})

await check('disconnected settings queries stop waiting for a shared credential read', async () => {
  const read = deferred()
  const credentials = { ...fakeCredentials(), readRecord: () => read.promise }
  const { ctx, routes, disposers } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  for (const op of ['read', 'plan', 'listCars']) {
    const request = fakeRequest('POST', { op })
    const response = fakeResponse()
    let ended = false
    const done = routes[0].handler(request, response, OWNER_PEER).finally(() => { ended = true })
    await request.start()
    await new Promise(setImmediate)
    response.destroyed = true
    response.emit('close')
    await new Promise(setImmediate)
    assert.ok(ended, op)
    assert.equal(response.listenerCount('close'), 0)
    await done
  }
  for (const effect of disposers.reverse()) effect.dispose()
  read.resolve(undefined)
})

await check('disconnected pages release only their own car or plan query', async () => {
  const site = fakeSite()
  const { ctx, routes } = fakeContext({ credentials: fakeCredentials(), webServer: {}, site })
  apply(ctx)
  const route = routes[0]
  const saved = await callRoute(route, 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 'offline' })
  assert.equal(saved.body.ok, true)
  for (const [op, method] of [['listCars', 'listCars'], ['plan', 'getProfile']]) {
    const gate = deferred()
    const signals = []
    site[method] = async (_base, _jar, signal) => { signals.push(signal); return gate.promise }
    const query = () => {
      const request = fakeRequest('POST', { op, force: true })
      const response = fakeResponse()
      const done = route.handler(request, response, OWNER_PEER)
      void request.start()
      return { done, response, close() { response.destroyed = true; response.emit('close') } }
    }
    const first = query()
    const second = query()
    await new Promise(setImmediate)
    assert.equal(signals.length, 1)
    first.close()
    await new Promise(setImmediate)
    assert.equal(signals[0].aborted, false)
    if (op === 'plan') second.close()
    await new Promise(setImmediate)
    const cancelled = signals[0].aborted
    gate.resolve(op === 'plan' ? null : [])
    await Promise.all([first.done, second.done])
    assert.equal(cancelled, op === 'plan')
    assert.equal(first.response.payload, '')
    assert.equal(second.response.status, op === 'plan' ? undefined : 200)
    assert.equal(second.response.listenerCount('close'), 0)
  }
})

await check('listCars and selectCar validate inputs and block GET mutations', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const unconfiguredList = await callRoute(routes[0], 'POST', { op: 'listCars' })
  assert.equal(unconfiguredList.body.ok, false)
  assert.equal(unconfiguredList.body.error, 'not-configured')
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 'pw' })
  const missingCar = await callRoute(routes[0], 'POST', { op: 'selectCar', carId: '   ' })
  assert.equal(missingCar.body.ok, false)
  assert.equal(missingCar.body.error, 'car-required')
  const getSelect = fakeRequest('GET', undefined)
  getSelect.url = '/__dsh-gemini-web/api?op=selectCar&carId=car-1'
  const getResp = fakeResponse()
  await routes[0].handler(getSelect, getResp, OWNER_PEER)
  assert.equal(getResp.status, 405)
})

await check('plan op requires a configured account', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const unconfigured = await callRoute(routes[0], 'POST', { op: 'plan' })
  assert.equal(unconfigured.body.ok, false)
  assert.equal(unconfigured.body.error, 'not-configured')
})

await check('Content-Type CSRF check requires exact application/json essence', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  const req = fakeRequest('POST', { op: 'read' })
  req.headers['content-type'] = 'text/plain; x=application/json'
  const resp = fakeResponse()
  await routes[0].handler(req, resp, OWNER_PEER)
  assert.equal(resp.status, 415)
  assert.equal(JSON.parse(resp.payload).error, 'unsupported-media-type')
})

globalThis.fetch = realFetch

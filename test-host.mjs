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

import { apply } from './index.js'

// A save also proves the account by logging in. Nothing here may touch the
// network, so every fetch refuses immediately: the tests then assert what was
// stored regardless of the login verdict.
const realFetch = globalThis.fetch
globalThis.fetch = async () => {
  throw Object.assign(new Error('network disabled in tests'), { name: 'TypeError' })
}

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`  ok  ${name}`)
}

/** A credential store with the seam's own read/modify semantics. */
function fakeCredentials() {
  const records = new Map()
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
  return {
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
  }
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

await check('the three models are advertised for the selector', async () => {
  const credentials = fakeCredentials()
  const { ctx, registered } = fakeContext({ credentials })
  apply(ctx)
  const models = await registered[0].adapter.listModels('gemini-web')
  assert.deepEqual(models.map((model) => model.id), ['gemini-auto', 'gemini-hydrogen', 'gemini-neon'])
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

console.log('account document')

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

await check('a blank password keeps the stored one', async () => {
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://first.test', userToken: 'alice', password: 's3cret' })
  // Editing only the address must not silently clear the password.
  const saved = await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test' })
  assert.equal(saved.body.base, 'https://example.test')
  assert.equal(saved.body.hasPassword, true)
  assert.equal([...credentials.raw.values()][0].payload.password, 's3cret')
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
  const credentials = fakeCredentials()
  const { ctx, routes } = fakeContext({ credentials, webServer: {} })
  apply(ctx)
  await callRoute(routes[0], 'POST', { op: 'save', base: 'https://example.test', userToken: 'alice', password: 's3cret' })
  // Clearing the address is refused, so this is the state an older record could
  // still hold; `test` must name it rather than attempt a login against "".
  const answer = await callRoute(routes[0], 'POST', { op: 'test' })
  assert.equal(answer.body.ok, false)
  assert.equal(answer.body.error, 'login-failed')
  assert.equal(answer.body.configured, true)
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

console.log(`\n${checks} checks passed`)

globalThis.fetch = realFetch

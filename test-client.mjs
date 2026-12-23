/**
 * Client-page check: run the browser half without a browser.
 *
 * The settings page is a module the shell loads lazily, so a syntax error, a
 * bad hook, or a missing locale key would only surface when a user opened the
 * page. This drives `factory(require)` and renders the page through a minimal
 * hook runtime, then inspects the tree: labels present, password not rendered,
 * and the Host's answer reflected.
 *
 * Run with `node test-client.mjs`.
 */

import assert from 'node:assert/strict'
import { test as check } from 'node:test'
import { readFileSync } from 'node:fs'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

/**
 * A minimal React: createElement plus the hooks the page uses.
 *
 * State and effects survive across renders the way a real component's do; only
 * the hook cursor resets. `render()` re-renders while state settles, and
 * `flush()` renders once more after an async effect has landed.
 */
function makeReact() {
  let hooks = []
  let index = 0
  let dirty = false
  const api = {
    createElement(type, props, ...children) {
      const { key, ...rest } = props ?? {}
      return {
        type,
        // React puts children in props; the page reads them the same way. A
        // single child stays unwrapped, as React does.
        props: {
          ...rest,
          ...key === undefined ? {} : { key },
          ...children.length === 0 ? {} : { children: children.length === 1 ? children[0] : children },
        },
      }
    },
    useState(initial) {
      const at = index++
      if (!(at in hooks)) hooks[at] = { kind: 'state', value: initial }
      const slot = hooks[at]
      const set = (value) => {
        const next = typeof value === 'function' ? value(slot.value) : value
        if (next !== slot.value) {
          slot.value = next
          dirty = true
        }
      }
      return [slot.value, set]
    },
    useRef(initial) {
      const at = index++
      if (!(at in hooks)) hooks[at] = { kind: 'ref', value: { current: initial } }
      return hooks[at].value
    },
    useCallback(fn) {
      const at = index++
      if (!(at in hooks)) hooks[at] = { kind: 'callback', value: fn }
      return hooks[at].value
    },
    useEffect(run) {
      const at = index++
      // The page's effects have no dependencies, so each runs once per mount.
      if (!(at in hooks)) hooks[at] = { kind: 'effect', run, done: false }
    },
  }
  /** One render pass: run pending effects, then re-render if they set state. */
  const pass = (component, props) => {
    index = 0
    dirty = false
    const tree = component(props)
    for (const hook of hooks) {
      if (hook?.kind === 'effect' && !hook.done) {
        hook.done = true
        hook.cleanup = hook.run()
      }
    }
    return tree
  }
  api.render = (component, props) => {
    let tree = pass(component, props)
    // Bound the loop: a page that never settles is a bug, not a slow render.
    for (let count = 0; dirty && count < 8; count++) tree = pass(component, props)
    if (dirty) throw new Error('page did not settle after 8 renders')
    return tree
  }
  /** Render once more, after an async effect's state has landed. */
  api.flush = (component, props) => api.render(component, props)
  api.unmount = () => {
    for (const hook of hooks) hook.cleanup?.()
    hooks = []
  }
  return api
}

/** Collect every string rendered in a tree, expanding function components. */
function texts(node, found = []) {
  if (node === null || node === undefined || node === false) return found
  if (typeof node === 'string' || typeof node === 'number') {
    found.push(String(node))
    return found
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, found)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  // A function here is a component a real React would render, so render it.
  if (typeof node.type === 'function') return texts(node.type(node.props), found)
  texts(node.props.children, found)
  return found
}

/** Every element in a tree, flattened. Function components are not expanded. */
function elements(node, found = [], expandFunctions = false) {
  if (node === null || node === undefined || node === false) return found
  if (Array.isArray(node)) {
    for (const child of node) elements(child, found, expandFunctions)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  found.push(node)
  // Function components are expanded when the caller asks for it: the fake React
  // keeps one hook list, so rendering a nested component here would clobber the
  // parent's hook state. `texts` reads the mounted tree instead.
  if (typeof node.type === 'function' && expandFunctions) {
    elements(node.type({ ...node.props }), found, true)
    return found
  }
  elements(node.props.children, found, expandFunctions)
  return found
}

/**
 * Every `input` in a tree, expanding function components on the way.
 *
 * The page builds its fields through a `Field` component, so the inputs exist
 * only once those functions are invoked — which a real React would do.
 */
function collectInputs(node, found = []) {
  if (node === null || node === undefined || node === false) return found
  if (Array.isArray(node)) {
    for (const child of node) collectInputs(child, found)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  if (typeof node.type === 'function') {
    collectInputs(node.type(node.props), found)
    return found
  }
  if (node.type === 'input') found.push(node)
  collectInputs(node.props.children, found)
  return found
}

/** Every button in a tree, expanding function components on the way. */
function collectButtons(node, found = []) {
  if (node === null || node === undefined || node === false) return found
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, found)
    return found
  }
  if (typeof node !== 'object' || node.props === undefined) return found
  if (typeof node.type === 'function') {
    collectButtons(node.type(node.props), found)
    return found
  }
  if (node.type === 'button') found.push(node)
  collectButtons(node.props.children, found)
  return found
}

/** Load the client module the way the shell does, against a given React. */
function loadClient(react = makeReact(), fetchStub) {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  let loaded
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        loaded = { id, module: factory((name) => {
          if (name === 'react') return react
          throw new Error(`unexpected require(${name})`)
        }) }
      },
    },
  }
  const listeners = new Map()
  const document = {
    visibilityState: 'visible',
    addEventListener(name, fn) { listeners.set(name, fn) },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name) },
    show() { listeners.get('visibilitychange')?.() },
    createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
  }
  new Function('window', 'document', 'fetch', source)(window, document, fetchStub)
  return { ...loaded, document }
}

/** Mount the page with its own document and fetch stub, isolated from other tests. */
function mount(answer, React = makeReact(), language = 'zh') {
  const calls = []
  const { module, document } = loadClient(React, async (url, init) => {
    assert.equal(url, '/__dsh-gemini-web/api')
    assert.equal(init.method, 'POST')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(init.headers['content-type'], 'application/json')
    const body = JSON.parse(init.body)
    calls.push(body)
    const reply = await answer(body, calls.length, init.signal)
    const status = reply.status ?? 200
    return { ok: status >= 200 && status < 300, status, json: reply.json ?? (async () => reply.body) }
  })
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => { applied.push({ ns, dictionaries }) },
      bind: () => (key) => {
        // The page asks its own dictionary by key; a miss is a bug the test sees.
        const dictionary = applied[0].dictionaries[language]
        const value = dictionary[key]
        if (value === undefined) throw new Error(`missing ${language} key: ${key}`)
        return value
      },
    },
    slots: {
      inject: (name, run) => run(),
      register: (definition, component) => {
        registered.push({ name: definition.name, definition, component })
        return () => {}
      },
    },
    effect: (factory) => { factory(); return () => {} },
  }
  module.apply(ctx)
  const page = registered.find((entry) => entry.name === 'plugins.bundle.config')
  const props = () => ({ t: ctx.locale.bind(), view: 'page' })
  /** The page component inside the registered section wrapper. */
  const tree = page.component(props())
  const found = elements(tree).find((element) => typeof element.type === 'function')
  if (found === undefined) throw new Error('the config page rendered no component')
  const inner = found.type
  return {
    page: inner,
    registered,
    calls,
    show: document.show,
    unmount: React.unmount,
    /** Render, let the mount read settle, then render what the user sees. */
    mount: async () => {
      React.render(inner, props())
      // The mount effect starts the Host read; its state lands after a turn.
      await new Promise(setImmediate)
      return React.flush(inner, props())
    },
    /** Run an async interaction, then render what the user sees. */
    settle: async () => {
      await new Promise(setImmediate)
      return React.flush(inner, props())
    },
    props,
  }
}

/** The field with the given id, expanded to its `<input>`. */
function inputOf(tree, id) {
  const input = collectInputs(tree).find((element) => element.props.id === id)
  assert.ok(input !== undefined, `the ${id} field is rendered`)
  return input
}

function click(tree, label) {
  const button = collectButtons(tree).find((element) => texts(element).join('') === label)
  assert.ok(button && !button.props.disabled, `enabled button: ${label}`)
  button.props.onClick()
}

/** A configured machine's read answer. */
const configured = {
  ok: true,
  base: 'https://gemini.example.test',
  userToken: 'alice',
  hasPassword: true,
  configured: true,
  language: 'zh-CN',
  session: { live: true, car: 'pro-1469', since: Date.now(), expires: Date.now() + 3_600_000 },
}

console.log('module shape')

await check('the module loads and declares the shell dependencies it needs', async () => {
  const { module, id } = loadClient()
  assert.equal(id, '@dawn2766/dsh-gemini-web')
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('locale'))
})

await check('it registers its config page on its own plugin card', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } } }))
  // Plugin configuration lives on the plugin's own card, so nothing may add a row
  // to the application settings sidebar.
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.section').length, 0)
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.section.icon').length, 0)
  const slot = mounted.registered.find((entry) => entry.name === 'plugins.bundle.config')
  assert.ok(slot !== undefined)
  // The slot is keyed by package name; a wrong key renders on nothing at all.
  assert.equal(slot.definition.key, '@dawn2766/dsh-gemini-web')
})

await check('it adds nothing to Settings → Models', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } } }))
  // The provider is configured on the plugin's own page; that page's rows cannot
  // express a third-party account, so no seat there may be claimed.
  assert.equal(mounted.registered.filter((entry) => entry.name === 'settings.models.provider-card').length, 0)
})

console.log('render')

await check('an unconfigured machine renders the three account fields', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: 'https://gemini.example.test', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } } }))
  const tree = await mounted.mount()
  const form = elements(tree).find((element) => element.type === 'form')
  assert.ok(form !== undefined)
  const inputs = collectInputs(form)
  // Address, user name, password. Nothing else is the user's business here: the
  // reply language follows the interface, and the session runs itself.
  assert.equal(inputs.length, 3)
  assert.deepEqual(inputs.map((element) => element.props.type), ['url', 'text', 'password'])
  assert.ok(texts(tree).join(' ').includes('Gemini-Web'))
  // The address is whatever the Host reported; the field is prefilled from it so
  // editing only the user name does not require retyping the address.
  assert.equal(inputs[0].props.value, 'https://gemini.example.test')
  // Native validation would fire an untranslated bubble before the page's own
  // messages; the form validates in the page instead.
  assert.equal(form.props.noValidate, true)
})

await check('an unconfigured machine shows an empty address, not a built-in one', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } } }))
  const tree = await mounted.mount()
  const inputs = collectInputs(elements(tree).find((element) => element.type === 'form'))
  // The package ships no endpoint, so nothing may be prefilled here.
  assert.equal(inputs[0].props.value, '')
  assert.equal(inputs[0].props.placeholder, 'https://')
})

await check('no password value is ever rendered back', async () => {
  // The Host's answer is given a password field here: if the page ever read one,
  // this test fails. The old version mocked a response without the secret, so its
  // assertion was true whatever the page did.
  const mounted = mount(() => ({ body: { ...configured, password: 's3cret' } }))
  const tree = await mounted.mount()
  assert.equal(JSON.stringify(tree).includes('s3cret'), false)
  const password = inputOf(tree, 'gmw-password')
  assert.equal(password.props.value, '')
  // A configured machine marks the stored secret with a placeholder instead.
  assert.equal(password.props.placeholder, '••••••••')
})

await check('a live session shows its car and expiry', async () => {
  const expires = Date.now() + 3_600_000
  const mounted = mount(() => ({ body: { ...configured, session: { live: true, car: 'pro-1469', since: Date.now(), expires } } }))
  const tree = await mounted.mount()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('pro-1469'))
  // The expiry is shown as a local date, not as a raw timestamp.
  assert.ok(shown.includes(new Date(expires).toLocaleString()))
})

await check('a session past its expiry is not shown as live', async () => {
  // A held session outlives the page that read it; a green dot on a dead login
  // sends the user to the chat instead of to this page.
  const mounted = mount(() => ({ body: { ...configured, session: { live: true, car: 'pro-1469', since: 1, expires: Date.now() - 1000 } } }))
  const tree = await mounted.mount()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('还没有建立会话'))
  assert.ok(!shown.includes('已连接'))
})

await check('the save button is present and labelled', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: 'https://x.test', userToken: '', hasPassword: false, language: 'zh-CN', session: { live: false } } }))
  const buttons = collectButtons(await mounted.mount())
  assert.ok(buttons.some((element) => element.props.type === 'submit'))
})

await check('the first frame shows a loading line, not a blank page', async () => {
  // A slow Host used to render only the title, which reads as a broken page.
  const React = makeReact()
  const mounted = mount(() => ({ body: configured }), React)
  const tree = React.render(mounted.page, mounted.props())
  assert.ok(texts(tree).join(' ').includes('加载中'))
  mounted.unmount()
})

await check('an unreachable Host renders a retry instead of a blank page', async () => {
  const tree = await mount(() => { throw new TypeError('down') }).mount()
  const shown = texts(tree).join(' ')
  // "Cannot reach the local service", not an empty page.
  assert.ok(shown.includes('无法连接本机服务'))
  const retry = collectButtons(tree)[0]
  assert.equal(texts(retry).join(''), '重试')
})

console.log('interaction')

await check('a late car or plan response cannot bring back a cleared account', async () => {
  for (const op of ['listCars', 'plan']) {
    const gate = deferred()
    const mounted = mount((body) => {
      if (body.op === 'read') return { body: { ...configured, session: { live: op === 'listCars' } } }
      if (body.op === 'forget') return { body: { ok: true, configured: false, userToken: '', session: { live: false } } }
      assert.equal(body.op, op)
      return gate.promise
    })
    let tree = await mounted.mount()
    assert.deepEqual(mounted.calls.map((call) => call.op), ['read', op])
    click(tree, '清除本机账号')
    await mounted.settle()
    // Resolve even after abort, as when fetch has already handed off the body.
    gate.resolve({ body: { ...configured, cars: [{ carId: 'old' }], plan: { tier: 'Pro' } } })
    tree = await mounted.settle()
    assert.equal(inputOf(tree, 'gmw-password').props.placeholder, undefined)
    assert.equal(inputOf(tree, 'gmw-user').props.value, '')
    assert.ok(!texts(tree).includes('已连接'))
    assert.ok(!texts(tree).includes('Pro'))
  }
})

await check('successful account change drops previous cars even when the new list fails', async () => {
  let saved = false
  const mounted = mount(({ op }) => {
    if (op === 'save') saved = true
    if (op === 'listCars') return { body: saved ? { ok: false, error: 'cars-failed' } : { ...configured, cars: [{ carId: 'old' }] } }
    return { body: { ...configured, userToken: saved ? 'bob' : 'alice' } }
  })
  let tree = await mounted.mount()
  assert.ok(texts(tree).includes('old'))
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'bob' } })
  tree = await mounted.settle()
  elements(tree).find((el) => el.type === 'form').props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  assert.ok(texts(tree).includes('获取车道失败'))
  assert.ok(!texts(tree).includes('old'))
  assert.equal(inputOf(tree, 'gmw-user').props.value, 'bob')
})

await check('a failed test of the stored account leaves both drafts intact on tab return', async () => {
  const mounted = mount(({ op }) => {
    if (op === 'test') return { body: { ...configured, ok: false, error: 'login-failed', session: { live: false } } }
    return { body: { ...configured, cars: [] } }
  })
  let tree = await mounted.mount()
  const drafts = { 'gmw-password': 'offline-draft', 'gmw-user': 'editing', 'gmw-max-tokens': '12345' }
  for (const [id, value] of Object.entries(drafts)) inputOf(tree, id).props.onChange({ target: { value } })
  tree = await mounted.settle()
  click(tree, '测试连接')
  tree = await mounted.settle()
  assert.deepEqual(mounted.calls.at(-1), { op: 'test' })
  assert.ok(texts(tree).includes('连接失败'))
  mounted.show()
  tree = await mounted.settle()
  for (const [id, value] of Object.entries(drafts)) assert.equal(inputOf(tree, id).props.value, value)
})

await check('a different account seen on tab return reloads its car list once', async () => {
  let user = 'alice'
  const mounted = mount(() => ({ body: { ...configured, userToken: user, plan: { isLongTerm: true }, cars: [{ carId: `car-${user}` }] } }))
  const before = await mounted.mount()
  assert.ok(texts(before).includes('car-alice'))
  user = 'bob'
  mounted.show()
  let tree = await mounted.settle()
  assert.equal(inputOf(tree, 'gmw-user').props.value, 'bob')
  assert.ok(texts(tree).includes('car-bob'))
  assert.ok(!texts(tree).includes('car-alice'))
  mounted.show()
  tree = await mounted.settle()
  assert.ok(texts(tree).includes('car-bob'))
  assert.deepEqual(mounted.calls.map(({ op }) => op), ['read', 'listCars', 'read', 'listCars', 'read'])
})

await check('a missing plan can be retried on tab return after a transient failure', async () => {
  let attempts = 0
  const read = { ...configured, session: { live: false } }
  const mounted = mount(({ op }) => {
    if (op === 'read') return { body: read }
    if (++attempts === 1) return { body: { ok: false, error: 'plan-failed' } }
    return { body: { ...read, plan: { isLongTerm: true } } }
  })
  assert.ok(!texts(await mounted.mount()).includes('套餐到期'))
  mounted.show()
  assert.ok(texts(await mounted.settle()).includes('长期有效'))
  assert.deepEqual(mounted.calls.map(({ op }) => op), ['read', 'plan', 'read', 'plan'])
})

await check('unmount cancels pending form and switch requests and detaches the visibility listener', async () => {
  for (const label of ['测试连接', '切换']) {
    const gate = deferred()
    let pending
    const mounted = mount(({ op }, _n, signal) => {
      if (op === 'test' || op === 'selectCar') { pending = signal; return gate.promise }
      return { body: { ...configured, cars: [{ carId: 'second' }] } }
    })
    click(await mounted.mount(), label)
    mounted.unmount()
    const count = mounted.calls.length
    mounted.show()
    gate.resolve({ body: configured })
    await new Promise(setImmediate)
    assert.equal(pending.aborted, true)
    assert.equal(mounted.calls.length, count)
  }
})

await check('English retry handles failed HTTP responses even if the JSON claims success', async () => {
  const mounted = mount((_body, count) => count === 1
    ? { status: 403, body: configured }
    : { body: { ...configured, cars: [] } }, makeReact(), 'en')
  const tree = await mounted.mount()
  assert.ok(texts(tree).includes('The local service refused the request'))
  click(tree, 'Retry')
  const retried = await mounted.settle()
  assert.equal(inputOf(retried, 'gmw-user').props.value, 'alice')
})

await check('aborting while reading a response body reports a timeout and offers retry', async () => {
  const mounted = mount(() => ({ json: async () => { throw new DOMException('offline timeout', 'AbortError') } }))
  const shown = texts(await mounted.mount())
  assert.ok(shown.includes('操作超时，请稍后重试'))
  assert.ok(shown.includes('重试'))
})

await check('an empty address is reported before anything is sent', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } } }))
  const tree = await mounted.mount()
  const form = elements(tree).find((element) => element.type === 'form')
  const calls = mounted.calls.length
  form.props.onSubmit({ preventDefault() {} })
  const after = await mounted.settle()
  // Validation happens in the page, in the same order the Host reports it.
  assert.equal(mounted.calls.length, calls)
  assert.ok(texts(after).join(' ').includes('请填写网站地址'))
})

await check('a non-http address is reported without a round trip', async () => {
  const mounted = mount(() => ({ body: { ok: true, configured: false, base: '', userToken: 'alice', hasPassword: true, session: { live: false } } }))
  let tree = await mounted.mount()
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: 'ftp://nope' } })
  tree = await mounted.settle()
  const calls = mounted.calls.length
  elements(tree).find((element) => element.type === 'form').props.onSubmit({ preventDefault() {} })
  const after = await mounted.settle()
  assert.equal(mounted.calls.length, calls)
  assert.ok(texts(after).join(' ').includes('网站地址不正确'))
})

await check('malformed addresses and unsupported URL components stay local and mark the address field', async () => {
  const mounted = mount(() => ({ body: { ...configured, cars: [] } }))
  let tree = await mounted.mount()
  const initialCalls = mounted.calls.length
  for (const value of ['https://', 'https://x.test/?a=1', 'https://x.test/#part', 'https://user@x.test']) {
    inputOf(tree, 'gmw-base').props.onChange({ target: { value } })
    tree = await mounted.settle()
    elements(tree).find((el) => el.type === 'form').props.onSubmit({ preventDefault() {} })
    tree = await mounted.settle()
    assert.equal(mounted.calls.length, initialCalls)
    const field = inputOf(tree, 'gmw-base')
    assert.equal(field.props['aria-invalid'], 'true')
    assert.match(field.props['aria-describedby'], /gmw-base-error/)
  }
})

await check('password reuse and the saved-password hint follow the normalized site origin', async () => {
  const mounted = mount(() => ({ body: { ...configured, cars: [] } }))
  let tree = await mounted.mount()
  const change = async value => {
    inputOf(tree, 'gmw-base').props.onChange({ target: { value } })
    tree = await mounted.settle()
    return inputOf(tree, 'gmw-password').props.placeholder
  }
  const submit = async () => {
    elements(tree).find(el => el.type === 'form').props.onSubmit({ preventDefault() {} })
    tree = await mounted.settle()
  }
  assert.equal(await change('https://second.test'), undefined)
  await submit()
  assert.equal(inputOf(tree, 'gmw-password').props['aria-invalid'], 'true')
  assert.ok(!mounted.calls.some(c => c.op === 'save'))
  assert.equal(await change('https://GEMINI.example.test:443/path'), '••••••••')
  await submit()
  assert.equal(mounted.calls.find(c => c.op === 'save')?.password, '')
})

await check('a failed save adopts the Host state it comes with', async () => {
  // The Host writes the account and drops the session before it tries to log in,
  // so a rejected login still changes this machine. Dropping that answer left the
  // page showing a green session and hiding the clear/test buttons.
  let read = { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } }
  const mounted = mount((body) => {
    if (body.op === 'read') return { body: read }
    return {
      body: {
        ok: false,
        error: 'login-failed',
        message: 'login rejected: wrong password',
        configured: true,
        base: 'https://gemini.example.test',
        userToken: 'alice',
        hasPassword: true,
        session: { live: false },
      },
    }
  })
  let tree = await mounted.mount()
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: 'https://gemini.example.test' } })
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'alice' } })
  inputOf(tree, 'gmw-password').props.onChange({ target: { value: 's3cret' } })
  tree = await mounted.settle()
  await elements(tree).find((element) => element.type === 'form').props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  const shown = texts(tree).join(' ')
  // The site's own reason reaches the user, and the new state is on the page.
  assert.ok(shown.includes('连接失败'))
  assert.ok(shown.includes('wrong password'))
  // The stored secret is no longer in the form.
  assert.equal(inputOf(tree, 'gmw-password').props.value, '')
  // The Host's state is adopted, so the clear button is offered now.
  assert.ok(collectButtons(tree).some((element) => texts(element).join('') === '清除本机账号'))
})

await check('a successful save clears the password field and shows the notice', async () => {
  const mounted = mount((body) => {
    if (body.op === 'save') return { body: configured }
    if (body.op === 'listCars') return { body: { ...configured, cars: [] } }
    return { body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } } }
  })
  let tree = await mounted.mount()
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: 'https://gemini.example.test' } })
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'alice' } })
  inputOf(tree, 'gmw-password').props.onChange({ target: { value: 's3cret' } })
  tree = await mounted.settle()
  await elements(tree).find((element) => element.type === 'form').props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('连接正常'))
  assert.equal(inputOf(tree, 'gmw-password').props.value, '')
  // The wire body carried the password the user typed.
  const save = mounted.calls.find((call) => call.op === 'save')
  assert.equal(save.password, 's3cret')
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'new-draft' } })
  assert.ok(!texts(await mounted.settle()).join(' ').includes('连接正常'))
})

await check('the test button reconnects with the stored account', async () => {
  const mounted = mount((body) => {
    if (body.op === 'test') return { body: configured }
    return { body: configured }
  })
  const tree = await mounted.mount()
  const test = collectButtons(tree).find((element) => texts(element).join('') === '测试连接')
  assert.ok(test !== undefined)
  await test.props.onClick()
  const after = await mounted.settle()
  assert.ok(mounted.calls.some((call) => call.op === 'test'))
  assert.ok(texts(after).join(' ').includes('连接正常'))
})

await check('clearing the account shows the cleared state', async () => {
  const mounted = mount((body) => {
    if (body.op === 'forget') {
      return { body: { ok: true, configured: false, base: 'https://gemini.example.test', userToken: '', hasPassword: false, session: { live: false } } }
    }
    return { body: configured }
  })
  const tree = await mounted.mount()
  const forget = collectButtons(tree).find((element) => texts(element).join('') === '清除本机账号')
  assert.ok(forget !== undefined)
  await forget.props.onClick()
  const after = await mounted.settle()
  // No password is stored any more, so the field is back to its first-time hint.
  assert.equal(inputOf(after, 'gmw-password').props.placeholder, undefined)
  assert.ok(mounted.calls.some((call) => call.op === 'forget'))
})

await check('window limits render defaults, validate, and save via saveLimits', async () => {
  const mounted = mount((body) => {
    if (body.op === 'saveLimits') return { body: { ...configured, contextWindow: body.contextWindow, maxTokens: body.maxTokens } }
    return { body: configured }
  })
  let tree = await mounted.mount()
  assert.equal(inputOf(tree, 'gmw-context-window').props.value, '400000')
  assert.equal(inputOf(tree, 'gmw-max-tokens').props.value, '128000')
  const forms = elements(tree).filter((element) => element.type === 'form')
  assert.equal(forms.length, 2)
  inputOf(tree, 'gmw-max-tokens').props.onChange({ target: { value: '500000' } })
  tree = await mounted.settle()
  const callsBefore = mounted.calls.length
  elements(tree).filter((element) => element.type === 'form')[1].props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  assert.equal(mounted.calls.length, callsBefore)
  assert.ok(texts(tree).join(' ').includes('输出窗口必须小于总窗口'))
  inputOf(tree, 'gmw-context-window').props.onChange({ target: { value: '500000' } })
  inputOf(tree, 'gmw-max-tokens').props.onChange({ target: { value: '128000' } })
  tree = await mounted.settle()
  await elements(tree).filter((element) => element.type === 'form')[1].props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  const saved = mounted.calls.find((call) => call.op === 'saveLimits')
  assert.deepEqual(saved, { op: 'saveLimits', contextWindow: 500_000, maxTokens: 128_000 })
  assert.ok(texts(tree).join(' ').includes('窗口设置已保存'))
  inputOf(tree, 'gmw-max-tokens').props.onChange({ target: { value: '2048' } })
  assert.ok(!texts(await mounted.settle()).join(' ').includes('窗口设置已保存'))
})

await check('DSH 0.4 default headroom is advisory only for valid window settings, in both locales', async () => {
  for (const language of ['zh', 'en']) {
    const mounted = mount(body => ({ body: body.op === 'saveLimits' ? { ...configured, ...body } : configured }), undefined, language)
    let tree = await mounted.mount()
    const submit = () => elements(tree).filter(e => e.type === 'form')[1].props.onSubmit({ preventDefault() {} })
    const saves = () => mounted.calls.filter(c => c.op === 'saveLimits')
    inputOf(tree, 'gmw-context-window').props.onChange({ target: { value: '100000' } })
    for (const [value, warn] of [['', false], ['0', false], ['100000', false], ['21981', false],
      ['34463', false], ['34465', true], ['34464', true]]) {
      inputOf(tree, 'gmw-max-tokens').props.onChange({ target: { value } })
      tree = await mounted.settle()
      const hints = elements(tree).filter(e => e.props.role === 'status' && texts(e).join(' ').includes('65,536'))
      assert.equal(hints.length, Number(warn), `${language}: ${value}`)
      if (warn) assert.match(texts(hints[0]).join(' '), language === 'zh' ? /可以保存.*大于 65,536/ : /can save.*more than 65,536/)
      if (value === '100000') {
        submit()
        tree = await mounted.settle()
        assert.equal(saves().length, 0)
      }
    }
    submit()
    await mounted.settle()
    assert.deepEqual(saves(), [{ op: 'saveLimits', contextWindow: 100_000, maxTokens: 34_464 }])
  }
})

await check('a second click while a login is in flight starts nothing', async () => {
  // Two clicks land in the same tick, before any re-render can disable the
  // button; each used to start a full login.
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let saves = 0
  const mounted = mount(async (body) => {
    if (body.op !== 'save') return { body: configured }
    saves++
    await gate
    return { body: configured }
  })
  let tree = await mounted.mount()
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: 'https://gemini.example.test' } })
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'alice' } })
  inputOf(tree, 'gmw-password').props.onChange({ target: { value: 's3cret' } })
  tree = await mounted.settle()
  const submit = elements(tree).find((element) => element.type === 'form').props.onSubmit
  submit({ preventDefault() {} })
  submit({ preventDefault() {} })
  await new Promise(setImmediate)
  assert.equal(saves, 1)
  release()
  await mounted.settle()
})

await check('a 401 without a JSON body is reported as refused, not unreachable', async () => {
  const tree = await mount(() => ({ status: 401, json: async () => { throw new Error('not json') } })).mount()
  // "The local service refused the request" — not "cannot reach the local service".
  assert.ok(texts(tree).join(' ').includes('本机服务拒绝了这个请求'))
})

await check('available cars render with quota and manual switch updates active car', async () => {
  const carList = [
    { carId: 'pro-1469', fiveHourRemaining: 95, weeklyRemaining: 88, cooldownUntil: null },
    { carId: 'pro-2002', fiveHourRemaining: 70, weeklyRemaining: 65, cooldownUntil: Date.now() + 45_000 },
    { carId: 'pro-3003', fiveHourRemaining: 60, weeklyRemaining: 55, cooldownUntil: Date.now() + 58 * 60_000 },
  ]
  const mounted = mount((body) => {
    if (body.op === 'listCars') return { body: { ...configured, cars: carList } }
    if (body.op === 'selectCar') {
      return { body: { ...configured, session: { ...configured.session, car: body.carId } } }
    }
    return { body: configured }
  })
  let tree = await mounted.mount()
  // Let the auto-triggered listCars settle as well.
  tree = await mounted.settle()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('可用车道 (3)'))
  assert.ok(shown.includes('pro-1469'))
  assert.ok(shown.includes('pro-2002'))
  assert.ok(shown.includes('pro-3003'))
  assert.ok(shown.includes('5小时 95% · 7天 88%'))
  assert.ok(shown.includes('当前'))
  assert.ok(/冷却中 \(\d{1,2}s\)/.test(shown), `expected seconds cooldown label, got: ${shown}`)
  assert.ok(/冷却中 \(58m\)/.test(shown), `expected minutes cooldown label, got: ${shown}`)
  const switchBtn = collectButtons(tree).find((element) => texts(element).join('') === '切换')
  assert.ok(switchBtn !== undefined)
  await switchBtn.props.onClick()
  tree = await mounted.settle()
  const selectCall = mounted.calls.find((call) => call.op === 'selectCar')
  assert.deepEqual(selectCall, { op: 'selectCar', carId: 'pro-2002' })
  assert.ok(texts(tree).join(' ').includes('已切换到车道 pro-2002'))
})

await check('failed save clears stale car list so old account cars are not shown', async () => {
  let failSave = false
  const mounted = mount((body) => {
    if (body.op === 'listCars') {
      return { body: { ...configured, cars: [{ carId: 'stale-car', fiveHourRemaining: 90, weeklyRemaining: 90, cooldownUntil: null }] } }
    }
    if (body.op === 'save' && failSave) {
      return { status: 400, body: { ...configured, ok: false, session: { live: false }, error: 'login rejected' } }
    }
    return { body: configured }
  })
  await mounted.mount()
  let tree = await mounted.settle()
  assert.ok(texts(tree).join(' ').includes('stale-car'))
  failSave = true
  const saveForm = elements(tree).find((el) => el.type === 'form')
  assert.ok(saveForm !== undefined)
  await saveForm.props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  assert.equal(texts(tree).join(' ').includes('stale-car'), false, 'stale car list cleared after failed save')
})

await check('plan expiry renders tier, remaining days, expired, and unsubscribed states', async () => {
  const future = new Date(Date.now() + 5 * 86_400_000 + 3_600_000)
  const pad = (n) => String(n).padStart(2, '0')
  const futureStr = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())} ${pad(future.getHours())}:${pad(future.getMinutes())}:${pad(future.getSeconds())}`
  const mounted = mount(() => ({
    body: {
      ...configured,
      plan: { expireTime: futureStr, active: true, isLongTerm: false, tier: 'Pro' },
    },
  }))
  const tree = await mounted.mount()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('套餐到期'))
  assert.ok(shown.includes('Pro'))
  assert.ok(shown.includes('剩余 5 天'))

  // Expired plan still shows even when the session is not live.
  const expiredMounted = mount((body) => {
    if (body.op === 'plan') {
      return { body: { ...configured, session: { live: false }, plan: { expireTime: '2020-01-01 00:00:00', active: false, isLongTerm: false, tier: 'Pro' } } }
    }
    return { body: { ...configured, session: { live: false } } }
  })
  await expiredMounted.mount()
  const expiredTree = await expiredMounted.settle()
  const expiredText = texts(expiredTree).join(' ')
  assert.ok(expiredText.includes('套餐到期'))
  assert.ok(expiredText.includes('已过期'))
})

await check('validation failure clears stale success notice', async () => {
  const mounted = mount((body) => {
    if (body.op === 'read' || body.op === 'save') return { body: configured }
    return { body: { ...configured, cars: [] } }
  })
  let tree = await mounted.mount()
  // Trigger save to show success notice.
  const form = elements(tree).find((e) => e.type === 'form')
  form.props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  assert.ok(texts(tree).join(' ').includes('连接正常'))
  // Clear base and submit again: stale green notice must disappear.
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: '' } })
  tree = await mounted.settle()
  elements(tree).find((e) => e.type === 'form').props.onSubmit({ preventDefault() {} })
  tree = await mounted.settle()
  assert.ok(!texts(tree).join(' ').includes('连接正常'), 'stale notice cleared on validation error')
  assert.ok(texts(tree).join(' ').includes('请填写网站地址'))
})

console.log('locales')

await check('both dictionaries carry the same keys', async () => {
  const { module } = loadClient()
  let dictionaries
  module.apply({
    locale: { register: (_ns, values) => { dictionaries = values }, bind: () => (key) => key },
    slots: { inject: (name, run) => run(), register: () => {} },
    effect: (factory) => { factory() },
  })
  const { zh, en } = dictionaries
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  const placeholders = (value) => (value.match(/\{\w+\}/g) ?? []).sort()
  for (const key of Object.keys(zh)) {
    assert.ok(zh[key].trim() && en[key].trim(), `empty translation for ${key}`)
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `placeholders for ${key}`)
  }
})

await check('the locale bundle files parse and agree with the dictionaries', async () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  const zhFile = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8'))
  const enFile = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8'))
  assert.equal(zhFile.meta.title, 'Gemini-Web')
  assert.equal(enFile.meta.title, 'Gemini-Web')
  assert.match(zhFile.meta.description, /保存并连接/)
  assert.match(enFile.meta.description, /Save and connect/)
  for (const { meta } of [zhFile, enFile]) {
    const detail = meta.detail ?? 'README.md'
    assert.ok(readFileSync(new URL(`./${detail}`, import.meta.url), 'utf8').trim().length > 0)
  }
})

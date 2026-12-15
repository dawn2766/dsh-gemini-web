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
import { readFileSync } from 'node:fs'

let checks = 0
const check = async (name, run) => {
  await run()
  checks++
  console.log(`  ok  ${name}`)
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
        hook.run()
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
function loadClient(react = makeReact()) {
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
  // The shell defines this global; the module body registers itself through it.
  globalThis.window = window
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', source)(window, globalThis.document)
  return { id: loaded.id, module: loaded.module, React: react }
}

/** A stub Host: each request is answered by `answer`, and every call is recorded. */
function hostStub(answer, React) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    const reply = await answer(body, calls.length)
    return { ok: reply.status === undefined || reply.status < 400, status: reply.status ?? 200, json: async () => reply.body }
  }
  return { calls, loadClient: () => loadClient(React) }
}

/** Mount the page against a Host stub. */
function mount(answer, React = makeReact()) {
  const host = hostStub(answer, React)
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => { applied.push({ ns, dictionaries }) },
      bind: () => (key) => {
        // The page asks its own dictionary by key; a miss is a bug the test sees.
        const dictionary = applied[0].dictionaries.zh
        const value = dictionary[key]
        if (value === undefined) throw new Error(`missing zh key: ${key}`)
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
  // The module must be loaded with the same React instance that renders it, or
  // its hooks land on a different runtime than the tree.
  host.loadClient().module.apply(ctx)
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
    calls: host.calls,
    /** Render, let the mount read settle, then render what the user sees. */
    mount: async () => {
      React.render(inner, props())
      // The mount effect starts the Host read; its state lands after a turn.
      await new Promise((resolve) => setTimeout(resolve, 0))
      return React.flush(inner, props())
    },
    /** Run an async interaction, then render what the user sees. */
    settle: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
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
})

await check('an unreachable Host renders a retry instead of a blank page', async () => {
  globalThis.fetch = async () => { throw Object.assign(new Error('down'), { name: 'TypeError' }) }
  const React = makeReact()
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => applied.push({ ns, dictionaries }),
      bind: () => (key) => applied[0].dictionaries.zh[key] ?? key,
    },
    slots: {
      inject: (name, run) => run(),
      register: (definition, component) => { registered.push({ name: definition.name, definition, component }) },
    },
    effect: (factory) => { factory() },
  }
  loadClient(React).module.apply(ctx)
  const section = registered.find((entry) => entry.name === 'plugins.bundle.config').component
  const props = { t: ctx.locale.bind(), view: 'page' }
  // The registered entry is a thin wrapper; the page itself must be the rendered
  // component, or its mount effect never runs.
  const page = elements(section(props)).find((element) => typeof element.type === 'function').type
  React.render(page, props)
  // The failed read lands after a turn, exactly like a slow Host.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tree = React.flush(page, props)
  const shown = texts(tree).join(' ')
  // "Cannot reach the local service", not an empty page.
  assert.ok(shown.includes('无法连接本机服务'))
  const retry = collectButtons(tree)[0]
  assert.equal(texts(retry).join(''), '重试')
})

console.log('interaction')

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
  await new Promise((resolve) => setTimeout(resolve, 0))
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
    return { body: { ok: true, configured: false, base: '', userToken: '', hasPassword: false, session: { live: false } } }
  })
  let tree = await mounted.mount()
  inputOf(tree, 'gmw-base').props.onChange({ target: { value: 'https://gemini.example.test' } })
  inputOf(tree, 'gmw-user').props.onChange({ target: { value: 'alice' } })
  inputOf(tree, 'gmw-password').props.onChange({ target: { value: 's3cret' } })
  tree = await mounted.settle()
  await elements(tree).find((element) => element.type === 'form').props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await mounted.settle()
  const shown = texts(tree).join(' ')
  assert.ok(shown.includes('连接正常'))
  assert.equal(inputOf(tree, 'gmw-password').props.value, '')
  // The wire body carried the password the user typed.
  const save = mounted.calls.find((call) => call.op === 'save')
  assert.equal(save.password, 's3cret')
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
  await new Promise((resolve) => setTimeout(resolve, 0))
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
  await new Promise((resolve) => setTimeout(resolve, 0))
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
  assert.ok(texts(tree).join(' ').includes('输出窗口不能大于总窗口'))
  inputOf(tree, 'gmw-context-window').props.onChange({ target: { value: '500000' } })
  inputOf(tree, 'gmw-max-tokens').props.onChange({ target: { value: '128000' } })
  tree = await mounted.settle()
  await elements(tree).filter((element) => element.type === 'form')[1].props.onSubmit({ preventDefault() {} })
  await new Promise((resolve) => setTimeout(resolve, 0))
  tree = await mounted.settle()
  const saved = mounted.calls.find((call) => call.op === 'saveLimits')
  assert.deepEqual(saved, { op: 'saveLimits', contextWindow: 500_000, maxTokens: 128_000 })
  assert.ok(texts(tree).join(' ').includes('窗口设置已保存'))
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
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(saves, 1)
  release()
  await mounted.settle()
})

await check('a 401 without a JSON body is reported as refused, not unreachable', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => { throw new Error('not json') },
  })
  const React = makeReact()
  const registered = []
  const applied = []
  const ctx = {
    locale: {
      register: (ns, dictionaries) => applied.push({ ns, dictionaries }),
      bind: () => (key) => applied[0].dictionaries.zh[key] ?? key,
    },
    slots: {
      inject: (name, run) => run(),
      register: (definition, component) => { registered.push({ name: definition.name, definition, component }) },
    },
    effect: (factory) => { factory() },
  }
  loadClient(React).module.apply(ctx)
  const section = registered.find((entry) => entry.name === 'plugins.bundle.config').component
  const props = { t: ctx.locale.bind(), view: 'page' }
  const page = elements(section(props)).find((element) => typeof element.type === 'function').type
  React.render(page, props)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const tree = React.flush(page, props)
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
  await new Promise((resolve) => setTimeout(resolve, 0))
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
  await new Promise((resolve) => setTimeout(resolve, 0))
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
  module.apply({
    locale: { register: (_ns, dictionaries) => { globalThis.__dicts = dictionaries }, bind: () => (key) => key },
    slots: { inject: (name, run) => run(), register: () => {} },
    effect: (factory) => { factory() },
  })
  const { zh, en } = globalThis.__dicts
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [key, value] of Object.entries(zh)) assert.ok(value.length > 0, `empty zh value for ${key}`)
  for (const [key, value] of Object.entries(en)) assert.ok(value.length > 0, `empty en value for ${key}`)
})

await check('the locale bundle files parse and agree with the dictionaries', async () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  const zhFile = JSON.parse(readFileSync(new URL('./locale/zh.json', import.meta.url), 'utf8'))
  const enFile = JSON.parse(readFileSync(new URL('./locale/en.json', import.meta.url), 'utf8'))
  assert.equal(zhFile.meta.title, 'Gemini-Web')
  assert.equal(enFile.meta.title, 'Gemini-Web')
  assert.ok(zhFile.meta.description.length > 0)
  assert.ok(enFile.meta.description.length > 0)
  assert.ok(readFileSync(new URL(`./${zhFile.meta.detail}`, import.meta.url), 'utf8').trim().length > 0)
  assert.ok(readFileSync(new URL(`./${enFile.meta.detail}`, import.meta.url), 'utf8').trim().length > 0)
})

console.log(`\n${checks} checks passed`)

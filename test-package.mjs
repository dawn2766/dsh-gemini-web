/** Offline consumer smoke test. Run with `node test-package.mjs`. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkg = '@dawn2766/dsh-gemini-web'
const files = [
  'package.json', 'README.md', 'index.js', 'client.js', 'icon.svg', 'cordis.patch.yml',
  'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md', 'docs/INTRO.en.md', 'docs/INTRO.zh.md', 'docs/AUDIT-2.9.0.md',
  'src/adapter.mjs', 'src/attachments.mjs', 'src/context.mjs', 'src/failure.mjs', 'src/links.mjs',
  'src/media.mjs', 'src/output.mjs', 'src/recovery.mjs', 'src/replay.mjs', 'src/session.mjs', 'src/site.mjs', 'src/stream.mjs', 'src/tools.mjs',
]

function installAndRun(cwd) {
  // Keep npm's configuration, logs and cache inside the disposable consumer.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TMPDIR: cwd, TMP: cwd, TEMP: cwd,
    npm_config_userconfig: join(cwd, 'user.npmrc'), npm_config_globalconfig: join(cwd, 'global.npmrc'),
    npm_config_cache: join(cwd, 'cache'), npm_config_update_notifier: 'false',
  }
  // Invoke npm's JS entry directly on Windows so paths never pass through cmd.exe.
  const cli = process.env.npm_execpath?.endsWith('npm-cli.js') ? process.env.npm_execpath
    : process.platform === 'win32' ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : null
  const npm = (...args) => execFileSync(cli ? process.execPath : 'npm', [
    ...(cli ? [cli] : []), ...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
  ], { cwd, env, encoding: 'utf8', timeout: 60_000 })

  writeFileSync(join(cwd, 'package.json'), '{"private":true}')
  const [pack] = JSON.parse(npm('pack', '--json', fileURLToPath(new URL('.', import.meta.url))))
  assert.equal(pack.name, pkg)
  assert.deepEqual(pack.files.map(file => file.path).sort(), files.sort())
  npm('install', `./${pack.filename}`, '--no-save', '--no-package-lock')
  const manifest = JSON.parse(readFileSync(join(cwd, 'node_modules', pkg, 'package.json'), 'utf8'))
  assert.equal(manifest.name, pkg)
  assert.equal(manifest.version, pack.version)
  assert.equal(manifest.engines.dsh, '^0.4.0-alpha.1')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')

  // A bare import in the checkout would resolve to the package's own source.
  copyFileSync(new URL(import.meta.url), join(cwd, 'test-package.mjs'))
  execFileSync(process.execPath, ['--unhandled-rejections=strict', 'test-package.mjs', '--host'],
    { cwd, env, stdio: 'inherit', timeout: 20_000 })
  console.log(`OK ${pack.id} (${files.length} files) - offline install, DSH registration, models and two turns`)
}

async function smokeHost() {
  const base = 'https://offline.invalid'
  const { version } = JSON.parse(readFileSync(join(process.cwd(), 'node_modules', pkg, 'package.json'), 'utf8'))
  const calls = []
  globalThis.fetch = async (url, init) => {
    const { origin, pathname } = new URL(url)
    assert.equal(origin, base)
    assert.ok(init.headers['user-agent'].endsWith(` dsh-gemini-web/${version} (+https://github.com/dawn2766/dsh-gemini-web)`))
    switch (pathname) {
      case '/frontend-api/login': return Response.json({ code: 1 }, { headers: { 'set-cookie': 'demo=offline' } })
      case '/frontend-api/getme': return Response.json({ code: 1, data: { isGeminiPro: true } })
      case '/frontend-api/geminiCarpage': return Response.json({ code: 1, data: { list: [{ carID: 'demo', status: 1 }] } })
      case '/auth/loginSession': return Response.json({ code: 1, data: '/app' })
      case '/app/': return Response.json({ SNlM0e: 'a', FdrFJe: 'f', cfb2h: 'b' })
      case '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate': {
        assert.equal(init.method, 'POST')
        assert.equal(init.headers.cookie, 'demo=offline')
        const body = new URLSearchParams(init.body)
        assert.equal(body.get('at'), 'a')
        const inner = JSON.parse(JSON.parse(body.get('f.req'))[1])
        const n = calls.push({ prompt: inner[0][0], thread: inner[2] })
        const data = [null, ['conv', `r${n}`], null, null, [['rc', [`reply-${n}`]]]]
        return new Response(`)]}'\n\n${JSON.stringify([['wrb.fr', null, JSON.stringify(data)]])}\n`)
      }
      default: assert.fail(`Unexpected request: ${pathname}`)
    }
  }

  const { name, inject, apply } = await import(pkg)
  assert.equal(name, 'dsh-gemini-web')
  assert.deepEqual(inject, ['llm', 'credentials', 'attachments'])
  let record = { kind: 'grant', payload: { base, userToken: 'demo', password: 'offline' } }
  const credentials = {
    readRecord: async key => key === `${name}/account` ? record : undefined,
    async modifyRecord(key, mutate) {
      assert.equal(key, `${name}/account`)
      record = await mutate(record) ?? record
      return record
    },
  }
  const provider = 'gemini-web', model = 'gemini-neon'
  const disposers = []
  let adapter, route
  try {
    apply({
      get: key => key === 'credentials' ? credentials : undefined,
      effect(factory) {
        const dispose = factory()
        disposers.push(dispose)
        return dispose
      },
      inject(services, run) { if (services.includes('webServer')) run(this) },
      webServer: { register(value) { route = value; return () => { route = undefined } } },
      llm: { registerAdapter(ids, value) {
        assert.deepEqual(ids, [provider])
        assert.equal(adapter, undefined)
        adapter = value
        return () => { adapter = undefined }
      } },
    })
    assert.equal(route.path, '/__dsh-gemini-web/api')
    assert.equal(route.auth, 'required')
    assert.equal(adapter.providerInfo(provider).id, provider)
    const models = await adapter.listModels(provider)
    assert.deepEqual(models.map(m => m.id), ['gemini-auto', 'gemini-helium', 'gemini-neon'])
    assert.ok(models.every(m => m.provider === provider && m.name.length > 0))

    const messages = []
    for (const n of [1, 2]) {
      messages.push({ role: 'user', content: [{ type: 'text', text: `question-${n}` }] })
      const events = []
      for await (const event of adapter.stream({ provider, model, sessionId: 'demo', messages })) events.push(event)
      assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), `reply-${n}`)
      assert.deepEqual(events.at(-1), { type: 'finish', reason: { kind: 'stop' } })
      const content = events.filter(e => e.type === 'block-end').map(e => e.block)
      assert.deepEqual(content.map(block => block.text), [`reply-${n}`])
      messages.push({ role: 'assistant', source: { kind: 'model', provider, model }, content })
    }
    assert.deepEqual(calls.map(c => c.thread), [null, ['conv', 'r1']])
    assert.match(calls[0].prompt, /question-1/)
    assert.match(calls[1].prompt, /question-2/)
    assert.doesNotMatch(calls[1].prompt, /question-1|reply-1/)
  } finally {
    for (const dispose of disposers.reverse()) dispose()
  }
  assert.equal(adapter, undefined)
  assert.equal(route, undefined)
}

if (process.argv[2] === '--host') {
  await smokeHost()
} else {
  const cwd = mkdtempSync(join(tmpdir(), 'gemini-web-pack-'))
  try {
    installAndRun(cwd)
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

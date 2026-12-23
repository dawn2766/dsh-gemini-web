// Standalone, synthetic adapter tests. Run with `node test-tool-regression.mjs`.
// Append --bench to run the timing probes instead of the regression suite.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { beforeEach, test } from 'node:test'
import { GeminiWebAdapter } from './src/adapter.mjs'

const tools = [{ name: 'read', parameters: { type: 'object', required: ['path'] } }]
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const initial = [user('Check the supplied examples.')]
const call = (name, args) => ({ name, arguments: args })
const read = (path) => call('read', { path })
const attach = (path) => call('attach_media', { paths: [path] })
const changeCar = call('switch_car', { car_id: 'second', reason: 'fixture' })
const envelope = (...calls) => JSON.stringify({ tool_calls: calls })
const fence = (...calls) => '```tool_calls\n' + envelope(...calls) + '\n```'
const notice = 'End of tool calls.'
const lead = 'Here is the requested progress update for this step: '
const base = 'https://bridge.invalid'
const target = 'https://docs.invalid/guide'
const rewritten = `${base}/search?q=${encodeURIComponent(target)}`
const fixed = read('fixed.txt')
const prefixes = (text) => Array.from({ length: text.length }, (_, i) => text.slice(0, i + 1))

beforeEach((t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network disabled in offline tests'))
})

// One script entry per upstream turn. An array contains cumulative snapshots,
// including replacements. The last snapshot is the settled response.
function fixture(script, { noThread = false, finalOnly = false, roundSteps = [], origin = base } = {}) {
  const requests = [], reads = [], uploads = [], switches = []
  let current = { base: origin, cookies: [], carId: 'first', epoch: 1 }
  const adapter = new GeminiWebAdapter({
    sessions: {
      get current() { return current },
      ensure: async () => current,
      warm() {},
      async selectCar(carId) {
        switches.push(carId)
        current = { ...current, carId, epoch: current.epoch + 1 }
        return current
      },
    },
    readAccount: async () => ({ language: 'en' }),
    mediaDir: resolve('synthetic-workspace'), // lexical path only
    readImage: async () => undefined,
    readFile: async () => undefined,
    async readLocalFile({ name, mediaType }) {
      reads.push(name)
      if (name === 'missing.pdf') return undefined
      return { name, mediaType, data: Uint8Array.of(1, 2, 3) }
    },
    site: {
      async uploadImage(_base, _cookies, { name, mediaType }) {
        uploads.push(name)
        return [[[`/memory/${name}`, 1, null, mediaType, 'fixture'], name]]
      },
      async streamTurn(session, { inner }, grow) {
        const i = requests.length
        const request = { prompt: inner[0][0], files: inner[0][3], thread: inner[2], car: session.carId }
        requests.push(request)
        assert.ok(i < script.length, `unexpected upstream turn ${i + 1}`)
        const frames = Array.isArray(script[i]) ? script[i] : [script[i]]
        const steps = roundSteps[i] ?? []
        const start = performance.now()
        if (!finalOnly) {
          for (const text of frames) grow({ text, media: [], steps })
        }
        request.growMs = performance.now() - start
        return { text: frames.at(-1), media: [], steps, ...(noThread ? {} : { conv: 'c', resp: `r${i + 1}` }) }
      },
    },
  })
  async function run(options = {}, events = []) {
    for await (const event of adapter.generate({
      model: 'gemini-neon', sessionId: 'offline', messages: initial, tools, ...options,
    })) events.push(event)
    return events
  }
  return { run, requests, reads, uploads, switches }
}

// Compare the client-visible stream, the saved transcript and the actual calls.
// Ignore random ids in expectations, but verify they agree across the wire.
function expectReply(events, prose, calls = []) {
  const blocks = events.filter(e => e.type === 'block-end').map(e => e.block)
  const kinds = [...(prose ? ['text'] : []), ...calls.map(() => 'tool-call')]
  assert.deepEqual(blocks.map(b => b.type), kinds)
  const starts = events.filter(e => e.type === 'block-start')
  assert.deepEqual(starts.map(e => e.blockType), kinds)
  assert.equal(new Set(starts.map(e => e.index)).size, kinds.length)
  for (const { index, blockType } of starts) {
    const parts = events.filter(e => e.index === index)
    assert.equal(parts[0].type, 'block-start')
    assert.equal(parts.at(-1).type, 'block-end')
    assert.equal(parts.at(-1).block.type, blockType)
    assert.ok(parts.slice(1, -1).every(e => e.type === `${blockType}-delta`))
  }
  const deltas = events.filter(e => e.type === 'text-delta').map(e => e.text).join('')
  assert.equal(deltas, blocks.find(b => b.type === 'text')?.text ?? '', 'text deltas must equal block-end')
  assert.equal(deltas, prose, 'visible prose')
  const sent = events.filter(e => e.type === 'tool-call-delta')
  const ended = blocks.filter(b => b.type === 'tool-call')
  assert.equal(new Set(ended.map(b => b.id)).size, calls.length)
  assert.deepEqual(sent.map(e => [e.id, e.name, e.argumentsDelta]), ended.map(b => [b.id, b.name, b.arguments]))
  assert.deepEqual(ended.map(b => call(b.name, JSON.parse(b.arguments))), calls)
  assert.deepEqual(events.filter(e => e.type === 'finish').map(e => e.reason.kind), [calls.length ? 'tool-calls' : 'stop'])
  return blocks
}

function followUp(blocks) {
  const external = blocks.find(b => b.type === 'tool-call')
  return { messages: [...initial, { role: 'assistant', content: blocks },
    { role: 'tool', toolCallId: external.id, content: [{ type: 'text', text: 'synthetic read result' }] }] }
}

// Each upstream frame is a cumulative snapshot, including on rewrites.
function* partitions(text) {
  yield [text]
  for (let i = 1; i < text.length; i++) yield [text.slice(0, i), text]
  yield prefixes(text)
}

function regressions() {
  test('every cut matches final-only prose, actual calls and private side effects', async t => {
    const origin = 'https://chat.example.test'
    const done = '完成。'
    const file = attach('a.pdf'), external = read('a.txt')
    const note = (s, ...calls) => s + '\n' + fence(...calls)
    const link = '[图](https://www.google.com/search?q=d/a.md)'
    const restored = '[图](d/a.md)'
    let cases = 0, cuts = 0, controls = 0
    async function verify(text, expected = text, { prior = [], calls = [], upload = false, disabled = false } = {}) {
      cases++
      async function check(frames, finalOnly = false) {
        const script = [...prior, frames, ...(upload ? [done] : [])]
        const f = fixture(script, { finalOnly, origin })
        try {
          const blocks = expectReply(await f.run(disabled ? { tools: [] } : {}), expected, calls)
          if (upload && calls.length) {
            assert.deepEqual(f.uploads, [])
            expectReply(await f.run(followUp(blocks)), done)
          }
          const files = upload ? ['a.pdf'] : []
          assert.deepEqual([f.reads, f.uploads, f.switches], [files, files, []])
          assert.equal(f.requests.length, script.length)
        } catch (error) {
          const mode = finalOnly ? 'final' : frames.length === 1 ? 'whole'
            : frames.length === 2 ? `cut ${frames[0].length}` : 'prefixes'
          error.message = `case ${cases}, ${mode}: ${error.message}`
          throw error
        }
        if (frames.length === 2) cuts++
        else controls++
      }
      await check([text], true)
      for (const frames of partitions(text)) await check(frames)
    }
    for (const action of [file, external]) await verify('示例：\n\n' + fence(action).replace(/^/gm, '    '))
    const inline = '```a``b``` 是列名。'
    await verify(note(inline, external), inline, { calls: [external] })
    for (const marker of ['~~~', '````']) await verify(marker + 'markdown\n' + fence(file) + '\n' + marker)
    await verify('示例：\n' + fence(external).replace('```tool_calls', '```json'))
    for (const format of [fence, envelope]) await verify(format(external) + '\n以上只说明格式。')
    const long = '0123456789'.repeat(4) + ' 参考 [1]'
    await verify(note(long, external).replaceAll('\n', '\r\n'), long, { calls: [external] })
    await verify(note('检查。', file, external), '检查。', { calls: [external], upload: true })
    await verify(fence(file), fence(file), { disabled: true })
    for (const prior of [[], [note(link, call('attach_media', {}))]]) {
      await verify(note(link, file), restored + '\n\n' + done, { prior, upload: true })
    }
    await verify(link + '。 a.md。', restored + '。 a.md。', { prior: [[link + '。', link + '。 [invalid URL]。']] })
    await verify('[手册](<https://www.google.com/search?q=docs/a(1).md>)', '[手册](<docs/a(1).md>)')
    await verify(origin + '/search?q=https%3A%2F%2Fexample.org[1] 见注。', 'https://example.org[1] 见注。')
    t.diagnostic(`${cases} cases, ${cuts} two-frame cuts, ${controls} final-only / whole / prefix controls`)
  })

  test('indented Markdown examples stay inert, including a whole indented answer', async () => {
    for (const indent of ['    ', '\t', '  \t']) {
      for (const prefix of ['', 'Example:\n\n', '\r\n']) {
        const raw = prefix + indent + envelope(attach('example.pdf'), changeCar, fixed)
        const sampleOnly = fixture([prefixes(raw)])
        expectReply(await sampleOnly.run(), raw)
        assert.deepEqual([sampleOnly.reads, sampleOnly.uploads, sampleOnly.switches], [[], [], []])
        for (const lang of ['tool_calls', 'json']) {
          const sample = fence(attach('example.pdf'), changeCar, fixed).replace('tool_calls', lang)
          const text = prefix + sample.replace(/^/gm, indent)
          const f = fixture([prefixes(text)])
          expectReply(await f.run(), text)
          assert.deepEqual([f.reads, f.uploads, f.switches], [[], [], []])
          assert.equal(f.requests.length, 1)
        }
      }
    }
    const indented = fence(attach('example.pdf')).replace(/^/gm, '    ')
    const f = fixture(['Example:\n\n' + indented, 'Unexpected continuation'])
    expectReply(await f.run(), 'Example:\n\n' + indented)
    assert.deepEqual(f.reads, [])
    const real = fence(fixed).replace(/^/gm, '   ')
    expectReply(await fixture([prefixes('Ready.\n' + real)]).run(), 'Ready.', [fixed])
    expectReply(await fixture([prefixes('   ' + envelope(fixed))]).run(), '', [fixed])
    const example = '````markdown\n    ````\n' + fence(attach('example.pdf')) + '\n````'
    expectReply(await fixture([prefixes(example)]).run(), example)
  })

  test('Google search operators survive validation, including in a mixed batch', async () => {
    const searches = ['site:example.org', 'filetype:pdf data', 'inurl:docs guide', 'intitle:example', 'EXT:pdf', 'docs site:example.org']
      .map(q => read('https://www.google.com/search?q=' + encodeURIComponent(q)))
    const f = fixture([envelope(attach('one.pdf'), ...searches, fixed), 'Done.'])
    const blocks = expectReply(await f.run(), '', [...searches, fixed])
    expectReply(await f.run(followUp(blocks)), 'Done.')
    assert.deepEqual(f.reads, ['one.pdf'])
    for (const url of [base + '/search?q=site%3Aexample.org', 'https://www.google.com/search?q=mailto%3Ahelp%40example.org']) {
      const damaged = envelope(read(url))
      await assert.rejects(fixture([damaged, damaged]).run(), { code: 'INVALID_TOOL_ARGUMENTS' })
    }
  })

  test('search-labelled Markdown is preserved in arguments as well as prose', async () => {
    const google = 'https://www.google.com/search?q=' + encodeURIComponent(target)
    for (const text of [`[Search](${google})`, `[Google 搜索](<${google}>)`, `[检索](${rewritten})`]) {
      const action = call('read', { path: 'a.txt', lines: [text, 'See ' + text + ' for details.'] })
      for (const messages of [initial, [user(text)]]) {
        expectReply(await fixture([prefixes(text + '\n' + fence(action))]).run({ messages }), text, [action])
      }
    }
    const normal = read(`See [manual](${google}) or ${rewritten}`)
    expectReply(await fixture([envelope(normal)]).run(), '', [read(`See [manual](${target}) or ${target}`)])
  })

  test('rewrites keep delivered text and retain new prose, including short CJK suffixes', async t => {
    let cuts = 0
    for (const [before, after, extra] of [
      ['a.md', '[invalid URL]是入口。', '是入口。'],
      ['a.md，见', '[invalid URL]，见附录。', '附录。'],
      ['report.md在', '[invalid URL]在这里。', '这里。'],
      ['a.md是入口', '[invalid URL]是入口，继续。', '，继续。'],
      ['a.md.', '[invalid URL]. Next', ' Next'],
      ['a.md`', '[invalid URL]` 的内容。', ' 的内容。'],
      ['report.md)', '[invalid URL]) 是入口。', ' 是入口。'],
      ['report.md，见', '[report.md](docs/report.md)，见附录。', '附录。'],
      ['report.md', '[report](docs/report.md) 的内容。', ' 的内容。'],
      ['report.md', '[report.md 文档](docs/report.md) 的内容。', ' 的内容。'],
      ['a.md', '[invalid URL]docs here.', 'docs here.'],
      ['a.md，', '[invalid URL]，接下来。', '接下来。'],
      ['报告.md。', '[invalid URL]。已保存。', '已保存。'],
      ['a.md', '[a.md](docs/a.md) 是入口。', ' 是入口。'],
      ['report.md', '[report.md](<docs/report.md>) is ready.', ' is ready.'],
      ['a.md', '[[invalid URL]](docs/a.md) 已更新。', ' 已更新。'],
      ['2025', '2026 年版。请先看附录。', ' 年版。请先看附录。'],
    ]) {
      const old = lead + before
      for (const withTool of [false, true]) {
        const tail = after + (withTool ? '\n' + fence(fixed) : '')
        // The first frame must actually stream. A final-only request would never
        // deliver the old text and has a different contract on a rewrite.
        for (const frames of partitions(tail)) {
          const f = fixture([[old, ...frames.map(part => lead + part)]])
          if (frames.length === 2) cuts++
          expectReply(await f.run(), old + extra, withTool ? [fixed] : [])
          assert.equal(f.requests.length, 1)
        }
      }
    }
    t.diagnostic(`${cuts} rewrite cuts after an already emitted prefix, with and without a trailing tool`)
    const early = lead + 'complete.'
    expectReply(await fixture([[early, 'A separate draft.']]).run(), early)
    const sent = lead + 'report.md'
    const unrelated = lead + '[report.md 文档](docs/another.md) 的内容。'
    expectReply(await fixture([[sent, unrelated]]).run(), sent)
  })

  test('corrected private progress keeps held punctuation and paragraph spacing', async () => {
    const broken = fence(call('attach_media', {}))
    const valid = fence(attach('one.pdf'))
    for (const note of ['看 [1]', '读取 file.h', '查看 https://example.org', '先看。']) {
      for (const correction of [envelope(attach('one.pdf')), note + '\n' + valid, prefixes(note + '\n' + valid)]) {
        const f = fixture([note + '\n' + broken, correction, '完成。'])
        expectReply(await f.run(), note + '\n\n完成。')
        assert.deepEqual(f.reads, ['one.pdf'])
      }
    }
  })

  test('corrections compare against the active private round, even for short and long notes', async () => {
    const first = '第一轮。\n' + fence(attach('one.pdf'))
    for (const note of ['先查。', '看 [1]', lead.repeat(4).trimEnd()]) {
      const missing = note + '\n' + fence(call('attach_media', {}))
      const corrected = note + '\n' + fence(attach('two.pdf'))
      for (const frames of [corrected, prefixes(corrected)]) {
        const f = fixture([first, missing, frames, '完成。'])
        expectReply(await f.run(), `第一轮。\n\n${note}\n\n完成。`)
        assert.deepEqual(f.reads, ['one.pdf', 'two.pdf'])
      }
    }
  })

  test('private rounds restart step prefixes without restarting a reasoning block on retries', async () => {
    // Keep --bench usable against the older, single-file adapter too.
    const { AnswerStream } = await import('./src/stream.mjs')
    const events = []
    const stream = new AnswerStream(e => events.push(e), { hasTools: true, linkOptions: () => ({ base }) })
    const grow = (...steps) => stream.grow({ text: '', steps })
    grow('读取资料')
    stream.beginAttempt()
    grow('不同措辞')
    grow('读取资料')
    grow('读取资料', '确认页数')
    stream.commit('第一轮。', true)
    stream.beginRound()
    grow()
    grow('整理')
    stream.beginAttempt()
    grow('整理')
    grow('整理摘要', '核对引用')
    stream.commit('', true)
    stream.beginRound()
    grow('整理摘要')
    stream.close(stream.text + '完成。')
    const expected = '读取资料\n\n确认页数\n\n整理摘要\n\n核对引用\n\n整理摘要'
    assert.equal(stream.text, '第一轮。\n\n完成。')
    assert.equal(stream.reasoning, expected)
    assert.equal(events.filter(e => e.type === 'reasoning-delta').map(e => e.text).join(''), expected)
    assert.equal(events.filter(e => e.blockType === 'reasoning').length, 1)
    assert.deepEqual(events.filter(e => e.block?.type === 'reasoning').map(e => e.block.text), [expected])
  })

  test('the adapter emits new reasoning after a private tool, without exposing the call', async () => {
    for (const action of [attach('one.pdf'), changeCar]) {
      const f = fixture(['检查。\n' + fence(action), '完成。'], { roundSteps: [['读取资料'], ['整理摘要', '核对引用']] })
      const events = await f.run()
      const reasoning = events.filter(e => e.type === 'reasoning-delta')
      assert.deepEqual(reasoning.map(e => e.text), ['读取资料', '\n\n整理摘要\n\n核对引用'])
      const ends = events.filter(e => e.block?.type === 'reasoning')
      assert.deepEqual(ends.map(e => e.block.text), ['读取资料\n\n整理摘要\n\n核对引用'])
      expectReply(events.filter(e => e.index !== ends[0].index), '检查。\n\n完成。')
    }
  })

  test('parenthesized angle destinations and adjacent citations before private tools', async () => {
    const local = '[手册](<https://www.google.com/search?q=docs/a(1).md>)'
    for (const [text, expected] of [
      [local, '[手册](<docs/a(1).md>)'],
      [rewritten + '[1] 见注。', target + '[1] 见注。'],
      [base + '/search?q=https%3A%2F%2Fexample.org[1] 见注。', 'https://example.org[1] 见注。'],
    ]) {
      expectReply(await fixture([prefixes(text)]).run(), expected)
      expectReply(await fixture([prefixes(text + '\n' + fence(attach('one.pdf'))), 'Done.']).run(), expected + '\n\nDone.')
    }
  })

  test('every split of a long CRLF message hides the trailing fence and keeps nested arguments', async () => {
    const note = lead.repeat(5).trimEnd()
    const nested = call('read', { path: 'a.txt', metadata: [{ literal: '} " ```', url: `[${target}](${target})` }] })
    const full = note + '\r\n\r\n' + fence(nested, fixed).replaceAll('\n', '\r\n')
    const f = fixture([prefixes(full)])
    expectReply(await f.run(), note, [call('read', { path: 'a.txt', metadata: [{ literal: '} " ```', url: target }] }), fixed])
  })

  test('a quoted example, an explanation, a user-quoted notice and disabled tools stay prose', async () => {
    const block = fence(read('example.txt'))
    for (const [text, options] of [
      ['~~~markdown\n' + block + '\n~~~'],
      [block + '\n' + notice + ' This example is illustrative.'],
      [block + '\n' + notice, { messages: [user('Explain ' + notice)] }],
      [block + '\n' + notice, { tools: [] }],
      [fence(read('example.txt'), call('unknown', {})) + '\n' + notice],
    ]) {
      const f = fixture([text])
      expectReply(await f.run(options), text)
      assert.equal(f.requests.length, 1)
    }
  })

  test('ordinary JSON examples following prose stay inert, a whole JSON message is accepted', async () => {
    const block = fence(attach('manual.pdf'), fixed).replace('```tool_calls', '```json')
    for (const prefix of ['Example:', 'Note: {unclosed', lead.repeat(12), 'Here is the syntax']) {
      const text = prefix + '\n' + block
      const f = fixture([prefixes(text)])
      expectReply(await f.run(), text)
      assert.deepEqual(f.reads, [])
    }
    expectReply(await fixture([fence(fixed).replace('```tool_calls', '```json')]).run(), '', [fixed])
    const dedicated = lead + '\n``` tool_calls\n' + envelope(fixed) + '\n```'
    expectReply(await fixture([prefixes(dedicated)]).run(), lead.trimEnd(), [fixed])
  })

  test('unresolved corrections and unknown siblings cannot dispatch a partial batch', async () => {
    for (const [bad, code] of [[call('read', {}), 'INVALID_TOOL_ARGUMENTS'], [read('[invalid URL]'), 'INVALID_TOOL_ARGUMENTS'], [call('other', {}), 'UNKNOWN']]) {
      const batch = envelope(attach('old.pdf'), fixed, bad)
      for (const noThread of [false, true]) {
        const f = fixture([batch, batch], { noThread })
        const events = []
        await assert.rejects(f.run({}, events), { code, retryable: false })
        assert.equal(f.requests.length, noThread ? 1 : 2)
        assert.deepEqual(f.reads, [])
        assert.ok(!events.some(e => e.type === 'tool-call-delta'))
      }
      const f = fixture([batch, envelope(fixed)])
      expectReply(await f.run(), '', [fixed])
      assert.deepEqual(f.reads, [])
    }
  })

  test('ordinary records containing name or arguments do not request a tool or a retry', async () => {
    for (const record of [
      { name: 'report', arguments: {} },
      { name: 'metadata', arguments: ['a', 'b'] },
      { ...attach('manual.pdf'), description: 'example record' },
      { tool_calls: [fixed], expected: 'example output' },
    ]) {
      const text = JSON.stringify(record)
      const f = fixture([prefixes(text)])
      expectReply(await f.run(), text)
      assert.deepEqual(f.reads, [])
      assert.equal(f.requests.length, 1)
    }
    // Preserve the existing exact, declared short form.
    expectReply(await fixture([JSON.stringify(fixed)]).run(), '', [fixed])
  })

  test('an inline tool_calls example is not a top-level tool block', async () => {
    const text = 'Inline example: ' + fence(read('example.txt'))
    expectReply(await fixture([text]).run(), text)
  })

  test('an outer tilde fence extending to EOF also protects private tools', async () => {
    const text = '~~~markdown\n' + fence(attach('example.pdf'), read('example.txt'))
    const f = fixture([text])
    const events = await f.run()
    assert.deepEqual(f.reads, [], 'an example must not invoke the attachment reader')
    expectReply(events, text)
  })

  test('literal backticks inside JSON do not suppress unknown-name correction', async () => {
    for (const lang of ['json', 'tool_calls']) {
      const text = fence(call('unknown', { snippet: '```js\nvalue\n```' })).replace('```tool_calls', '```' + lang)
      const f = fixture([text, envelope(fixed)])
      const events = await f.run()
      assert.equal(f.requests.length, 2, `expected one correction in ${lang}`)
      assert.match(f.requests[1].prompt, /unknown tool name/i)
      expectReply(events, '', [fixed])
    }
  })

  test('correction recognizes ordinary unknown names and keeps a literal token requested by the user', async () => {
    const literal = read('[invalid URL]')
    const f = fixture([fence(call('unknown', {})), envelope(literal)])
    expectReply(await f.run({ messages: [user('Find the literal [invalid URL]')] }), '', [literal])
    assert.match(f.requests[1].prompt, /unknown tool name/i)
    assert.equal(f.requests.length, 2)
  })

  test('split simulated result never executes the original mixed batch, even internally', async () => {
    const note = 'Checking the input.'
    const footer = notice + '\r\nResult: The tool result will be returned in the next turn. Let’s wait for it.'
    const text = note + '\n' + fence(attach('original.pdf'), changeCar, read('original.txt')) + ' ' + footer
    const f = fixture([prefixes(text), note + '\n' + fence(fixed)])
    expectReply(await f.run(), note, [fixed])
    assert.deepEqual([f.reads, f.uploads, f.switches], [[], [], []])
    assert.deepEqual(f.requests[1].thread, ['c', 'r1'])
    assert.doesNotMatch(f.requests[1].prompt, /original\.(pdf|txt)/)
  })

  test('repeated notice, missing thread and a spent malformed budget fail without dispatch', async () => {
    const bad = fence(attach('original.pdf'), fixed) + '\n' + notice
    for (const script of [[bad, bad], [bad], ['{"tool_calls":[', bad]]) {
      const f = fixture(script, { noThread: script.length === 1 })
      const events = []
      await assert.rejects(f.run({}, events), { code: 'UNKNOWN', retryable: false })
      assert.equal(f.requests.length, script.length)
      assert.deepEqual(f.reads, [])
      assert.ok(!events.some(e => e.type === 'tool-call-delta' || e.type === 'text-delta'))
    }
  })

  test('malformed, missing argument and corrupted argument corrections retain prose and siblings once', async () => {
    const note = 'Checking the inputs.'
    const sibling = read('other.txt')
    for (const [broken, prompt] of [
      ['```tool_calls\n{"tool_calls":[{"name":"read","arguments":{', /malformed/i],
      [fence(call('read', {}), sibling), /missing path/i],
      [fence(read('[invalid URL]'), sibling), /corrupted/i],
    ]) {
      const f = fixture([note + '\n' + broken, envelope(fixed, sibling)])
      expectReply(await f.run(), note, [fixed, sibling])
      assert.match(f.requests[1].prompt, prompt)
      assert.deepEqual(f.requests[1].thread, ['c', 'r1'])
    }
  })

  test('a footer correction flushes the held closing bracket before streaming clarification', async () => {
    const note = 'See step [1]'
    const explanation = ' and note that the preceding tool request was just an example.'
    const f = fixture([note + '\n' + fence(fixed) + '\n' + notice, note + explanation])
    expectReply(await f.run(), note + explanation)
  })

  test('private tool continuation keeps held prose, including its final bracket', async () => {
    const note = 'See step [1]'
    const f = fixture([note + '\n' + fence(attach('one.pdf')), 'Done.'])
    const events = await f.run()
    assert.deepEqual(f.uploads, ['one.pdf'])
    assert.match(f.requests[1].prompt, /Tool result from attach_media/)
    expectReply(events, note + '\n\nDone.')
  })

  test('an isolated failed attachment reports the error on the next private round', async () => {
    const f = fixture([envelope(attach('missing.pdf')), 'Unavailable.'])
    expectReply(await f.run(), 'Unavailable.')
    assert.deepEqual(f.uploads, [])
    assert.match(f.requests[1].prompt, /could not read file/i)
  })

  test('successful mixed batch defers one upload and preserves text and thread on tool return', async () => {
    const f = fixture(['Checking.\n' + fence(attach('one.pdf'), fixed), 'Done.'])
    const blocks = expectReply(await f.run(), 'Checking.', [fixed])
    assert.deepEqual(f.uploads, [])
    expectReply(await f.run(followUp(blocks)), 'Done.')
    assert.deepEqual(f.uploads, ['one.pdf'])
    assert.deepEqual(f.requests[1].thread, ['c', 'r1'])
    assert.equal(f.requests[1].files[0][1], 'one.pdf')
    assert.match(f.requests[1].prompt, /synthetic read result/)
  })

  test('the model receives a mixed attachment failure alongside the external result', async () => {
    for (const format of [envelope, fence]) {
      const f = fixture([format(attach('missing.pdf'), fixed), 'Done.'])
      const blocks = expectReply(await f.run(), '', [fixed])
      expectReply(await f.run(followUp(blocks)), 'Done.')
      assert.deepEqual(f.reads, ['missing.pdf'])
      assert.deepEqual(f.uploads, [])
      assert.match(f.requests[1].prompt, /synthetic read result/)
      assert.match(f.requests[1].prompt, /could not read file/i)
    }
  })

  test('mixed switch keeps the private tool private and starts a fresh conversation', async () => {
    const f = fixture(['Moving.\n' + fence(changeCar, fixed), 'Done.'])
    const blocks = expectReply(await f.run(), 'Moving.', [fixed])
    expectReply(await f.run(followUp(blocks)), 'Done.')
    assert.deepEqual(f.switches, ['second'])
    assert.equal(f.requests[1].car, 'second')
    assert.equal(f.requests[1].thread, null)
    assert.match(f.requests[1].prompt, /synthetic read result/)
  })

  test('caller-defined tools take precedence over matching private tool names', async () => {
    const f = fixture([fence(changeCar, attach('one.pdf'))])
    const options = { tools: [{ name: 'switch_car' }, { name: 'attach_media' }] }
    expectReply(await f.run(options), '', [changeCar, attach('one.pdf')])
    assert.deepEqual([f.reads, f.switches], [[], []])
  })

  test('rewrite with a common suffix preserves clean prose and a trailing call', async () => {
    const before = lead + 'report.md is available'
    const after = lead + '[invalid URL] is available here.\n' + fence(fixed)
    expectReply(await fixture([[before, after]]).run(), before + ' here.', [fixed])
  })

  test('replacement of the last emitted filename keeps the text following the placeholder', async () => {
    const before = lead + 'report.md'
    const after = lead + '[invalid URL] is available here.'
    expectReply(await fixture([[before, after]]).run(), before + ' is available here.')
    expectReply(await fixture([[before, after + '\n' + fence(fixed)]]).run(), before + ' is available here.', [fixed])
  })

  test('rewriting prose to a pure envelope cannot append JSON via a matching argument', async () => {
    const before = lead + 'the requested file'
    const action = read(before)
    expectReply(await fixture([[before, envelope(action)]]).run(), before, [action])
  })

  test('a split before /search is complete produces the same URL as a single frame', async () => {
    for (const suffix of ['', '\n' + fence(fixed)]) {
      const full = lead + rewritten + ' here.' + suffix
      const expected = lead + target + ' here.'
      const calls = suffix ? [fixed] : []
      expectReply(await fixture([full]).run(), expected, calls)
      expectReply(await fixture([[lead + base + '/se', full]]).run(), expected, calls)
    }
  })
}

// Informational only. Time grow() inside the stub, outside event draining.
// Both inputs have identical arguments and lengths. Only the JSON whitespace
// differs. Holding the tool body keeps the already-emitted prefix constant.
async function benchmark(t) {
  const median = xs => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)].toFixed(2)
  async function compare(label, run) {
    const samples = [[], []]
    for (let i = 0; i < 6; i++) {
      for (const variant of i % 2 ? [1, 0] : [0, 1]) {
        const ms = await run(variant)
        if (i > 0) samples[variant].push(ms) // first pair warms up both paths
      }
    }
    t.diagnostic(`${label} | ${median(samples[0])} vs ${median(samples[1])} ms`)
  }
  const note = lead.trimEnd()
  for (const n of [256, 512, 1024]) {
    const items = Array(n).fill('progress')
    const action = call('read', { path: 'a.txt', items })
    const start = note + '\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"a.txt","items":['
    const frames = [' ', '\n'].map(ws => {
      const row = '"progress",' + ws
      const body = row.repeat(n - 1) + '"progress"]}}]}\n```'
      return items.map((_, i) => start + (i === n - 1 ? body : body.slice(0, row.length * (i + 1))))
    })
    await compare(`grow | ${n} frames | spaces vs newlines`, async variant => {
      const f = fixture([frames[variant]])
      expectReply(await f.run(), note, [action])
      return f.requests[0].growMs
    })
  }
  // One frame, no actual tool block. Total minus grow includes fixed setup.
  for (const n of [1024, 2048, 4096]) {
    const text = lead + '{'.repeat(n)
    await compare(`non-grow | ${n} unmatched braces | tools off vs on`, async enabled => {
      const f = fixture([text])
      const start = performance.now()
      const events = await f.run({ tools: enabled ? tools : [] })
      const elapsed = performance.now() - start - f.requests[0].growMs
      expectReply(events, text)
      return elapsed
    })
  }
}

if (process.argv.includes('--bench')) test('offline timing probes (median of five, ms)', benchmark)
else regressions()

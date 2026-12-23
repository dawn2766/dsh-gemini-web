/** Offline DSH request surfaces and the upstream turns they should produce. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { GeminiWebAdapter, MAX_REPLAY_PROMPT_BYTES, MAX_REPLAY_ESCAPED_BYTES, doubleEscapedBytes } from './src/adapter.mjs'
import { CODES, GeminiWebError } from './src/failure.mjs'
import { outputControl } from './src/output.mjs'

const provider = 'gemini-web'
const model = 'gemini-neon'
const tools = [{ name: 'read', parameters: { type: 'object' } }]
const text = text => ({ type: 'text', text })
const user = value => ({ role: 'user', source: { kind: 'user' }, content: [text(value)] })
const assistant = (content, overrides = {}) => ({ role: 'assistant', source: { kind: 'model', provider, model, ...overrides }, content: typeof content === 'string' ? [text(content)] : content })
const tool = (toolCallId, value, isError = false) => ({ role: 'tool', toolCallId, isError, content: [text(value)] })
const call = (id, name = 'read') => ({ type: 'tool-call', id, name, arguments: '{}' })
const timestamp = { role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: [text('<system-reminder>\nTime sampled while preparing turn 2, step 1: 12:00\n</system-reminder>')] }
const step = user('Original task')
const mixed = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['session.pdf'] } }, { name: 'read', arguments: {} }] })

function harness(replies = [], overrides = {}) {
  const current = { epoch: 1, base: 'https://fixture.invalid', carId: 'a', cookies: [] }
  const calls = [], uploads = [], cookies = []
  const sessions = {
    current, ensure: async () => sessions.current, warm() {}, invalidate() {},
    updateCookies(...args) { cookies.push(args) },
  }
  const adapter = new GeminiWebAdapter({
    sessions, readAccount: async () => ({ language: 'en' }), mediaDir: resolve('fixture'),
    readImage: async () => ({ mediaType: 'image/png', data: Uint8Array.of(42) }),
    readLocalFile: async ref => ({ ...ref, data: Uint8Array.of(1) }),
    imageHostPath: ref => `/workspace/${ref.name}`,
    site: {
      async uploadImage(_base, _jar, file) { uploads.push(file.name); return file.name },
      async streamTurn(session, { inner }, grow, signal) {
        const n = calls.length + 1
        calls.push({ prompt: inner[0][0], thread: inner[2], files: inner[0][3], session })
        let reply = replies[n - 1] ?? `answer ${n}`
        if (typeof reply === 'function') reply = await reply({ session, grow, signal, n })
        if (reply instanceof Error) throw reply
        return { text: '', steps: [], media: [], conv: `c${n}`, resp: `r${n}`, ...(typeof reply === 'string' ? { text: reply } : reply) }
      },
    }, ...overrides,
  })
  async function run(messages, extra = {}) {
    const events = []
    for await (const chunk of adapter.stream({ provider, model, messages, sessionId: 's', ...extra })) events.push(chunk)
    const blocks = events.filter(c => c.type === 'block-end').map(c => c.block)
    const answer = events.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(answer, blocks.filter(b => b.type === 'text').map(b => b.text).join(''))
    assert.equal(events.at(-1)?.type, 'finish')
    return { blocks, answer, usage: events.find(c => c.type === 'usage')?.usage, reason: events.at(-1).reason.kind }
  }
  return { adapter, sessions, calls, uploads, cookies, run }
}

test('joining at a tool step replays foreign history once, then uses only the new step', async () => {
  const h = harness()
  const history = [step, assistant([text('Foreign plan'), call('a'), call('b', 'find')], { provider: 'deepseek', model: 'other' }),
    tool('a', 'first result'), user('New constraint'), tool('b', 'second result', true), timestamp]
  await h.run(history, { tools })
  const p = h.calls[0].prompt
  const ordered = ['Original task', 'Foreign plan', 'called read [a]', 'called find [b]', '<current_turn>\n', 'Tool result from read (a)', 'New constraint', 'Tool error from find (b)', 'Time sampled']
  let last = -1
  for (const needle of ordered) {
    const at = p.indexOf(needle)
    assert.ok(at > last, `out of order or missing: ${needle}`)
    assert.equal(at, p.lastIndexOf(needle))
    last = at
  }
  const next = [...history.slice(0, -1), assistant('answer 1'), user('follow up')]
  await h.run(next, { tools })
  assert.deepEqual(h.calls[1].thread, ['c1', 'r1'])
  assert.doesNotMatch(h.calls[1].prompt, /Foreign plan|Original task/)
  await h.run([...next, assistant('answer 2'), user('switch')], { tools, model: 'gemini-helium' })
  assert.equal(h.calls[2].thread, null)
  assert.match(h.calls[2].prompt, /Foreign plan[\s\S]+answer 2[\s\S]+switch/)
})

test('unchanged text cannot hide another model or a changed tool outcome', async () => {
  for (const change of ['model', 'status', 'callId']) {
    const h = harness()
    const history = [step, assistant([call('abc')]), tool('abc', 'ok')]
    await h.run(history)
    const next = structuredClone(history)
    if (change === 'status') next[2].isError = true
    if (change === 'callId') next[1].content[0].id = 'new-id'
    await h.run([...next, assistant('answer 1', change === 'model' ? { model: 'gemini-helium' } : {}), user('next')])
    assert.equal(h.calls[1].thread, null, change)
  }
})

test('the last assistant tool call must identify the exact result being answered', async () => {
  const h = harness([JSON.stringify({ tool_calls: [{ name: 'read', arguments: {} }] })])
  const { blocks } = await h.run([step], { tools })
  await h.run([step, assistant([{ ...blocks[0], id: 'different-id' }]), tool('different-id', 'ok')], { tools })
  assert.equal(h.calls[1].thread, null)
})

test('structured DSH system updates retire or replace stale text and retain unrelated sections', async () => {
  const systems = (sections, values, reset = false) => ({ role: 'system', source: { kind: 'system-prompt', sections, reset }, content: values.map(text) })
  const active = (name, contentIndex, order) => ({ name, contentIndex, order, state: 'active' })
  const h = harness()
  const first = systems([active('a', 0, 1), active('b', 1, 2), active('c', 2, 3)], ['old preference', 'keep this', 'old rule'])
  const update = systems([{ ...active('a', 1, 4), noticeIndex: [0] }, { name: 'c', state: 'retired', noticeIndex: [2] }], ['replace A', 'new preference', 'retire C'])
  const messages = [first, step, assistant('answer'), update, user('follow up')]
  await h.run(messages)
  assert.doesNotMatch(h.calls[0].prompt, /old preference|old rule/)
  assert.match(h.calls[0].prompt, /keep this\n\nnew preference/)
  await h.run([...messages, assistant('answer 1'), systems([active('d', 0, 0)], ['only rule'], true), user('again')])
  assert.doesNotMatch(h.calls[1].prompt, /old preference|keep this|new preference/)
  assert.match(h.calls[1].prompt, /only rule/)
})

test('real user text with a timestamp prefix and offloaded image handles survive replay', async () => {
  const h = harness()
  const picture = { type: 'image', offloaded: true, attachment: { name: 'scan.png', attachmentId: 'image-1' } }
  const latest = { ...timestamp, content: [text('12:05 America/Denver')] }
  await h.run([timestamp, user('Time sampled while preparing turn 1 is the phrase to translate'), latest, assistant('OK'), { ...step, content: [picture] }])
  assert.match(h.calls[0].prompt, /phrase to translate/)
  assert.doesNotMatch(h.calls[0].prompt, /12:00/)
  assert.match(h.calls[0].prompt, /12:05 America\/Denver/)
  assert.match(h.calls[0].prompt, /omitted[^\]]*scan\.png/)
  assert.deepEqual(h.uploads, [])
})

test('a local present result skips ephemeral notices, reports errors honestly and never consumes an auxiliary request', async () => {
  const h = harness()
  const id = 'call_gemini_media_p'
  const base = [step, assistant([call(id, 'present')])]
  const success = [...base, tool(id, 'ok')]
  h.adapter.pendingMediaNotes.set(id, 'Saved diagram.png')
  await h.run(success, { purpose: 'compaction' })
  assert.equal(h.calls.length, 1)
  const { answer, usage } = await h.run([...success, timestamp])
  assert.equal(answer, 'Saved diagram.png')
  assert.equal(usage, undefined)
  assert.equal(h.calls.length, 1)
  const failed = await h.run([...base, tool(id, 'card was rejected', true)])
  assert.match(failed.answer, /failed|could not/i)
  assert.doesNotMatch(failed.answer, /saved and presented/i)
  await h.run([...success, user('Please continue with the actual task')])
  assert.equal(h.calls.length, 2)
})

test('a rewound present result cannot attach a different history to the live thread', async () => {
  const h = harness()
  await h.run([step])
  const id = 'call_gemini_media_previous'
  const other = [user('different branch'), assistant([call(id, 'present')]), tool(id, 'shown')]
  const summary = await h.run(other)
  await h.run([...other, assistant(summary.answer), user('next')])
  assert.equal(h.calls.at(-1).thread, null)
  assert.match(h.calls.at(-1).prompt, /different branch/)
})

test('mixed local media are correlated to the external result even across a car change', async () => {
  for (const match of [false, true]) {
    const h = harness([mixed])
    const { blocks } = await h.run([step], { tools })
    h.adapter.clearThreads()
    const id = match ? blocks[0].id : 'unrelated'
    const next = [step, assistant([call(id)]), tool(id, 'answer')]
    await h.run(next, { tools })
    assert.deepEqual(h.uploads, match ? ['session.pdf'] : [])
    if (match) assert.match(h.calls[1].prompt, /Attached 1 file/)
    else assert.doesNotMatch(h.calls[1].prompt, /session\.pdf/)
  }
})

test('account change cancels active calls and forgets queued items before late replies', async () => {
  let release, started
  const start = new Promise(resolve => { started = resolve })
  const reply = new Promise(resolve => { release = resolve })
  const h = harness([() => { started(); return reply }])
  const running = h.run([step], { tools })
  await start
  h.adapter.pendingMediaNotes.set('old', 'old')
  h.adapter.pendingAttachments.set('old', [])
  h.adapter.clearAccountState()
  release({ text: mixed, cookies: ['fixture'] })
  await assert.rejects(running, { code: CODES.ABORTED })
  assert.deepEqual([h.adapter.pendingMediaNotes.size, h.adapter.pendingAttachments.size, h.adapter.threads.size, h.adapter.activeTurns, h.cookies.length], [0, 0, 0, 0, 0])
  await h.run([step])
  assert.equal(h.calls[1].thread, null)
})

test('compaction keeps its directive, never executes tools, and leaves the chat cursor alone', async () => {
  const h = harness(['answer 1', 'SUMMARY', 'checkpoint'])
  await h.run([step], { tools })
  const chat = [step, assistant('answer 1')]
  const large = [...chat, user('y'.repeat(780_000)), { role: 'user', content: [text('CHECKPOINT DIRECTIVE')] }]
  await h.run(large, { tools, purpose: 'compaction' })
  const final = h.calls.find(c => c.prompt.includes('CHECKPOINT DIRECTIVE'))
  assert.ok(final)
  assert.doesNotMatch(final.prompt, /You can call these tools:|attach_media/)
  assert.ok(final.prompt.includes('SUMMARY'))
  assert.deepEqual(h.calls.slice(1).map(c => c.thread), [null, null])
  await h.run([...chat, user('go on')], { tools })
  assert.deepEqual(h.calls.at(-1).thread, ['c1', 'r1'])
})

test('same-car replay after a dead thread reuses completed work and accounts for actual wire bytes', async () => {
  const h = harness(['answer 1', new GeminiWebError('expired', CODES.SERVER, { upstreamCode: 1097 }), { text: 'SUMMARY', cookies: ['a'] }, { text: 'done', cookies: ['b'] }])
  const history = [user('A'.repeat(420_000)), assistant('B'.repeat(200_000)), user('go')]
  await h.run(history)
  const { usage } = await h.run([...history, assistant('answer 1'), user('C'.repeat(90_000))])
  assert.deepEqual(h.calls.map(c => c.thread), [null, ['c1', 'r1'], null, null])
  for (const c of h.calls) {
    assert.ok(Buffer.byteLength(c.prompt) <= MAX_REPLAY_PROMPT_BYTES)
    assert.ok(doubleEscapedBytes(c.prompt) <= MAX_REPLAY_ESCAPED_BYTES)
  }
  assert.match(h.calls[3].prompt, /<earlier_conversation_summary>\nSUMMARY/)
  assert.equal(usage.inputTokens, Math.ceil(Buffer.byteLength(h.calls[3].prompt) / 4))
  assert.deepEqual(h.cookies, [['a', ['a'], 1], ['a', ['b'], 1]])
})

test('resolution rejects non-catalog names and observes cancellation during async configuration', async () => {
  const controller = new AbortController()
  const h = harness([], { readAccount: async () => { controller.abort(); return {} } })
  await assert.rejects(h.adapter.resolveModel(provider, 'constructor'), { code: CODES.UNKNOWN_MODEL })
  await assert.rejects(h.adapter.prepareCall(provider, model, controller.signal), { name: 'AbortError' })
})

test('replay resolves each file in its original directory, including a snapshot after the input', async () => {
  const a = resolve('fixture-a'), b = resolve('fixture-b')
  const runtime = cwd => ({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections: [
    { name: 'working-directory:current', text: `Current working directory: ${JSON.stringify(cwd)}.` },
    { name: 'other', text: `Current working directory: ${JSON.stringify(resolve('unrelated'))}.` },
  ] }, content: [text('<system-reminder>runtime</system-reminder>')] })
  const recovered = { role: 'user', source: { kind: 'working-directory' }, content: [text(`The working directory ${JSON.stringify(a)} is unavailable. The working directory is now ${JSON.stringify(b)}.`)] }
  const refs = []
  const h = harness([], { readLocalFile: async ref => { refs.push(ref.path); return { ...ref, data: Uint8Array.of(1) } } })
  const first = [user('analyze @clip.pdf'), runtime(a), assistant('ok'), recovered]
  await h.run([...first, user('continue')])
  await h.run([...first, user('analyze @clip.pdf')])
  await h.run([runtime(a), user(`The working directory is now ${JSON.stringify(b)}.`), user('@clip.pdf')])
  assert.deepEqual(refs, [resolve(a, 'clip.pdf'), resolve(b, 'clip.pdf'), resolve(a, 'clip.pdf')])
  const noWorkspace = harness([], { mediaDir: undefined })
  await noWorkspace.run([user('@clip.pdf'), assistant('ok'), recovered, user('continue')])
  assert.deepEqual(noWorkspace.uploads, [])
})

test('runtime snapshots replace old reminders and a cleared workspace cannot redirect relative uploads', async () => {
  const first = resolve('old-workspace')
  const runtime = (label, sections) => ({ role: 'user', source: { kind: 'runtime-context', form: 'snapshot', sections }, content: [text(label)] })
  const original = runtime('OLD RUNTIME', [{ name: 'working-directory:current', text: `Current working directory: ${JSON.stringify(first)}.` }])
  for (const sections of [[], [{ name: 'shell', text: 'PowerShell' }]]) {
    const refs = []
    const h = harness([], { mediaDir: undefined, readLocalFile: async ref => { refs.push(ref.path); return { ...ref, data: Uint8Array.of(1) } } })
    const cleared = runtime('NEW RUNTIME', sections)
    const input = [user('@before.pdf'), original, assistant('ok'), user('@after.pdf'), cleared]
    const firstTurn = await h.run(input)
    assert.deepEqual(refs, [resolve(first, 'before.pdf')])
    assert.doesNotMatch(h.calls[0].prompt, /OLD RUNTIME/)
    assert.match(h.calls[0].prompt, /NEW RUNTIME/)
    await h.run([...input, assistant(firstTurn.answer), user('@next.pdf')])
    assert.deepEqual(h.calls[1].thread, ['c1', 'r1'])
    assert.deepEqual(refs, [resolve(first, 'before.pdf')])
    assert.doesNotMatch(h.calls[1].prompt, /RUNTIME/)
  }
})

test('cancellation is typed during configuration, image reads, and final chunk delivery', async () => {
  for (const phase of ['configuration', 'image', 'before-finish', 'cancelled']) {
    const controller = new AbortController()
    const h = harness([], {
      readAccount: async () => {
        if (phase === 'configuration') { controller.abort(); return new Promise(() => {}) }
        return {}
      },
      readImage: async (_ref, signal) => {
        controller.abort()
        assert.equal(signal.aborted, true)
        return { data: Uint8Array.of(1), mediaType: 'image/jpeg' }
      },
    })
    if (phase === 'cancelled') controller.abort()
    const messages = phase === 'image' ? [{ ...step, content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }] : [step]
    await assert.rejects(async () => {
      for await (const event of h.adapter.stream({ provider, model, messages, signal: controller.signal })) {
        if (event.type === 'usage') controller.abort()
        assert.notEqual(event.type, 'finish')
      }
    }, { code: CODES.ABORTED })
    assert.equal(h.adapter.activeTurns, 0)
    assert.equal(h.adapter.threads.size, 0)
    assert.deepEqual(h.uploads, [])
    assert.equal(h.calls.length, phase === 'before-finish' ? 1 : 0)
  }
})

test('stopping a stream mid-answer cancels the producer and rejects late commits', async () => {
  let upstreamSignal
  const h = harness([({ grow, signal }) => {
    upstreamSignal = signal
    grow({ text: 'work '.repeat(50), media: [], steps: [] })
    return new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ text: mixed, cookies: ['late'] }), { once: true })
    })
  }])
  for await (const event of h.adapter.stream({ provider, model, tools, messages: [step] })) if (event.type === 'text-delta') break
  assert.equal(upstreamSignal.aborted, true)
  await new Promise(setImmediate)
  assert.equal(h.adapter.activeTurns, 0)
  assert.deepEqual([h.cookies.length, h.adapter.threads.size, h.adapter.pendingAttachments.size], [0, 0, 0])
})

test('one failed upload cancels its in-flight siblings and never starts a fifth upload', async () => {
  const h = harness()
  const started = [], aborted = []
  h.adapter.site.uploadImage = async (_base, _jar, file, signal) => {
    started.push(file.name)
    if (file.name === '0.png') throw new GeminiWebError('rejected', CODES.UNKNOWN)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborted.push(file.name); reject(signal.reason) }, { once: true })
    })
  }
  const content = Array.from({ length: 9 }, (_, i) => ({ type: 'image', attachment: { attachmentId: `att-${i}`, name: `${i}.png` } }))
  await assert.rejects(h.run([{ ...step, content }]), { code: CODES.UNKNOWN })
  assert.deepEqual(started, ['0.png', '1.png', '2.png', '3.png'])
  assert.deepEqual(aborted, started.slice(1))
  assert.equal(h.calls.length, 0)
})

test('a failed or interrupted local present receipt is never consumed early', async () => {
  const h = harness()
  const id = 'call_gemini_media_interrupt'
  h.adapter.pendingMediaNotes.set(id, 'file saved')
  const messages = [step, assistant([call(id, 'present')]), tool(id, 'shown')]
  for await (const event of h.adapter.stream({ provider, model, messages })) if (event.type === 'text-delta') break
  assert.equal(h.adapter.pendingMediaNotes.get(id), 'file saved')
  assert.equal((await h.run(messages)).answer, 'file saved')
  assert.equal(h.adapter.pendingMediaNotes.has(id), false)
  assert.equal(h.calls.length, 0)
})

test('a rejected upstream promise with no reason settles as a typed error', async () => {
  const h = harness([() => Promise.reject()])
  await assert.rejects(h.run([step]), { code: CODES.SERVER })
  assert.equal(h.adapter.activeTurns, 0)
})

test('oversized live tool output rolls over without losing the short task or reusing stale upstream IDs', async () => {
  const h = harness([JSON.stringify({ tool_calls: [{ name: 'read', arguments: {} }] }), 'a vague summary', 'final'])
  const { blocks } = await h.run([step], { tools })
  const history = [step, assistant(blocks), tool(blocks[0].id, 'x'.repeat(800_000) + 'END-OF-RESULT')]
  const output = await h.run(history, { tools })
  assert.equal(output.answer, 'final')
  assert.deepEqual(h.calls.map(c => c.thread), [null, null, null])
  assert.match(h.calls[2].prompt, /<latest_user_request>\nOriginal task\n<\/latest_user_request>/)
  assert.match(h.calls[2].prompt, /a vague summary[\s\S]*END-OF-RESULT/)
  assert.equal(output.usage.inputTokens, Math.ceil(Buffer.byteLength(h.calls[2].prompt) / 4))
  await h.run([...history, assistant('final'), user('next')], { tools })
  assert.deepEqual(h.calls[3].thread, ['c3', 'r3'])
})

test('rejected rollback and same-car re-entry cannot rebind old upstream IDs', async () => {
  for (const requested of [false, true]) {
    for (const mixedBatch of [false, true]) {
      const args = requested ? { car_id: 'a' } : { reason: 'fixture' }
      const actions = [{ name: 'switch_car', arguments: args }]
      if (mixedBatch) actions.push({ name: 'read', arguments: {} })
      const h = harness([JSON.stringify({ tool_calls: actions }), 'done'])
      const replacement = { ...h.sessions.current, epoch: 2 }
      h.sessions.invalidate = () => { h.sessions.current = undefined; return true }
      h.sessions.rebuild = async () => {
        h.sessions.current = replacement
        throw new GeminiWebError('pool exhausted', CODES.SERVER, { poolExhausted: true })
      }
      h.sessions.restoreSession = () => false
      h.sessions.selectCar = async () => { h.sessions.current = replacement; return replacement }
      const { blocks } = await h.run([step], { tools })
      if (mixedBatch) await h.run([step, assistant(blocks), tool(blocks[0].id, 'ok')], { tools })
      assert.equal(h.calls.length, 2)
      assert.equal(h.calls[1].session.epoch, 2)
      assert.equal(h.calls[1].thread, null)
      assert.match(h.calls[1].prompt, /Original task/)
    }
  }
})

test('mixed calls defer disk I/O until an exact result and retain the original workspace', async () => {
  const old = resolve('first-folder'), next = resolve('second-folder')
  const system = dir => `Current working directory: ${JSON.stringify(dir)}.`
  for (const keep of [false, true]) {
    const reads = []
    const h = harness([mixed, 'finished'], { readLocalFile: async ref => { reads.push(ref.path); return { ...ref, data: Uint8Array.of(2) } } })
    const { blocks } = await h.run([step], { tools, system: system(old) })
    assert.deepEqual(reads, [])
    assert.equal(h.adapter.pendingAttachments.get('session:s')?.exchanges.length, 1)
    await h.run([step, assistant(blocks), tool(keep ? blocks[0].id : 'different', 'ok')], { tools, system: system(next) })
    assert.deepEqual(reads, keep ? [resolve(old, 'session.pdf')] : [])
    assert.deepEqual(h.uploads, keep ? ['session.pdf'] : [])
    assert.equal(h.adapter.pendingAttachments.size, 0)
  }
})

test('a transport blip after private progress retries only the unseen follow-up', async () => {
  const more = 'Collecting the requested file.'
  const h = harness([more + '\n```tool_calls\n' + JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['file.pdf'] } }] }) + '\n```',
    new GeminiWebError('reset', CODES.TRANSPORT, { retryable: true }), 'complete'])
  const { answer } = await h.run([step], { tools })
  assert.equal(answer, more + '\n\ncomplete')
  assert.deepEqual(h.calls.map(c => c.thread), [null, ['c1', 'r1'], ['c1', 'r1']])
  assert.deepEqual(h.uploads, ['file.pdf'])
  assert.equal(h.calls[1].prompt, h.calls[2].prompt)
})

test('visible partial output is not replayed by the adapter, DSH retry policy or automatic compaction', async () => {
  for (const code of [CODES.TRANSPORT, CODES.TIMEOUT, CODES.SERVER, CODES.RATE_LIMIT, CODES.CONTEXT_WINDOW_EXCEEDED]) {
    const h = harness([({ grow }) => {
      grow({ steps: [], text: 'partial text '.repeat(10) })
      throw new GeminiWebError('dropped', code, { retryable: true })
    }])
    await assert.rejects(h.run([step]), error => {
      assert.equal(error.cause?.code, code)
      assert.equal(error.code, 'STREAM_CLOSED')
      assert.equal(error.failure.code, error.code)
      assert.ok(!h.adapter.providerRetryPolicy(provider).retryableCodes.includes(error.code))
      return true
    })
    assert.equal(h.calls.length, 1)
    assert.equal(h.adapter.threads.size, 0)
  }
})

test('exhausting an unseen private follow-up cannot replay its already committed progress in DSH', async () => {
  const request = 'Progress.\n```tool_calls\n' + JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] }) + '\n```'
  const h = harness([request, new GeminiWebError('down', CODES.SERVER, { retryable: true })])
  h.sessions.rebuild = async () => { throw new GeminiWebError('no alternate', CODES.SERVER, { poolExhausted: true }) }
  await assert.rejects(h.run([step], { tools }), e => e.code === 'STREAM_CLOSED' && e.cause?.code === CODES.SERVER)
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.uploads, ['clip.pdf'])
})

test('reordering prose around a historical or last tool call invalidates continuation', async () => {
  const h = harness()
  const records = [step, assistant([text('before'), call('a'), text('after')]), tool('a', 'ok')]
  await h.run(records)
  await h.run([step, assistant([text('beforeafter'), call('a')]), tool('a', 'ok'), assistant('answer 1'), user('next')])
  assert.equal(h.calls[1].thread, null)
  const intro = 'Before the action.'
  const active = harness([intro + '\n```tool_calls\n' + JSON.stringify({ tool_calls: [{ name: 'read', arguments: {} }] }) + '\n```'])
  const { blocks } = await active.run([step], { tools })
  await active.run([step, assistant(blocks.toReversed()), tool(blocks[1].id, 'ok')], { tools })
  assert.equal(active.calls[1].thread, null)
})

test('switching between clock refreshes sends the latest browser zone once and resumes incrementally', async () => {
  const zone = 'America/Denver. Interpret otherwise-unqualified dates and times in this zone.'
  const h = harness()
  const history = [step, timestamp, { ...timestamp, content: [text('12:05 ' + zone)] }]
  await h.run(history)
  const next = [...history, assistant('answer 1'), user('use the local zone')]
  const route = { model: 'gemini-helium' }
  await h.run(next, route)
  await h.run([...next, assistant('answer 2', route), user('next')], route)
  for (const { prompt } of h.calls.slice(0, 2)) {
    assert.equal(prompt.split(zone).length, 2)
    assert.doesNotMatch(prompt, /12:00/)
  }
  assert.deepEqual(h.calls.map(c => c.thread), [null, null, ['c2', 'r2']])
  assert.doesNotMatch(h.calls[2].prompt, /12:05|America\/Denver/)
})

const picture = name => ({ type: 'image', attachment: { attachmentId: name, name } })

test('DSH 0.4 checkpoint quotes remain history in either order, then the new task resumes incrementally', async () => {
  const recent = '<recent-messages>\n[User] @old.pdf\n[Tool call] read({"path":"old.pdf"})\n</recent-messages>'
  const summary = '<compacted-summary>Previous work</compacted-summary>'
  for (const before of [false, true]) {
    const h = harness()
    const checkpoint = {
      role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c' },
      content: [text('Background only.\n'), text(before ? recent : summary), text('\n'), text(before ? summary : recent)],
    }
    const messages = [timestamp, checkpoint, user('Review the new task')]
    const options = { tools, system: `Current working directory: ${JSON.stringify(resolve('fixture'))}.` }
    const result = await h.run(messages, options)
    const { prompt } = h.calls[0]
    const history = prompt.match(/<conversation_history>\n([\s\S]*?)\n<\/conversation_history>/)?.[1]
    assert.ok(history?.includes(checkpoint.content.map(b => b.text).join('')))
    assert.doesNotMatch(history, /Review the new task|Time sampled/)
    assert.equal(prompt.split(recent).length, 2)
    assert.match(prompt, /<current_turn>\n<system-reminder>[\s\S]+User: Review the new task\n<\/current_turn>/)
    assert.deepEqual(h.uploads, [])
    await h.run([...messages, assistant(result.blocks), user('continue')], options)
    assert.deepEqual(h.calls[1].thread, ['c1', 'r1'])
    assert.doesNotMatch(h.calls[1].prompt, /old\.pdf|Previous work|Review the new task/)
  }
})

test('a checkpoint can continue alone, and literal checkpoint tags are ordinary user content', async () => {
  const body = '<compacted-summary>Finish the task</compacted-summary><recent-messages>quote</recent-messages>'
  const checkpoint = { ...user(body), source: { kind: 'compact-checkpoint' } }
  const h = harness()
  await h.run([checkpoint, timestamp])
  assert.ok(h.calls[0].prompt.includes(`<current_turn>\n${body}`))
  await h.run([user(body), user('Explain the tags')])
  assert.ok(h.calls[1].prompt.includes(`<current_turn>\n${body}\n\nExplain the tags\n</current_turn>`))
  assert.doesNotMatch(h.calls[1].prompt, /<conversation_history>/)
})

test('checkpoint identity invalidates a cursor even when a direct user message had identical text', async () => {
  const h = harness()
  const checkpoint = { ...step, source: { kind: 'compact-checkpoint' } }
  await h.run([step])
  await h.run([checkpoint, assistant('answer 1'), user('new task')])
  assert.equal(h.calls[1].thread, null)
  assert.doesNotMatch(h.calls[1].prompt, /User: Original task/)
})

test('a checkpoint starts an active tool sequence without reviving old file mentions', async () => {
  const reads = []
  const h = harness([], { readLocalFile: async ref => { reads.push(ref.path) } })
  const checkpoint = { role: 'user', source: { kind: 'compact-checkpoint' }, content: [text('Previous file @old.pdf')] }
  const history = [user('@older.pdf'), assistant('previous'), checkpoint, assistant([call('a', 'read_image')]),
    { ...tool('a', ''), content: [picture('seen.png')] }, assistant([call('b', 'stat')]), tool('b', 'file exists')]
  await h.run(history, { tools, system: `Current working directory: ${JSON.stringify(resolve('fixture'))}.` })
  assert.deepEqual(h.uploads, ['seen.png'])
  assert.deepEqual(reads, [])
  assert.match(h.calls[0].prompt, /Tool result from read_image \(a\):\n\[1 image\]/)
})

test('image pricing is synchronous, ordered, and does no attachment I/O', () => {
  const h = harness([], { imageHostPath: () => assert.fail('pricing must not resolve storage paths') })
  const image = Object.freeze(picture('source.png'))
  const prices = h.adapter.imageRequestPricing(provider, model).priceImages(Object.freeze([image, { ...image, offloaded: true }, image]))
  assert.deepEqual(prices, [
    { visualTokens: 256, text: '[1 image]' },
    { visualTokens: 0, text: '[1 image omitted: source.png]' },
    { visualTokens: 256, text: '[1 image]' },
  ])
})

test('an unreadable image or file is omitted without rewriting identical markers in ordinary prose', async () => {
  const h = harness([], {
    readImage: async ref => ref.name === 'lost.png' ? undefined : { mediaType: 'image/png', data: Uint8Array.of(1) },
    readFile: async () => undefined,
  })
  const file = { type: 'file', attachment: { attachmentId: 'report', name: 'report.pdf' } }
  const result = { ...tool('view', ''), content: [picture('lost.png'), picture('ok.png'), file] }
  await h.run([user('A literal [1 image]'), assistant([call('view')]), result], { tools })
  assert.deepEqual(h.uploads, ['ok.png'])
  assert.match(h.calls[0].prompt, /A literal \[1 image\]/)
  assert.match(h.calls[0].prompt, /Tool result from read \(view\):\n\[1 image\] \[1 image omitted: \/workspace\/lost.png\] \[1 file omitted: report.pdf\]/)
})

test('unreadable attachments do not repeat successful summaries when the prefix is unchanged', async () => {
  const h = harness(['summary', 'done'], { readImage: async () => undefined })
  await h.run([user('s'.repeat(510_000)), assistant('r'.repeat(260_000)), { ...step, content: [picture('x.png')] }])
  assert.equal(h.calls.length, 2)
  assert.match(h.calls[1].prompt, /summary[\s\S]+1 image omitted/)
  assert.equal(h.uploads.length, 0)
})

test('neither checkpoint nor intermediate summaries may project generated media to successful text', async () => {
  const media = [{ kind: 'image', url: 'https://fixture.invalid/image' }]
  for (const stage of ['progress', 'result', 'rolling']) {
    let downloads = 0
    const reply = { text: 'A misleading note', media, steps: [] }
    const h = harness([stage === 'progress' ? ({ grow }) => { grow(reply); return 'unused' } : reply])
    h.adapter.site.downloadMedia = async () => { downloads++; throw new Error('must not download') }
    const msgs = stage === 'rolling' ? [user('x'.repeat(740_000))] : [step]
    await assert.rejects(h.run(msgs, stage === 'rolling' ? {} : { purpose: 'compaction' }), { code: CODES.UNSUPPORTED_CONTENT })
    assert.equal(downloads, 0)
    assert.equal(h.calls.length, 1)
    assert.equal(h.adapter.threads.size, 0)
  }
})

test('persistent canned summaries can try one other car without classifying either as a server outage', async () => {
  for (const canned of ['Something went wrong. Please try again.', '抱歉，我无法提供这方面的帮助。']) {
    const h = harness([canned, canned])
    let serverErrors = 0
    h.sessions.recordServerError = () => { serverErrors++ }
    h.sessions.rebuild = async () => (h.sessions.current = { ...h.sessions.current, carId: 'b', epoch: 2 })
    await assert.rejects(h.run([user('x'.repeat(770_000))]), { code: CODES.CONTEXT_WINDOW_EXCEEDED, retryable: false })
    assert.equal(serverErrors, 0)
    assert.deepEqual(h.calls.map(c => c.session.carId), ['a', 'b'])
    assert.equal(h.calls[0].prompt, h.calls[1].prompt)
    assert.equal(h.adapter.threads.size, 0)
  }
})

test('compaction reports max-tokens for an oversized checkpoint and accepts an exact-boundary summary', async () => {
  const h = harness(['a'.repeat(129), 'a'.repeat(128), '中'.repeat(43)])
  for (const reason of ['max-tokens', 'stop', 'max-tokens']) {
    const result = await h.run([step], { purpose: 'compaction', maxTokens: 32 })
    assert.equal(result.reason, reason)
    assert.match(h.calls.at(-1).prompt, /under 32 tokens/)
  }
})

test('a local output limit stops cumulative frames at a code point and never resumes the hidden continuation', async () => {
  let reachedEnd = false
  const prefix = 'A'.repeat(65)
  const h = harness([({ grow }) => {
    grow({ steps: [], text: prefix })
    grow({ steps: [], text: prefix + '😀extra' })
    reachedEnd = true
    return 'unreachable'
  }, 'next'])
  const result = await h.run([step], { maxTokens: 17 })
  assert.equal(result.reason, 'max-tokens')
  assert.equal(result.answer, prefix)
  assert.equal(reachedEnd, false)
  await h.run([step, assistant(prefix), user('continue')])
  assert.equal(h.calls[1].thread, null)
  assert.ok(h.calls[1].prompt.includes(prefix))
})

test('a host retry after max-tokens keeps the matching deferred upload even after compaction', async () => {
  for (const compact of [false, true]) {
    const h = harness([mixed, 'x'.repeat(200), 'completed'])
    const { blocks } = await h.run([step], { tools })
    const external = blocks.find(b => b.type === 'tool-call')
    const pair = [assistant(blocks), tool(external.id, 'read result')]
    const cut = await h.run([step, ...pair], { tools, maxTokens: 8 })
    assert.equal(cut.reason, 'max-tokens')
    assert.equal(cut.answer, 'x'.repeat(32))
    assert.ok(cut.blocks.every(b => b.type !== 'tool-call'))
    assert.equal(h.calls.length, 2, 'the adapter must leave resubmission to DSH')
    const checkpoint = { ...user('Earlier task'), source: { kind: 'compact-checkpoint' } }
    const retry = [compact ? checkpoint : step, ...pair]
    const result = await h.run(retry, { tools })
    assert.equal(result.answer, 'completed')
    assert.deepEqual(h.uploads, ['session.pdf', 'session.pdf'])
    assert.deepEqual(h.calls[2].thread, compact ? null : ['c1', 'r1'])
    assert.match(h.calls[2].prompt, /read result/)
    assert.equal(h.adapter.pendingAttachments.size, 0)
    await h.run([...retry, assistant(result.blocks), user('next')], { tools })
    assert.deepEqual(h.calls[3].thread, ['c3', 'r3'])
    assert.equal(h.uploads.length, 2)
  }
})

test('a checkpoint superseding a truncated tool step does not revive its deferred files', async () => {
  const h = harness([mixed, 'x'.repeat(200), 'other task'])
  const { blocks } = await h.run([step], { tools })
  const messages = [step, assistant(blocks), tool(blocks[0].id, 'read result')]
  await h.run(messages, { tools, maxTokens: 8 })
  assert.equal(h.adapter.pendingAttachments.size, 1)
  const checkpoint = { ...user('Complete'), source: { kind: 'compact-checkpoint' } }
  await h.run([...messages, checkpoint, user('unrelated')], { tools })
  assert.equal(h.calls[2].thread, null)
  assert.deepEqual(h.uploads, ['session.pdf'])
  assert.equal(h.adapter.pendingAttachments.size, 0)
})

test('an over-budget tool envelope neither dispatches a partial batch nor exposes its JSON', async () => {
  const note = 'Checking both files.'
  const h = harness([note + '\n```tool_calls\n' + mixed + '\n```', mixed, '1234', '12345'])
  for (const text of [note, '']) {
    const result = await h.run([step], { maxTokens: 20, tools })
    assert.equal(result.reason, 'max-tokens')
    assert.equal(result.answer, text)
    assert.ok(result.blocks.every(b => b.type !== 'tool-call'))
  }
  assert.equal(h.adapter.pendingAttachments.size, 0)
  assert.equal(h.uploads.length, 0)
  assert.equal((await h.run([step], { maxTokens: 1 })).reason, 'stop')
  assert.equal((await h.run([step], { maxTokens: 1 })).answer, '1234')
})

test('stop strings work at every frame cut, preserve an incomplete suffix and discard stopped thread IDs', async () => {
  const before = 'previous lines '.repeat(5) + '🧪'
  const value = before + 'END! hidden SECOND'
  const opts = { stop: ['', 'SECOND', 'END!'] }
  for (let i = before.length - 2; i <= value.length; i++) {
    const h = harness([({ grow }) => {
      for (const text of [value.slice(0, i), value]) grow({ steps: [], text })
      return value
    }])
    const result = await h.run([step], opts)
    assert.equal(result.reason, 'stop')
    assert.equal(result.answer, before)
    assert.equal(h.adapter.threads.size, 0)
  }
  const h = harness([before + 'END', 'END! hidden', 'abcdefghEND! more'])
  assert.equal((await h.run([step], opts)).answer, before + 'END')
  assert.equal((await h.run([step], opts)).answer, '')
  const firstLimit = await h.run([step], { ...opts, maxTokens: 1 })
  assert.deepEqual([firstLimit.answer, firstLimit.reason], ['abcd', 'max-tokens'])
})

test('only a viable stop suffix or a split Unicode pair waits for another frame', () => {
  const control = outputControl(1000, ['END OF RESPONSE'.repeat(12), 'ENDING'], false)
  const body = 'Go ahead and stream this entire answer now. '
  assert.equal(control(body), body)
  assert.equal(control(body + 'ENDIN'), body)
  assert.equal(control(body + 'ENDINX'), body + 'ENDINX')
  assert.equal(control(body + 'END OF'), body)
  assert.equal(control(body + 'END OF', true), body + 'END OF')
  assert.equal(outputControl(1000, [], false)(body + '\ud83e'), body)
  assert.equal(control(body + '🧪'), body + '🧪')
})

test('committed private progress consumes the same visible output budget as the final reply', async () => {
  const note = 'Attached a file to inspect.'
  const attach = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] })
  const h = harness([note + '\n```tool_calls\n' + attach + '\n```', ({ grow }) => {
    const text = '中'.repeat(56)
    grow({ steps: [], text })
    return text
  }])
  const result = await h.run([step], { maxTokens: 44, tools })
  const prefix = note + '\n\n'
  assert.equal(result.answer, prefix + '中'.repeat(Math.floor((176 - prefix.length) / 3)))
  assert.equal(result.reason, 'max-tokens')
  assert.equal(h.adapter.threads.size, 0)
  assert.deepEqual(h.uploads, ['clip.pdf'])
})

test('a stop in an envelope or its correction cannot dispatch calls or leave a deferred batch', async () => {
  for (const replies of [[mixed], ['{"tool_calls":[', mixed], ['A link [invalid URL] here', mixed]]) {
    const h = harness(replies)
    const result = await h.run([step], { tools, stop: ['session.pdf'] })
    assert.equal(result.answer, '')
    assert.equal(result.reason, 'stop')
    assert.equal(h.calls.length, replies.length)
    assert.equal(h.adapter.threads.size, 0)
    assert.equal(h.adapter.pendingAttachments.size, 0)
    assert.deepEqual(h.uploads, [])
    assert.deepEqual(result.blocks, [])
  }
})

test('a checkpoint directive fits with a short summary or fails without sending a partial directive', async () => {
  const directive = 'CHECKPOINT START\n' + 'guide\n\n'.repeat(100) + 'FINISH'
  const input = [user('r'.repeat(80_000)), assistant('tail'), { role: 'user', content: [text(directive)] }]
  for (const length of [642_250, 675_400]) {
    const h = harness(['summary', 'checkpoint'])
    const result = h.run(input, { purpose: 'compaction', system: 's'.repeat(length), maxTokens: 2048 })
    if (length === 642_250) {
      assert.equal((await result).answer, 'checkpoint')
      assert.equal(h.calls.length, 2)
      assert.doesNotMatch(h.calls[0].prompt, /CHECKPOINT START|FINISH/)
      assert.ok(h.calls[1].prompt.includes(directive))
    } else {
      await assert.rejects(result, { code: CODES.CONTEXT_WINDOW_EXCEEDED })
      assert.equal(h.calls.length, 0)
    }
  }
})

test('rolling summaries count only the surviving upstream thread for a subsequent step', async () => {
  const h = harness(['summary', 'answer', 'next'])
  const history = [user('a'.repeat(500_000)), assistant('b'.repeat(250_000)), user('go')]
  const first = await h.run(history)
  const second = await h.run([...history, assistant(first.answer), user('and then')])
  assert.equal(h.calls.length, 3)
  assert.deepEqual(h.calls[2].thread, ['c2', 'r2'])
  assert.equal(second.usage.cacheReadTokens, first.usage.inputTokens + first.usage.outputTokens)
  assert.ok(second.usage.cacheReadTokens < 70_000)
  assert.equal(Object.hasOwn(second.usage, 'totalTokens'), false)
})

test('private tool exchanges count actual prior prompts on the surviving thread, resetting on a model change', async () => {
  const envelope = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] })
  const h = harness([envelope, 'final', 'next', 'switched'])
  const price = value => Math.ceil(Buffer.byteLength(value) / 4)
  const first = await h.run([step], { tools })
  const retained = price(h.calls[0].prompt) + price(envelope)
  assert.equal(first.usage.cacheReadTokens, retained)
  const history = [step, assistant('final'), user('next')]
  const second = await h.run(history, { tools })
  assert.equal(second.usage.cacheReadTokens, retained + price(h.calls[1].prompt) + price('final'))
  const third = await h.run([...history, assistant('next'), user('again')], { tools, model: 'gemini-auto' })
  assert.equal(third.usage.cacheReadTokens, 0)
})

test('a pending job notice is displayable in chat but never becomes a summary', async () => {
  const notice = { text: 'Still preparing the file', pending: true }
  const h = harness([notice, notice, notice])
  assert.equal((await h.run([step])).answer, notice.text)
  await assert.rejects(h.run([step], { purpose: 'compaction' }), { code: CODES.MALFORMED })
  await assert.rejects(h.run([user('x'.repeat(710_000))]), { code: CODES.MALFORMED })
  assert.equal(h.calls.length, 3)
})

test('mid-turn join keeps a complete parallel image batch in original order, excluding the earlier step', async () => {
  const h = harness()
  const imageResult = id => ({ ...tool(id, ''), content: [picture(`${id}.png`)] })
  const history = [user('Compare the last two screenshots'), assistant([call('old', 'read_image')]), imageResult('old'),
    assistant([call('left', 'read_image'), call('right', 'read_image')]), imageResult('left'), imageResult('right'),
    assistant([call('after', 'stat')]), tool('after', 'ok')]
  await h.run(history, { tools })
  assert.deepEqual(h.uploads, ['left.png', 'right.png'])
  const prompt = h.calls[0].prompt
  assert.match(prompt, /\[1 image omitted: \/workspace\/old.png\]/)
  assert.equal(prompt.split('[1 image]').length, 3)
})

test('a switch during comparison keeps the user reference and the most recent tool batch', async () => {
  const h = harness()
  const shot = id => ({ ...tool(id, ''), content: [picture(`${id}.png`)] })
  const history = [{ ...step, content: [text('compare to my original'), picture('original.png')] },
    assistant([call('old', 'read_image')]), shot('old'),
    assistant([call('left', 'read_image'), call('right', 'read_image')]), shot('left'), shot('right'),
    assistant([call('info', 'read')]), tool('info', 'compare now')]
  await h.run(history, { tools })
  assert.deepEqual(h.uploads, ['original.png', 'left.png', 'right.png'])
  assert.equal(h.calls[0].prompt.split('[1 image]').length - 1, 3)
})

test('a checkpoint inside a step stops earlier user uploads and their markers reflect that choice', async () => {
  const h = harness()
  const before = { ...step, content: [text('@before.pdf'), picture('old.png')] }
  const checkpoint = { role: 'user', source: { kind: 'compact-checkpoint' }, content: [text('Checkpoint')] }
  await h.run([before, checkpoint, { ...user('new'), content: [picture('current.png')] }])
  assert.deepEqual(h.uploads, ['current.png'])
  assert.match(h.calls[0].prompt, /\[1 image omitted: \/workspace\/old.png\]/)
  assert.equal(h.calls[0].prompt.split('[1 image]').length - 1, 1)
})

test('a URL correction followed by a private switch cannot revive the old car or its fallback draft', async () => {
  const change = JSON.stringify({ tool_calls: [{ name: 'switch_car', arguments: { car_id: 'b' } }] })
  for (const reply of ['', 'Something went wrong. Please try again.']) {
    const h = harness(['old [invalid URL]', 'Moving on.\n```tool_calls\n' + change + '\n```', reply, 'fresh', 'next'])
    h.sessions.selectCar = async carId => (h.sessions.current = { ...h.sessions.current, carId, epoch: 2 })
    h.sessions.rebuild = async () => (h.sessions.current = { ...h.sessions.current, carId: 'c', epoch: 3 })
    const first = await h.run([step], { tools })
    assert.equal(first.answer, 'Moving on.\n\nfresh')
    assert.equal(h.calls[2].session.carId, 'b')
    assert.equal(h.calls[2].thread, null)
    await h.run([step, assistant(first.answer), user('go on')], { tools })
    assert.deepEqual(h.calls.at(-1).thread, ['c4', 'r4'])
  }
})

test('a completed private tool result recovers from a dead follow-up thread without repeating its disk read', async () => {
  const attach = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] })
  const reads = []
  const h = harness(['Inspecting file.\n```tool_calls\n' + attach + '\n```', new GeminiWebError('dead', CODES.SERVER, { upstreamCode: 1097 }), 'done'], {
    readLocalFile: async ref => { reads.push(ref.name); return { ...ref, data: Uint8Array.of(1) } },
  })
  assert.equal((await h.run([step], { tools })).answer, 'Inspecting file.\n\ndone')
  assert.deepEqual(reads, ['clip.pdf'])
  assert.deepEqual(h.calls.map(c => c.thread), [null, ['c1', 'r1'], null])
  assert.match(h.calls[2].prompt, /Original task[\s\S]+Attached 1 file/)
  assert.deepEqual(h.uploads, ['clip.pdf', 'clip.pdf'])
})

test('losing a correction thread preserves the failed draft, valid sibling and repair instruction on replay', async () => {
  const schema = [{ name: 'read', parameters: { type: 'object', required: ['path'] } }]
  const pair = path => JSON.stringify({ tool_calls: [{ name: 'read', arguments: { path } }, { name: 'read', arguments: { path: 'sibling.txt' } }] })
  const progress = 'Checking both files.'
  const draft = progress + '\n```tool_calls\n' + pair() + '\n```'
  const dead = new GeminiWebError('expired', CODES.SERVER, { upstreamCode: 1097 })
  const invalid = new GeminiWebError('invalid', CODES.CONTEXT_WINDOW_EXCEEDED, { upstreamCode: 3 })
  for (const error of [dead, invalid, '', 'Something went wrong. Please try again.']) {
    const h = harness(['summary', draft, error, pair('fixed.txt')])
    const messages = [user('x'.repeat(510_000)), assistant('y'.repeat(260_000)), user('review files')]
    const result = await h.run(messages, { tools: schema })
    assert.equal(result.answer, progress)
    assert.deepEqual(result.blocks.filter(b => b.type === 'tool-call').map(c => JSON.parse(c.arguments).path), ['fixed.txt', 'sibling.txt'])
    assert.deepEqual(h.calls.map(c => c.thread), [null, null, ['c2', 'r2'], null])
    assert.match(h.calls[2].prompt, /omitted required/)
    assert.ok(h.calls[3].prompt.includes(draft))
    assert.match(h.calls[3].prompt, /sibling\.txt[\s\S]*omitted required/)
    assert.equal(h.calls[3].prompt.split('sibling.txt').length, 2)
    assert.equal(result.usage.cacheReadTokens, 0)
  }
  const h = harness([pair(), dead, pair()])
  await assert.rejects(h.run([step], { tools: schema }), { code: CODES.INVALID_TOOL_ARGUMENTS })
  assert.equal(h.calls.length, 3, 'a delivered correction still has a strict one-shot limit')
  assert.match(h.calls[2].prompt, /omitted required/)
})

test('private follow-up replay reuses identical completed summaries and refreshes only its final request', async () => {
  const history = [user('x'.repeat(1_000_000)), assistant('y'.repeat(510_000)), user('inspect')]
  const attach = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] })
  const change = JSON.stringify({ tool_calls: [{ name: 'switch_car', arguments: { car_id: 'b' } }] })
  const dead = new GeminiWebError('expired', CODES.SERVER, { upstreamCode: 1097 })
  for (const after of [[attach, dead], [change]]) {
    const h = harness(['summary-one', 'summary-two', ...after, 'done'])
    h.sessions.selectCar = async carId => (h.sessions.current = { ...h.sessions.current, carId, epoch: 2 })
    const result = await h.run(history, { tools })
    assert.equal(result.answer, 'done')
    assert.equal(h.calls.filter(c => c.prompt.includes('<conversation_excerpt')).length, 2)
    assert.match(h.calls.at(-1).prompt, /summary-two[\s\S]*Tool result from (attach_media|switch_car)/)
    assert.equal(h.calls.at(-1).thread, null)
    assert.equal(result.usage.cacheReadTokens, 0)
  }
})

test('all progress including the held link tail reaches DSH before a slow private read completes', async () => {
  const attach = JSON.stringify({ tool_calls: [{ name: 'attach_media', arguments: { paths: ['clip.pdf'] } }] })
  const note = 'See [1]'
  let unblock
  const block = new Promise(resolve => { unblock = resolve })
  const h = harness([note + '\n```tool_calls\n' + attach + '\n```', 'complete'], { readLocalFile: () => block })
  let text = ''
  const running = (async () => {
    for await (const event of h.adapter.stream({ provider, model, messages: [step], tools })) {
      if (event.type === 'text-delta') text += event.text
    }
  })()
  await new Promise(setImmediate)
  const before = text
  unblock(undefined)
  await running
  assert.equal(before, note + '\n\n')
  assert.equal(text, before + 'complete')
})

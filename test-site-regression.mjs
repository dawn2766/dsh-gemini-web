/** Offline transport regressions. Run with `node test-site-regression.mjs`. */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { CODES, GeminiWebError } from './src/failure.mjs'
import { GeminiWebAdapter } from './src/adapter.mjs'
import { createSiteClient, request } from './src/site.mjs'

const originalFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('unexpected network request') }
after(() => { globalThis.fetch = originalFetch })

const base = 'https://offline.invalid'
const session = { base, cookies: ['demo=old'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
const payload = { inner: [], language: 'en', mode: 6, level: 0 }
const frame = (...rows) => `)]}'\n1\n${JSON.stringify(rows)}\n` // Deliberately inaccurate length.
const row = (data, id = null) => ['wrb.fr', id, JSON.stringify(data)]
const answer = text => row([null, ['c', 'r'], null, null, [['rc', [text]]]])
const pending = frame(row([null, ['c', 'r'], { 7: ['rendering'] }]))
const history = (text, resp = 'r') => frame(row([[[['c', resp], null, null, [[['rc', [text]]]]]]], 'hNvQHb'))
const run = (body, onGrow, signal) => createSiteClient(async () => new Response(body)).streamTurn(session, payload, onGrow, signal)
const failure = (code, retryable, upstreamCode) => error => {
  assert.ok(error instanceof GeminiWebError, String(error))
  assert.equal(error.code, code)
  assert.equal(error.failure.code, code) // DSH rc.4 routes retries by this field alone.
  assert.equal(error.retryable, retryable)
  if (upstreamCode !== undefined) assert.equal(error.upstreamCode, upstreamCode)
  return true
}

// Drain promises between timer callbacks. No wall-clock deadlines or random retry delays.
async function virtualTime(work) {
  const saved = { setTimeout, clearTimeout, now: Date.now, random: Math.random }
  const timers = new Set()
  let now = 0
  Date.now = () => now
  Math.random = () => 0.5
  globalThis.setTimeout = (fn, ms) => {
    const timer = { fn, at: now + Math.max(1, ms) }
    timers.add(timer)
    return timer
  }
  globalThis.clearTimeout = timer => timers.delete(timer)
  try {
    let done = false
    const result = Promise.resolve().then(work)
    result.then(() => { done = true }, () => { done = true })
    for (let i = 0; !done; i++) {
      await new Promise(setImmediate)
      if (done) break
      const next = [...timers].sort((a, b) => a.at - b.at)[0]
      assert.ok(next && i < 100, 'operation did not settle')
      timers.delete(next)
      now = next.at
      next.fn()
    }
    assert.equal(timers.size, 0, 'leaked timer')
    return await result
  } finally {
    globalThis.setTimeout = saved.setTimeout
    globalThis.clearTimeout = saved.clearTimeout
    Date.now = saved.now
    Math.random = saved.random
  }
}

test('both upload phases preserve HTTP failure codes even if the error body breaks', () => virtualTime(async () => {
  const image = { data: Uint8Array.of(1), mediaType: 'image/png' }
  for (const phase of ['start', 'upload, finalize']) {
    for (const [status, code, retry] of [
      [400, CODES.UNKNOWN, false], [404, CODES.UNKNOWN, false], [413, CODES.UNKNOWN, false],
      [401, CODES.AUTH, false], [403, CODES.AUTH, false], [408, CODES.TIMEOUT, true],
      [429, CODES.RATE_LIMIT, true], [500, CODES.SERVER, true], [503, CODES.SERVER, true],
    ]) {
      const calls = []
      const site = createSiteClient(async (_, init) => {
        const command = init.headers['x-goog-upload-command']
        calls.push(command)
        if (command !== phase) return new Response('', { headers: { 'x-goog-upload-url': `${base}/upload` } })
        return new Response(new ReadableStream({ start(c) { c.error(new Error('reset')) } }), { status })
      })
      await assert.rejects(site.uploadImage(base, [], image), failure(code, retry))
      const start = phase === 'start'
      const attempts = status >= 500 ? (start ? 4 : 2) : 1
      assert.deepEqual(calls, [...(start ? [] : ['start']), ...Array(attempts).fill(phase)])
    }
  }
}))

test('upload gateway JSON carries its own status when HTTP is 200', async () => {
  for (const phase of ['start', 'upload, finalize']) {
    for (const [code, expected, retry] of [
      [0, CODES.FILES_API, false], ['0', CODES.FILES_API, false],
      [null, CODES.MALFORMED, false], [false, CODES.MALFORMED, false], ['', CODES.MALFORMED, false],
      [400, CODES.UNKNOWN, false], [404, CODES.UNKNOWN, false], [429, CODES.RATE_LIMIT, true],
      [408, CODES.TIMEOUT, true], [503, CODES.SERVER, true],
    ]) {
      const site = createSiteClient(async (_, init) => init.headers['x-goog-upload-command'] === phase
        ? Response.json({ code, msg: 'upload failed' })
        : new Response(null, { headers: { 'x-goog-upload-url': `${base}/upload` } }))
      await assert.rejects(site.uploadImage(base, [], { data: Uint8Array.of(1), mediaType: 'image/png' }), failure(expected, retry))
    }
  }
})

test('session call option overload, early token extraction and non-blocking discard', () => virtualTime(async () => {
  let attempts = 0, discarded = 0
  const site = createSiteClient(async () => {
    attempts++
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('{"SNlM0e":"a","FdrF'))
        c.enqueue(Buffer.from('Je":"f","cfb2h":"b"}'))
      },
      cancel() { discarded++; return new Promise(() => {}) },
    }))
  })
  const result = await site.pageTokens(base, [], { tries: 1 })
  assert.deepEqual(result.tokens, session.tokens)
  assert.equal(attempts, 1)
  assert.equal(discarded, 1)
  const signal = AbortSignal.abort(new Error('stop'))
  await assert.rejects(site.listCars(base, [], { signal, tries: 1 }), error => error === signal.reason)
  assert.equal(attempts, 1)
}))

test('known HTTP errors survive failed body reads and stop after a bounded diagnostic prefix', () => virtualTime(async () => {
  const broken = createSiteClient(async () => new Response(new ReadableStream({ start(c) { c.error(Error('reset')) } }), { status: 401 }))
  await assert.rejects(broken.listCars(base, []), failure(CODES.AUTH, false))
  let cancelled = false
  const large = createSiteClient(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(Buffer.from('http: POST too large' + 'x'.repeat(20_000))) },
    cancel() { cancelled = true },
  }), { status: 500 }))
  await assert.rejects(large.streamTurn(session, payload), failure(CODES.CONTEXT_WINDOW_EXCEEDED, false))
  assert.ok(cancelled)
  assert.equal(Date.now(), 0)
  const html = createSiteClient(async () => new Response(null, { headers: { 'content-type': 'text/html' } }))
  await assert.rejects(html.streamTurn(session, payload), failure(CODES.AUTH, false))
}))

test('header cancellation wins, cancels a late body, and never retries', async () => {
  const controller = new AbortController()
  const reason = new Error('stop')
  let cancelled = 0
  let calls = 0
  await assert.rejects(request(base, { signal: controller.signal }, { fetch: async () => {
    calls++
    controller.abort(reason)
    return new Response(new ReadableStream({ cancel() { cancelled++ } }))
  } }), error => error === reason)
  assert.equal(calls, 1)
  assert.equal(cancelled, 1)
})

test('header deadline bounds an injected fetch and releases late responses', () => virtualTime(async () => {
  let resolveFetch, cancelled = false
  const fetch = () => new Promise(resolve => { resolveFetch = resolve })
  await assert.rejects(request(base, {}, { fetch, timeoutMs: 17, tries: 1 }), failure(CODES.TIMEOUT, true))
  assert.equal(Date.now(), 17)
  resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true } })))
  await Promise.resolve()
  assert.equal(cancelled, true)
}))

test('fragmented UTF-8, escaped brackets, malformed then valid frames, and EOF without a sentinel', async () => {
  const text = '中文🙂 \\"[brackets]\\" ]'
  const wire = Buffer.from('[oops]\n' + frame(answer('a'), answer(text)))
  const updates = []
  const result = await run(new ReadableStream({ start(c) {
    for (const byte of wire) c.enqueue(Uint8Array.of(byte))
    c.close()
  } }), update => updates.push(update.text))
  assert.deepEqual(updates, ['a', text])
  assert.equal(result.text, text)
})

test('terminal RPC failure or truncated last frame cannot settle earlier partial text', async () => {
  const err = ['wrb.fr', null, null, null, null, [14, 'unavailable']]
  await assert.rejects(run(frame(answer('partial'), err)), failure(CODES.SERVER, true, 14))
  assert.equal((await run(frame(err, answer('recovered')))).text, 'recovered')
  await assert.rejects(run(frame(answer('partial')) + '[["wrb.fr",null,"['), failure(CODES.TRANSPORT, true))
  await assert.rejects(run(frame(answer('partial'), ['wrb.fr', null, '[broken'])), failure(CODES.TRANSPORT, true))
})

test('legacy er 500 trailer only preserves an intact, usable candidate', async () => {
  const trailer = frame(['er', null, null, null, null, 500, 'late noise'])
  assert.equal((await run(frame(answer('complete')) + trailer)).text, 'complete')
  const media = ['rc', ['']]
  media[12] = [{ 8: [[[[null, null, null, [null, null, 'alt', '/picture']]]]] }]
  assert.equal((await run(frame(row([null, null, null, null, [media]])) + trailer)).media.length, 1)
  for (const body of [trailer, frame(answer('  ')) + trailer]) {
    await assert.rejects(run(body), failure(CODES.SERVER, true, 500))
  }
  const partial = frame(answer('partial'))
  await assert.rejects(run(partial + '[["wrb.fr",null,' + trailer), failure(CODES.TRANSPORT, true))
  for (const damage of ['[broken]', frame(['wrb.fr', null, '[broken'])]) {
    await assert.rejects(run(partial + damage + trailer), failure(CODES.TRANSPORT, true))
    assert.equal((await run(partial + damage + frame(answer('fixed')) + trailer)).text, 'fixed')
  }
  await assert.rejects(run(partial + frame(['er', null, null, null, null, 429])), failure(CODES.RATE_LIMIT, true, 429))
  await assert.rejects(run(partial + frame(['wrb.fr', null, null, null, null, [14]]) + trailer), failure(CODES.SERVER, true, 14))
})

test('frame cap counts UTF-8 bytes and resynchronizes at the next frame', async () => {
  const large = frame(answer('界'.repeat(Math.ceil(16 * 1024 * 1024 / 3))))
  const seen = []
  const result = await run(large + frame(answer('ok')), u => seen.push(u.text.length))
  assert.deepEqual(seen, [2])
  assert.equal(result.text, 'ok')
})

test('consumer failures and cancellation stop further rows in the same chunk', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    const reason = new Error('stop')
    const seen = []
    let cancelled = 0
    const body = new ReadableStream({
      start(c) { c.enqueue(Buffer.from(frame(answer('a'), answer('ab')) + frame(answer('abc')))) },
      cancel() { cancelled++ },
    })
    await assert.rejects(run(body, u => {
      seen.push(u.text)
      if (abort) controller.abort(reason)
      else throw reason
    }, controller.signal), error => error === reason)
    assert.deepEqual(seen, ['a'])
    assert.equal(cancelled, 1)
    assert.equal(body.locked, false)
  }
})

test('stream idle expiry cancels the reader and partial data cannot turn a reset into success', () => virtualTime(async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(c) { c.enqueue(Buffer.from(frame(answer('partial')))) },
    cancel() { cancelled = true },
  })
  await assert.rejects(run(body), failure(CODES.TIMEOUT, true))
  assert.equal(Date.now(), 90_000)
  assert.ok(cancelled && !body.locked)
  const broken = new ReadableStream({
    start(c) { c.enqueue(Buffer.from(frame(answer('partial')))) },
    pull(c) { c.error(new Error('reset')) },
  })
  await assert.rejects(run(broken), failure(CODES.TRANSPORT, true))
}))

test('classify form overflow, long JSON errors and explicit RPC status codes', async () => {
  const site = createSiteClient(async () => new Response('r.Request.ParseForm failed: http: POST too large', { status: 500 }))
  await assert.rejects(site.streamTurn(session, payload), failure(CODES.CONTEXT_WINDOW_EXCEEDED, false))
  await assert.rejects(run(JSON.stringify({ code: 429, msg: 'x'.repeat(800) })), failure(CODES.RATE_LIMIT, true))
  await assert.rejects(run(frame(['er', null, null, null, null, 408])), failure(CODES.TIMEOUT, true, 408))
  await assert.rejects(run(frame(['er', null, null, null, null, 413])), failure(CODES.CONTEXT_WINDOW_EXCEEDED, false, 413))
})

test('pending turns follow refreshed cookies and wait past a repeated notice or unrelated answer', () => virtualTime(async () => {
  const sent = []
  const site = createSiteClient(async (_, init) => {
    sent.push(init.headers.cookie)
    const body = [pending, history('rendering'), history('older', 'other'), history('ready')][sent.length - 1]
    return new Response(body, { headers: { 'set-cookie': `demo=${sent.length}` } })
  })
  const result = await site.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: 5, pollTimeoutMs: 20 })
  assert.deepEqual(sent, ['demo=old', 'demo=1', 'demo=2', 'demo=3'])
  assert.deepEqual(result.cookies, ['demo=4'])
  assert.deepEqual(session.cookies, ['demo=old'])
  assert.equal(result.text, 'ready')
  assert.equal((await run(frame(row([null, null, { 7: ['rendering'] }])))).text, 'rendering')
}))

test('a pending job with a damaged trailer resolves by ID without a second generation', () => virtualTime(async () => {
  let generations = 0, polls = 0
  const site = createSiteClient(async url => {
    if (url.includes('StreamGenerate')) {
      generations++
      return new Response(pending + '[["wrb.fr",null,')
    }
    polls++
    return new Response(history('ready'))
  })
  const result = await site.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: 2, pollTimeoutMs: 5 })
  assert.deepEqual([generations, polls, result.text], [1, 1, 'ready'])
}))

test('a text-only rolling summary stops at job acknowledgement without polling for media', () => virtualTime(async () => {
  let posts = 0, polls = 0
  const site = createSiteClient(async url => {
    if (url.includes('StreamGenerate')) { posts++; return new Response(pending) }
    polls++
    return new Response(history('ready'))
  })
  const adapter = new GeminiWebAdapter({ site, readAccount: async () => ({}), sessions: { ensure: async () => session, warm() {} } })
  const stream = adapter.stream({ model: 'gemini-auto', messages: [{ role: 'user', content: 'x'.repeat(770_000) }] })
  await assert.rejects(stream.next(), { code: CODES.MALFORMED })
  assert.deepEqual([posts, polls], [1, 0])
}))

test('async polling deadline covers sleep, headers, retry backoff and a stalled body', () => virtualTime(async () => {
  for (const mode of ['zero', 'sleep', 'headers', 'retry', 'body']) {
    const start = Date.now()
    let polls = 0, cancelled = false
    const site = createSiteClient(async url => {
      if (url.includes('StreamGenerate')) return new Response(pending)
      polls++
      if (mode === 'headers') return new Promise(() => {})
      if (mode === 'retry') return new Response('', { status: 503 })
      return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    })
    const pollTimeoutMs = mode === 'zero' ? 0 : 10
    const result = await site.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: mode === 'sleep' ? 50 : 2, pollTimeoutMs })
    assert.equal(result.text, 'rendering')
    assert.equal(polls, ['zero', 'sleep'].includes(mode) ? 0 : 1, mode)
    assert.ok(Date.now() - start <= pollTimeoutMs, mode)
    if (mode === 'body') assert.ok(cancelled)
  }
}))

test('media generation deadline sends no late request and leaves a settled download its own idle budget', () => virtualTime(async () => {
  let calls = 0
  const item = { url: '/clip', kind: 'video' }
  const site = createSiteClient(async () => {
    calls++
    return new Response('', { status: 206 })
  })
  await assert.rejects(site.downloadMedia(session, item, undefined, { pollIntervalMs: 50, pollTimeoutMs: 10 }), failure(CODES.TIMEOUT, true))
  assert.equal(calls, 1)
  assert.ok(Date.now() <= 10)
  let gets = 0
  const ready = createSiteClient(async (_, { signal }) => {
    if (++gets === 1) return new Response(null, { status: 206 })
    return new Response(new ReadableStream({ start(c) {
      signal.addEventListener('abort', () => c.error(signal.reason), { once: true })
      setTimeout(() => { c.enqueue(Uint8Array.of(1)); c.close() }, 20)
    } }))
  })
  const media = await ready.downloadMedia(session, item, undefined, { pollIntervalMs: 2, pollTimeoutMs: 5 })
  assert.equal(gets, 2)
  assert.deepEqual(media.data, Uint8Array.of(1))
}))

test('caller cancellation during a poll outranks timeout fallback and stops all retries', () => virtualTime(async () => {
  for (const phase of ['sleep', 'headers', 'body']) {
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    let polls = 0, cancelled = false
    const site = createSiteClient(async url => {
      if (url.includes('StreamGenerate')) return new Response(pending)
      polls++
      if (phase === 'headers') return new Promise(() => {})
      return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    })
    setTimeout(() => controller.abort(reason), phase === 'sleep' ? 1 : 3)
    await assert.rejects(site.streamTurn(session, payload, undefined, controller.signal, { pollIntervalMs: 2, pollTimeoutMs: 10 }), error => error === reason)
    assert.equal(polls, phase === 'sleep' ? 0 : 1)
    assert.equal(cancelled, phase === 'body')
  }
}))

test('query parameters in image URLs stay unchanged and require only one GET', async () => {
  const seen = []
  const url = `${base}/gg/abc?format=s1024-rj`
  const site = createSiteClient(async href => { seen.push(href); return new Response(Uint8Array.of(1)) })
  await site.downloadMedia(session, { kind: 'image', url })
  assert.deepEqual(seen, [url])
})

test('HTTP 200 JSON and text gateway failures cannot land as media, valid magic bytes win', async () => {
  const item = { kind: 'image', url: `${base}/media` }
  for (const type of ['application/json', 'application/problem+json; charset=utf-8', 'text/plain']) {
    const site = createSiteClient(async () => new Response('{"code":400}', { headers: { 'content-type': type } }))
    await assert.rejects(site.downloadMedia(session, item), failure(CODES.MALFORMED, false))
  }
  const jpeg = Uint8Array.of(255, 216, 255, 1)
  const site = createSiteClient(async () => new Response(jpeg, { headers: { 'content-type': 'text/plain' } }))
  assert.equal((await site.downloadMedia(session, item)).mediaType, 'image/jpeg')
})

test('previews receive the response cookie update before the turn settles', async () => {
  const site = createSiteClient(async () => new Response(frame(answer('ready')), { headers: { 'set-cookie': 'demo=renewed; Path=/' } }))
  const seen = []
  const turn = await site.streamTurn(session, payload, (_update, cookies) => seen.push(cookies))
  assert.deepEqual(seen, [['demo=renewed']])
  assert.deepEqual(turn.cookies, ['demo=renewed'])
  assert.deepEqual(session.cookies, ['demo=old'])
})

test('HTTP-like JSON codes agree across gateway and account endpoints, including string codes', async () => {
  for (const [status, expected, retryable] of [
    [400, CODES.UNKNOWN, false], ['401', CODES.AUTH, false], ['403', CODES.AUTH, false],
    ['404', CODES.UNKNOWN, false], [408, CODES.TIMEOUT, true], ['429', CODES.RATE_LIMIT, true],
    [503, CODES.SERVER, true],
  ]) {
    const site = createSiteClient(async () => Response.json({ code: status, msg: 'request rejected' }))
    for (const send of [
      () => site.streamTurn(session, payload), () => site.getProfile(base, []), () => site.listCars(base, []),
      () => site.enterCar(base, [], 'a', 'gemini'), () => site.login(base, {}),
    ]) {
      await assert.rejects(send, error => {
        assert.notEqual(error.carScoped, true, `${status} is a gateway response`)
        return failure(expected, retryable)(error)
      })
    }
  }
  const denied = createSiteClient(async () => Response.json({ code: 0, msg: 'invalid password' }))
  await assert.rejects(denied.login(base, {}), failure(CODES.AUTH, false))
  await assert.rejects(denied.enterCar(base, [], 'a', 'gemini'), { code: CODES.UNKNOWN, carScoped: true })
  await assert.rejects(run(JSON.stringify({ code: '400', msg: 'prompt too long' })), failure(CODES.CONTEXT_WINDOW_EXCEEDED, false))
})

test('account endpoints agree on numeric and decimal string statuses, including car-specific refusals', async () => {
  for (const code of [1, '1']) {
    const site = createSiteClient(async () => Response.json({ code, data: { isGeminiPro: true, list: [] } },
      { headers: { 'set-cookie': 'demo=ok' } }))
    assert.deepEqual(await site.login(base, {}), ['demo=ok'])
    assert.deepEqual(await site.enterCar(base, [], 'a', 'gemini'), ['demo=ok'])
    assert.deepEqual(await site.listCars(base, []), [])
    assert.equal((await site.getProfile(base, [])).tier, 'Pro')
  }
  const declined = createSiteClient(async () => Response.json({ code: '0', msg: 'unavailable' }))
  await assert.rejects(declined.enterCar(base, [], 'a', 'gemini'), { code: CODES.UNKNOWN, carScoped: true })
  for (const code of [null, false, '', [], [1]]) {
    const site = createSiteClient(async () => Response.json({ code }))
    await assert.rejects(site.login(base, {}), failure(CODES.MALFORMED, false))
    await assert.rejects(site.enterCar(base, [], 'a', 'gemini'), failure(CODES.MALFORMED, false))
  }
})

test('media uses the site cookie only for its own origin, including relative upload targets', async () => {
  for (const [url, sameOrigin] of [['/upload', true], [`${base}/upload`, true], ['https://cdn.invalid/file', false], [`${base}:8443/upload`, false]]) {
    const sent = []
    const site = createSiteClient(async (target, init) => {
      sent.push([target, init.headers.cookie])
      if (sent.length === 1) return new Response(null, { headers: { 'x-goog-upload-url': url } })
      if (sent.length === 2) return new Response('/uploaded/reference')
      return new Response(Uint8Array.of(1, 2), { headers: { 'content-type': 'image/png' } })
    })
    await site.uploadImage(base, session.cookies, { mediaType: 'image/png', data: Uint8Array.of(1) })
    await site.downloadMedia(session, { kind: 'image', url })
    assert.equal(sent[0][1], 'demo=old')
    for (const entry of sent.slice(1)) assert.deepEqual(entry, [new URL(url, base).href, sameOrigin ? 'demo=old' : undefined])
  }
})

test('a socket reset cannot erase an explicit RPC fault or resubmit an acknowledged job', async () => {
  const broken = text => new ReadableStream({ start(c) {
    c.enqueue(Buffer.from(text))
    setImmediate(() => c.error(new Error('connection reset')))
  } })
  for (const [status, code] of [[401, CODES.AUTH], [429, CODES.RATE_LIMIT], [1173, CODES.QUOTA]]) {
    const row = ['er', null, null, null, null, status, 'request failed']
    await assert.rejects(run(broken(frame(row))), { code, upstreamCode: status })
  }
  let generations = 0, polls = 0
  const site = createSiteClient(async url => {
    if (url.includes('StreamGenerate')) {
      generations++
      return new Response(broken(pending))
    }
    polls++
    return new Response(history('ready'))
  })
  const result = await site.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 500 })
  assert.deepEqual([generations, polls, result.text], [1, 1, 'ready'])
  const rejected = new GeminiWebError('consumer rejected', CODES.TRANSPORT)
  await assert.rejects(run(pending, () => { throw rejected }), e => e === rejected)
})

test('a split stop marker wins at the byte boundary and releases the live RPC reader with its cookie delta', () => virtualTime(async () => {
  for (const [value, text, reason] of [['END! hidden', 'abc', 'stop'], ['ENough!', 'abcE', 'max-tokens']]) {
    let cancelled = 0
    const updates = [], events = []
    const site = createSiteClient(async () => new Response(new ReadableStream({
      start(c) {
        for (let i = 1; i <= value.length; i++) c.enqueue(Buffer.from(frame(answer('abc' + value.slice(0, i)))))
      },
      cancel() { cancelled++ },
    }), { headers: { 'set-cookie': 'route=new' } }))
    const current = { ...session, carId: 'first', epoch: 2 }
    const adapter = new GeminiWebAdapter({ site, readAccount: async () => ({}), sessions: {
      current, ensure: async () => current, warm() {}, updateCookies(...args) { updates.push(args) },
    } })
    const messages = [{ role: 'user', content: 'respond briefly' }]
    for await (const event of adapter.stream({ messages, model: 'gemini-auto', maxTokens: 1, stop: ['END!'] })) events.push(event)
    assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), text)
    assert.equal(events.at(-1).reason.kind, reason)
    assert.equal(cancelled, 1)
    assert.deepEqual(updates, [['first', ['route=new'], 2]])
  }
}))

test('a terminal authentication error in a poll outranks an earlier candidate and agrees with generation', () => virtualTime(async () => {
  for (const error of [frame(['er', null, null, null, null, 400, 'session expired']),
    frame(['er', null, null, null, null, 401]), frame(['wrb.fr', 'hNvQHb', null, null, null, [16]])]) {
    await assert.rejects(run(error), { code: CODES.AUTH })
    for (const prefix of ['', history('answer')]) {
      const site = createSiteClient(async url => new Response(url.includes('StreamGenerate') ? pending : prefix + error))
      await assert.rejects(site.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 10 }), { code: CODES.AUTH })
    }
    const recovered = createSiteClient(async url => new Response(url.includes('StreamGenerate') ? pending : error + history('recovered')))
    assert.equal((await recovered.streamTurn(session, payload, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 10 })).text, 'recovered')
  }
}))

test('response cookies distinguish changes from the complete jar across multiple polls', () => virtualTime(async () => {
  const replies = [[pending, 'route=a'], [history('rendering'), 'demo=new'], [history('ready'), 'route=b']]
  const site = createSiteClient(async () => {
    const [data, pair] = replies.shift()
    return new Response(data, { headers: { 'set-cookie': pair } })
  })
  const result = await site.streamTurn({ ...session, cookies: ['demo=old', 'unrelated=old'] }, payload, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 10 })
  assert.deepEqual(result.cookies, ['demo=new', 'unrelated=old', 'route=b'])
  assert.deepEqual(result.cookieUpdates, ['route=b', 'demo=new'])
}))

test('the adapter never resubmits an acknowledged job on a poll failure or a pending notice', () => virtualTime(async () => {
  for (const scenario of ['HTTP auth', 'RPC auth', 'gateway auth', 'pending notice', 'job failure']) {
    let posts = 0, polls = 0, drops = 0, rebuilds = 0
    const notice = 'Something went wrong. Please try again.'
    const site = createSiteClient(async url => {
      if (url.includes('StreamGenerate')) {
        posts++
        return new Response(scenario === 'pending notice' ? pending.replace('rendering', notice) : pending)
      }
      polls++
      if (scenario === 'HTTP auth') return new Response('', { status: 401 })
      if (scenario === 'RPC auth') return new Response(frame(['wrb.fr', 'hNvQHb', null, null, null, [16]]))
      if (scenario === 'gateway auth') return Response.json({ code: 403, msg: 'expired' })
      if (scenario === 'job failure') return new Response(history(notice))
      return new Response('', { status: 400 })
    })
    const current = { ...session, carId: 'a', epoch: 1 }
    const adapter = new GeminiWebAdapter({
      site, readAccount: async () => ({}), sessions: {
        current, ensure: async () => current, warm() {},
        invalidate() { drops++ }, async rebuild() { rebuilds++; return current },
      },
    })
    const events = []
    const run = async () => {
      for await (const chunk of adapter.stream({ model: 'gemini-auto', messages: [{ role: 'user', content: 'make a video' }] })) events.push(chunk)
    }
    if (scenario.endsWith('auth')) {
      await assert.rejects(run(), { code: CODES.AUTH, retryable: false })
      assert.equal(drops, 1)
    } else {
      await run()
      assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), notice)
      assert.equal(drops, 0)
    }
    assert.deepEqual({ posts, polls, rebuilds }, { posts: 1, polls: 1, rebuilds: 0 }, scenario)
  }
}))

test('an accepted job stays protected after a distinct candidate, a reversed notice or a damaged trailer', () => virtualTime(async () => {
  const job = row([null, ['c', 'r'], { 7: ['rendering'] }])
  const other = answer('Rendering your video.')
  for (const scenario of ['rpc', 'overflow', 'echo first', 'reset', 'truncated', 'complete']) {
    let posts = 0, polls = 0
    const site = createSiteClient(async url => {
      if (!url.includes('StreamGenerate')) { polls++; return new Response(history('ready')) }
      posts++
      const fail = ['wrb.fr', null, null, null, null, [scenario === 'overflow' ? 413 : 14]]
      if (scenario === 'echo first') return new Response(frame(answer('rendering'), job, fail))
      if (scenario === 'rpc' || scenario === 'overflow') return new Response(frame(job, other, fail))
      const text = frame(job, other)
      if (scenario === 'truncated') return new Response(text + '[["wrb.fr",')
      if (scenario === 'reset') return new Response(new ReadableStream({
        start(c) { c.enqueue(Buffer.from(text)) }, pull(c) { c.error(new Error('socket closed')) },
      }))
      return new Response(text)
    })
    const published = []
    const result = site.streamTurn(session, payload, u => { if (u.jobAccepted && u.text) published.push(u.text) })
    if (['rpc', 'overflow', 'echo first'].includes(scenario)) {
      await assert.rejects(result, { code: CODES.UNKNOWN, jobAccepted: true, retryable: false })
      assert.deepEqual(published, [])
    } else {
      const turn = await result
      assert.equal(turn.jobAccepted, true)
      assert.equal(turn.text, scenario === 'complete' ? 'Rendering your video.' : 'ready')
      assert.deepEqual(published, [turn.text], scenario)
    }
    assert.equal(posts, 1)
    assert.equal(polls, scenario === 'reset' || scenario === 'truncated' ? 1 : 0)
  }
}))

test('an accepted inline job emits confirmed text once without repeating prefetched media', async () => {
  const candidate = ['rc', ['Your video is ready.']]
  candidate[12] = [{ 60: [[[[[null, 2, 'video.mp4', null, null, 'demo', null, [base + '/thumb', base + '/video.mp4']]]]]] }]
  const updates = []
  const turn = await run(pending + frame(row([null, ['c', 'r'], null, null, [candidate]])), update => updates.push(update))
  assert.equal(turn.media.length, 1)
  assert.deepEqual(updates.flatMap(u => u.media), turn.media)
  assert.deepEqual(updates.filter(u => u.text).map(u => u.text), [turn.text])
  assert.equal(updates.find(u => u.media.length).text, '')
  assert.equal(updates.at(-1).jobAccepted, true)
})

test('business refusals and malformed successes stay outside the DSH retry policy', async () => {
  const adapter = new GeminiWebAdapter({})
  const codes = adapter.providerRetryPolicy('gemini-web').retryableCodes
  for (const phase of ['entry', 'start', 'finalize', 'login']) {
    const site = createSiteClient(async (_, init) => {
      if (phase === 'login') return new Response('not JSON')
      if (phase === 'finalize' && init.headers['x-goog-upload-command'] === 'start') {
        return new Response(null, { headers: { 'x-goog-upload-url': '/finalize' } })
      }
      return Response.json({ code: 0, msg: 'unsupported' })
    })
    const attempt = phase === 'entry' ? site.enterCar(base, [], 'a', 'gemini') : phase === 'login'
      ? site.login(base, {}) : site.uploadImage(base, [], { data: Uint8Array.of(1), mediaType: 'image/png' })
    await assert.rejects(attempt, error => {
      assert.equal(error.retryable, false)
      assert.ok(!codes.includes(error.failure.code), phase)
      if (phase === 'entry') assert.equal(error.carScoped, true)
      return true
    })
  }
})

test('local car and conversation failures cannot restart the outer DSH retry budget', async () => {
  for (const [code, limit] of [[1061, 13], [1097, 2]]) {
    let attempts = 0, switches = 0, serverErrors = 0
    const site = createSiteClient(async () => {
      attempts++
      return new Response(frame(['wrb.fr', null, null, null, null, [code]]))
    })
    const sessions = {
      ensure: async () => ({ ...session, carId: 'initial' }), warm() {}, invalidate() {}, discardCar() {},
      rebuild: async () => ({ ...session, carId: String(++switches) }),
      recordServerError() { serverErrors++ },
    }
    const adapter = new GeminiWebAdapter({ site, sessions, readAccount: async () => ({}) })
    const stream = adapter.stream({ model: 'gemini-auto', messages: [{ role: 'user', content: 'question' }] })
    await assert.rejects(stream.next(), error => {
      assert.equal(error.upstreamCode, code)
      assert.ok(!adapter.providerRetryPolicy().retryableCodes.includes(error.failure.code))
      return true
    })
    assert.deepEqual([attempts, switches, serverErrors], [limit, limit - 1, 0])
  }
})

test('a gateway code zero is a business refusal unless the response identifies auth or overflow', async () => {
  for (const code of [0, '0']) {
    const site = createSiteClient(async () => Response.json({ code, msg: 'request rejected' }))
    await assert.rejects(site.streamTurn(session, payload), failure(CODES.UNKNOWN, false))
    await assert.rejects(site.listCars(base, []), failure(CODES.UNKNOWN, false))
    await assert.rejects(site.getProfile(base, []), failure(CODES.UNKNOWN, false))
    await assert.rejects(run(JSON.stringify({ code, msg: 'login expired' })), failure(CODES.AUTH, false))
    await assert.rejects(run(JSON.stringify({ code, msg: 'prompt too long' })), failure(CODES.CONTEXT_WINDOW_EXCEEDED, false))
  }
})

test('malformed gateway replies do not imply an empty pool, an unusable car or a binary image', async () => {
  for (const input of [{}, null, [], { data: { list: null } }]) {
    const site = createSiteClient(async () => Response.json(input))
    await assert.rejects(site.listCars(base, []), { code: CODES.MALFORMED })
    await assert.rejects(site.enterCar(base, [], 'car', 'gemini'), error => !error.carScoped && error.code === CODES.MALFORMED)
  }
  const empty = createSiteClient(async () => Response.json({ code: 1, data: { list: [] } }))
  assert.deepEqual(await empty.listCars(base, []), [])
  for (const type of ['application/octet-stream', 'image/png']) {
    const site = createSiteClient(async () => Response.json({ code: 503, msg: 'temporarily unavailable' }, { headers: { 'content-type': type } }))
    await assert.rejects(site.downloadMedia(session, { kind: 'image', url: '/image' }), { code: CODES.MALFORMED })
    await assert.rejects(site.pageTokens(base, []), { code: CODES.SERVER, retryable: true })
  }
})

/** Offline request counts. Reproduce the default DSH code-based retry decision,
 * with no host backoff or real site traffic. Copy this file to an older checkout
 * and use --counts-only for a comparison without the new regression assertions. */
import assert from 'node:assert/strict'
import { GeminiWebAdapter } from './src/adapter.mjs'
import { SessionManager } from './src/session.mjs'
import { createSiteClient } from './src/site.mjs'

const base = 'https://offline.invalid'
const readAccount = async () => ({ base, userToken: 'fixture', password: 'fixture', carType: 'gemini' })
const row = (data, id = null) => ['wrb.fr', id, JSON.stringify(data)]
const frame = (...rows) => {
  const body = JSON.stringify(rows)
  return `)]}'\n${Buffer.byteLength(body)}\n${body}\n`
}
const answer = text => row([null, ['c', 'r'], null, null, [['rc', [text]]]])
const fault = code => frame(['wrb.fr', null, null, null, null, [code]])
const partial = 'This is a visible partial answer before the normal response has finished.'
const job = row([null, ['c', 'r'], { 7: ['Rendering'] }])
const ready = frame(row([[[['c', 'r'], null, null, [[['rc', ['ready']]]]]]], 'hNvQHb'))
const disconnect = prefix => new ReadableStream({
  start(controller) { controller.enqueue(Buffer.from(prefix)) },
  pull(controller) { controller.error(new Error('connection reset')) },
})

async function measure(label, reply, expected, { cars = 1, length = 4, tools, image = false } = {}) {
  let posts = 0, polls = 0, retries = 0, starts = 0, finalizes = 0, result
  const site = createSiteClient(async url => {
    const { origin, pathname } = new URL(url)
    assert.equal(origin, base)
    switch (pathname.split('/').filter(Boolean).at(-1)) {
      case 'login': return Response.json({ code: 1 }, { headers: { 'set-cookie': 'demo=offline' } })
      case 'getme': return Response.json({ code: 1, data: {} })
      case 'geminiCarpage': return Response.json({ code: 1, data: { list: Array.from({ length: cars }, (_, i) => ({ carID: `car-${i}`, status: 1 })) } })
      case 'loginSession': return Response.json({ code: 1, data: '/app' })
      case 'app': return Response.json({ SNlM0e: 'a', FdrFJe: 'f', cfb2h: 'b' })
      case 'upload':
        starts++
        return new Response(null, { headers: { 'x-goog-upload-url': `${base}/finalize` } })
      case 'finalize':
        finalizes++
        return Response.json({ code: 0, msg: 'unsupported file type' })
      case 'StreamGenerate': return new Response(reply(++posts))
      case 'batchexecute': polls++; return new Response(ready)
      default: assert.fail(`Unexpected site request ${pathname}`)
    }
  })
  const sessions = new SessionManager({ site, readAccount, writeSnapshot: async () => {}, onRebuild: () => adapter.clearThreads() })
  const readImage = async () => ({ data: Uint8Array.of(1), mediaType: 'image/png' })
  const adapter = new GeminiWebAdapter({ site, sessions, readAccount, readImage })
  const content = [{ type: 'text', text: 'x'.repeat(length) }]
  if (image) content.push({ type: 'image', attachment: { attachmentId: 'image', name: 'sample.png', mediaType: 'image/png' } })
  const request = { provider: 'gemini-web', model: 'gemini-auto', sessionId: 'demo', tools, messages: [{ role: 'user', content }] }
  const policy = adapter.providerRetryPolicy(request.provider)
  try {
    for (;;) {
      try {
        for await (const event of adapter.stream(request)) if (event.type === 'finish') result = event.reason.kind
        break
      } catch (error) {
        result = error.failure?.code
        if (!result) throw error
        if (!policy.retryableCodes.includes(result) || retries >= policy.maxRetries) break
        retries++
      }
    }
  } finally {
    sessions.dispose()
  }
  const uploads = image ? ` | ${starts} starts | ${finalizes} finalizes` : ''
  console.log(`${label} | ${posts} generations | ${polls} polls | ${retries} outer retries | ${result}${uploads}`)
  if (!process.argv.includes('--counts-only')) {
    assert.deepEqual([posts, polls, retries, result], expected, label)
    assert.deepEqual([starts, finalizes], image ? [1, 1] : [0, 0], label)
  }
}

// Skip the local transport pause and poll interval. Leave all deadlines intact.
const timeout = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms < 10_000 ? 0 : ms, ...args)
try {
  await measure('healthy', () => frame(answer('ok')), [1, 0, 0, 'stop'])
  await measure('partial-disconnect', () => disconnect(frame(answer(partial))), [1, 0, 0, 'STREAM_CLOSED'])
  await measure('truncated-trailer', () => frame(answer(partial)) + '[["wrb.fr",', [1, 0, 0, 'STREAM_CLOSED'])
  await measure('accepted-disconnect', () => disconnect(frame(job, answer('Rendering your clip.'))), [1, 1, 0, 'stop'])
  await measure('broken-tools', () => frame(answer('{"tool_calls":[')), [2, 0, 0, 'MALFORMED_RESPONSE'], { tools: [{ name: 'read' }] })
  await measure('account-unavailable', () => fault(1061), [13, 0, 0, 'UNKNOWN'], { cars: 40 })
  await measure('canned-summaries', () => frame(answer('Something went wrong. Please try again.')),
    [2, 0, 0, 'CONTEXT_WINDOW_EXCEEDED'], { cars: 2, length: 770_000 })
  await measure('transient-server', n => n === 1 ? fault(14) : frame(answer('ok')), [2, 0, 1, 'stop'])
  await measure('upload-refused-finalize', () => frame(answer('unexpected')), [0, 0, 0, 'FILES_API'], { image: true })
} finally {
  globalThis.setTimeout = timeout
}

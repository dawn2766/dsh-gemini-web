/** Offline adapter timing. No credentials, network, sleeps or elapsed-time assertions. */
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
import { GeminiWebAdapter, splitReplayChunks } from './src/adapter.mjs'

const model = 'gemini-neon'
const user = content => ({ role: 'user', content })
const answer = content => ({ role: 'assistant', content })
const samples = {
  'short': [user('Ping')],
  'history-512KiB': Array.from({ length: 256 }, () => [user('x'.repeat(1024)), answer('y'.repeat(1024))]).flat().concat(user('next')),
  'rolling-1.5MiB': [user('a'.repeat(500 * 1024)), answer('b'.repeat(500 * 1024)), user('c'.repeat(500 * 1024))],
  'dense-384KiB': [user('"\\'.repeat(192 * 1024))],
}
const session = { carId: 'bench', epoch: 1, cookies: [] }
const requests = []
const adapter = new GeminiWebAdapter({
  sessions: { ensure: async () => session, current: session, warm() {} },
  readAccount: async () => ({}),
  site: { async streamTurn(_session, { inner }) {
    requests.push(Buffer.byteLength(inner[0][0]))
    return { text: 'ok', conv: 'c', resp: 'r', media: [], steps: [] }
  } },
})
async function measure(name, run, iterations = 1) {
  const times = []
  for (let round = 0; round < 10; round++) {
    requests.length = 0
    const start = performance.now()
    for (let i = 0; i < iterations; i++) await run()
    if (round > 2) times.push((performance.now() - start) / iterations)
  }
  times.sort((a, b) => a - b)
  console.log(name, times[3].toFixed(3), 'ms', 'requests:', requests.length / iterations, 'prompt bytes:', requests.slice(0, requests.length / iterations).join(','))
}
const call = async messages => {
  let result = ''
  for await (const c of adapter.stream({ model, messages, sessionId: 'bench' })) if (c.type === 'text-delta') result += c.text
  assert.equal(result, 'ok')
}
for (const [name, messages] of Object.entries(samples)) {
  await measure(name, async () => { adapter.clearThreads(); await call(messages) }, name === 'short' ? 50 : 1)
}
const threaded = samples['history-512KiB'].slice()
adapter.clearThreads()
await call(threaded)
await measure('incremental-512KiB', async () => { threaded.push(answer('ok'), user('next')); await call(threaded) })
const dense = 'abc中文😀"\\\n'.repeat(105_000)
await measure('chunk-unicode', () => { assert.equal(splitReplayChunks(dense).join(''), dense) })

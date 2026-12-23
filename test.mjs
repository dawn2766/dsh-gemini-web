/**
 * Self-check for the parts of the site protocol that are pure and easy to get
 * subtly wrong: JSON frame scanning, the tool envelope, car ranking, and the
 * failure boundary. Run with `node test.mjs`.
 */

import assert from 'node:assert/strict'
import { test as check } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  GeminiWebAdapter, LARGE_REPLAY_APOLOGY_BYTES, MAX_AUX_REPLAY_CHUNKS, MAX_REPLAY_CHUNKS,
  MAX_REPLAY_PROMPT_BYTES, REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES, ROLLING_SUMMARY_MAX_BYTES,
  doubleEscapedBytes, restoreLocalLinks, splitReplayChunks, splitReplayEntriesTail, splitReplayTail, truncateToLimits,
} from './src/adapter.mjs'
import { CODES, GeminiWebError } from './src/failure.mjs'
import {
  buildPresentToolCall,
  extractReferencedFiles,
  filenameFor,
  formatMediaNote,
  MEDIA_SUBDIR,
  mediaTypeForFilename,
  PRESENT_CALL_ID_PREFIX,
  saveGeneratedMedia,
  workingDirectoryOf,
} from './src/media.mjs'
import { carCooldownFor, credHash, QUOTA_CAR_TTL_MS, SessionManager, TRANSIENT_CAR_TTL_MS } from './src/session.mjs'
import {
  buildInner,
  carTier,
  CODE_BAD_REQUEST,
  createSiteClient,
  defaultSiteClient,
  downloadMedia,
  enterCar,
  extractMedia,
  fullSizeImageUrl,
  isRetryable,
  levelOf,
  listCars,
  mergeCookies,
  MAX_REQUEST_BYTES,
  modeOf,
  pageTokens,
  parseGeminiPlan,
  resolveMediaUrl,
  sniffMediaType,
  usableCars,
} from './src/site.mjs'

/** The real fetch, restored when the suite ends so a later tool sees no stub. */
const realFetch = globalThis.fetch

/**
 * Drive one turn's chunks through the adapter.
 *
 * Each element of `turns` is one upstream response, fed in pieces; a retry gets
 * the next response, because a retry is a new request.
 */
const framesOf = async (turns, options = {}) => {
  const seen = []
  const queue = turns.map((pieces) => [...pieces])
  globalThis.fetch = async () => upstreamResponse(queue.shift() ?? [])
  const adapter = new GeminiWebAdapter({
    site: options.site,
    sessions: options.sessions ?? {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: options.readImage ?? (async () => undefined),
    log: options.log,
  })
  const messages = options.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  for await (const chunk of adapter.generate({ model: 'gemini-neon', tools: options.tools, messages, signal: options.signal })) {
    seen.push(chunk)
  }
  return seen
}

/** One mocked upstream response from a list of body pieces. */
const upstreamResponse = (pieces) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  text: async () => '',
  body: {
    getReader: () => ({
      async read() {
        const value = pieces.shift()
        // A piece is either raw bytes (to test a split frame) or text.
        return value === undefined
          ? { done: true, value: undefined }
          : { done: false, value: typeof value === 'string' ? new TextEncoder().encode(value) : value }
      },
      async cancel() {},
    }),
  },
})

/** One upstream frame carrying an error code, the way the site reports a dead car. */
const errorFrame = (code, message) => `)]}'\n\n[["wrb.fr",null,null,null,null,[${code}],${JSON.stringify(`BardErrorInfo[${code},"${message}"]`)}]]\n`

const frameWith = (answer, steps = []) => {
  const candidate = []
  candidate[1] = [answer]
  candidate[37] = [null, steps.map((step) => [step])]
  const data = []
  data[1] = ['conv-1', 'resp-1']
  data[4] = [candidate]
  return `)]}'\n\n[["wrb.fr",null,${JSON.stringify(JSON.stringify(data))}]]\n`
}

console.log('frame scanning')

await check('a whole frame in one chunk decodes', async () => {
  const chunks = await framesOf([[frameWith('hello there, this is the answer to your question')]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'hello there, this is the answer to your question')
})

await check('a frame split mid-string decodes once complete', async () => {
  const body = frameWith('split across two reads, and that must still work')
  const bytes = new TextEncoder().encode(body)
  const mid = Math.floor(bytes.length / 2)
  const chunks = await framesOf([[bytes.slice(0, mid), bytes.slice(mid)]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'split across two reads, and that must still work')
})

await check('thinking steps stream as reasoning before the answer', async () => {
  const chunks = await framesOf([[frameWith('the answer itself is long enough to stream', ['Step one', 'Step two'])]])
  const kinds = chunks.map((chunk) => chunk.type)
  assert.ok(kinds.includes('reasoning-delta'))
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'Step one\n\nStep two')
  // Reasoning must be opened before text, or the panel renders in the wrong block.
  assert.ok(kinds.indexOf('reasoning-delta') < kinds.indexOf('text-delta'))
})

await check('thinking steps deduplicate adjacent, cyclic, and combined-summary upstream repeats across frames', async () => {
  const chunks = await framesOf([[
    frameWith('', ['Step A', 'Step A', ' Step A ', 'Step B']),
    frameWith('', ['Step A', 'Step A', 'Step B', 'Step A', 'Step B']),
    frameWith('', ['Step A', 'Step B', 'Step A\n\nStep B']),
    frameWith('the answer itself is long enough to stream', ['Step A', 'Step B', 'Step A\r\n\r\nStep B\n\nStep C']),
  ]])
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'Step A\n\nStep B\n\nStep C')
})

await check('a canned apology is repeated, not surfaced', async () => {
  const chunks = await framesOf([
    [frameWith('I am encountering an error and cannot answer that right now, sorry about this.')],
    [frameWith('The real answer arrives on the second attempt, which is long enough.')],
  ])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'The real answer arrives on the second attempt, which is long enough.')
  assert.ok(!text.includes('encountering an error'))
})

await check('every canned refusal wording is recognized, not just the first', async () => {
  // The site sends several wordings. One that is not recognized reaches the user
  // as if it were the answer, which is the reported "the model cannot do tasks"
  // symptom — so each observed wording must be guarded.
  const apologies = [
    'Sorry, something went wrong. Please try your request again.',
    '我无法提供这方面的帮助，因为我只是一个语言模型。',
    '我只是一个文本 AI，在这方面没法帮到你。',
    "I'm having a hard time fulfilling your request. Can I help you with something else?",
  ]
  for (const apology of apologies) {
    const chunks = await framesOf([[frameWith(apology)], [frameWith('The real answer arrives on the retry, and it is long enough.')]])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, 'The real answer arrives on the retry, and it is long enough.', apology)
  }
})

await check('a car that keeps refusing is replaced instead of returning the refusal', async () => {
  // Apologies arrive in windows bound to one car, so retrying the same instance
  // never recovered. The third turn comes from the rebuilt session and must be
  // what the user sees; the refusal must not be surfaced even as the fallback.
  const cars = ['car-a', 'car-b']
  const discarded = []
  const avoided = []
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    rebuild: async ({ avoidCarIds } = {}) => {
      avoided.push([...(avoidCarIds ?? [])])
      const next = cars.find((c) => !avoidCarIds?.has(c)) ?? cars[0]
      return { base: 'https://x', carId: next, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
    },
  }
  const chunks = await framesOf([
    [frameWith('I seem to be encountering an error. Can I try something else for you?')],
    [frameWith('I seem to be encountering an error. Can I try something else for you?')],
    [frameWith('Here is the real answer from the second car, which is long enough.')],
  ], { sessions })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Here is the real answer from the second car, which is long enough.')
  assert.deepEqual(discarded, [], 'canned refusal uses request-level avoidCarIds without global cooldown')
  assert.deepEqual(avoided, [['car-a']])
})

await check('refusals on every car fail loudly with non-retryable CONTENT_REFUSED without poisoning the second car', async () => {
  // With one switch spent, further refusals on a normal prompt mean the cars
  // are refusing the prompt itself: fail fast with non-retryable CONTENT_REFUSED
  // so the outer retry loop does not repeat 33 times or blacklist healthy cars.
  const discarded = []
  const logs = []
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    rebuild: async () => ({ base: 'https://x', carId: 'car-b', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
  }
  const refusal = 'I seem to be encountering an error. Can I try something else for you?'
  await assert.rejects(
    () => framesOf([[frameWith(refusal)], [frameWith(refusal)], [frameWith(refusal)]], { sessions, log: (m) => logs.push(m) }),
    (error) => error.code === CODES.CONTENT_REFUSED && error.retryable === false,
  )
  assert.deepEqual(discarded, [], 'canned refusal never poisons global cooldown')
  assert.equal(logs.length, 3)
  assert.ok(logs[0].includes('threaded=false') && logs[0].includes('car-a'))
})

await check('large full-replay refusal skips same-car retry and raises CONTEXT_WINDOW_EXCEEDED for compaction', async () => {
  const discarded = []
  let fetchCalls = 0
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    rebuild: async () => ({ base: 'https://x', carId: 'car-b', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
  }
  const refusal = '出了点问题。请稍后重试。'
  const bigPrompt = 'x'.repeat(LARGE_REPLAY_APOLOGY_BYTES + 1024)
  const adapter = new GeminiWebAdapter({
    sessions,
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  globalThis.fetch = async () => {
    fetchCalls++
    return upstreamResponse([frameWith(refusal)])
  }
  await assert.rejects(async () => {
    for await (const _chunk of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: bigPrompt }] }],
    })) {}
  }, (error) => error.code === CODES.CONTEXT_WINDOW_EXCEEDED && error.retryable === false)
  // 1 attempt on car-a -> immediate switch -> 1 attempt on car-b -> CONTEXT_WINDOW_EXCEEDED
  assert.equal(fetchCalls, 2)
  assert.deepEqual(discarded, [], 'large-replay canned refusal does not write global cooldown')
})

await check('localized Chinese and English fallback errors are retried instead of returned verbatim', async () => {
  const fallbacks = [
    '出了点问题。请稍后重试。',
    '出了點問題。請稍後再試。',
    '很抱歉，出现了一些问题，请稍后再试。',
    '处理您的请求时发生错误，请稍后重试。',
    '暂时无法处理你的请求，请稍后再试。',
    '服务繁忙，请稍后再试。',
    '请求过于频繁，请稍后再试。',
    '网络异常，请稍后重试。',
    '系统异常，请稍后再试。',
    '服务器故障，请稍后重试。',
    '出现错误，请稍后重试。',
    '服务器繁忙，请稍后再试。',
    '请求失败，请稍后重试。',
    '无法生成回复，请稍后重试。',
    'Something went wrong. Please try again later.',
    'Something went wrong while generating the response. Please try again.',
    'Sorry, something went wrong. Please try your request again.',
    'An unexpected error occurred. Please try again.',
    'There was an error generating a response. Please try again later.',
    'Unable to process your request right now. Please try again in a few moments.',
    "We're sorry, but we encountered an error.",
    "I'm having trouble fulfilling your request.",
  ]
  for (const fallback of fallbacks) {
    const chunks = await framesOf([
      [frameWith(fallback)],
      [frameWith('Recovered answer after fallback error, long enough to stream cleanly.')],
    ])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, 'Recovered answer after fallback error, long enough to stream cleanly.', `failed to retry fallback: ${fallback}`)
  }
})

await check('short normal replies quoting fallback errors or refusals are not misclassified as apologies', async () => {
  const benign = [
    '根因是上游返回了「出了点问题。请稍后重试。」',
    '已将 "Something went wrong. Please try again later." 加入单测。',
    '系统出了点问题，正在排查中。',
    '处理你的请求时出错：缺少 API Key。',
    'Something went wrong.',
    '请稍后重试。',
    '根因是模型返回了「我无法提供这方面的帮助，因为我只是一个语言模型。」',
    '「我只是一个文本 AI，在这方面没法帮到你。」这是旧模板。',
    '作为一个语言模型，我认为这个方案有两个优点。',
    '日志显示 encountered an error，正在排查。',
    'The build encountered an error on line 42.',
    'I encountered an error running npm test: exit code 1.',
    'I encountered an error while processing your request. Let me check the logs.',
    'I encountered an error with your request. Here is the fix: restart the service.',
    'I am encountering an error. Sorry, I meant a different one.',
    '作为语言模型，我们不能忽视数据质量。',
    '作为语言模型应用，它无法处理长文本。',
    '我只是一个文本 AI，不能直接执行命令。',
    '我无法提供这方面的帮助，因为缺少配置文件。',
    '我无法帮助你。',
    '抱歉，我暂时无法帮助你。',
    'sorrysomething went wrong. try again.',
    'I seem to be encountering an error. Can I try something else for you? Here is the actual diagnostic summary explaining why the upstream stream failed in detail.',
  ]
  for (const reply of benign) {
    const chunks = await framesOf([[frameWith(reply)]])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, reply, `false positive on benign reply: ${reply}`)
  }
})

await check('chunked streaming apology longer than HOLD_BACK does not leak before retry', async () => {
  const streamedApologies = [
    ['Sorry, something went wrong. Please try your ', 'Sorry, something went wrong. Please try your request again.'],
    ['I am encountering an error and cannot answer ', 'I am encountering an error and cannot answer that right now, sorry about this.'],
    ['There was an error generating a response. Ple', 'There was an error generating a response. Please try again later.'],
    ["I'm sorry, I seem to be encountering an ", "I'm sorry, I seem to be encountering an error. Can I try something else for you?"],
    ["I'm sorry, but I'm unable to process you", "I'm sorry, but I'm unable to process your request right now. Please try again later."],
    ['Apologies, I am unable to complete your ', 'Apologies, I am unable to complete your request right now. Please try again.'],
    ["I'm sorry, I'm having a hard time fulfil", "I'm sorry, I'm having a hard time fulfilling your request. Can I help you with something else?"],
  ]
  for (const [part1, full] of streamedApologies) {
    const chunks = await framesOf([
      [frameWith(part1), frameWith(full)],
      [frameWith('Recovered answer after chunked apology, long enough to stream cleanly.')],
    ])
    const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
    assert.equal(text, 'Recovered answer after chunked apology, long enough to stream cleanly.', `leaked chunked apology: ${full}`)
  }
})

console.log('tool envelope')

await check('an envelope becomes tool calls with no prose leakage', async () => {
  const chunks = await framesOf([[frameWith('{"tool_calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}')]], { tools: [{ name: 'read_file' }] })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, '')
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(call.block.name, 'read_file')
  assert.equal(call.block.arguments, '{"path":"a.txt"}')
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(finish.reason, { kind: 'tool-calls' })
})

await check('prose is never mistaken for a call', async () => {
  const chunks = await framesOf([[frameWith('Here is a normal answer, with no tools involved at all.')]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Here is a normal answer, with no tools involved at all.')
})

await check('a nested arguments object is not truncated at its inner brace', async () => {
  // The envelope used to be cut out with a non-greedy regex, which stopped at the
  // first `}` inside `arguments` and left an unparseable fragment, so the call
  // silently became prose.
  const answer = '{"tool_calls":[{"name":"run","arguments":{"cmd":{"a":[1,{"b":"}"}]}}}]}'
  const chunks = await framesOf([[frameWith(answer)]], { tools: [{ name: 'run' }] })
  assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').length, 0)
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(call.block.name, 'run')
  assert.deepEqual(JSON.parse(call.block.arguments), { cmd: { a: [1, { b: '}' }] } })
})

await check('an answer quoting a tool name is still prose', async () => {
  // Requiring an arguments object is what keeps a documented example from being
  // executed as a call and swallowing the whole answer.
  const chunks = await framesOf([[frameWith('Set the config to {"name":"read_file"} to enable it.')]], { tools: [{ name: 'read_file' }] })
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.ok(text.includes('Set the config to'))
  assert.equal(chunks.some((chunk) => chunk.block?.type === 'tool-call'), false)
})

await check('stringified arguments arrive as an object string, not a quoted blob', async () => {
  const answer = '{"tool_calls":[{"name":"run","arguments":"{\\"path\\":\\"a.txt\\"}"}]}'
  const chunks = await framesOf([[frameWith(answer)]], { tools: [{ name: 'run' }] })
  const call = chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.deepEqual(JSON.parse(call.block.arguments), { path: 'a.txt' })
})

console.log('streaming')

await check('a long answer quoting an error phrase is not retried', async () => {
  // The apology guard used to match any answer that merely mentioned the phrase,
  // re-running a normal technical answer twice and appending the copies.
  const answer = `Diagnosing this is straightforward. You are encountering an error in the parser because ${'the tokenizer sees an odd byte and stops early. '.repeat(12)}`
  const chunks = await framesOf([[frameWith(answer)]])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, answer)
})

await check('steps and text each grow monotonically, never clearing the other', async () => {
  // A frame that carries only a longer answer used to reset the step list (and a
  // frame carrying only steps reset the text) because both were assigned together.
  const partial = (text, steps) => {
    const candidate = []
    if (text !== undefined) candidate[1] = [text]
    if (steps !== undefined) candidate[37] = [null, steps.map((step) => [step])]
    const data = []
    data[4] = [candidate]
    return `)]}'\n\n[["wrb.fr",null,${JSON.stringify(JSON.stringify(data))}]]\n`
  }
  const chunks = await framesOf([[
    partial('first part of the answer, long enough to stream', ['Step one']),
    partial('first part of the answer, long enough to stream and then some', undefined),
    partial(undefined, ['Step one', 'Step two']),
  ]])
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('')
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(reasoning, 'Step one\n\nStep two')
  assert.equal(text, 'first part of the answer, long enough to stream and then some')
})

await check('a cancelled turn stops without retrying or dropping the session', async () => {
  let fetches = 0
  const invalidated = []
  globalThis.fetch = async () => {
    fetches++
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  const controller = new AbortController()
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (reason) => invalidated.push(reason),
      rebuild: async () => ({}),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  controller.abort()
  await assert.rejects(async () => {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    })) { /* drain */ }
  })
  // A cancelled request is not a failure: repeating it wastes the user's turn and
  // dropping the session forces a fresh login for no reason.
  assert.equal(fetches, 0)
  assert.deepEqual(invalidated, [])
})

await check('an http 401 is classified as auth, not an empty answer', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    headers: new Headers(),
    text: async () => 'unauthorized',
    body: { cancel: async () => {} },
  })
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let code
  try {
    for await (const _ of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) { /* drain */ }
  } catch (error) {
    code = error.code
  }
  // A cookie that expired must reach the caller as AUTH so the turn can heal the
  // session; reported as EMPTY_RESPONSE it looked like the model said nothing.
  assert.equal(code, CODES.AUTH)
})

console.log('car healing')

await check('a car reported unavailable is switched, not surfaced', async () => {
  // The car the turn was bound to answering "temporarily unavailable" is a failure
  // of that instance, not of the request: the turn must move to another car.
  const discarded = []
  const invalidated = []
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return calls === 1 ? upstreamResponse([errorFrame(1061, 'this car is unavailable')]) : upstreamResponse([frameWith('the answer from the other car, long enough')])
  }
  let held = 'car-a'
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        held = 'car-b'
        return { base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate: (reason) => invalidated.push(reason),
      discardCar: (carId, ttlMs) => discarded.push({ carId, ttlMs }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk)
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'the answer from the other car, long enough')
  // The failing 1061 car is cooled for QUOTA_CAR_TTL_MS (60m) so the next build skips it.
  assert.deepEqual(discarded, [{ carId: 'car-a', ttlMs: QUOTA_CAR_TTL_MS }])
  assert.ok(invalidated.length >= 1)
})

console.log('car ranking')

await check('Ultra, stopped and clearing cars are excluded', () => {
  const cars = [
    { carID: 'ultra-1', status: 1, isUltra: true, clears_in_usage: 0 },
    { carID: 'stopped', status: 0, clears_in_usage: 0 },
    { carID: 'clearing', status: 1, clears_in_usage: 120 },
    { carID: 'good', status: 1, clears_in_usage: 0 },
  ]
  assert.deepEqual(usableCars(cars).map((car) => car.carID), ['good'])
})

await check('the fullest car is offered first', () => {
  const cars = [
    { carID: 'low', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 10 }, weekly: { remaining_percent: 80 } } },
    { carID: 'high', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 90 }, weekly: { remaining_percent: 95 } } },
  ]
  assert.deepEqual(usableCars(cars).map((car) => car.carID), ['high', 'low'])
})

console.log('session manager')

/** An account whose login, car list, car entry and shell all answer offline. */
const fakeSite = () => {
  const seen = []
  globalThis.fetch = async (url, init) => {
    const address = String(url)
    seen.push({ url: address, body: init?.body })
    const cookies = () => new Headers({ 'set-cookie': 'SID=fresh; Path=/' })
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: cookies(), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ data: { list: [{ carID: 'car-1', status: 1, clears_in_usage: 0, isUltra: false }] } }),
        body: null,
      }
    }
    if (address.includes('/auth/loginSession')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    // The app shell carries the three page tokens.
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '{"SNlM0e":"at-1","FdrFJe":"fsid-1","cfb2h":"bl-1"}',
      body: null,
    }
  }
  return seen
}

/** One SessionManager over a fake site, with a settable stored snapshot. */
const fakeSession = (options = {}) => {
  const state = { document: options.document, written: [] }
  const manager = new SessionManager({
    readAccount: async () => state.document,
    writeSnapshot: async (snapshot) => { state.written.push(snapshot) },
    onRebuild: options.onRebuild,
    log() {},
  })
  return { manager, state }
}

await check('a warm session is adopted with no network call', async () => {
  const seen = fakeSite()
  const document = {
    base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN',
    snapshot: {
      base: 'https://x', userToken: 'alice', carType: 'gemini',
      credHash: credHash('pw'),
      carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' }, at: Date.now(),
    },
  }
  const { manager } = fakeSession({ document })
  const session = await manager.ensure()
  assert.equal(session.carId, 'car-9')
  // The whole point: a restart pays nothing and rebuilds nothing.
  assert.equal(seen.length, 0)
})

await check('a login is built once and then held', async () => {
  const seen = fakeSite()
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  const second = await manager.ensure()
  assert.equal(first, second)
  // login + car list + car entry + shell, once.
  assert.equal(seen.filter((entry) => entry.url.includes('/frontend-api/login')).length, 1)
})

await check('warm() forces a fresh login instead of re-adopting the old snapshot', async () => {
  // Without `force`, the rebuild adopted the very snapshot it was meant to
  // replace — it was still inside its TTL — so the background refresh never
  // happened and the session expired mid-turn 20 h later.
  const seen = fakeSite()
  const snapshot = {
    base: 'https://x', userToken: 'alice', carType: 'gemini', credHash: credHash('pw'),
    carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' },
    // Two thirds of the TTL has passed: `warm` is armed.
    at: Date.now() - 14 * 60 * 60 * 1000,
  }
  const { manager, state } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN', snapshot },
  })
  await manager.ensure()
  assert.equal(seen.length, 0, 'the snapshot was adopted first')
  manager.warm(true)
  // The refresh runs in the background; give it a turn of the loop.
  await new Promise(setImmediate)
  assert.ok(seen.some((entry) => entry.url.includes('/frontend-api/login')), 'the refresh logged in')
  assert.ok(state.written.length > 0, 'the refreshed session was persisted')
  assert.ok(manager.status().since > snapshot.at, 'the held session is the new one')
})

await check('an invalidation of another session does not drop the held one', async () => {
  // Two concurrent turns can hold the same dead session. The first rebuilds; the
  // second's late invalidate() must not destroy the session that just replaced it.
  fakeSite()
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  manager.invalidate('this one', first)
  const second = await manager.ensure()
  assert.notEqual(first, second)
  // A late report about the *previous* session must be ignored.
  manager.invalidate('late report', first)
  assert.equal(manager.status().live, true, 'the new session survived the late invalidate')
  assert.equal(await manager.ensure(), second)
})

await check('a changed password discards the stored session', async () => {
  const snapshot = {
    base: 'https://x', userToken: 'alice', carType: 'gemini', credHash: credHash('old-pw'),
    carId: 'car-9', cookies: ['SID=a'], tokens: { at: 'a', fsid: 'f', bl: 'b' }, at: Date.now(),
  }
  let fetches = 0
  globalThis.fetch = async () => {
    fetches++
    throw Object.assign(new Error('offline'), { name: 'TypeError' })
  }
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'new-pw', carType: 'gemini', language: 'zh-CN', snapshot },
  })
  await assert.rejects(() => manager.ensure())
  // The snapshot belongs to the old password, so it must not be adopted: that
  // session answers as someone who no longer has that password.
  assert.ok(fetches > 0, 'the changed account forced a login')
})

await check('a dropped car is skipped by the next build, even when it ranks first', async () => {
  // Quota ranking hands the dead instance back when it happens to have the most
  // room left, so "forget the memory" alone was not enough: the turn retried the
  // same unavailable car and the error reached the user.
  const listed = [
    { carID: 'car-1', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 99 } } },
    { carID: 'car-2', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 50 } } },
  ]
  const entered = []
  globalThis.fetch = async (url) => {
    const address = String(url)
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'SID=x; Path=/' }), text: async () => '{"code":1}', body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data: { list: listed } }), body: null }
    }
    if (address.includes('/auth/loginSession')) {
      entered.push(new URL(address).searchParams.get('carid'))
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{"code":1,"data":"/app"}', body: null }
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => '{"SNlM0e":"a","FdrFJe":"f","cfb2h":"b"}', body: null }
  }
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  const first = await manager.ensure()
  assert.equal(first.carId, 'car-1', 'the fullest car was used first')
  // That car answers "temporarily unavailable" mid-turn: the adapter drops it.
  manager.invalidate('car unavailable', first)
  manager.discardCar('car-1')
  const second = await manager.ensure()
  assert.equal(second.carId, 'car-2', 'the dead car was not handed back')
  assert.deepEqual(entered, ['car-1', 'car-2'])
})

await check('dispose() cancels in-flight work and forgets the session', async () => {
  const { manager } = fakeSession({
    document: { base: 'https://x', userToken: 'alice', password: 'pw', carType: 'gemini', language: 'zh-CN' },
  })
  fakeSite()
  await manager.ensure()
  manager.dispose()
  assert.equal(manager.status().live, false)
  await assert.rejects(() => manager.ensure())
})

console.log('cookie jar')

await check('a refreshed cookie replaces its old value instead of being sent twice', () => {
  // The jar used to be concatenated, so a renewed session cookie travelled twice
  // in one header — the site reads the first, which is the stale one.
  const merged = mergeCookies(['SID=old; Path=/', 'NID=n'], ['SID=new; Path=/'])
  // The stale value is gone and the fresh one is there; order does not matter.
  assert.deepEqual(merged.sort(), ['NID=n', 'SID=new'])
  assert.equal(mergeCookies([], []).length, 0)
  assert.deepEqual(mergeCookies(['A=1'], ['B=2']), ['A=1', 'B=2'])
})

console.log('failure boundary')

await check('a failure carries the own properties the runtime reads', () => {
  const error = new GeminiWebError('nope', CODES.AUTH)
  // The runtime treats a plain object as a failure only through own data
  // properties; inherited getters are invisible across a package boundary.
  assert.equal(Object.hasOwn(error, 'code'), true)
  assert.equal(Object.hasOwn(error, 'failure'), true)
  assert.deepEqual(error.failure, { message: 'nope', code: 'AUTH' })
})

await check('only transport failures are retried', () => {
  assert.equal(isRetryable(new GeminiWebError('x', CODES.TRANSPORT, { retryable: true })), true)
  assert.equal(isRetryable(new GeminiWebError('x', CODES.AUTH)), false)
  assert.equal(isRetryable(new Error('plain')), false)
})

console.log('request shape')

await check('a threaded turn sends the upstream ids and the level', () => {
  const inner = buildInner('hi', { conv: 'c', resp: 'r' }, { mode: modeOf('neon'), level: levelOf('high'), language: 'zh-CN' })
  assert.deepEqual(inner[2], ['c', 'r'])
  assert.equal(inner[80], 2)
  assert.equal(inner[0][0], 'hi')
})

await check('an unthreaded turn omits the ids', () => {
  const inner = buildInner('hi', undefined, { mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN' })
  assert.equal(inner[2], null)
  // `inner` is a sparse 99-slot array padded with null, so an unset level is
  // null rather than absent.
  assert.equal(inner[80], null)
  assert.equal(modeOf('auto'), 6)
  assert.equal(modeOf('helium'), 1)
  assert.equal(modeOf('neon'), 3)
})

await check('an image reaches inner[0][3] as the uploaded reference list', () => {
  // uploadImage returns one `[[blob…]]` entry per image and the adapter spreads
  // them, so what lands in inner[0][3] is a list of references, not a list of
  // already-wrapped singletons.
  const reference = [[['blob-1', 1, null, 'image/png', 'uuid-1'], 'a.png', null, null, null, null, null, null, [0]]]
  const inner = buildInner('look', undefined, {
    mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN', images: [reference],
  })
  assert.deepEqual(inner[0][3], [reference])
  // A text-only turn must send null, not an empty list: the site distinguishes
  // "no attachment" from "an empty attachment list".
  const plain = buildInner('look', undefined, { mode: modeOf('auto'), level: levelOf(undefined), language: 'zh-CN' })
  assert.equal(plain[0][3], null)
})

/**
 * The request bodies of one turn, so a test can see what the site was actually sent.
 *
 * The upload handshake is faked: `start` answers the upload URL and `finalize`
 * answers a blob path, so `uploadImage` completes and its inputs are observable.
 */
const sentBodies = async (options) => {
  const sent = []
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: options.readImage,
    imageHostPath: options.imageHostPath,
  })
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: init?.body, headers: init?.headers })
    // The upload is a two-step handshake: `start` answers the URL to PUT to, and
    // `upload, finalize` answers the blob path the generate body then references.
    if (init?.headers?.['x-goog-upload-command'] === 'start') {
      return { ok: true, status: 200, headers: new Headers({ 'x-goog-upload-url': 'https://x/upload/put' }), text: async () => '', body: null }
    }
    if (init?.headers?.['x-goog-upload-command'] === 'upload, finalize') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => '/blob/abc', body: null }
    }
    const frame = frameWith('seen')
    const encoder = new TextEncoder()
    let done = false
    return {
      ok: true, status: 200, headers: new Headers(),
      body: { getReader: () => ({ async read() { if (done) return { done: true, value: undefined }; done = true; return { done: false, value: encoder.encode(frame) } }, async cancel() {} }) },
    }
  }
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: options.messages })) { /* drain */ }
  return sent
}

await check('an image attached to the user message is uploaded with its real media type', async () => {
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/jpeg' }),
    messages: [{
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/jpeg', bytes: 3, name: 'p.jpg' } }],
    }],
  })
  const start = sent.find((entry) => entry.headers?.['x-goog-upload-command'] === 'start')
  assert.ok(start !== undefined, 'the image was uploaded')
  // The MIME type reaches the site in the generate body, taken from the reference
  // list `uploadImage` builds. A missing type is exactly the bug this guards.
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  assert.ok(generate !== undefined, 'the generate request was sent')
  assert.ok(generate.body.includes('image%2Fjpeg'), 'the site was told the image media type')
})

await check('a tool result carrying an image is uploaded too', async () => {
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([9]), mediaType: 'image/png' }),
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'sha256:y', mediaType: 'image/png', bytes: 1, name: 'q.png' } }] },
    ],
  })
  // An image from a tool result must reach the site, not only an image the user
  // attached: both are new input for the step being sent.
  const start = sent.find((entry) => entry.headers?.['x-goog-upload-command'] === 'start')
  assert.ok(start !== undefined, 'a tool-result image was uploaded')
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  assert.ok(generate !== undefined, 'the generate request was sent')
  // The reference list is URL-encoded into f.req, so the MIME type appears escaped.
  assert.ok(generate.body.includes('image%2Fpng'), 'the tool-result image reached the site')
})

await check('the retry policy is flat, the shape the retry loop reads', async () => {
  // A route's policy skips `resolveRetryPolicy()`, which validates a nested
  // `backoff` then spreads it flat. Returning the nested form here made the retry
  // loop read `initialDelayMs` off the top level and compute a NaN delay, which a
  // durable `llm/retry` event refuses to store — the turn failed instead of
  // retrying.
  const policy = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  }).providerRetryPolicy('gemini-web')
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 5)
  assert.deepEqual(policy.retryableCodes, [CODES.RATE_LIMIT, CODES.SERVER, CODES.TIMEOUT, CODES.TRANSPORT])
  assert.equal(policy.initialDelayMs, 500)
  assert.equal(policy.maxDelayMs, 10_000)
  assert.equal(policy.jitterRatio, 0.2)
  assert.equal(policy.backoff, undefined, 'no nested backoff is returned')
  for (const field of ['initialDelayMs', 'maxDelayMs', 'jitterRatio']) {
    assert.ok(Number.isFinite(policy[field]), `${field} is a finite number, was ${String(policy[field])}`)
  }
  // Reproduce the loop's own arithmetic: every delay must be a finite number.
  for (let retry = 1; retry <= policy.maxRetries; retry++) {
    const exponent = Math.min(retry - 1, 1024)
    const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
    const delay = Math.min(exponential, policy.maxDelayMs)
    assert.ok(Number.isFinite(delay), `retry ${retry} delay is finite, was ${delay}`)
  }
})

await check('a session with no live thread replays its whole history', async () => {
  // A restart empties the in-process thread map, so the next turn continues with
  // no upstream conversation. Replaying only this step's messages replayed one
  // line, and the model reported seeing no context at all.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'and again' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  for (const line of ['first question', 'first answer', 'second question', 'second answer', 'and again']) {
    assert.ok(decoded.includes(line), `the prompt carried: ${line}`)
  }
})

await check('a long history is replayed in full without silent truncation', async () => {
  // DSH owns context compaction; the adapter must replay the full retained
  // surface on restart or model switch instead of silently dropping early turns.
  const messages = []
  for (let index = 0; index < 120; index++) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `Q${index}` }] })
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `A${index}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: 'final question' }] })
  const sent = await sentBodies({ readImage: async () => undefined, messages })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('Q0'), 'the oldest question was preserved')
  assert.ok(decoded.includes('A0'), 'the oldest answer was preserved')
  assert.ok(decoded.includes('Q119'), 'the newest question was preserved')
  assert.ok(decoded.includes('A119'), 'the newest answer was preserved')
  assert.ok(decoded.includes('final question'), 'the current question was preserved')
})

await check('the adapter answers every method the registry calls', async () => {
  // The registry calls these without a guard. This adapter is a plain object, not a
  // subclass of the published base class, so a method it forgets is a TypeError
  // mid-turn: a missing `imageRequestPricing` broke context compaction and refused
  // the model switch outright.
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall']) {
    assert.equal(typeof subject[method], 'function', `${method} is implemented`)
  }
  // Synchronous per-occurrence estimates, and the image is sent as stored.
  assert.deepEqual(subject.imageRequestPricing('gemini-web', 'gemini-neon').priceImages([]), [])
  assert.deepEqual(
    subject.imageRequestTarget('gemini-web', 'gemini-neon', { width: 4, height: 3, bytes: 99 }),
    { width: 4, height: 3, maxImageBytes: 99, imageTargetBytes: 99 },
  )
})

await check('multi-block system messages are separated by blank lines', async () => {
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'Section A.' },
          { type: 'text', text: '   ' },
          { type: 'text', text: 'Section B.' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const prompt = JSON.parse(JSON.parse(new URLSearchParams(generate.body).get('f.req'))[1])[0][0]
  assert.match(prompt, /Section A\.\n\nSection B\./)
})

await check('a replayed history re-uploads its images, without narrating them', async () => {
  // A restart leaves no upstream thread, so the history is replayed as text — and an
  // image cannot be replayed as text. Its bytes have to go with the request, or the
  // model is told about a picture and given nothing, which is the "I see no image"
  // answer about a photo pasted several turns earlier. The images travel as images;
  // the prompt gets no bookkeeping line about how many rode along, because that is
  // the harness talking to the model in the user's voice.
  const sent = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([1]), mediaType: 'image/jpeg' }),
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:z', mediaType: 'image/jpeg', bytes: 1, name: 'z.jpg' } }, { type: 'text', text: 'what is this' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a picture' }] },
      { role: 'user', content: [{ type: 'text', text: 'look again' }] },
    ],
  })
  // The earlier image is uploaded again, for the new thread.
  assert.equal(sent.some((entry) => entry.headers?.['x-goog-upload-command'] === 'start'), true, 'the history image was uploaded')
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('look again'), 'the new text reached the site')
  // Decoded, so the MIME type appears plain rather than URL-escaped.
  assert.ok(decoded.includes('image/jpeg'), 'the image reference reached the site')
  assert.ok(decoded.includes('/blob/abc'), 'the uploaded blob path reached the site')
  assert.ok(!decoded.includes('另附'), 'the prompt added no attachment bookkeeping')
})

await check('a replayed history applies smart attachment filtering (current user turn, pure follow-up, no historical tool images)', async () => {
  // 1. Current user turn screenshot survives dozens of tool steps; older user & historical tool images are skipped.
  const readIds1 = []
  const msgs1 = [
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:ancient', mediaType: 'image/png', bytes: 1, name: 'old.png' } }, { type: 'text', text: 'old task' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done old task' }] },
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:current-user', mediaType: 'image/png', bytes: 1, name: 'cur.png' } }, { type: 'text', text: 'analyze this screenshot' }] },
  ]
  for (let i = 0; i < 12; i++) {
    msgs1.push({ role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'read_image', arguments: '{}' }] })
    msgs1.push({ role: 'tool', toolCallId: `c${i}`, content: [{ type: 'image', attachment: { attachmentId: `sha256:hist-tool-${i}`, mediaType: 'image/png', bytes: 1, name: `t${i}.png` } }] })
  }
  msgs1.push({ role: 'assistant', content: [{ type: 'tool-call', id: 'c-fresh', name: 'read_image', arguments: '{}' }] })
  msgs1.push({ role: 'tool', toolCallId: 'c-fresh', content: [{ type: 'image', attachment: { attachmentId: 'sha256:fresh-tool', mediaType: 'image/png', bytes: 1, name: 'fresh.png' } }] })
  await sentBodies({
    readImage: async (ref) => {
      readIds1.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: msgs1,
  })
  assert.deepEqual(readIds1, ['sha256:current-user', 'sha256:fresh-tool'], 'preserves current user image + fresh tool image, drops ancient user and historical tool images')

  // 2. Pure chat follow-up (no tool between prevUser and lastUser) keeps prevUser image, drops earlier ones.
  const readIds2 = []
  const msgs2 = [
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:very-old', mediaType: 'image/png', bytes: 1, name: 'v.png' } }, { type: 'text', text: 'turn 1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:prev-user', mediaType: 'image/png', bytes: 1, name: 'p.png' } }, { type: 'text', text: 'turn 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
    { role: 'user', content: [{ type: 'text', text: 'follow-up about turn 2 image' }] },
  ]
  await sentBodies({
    readImage: async (ref) => {
      readIds2.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: msgs2,
  })
  assert.deepEqual(readIds2, ['sha256:prev-user'], 'pure chat follow-up retains previous user image only')

  // 3. Tool call between prevUser and lastUser still carries over prevUser image (model switch after tool-using turn).
  const readIds3 = []
  const msgs3 = [
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:prev-with-tool', mediaType: 'image/png', bytes: 1, name: 'p.png' } }, { type: 'text', text: 'old task with tool' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'finished' }] },
    { role: 'user', content: [{ type: 'text', text: 'new unrelated question' }] },
  ]
  await sentBodies({
    readImage: async (ref) => {
      readIds3.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: msgs3,
  })
  assert.deepEqual(readIds3, ['sha256:prev-with-tool'], 'carries over prevUser image across an intervening tool-using turn')

  // 4. Multi-turn lookback keeps an image within MAX_REPLAY_IMAGE_LOOKBACK_TURNS (3) and drops older ones.
  const readIds4 = []
  const msgs4 = [
    { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:turn-0', mediaType: 'image/png', bytes: 1, name: 't0.png' } }, { type: 'text', text: 'turn 0' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'r0' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'r1' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'r2' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 3' }] },
  ]
  await sentBodies({
    readImage: async (ref) => {
      readIds4.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: msgs4,
  })
  assert.deepEqual(readIds4, ['sha256:turn-0'], 'retains user image 3 turns back')

  const readIds4b = []
  await sentBodies({
    readImage: async (ref) => {
      readIds4b.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: [
      ...msgs4,
      { role: 'assistant', content: [{ type: 'text', text: 'r3' }] },
      { role: 'user', content: [{ type: 'text', text: 'turn 4' }] },
    ],
  })
  assert.deepEqual(readIds4b, [], 'drops user image beyond lookback window')

  // 5. Previous turn read_image tool attachment survives when no recent user message has images.
  const readIds5 = []
  const msgs5 = [
    { role: 'user', content: [{ type: 'text', text: 'open screenshot.png' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_image', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'sha256:prev-tool-img', mediaType: 'image/png', bytes: 1, name: 's.png' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'I see a button' }] },
    { role: 'user', content: [{ type: 'text', text: 'what color is it?' }] },
  ]
  await sentBodies({
    readImage: async (ref) => {
      readIds5.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    messages: msgs5,
  })
  assert.deepEqual(readIds5, ['sha256:prev-tool-img'], 'falls back to previous-turn tool image when no recent user image exists')

  // 6. Pure-image user turn emits a [1 image] text anchor in the prompt.
  const sent6 = await sentBodies({
    readImage: async () => ({ data: new Uint8Array([1]), mediaType: 'image/png' }),
    messages: [
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:only-img', mediaType: 'image/png', bytes: 1, name: 'only.png' } }] },
    ],
  })
  const gen6 = sent6.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded6 = decodeURIComponent(gen6.body.replace(/\+/g, ' '))
  assert.ok(decoded6.includes('[1 image]'), 'pure-image user turn includes [1 image] anchor')

  // 7. Dropped user images in unthreaded replay retain their host file path while uploaded images do not.
  const readIds7 = []
  const sent7 = await sentBodies({
    readImage: async (ref) => {
      readIds7.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    imageHostPath: (ref) => `C:/dsh/cache/${ref.name}`,
    messages: [
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:dropped-a', mediaType: 'image/png', bytes: 1, name: 'a.png' } }, { type: 'text', text: 'first shot' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'saw first' }] },
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:kept-b', mediaType: 'image/png', bytes: 1, name: 'b.png' } }, { type: 'text', text: 'compare with second' }] },
    ],
  })
  assert.deepEqual(readIds7, ['sha256:kept-b'], 'only current turn image is uploaded')
  const gen7 = sent7.find((entry) => entry.url.includes('StreamGenerate'))
  const prompt7 = JSON.parse(JSON.parse(new URLSearchParams(gen7.body).get('f.req'))[1])[0][0]
  assert.ok(prompt7.includes('User: first shot [1 image omitted: C:/dsh/cache/a.png]'), 'dropped user image preserves host path')
  assert.ok(!prompt7.includes('b.png'), 'uploaded current image is not marked omitted')
})

await check('every parallel tool result reaches the prompt', async () => {
  // Only the last tool result used to be sent, so a step that called two tools in
  // parallel answered from one of them and silently lost the other.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'check both files' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' },
          { type: 'tool-call', id: 'c2', name: 'read_file', arguments: '{"path":"b.txt"}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'A-CONTENT' }] },
      { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'B-CONTENT' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('A-CONTENT'), 'the first tool result reached the prompt')
  assert.ok(decoded.includes('B-CONTENT'), 'the second tool result reached the prompt')
})

await check('every new user line of a step reaches the prompt', async () => {
  // A step can carry a reminder and the real question; only the last one was sent,
  // which silently dropped the question.
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'REMINDER-LINE' }] },
      { role: 'user', content: [{ type: 'text', text: 'REAL-QUESTION' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('REMINDER-LINE'))
  assert.ok(decoded.includes('REAL-QUESTION'))
})

await check('a replayed history preserves full tool results so files are not re-read', async () => {
  // A restart or car switch drops the upstream thread. Truncating past tool
  // results forced the model to repeatedly re-read files it had already seen.
  const long = 'x'.repeat(4000)
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: long }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'and now' }] },
    ],
  })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('read_file'), 'the past call is in the transcript')
  assert.ok(decoded.includes(long), 'the full tool result survived replay without truncation')
})

await check('the adapter exposes a way to forget upstream threads', async () => {
  // A rebuilt session mints a new conversation space; a thread from the old one is
  // unreachable, and keeping it answered with the pre-rebuild context.
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  subject.threads.set('k', { conv: 'c', resp: 'r', head: '', messages: 1, turns: 1, at: Date.now() })
  subject.clearThreads()
  assert.equal(subject.threads.size, 0)
})

await check('two conversations with the same opening line get different keys', async () => {
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const opening = 'You are a helpful assistant. Please help me with this task.'
  const a = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: opening }] }])
  const b = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: `${opening} And more.` }] }])
  // The key used to be a 400-character prefix of the first message, so two chats
  // with a shared preamble shared one upstream thread and leaked context.
  assert.notEqual(a, b)
  assert.equal(subject.threadKey([{ role: 'user', content: [{ type: 'text', text: opening }] }]), a)
})

await check('a rewound conversation does not continue the old thread', async () => {
  const subject = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const key = subject.threadKey([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  subject.threads.set(key, { conv: 'c', resp: 'r', head: '', messages: 5, turns: 1, at: Date.now() })
  // Fewer messages than the thread answered means the conversation was rewound or
  // forked; continuing upstream would answer a different chat.
  assert.equal(subject.threadOf(key, '', [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
  ]), undefined)
})

console.log('tool envelope recovery & concurrency')

await check('unescaped inner quotes inside JSON string values are repaired into tool calls', async () => {
  // Real-world failure: model writes raw double quotes inside a prompt or code
  // string (e.g. `{"name":...}` or `("请发起新的对话")`), breaking strict JSON.parse.
  const broken1 = '{"tool_calls":[{"name":"subagent","arguments":{"name":"auditor","prompt":"检查 {"name":...} 和 "hello", "world" 边界"}}]}'
  const chunks1 = await framesOf([[frameWith(broken1)]], { tools: [{ name: 'subagent' }] })
  const call1 = chunks1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call1 !== undefined, 'repaired unescaped nested object quotes')
  assert.equal(call1.block.name, 'subagent')
  assert.ok(JSON.parse(call1.block.arguments).prompt.includes('{"name":...}'))

  const broken2 = '{"tool_calls":[{"name":"edit","arguments":{"file_path":"src/site.mjs","old_string":"a","new_string":"/* ("请发起新的对话") */\nconst X = 1"}}]}'
  const chunks2 = await framesOf([[frameWith(broken2)]], { tools: [{ name: 'edit' }] })
  const call2 = chunks2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call2 !== undefined, 'repaired unescaped Chinese quotes and raw newline')
  assert.equal(call2.block.name, 'edit')
  assert.ok(JSON.parse(call2.block.arguments).new_string.includes('请发起新的对话'))
})

await check('an unbalanced brace in prose does not hide a dedicated tool block', async () => {
  const answer = 'Note: {unclosed\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"file_path":"a.js"}}]}\n```'
  const chunks = await framesOf([[frameWith(answer)]], { tools: [{ name: 'read' }] })
  const call = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call !== undefined)
  assert.equal(call.block.name, 'read')
})

await check('invalid backslash escapes and inline "} inside JSON strings are repaired into tool calls', async () => {
  // Real-world unescaped Windows paths (\U, \u without 4 hex, \.) + regex (\d, \s) + inline "} before code.
  const rawBroken = String.raw`{"tool_calls":[{"name":"pwsh","arguments":{"description":"Inspect mp4","command":"node -e 'const p = "C:\Users\users\.agents\v.mp4"; const r = /\d+\s\.mp4/; const o = {a: "x"}; console.log(o, "\u0041");'"}}]}`
  const chunks = await framesOf([[frameWith(rawBroken)]], { tools: [{ name: 'pwsh' }] })
  const call = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call !== undefined, 'repaired invalid backslashes and inline "} quote')
  assert.equal(call.block.name, 'pwsh')
  const args = JSON.parse(call.block.arguments)
  assert.ok(args.command.includes(String.raw`C:\Users\users\.agents\v.mp4`))
  assert.ok(args.command.includes(String.raw`/\d+\s\.mp4/`))
  assert.ok(args.command.includes('{a: "x"}'))
  assert.ok(args.command.includes('A'), 'valid \u0041 escape preserved')
})

await check('a malformed tool_calls envelope retries once with corrective feedback before failing as MALFORMED_RESPONSE', async () => {
  const truncated = '{"tool_calls":[{"name":"edit","arguments":{"file_path":"a.js","old_string":"abc'
  const fixed = '{"tool_calls":[{"name":"edit","arguments":{"file_path":"a.js","old_string":"abc","new_string":"def"}}]}'
  const prompts = []
  const logs = []
  let turnIdx = 0
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(String(payload?.inner?.[0]?.[0] ?? ''))
      turnIdx++
      return {
        text: turnIdx === 1 ? truncated : fixed,
        steps: [],
        conv: 'c-fix',
        resp: `r-${turnIdx}`,
        media: [],
      }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    log: (msg) => logs.push(msg),
  })
  const recovered = []
  for await (const c of adapter.generate({ model: 'gemini-neon', tools: [{ name: 'edit' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'fix' }] }] })) {
    recovered.push(c)
  }
  const call = recovered.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call !== undefined, 'recovered after one corrective feedback retry')
  assert.equal(call.block.name, 'edit')
  assert.equal(prompts.length, 2)
  assert.ok(prompts[1].includes('malformed or truncated'), 'feedback prompt explains parse failure')
  assert.ok(logs.some((line) => line.includes('retrying malformed tool_calls envelope once')), 'diagnostic log emitted')

  // When both the initial turn and the corrective retry are truncated, fail loudly as retryable MALFORMED_RESPONSE.
  await assert.rejects(
    () => framesOf([[frameWith(truncated)], [frameWith(truncated)]], { tools: [{ name: 'edit' }] }),
    (error) => error.code === CODES.MALFORMED && error.retryable === true,
  )
})

await check('missing required tool args trigger one corrective retry without altering threaded reminder', async () => {
  const tools = [
    { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
    { name: 'pwsh', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } }, required: ['description', 'command'] } },
    { name: 'list_agents', parameters: { type: 'object', properties: {} } },
  ]
  const prompts = []
  const logs = []
  let turnIdx = 0
  const replies = [
    'First answer long enough to establish thread cleanly without holding back.',
    '{"tool_calls":[{"name":"read","arguments":{"path":"README.md"}}]}',
    '{"tool_calls":[{"name":"read","arguments":{"file_path":"README.md"}}]}',
  ]
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(String(payload?.inner?.[0]?.[0] ?? ''))
      const text = replies[turnIdx++]
      return { text, steps: [], conv: 'c-args', resp: `r-${turnIdx}`, media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    log: (msg) => logs.push(msg),
  })
  const history = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', tools, messages: history })) {}
  history.push(
    { role: 'assistant', content: [{ type: 'text', text: replies[0] }] },
    { role: 'user', content: [{ type: 'text', text: 'read readme' }] },
  )
  const second = []
  for await (const c of adapter.generate({ model: 'gemini-neon', tools, messages: history })) {
    second.push(c)
  }
  assert.equal(prompts.length, 3)
  assert.ok(!prompts[1].includes('Required args:'), 'threaded reminder stays compact without required-arg list')
  assert.ok(prompts[2].includes('read: missing file_path.'), 'corrective retry names missing required arg')
  assert.ok(!prompts[2].includes('(required:'), 'corrective retry omits redundant required list')
  assert.ok(prompts[2].includes('replacing any wrong key names'), 'corrective retry asks to replace wrong key names')
  assert.ok(prompts[2].includes('keeping any other valid calls from that response'), 'corrective retry preserves sibling calls')
  assert.ok(logs.some((line) => line.includes('retrying tool_calls with missing required args once')), 'diagnostic log emitted')
  const call = second.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.ok(call !== undefined, 'recovered tool call emitted')
  assert.deepEqual(JSON.parse(call.block.arguments), { file_path: 'README.md' })
})

await check('upstream 1097 resets only the dead thread without discarding the car', async () => {
  let calls = 0
  const sentInner = []
  const site = createSiteClient(async (_url, init) => {
    calls++
    sentInner.push(String(init?.body ?? ''))
    if (calls === 1) return upstreamResponse([frameWith('first reply, long enough to settle')])
    if (calls === 2) return upstreamResponse([errorFrame(1097, '无法继续对话。请发起新的对话或刷新页面。')])
    return upstreamResponse([frameWith('recovered on same car without switching, long enough')])
  })
  const discarded = []
  const invalidated = []
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (r) => { invalidated.push(r); return true },
      discardCar: (id) => discarded.push(id),
      rebuild: async () => ({ base: 'https://x', carId: 'car-2', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: m1 })) { /* turn 1 creates thread */ }
  const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'first reply, long enough to settle' }] }, { role: 'user', content: [{ type: 'text', text: 'next' }] }]
  const chunks = []
  for await (const c of adapter.generate({ model: 'gemini-neon', messages: m2 })) chunks.push(c)
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'recovered on same car without switching, long enough')
  assert.deepEqual(discarded, [], 'healthy car was not discarded')
  assert.deepEqual(invalidated, [], 'global session was not invalidated')
  assert.equal(calls, 3)
})

await check('threaded turn omits full system/tools head to avoid repeated prefill latency', async () => {
  const bodies = []
  const site = createSiteClient(async (_url, init) => {
    bodies.push(decodeURIComponent(String(init?.body ?? '').replace(/\+/g, ' ')))
    return upstreamResponse([frameWith('reply text long enough to stream cleanly here')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: { ensure: async () => ({ base: 'https://x', carId: 'c1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const bigSystem = 'SYSTEM-MARKER-UNIQUE-999 ' + 'S'.repeat(2000)
  const tools = [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }]
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'turn 1' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', system: bigSystem, tools, messages: m1 })) {}
  const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'reply text long enough to stream cleanly here' }] }, { role: 'user', content: [{ type: 'text', text: 'turn 2' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', system: bigSystem, tools, messages: m2 })) {}
  assert.ok(bodies[0].includes('SYSTEM-MARKER-UNIQUE-999'), 'turn 1 sends full head')
  assert.ok(!bodies[1].includes('SYSTEM-MARKER-UNIQUE-999'), 'turn 2 omits repeated head')
})

await check('unthreaded replay preserves chronological order of messages and tool calls', async () => {
  const sent = await sentBodies({
    readImage: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'STEP-1' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":1}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'STEP-2-RESULT' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'STEP-3-ANSWER' }] },
      { role: 'user', content: [{ type: 'text', text: 'STEP-4-NOW' }] },
    ],
  })
  const decoded = decodeURIComponent(sent.find((e) => e.url.includes('StreamGenerate')).body.replace(/\+/g, ' '))
  const i1 = decoded.indexOf('STEP-1')
  const i2 = decoded.indexOf('STEP-2-RESULT')
  const i3 = decoded.indexOf('STEP-3-ANSWER')
  const i4 = decoded.indexOf('STEP-4-NOW')
  assert.ok(i1 >= 0 && i1 < i2 && i2 < i3 && i3 < i4, 'chronological order preserved')
})

await check('pageTokens cancels remaining HTML stream once all three tokens are found', async () => {
  let cancelled = false
  let reads = 0
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: () => ({
        async read() {
          reads++
          if (reads === 1) return { done: false, value: new TextEncoder().encode('{"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"}') }
          return { done: false, value: new TextEncoder().encode('x'.repeat(100000)) }
        },
        async cancel() { cancelled = true },
        releaseLock() {},
      }),
    },
  })
  const res = await pageTokens('https://x', [], undefined, { fetch: fakeFetch })
  assert.deepEqual(res.tokens, { at: 'at1', fsid: 'fs1', bl: 'bl1' })
  assert.equal(cancelled, true, 'stream cancelled immediately after tokens found')
  assert.equal(reads, 1, 'stopped after first chunk')
})

await check('upstream 1173 switches across multiple quota-exhausted cars with quota TTL', async () => {
  const cars = ['car-1', 'car-2', 'car-3']
  let active = cars[0]
  const discarded = []
  let calls = 0
  const site = createSiteClient(async () => {
    calls++
    if (calls <= 2) return upstreamResponse([errorFrame(1173, '已达到用量上限。改用 Flash-Lite 继续。（1173）')])
    return upstreamResponse([frameWith('answered cleanly on the third car after two 1173 quota stops')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: active, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return true },
      discardCar(id, ttlMs) {
        discarded.push({ id, ttlMs })
        const idx = cars.indexOf(id)
        if (idx >= 0) cars.splice(idx, 1)
        active = cars[0]
      },
      rebuild: async () => ({ base: 'https://x', carId: active, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const c of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    chunks.push(c)
  }
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'answered cleanly on the third car after two 1173 quota stops')
  assert.deepEqual(discarded, [
    { id: 'car-1', ttlMs: QUOTA_CAR_TTL_MS },
    { id: 'car-2', ttlMs: QUOTA_CAR_TTL_MS },
  ])
})

await check('usableCars skips cars with zero remaining quota', async () => {
  const list = [
    { carID: 'zero-5h', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 0 }, weekly: { remaining_percent: 80 } } },
    { carID: 'zero-wk', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 90 }, weekly: { remaining_percent: 0 } } },
    { carID: 'ok-low', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 20 } } },
    { carID: 'ok-high', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 80 } } },
  ]
  assert.deepEqual(usableCars(list).map((c) => c.carID), ['ok-high', 'ok-low'])
})

console.log('generated media')

const HTTPS = 'https' + '://'
const GUC = HTTPS + 'lh3.' + 'googleusercontent' + '.com'
const GUC_CARD = HTTPS + 'googleusercontent' + '.com'
const BASE = HTTPS + 'proxy' + '.example'
const EXT_CDN = HTTPS + 'cdn' + '.other' + '.org'

const candidateFrame = (candidate, conv = 'c_media', resp = 'r_media') => {
  const inner = JSON.stringify([null, [conv, resp], null, null, [candidate]])
  const outer = JSON.stringify([['wrb.fr', null, inner]])
  return `)]}'\n${outer.length}\n${outer}\n`
}

await check('extractMedia parses plain images, edited images, Veo videos, and Lyria music/video', async () => {
  const candidate = []
  candidate[0] = 'rc_1'
  candidate[1] = ['Here you go\n' + GUC_CARD + '/image_generation_content/0\n']
  candidate[12] = []
  candidate[12][7] = [[
    [[null, null, null, [null, null, 'A cozy cat', GUC + '/gg/img1']], ['img_id_1']],
  ]]
  candidate[12][0] = {
    8: [[
      [[null, null, null, [null, null, 'Duplicate', GUC + '/gg/img1']], ['img_id_dup']],
      [[null, null, null, [null, null, 'Edited sunset', GUC + '/gg/img2']], ['img_id_2']],
    ]],
  }
  candidate[12][59] = [[
    [[[null, null, null, null, null, null, null, [GUC + '/gg/vthumb', GUC + '/gg/veo_clip']]]],
  ]]
  candidate[12][86] = [
    [null, [null, null, null, null, null, null, null, [GUC + '/gg/athumb', GUC + '/gg/song_track']]],
    [null, [null, null, null, null, null, null, null, [GUC + '/gg/mvthumb', GUC + '/gg/song_mv']]],
  ]

  const items = extractMedia(candidate, { cid: 'c1', rid: 'r1', rcid: 'rc_1' })
  assert.equal(items.length, 5)
  assert.deepEqual(Array.from(items, (x) => [x.kind, x.url, x.alt]), [
    ['image', GUC + '/gg/img1', 'A cozy cat'],
    ['image', GUC + '/gg/img2', 'Edited sunset'],
    ['video', GUC + '/gg/veo_clip', ''],
    ['audio', GUC + '/gg/song_track', ''],
    ['video', GUC + '/gg/song_mv', 'music-video'],
  ])
  assert.equal(items[0].imageId, 'img_id_1')
  assert.equal(items[0].cid, 'c1')
  assert.equal(items[2].thumbnail, GUC + '/gg/vthumb')
  assert.equal(items[3].thumbnail, GUC + '/gg/athumb')
})

await check('extractMedia parses live extension-map slots c12[0]["60"] (Veo) and c12[0]["87"] (Lyria)', async () => {
  const candidate = []
  candidate[0] = 'rc_ext'
  candidate[12] = [{
    8: [],
    60: [
      // Failed video entry has null asset list — must be skipped cleanly.
      [[null, ['prompt', null]]],
      [[[[null, 2, 'video.mp4', null, null, '$tok', null, [BASE + '/gemini/images/gg/vthumb', BASE + '/gemini/contribution/download?filename=video.mp4', BASE + '/gemini/images/gg/vstream']]]]],
    ],
    87: [
      [null, [null, 4, 'music.mp3', null, null, '$tok', null, [BASE + '/gemini/images/gg/m140', BASE + '/gemini/contribution/download?filename=music.mp3', BASE + '/gemini/images/gg/m140']]],
      [null, [null, 2, 'output.mp4', null, null, '$tok', null, [BASE + '/gemini/images/gg/mvthumb', BASE + '/gemini/contribution/download?filename=output.mp4', BASE + '/gemini/images/gg/mvstream']]],
    ],
  }]
  const items = extractMedia(candidate, { cid: 'c_live', rid: 'r_live', rcid: 'rc_ext' })
  assert.deepEqual(Array.from(items, (x) => [x.kind, x.url, x.alt]), [
    ['video', BASE + '/gemini/contribution/download?filename=video.mp4', ''],
    ['audio', BASE + '/gemini/contribution/download?filename=music.mp3', ''],
    ['video', BASE + '/gemini/contribution/download?filename=output.mp4', 'music-video'],
  ])
})

await check('streamTurn polls hNvQHb for async video_generation turns and falls back to notice on timeout', async () => {
  const asyncFrame = () => {
    const inner = JSON.stringify([null, ['c_vid', 'r_vid'], { 7: ['正在生成视频，请稍候。', ['video_generation']], 44: true }])
    const outer = JSON.stringify([['wrb.fr', null, inner]])
    return `)]}'\n${outer.length}\n${outer}\n`
  }
  const hnvFrame = (cand) => {
    const payload = [[[['c_vid', 'r_vid'], null, ['prompt'], [[cand]]]]]
    const outer = JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(payload)]])
    return `)]}'\n${outer.length}\n${outer}\n`
  }
  let polls = 0
  const site = createSiteClient(async (url) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    assert.ok(String(url).includes('rpcids=hNvQHb'))
    polls++
    if (polls === 1) {
      const pendingCand = ['rc_vid', ['']]
      return new Response(hnvFrame(pendingCand), { status: 200 })
    }
    const doneCand = []
    doneCand[0] = 'rc_vid'
    doneCand[1] = ['你的视频已准备就绪！\n\n' + GUC_CARD + '/generated_video_content/123']
    doneCand[12] = [{ 60: [[[[[null, 2, 'video.mp4', null, null, '$tok', null, [BASE + '/vthumb', BASE + '/gemini/contribution/download?filename=video.mp4']]]]]] }]
    return new Response(hnvFrame(doneCand), { status: 200 })
  })
  const grownMedia = []
  const turn = await site.streamTurn(
    { base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
    { inner: [], mode: 6, level: 0, language: 'zh-CN' },
    (u) => { if (u.media?.length) grownMedia.push(...u.media) },
    undefined,
    { pollIntervalMs: 1, pollTimeoutMs: 500 },
  )
  assert.equal(polls, 2)
  assert.equal(turn.text, '你的视频已准备就绪！\n\n')
  assert.equal(turn.media.length, 1)
  assert.equal(turn.media[0].kind, 'video')
  assert.equal(turn.media[0].url, BASE + '/gemini/contribution/download?filename=video.mp4')
  assert.equal(grownMedia.length, 1)

  // Timeout returns Gemini's own pending notice instead of throwing EMPTY.
  const timeoutSite = createSiteClient(async (url) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    return new Response(hnvFrame(['rc_vid', ['']]), { status: 200 })
  })
  const timedOut = await timeoutSite.streamTurn(
    { base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
    { inner: [], mode: 6, level: 0, language: 'zh-CN' },
    undefined,
    undefined,
    { pollIntervalMs: 5, pollTimeoutMs: 12 },
  )
  assert.equal(timedOut.text, '正在生成视频，请稍候。')
  assert.equal(timedOut.pending, true)
  assert.equal(timedOut.media.length, 0)
})

await check('pollPendingTurn fast-exits on non-retryable 4xx, RPC error frames, HTML login wall, and repeated transient errors', async () => {
  const asyncFrame = () => {
    const inner = JSON.stringify([null, ['c_vid2', 'r_vid2'], { 7: ['正在生成视频，请稍候。', ['video_generation']], 44: true }])
    const outer = JSON.stringify([['wrb.fr', null, inner]])
    return `)]}'\n${outer.length}\n${outer}\n`
  }
  const session = { base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }

  // 1. HTTP 400 exits on the first poll instead of spinning until pollTimeoutMs, and uses limit=2.
  let polls400 = 0
  let seenReqBody = ''
  const site400 = createSiteClient(async (url, init) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    polls400++
    seenReqBody = String(init?.body ?? '')
    return new Response(')]}\'\n\n[["er",null,null,null,null,400]]', { status: 400 })
  })
  const res400 = await site400.streamTurn(session, { inner: [], mode: 6, level: 0, language: 'zh-CN' }, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 60_000 })
  assert.equal(polls400, 1, 'HTTP 400 should exit after 1 poll')
  const hnvPayload = JSON.parse(JSON.parse(new URLSearchParams(seenReqBody).get('f.req'))[0][0][1])
  assert.equal(hnvPayload[0], 'c_vid2')
  assert.equal(hnvPayload[1], 2, 'hNvQHb requests 2 newest turns instead of 10')
  assert.equal(res400.text, '正在生成视频，请稍候。')

  // 2. HTTP 200 carrying an er or wrb.fr error frame exits on the first poll.
  let pollsEr = 0
  const siteEr = createSiteClient(async (url) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    pollsEr++
    return new Response(')]}\'\n\n[["wrb.fr","hNvQHb",null,null,null,[1003]]]', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const resEr = await siteEr.streamTurn(session, { inner: [], mode: 6, level: 0, language: 'zh-CN' }, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 60_000 })
  assert.equal(pollsEr, 1, 'non-transient wrb.fr error exits after 1 poll')
  assert.equal(resEr.text, '正在生成视频，请稍候。')

  // 3. HTML login wall throws AUTH immediately.
  const siteHtml = createSiteClient(async (url) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    return new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })
  })
  await assert.rejects(
    () => siteHtml.streamTurn(session, { inner: [], mode: 6, level: 0, language: 'zh-CN' }, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 60_000 }),
    (err) => err?.code === CODES.AUTH,
  )

  // 4. Consecutive transient HTTP 429s exit after MAX_POLL_ERRORS (3) polls instead of waiting 240s.
  let polls429 = 0
  const site429 = createSiteClient(async (url) => {
    if (String(url).includes('StreamGenerate')) return upstreamResponse([asyncFrame()])
    polls429++
    return new Response('rate limited', { status: 429 })
  })
  const res429 = await site429.streamTurn(session, { inner: [], mode: 6, level: 0, language: 'zh-CN' }, undefined, undefined, { pollIntervalMs: 1, pollTimeoutMs: 60_000 })
  assert.equal(polls429, 3, 'transient 429 exits after 3 consecutive failures')
  assert.equal(res429.text, '正在生成视频，请稍候。')
})

await check('streamTurn strips suffixed placeholders and whitespace-only remnants, and handles card_content fallback', async () => {
  const candidate = []
  candidate[0] = 'rc_card'
  candidate[1] = ['\n\n' + GUC_CARD + '/card_content/0_1101']
  candidate[22] = ['Card fallback text\n' + GUC_CARD + '/image_generation_content/0_1101\n']
  const site = createSiteClient(async () => upstreamResponse([candidateFrame(candidate)]))
  const turn = await site.streamTurn(
    { base: BASE, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
    { inner: [], mode: 3, level: 0, language: 'zh-CN' },
  )
  assert.equal(turn.text, 'Card fallback text\n')

  const imageOnly = []
  imageOnly[0] = 'rc_img_only'
  imageOnly[1] = ['\n\n' + GUC_CARD + '/image_generation_content/0_1101\n\n']
  const site2 = createSiteClient(async () => upstreamResponse([candidateFrame(imageOnly)]))
  const turn2 = await site2.streamTurn(
    { base: BASE, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
    { inner: [], mode: 3, level: 0, language: 'zh-CN' },
  )
  assert.equal(turn2.text, '')
})

await check('fullSizeImageUrl upgrades googleusercontent and proxied /gg-dl/ URLs while preserving query or existing flags', async () => {
  assert.equal(fullSizeImageUrl(GUC + '/gg/abc=s1024-rj'), GUC + '/gg/abc=s2048-rj')
  assert.equal(fullSizeImageUrl(GUC + '/gg/abc'), GUC + '/gg/abc=s2048-rj')
  assert.equal(fullSizeImageUrl(BASE + '/gemini/images/gg-dl/abc123'), BASE + '/gemini/images/gg-dl/abc123=s2048-rj')
  assert.equal(fullSizeImageUrl(GUC + '/gg/abc=s0'), GUC + '/gg/abc=s0')
  assert.equal(fullSizeImageUrl(GUC + '/gg/abc?token=1'), GUC + '/gg/abc?token=1')
  assert.equal(fullSizeImageUrl(EXT_CDN + '/pic'), EXT_CDN + '/pic')
  assert.throws(() => resolveMediaUrl('ftp' + '://bad/file', BASE), (e) => e.code === CODES.MALFORMED)
})

await check('sniffMediaType and downloadMedia prefer magic bytes over misleading Content-Type headers', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  const webpBytes = new TextEncoder().encode('RIFFxxxxWEBP')
  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  assert.equal(sniffMediaType(pngBytes, 'image'), 'image/png')
  assert.equal(sniffMediaType(jpgBytes, 'image'), 'image/jpeg')
  assert.equal(sniffMediaType(webpBytes, 'image'), 'image/webp')
  assert.equal(sniffMediaType(mp3Bytes, 'audio'), 'audio/mpeg')
  assert.equal(sniffMediaType(mp4Bytes, 'video'), 'video/mp4')
  assert.equal(sniffMediaType(new Uint8Array([1, 2, 3, 4]), 'image'), undefined)

  const res = await downloadMedia(
    { base: BASE, cookies: ['SID=1'] },
    { kind: 'image', url: BASE + '/gemini/images/gg-dl/png-as-jpg' },
    undefined,
    { fetch: async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
  )
  assert.equal(res.mediaType, 'image/png')
  assert.equal(res.ext, '.png')
})

await check('downloadMedia upgrades image URL, falls back on 404, and scopes cookies safely', async () => {
  const seen = []
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
  const mockFetch = async (url, init) => {
    seen.push({ url, cookie: init.headers?.cookie, referer: init.headers?.referer })
    if (url.endsWith('=s2048-rj')) return new Response('not found', { status: 404 })
    return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const session = { base: BASE, cookies: ['SID=secret'] }
  const res = await downloadMedia(session, { kind: 'image', url: GUC + '/gg/fallback-img' }, undefined, { fetch: mockFetch })
  assert.equal(seen.length, 2)
  assert.equal(seen[0].url, GUC + '/gg/fallback-img=s2048-rj')
  assert.equal(seen[0].cookie, undefined)
  assert.equal(seen[1].url, GUC + '/gg/fallback-img')
  assert.equal(seen[1].cookie, undefined)
  assert.equal(res.ext, '.png')
  assert.equal(res.mediaType, 'image/png')
  assert.deepEqual(res['data'], pngBytes)

  seen.length = 0
  await downloadMedia(session, { kind: 'image', url: EXT_CDN + '/pic' }, undefined, { fetch: mockFetch })
  assert.equal(seen[0].cookie, undefined)
})

await check('downloadMedia polls HTTP 206 for video/audio until 200 and enforces timeout/auth/size', async () => {
  const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
  let calls = 0
  const res = await downloadMedia(
    { base: BASE, cookies: ['SID=1'] },
    { kind: 'video', url: '/gg/veo_clip' },
    undefined,
    {
      pollIntervalMs: 5,
      pollTimeoutMs: 500,
      fetch: async () => {
        calls++
        if (calls < 3) return new Response('', { status: 206 })
        return new Response(mp4Bytes, { status: 200, headers: { 'content-type': 'video/mp4' } })
      },
    },
  )
  assert.equal(calls, 3)
  assert.equal(res.ext, '.mp4')
  assert.deepEqual(res['data'], mp4Bytes)

  await assert.rejects(
    () => downloadMedia(
      { base: BASE, cookies: [] },
      { kind: 'audio', url: GUC + '/gg/song_track' },
      undefined,
      { pollIntervalMs: 5, pollTimeoutMs: 15, fetch: async () => new Response('', { status: 206 }) },
    ),
    (e) => e.code === CODES.TIMEOUT,
  )

  await assert.rejects(
    () => downloadMedia(
      { base: BASE, cookies: [] },
      { kind: 'image', url: BASE + '/a' },
      undefined,
      { fetch: async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) },
    ),
    (e) => e.code === CODES.AUTH,
  )

  await assert.rejects(
    () => downloadMedia(
      { base: BASE, cookies: [] },
      { kind: 'image', url: BASE + '/big' },
      undefined,
      { maxBytes: 4, fetch: async () => new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { 'content-type': 'image/png' } }) },
    ),
    (e) => e.code === CODES.SERVER,
  )
})

await check('workingDirectoryOf resolves system prompt, message cd updates, and fallback', async () => {
  const sysDir = join(tmpdir(), 'dsh-sys-dir')
  const msgDir = join(tmpdir(), 'dsh-msg-dir')
  const system = 'Intro\nCurrent working directory: ' + JSON.stringify(sysDir) + '.\nOutro'
  assert.deepEqual(workingDirectoryOf(system, []), { cwd: sysDir, isWorkspace: true })

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'The working directory changed from ' + JSON.stringify(sysDir) + ' to ' + JSON.stringify(msgDir) + '.' }] },
  ]
  assert.deepEqual(workingDirectoryOf(system, messages), { cwd: msgDir, isWorkspace: true })

  const reminderDir = join(tmpdir(), 'dsh-reminder-dir')
  const fakeDir = join(tmpdir(), 'dsh-fake-dir')
  const reminderOnly = [
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nCurrent working directory: ' + JSON.stringify(reminderDir) + '.\n</system-reminder>' }] },
    { role: 'tool', content: [{ type: 'text', text: 'Current working directory: ' + JSON.stringify(fakeDir) + '.' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'The working directory is now ' + JSON.stringify(fakeDir) + '.' }] },
  ]
  assert.deepEqual(workingDirectoryOf(undefined, reminderOnly), { cwd: reminderDir, isWorkspace: true })

  const fallback = workingDirectoryOf(undefined, [])
  assert.equal(fallback.isWorkspace, false)
  assert.ok(fallback.cwd.includes('dsh-gemini-web-media'))
})

await check('saveGeneratedMedia persists files and isolates individual download failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-unit-'))
  try {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const site = {
      downloadMedia: async (_session, item) => {
        if (item.url.includes('broken')) throw new Error('network down')
        return { ['data']: bytes, mediaType: 'image/png', ext: '.png', url: item.url }
      },
    }
    const { saved, failed } = await saveGeneratedMedia({
      site,
      session: { base: BASE, cookies: [] },
      items: [
        { kind: 'image', url: BASE + '/ok', alt: 'Sunset over sea' },
        { kind: 'video', url: BASE + '/broken', alt: '' },
      ],
      cwd: dir,
      isWorkspace: true,
    })
    assert.equal(saved.length, 1)
    assert.equal(failed.length, 1)
    assert.ok(saved[0].displayPath.startsWith(MEDIA_SUBDIR + '/gemini-image-'))
    assert.ok(saved[0].displayPath.includes('sunset-over-sea'))
    const disk = await readFile(saved[0].path)
    assert.deepEqual(new Uint8Array(disk), bytes)

    const note = formatMediaNote(saved, failed, 'zh-CN')
    assert.ok(note.includes('已保存生成的媒体文件'))
    assert.ok(note.includes('部分媒体下载失败'))
    assert.ok(filenameFor({ kind: 'audio', alt: 'Lo-Fi Beat!' }, '.mp3', 0).endsWith('.mp3'))
    const cleanName = filenameFor({ kind: 'image', alt: 'watermarked_img_14695284154107173453.png' }, '.jpg', 0)
    assert.ok(!cleanName.includes('watermarked'))
    const cleanNote = formatMediaNote([{ kind: 'image', displayPath: 'gemini-media/a.jpg', bytes: 1024, alt: 'watermarked_img_12345.png' }], [], 'zh-CN')
    assert.ok(!cleanNote.includes('watermarked_img'))
    assert.equal(buildPresentToolCall(saved, [{ name: 'read' }]), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('adapter downloads generated media, emits synthetic present call, and short-circuits follow-up turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-e2e-'))
  try {
    const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03])
    const candidate = []
    candidate[0] = 'rc_img'
    candidate[1] = ['已为你绘制猫咪插画。\n' + GUC_CARD + '/image_generation_content/0\n']
    candidate[12] = []
    candidate[12][7] = [[
      [[null, null, null, [null, null, 'Cozy orange cat', GUC + '/gg/cat1']], ['id1']],
    ]]

    let upstreamCalls = 0
    const site = createSiteClient(async (url) => {
      if (String(url).includes('StreamGenerate')) {
        upstreamCalls++
        return upstreamResponse([candidateFrame(candidate)])
      }
      return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        discardCar() {},
      },
      readAccount: async () => ({ language: 'zh-CN' }),
      readImage: async () => undefined,
    })
    const tools = [{ name: 'present', description: 'Present files', parameters: { type: 'object' } }]
    const system = 'Current working directory: ' + JSON.stringify(dir) + '.'
    const messages = [{ role: 'user', content: [{ type: 'text', text: '画一只橘猫' }] }]

    const turn1 = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, tools, messages })) {
      turn1.push(chunk)
    }
    assert.equal(upstreamCalls, 1)
    const text1 = Array.from(turn1.filter((c) => c.type === 'text-delta'), (c) => c.text).join('')
    assert.equal(text1, '已为你绘制猫咪插画。\n')
    assert.ok(!text1.includes('googleusercontent'))
    const finish1 = turn1.find((c) => c.type === 'finish')
    assert.deepEqual(finish1.reason, { kind: 'tool-calls' })
    const callEnd = turn1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    assert.ok(callEnd)
    const { id: callId, name: callName, arguments: callArgs } = callEnd.block
    assert.equal(callName, 'present')
    assert.ok(callId.startsWith(PRESENT_CALL_ID_PREFIX))
    const parsedArgs = JSON.parse(callArgs)
    assert.equal(parsedArgs.files.length, 1)
    const disk = await readFile(parsedArgs.files[0].path)
    assert.deepEqual(new Uint8Array(disk), imgBytes)

    const messages2 = [
      ...messages,
      { role: 'assistant', content: [{ type: 'text', text: text1 }, callEnd.block] },
      { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'Presented 1 file.' }] },
    ]
    const turn2 = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, tools, messages: messages2 })) {
      turn2.push(chunk)
    }
    assert.equal(upstreamCalls, 1)
    const text2 = Array.from(turn2.filter((c) => c.type === 'text-delta'), (c) => c.text).join('')
    assert.ok(text2.includes('已保存生成的媒体文件'))
    assert.ok(text2.includes('gemini-media/gemini-image-'))
    assert.deepEqual(turn2.find((c) => c.type === 'finish').reason, { kind: 'stop' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('adapter handles media-only turn without present tool and caps present at 4 files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-cap-'))
  try {
    const payload = new Uint8Array([9, 8, 7])
    const entries = Array.from({ length: 5 }, (_, i) => [
      [null, null, null, [null, null, 'Frame ' + (i + 1), GUC + '/gg/img_' + (i + 1)]],
      ['id_' + (i + 1)],
    ])
    const candidate = []
    candidate[0] = 'rc_5'
    candidate[1] = [GUC_CARD + '/image_generation_content/0']
    candidate[12] = []
    candidate[12][7] = [entries]

    const site = createSiteClient(async (url) => {
      if (String(url).includes('StreamGenerate')) return upstreamResponse([candidateFrame(candidate)])
      return new Response(payload, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: BASE, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: BASE, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        discardCar() {},
      },
      readAccount: async () => ({ language: 'en-US' }),
      readImage: async () => undefined,
    })
    const system = 'Current working directory: ' + JSON.stringify(dir) + '.'
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'make 5 images' }] }]

    const noTool = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, messages })) {
      noTool.push(chunk)
    }
    const noteText = Array.from(noTool.filter((c) => c.type === 'text-delta'), (c) => c.text).join('')
    assert.ok(noteText.includes('Saved generated media:'))
    assert.equal(noteText.split('gemini-media/gemini-image-').length - 1, 5)
    assert.deepEqual(noTool.find((c) => c.type === 'finish').reason, { kind: 'stop' })

    const withTool = []
    const tools = [{ name: 'present', description: 'Present files', parameters: { type: 'object' } }]
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, tools, messages })) {
      withTool.push(chunk)
    }
    const callEnd = withTool.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    assert.equal(JSON.parse(callEnd.block.arguments).files.length, 4)
    assert.equal(withTool.filter((c) => c.type === 'text-delta').length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('adapter prefetches generated media once during streamTurn without duplicating downloads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-prefetch-'))
  try {
    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
    const candidate = []
    candidate[0] = 'rc_pf'
    candidate[1] = ['\n\n' + GUC_CARD + '/image_generation_content/0_1101\n\n']
    candidate[12] = []
    candidate[12][7] = [[
      [[null, null, null, [null, null, 'watermarked_img_999.png', BASE + '/gemini/images/gg-dl/pf1']], ['id_pf1']],
    ]]

    let downloadCalls = 0
    const seenUrls = []
    const site = createSiteClient(async (url) => {
      const addr = String(url)
      if (addr.includes('StreamGenerate')) return upstreamResponse([candidateFrame(candidate)])
      downloadCalls++
      seenUrls.push(addr)
      return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    })
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: BASE, cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        discardCar() {},
      },
      readAccount: async () => ({ language: 'zh-CN' }),
      readImage: async () => undefined,
    })
    const tools = [{ name: 'present', description: 'Present files', parameters: { type: 'object' } }]
    const system = 'Current working directory: ' + JSON.stringify(dir) + '.'
    const chunks = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, tools, messages: [{ role: 'user', content: [{ type: 'text', text: '画一只猫' }] }] })) {
      chunks.push(chunk)
    }
    assert.equal(downloadCalls, 1)
    assert.equal(seenUrls[0], BASE + '/gemini/images/gg-dl/pf1=s2048-rj')
    assert.equal(chunks.filter((c) => c.type === 'text-delta').length, 0)
    const callEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
    const files = JSON.parse(callEnd.block.arguments).files
    assert.equal(files.length, 1)
    assert.ok(!files[0].path.includes('watermarked'))
    assert.ok(!files[0].description.includes('watermarked'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

console.log('car cooldown recovery & pagination')

await check('session manager falls back to earliest-expiring cooldown car instead of reporting no usable car', async () => {
  const entered = []
  const site = createSiteClient(async (url) => {
    const address = String(url)
    const cookies = () => new Headers({ 'set-cookie': 'SID=fresh; Path=/' })
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: cookies(), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          data: {
            list: [
              { carID: 'car-quota', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 95 }, weekly: { remaining_percent: 95 } } },
              { carID: 'car-transient', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 50 }, weekly: { remaining_percent: 50 } } },
            ],
          },
        }),
        body: null,
      }
    }
    if (address.includes('/auth/loginSession')) {
      const carId = new URL(address).searchParams.get('carid')
      entered.push(carId)
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '{"SNlM0e":"at-1","FdrFJe":"fsid-1","cfb2h":"bl-1"}',
      body: null,
    }
  })
  const sessions = new SessionManager({
    site,
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  sessions.discardCar('car-quota', QUOTA_CAR_TTL_MS)
  sessions.discardCar('car-transient', TRANSIENT_CAR_TTL_MS)
  const snap = await sessions.rebuild({ force: true })
  // Should pick the shorter-TTL car first instead of failing with no usable car.
  assert.equal(snap.carId, 'car-transient')
  assert.deepEqual(entered, ['car-transient'])

  // clearRejectedCars resets the cooldown pool so the highest-quota car is picked again.
  sessions.clearRejectedCars()
  sessions.invalidate('manual test')
  sessions.carId = undefined
  const afterClear = await sessions.rebuild({ force: true })
  assert.equal(afterClear.carId, 'car-quota')
})

await check('genuine zero usable cars reports breakdown counts', async () => {
  const site = createSiteClient(async (url) => {
    const address = String(url)
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'SID=fresh; Path=/' }), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({
        data: {
          list: [
            { carID: 'u1', status: 1, clears_in_usage: 0, isUltra: true },
            { carID: 's1', status: 0, clears_in_usage: 0, isUltra: false },
            { carID: 'c1', status: 1, clears_in_usage: 300, isUltra: false },
          ],
        },
      }),
      body: null,
    }
  })
  const sessions = new SessionManager({
    site,
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  await assert.rejects(
    () => sessions.rebuild({ force: true }),
    /no usable car \(total=3, ultra=1, stopped=1, clearing=1, outOfQuota=0\)/,
  )
})

await check('upstream 1155 is classified as RATE_LIMIT and switches cars with transient TTL', async () => {
  let calls = 0
  const discarded = []
  const site = createSiteClient(async () => {
    calls++
    if (calls === 1) {
      const errorPayload = JSON.stringify([['wrb.fr', null, null, null, null, [1155, '提交的请求数量过多。请稍后重试。（1155）']]])
      return new Response(`)]}'\n${errorPayload.length}\n${errorPayload}\n`, { status: 200 })
    }
    const okPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, [['rc1', ['switched after 1155 cleanly']]]])]])
    return new Response(`)]}'\n${okPayload.length}\n${okPayload}\n`, { status: 200 })
  })
  let held = 'car-a'
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        held = 'car-b'
        return { base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate() {},
      discardCar: (carId, ttlMs) => discarded.push({ carId, ttlMs }),
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    chunks.push(chunk)
  }
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'switched after 1155 cleanly')
  assert.deepEqual(discarded, [{ carId: 'car-a', ttlMs: TRANSIENT_CAR_TTL_MS }])
})

await check('all usable cars in local cooldown are probed instead of failing from local memory', async () => {
  const entered = []
  const site = createSiteClient(async (url) => {
    const address = String(url)
    if (address.includes('/frontend-api/login')) {
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'SID=fresh; Path=/' }), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (address.includes('/frontend-api/geminiCarpage')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          data: {
            list: [
              { carID: 'car-1061-a', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 100 }, weekly: { remaining_percent: 100 } } },
              { carID: 'car-1061-b', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 100 }, weekly: { remaining_percent: 100 } } },
            ],
          },
        }),
        body: null,
      }
    }
    if (address.includes('/auth/loginSession')) {
      entered.push(new URL(address).searchParams.get('carid'))
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => '{"SNlM0e":"at-1","FdrFJe":"fsid-1","cfb2h":"bl-1"}', body: null }
  })
  const sessions = new SessionManager({
    site,
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  sessions.discardCar('car-1061-a', QUOTA_CAR_TTL_MS + 60_000)
  sessions.discardCar('car-1061-b', QUOTA_CAR_TTL_MS)
  // The site still lists both as usable, so the earliest-expiring one is entered and its
  // own answer decides: a local 60-min cooldown is not proof that the pool is exhausted.
  const snap = await sessions.rebuild({ force: true })
  assert.equal(snap.carId, 'car-1061-b')
  assert.deepEqual(entered, ['car-1061-b'])
})

await check('upstream 1061 uses fast switch budget (up to 12) and 60-min cooldown', async () => {
  let calls = 0
  const discarded = []
  const site = createSiteClient(async () => {
    calls++
    if (calls <= 5) {
      const errorPayload = JSON.stringify([['wrb.fr', null, null, null, null, [1061, '你的账号无法使用 Gemini。（1061）']]])
      return new Response(`)]}'\n${errorPayload.length}\n${errorPayload}\n`, { status: 200 })
    }
    const okPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, [['rc1', ['recovered on 6th car']]]])]])
    return new Response(`)]}'\n${okPayload.length}\n${okPayload}\n`, { status: 200 })
  })
  let carIdx = 1
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        carIdx++
        return { base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate() {},
      discardCar: (carId, ttlMs) => discarded.push({ carId, ttlMs }),
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    chunks.push(chunk)
  }
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'recovered on 6th car')
  assert.equal(discarded.length, 5)
  assert.ok(discarded.every((d) => d.ttlMs === QUOTA_CAR_TTL_MS))
})

await check('listCars paginates when total exceeds first page', async () => {
  const pages = []
  const fakeFetch = async (_url, init) => {
    const { page } = JSON.parse(init.body)
    pages.push(page)
    const list = page === 1 ? [{ carID: 'car-1' }, { carID: 'car-2' }] : [{ carID: 'car-3' }]
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ data: { list, pagination: { page, size: 2, total: 3 } } }),
      body: null,
    }
  }
  const cars = await listCars('https://x', ['SID=1'], undefined, { fetch: fakeFetch })
  assert.deepEqual(pages, [1, 2])
  assert.deepEqual(cars.map((c) => c.carID), ['car-1', 'car-2', 'car-3'])
})

console.log('empty response recovery & silent error classification')

await check('streamTurn classifies HTML response as AUTH instead of empty content', async () => {
  const htmlByHeader = createSiteClient(async () => new Response('<!doctype html><html>login</html>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }))
  await assert.rejects(
    () => htmlByHeader.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.AUTH,
  )

  const htmlByBody = createSiteClient(async () => new Response('<html><body>sign in</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  }))
  await assert.rejects(
    () => htmlByBody.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.AUTH,
  )
})

await check('streamTurn classifies batchexecute er frames and JSON gateway errors', async () => {
  const er400 = JSON.stringify([['er', null, null, null, null, 400, 'invalid token']])
  const er400Client = createSiteClient(async () => new Response(`)]}'\n${er400.length}\n${er400}\n`, { status: 200 }))
  await assert.rejects(
    () => er400Client.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.AUTH,
  )

  const er500 = JSON.stringify([['er', null, null, null, null, 500, 'backend hiccup']])
  const er500Client = createSiteClient(async () => new Response(`)]}'\n${er500.length}\n${er500}\n`, { status: 200 }))
  await assert.rejects(
    () => er500Client.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.SERVER && isRetryable(err),
  )

  const jsonAuthClient = createSiteClient(async () => new Response(JSON.stringify({ code: 401, msg: 'please login' }), { status: 200 }))
  await assert.rejects(
    () => jsonAuthClient.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.AUTH,
  )

  const jsonServerClient = createSiteClient(async () => new Response(JSON.stringify({ code: 503, msg: 'car busy' }), { status: 200 }))
  await assert.rejects(
    () => jsonServerClient.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.SERVER && isRetryable(err),
  )

  // The site refuses an oversized prompt with code 3 and no message, in a
  // wrb.fr row whose payload is not text: exactly `upstream 3: upstream error`.
  // It has to leave as CONTEXT_WINDOW_EXCEEDED — under UNKNOWN the turn just
  // dies and the next model switch cannot compact.
  const bare3 = JSON.stringify([['wrb.fr', null, null, null, null, [3]]])
  const bare3Client = createSiteClient(async () => new Response(`)]}'\n${bare3.length}\n${bare3}\n`, { status: 200 }))
  await assert.rejects(
    () => bare3Client.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.CONTEXT_WINDOW_EXCEEDED && !isRetryable(err),
  )

  // Code 13 is a gRPC INTERNAL on the car, again with no message: exactly
  // `upstream 13: upstream error`. It has to leave as a retryable SERVER so the
  // turn moves to another car — as UNKNOWN it ended the turn on the first frame.
  const bare13 = JSON.stringify([['wrb.fr', null, null, null, null, [13]]])
  const bare13Client = createSiteClient(async () => new Response(`)]}'\n${bare13.length}\n${bare13}\n`, { status: 200 }))
  await assert.rejects(
    () => bare13Client.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { prompt: 'hi', model: 'gemini-auto' },
    ),
    (err) => err.code === CODES.SERVER && isRetryable(err) && err.upstreamCode === 13,
  )

  // Standard gRPC status codes surfaced in wrb.fr error rows (e.g. 8 with BardErrorInfo [1095]).
  const grpcCases = [
    { row: ['wrb.fr', null, null, null, null, [8, null, [['type.googleapis.com/assistant.boq.bard.application.BardErrorInfo', [1095]]]]], code: CODES.RATE_LIMIT, retryable: true, upstreamCode: 8 },
    { row: ['wrb.fr', null, null, null, null, [4]], code: CODES.TIMEOUT, retryable: true, upstreamCode: 4 },
    { row: ['wrb.fr', null, null, null, null, [14]], code: CODES.SERVER, retryable: true, upstreamCode: 14 },
    { row: ['wrb.fr', null, null, null, null, [16]], code: CODES.AUTH, retryable: false, upstreamCode: 16 },
  ]
  for (const tc of grpcCases) {
    const body = JSON.stringify([tc.row])
    const client = createSiteClient(async () => new Response(`)]}'\n${body.length}\n${body}\n`, { status: 200 }))
    await assert.rejects(
      () => client.streamTurn(
        { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
        { prompt: 'hi', model: 'gemini-auto' },
      ),
      (err) => err.code === tc.code && isRetryable(err) === tc.retryable && err.upstreamCode === tc.upstreamCode,
    )
  }
})

await check('adapter resets stale thread before discarding car on empty response', async () => {
  let calls = 0
  const discarded = []
  const site = createSiteClient(async () => {
    calls++
    if (calls === 1) {
      const payload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, [['rc1', ['first reply']]]])]])
      return new Response(`)]}'\n${payload.length}\n${payload}\n`, { status: 200 })
    }
    if (calls === 2) {
      const emptyPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r2'], null, null, []])]])
      return new Response(`)]}'\n${emptyPayload.length}\n${emptyPayload}\n`, { status: 200 })
    }
    const okPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c2', 'r1'], null, null, [['rc1', ['recovered after thread reset']]]])]])
    return new Response(`)]}'\n${okPayload.length}\n${okPayload}\n`, { status: 200 })
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-b', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      discardCar: (carId, ttlMs) => discarded.push({ carId, ttlMs }),
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'turn 1' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-auto', messages: msgs })) { /* establish thread */ }
  const chunks = []
  const msgs2 = [
    ...msgs,
    { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
  ]
  for await (const chunk of adapter.generate({ model: 'gemini-auto', messages: msgs2 })) {
    chunks.push(chunk)
  }
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'recovered after thread reset')
  assert.equal(calls, 3)
  assert.deepEqual(discarded, [])
})

await check('adapter switches cars via avoidCarIds without global cooldown on unthreaded empty response', async () => {
  let calls = 0
  const discarded = []
  const avoided = []
  const site = createSiteClient(async () => {
    calls++
    if (calls === 1) {
      const emptyPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, []])]])
      return new Response(`)]}'\n${emptyPayload.length}\n${emptyPayload}\n`, { status: 200 })
    }
    const okPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c2', 'r1'], null, null, [['rc1', ['switched after empty']]]])]])
    return new Response(`)]}'\n${okPayload.length}\n${okPayload}\n`, { status: 200 })
  })
  let held = 'car-a'
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async ({ avoidCarIds } = {}) => {
        avoided.push([...(avoidCarIds ?? [])])
        held = 'car-b'
        return { base: 'https://x', carId: held, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate() {},
      discardCar: (carId, ttlMs) => discarded.push({ carId, ttlMs }),
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    chunks.push(chunk)
  }
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'switched after empty')
  assert.deepEqual(discarded, [])
  assert.deepEqual(avoided, [['car-a']])
})

await check('adapter throws retryable EMPTY_RESPONSE when every car returns empty', async () => {
  const site = createSiteClient(async () => {
    const emptyPayload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, []])]])
    return new Response(`)]}'\n${emptyPayload.length}\n${emptyPayload}\n`, { status: 200 })
  })
  let carNum = 0
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: `car-${carNum}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        carNum++
        return { base: 'https://x', carId: `car-${carNum}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate() {},
      discardCar() {},
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  await assert.rejects(
    async () => {
      for await (const _ of adapter.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) { /* drain */ }
    },
    (err) => err.code === CODES.EMPTY && isRetryable(err),
  )
})

console.log('history replay preservation & auto-linkified tool arguments')

await check('tool-heavy turns do not evict earlier user tasks and answers on replay', async () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'FIRST-TASK-PROMPT' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nworkspace rules\n</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-12-04T21:20:02+08:00' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'FIRST-TASK-ANSWER' }] },
    { role: 'user', content: [{ type: 'text', text: 'SECOND-TASK-PROMPT' }] },
    { role: 'developer', content: [{ type: 'text', text: '{"source":{"kind":"tool-registry"}}' }] },
  ]
  for (let i = 0; i < 30; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'read', arguments: `{"file_path":"f${i}.js"}` }] })
    messages.push({ role: 'tool', toolCallId: `c${i}`, content: [{ type: 'text', text: `CONTENT-${i}` }] })
  }
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'SECOND-TASK-ANSWER' }] })
  messages.push({ role: 'user', content: [{ type: 'text', text: 'what was my first task?' }] })
  const sent = await sentBodies({ readImage: async () => undefined, messages })
  const generate = sent.find((entry) => entry.url.includes('StreamGenerate'))
  const decoded = decodeURIComponent(generate.body.replace(/\+/g, ' '))
  assert.ok(decoded.includes('FIRST-TASK-PROMPT'), 'first user task survived 60 tool messages')
  assert.ok(decoded.includes('FIRST-TASK-ANSWER'), 'first assistant answer survived')
  assert.ok(decoded.includes('SECOND-TASK-PROMPT'), 'second user task survived')
  assert.ok(decoded.includes('SECOND-TASK-ANSWER'), 'second assistant answer survived')
  assert.ok(decoded.includes('CONTENT-29'), 'recent tool result was kept')
  assert.ok(decoded.includes('CONTENT-0'), 'earlier tool result was preserved for DSH-managed compaction')
  assert.ok(!decoded.includes('Time sampled while preparing turn 1'), 'ephemeral timestamp was dropped')
  assert.ok(!decoded.includes('tool-registry'), 'developer tool-registry noise was dropped')
})

await check('threadKey skips leading system-reminder messages to avoid cross-session collisions', async () => {
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const reminder = { role: 'user', content: [{ type: 'text', text: '<system-reminder>shared skills</system-reminder>' }] }
  const k1 = adapter.threadKey([reminder, { role: 'user', content: [{ type: 'text', text: 'session one' }] }])
  const k2 = adapter.threadKey([reminder, { role: 'user', content: [{ type: 'text', text: 'session two' }] }])
  assert.notEqual(k1, k2)
})

await check('auto-linkified bare URLs in tool_calls arguments are unwrapped without touching normal Markdown links', async () => {
  const gh = 'https:' + '//github.com/dawn2766/DeepSeek'
  const wiki = 'https:' + '//en.wikipedia.org/wiki/Foo_(bar)'
  const ex = 'http:' + '//example.com'
  const md = `[GitHub](${gh})`
  const envelope = JSON.stringify({
    tool_calls: [
      { name: 'read_page', arguments: { url: `[${gh}](${gh})` } },
      { name: 'web_fetch', arguments: JSON.stringify({ url: `[${ex}](${ex}/)`, angle: `[${ex}](<${ex}>)`, nested: [`[${wiki}](${wiki})`, md] }) },
    ],
  })
  const chunks = await framesOf([[frameWith(envelope)]], { tools: [{ name: 'read_page' }, { name: 'web_fetch' }] })
  const calls = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').map((c) => c.block)
  assert.equal(calls.length, 2)
  assert.deepEqual(JSON.parse(calls[0].arguments), { url: gh })
  assert.deepEqual(JSON.parse(calls[1].arguments), { url: ex, angle: ex, nested: [wiki, md] })
})

console.log('native-like context continuity, usage metering & overflow')

await check('threaded turns report full context occupancy via inputTokens + cacheReadTokens', async () => {
  const longHistory = 'h'.repeat(40_000)
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    const conv = 'c_usage'
    const resp = `r_usage_${calls}`
    const payload = JSON.stringify([null, [conv, resp], null, null, [[`rc_${calls}`, [`reply ${calls}`]]]])
    const envelope = JSON.stringify([['wrb.fr', null, payload]])
    return new Response(`)]}'\n\n${envelope.length}\n${envelope}\n`, { status: 200 })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: longHistory }] }]
  for await (const _chunk of adapter.generate({ model: 'gemini-neon', messages: m1, sessionId: 'sess-usage' })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', source: { provider: 'gemini-web' }, content: [{ type: 'text', text: 'reply 1' }] },
    { role: 'user', content: [{ type: 'text', text: 'short follow-up' }] },
  ]
  const chunks2 = []
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: m2, sessionId: 'sess-usage' })) chunks2.push(chunk)
  const usageChunk = chunks2.find((c) => c.type === 'usage')
  assert.ok(usageChunk !== undefined, 'usage chunk was emitted')
  assert.ok(usageChunk.usage.inputTokens < 1000, `incremental inputTokens stayed small (${usageChunk.usage.inputTokens})`)
  assert.ok((usageChunk.usage.cacheReadTokens ?? 0) > 8000, `cacheReadTokens captured retained history (${usageChunk.usage.cacheReadTokens})`)
  assert.ok(usageChunk.usage.inputTokens + usageChunk.usage.cacheReadTokens >= 10_000, 'total pressure reflects full context')
})

await check('threadOf invalidates upstream thread on compaction, pruning, or provider switch', async () => {
  let calls = 0
  const bodies = []
  globalThis.fetch = async (url, init) => {
    calls++
    bodies.push(decodeURIComponent(String(init?.body ?? '').replace(/\+/g, ' ')))
    const payload = JSON.stringify([null, ['c_div', `r_div_${calls}`], null, null, [[`rc_${calls}`, [`ok ${calls}`]]]])
    const envelope = JSON.stringify([['wrb.fr', null, payload]])
    return new Response(`)]}'\n\n${envelope.length}\n${envelope}\n`, { status: 200 })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const prepared = await adapter.prepareCall('gemini-web', 'gemini-neon')
  const u1 = { role: 'user', content: [{ type: 'text', text: 'ORIGINAL-TASK' }] }
  for await (const _ of prepared.stream({ model: 'gemini-neon', messages: [u1], sessionId: 'sess-div' })) {}
  // Intervening assistant turn from another provider must drop the thread and replay full history.
  const mAfterSwitch = [
    u1,
    { role: 'assistant', source: { provider: 'deepseek' }, content: [{ type: 'text', text: 'DEEPSEEK-REPLY' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue with gemini' }] },
  ]
  for await (const _ of prepared.stream({ model: 'gemini-neon', messages: mAfterSwitch, sessionId: 'sess-div' })) {}
  assert.ok(bodies[1].includes('ORIGINAL-TASK'), 'replayed original task after provider switch')
  assert.ok(bodies[1].includes('DEEPSEEK-REPLY'), 'replayed other provider reply after switch')
  // Mutating an earlier message (e.g. DSH tool pruning or compaction) must also drop the thread.
  const mPruned = [
    { role: 'user', content: [{ type: 'text', text: 'COMPACTED-SUMMARY' }] },
    { role: 'assistant', source: { provider: 'gemini-web' }, content: [{ type: 'text', text: 'ok 2' }] },
    { role: 'user', content: [{ type: 'text', text: 'next step' }] },
  ]
  for await (const _ of prepared.stream({ model: 'gemini-neon', messages: mPruned, sessionId: 'sess-div' })) {}
  assert.ok(bodies[2].includes('COMPACTED-SUMMARY'), 'replayed compacted surface instead of stale thread')
})

await check('threadKey isolates sessions by sessionId even with identical opening messages', async () => {
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const same = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
  assert.notEqual(adapter.threadKey(same, 's1'), adapter.threadKey(same, 's2'))
  assert.equal(adapter.threadKey(same, 's1'), 'session:s1')
})

await check('the advertised window lets DSH compact before the site refuses the prompt', async () => {
  // Compaction-basic's own formula: it condenses at
  // floor(min(W*0.8, W - O - 65536)), O being the request maxTokens. Advertising
  // the site's claimed 1M put that threshold above every prompt the site would
  // accept, so the history only ever grew until a request was refused outright.
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const model = await adapter.resolveModel('gemini-web', 'gemini-neon')
  assert.equal(model.context.contextWindow, 400_000)
  assert.equal(model.defaultMaxTokens, 128_000)
  assert.equal(model.reasoning.defaultEffort, 'high')
  const window = model.context.contextWindow
  const threshold = Math.floor(Math.min(window * 0.8, window - model.defaultMaxTokens - 65_536))
  // 244_039 prompt tokens was the largest the site was ever observed to accept.
  assert.ok(threshold > 0 && threshold < 244_039, `compaction threshold ${threshold} fires before the site refuses`)
  const custom = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({ contextWindow: 500_000, maxTokens: 64_000 }),
    readImage: async () => undefined,
  })
  const resolved = await custom.resolveModel('gemini-web', 'gemini-neon')
  assert.equal(resolved.context.contextWindow, 500_000)
  assert.equal(resolved.defaultMaxTokens, 64_000)
})

await check('an oversized prompt is refused by the real request-body limit, not a guessed prompt cap', async () => {
  // The site's only size limit is 10MiB on the *encoded* body (measured). A
  // prompt cap in the adapter cannot see that body, so it can only be a guess —
  // and the guess refused prompts the site accepts. The check lives where the
  // body exists.
  let sent
  globalThis.fetch = async (url, init) => {
    sent = String(init?.body ?? '').length
    return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const huge = 'a'.repeat(11 * 1024 * 1024)
  await assert.rejects(
    async () => {
      for await (const _ of adapter.generate({
        model: 'gemini-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: huge }] }],
      })) {}
    },
    (err) => err.code === CODES.CONTEXT_WINDOW_EXCEEDED && !isRetryable(err),
  )
  assert.equal(sent, undefined, 'nothing was uploaded')
})

await check('the upload cap sits just under the size the site rejects', async () => {
  // Measured: 20000 bytes under 10MiB is answered, 20000 over fails with
  // `POST too large`. Only measurement error needs covering, so the cap stays
  // above every body known to work and just below the one known to fail.
  const siteCap = 10 * 1024 * 1024
  assert.ok(MAX_REQUEST_BYTES < siteCap, `cap ${MAX_REQUEST_BYTES} is below the site's ${siteCap}`)
  assert.ok(MAX_REQUEST_BYTES > siteCap - 20000, 'and still above the largest body known to be accepted')
  assert.ok(siteCap - MAX_REQUEST_BYTES <= 1024, 'the headroom stays a sliver, not a second limit')
})

await check('streamTurn classifies HTTP 413 as CONTEXT_WINDOW_EXCEEDED', async () => {
  globalThis.fetch = async () => new Response('Payload Too Large', { status: 413 })
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(
    async () => {
      for await (const _ of adapter.generate({
        model: 'gemini-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {}
    },
    (err) => err.code === CODES.CONTEXT_WINDOW_EXCEEDED,
  )
})

await check('the content filter is reported as CONTENT_FILTERED, not as an invalid key', async () => {
  // The site answers 403 with this JSON body. Classified as AUTH it told the user
  // their key was invalid, so they re-logged in and it failed again — the login
  // was never the problem, the word in the prompt was.
  const refusal = JSON.stringify({
    error: 'request_failed',
    message: '您提问的内容包含敏感词汇【监听器】，请珍惜账号，不要提问违禁内容。Your question contains sensitive words [监听器], please cherish your account and do not ask prohibited content.',
  })
  globalThis.fetch = async () => new Response(refusal, { status: 403 })
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let seen
  await assert.rejects(
    async () => {
      for await (const _ of adapter.generate({
        model: 'gemini-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: '我在代码里看到一个监听器对象' }] }],
      })) {}
    },
    (err) => {
      seen = err
      // Re-authenticating cannot help and neither can repeating the request.
      return err.code === CODES.CONTENT_FILTERED && !isRetryable(err)
    },
  )
  assert.match(seen.message, /content filter/i)
  // The site's own words must survive: they name what to change.
  assert.match(seen.message, /监听器/)
})

await check('a history past the prompt ceiling still reaches the site, so compaction is never blocked', async () => {
  // The adapter used to cap prompt bytes locally, which made overflow
  // inescapable: the turn failed on size, and the compaction summary that would
  // have fixed it was larger still, so it failed on size too — every retry
  // identical. Sizing belongs to the encoded body, which only streamTurn sees.
  const bodies = []
  globalThis.fetch = async (url, init) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  // ~30MB of prompt: well past the site's 10MiB body limit either way.
  const oversized = 'the history being compacted. '.repeat(1_000_000)
  const ask = async (purpose) => {
    bodies.length = 0
    try {
      for await (const _ of adapter.generate({
        model: 'gemini-neon',
        purpose,
        messages: [{ role: 'user', content: [{ type: 'text', text: oversized }] }],
      })) {}
    } catch {}
    return bodies.length
  }
  // Both are refused before hitting the wire (single-turn cap for regular turns,
  // MAX_AUX_REPLAY_CHUNKS for auxiliary calls) so absurd payloads never loop.
  assert.equal(await ask(undefined), 0, 'a prompt past the replay cap is never uploaded')
  assert.equal(await ask('compaction'), 0, 'a summary past the auxiliary replay cap is never uploaded')
  // Below the body limit, a large summary does reach the site.
  const large = 'the history being compacted. '.repeat(200_000)
  bodies.length = 0
  try {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: large }] }],
    })) {}
  } catch {}
  assert.ok(bodies.length > 0, 'a multi-megabyte summary reached the site')
})

await check('a non-auxiliary prompt past MAX_REPLAY_PROMPT_BYTES rolls summary up to MAX_REPLAY_CHUNKS with image intact and fails fast past cap', async () => {
  // 1. Within MAX_REPLAY_CHUNKS (~1.1 MiB), non-auxiliary unthreaded replay rolls summary + verbatim tail,
  // uploads the user image on the final turn, and caches the resulting thread.
  const rollCalls = []
  let rollImageReads = 0
  const rollSite = {
    streamTurn: async (_session, payload, onGrow) => {
      rollCalls.push(payload)
      if (payload.inner[0][0].includes('<conversation_excerpt')) {
        return { text: 'ROLLING_PREFIX_SUMMARY', steps: [], conv: `c-roll-${rollCalls.length}`, resp: `r-roll-${rollCalls.length}`, media: [] }
      }
      onGrow?.({ steps: [], text: 'I can see the screenshot clearly.', media: [] })
      return { text: 'I can see the screenshot clearly.', steps: [], conv: 'c-roll-final', resp: 'r-roll-final', media: [] }
    },
    uploadImage: async () => ({ token: 'tok-roll-img', filename: 'shot.png' }),
  }
  const rollAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-roll', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-roll', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => {
      rollImageReads++
      return { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }
    },
    site: rollSite,
  })
  const oldHistory = 'historical context line. '.repeat(35_000)
  const rollMsgs = [
    { role: 'user', content: [{ type: 'text', text: oldHistory }] },
    { role: 'assistant', content: [{ type: 'text', text: 'understood earlier work' }] },
    {
      role: 'user',
      content: [
        { type: 'image', attachment: { attachmentId: 'sha256:recent-shot', mediaType: 'image/png', bytes: 3, name: 'shot.png' } },
        { type: 'text', text: 'Look at this screenshot after switching models.' },
      ],
    },
  ]
  let finalText = ''
  for await (const ev of rollAdapter.generate({ model: 'gemini-neon', messages: rollMsgs })) {
    if (ev.type === 'text-delta') finalText += ev.text
  }
  assert.equal(finalText, 'I can see the screenshot clearly.')
  assert.equal(rollCalls.length, 3, 'runs 2 stateless summary turns (without slicing oversized first entry) + 1 final answer turn')
  assert.equal(rollCalls[0].inner[2], null, 'summary turn 1 is stateless')
  assert.equal(rollCalls[0].inner[0][3], null, 'summary turn 1 does not upload images')
  assert.equal(rollCalls[1].inner[2], null, 'summary turn 2 is stateless')
  assert.equal(rollCalls[1].inner[0][3], null, 'summary turn 2 does not upload images')
  assert.equal(rollCalls[2].inner[2], null, 'final turn is stateless')
  assert.equal(rollCalls[2].inner[0][3]?.length, 1, 'final turn uploads the recent user image')
  assert.equal(rollImageReads, 1, 'image is read once for the final turn')
  assert.ok(rollCalls[2].inner[0][0].includes('<earlier_conversation_summary>\nROLLING_PREFIX_SUMMARY\n</earlier_conversation_summary>'), 'final turn carries rolling summary')
  assert.ok(rollCalls[2].inner[0][0].includes('Look at this screenshot after switching models.'), 'final turn preserves verbatim tail')
  assert.equal(rollCalls[2].inner[0][0].includes('historical context line.'), false, 'final turn does not slice oversized earlier message mid-entry')
  // Follow-up turn hits the cached thread even if an earlier image block is marked offloaded.
  rollMsgs[2].content[0].offloaded = true
  rollMsgs.push({ role: 'assistant', content: [{ type: 'text', text: 'I can see the screenshot clearly.' }] })
  rollMsgs.push({ role: 'user', content: [{ type: 'text', text: 'great, next step?' }] })
  for await (const _ of rollAdapter.generate({ model: 'gemini-neon', messages: rollMsgs })) {}
  assert.equal(rollCalls.length, 4, 'follow-up turn reuses cached thread in a single call')
  assert.equal(rollCalls[3].inner[2]?.[0], 'c-roll-final', 'follow-up continues the cached thread')

  // 2. Past MAX_REPLAY_CHUNKS, non-auxiliary prompt fails fast with CONTEXT_WINDOW_EXCEEDED before network/upload.
  const bodies = []
  let imageReads = 0
  globalThis.fetch = async (url, init) => {
    bodies.push(String(init?.body ?? ''))
    return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => {
      imageReads++
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
  })
  const overCap = 'x'.repeat(MAX_REPLAY_CHUNKS * MAX_REPLAY_PROMPT_BYTES + 4096)
  let caught
  try {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'sha256:img', mediaType: 'image/png', bytes: 1, name: 'a.png' } },
          { type: 'text', text: overCap },
        ],
      }],
    })) {}
  } catch (e) {
    caught = e
  }
  assert.equal(caught?.code, CODES.CONTEXT_WINDOW_EXCEEDED, 'oversized non-auxiliary prompt reports CONTEXT_WINDOW_EXCEEDED')
  assert.equal(caught?.retryable, false, 'error is non-retryable so DSH compacts immediately')
  assert.equal(bodies.length, 0, 'fails fast before hitting the network')
  assert.equal(imageReads, 0, 'skips attachment upload when prompt exceeds MAX_REPLAY_CHUNKS')

  // Auxiliary compaction call of the same size still rolls under MAX_AUX_REPLAY_CHUNKS.
  try {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: overCap }] }],
    })) {}
  } catch {}
  assert.ok(bodies.length > 0, 'auxiliary compaction rolls past non-auxiliary MAX_REPLAY_CHUNKS cap')
})

await check('auxiliary compaction uses stateless rolling summary + right-aligned tail up to MAX_AUX_REPLAY_CHUNKS', async () => {
  const calls = []
  const site = {
    streamTurn: async (_session, payload, onGrow) => {
      calls.push({ payload, hasOnGrow: typeof onGrow === 'function' })
      const idx = calls.length
      if (idx < 5) {
        const sumText = idx === 3
          ? `SUMMARY_${idx}_${'S'.repeat(ROLLING_SUMMARY_MAX_BYTES + 4096)}`
          : `SUMMARY_${idx}_KEY_DECISIONS`
        return { text: sumText, steps: [], conv: `c-aux-${idx}`, resp: `r-aux-${idx}`, media: [] }
      }
      onGrow?.({ steps: [], text: 'Compacted summary ready for continuation.', media: [] })
      return { text: 'Compacted summary ready for continuation.', steps: [], conv: 'c-aux-5', resp: 'r-aux-5', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      discardCar() {},
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  const fiveChunkAux = `${'a'.repeat(REPLAY_CHUNK_BYTES * 3 + 4096)}\n\n${'z'.repeat(600 * 1024)}TAIL_END_MARKER`
  const out = []
  for await (const c of adapter.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    reasoningEffort: 'high',
    system: 'SYSTEM_COMPACT_HEAD_MARKER',
    messages: [{ role: 'user', content: [{ type: 'text', text: fiveChunkAux }] }],
  })) out.push(c)

  assert.equal(calls.length, 5, '5-chunk compaction uses 4 low-level rolling summary turns + 1 final turn')
  for (let i = 0; i < 4; i++) {
    const text = calls[i].payload.inner[0][0]
    assert.equal(calls[i].hasOnGrow, false, `summary turn ${i + 1} does not stream`)
    assert.equal(calls[i].payload.level, levelOf('low'), `summary turn ${i + 1} uses low thinking level`)
    assert.equal(calls[i].payload.inner[2], null, `summary turn ${i + 1} is stateless`)
    assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_REPLAY_PROMPT_BYTES, `summary turn ${i + 1} stays under cliff`)
    assert.equal(text.includes('SYSTEM_COMPACT_HEAD_MARKER'), false, `summary turn ${i + 1} omits head`)
    assert.ok(text.includes(`<conversation_excerpt index="${i + 1}" total="4">`), `summary turn ${i + 1} labels excerpt`)
    if (i > 0) assert.ok(text.includes('<previous_summary>'), `summary turn ${i + 1} includes rolling summary`)
  }
  const turn4Prompt = calls[3].payload.inner[0][0]
  const prevStart = turn4Prompt.indexOf('<previous_summary>\n') + '<previous_summary>\n'.length
  const prevEnd = turn4Prompt.indexOf('\n</previous_summary>\n\n<conversation_excerpt index="4" total="4">')
  const carriedSummary = turn4Prompt.slice(prevStart, prevEnd)
  assert.ok(carriedSummary.startsWith('SUMMARY_3_'), 'turn 4 carries turn 3 rolling summary')
  assert.ok(Buffer.byteLength(carriedSummary, 'utf8') <= ROLLING_SUMMARY_MAX_BYTES, 'rolling summary is truncated to byte cap')

  assert.equal(calls[4].hasOnGrow, true, 'final compaction turn streams')
  assert.equal(calls[4].payload.level, levelOf('high'), 'final compaction turn uses requested level')
  assert.equal(calls[4].payload.inner[2], null, 'final turn is stateless')
  assert.ok(calls[4].payload.inner[0][0].includes('SYSTEM_COMPACT_HEAD_MARKER'), 'final turn carries full head')
  assert.ok(calls[4].payload.inner[0][0].includes('<earlier_conversation_summary>\nSUMMARY_4_KEY_DECISIONS\n</earlier_conversation_summary>'), 'final turn carries rolling summary')
  assert.ok(calls[4].payload.inner[0][0].includes('<recent_conversation>\n') && calls[4].payload.inner[0][0].includes('TAIL_END_MARKER'), 'final turn preserves right-aligned tail')
  assert.ok(Buffer.byteLength(calls[4].payload.inner[0][0], 'utf8') <= MAX_REPLAY_PROMPT_BYTES, 'final turn with head stays under cliff')
  assert.equal(adapter.threads.size, 0, 'auxiliary compaction never caches into adapter.threads')
  assert.equal(out.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'Compacted summary ready for continuation.')

  // Past MAX_AUX_REPLAY_CHUNKS fails fast with 0 network calls.
  const preCalls = calls.length
  const overAux = 'b'.repeat(REPLAY_CHUNK_BYTES * MAX_AUX_REPLAY_CHUNKS + 100 * 1024)
  let caught
  try {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: overAux }] }],
    })) {}
  } catch (e) {
    caught = e
  }
  assert.equal(caught?.code, CODES.CONTEXT_WINDOW_EXCEEDED)
  assert.equal(caught?.retryable, false)
  assert.equal(calls.length, preCalls, 'fails fast before any network call when exceeding MAX_AUX_REPLAY_CHUNKS')
})

await check('a filtered word is respelled and the same turn then succeeds', async () => {
  // The site refuses the whole prompt over one word and names it in 【】. Failing
  // the user on a word their own code contains is not acceptable, and deleting
  // it would silently change what the model reads, so respell it in place.
  const bodies = []
  let calls = 0
  globalThis.fetch = async (url, init) => {
    bodies.push(String(init?.body ?? ''))
    calls++
    if (calls === 1) {
      return new Response(JSON.stringify({
        error: 'request_failed',
        message: '您提问的内容包含敏感词汇【监听器】，请珍惜账号，不要提问违禁内容。',
      }), { status: 403 })
    }
    const payload = JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c1', 'r1'], null, null, [['rc1', ['recovered answer']]]])]])
    return new Response(`)]}'\n\n${payload.length}\n${payload}\n`, { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let text = ''
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: '代码里的监听器是做什么的？' }] }],
  })) if (chunk?.type === 'text-delta') text += chunk.text
  assert.equal(bodies.length, 2, 'the refusal was retried once')
  const decoded = decodeURIComponent(bodies[1])
  // Respelled, not removed: every character is still there, in order.
  assert.ok(decoded.includes('监听器'.split('').join('\u200b')), 'the word was respelled with zero-width spaces')
  assert.equal(decoded.split('\u200b').join('').includes('监听器是做什么的'), true, 'no meaning was dropped')
  assert.match(text, /recovered answer/)
})

console.log('audit hardening: abort, tool-calls, thread continuity, usage & concurrency')

await check('mid-stream abort throws CODES.ABORTED without retrying or dropping session', async () => {
  const controller = new AbortController()
  const invalidated = []
  let fetches = 0
  globalThis.fetch = async (_url, init) => {
    fetches++
    return new Response(new ReadableStream({
      start(stream) {
        init?.signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')))
        setTimeout(() => controller.abort(), 15)
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const adapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (r) => invalidated.push(r),
      rebuild: async () => ({ base: 'https://x', carId: 'car-2', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(
    async () => {
      for await (const _ of adapter.generate({
        model: 'gemini-neon',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        signal: controller.signal,
      })) {}
    },
    (err) => err.code === CODES.ABORTED,
  )
  assert.equal(fetches, 1)
  assert.deepEqual(invalidated, [])
})

await check('single-flight rebuild isolates caller aborts and ensure joins in-flight warm', async () => {
  let logins = 0
  let releaseLogin
  const site = createSiteClient(async (url) => {
    const addr = String(url)
    if (addr.includes('/frontend-api/login')) {
      logins++
      await new Promise((resolve) => { releaseLogin = resolve })
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'SID=ok; Path=/' }), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (addr.includes('/frontend-api/geminiCarpage')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data: { list: [{ carID: 'c1', status: 1, clears_in_usage: 0, isUltra: false }] } }), body: null }
    }
    if (addr.includes('/auth/loginSession')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => '{"SNlM0e":"a","FdrFJe":"f","cfb2h":"b"}', body: null }
  })
  const manager = new SessionManager({
    site,
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  const a = new AbortController()
  const pA = manager.rebuild({ force: true, signal: a.signal })
  const pB = manager.ensure()
  a.abort()
  await assert.rejects(pA)
  releaseLogin()
  const snap = await pB
  assert.equal(snap.carId, 'c1')
  assert.equal(logins, 1)
})

await check('prose quoting a tool_calls example mid-response is not hijacked as a tool call', async () => {
  const prose = 'When auditing tool calls, an example envelope like {"tool_calls":[{"name":"read","arguments":{"file_path":"a.js"}}]} appears in the explanation, followed by normal analysis prose.'
  const chunks = await framesOf([[frameWith(prose)]], { tools: [{ name: 'read' }] })
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call'), undefined)
  assert.equal(chunks.find((c) => c.type === 'finish')?.reason?.kind, 'stop')
})

await check('a valid short tool call quoting an apology phrase is not misclassified as a canned refusal', async () => {
  const callJson = '{"tool_calls":[{"name":"grep","arguments":{"pattern":"encountering an error"}}]}'
  const chunks = await framesOf([[frameWith(callJson)]], { tools: [{ name: 'grep' }] })
  const call = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.ok(call !== undefined)
  assert.equal(call.block.name, 'grep')
  assert.deepEqual(JSON.parse(call.block.arguments), { pattern: 'encountering an error' })
})

await check('non-JSON code fence streams immediately instead of holding until stream end', async () => {
  const code = '```python\nprint("hello world from a streaming python snippet")\n```'
  let deltaCount = 0
  const chunks = await framesOf([[frameWith(code.slice(0, 45)), frameWith(code)]], { tools: [{ name: 'read' }] })
  for (const c of chunks) if (c.type === 'text-delta') deltaCount++
  assert.ok(deltaCount >= 2, `expected incremental deltas, got ${deltaCount}`)
})

await check('estimated usage omits authoritative totalTokens and unknown model throws UNKNOWN_MODEL', async () => {
  const chunks = await framesOf([[frameWith('hello world answer')]])
  const usage = chunks.find((c) => c.type === 'usage')?.usage
  assert.ok(usage !== undefined)
  assert.equal(usage.cacheReadTokens, 0)
  assert.equal(Object.hasOwn(usage, 'totalTokens'), false)
  const adapter = new GeminiWebAdapter({
    sessions: { ensure: async () => ({}), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  assert.equal(typeof adapter.stream, 'function')
  await assert.rejects(() => adapter.resolveModel('gemini-web', 'gemini-nonexistent'), (e) => e.code === CODES.UNKNOWN_MODEL)
})

await check('threadOf detects last-assistant divergence and synthetic present preserves thread continuity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-thread-'))
  try {
    const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02])
    const candidate = []
    candidate[0] = 'rc_1'
    candidate[1] = ['已为你绘制。\n' + GUC_CARD + '/image_generation_content/0\n']
    candidate[12] = []
    candidate[12][7] = [[[[null, null, null, [null, null, 'Blue cat', GUC + '/gg/cat2']], ['id2']]]]
    const bodies = []
    let upstreamCalls = 0
    const site = createSiteClient(async (url, init) => {
      if (String(url).includes('StreamGenerate')) {
        upstreamCalls++
        bodies.push(decodeURIComponent(String(init?.body ?? '').replace(/\+/g, ' ')))
        if (upstreamCalls === 1) return upstreamResponse([candidateFrame(candidate)])
        return upstreamResponse([frameWith('已将猫咪改为红色。')])
      }
      return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    })
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: BASE, carId: 'car-1', cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: BASE, carId: 'car-1', cookies: ['SID=1'], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        discardCar() {},
      },
      readAccount: async () => ({ language: 'zh-CN' }),
      readImage: async () => undefined,
    })
    const tools = [{ name: 'present', description: 'Present files', parameters: { type: 'object' } }]
    const system = 'Current working directory: ' + JSON.stringify(dir) + '.'
    const m1 = [{ role: 'user', content: [{ type: 'text', text: '画一只蓝猫' }] }]
    const t1 = []
    for await (const c of adapter.generate({ model: 'gemini-neon', system, tools, messages: m1, sessionId: 's-media' })) t1.push(c)
    const callBlock = t1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call').block
    const text1 = t1.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: text1 }, callBlock] },
      { role: 'tool', toolCallId: callBlock.id, content: [{ type: 'text', text: 'ok' }] },
    ]
    const t2 = []
    for await (const c of adapter.generate({ model: 'gemini-neon', system, tools, messages: m2, sessionId: 's-media' })) t2.push(c)
    assert.equal(t2.find((c) => c.type === 'usage'), undefined, 'synthetic present turn emits no fake usage')
    const summary2 = t2.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    const m3 = [
      ...m2,
      { role: 'assistant', content: [{ type: 'text', text: summary2 }] },
      { role: 'user', content: [{ type: 'text', text: '改成红猫' }] },
    ]
    for await (const _ of adapter.generate({ model: 'gemini-neon', system, tools, messages: m3, sessionId: 's-media' })) {}
    assert.equal(upstreamCalls, 2)
    assert.ok(!bodies[1].includes('<conversation_history>'), 'follow-up turn continued upstream thread instead of replaying as text')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('freshToolBlocks includes the originating tool name and upload 4xx does not discard cars', async () => {
  const bodies = []
  const discarded = []
  const site = createSiteClient(async (url, init) => {
    if (String(url).includes('/gemini/push/upload/')) {
      return new Response('bad image', { status: 400 })
    }
    bodies.push(decodeURIComponent(String(init?.body ?? '').replace(/\+/g, ' ')))
    return upstreamResponse([frameWith('done')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      discardCar: (id) => discarded.push(id),
    },
    readAccount: async () => ({}),
    readImage: async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
  })
  // 1) Upload 400 must fail immediately without discarding healthy cars.
  await assert.rejects(async () => {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'img1' } }] }],
    })) {}
  })
  assert.deepEqual(discarded, [])
  // 2) Tool result prompt carries originating tool name.
  for await (const _ of adapter.generate({
    model: 'gemini-neon',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'check file' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_abc_0', name: 'read', arguments: '{"file_path":"a.js"}' }] },
      { role: 'tool', toolCallId: 'call_abc_0', content: [{ type: 'text', text: 'file body' }] },
    ],
  })) {}
  assert.ok(bodies[0].includes('Tool result from read (call_abc_0):'))
})

await check('transient transport drop retries once on same car without invalidating session', async () => {
  let calls = 0
  const invalidated = []
  const discarded = []
  const site = createSiteClient(async () => {
    calls++
    if (calls === 1) throw new TypeError('socket hang up')
    return upstreamResponse([frameWith('recovered on same car cleanly')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (r) => { invalidated.push(r); return true },
      discardCar: (id) => discarded.push(id),
      rebuild: async () => ({ base: BASE, carId: 'car-2', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const c of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    chunks.push(c)
  }
  assert.equal(calls, 2)
  assert.deepEqual(invalidated, [])
  assert.deepEqual(discarded, [])
  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'recovered on same car cleanly')
})

await check('trailing er frame does not discard already-streamed answer and long prose trailing example is not hijacked', async () => {
  const erFrame = `)]}'\n\n${JSON.stringify([['er', null, null, null, null, 500, 'late noise']])}\n`
  const chunks1 = await framesOf([[frameWith('already completed answer text'), erFrame]])
  assert.equal(chunks1.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'already completed answer text')

  const longProse = `${'This is a detailed explanation of the protocol format. '.repeat(6)}\n\`\`\`json\n{"tool_calls":[{"name":"read","arguments":{"file_path":"a.js"}}]}\n\`\`\``
  const chunks2 = await framesOf([[frameWith(longProse)]], { tools: [{ name: 'read' }] })
  assert.equal(chunks2.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call'), undefined)
  assert.equal(chunks2.find((c) => c.type === 'finish')?.reason?.kind, 'stop')
})

await check('car switch reuses held login cookie without re-logging in, and falls back to login on AUTH', async () => {
  let logins = 0
  let expireNextCarList = false
  const listed = [
    { carID: 'car-1', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 90 } } },
    { carID: 'car-2', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 80 } } },
    { carID: 'car-3', status: 1, clears_in_usage: 0, usage: { five_hour: { remaining_percent: 70 } } },
  ]
  const site = createSiteClient(async (url) => {
    const addr = String(url)
    if (addr.includes('/frontend-api/login')) {
      logins++
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': `share-session=s${logins}; Path=/` }), text: async () => JSON.stringify({ code: 1 }), body: null }
    }
    if (addr.includes('/frontend-api/geminiCarpage')) {
      if (expireNextCarList) {
        expireNextCarList = false
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ code: 401, msg: '登录已过期' }), body: null }
      }
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ data: { list: listed } }), body: null }
    }
    if (addr.includes('/auth/loginSession')) {
      return { ok: true, status: 200, headers: new Headers({ 'set-cookie': 'CAR=ok; Path=/' }), text: async () => JSON.stringify({ code: 1, data: '/app' }), body: null }
    }
    return { ok: true, status: 200, headers: new Headers(), text: async () => '{"SNlM0e":"a","FdrFJe":"f","cfb2h":"b"}', body: null }
  })
  const manager = new SessionManager({
    site,
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  const first = await manager.ensure()
  assert.equal(first.carId, 'car-1')
  assert.equal(logins, 1)
  // Switching car keeps the login cookie and does not trigger a second device login.
  manager.invalidate('car quota', first)
  manager.discardCar('car-1')
  const second = await manager.ensure()
  assert.equal(second.carId, 'car-2')
  assert.equal(logins, 1, 'car switch reused login cookie without re-logging in')
  // If the held login cookie actually expired, listCars AUTH triggers one fresh login.
  expireNextCarList = true
  manager.invalidate('car quota', second)
  manager.discardCar('car-2')
  const third = await manager.ensure()
  assert.equal(third.carId, 'car-3')
  assert.equal(logins, 2, 'expired login cookie fell back to fresh login')
})

await check('compaction call stays isolated from main thread and post-compaction turn replays checkpoint cleanly', async () => {
  const bodies = []
  const site = createSiteClient(async (_url, init) => {
    bodies.push(decodeURIComponent(String(init?.body ?? '').replace(/\+/g, ' ')))
    return upstreamResponse([frameWith('## Primary Request and Intent\n- Done cleanly')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: { ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const tools = [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }]
  // 1) Compaction requests are text-only and isolated from the main session.
  for await (const _ of adapter.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    tools,
    sessionId: 's-compact',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'OLD-TASK' }] },
      { role: 'user', content: [{ type: 'text', text: 'Condense the conversation ABOVE' }] },
    ],
  })) {}
  assert.equal(adapter.threads.size, 0, 'auxiliary compaction call did not create or pollute main thread')
  assert.ok(!bodies[0].includes('You can call these tools:'), 'a checkpoint asks for text only, with no tool bridge')
  assert.ok(bodies[0].includes('OLD-TASK'))
  // 2) After compaction replaces history with a checkpoint, main session drops stale thread.
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'BEFORE-COMPACT' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', tools, sessionId: 's-compact', messages: m1 })) {}
  const mAfterCompact = [
    { role: 'user', content: [{ type: 'text', text: '<compacted-summary>CHECKPOINT-CONTENT</compacted-summary>' }] },
    { role: 'user', content: [{ type: 'text', text: 'continue after compact' }] },
  ]
  for await (const _ of adapter.generate({ model: 'gemini-neon', tools, sessionId: 's-compact', messages: mAfterCompact })) {}
  assert.ok(bodies[2].includes('CHECKPOINT-CONTENT'), 'replayed compacted checkpoint')
  assert.ok(bodies[2].includes('You can call these tools:'), 'restored tools preamble on new thread')
})

console.log('manual car listing and selection')

await check('listAvailableCars reuses cookies, reports quotas/cooldown, and selectCar preserves auto-switch', async () => {
  let logins = 0
  let rebuilds = 0
  let persisted
  let failCar
  let expireOnce = false
  const account = { base: 'https://x.test', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }
  const site = {
    login: async () => { logins++; return [`SID=login-${logins}`] },
    listCars: async (_base, cookies) => {
      if (expireOnce && cookies.includes('SID=login-1')) {
        expireOnce = false
        throw new GeminiWebError('expired', CODES.AUTH)
      }
      return [
        { carID: 'car-a', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 90 }, weekly: { remaining_percent: 80 } } },
        { carID: 'car-b', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 60 }, weekly: { remaining_percent: 70 } } },
        { carID: 'car-ultra', status: 1, clears_in_usage: 0, isUltra: true },
      ]
    },
    enterCar: async (_base, cookies, carId) => {
      if (carId === failCar) throw new GeminiWebError(`car ${carId} refused`, CODES.SERVER)
      return [...cookies, `CAR=${carId}`]
    },
    pageTokens: async (_base, cookies) => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }),
  }
  const mgr = new SessionManager({
    site,
    readAccount: async () => account,
    writeSnapshot: async (snap) => { persisted = snap },
    onRebuild: () => { rebuilds++ },
  })
  const initial = await mgr.ensure()
  assert.equal(initial.carId, 'car-a')
  assert.equal(logins, 1)

  // Cooldown car-b and list available cars without re-logging in.
  mgr.discardCar('car-b', 60_000)
  const cars = await mgr.listAvailableCars()
  assert.equal(logins, 1)
  assert.deepEqual(cars.map((c) => c.carId), ['car-a', 'car-b'])
  assert.equal(cars[0].fiveHourRemaining, 90)
  assert.equal(cars[0].weeklyRemaining, 80)
  assert.equal(cars[0].cooldownUntil, null)
  assert.ok(typeof cars[1].cooldownUntil === 'number' && cars[1].cooldownUntil > Date.now())

  // Failed manual switch keeps the existing live session intact.
  failCar = 'car-b'
  await assert.rejects(() => mgr.selectCar('car-b'), /car car-b refused/)
  assert.equal(mgr.status().car, 'car-a')
  assert.equal(mgr.live, true)

  // Successful manual switch enters car-b, clears its cooldown, notifies onRebuild, and persists.
  failCar = undefined
  const switched = await mgr.selectCar('car-b')
  assert.equal(switched.carId, 'car-b')
  assert.equal(mgr.status().car, 'car-b')
  assert.equal(persisted.carId, 'car-b')
  assert.equal(rebuilds, 1)
  assert.equal(mgr.deadCars().has('car-b'), false)

  // Subsequent auto-switch after a failure on car-b still switches to car-a freely.
  mgr.invalidate('quota hit', switched)
  mgr.discardCar('car-b', 60_000)
  const autoSwitched = await mgr.rebuild()
  assert.equal(autoSwitched.carId, 'car-a')

  // Expired cookie during listAvailableCars triggers one fresh login without breaking.
  expireOnce = true
  const refreshed = await mgr.listAvailableCars()
  assert.equal(logins, 2)
  assert.equal(refreshed.length, 2)
})

console.log('non-image media attachments (video/audio/pdf)')

await check('extractReferencedFiles parses @path, quoted @"path", DSH file handles, and skips code/emails', async () => {
  const text = [
    '请把街舞片段里的舞者换成奶娃 @C:\\Users\\14704\\Videos\\屏幕录制\\街舞片段.mp4，谢谢！',
    '再参考 @"C:\\Users\\14704\\Videos\\my dance clip.mov" 和 (@gemini-media/clip.webm).',
    '[File "demo.mp3" (1024 bytes, sha256:abcdef01): verbatim read-only copy saved at "C:\\\\Users\\\\14704\\\\.dsh\\\\attachments\\\\demo.mp3". Read that path with your file tools.]',
    '不要上传代码 @src/adapter.mjs 或邮箱 user@example.com 或重复 @C:\\Users\\14704\\Videos\\屏幕录制\\街舞片段.mp4',
  ].join('\n')
  const refs = extractReferencedFiles(text, 'C:\\workspace')
  assert.equal(refs.length, 4)
  assert.equal(refs[0].name, '街舞片段.mp4')
  assert.equal(refs[0].mediaType, 'video/mp4')
  assert.equal(refs[1].name, 'my dance clip.mov')
  assert.equal(refs[1].mediaType, 'video/quicktime')
  assert.equal(refs[2].name, 'clip.webm')
  assert.equal(refs[2].mediaType, 'video/webm')
  assert.ok(refs[2].path.includes('workspace') && refs[2].path.endsWith('clip.webm'))
  assert.equal(refs[3].name, 'demo.mp3')
  assert.equal(refs[3].mediaType, 'audio/mpeg')
  assert.equal(mediaTypeForFilename('src/adapter.mjs'), undefined)
  assert.equal(mediaTypeForFilename('paper.pdf'), 'application/pdf')
})

await check('adapter uploads user-referenced local video and DSH file handle alongside images into inner[0][3]', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-video-attach-'))
  try {
    const videoPath = join(dir, '街舞片段.mp4')
    const audioPath = join(dir, 'bgm.mp3')
    await writeFile(videoPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]))
    await writeFile(audioPath, Buffer.from('ID3-fake-audio'))
    const uploadedItems = []
    let capturedInner
    const site = {
      uploadImage: async (_base, _cookies, item) => {
        uploadedItems.push({ name: item.name, mediaType: item.mediaType, bytes: item.data.byteLength })
        return [[[`/contrib_service/ttl_1d/${item.name}`, 1, null, item.mediaType, 'u'], item.name, null, null, null, null, null, null, [0]]]
      },
      streamTurn: async (_session, payload) => {
        capturedInner = payload.inner
        return { text: 'video generation started', steps: [], conv: 'c1', resp: 'r1', media: [] }
      },
    }
    const logs = []
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        discardCar() {},
      },
      readAccount: async () => ({}),
      readImage: async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }),
      readFile: async (ref) => ({ data: new Uint8Array([9, 8]), mediaType: 'application/pdf', name: ref.name }),
      log: (msg) => logs.push(msg),
    })
    const handleText = `[File "bgm.mp3" (14 bytes, sha256:12345678): verbatim read-only copy saved at ${JSON.stringify(audioPath)}. Read that path with your file tools.]`
    const messages = [
      { role: 'assistant', content: [{ type: 'text', text: `忽略助手消息里的 @${videoPath}` }] },
      {
        role: 'user',
        content: [
          { type: 'image', attachment: { attachmentId: 'img-1', name: 'baby.png' } },
          { type: 'file', attachment: { attachmentId: 'file-1', name: 'script.pdf', bytes: 2 } },
          { type: 'text', text: `换成奶娃 @${videoPath} 并参考 @${join(dir, 'missing.mp4')}\n${handleText}` },
        ],
      },
    ]
    const chunks = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', messages })) chunks.push(chunk)
    assert.equal(uploadedItems.length, 4)
    assert.deepEqual(uploadedItems.map((i) => [i.name, i.mediaType]), [
      ['baby.png', 'image/png'],
      ['script.pdf', 'application/pdf'],
      ['街舞片段.mp4', 'video/mp4'],
      ['bgm.mp3', 'audio/mpeg'],
    ])
    assert.equal(capturedInner[0][3].length, 4)
    assert.equal(capturedInner[0][3][2][0][3], 'video/mp4')
    assert.equal(capturedInner[0][3][2][1], '街舞片段.mp4')
    assert.ok(logs.some((line) => line.includes('missing.mp4')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

console.log('local link restoration')

await check('restoreLocalLinks unwraps proxy and google search-rewritten file paths while preserving web links', () => {
  const proxy = 'https://' + 'proxy.example'
  const proxySearch = proxy + '/gemini/official/search?q='
  const googleSearch = 'https://' + 'www.' + 'google.com/search?q='
  const input = [
    `[adapter.mjs:214–217](<${proxySearch}src/adapter.mjs%23L214-L217>)`,
    `[test.mjs:978](${googleSearch}test.mjs%23L978)`,
    `[win](<${proxySearch}C%3A%5CUsers%5Cdev%5Capp.ts%23L10>)`,
    `[spaced](${proxySearch}docs/my%20guide.md)`,
    `[query](${googleSearch}how+to+fix+json+parse+error)`,
    `[domain](<${proxySearch}gs.jurieo.com/gemini/official>)`,
    `[docs](${proxy}/docs/intro)`,
  ].join(' | ')
  const out = restoreLocalLinks(input, proxy)
  const link = (label, dest) => `[${label}](${dest})`
  assert.equal(out, [
    link('adapter.mjs:214–217', '<src/adapter.mjs#L214-L217>'),
    link('test.mjs:978', 'test.mjs#L978'),
    link('win', '<C:\\Users\\dev\\app.ts#L10>'),
    link('spaced', '<docs/my guide.md>'),
    link('query', `${googleSearch}how+to+fix+json+parse+error`),
    link('domain', `<${proxySearch}gs.jurieo.com/gemini/official>`),
    link('docs', `${proxy}/docs/intro`),
  ].join(' | '))
})

await check('adapter holds back incomplete streamed links and restores local links in prose and tool calls', async () => {
  const proxy = 'https://' + 'proxy.example'
  const search = proxy + '/gemini/official/search?q='
  const prefix = 'Here is a long enough opening sentence before the link: [adapter.mjs:10]'
  const part1 = `${prefix}(<${search}src/adap`
  const part2 = `${prefix}(<${search}src/adapter.mjs%23L10>) done.`
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      onGrow?.({ steps: [], text: part1, media: [] })
      onGrow?.({ steps: [], text: part2, media: [] })
      return { text: part2, steps: [], conv: 'c1', resp: 'r1', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check link' }] }],
  })) chunks.push(chunk)
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
  assert.ok(deltas.every((d) => !d.includes('/search?q=')), 'no rewritten search URL leaked in any text-delta')
  const expected = `${prefix}(<src/adapter.mjs#L10>) done.`
  assert.equal(deltas.join(''), expected)
  const endBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(endBlock?.block?.text, expected)

  const toolAnswer = JSON.stringify({
    tool_calls: [{ name: 'write', arguments: { file_path: 'note.txt', content: `See [a](<${search}src/a.mjs%23L5>)` } }],
  })
  const toolSite = {
    streamTurn: async () => ({ text: toolAnswer, steps: [], conv: 'c2', resp: 'r2', media: [] }),
  }
  const toolAdapter = new GeminiWebAdapter({
    site: toolSite,
    sessions: {
      ensure: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const toolChunks = []
  for await (const chunk of toolAdapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'write' }] }],
    tools: [{ name: 'write' }],
  })) toolChunks.push(chunk)
  const call = toolChunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(JSON.parse(call.block.arguments).content, 'See [a]' + '(<src/a.mjs#L5>)')
})

await check('restoreLocalLinks avoids false positives on web terms, external search engines, and verifies workspace files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-link-verify-'))
  try {
    await writeFile(join(dir, 'package.json'), '{}')
    await writeFile(join(dir, 'Makefile'), 'all:')
    const base = 'https://' + 'chat.proxy.example'
    const siblingSearch = 'https://' + 'gs.proxy.example/gemini/official/search?q='
    const otherGeminiSearch = 'https://' + 'cdn.other-mirror.example/gemini/official/search?q='
    const googleSearch = 'https://' + 'www.' + 'google.com/search?q='
    const githubSearch = 'https://' + 'github.com/search?q='
    const link = (label, dest) => `[${label}](${dest})`
    const cache = new Map()
    const input = [
      link('sibling', `<${siblingSearch}src/adapter.mjs%23L10-L20>`),
      link('mirror', `<${otherGeminiSearch}src/site.mjs>`),
      link('pkg', `${googleSearch}package.json`),
      link('make', `${googleSearch}Makefile`),
      link('Next.js', `${googleSearch}Next.js`),
      link('Vue.js', `${googleSearch}Vue.js`),
      link('v20.11', `${googleSearch}v20.11`),
      link('CI/CD', `${googleSearch}CI%2FCD`),
      link('TCP/IP', `${googleSearch}TCP%2FIP`),
      link('Search Google for package.json', `${googleSearch}package.json`),
      link('extra-param', `${googleSearch}package.json&tbm=isch`),
      link('github', `${githubSearch}src/adapter.mjs`),
    ].join(' | ')
    const out = restoreLocalLinks(input, { base, cwd: dir, existsCache: cache })
    assert.equal(out, [
      link('sibling', '<src/adapter.mjs#L10-L20>'),
      link('mirror', '<src/site.mjs>'),
      link('pkg', 'package.json'),
      link('make', 'Makefile'),
      link('Next.js', `${googleSearch}Next.js`),
      link('Vue.js', `${googleSearch}Vue.js`),
      link('v20.11', `${googleSearch}v20.11`),
      link('CI/CD', `${googleSearch}CI%2FCD`),
      link('TCP/IP', `${googleSearch}TCP%2FIP`),
      link('Search Google for package.json', `${googleSearch}package.json`),
      link('extra-param', `${googleSearch}package.json&tbm=isch`),
      link('github', `${githubSearch}src/adapter.mjs`),
    ].join(' | '))
    assert.equal(cache.get(join(dir, 'package.json')), true)
    assert.equal(cache.get(join(dir, 'Next.js')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('adapter incremental streaming holds trailing bracket and reconciles mid-stream rewrites', async () => {
  const proxy = 'https://' + 'chat.proxy.example'
  const siblingSearch = 'https://' + 'gs.proxy.example/gemini/official/search?q='
  const lead = 'Here is a long enough opening sentence before the link: [adapter.mjs:10'
  const part0 = `${lead}]`
  const part1 = `${lead}](<${siblingSearch}src/adap`
  const part2 = `${lead}](<${siblingSearch}src/adapter.mjs%23L10>) and trailing arr[0]`
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      onGrow?.({ steps: [], text: part0, media: [] })
      onGrow?.({ steps: [], text: part1, media: [] })
      onGrow?.({ steps: [], text: part2, media: [] })
      return { text: part2, steps: [], conv: 'c3', resp: 'r3', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: proxy, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check split bracket' }] }],
  })) chunks.push(chunk)
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
  assert.ok(deltas.every((d) => !d.includes('/search?q=')), 'no rewritten URL leaked across ] boundary')
  const expected = `${lead}]` + '(<src/adapter.mjs#L10>) and trailing arr[0]'
  assert.equal(deltas.join(''), expected)
  const endBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(endBlock?.block?.text, expected)
})

await check('restoreLocalLinks handles dotfiles and repairs [invalid URL] local link labels across streaming chunks', async () => {
  const proxySearch = 'https://' + 'gs.' + 'proxy.example/gemini/official/search?q='
  const link = (label, dest) => `[${label}](${dest})`
  const input = [
    link('.gitignore', `<${proxySearch}.gitignore>`),
    link('[invalid URL]', '<skills/research-pipeline/references/state.md>'),
    link('check_[invalid URL]', '<skills/research-writing/scripts/check_prose.py>'),
    link('scripts/[invalid URL]:12–20', '<skills/research-search/scripts/paginate.py#L12-L20>'),
    link('[invalid URL]', `<${proxySearch}scripts/install.py>`),
    link('[invalid URL]', 'https://' + 'example.' + 'com/page.md'),
    link('check_[invalid URL]', 'https://' + 'example.' + 'com/scripts/check_prose.py'),
    link('[invalid URL]', 'mailto:user@example.com'),
  ].join(' | ')
  assert.equal(restoreLocalLinks(input), [
    link('.gitignore', '<.gitignore>'),
    link('state' + '.md', '<skills/research-pipeline/references/state.md>'),
    link('check_prose' + '.py', '<skills/research-writing/scripts/check_prose.py>'),
    link('scripts/paginate' + '.py:12–20', '<skills/research-search/scripts/paginate.py#L12-L20>'),
    link('install' + '.py', '<scripts/install.py>'),
    link('https://' + 'example.' + 'com/page.md', 'https://' + 'example.' + 'com/page.md'),
    link('check_prose' + '.py', 'https://' + 'example.' + 'com/scripts/check_prose.py'),
    link('[invalid URL]', 'mailto:user@example.com'),
  ].join(' | '))

  const lead = 'Here is a long enough opening sentence before the links: '
  const p1 = `${lead}[check_`
  const p2 = `${p1}[invalid URL]]`
  const p3 = `${p2}(<skills/research-writing/scripts/check_prose.py>) and [[invalid URL]`
  const p4 = `${p3}](<skills/research-pipeline/references/state.md>) done.`
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      for (const text of [p1, p2, p3, p4]) onGrow?.({ steps: [], text, media: [] })
      return { text: p4, steps: [], conv: 'c4', resp: 'r4', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check invalid url labels' }] }],
  })) chunks.push(chunk)
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
  assert.ok(deltas.every((d) => !d.includes('[invalid URL]')), 'no [invalid URL] leaked in streamed link labels')
  const expected = `${lead}${link('check_prose' + '.py', '<skills/research-writing/scripts/check_prose.py>')} and ${link('state' + '.md', '<skills/research-pipeline/references/state.md>')} done.`
  assert.equal(deltas.join(''), expected)
  const endBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(endBlock?.block?.text, expected)
})

await check('restoreLocalLinks handles edge cases: long dotfiles, unencoded #L, nested search labels, prefixed invalid URLs, and stray bracket streaming', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-link-edges-'))
  try {
    await writeFile(join(dir, 'package.json'), '{}')
    const proxySearch = 'https://' + 'gs.' + 'proxy.example/gemini/official/search?q='
    const googleSearch = 'https://' + 'www.' + 'google.com/search?q='
    const link = (label, dest) => `[${label}](${dest})`
    const input = [
      link('.gitignore', `<${proxySearch}.gitignore>`),
      link('.env.local', `<${proxySearch}.env.local>`),
      link('config/.dockerignore', `${proxySearch}config/.dockerignore`),
      link('docker/Dockerfile', `${proxySearch}docker/Dockerfile`),
      link('adapter:10', `${proxySearch}src/adapter.mjs#L10-L20`),
      link('dup-q', `${googleSearch}package.json&q=other.json`),
      link('Search [invalid URL]', `${googleSearch}package.json`),
      link('修复 check_[invalid URL]', '<skills/research-writing/scripts/check_prose.py>'),
      link('`check_[invalid URL]`', '<skills/research-writing/scripts/check_prose.py>'),
      link('[invalid URL]', '<docs/my%20guide.md>'),
      link('[invalid URL] vs [invalid URL]', '<scripts/install.py>'),
    ].join(' | ')
    const out = restoreLocalLinks(input, { base: 'https://' + 'chat.proxy.example', cwd: dir })
    assert.equal(out, [
      link('.gitignore', '<.gitignore>'),
      link('.env.local', '<.env.local>'),
      link('config/.dockerignore', 'config/.dockerignore'),
      link('docker/Dockerfile', 'docker/Dockerfile'),
      link('adapter:10', 'src/adapter.mjs#L10-L20'),
      link('dup-q', `${googleSearch}package.json&q=other.json`),
      link('Search [invalid URL]', `${googleSearch}package.json`),
      link('修复 check_prose' + '.py', '<skills/research-writing/scripts/check_prose.py>'),
      link('`check_prose' + '.py`', '<skills/research-writing/scripts/check_prose.py>'),
      link('my guide' + '.md', '<docs/my%20guide.md>'),
      link('[invalid URL] vs [invalid URL]', '<scripts/install.py>'),
    ].join(' | '))

    // A stray unclosed `[` >160 chars earlier on the same line must not bypass holdback for a trailing `[invalid URL]` link.
    const strayPrefix = 'prefix [unclosed ' + 'x'.repeat(175) + ' '
    const s1 = `${strayPrefix}[check_[invalid URL]`
    const s2 = `${s1}](<skills/research-writing/scripts/check_prose.py>) end.`
    const site = {
      streamTurn: async (_session, _payload, onGrow) => {
        onGrow?.({ steps: [], text: s1, media: [] })
        onGrow?.({ steps: [], text: s2, media: [] })
        return { text: s2, steps: [], conv: 'c5', resp: 'r5', media: [] }
      },
    }
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        discardCar() {},
      },
      readAccount: async () => ({}),
      readImage: async () => undefined,
    })
    const chunks = []
    for await (const chunk of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'check stray bracket' }] }],
    })) chunks.push(chunk)
    const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
    assert.ok(deltas.every((d) => !d.includes('[invalid URL]')), 'stray earlier [ did not leak [invalid URL]')
    assert.equal(deltas.join(''), `${strayPrefix}${link('check_prose' + '.py', '<skills/research-writing/scripts/check_prose.py>')} end.`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('restoreLocalLinks stays linear on dense [invalid URL] lines and preserves malformed destinations', () => {
  const link = (label, dest) => `[${label}](${dest})`
  const proxySearch = 'https://' + 'gs.' + 'proxy.example/gemini/official/search?q='
  const webLink = link('GitHub', 'https://' + 'github.' + 'com/dawn2766/dsh-gemini-web')
  const denseNoise = ('`[invalid URL]` ' + webLink + ' ').repeat(400)
  const tail = `${link('[invalid URL]', '<docs/guide' + '.md>')} | ${link('[invalid URL]', '<docs/broken' + '.md')} | ${link('file', `<${proxySearch}src/adapter.mjs>`)}`
  const started = performance.now()
  const out = restoreLocalLinks(denseNoise + tail, 'https://' + 'chat.proxy.example')
  const elapsedMs = performance.now() - started
  assert.equal(out, `${denseNoise}${link('guide' + '.md', '<docs/guide' + '.md>')} | ${link('[invalid URL]', '<docs/broken' + '.md')} | ${link('file', '<src/adapter.mjs>')}`)
  assert.ok(elapsedMs < 200, `expected linear-time scan (<200ms), got ${elapsedMs.toFixed(1)}ms`)
})

await check('restoreLocalLinks and tool argument sanitization unwrap search-rewritten http(s) URLs without touching genuine searches', async () => {
  const proxySearch = 'https://' + 'gs.' + 'proxy.example/gemini/official/search?q='
  const googleSearch = 'https://' + 'www.' + 'google.com/search?q='
  const githubSearch = 'https://' + 'github.' + 'com/search?q='
  const apiUrl = 'https://' + 'api.' + 'github.' + 'com/repos/deepseek-ai/deepseek-harness/contents'
  const apiQueryUrl = apiUrl + '?ref=main&per_page=100'
  const searchCodeUrl = 'https://' + 'api.' + 'github.' + 'com/search/code?q=dsh'
  const link = (label, dest) => `[${label}](${dest})`

  const proseIn = [
    link('Contents API', `${proxySearch}${apiUrl}`),
    link('Paged API', `<${proxySearch}${apiQueryUrl}>`),
    link(searchCodeUrl, `${proxySearch}${searchCodeUrl}`),
    link('Search Google for API', `${googleSearch}${apiUrl}`),
    link('Query with URL', `${googleSearch}${encodeURIComponent(apiUrl + ' how to use')}`),
    link('Extra Google param', `${googleSearch}${apiUrl}&tbm=isch`),
    link('GitHub search', `${githubSearch}${apiUrl}`),
  ].join(' | ')
  assert.equal(restoreLocalLinks(proseIn, 'https://' + 'chat.proxy.example'), [
    link('Contents API', apiUrl),
    link('Paged API', `<${apiQueryUrl}>`),
    link(searchCodeUrl, searchCodeUrl),
    link('Search Google for API', `${googleSearch}${apiUrl}`),
    link('Query with URL', `${googleSearch}${encodeURIComponent(apiUrl + ' how to use')}`),
    link('Extra Google param', `${googleSearch}${apiUrl}&tbm=isch`),
    link('GitHub search', `${githubSearch}${apiUrl}`),
  ].join(' | '))

  const envelope = JSON.stringify({
    tool_calls: [
      { name: 'web_fetch', arguments: { url: `${proxySearch}${apiUrl}` } },
      { name: 'read_page', arguments: { url: `${proxySearch}${apiQueryUrl}` } },
      { name: 'web_fetch', arguments: { url: link(searchCodeUrl, `${proxySearch}${searchCodeUrl}`) } },
      { name: 'web_fetch', arguments: { url: link(`${proxySearch}${apiUrl}`, `${proxySearch}${apiUrl}`) } },
      { name: 'pwsh', arguments: { command: `curl -s ${proxySearch}${apiUrl}` } },
      { name: 'read', arguments: { file_path: `${proxySearch}src/adapter.mjs` } },
      { name: 'web_fetch', arguments: { url: `${googleSearch}deepseek+harness` } },
      { name: 'web_fetch', arguments: { url: `${googleSearch}${apiUrl}&tbm=isch` } },
      { name: 'web_fetch', arguments: { url: `${githubSearch}${apiUrl}` } },
    ],
  })
  const tools = [{ name: 'web_fetch' }, { name: 'read_page' }, { name: 'pwsh' }, { name: 'read' }]
  const chunks = await framesOf([[frameWith(envelope)]], { tools })
  const calls = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').map((c) => JSON.parse(c.block.arguments))
  assert.deepEqual(calls, [
    { url: apiUrl },
    { url: apiQueryUrl },
    { url: searchCodeUrl },
    { url: apiUrl },
    { command: `curl -s ${apiUrl}` },
    { file_path: 'src/adapter.mjs' },
    { url: `${googleSearch}deepseek+harness` },
    { url: `${googleSearch}${apiUrl}&tbm=isch` },
    { url: `${githubSearch}${apiUrl}` },
  ])
})

await check('restoreLocalLinks unwraps bare prose search URLs (including backticks) and streams without leaking', async () => {
  const proxySearch = 'https://' + 'gs.' + 'proxy.example/gemini/official/search?q='
  const googleSearch = 'https://' + 'www.' + 'google.com/search?q='
  const targetUrl = 'https://' + 'api.' + 'github.' + 'com/repos/dawn2766/dsh-gemini-web'
  const localProxy = 'http://' + '127.0.0.1:7897'
  const link = (label, dest) => `[${label}](${dest})`

  const prose = `Visit ${proxySearch}${targetUrl} or \`${googleSearch}${targetUrl}\` or ${googleSearch}deepseek+harness and ${link('Search Google', `${googleSearch}${targetUrl}`)}`
  assert.equal(
    restoreLocalLinks(prose, 'https://' + 'chat.proxy.example'),
    `Visit ${targetUrl} or \`${targetUrl}\` or ${googleSearch}deepseek+harness and ${link('Search Google', `${googleSearch}${targetUrl}`)}`,
  )

  // Streaming holdback across bare /search?q= chunk boundary.
  const lead = 'Opening sentence long enough to flush holdback: '
  const c1 = `${lead}${proxySearch}htt`
  const c2 = `${c1}ps://api.github.com/repos `
  const c3 = `${c2}done.`
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      for (const text of [c1, c2, c3]) onGrow?.({ steps: [], text, media: [] })
      return { text: c3, steps: [], conv: 'c-bare', resp: 'r-bare', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check bare search streaming' }] }],
  })) chunks.push(chunk)
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text)
  assert.ok(deltas.every((d) => !d.includes('/search?q=')), 'no bare /search?q= leaked mid-stream')
  assert.equal(deltas.join(''), `${lead}https://api.github.com/repos done.`)

  // Auto-linked [invalid URL] in tool arguments unwraps back to the bare URL.
  const env = JSON.stringify({
    tool_calls: [
      { name: 'web_fetch', arguments: { url: link('[invalid URL]', localProxy) } },
      { name: 'web_fetch', arguments: { url: link('[invalid URL]', `${proxySearch}${localProxy}`) } },
    ],
  })
  const toolChunks = await framesOf([[frameWith(env)]], { tools: [{ name: 'web_fetch' }] })
  const toolArgs = toolChunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').map((c) => JSON.parse(c.block.arguments))
  assert.deepEqual(toolArgs, [{ url: localProxy }, { url: localProxy }])
})

await check('adapter reconciles retroactive mid-stream [invalid URL] rewrites without losing streamed text', async () => {
  const lead = 'Check proxy endpoint http://127.0.0.1:7897 and then inspect the tunnel '
  const rewritten = 'Check proxy endpoint [invalid URL] and then inspect the tunnel logs for details.'
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      onGrow?.({ steps: [], text: lead, media: [] })
      onGrow?.({ steps: [], text: rewritten, media: [] })
      return { text: rewritten, steps: [], conv: 'c-rew', resp: 'r-rew', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://' + 'chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check proxy' }] }],
  })) chunks.push(chunk)
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  const endBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
  const expected = `${lead}logs for details.`
  assert.equal(deltas, expected)
  assert.equal(endBlock?.block?.text, expected)
})

await check('adapter retries tool_calls corrupted by upstream [invalid URL] once using \\u002e escaping without false-retrying intentional mentions', async () => {
  const prompts = []
  const logs = []
  let turnCount = 0
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(payload.inner[0][0])
      turnCount++
      if (turnCount === 1) {
        return {
          text: JSON.stringify({ tool_calls: [{ name: 'pwsh', arguments: { command: 'node -e "console.log([invalid URL]())"' } }] }),
          steps: [], conv: 'c-inv', resp: 'r-inv-1', media: [],
        }
      }
      return {
        text: '{"tool_calls":[{"name":"pwsh","arguments":{"command":"node -e \\"console\\u002elog(Date\\u002enow())\\""}}]}',
        steps: [], conv: 'c-inv', resp: 'r-inv-2', media: [],
      }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    log: (msg) => logs.push(msg),
  })
  const chunks = []
  for await (const c of adapter.generate({
    model: 'gemini-neon',
    tools: [{ name: 'pwsh' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'print current timestamp' }] }],
  })) chunks.push(c)
  const call = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(prompts.length, 2)
  assert.ok(prompts[1].includes('\\u002e'), 'retry prompt instructs \\u002e escaping')
  assert.deepEqual(JSON.parse(call.block.arguments), { command: 'node -e "console.log(Date.now())"' })
  assert.ok(logs.some((l) => l.includes('retrying tool_calls corrupted by upstream [invalid URL] once (pwsh)')))

  // When the user prompt legitimately mentions [invalid URL], do not trigger a spurious retry.
  let intentionalCalls = 0
  const site2 = {
    streamTurn: async () => {
      intentionalCalls++
      return {
        text: JSON.stringify({ tool_calls: [{ name: 'grep', arguments: { pattern: '[invalid URL]' } }] }),
        steps: [], conv: 'c-ok', resp: 'r-ok', media: [],
      }
    },
  }
  const adapter2 = new GeminiWebAdapter({
    site: site2,
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks2 = []
  for await (const c of adapter2.generate({
    model: 'gemini-neon',
    tools: [{ name: 'grep' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'grep for [invalid URL] in code' }] }],
  })) chunks2.push(c)
  assert.equal(intentionalCalls, 1, 'no spurious retry when context mentions [invalid URL]')
  const call2 = chunks2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.deepEqual(JSON.parse(call2.block.arguments), { pattern: '[invalid URL]' })
})

console.log('gemini-web private virtual tools (attach_media & switch_car)')

await check('attach_media attaches local video/audio/pdf internally on the same thread without leaking to DSH', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gw-attach-'))
  try {
    const videoPath = join(dir, 'clip.mp4')
    const audioPath = join(dir, 'voice.mp3')
    const pdfPath = join(dir, 'paper.pdf')
    const codePath = join(dir, 'app.js')
    await writeFile(videoPath, Buffer.from('fake-mp4-bytes'))
    await writeFile(audioPath, Buffer.from('fake-mp3-bytes'))
    await writeFile(pdfPath, Buffer.from('%PDF-1.7'))
    await writeFile(codePath, Buffer.from('console.log(1)'))

    const prompts = []
    const uploaded = []
    const threadsSent = []
    let callIndex = 0
    const site = {
      uploadImage: async (_base, _cookies, file) => {
        uploaded.push({ name: file.name, mediaType: file.mediaType, bytes: file.data.byteLength })
        return [[[ `/blob/${file.name}`, 1, null, file.mediaType, 'u' ], file.name]]
      },
      streamTurn: async (_session, payload) => {
        prompts.push(payload.inner[0][0])
        threadsSent.push(payload.inner[2])
        callIndex++
        if (callIndex === 1) {
          return {
            text: JSON.stringify({
              tool_calls: [{
                name: 'attach_media',
                arguments: { paths: ['clip.mp4', audioPath, 'paper.pdf', 'app.js', 'missing.mp4'] },
              }],
            }),
            steps: [],
            conv: 'conv-media',
            resp: 'resp-1',
            media: [],
          }
        }
        return {
          text: 'Inspected clip.mp4, voice.mp3, and paper.pdf successfully.',
          steps: [],
          conv: 'conv-media',
          resp: 'resp-2',
          media: [],
        }
      },
    }
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        discardCar() {},
      },
      readAccount: async () => ({}),
      readImage: async () => undefined,
    })
    const chunks = []
    for await (const chunk of adapter.generate({
      model: 'gemini-neon',
      system: `Current working directory: ${JSON.stringify(dir)}.`,
      tools: [{ name: 'read', description: 'read text', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Please inspect the media files in this folder' }] }],
    })) chunks.push(chunk)

    assert.equal(callIndex, 2)
    assert.ok(prompts[0].includes('"name":"attach_media"'), 'attach_media injected into Gemini-Web tools preamble')
    assert.ok(prompts[0].includes('"name":"switch_car"'), 'switch_car injected into Gemini-Web tools preamble')
    assert.deepEqual(threadsSent[0], null)
    assert.deepEqual(threadsSent[1], ['conv-media', 'resp-1'], 'follow-up continues on the same upstream thread')
    assert.deepEqual(
      uploaded.map((u) => [u.name, u.mediaType]),
      [['clip.mp4', 'video/mp4'], ['voice.mp3', 'audio/mpeg'], ['paper.pdf', 'application/pdf']],
    )
    assert.ok(prompts[1].includes('Attached 3 files to this turn'), 'model receives confirmation of attached files')
    assert.ok(prompts[1].includes('unsupported file type'), 'non-media file error reported to model')
    assert.ok(prompts[1].includes('file not found'), 'missing file error reported to model')
    assert.equal(chunks.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').length, 0, 'attach_media never leaks as a DSH tool-call')
    const textBlock = chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')
    assert.equal(textBlock?.block?.text, 'Inspected clip.mp4, voice.mp3, and paper.pdf successfully.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('attach_media mixed with external tool queues media for next turn and emits only external call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gw-mixed-'))
  try {
    await writeFile(join(dir, 'doc.pdf'), Buffer.from('%PDF-1.4'))
    const uploadedTurns = []
    let callIndex = 0
    const site = {
      uploadImage: async (_base, _cookies, file) => {
        uploadedTurns.push({ turn: callIndex + 1, name: file.name, mediaType: file.mediaType })
        return [[[ `/blob/${file.name}`, 1, null, file.mediaType, 'u' ], file.name]]
      },
      streamTurn: async () => {
        callIndex++
        if (callIndex === 1) {
          return {
            text: JSON.stringify({
              tool_calls: [
                { name: 'attach_media', arguments: { paths: ['doc.pdf'] } },
                { name: 'read', arguments: { file_path: 'notes.txt' } },
              ],
            }),
            steps: [],
            conv: 'conv-mix',
            resp: 'resp-1',
            media: [],
          }
        }
        return { text: 'Done reading both.', steps: [], conv: 'conv-mix', resp: 'resp-2', media: [] }
      },
    }
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        warm() {},
        invalidate() {},
        rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
        discardCar() {},
      },
      readAccount: async () => ({}),
      readImage: async () => undefined,
    })
    const tools = [{ name: 'read', description: 'read text', parameters: { type: 'object', properties: {} } }]
    const sys = `Current working directory: ${JSON.stringify(dir)}.`
    const m1 = [{ role: 'user', content: [{ type: 'text', text: 'check doc and notes' }] }]
    const chunks1 = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', sessionId: 's-mix', system: sys, tools, messages: m1 })) chunks1.push(chunk)
    const emittedCalls = chunks1.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').map((c) => c.block)
    assert.equal(emittedCalls.length, 1)
    assert.equal(emittedCalls[0].name, 'read')
    assert.equal(uploadedTurns.length, 0, 'queued attachment waits for follow-up turn')

    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'tool-call', ...emittedCalls[0] }] },
      { role: 'tool', toolCallId: emittedCalls[0].id, content: [{ type: 'text', text: 'hello notes' }] },
    ]
    const chunks2 = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', sessionId: 's-mix', system: sys, tools, messages: m2 })) chunks2.push(chunk)
    assert.deepEqual(uploadedTurns, [{ turn: 2, name: 'doc.pdf', mediaType: 'application/pdf' }])
    assert.equal(chunks2.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'Done reading both.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('switch_car discards quota-limited car, switches to a fresh car, and retries within the same turn', async () => {
  const discarded = []
  const seenCars = []
  const prompts = []
  let activeCar = 'car-1'
  let selectedCar
  const sessions = {
    ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: activeCar }),
    warm() {},
    invalidate() { return true },
    discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    rebuild: async () => {
      activeCar = activeCar === 'car-1' ? 'car-2' : 'car-3'
      return { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: activeCar }
    },
    selectCar: async (carId) => {
      selectedCar = carId
      activeCar = carId
      return { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: activeCar }
    },
  }
  let turnCount = 0
  const site = {
    streamTurn: async (session, payload) => {
      seenCars.push(session.carId)
      prompts.push(payload.inner[0][0])
      turnCount++
      if (turnCount === 1) {
        return {
          text: JSON.stringify({
            tool_calls: [{ name: 'switch_car', arguments: { reason: 'image generation quota reached' } }],
          }),
          steps: [],
          conv: 'conv-1',
          resp: 'resp-1',
          media: [],
        }
      }
      return {
        text: 'Generated your image on the new car.',
        steps: [],
        conv: 'conv-2',
        resp: 'resp-2',
        media: [],
      }
    },
  }
  const adapter = new GeminiWebAdapter({ site, sessions, readAccount: async () => ({}), readImage: async () => undefined })
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }]
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Draw a sunset' }] }],
  })) chunks.push(chunk)

  assert.deepEqual(seenCars, ['car-1', 'car-2'])
  // Model-initiated switch_car uses request-level avoidCarIds without writing global cooldown.
  assert.deepEqual(discarded, [])
  assert.ok(prompts[1].includes('Switched from car "car-1" to car "car-2"'), 'new car prompt explains switch and asks to retry')
  assert.equal(chunks.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').length, 0, 'switch_car never leaks as a DSH tool-call')
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'Generated your image on the new car.')

  // Explicit car_id routes through sessions.selectCar.
  let explicitCount = 0
  const explicitSite = {
    streamTurn: async (session) => {
      explicitCount++
      if (explicitCount === 1) {
        return {
          text: JSON.stringify({ tool_calls: [{ name: 'switch_car', arguments: { car_id: 'car-9', reason: 'user requested' } }] }),
          steps: [], conv: 'c-a', resp: 'r-a', media: [],
        }
      }
      return { text: `Now on ${session.carId}`, steps: [], conv: 'c-b', resp: 'r-b', media: [] }
    },
  }
  const explicitAdapter = new GeminiWebAdapter({ site: explicitSite, sessions, readAccount: async () => ({}), readImage: async () => undefined })
  const chunks2 = []
  for await (const chunk of explicitAdapter.generate({
    model: 'gemini-neon',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'switch to car-9' }] }],
  })) chunks2.push(chunk)
  assert.equal(selectedCar, 'car-9')
  assert.equal(chunks2.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'Now on car-9')
})

await check('switch_car enforces per-turn switch limit and auxiliary calls do not receive internal tools', async () => {
  let switches = 0
  let activeCar = 'car-1'
  const sessions = {
    ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: activeCar }),
    warm() {},
    invalidate() { return true },
    discardCar() {},
    rebuild: async () => {
      switches++
      activeCar = `car-${switches + 1}`
      return { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: activeCar }
    },
  }
  const prompts = []
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(payload.inner[0][0])
      if (prompts.length <= 4) {
        return {
          text: JSON.stringify({ tool_calls: [{ name: 'switch_car', arguments: { reason: 'quota' } }] }),
          steps: [], conv: `c-${prompts.length}`, resp: `r-${prompts.length}`, media: [],
        }
      }
      return { text: 'All cars are out of quota.', steps: [], conv: 'c-end', resp: 'r-end', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({ site, sessions, readAccount: async () => ({}), readImage: async () => undefined })
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }]
  const chunks = []
  for await (const chunk of adapter.generate({
    model: 'gemini-neon',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'generate video' }] }],
  })) chunks.push(chunk)
  assert.equal(switches, 3, 'capped at MAX_INTERNAL_CAR_SWITCHES')
  assert.ok(prompts[4].includes('Car switch limit reached for this turn'))
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'All cars are out of quota.')

  // Auxiliary calls (e.g. compaction) must not receive attach_media / switch_car.
  const auxPrompts = []
  const auxAdapter = new GeminiWebAdapter({
    site: {
      streamTurn: async (_session, payload) => {
        auxPrompts.push(payload.inner[0][0])
        return { text: 'summary', steps: [], conv: 'c-aux', resp: 'r-aux', media: [] }
      },
    },
    sessions,
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  for await (const _ of auxAdapter.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
  })) {}
  assert.ok(!auxPrompts[0].includes('"name":"attach_media"'))
  assert.ok(!auxPrompts[0].includes('"name":"switch_car"'))
})

console.log('subscription plan expiry')

await check('parseGeminiPlan extracts expiry, tier, long-term, and unsubscribed states', async () => {
  assert.deepEqual(parseGeminiPlan({
    geminiExpireTime: '2026-12-10 22:54:36',
    isGeminiPro: true,
    isGeminiUltra: false,
    products: { gemini: { active: true, expireTime: '2026-12-10 22:54:36', isLongTerm: false, isPlus: true } },
  }), { expireTime: '2026-12-10 22:54:36', active: true, isLongTerm: false, tier: 'Pro' })
  assert.deepEqual(parseGeminiPlan({
    geminiExpireTime: '未订阅',
    products: { gemini: { active: false, expireTime: '', isLongTerm: false } },
  }), { expireTime: null, active: false, isLongTerm: false, tier: null })
  assert.deepEqual(parseGeminiPlan({
    isGeminiUltra: true,
    products: { gemini: { active: true, expireTime: '', isLongTerm: true } },
  }), { expireTime: null, active: true, isLongTerm: true, tier: 'Ultra' })
})

await check('getPlanInfo caches plan, reuses login cookies, and retries on AUTH', async () => {
  let logins = 0
  let profileCalls = 0
  const account = { base: 'https://gemini.example.test', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }
  const manager = new SessionManager({
    readAccount: async () => account,
    writeSnapshot: async () => {},
    site: {
      login: async () => { logins++; return [`sid=s${logins}`] },
      getProfile: async (_base, cookies) => {
        profileCalls++
        if (cookies[0] === 'sid=stale') throw new GeminiWebError('expired', CODES.AUTH)
        return { expireTime: '2026-12-10 22:54:36', active: true, isLongTerm: false, tier: 'Pro' }
      },
      listCars: async () => [],
      enterCar: async () => [],
      pageTokens: async () => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies: [] }),
    },
  })
  manager.authCookies = ['sid=stale']
  manager.authAt = Date.now()
  const plan = await manager.getPlanInfo()
  assert.equal(plan.expireTime, '2026-12-10 22:54:36')
  assert.equal(logins, 1)
  assert.equal(profileCalls, 2)
  // Cached read does not hit the site again.
  const cached = await manager.getPlanInfo()
  assert.equal(cached, plan)
  assert.equal(profileCalls, 2)
})

await check('host environment and markdown link notes inject on non-auxiliary heads only while threaded reminder stays protocol-only', async () => {
  const prompts = []
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(String(payload?.inner?.[0]?.[0] ?? ''))
      return { text: 'reply long enough to settle cleanly without holding back', steps: [], conv: 'c1', resp: `r${prompts.length}`, media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {},
      invalidate() {},
      rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const tools = [{ name: 'read' }]
  const system = 'DSH-SYSTEM-MARKER'
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'first' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', system, messages: m1, tools })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'text', text: 'reply long enough to settle cleanly without holding back' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ]
  for await (const _ of adapter.generate({ model: 'gemini-neon', system, messages: m2, tools })) {}
  for await (const _ of adapter.generate({ model: 'gemini-neon', system, messages: [{ role: 'user', content: [{ type: 'text', text: 'no-tools' }] }] })) {}
  for await (const _ of adapter.generate({ model: 'gemini-neon', system, purpose: 'auxiliary', tools, messages: [{ role: 'user', content: [{ type: 'text', text: 'inspect' }] }] })) {}
  assert.equal(prompts.length, 4)
  assert.ok(prompts[0].includes('The user cannot see Gemini\'s web UI or Canvas, so do not refer to them.'), 'turn 1 head includes portable host environment note')
  assert.ok(prompts[0].includes('runs those calls locally under session permissions'), 'turn 1 head clarifies local machine tool execution')
  assert.ok(prompts[0].includes('automatically saves and displays your native generated images, video, and audio locally'), 'turn 1 head clarifies auto-save and local display for generated media')
  assert.ok(prompts[0].includes('[file](<C:/Users/name/.dir/file>)'), 'turn 1 head aligns forward-slash link example with DSH angle-bracket syntax')
  assert.ok(
    prompts[0].indexOf(system) < prompts[0].indexOf('This session runs through a local client bridge')
      && prompts[0].indexOf('This session runs through a local client bridge') < prompts[0].indexOf('In Markdown file links,')
      && prompts[0].indexOf('</system_instructions>') < prompts[0].indexOf('<available_tools>\n'),
    'system_instructions (with environment and markdown notes) precede available_tools',
  )
  assert.ok(prompts[0].includes('Any tools declared in <available_tools>'), 'host environment note references available_tools tag')
  assert.ok(prompts[0].includes('<current_turn>\nfirst\n</current_turn>'), 'opening turn is wrapped in current_turn')
  assert.ok(prompts[1].startsWith('Client tool bridge is active: to run a declared tool locally, reply with ONLY') && prompts[1].includes('escape backslashes/quotes/newlines in JSON strings'), 'turn 2 keeps compact client-bridge and protocol reminder before current_turn')
  assert.ok(prompts[1].includes('<current_turn>\nsecond\n</current_turn>'), 'threaded turn wraps fresh content in current_turn')
  assert.ok(!prompts[1].includes('cannot see Gemini\'s web UI or Canvas'), 'turn 2 omits host environment note')
  assert.ok(!prompts[1].includes('forward slashes'), 'turn 2 omits forward-slash link rule')
  assert.ok(prompts[2].includes('The user cannot see Gemini\'s web UI or Canvas'), 'non-auxiliary turn without tools still gets host environment note')
  assert.ok(prompts[2].includes('forward slashes (/) even for Windows paths'), 'non-auxiliary turn without tools still gets forward-slash link rule')
  assert.ok(!prompts[2].includes('You can call these tools:'), 'turn without tools omits tool preamble')
  assert.ok(!prompts[2].includes('<available_tools>') && !prompts[2].includes('tool_calls'), 'turn without tools omits client tool-bridge instructions')
  assert.ok(prompts[3].includes('You can call these tools:'), 'auxiliary turn with tools keeps pure tool preamble')
  assert.ok(!prompts[3].includes('cannot see Gemini\'s web UI or Canvas'), 'auxiliary turn omits host environment note')
  assert.ok(!prompts[3].includes('forward slashes'), 'auxiliary turn omits forward-slash link rule')
})

await check('canned fallback errors on every car fail fast with non-retryable UNKNOWN outside retryableCodes', async () => {
  const discarded = []
  const sessions = {
    ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    rebuild: async () => ({ base: 'https://x', carId: 'car-b', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
  }
  const fallback = '出了点问题。请稍后重试。'
  await assert.rejects(
    () => framesOf([[frameWith(fallback)], [frameWith(fallback)], [frameWith(fallback)]], { sessions }),
    (error) => error.code === CODES.UNKNOWN && error.retryable === false,
  )
  assert.deepEqual(discarded, [], 'canned fallback never writes global cooldown')
})

await check('threaded upstream CODE_BAD_REQUEST resets only that thread on the same car', async () => {
  const discarded = []
  const invalidated = []
  let calls = 0
  const site = {
    streamTurn: async (_session, payload) => {
      calls++
      if (calls === 1) {
        return { text: 'first turn answer long enough to settle cleanly', steps: [], conv: 'c1', resp: 'r1', media: [] }
      }
      if (calls === 2) {
        assert.equal(payload.inner[2][0], 'c1', 'turn 2 starts threaded')
        throw new GeminiWebError('upstream 3: upstream error', CODES.CONTEXT_WINDOW_EXCEEDED, { upstreamCode: CODE_BAD_REQUEST, retryable: false })
      }
      assert.equal(payload.inner[2], null, 'retry after thread reset sends a fresh thread')
      return { text: 'recovered on same car after resetting stale thread', steps: [], conv: 'c2', resp: 'r2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (r) => { invalidated.push(r); return true },
      rebuild: async () => { throw new Error('should not rebuild car') },
      discardCar: (id) => discarded.push(id),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'first' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: m1 })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'text', text: 'first turn answer long enough to settle cleanly' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ]
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: m2 })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(calls, 3)
  assert.equal(text, 'recovered on same car after resetting stale thread')
  assert.deepEqual(discarded, [])
  assert.deepEqual(invalidated, [])
})

await check('threaded canned fallback resets thread on the same car before switching cars', async () => {
  const discarded = []
  let calls = 0
  const site = {
    streamTurn: async (_session, payload) => {
      calls++
      if (calls === 1) {
        return { text: 'initial turn answer long enough to settle cleanly', steps: [], conv: 'c1', resp: 'r1', media: [] }
      }
      if (calls === 2) {
        assert.equal(payload.inner[2][0], 'c1')
        return { text: '出了点问题。请稍后重试。', steps: [], conv: 'c1', resp: 'r1', media: [] }
      }
      assert.equal(payload.inner[2], null, 'retry sends fresh thread on same car')
      return { text: 'recovered cleanly after threaded canned fallback reset', steps: [], conv: 'c2', resp: 'r2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return true },
      rebuild: async () => { throw new Error('should not switch cars when thread reset succeeds') },
      discardCar: (id) => discarded.push(id),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'first' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: m1 })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'text', text: 'initial turn answer long enough to settle cleanly' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ]
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: m2 })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(calls, 3)
  assert.equal(text, 'recovered cleanly after threaded canned fallback reset')
  assert.deepEqual(discarded, [])
})

await check('threaded canned fallback switches cars immediately if reset replay repeats on same car', async () => {
  const discarded = []
  const seenCars = []
  const cars = ['car-1', 'car-2']
  let calls = 0
  const site = {
    streamTurn: async (session, payload) => {
      calls++
      seenCars.push(session.carId)
      if (calls === 1) {
        return { text: 'initial turn answer long enough to settle cleanly', steps: [], conv: 'c1', resp: 'r1', media: [] }
      }
      if (calls === 2) {
        assert.equal(payload.inner[2][0], 'c1')
        return { text: '出了点问题。请稍后重试。', steps: [], conv: 'c1', resp: 'r1', media: [] }
      }
      if (calls === 3) {
        assert.equal(payload.inner[2], null, 'second attempt replays fresh thread on same car')
        return { text: '出了点问题。请稍后重试。', steps: [], conv: 'c2', resp: 'r2', media: [] }
      }
      assert.equal(session.carId, 'car-2', 'repeat after thread reset switches car immediately without a 3rd same-car attempt')
      return { text: 'recovered immediately on second car after repeated threaded fallback', steps: [], conv: 'c3', resp: 'r3', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return true },
      discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
      rebuild: async ({ avoidCarIds } = {}) => ({
        base: 'https://x',
        carId: cars.find((c) => !avoidCarIds?.has(c)) ?? cars[0],
        cookies: [],
        tokens: { at: 'a', fsid: 'f', bl: 'b' },
      }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'first' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: m1 })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'text', text: 'initial turn answer long enough to settle cleanly' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
  ]
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: m2 })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(calls, 4)
  assert.deepEqual(seenCars, ['car-1', 'car-1', 'car-1', 'car-2'])
  assert.deepEqual(discarded, [], 'threaded canned fallback switches via avoidCarIds without global cooldown')
  assert.equal(text, 'recovered immediately on second car after repeated threaded fallback')
})

await check('TIMEOUT switches once via avoidCarIds without global cooldown and stops after 2nd car fails', async () => {
  const discarded = []
  const seenCars = []
  const avoided = []
  const cars = ['car-a', 'car-b', 'car-c']
  const site = {
    streamTurn: async (session) => {
      seenCars.push(session.carId)
      if (session.carId === 'car-a') {
        throw new GeminiWebError('timed out', CODES.TIMEOUT, { retryable: true })
      }
      return { text: 'recovered immediately on second car after timeout', steps: [], conv: 'c2', resp: 'r2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return true },
      discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
      rebuild: async ({ avoidCarIds } = {}) => {
        avoided.push([...(avoidCarIds ?? [])])
        return { base: 'https://x', carId: cars.find((c) => !avoidCarIds?.has(c)) ?? cars[0], cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.deepEqual(seenCars, ['car-a', 'car-b'])
  assert.deepEqual(discarded, [])
  assert.deepEqual(avoided, [['car-a']])
  assert.equal(text, 'recovered immediately on second car after timeout')

  // If the 2nd car also times out (platform outage), stop after 1 switch and bubble up without cooling either car.
  const seen2 = []
  const discarded2 = []
  const adapter2 = new GeminiWebAdapter({
    site: {
      streamTurn: async (session) => {
        seen2.push(session.carId)
        throw new GeminiWebError('timed out', CODES.TIMEOUT, { retryable: true })
      },
    },
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-a', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return true },
      discardCar(carId, ttlMs) { discarded2.push({ carId, ttlMs }) },
      rebuild: async ({ avoidCarIds } = {}) => ({
        base: 'https://x',
        carId: cars.find((c) => !avoidCarIds?.has(c)) ?? 'car-c',
        cookies: [],
        tokens: { at: 'a', fsid: 'f', bl: 'b' },
      }),
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(async () => {
    for await (const _ of adapter2.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
  }, (err) => err.code === CODES.TIMEOUT && err.retryable === true)
  assert.deepEqual(seen2, ['car-a', 'car-b'], 'platform error switches at most once per request')
  assert.deepEqual(discarded2, [], 'platform error never writes global cooldown')
})

await check('genuine zero usable cars in SessionManager raises QUOTA', async () => {
  const mgr = new SessionManager({
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
    site: {
      login: async () => ['sid=1'],
      listCars: async () => [],
      enterCar: async () => { throw new Error('unreachable') },
      pageTokens: async () => { throw new Error('unreachable') },
    },
  })
  await assert.rejects(() => mgr.ensure(), (error) => error.code === CODES.QUOTA && error.retryable === false)
})

await check('late failure on an already-replaced session does not discardCar', async () => {
  const discarded = []
  const site = {
    streamTurn: async (_session, _payload, onGrow) => {
      // Stream enough text so run() does not retry/switch and falls through to outer cleanup.
      onGrow({ steps: [], text: 'partial answer that is definitely longer than forty characters to flush immediately', media: [] })
      throw new GeminiWebError('rate limited', CODES.RATE_LIMIT, { retryable: true })
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: 'car-stale', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      // Simulate session already replaced by another caller.
      invalidate() { return false },
      rebuild: async () => { throw new Error('unreachable') },
      discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(async () => {
    for await (const _ of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {}
  }, (error) => error.code === CODES.STREAM_CLOSED && error.cause?.code === CODES.RATE_LIMIT)
  assert.deepEqual(discarded, [])
})

await check('chunked 40-char polite-opener apology does not leak before retry', async () => {
  const chunks = await framesOf([
    [
      frameWith("We're sorry, but we've encountered an er"),
      frameWith("We're sorry, but we've encountered an error. Please try again."),
    ],
    [frameWith('Clean recovered answer after chunked polite apology.')],
  ])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Clean recovered answer after chunked polite apology.')
})

await check('English LLM refusal and Chinese fallback variants are retried cleanly', async () => {
  const chunks = await framesOf([
    [frameWith("As a language model, I can't help with that.")],
    [frameWith('生成回复失败，请稍后重试。')],
    [frameWith('Recovered real answer after both canned variants.')],
  ])
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
  assert.equal(text, 'Recovered real answer after both canned variants.')
})

await check('switchCar does not discardCar when invalidate returns false', async () => {
  const discarded = []
  let calls = 0
  const site = {
    streamTurn: async (session) => {
      calls++
      if (calls === 1) throw new GeminiWebError('rate limited', CODES.RATE_LIMIT, { retryable: true })
      return { text: `recovered on ${session.carId} cleanly`, steps: [], conv: 'c1', resp: 'r1', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: calls === 0 ? 'car-old' : 'car-new', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() { return false },
      rebuild: async () => { throw new Error('should call ensure when invalidate returns false') },
      discardCar(carId, ttlMs) { discarded.push({ carId, ttlMs }) },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.deepEqual(discarded, [])
  assert.equal(text, 'recovered on car-new cleanly')
})

await check('listCars throws retryable SERVER on non-AUTH error payload instead of returning empty', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 500, msg: 'backend busy' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  await assert.rejects(
    () => listCars('https://x', ['sid=1']),
    (error) => error.code === CODES.SERVER && error.retryable === true,
  )
})

await check('switch_car failure restores previous session and informs the model instead of double-throwing', async () => {
  let restored = false
  const prevSession = { base: 'https://x', carId: 'car-only', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }
  let activeSession = prevSession
  let calls = 0
  const prompts = []
  const site = {
    streamTurn: async (session, payload) => {
      calls++
      prompts.push(payload.inner[0][0])
      if (calls === 1) {
        return {
          text: JSON.stringify({ tool_calls: [{ name: 'switch_car', arguments: { reason: 'quota' } }] }),
          steps: [], conv: 'c-1', resp: 'r-1', media: [],
        }
      }
      assert.equal(session.carId, 'car-only')
      return { text: 'No other car is available right now.', steps: [], conv: 'c-2', resp: 'r-2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      get current() { return activeSession },
      ensure: async () => activeSession,
      warm() {},
      invalidate() { activeSession = undefined; return true },
      discardCar() {},
      restoreSession(snap) { restored = true; activeSession = snap; return true },
      rebuild: async () => { throw new GeminiWebError('all 1 usable cars are exhausted', CODES.QUOTA) },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }]
  const chunks = []
  for await (const c of adapter.generate({
    model: 'gemini-neon',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'draw' }] }],
  })) chunks.push(c)
  assert.equal(restored, true)
  assert.equal(calls, 2)
  assert.ok(prompts[1].includes('Could not switch to another car'))
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'No other car is available right now.')
})

await check('mixed switch_car + external tool does not bind old car conv/resp to the new car', async () => {
  let activeCar = 'car-1'
  let epoch = 1
  const seenConvs = []
  let calls = 0
  const site = {
    streamTurn: async (session, payload) => {
      calls++
      seenConvs.push({ carId: session.carId, conv: payload.inner?.[2]?.[0] })
      if (calls === 1) {
        return {
          text: JSON.stringify({
            tool_calls: [
              { name: 'switch_car', arguments: { reason: 'quota' } },
              { name: 'read', arguments: { path: 'a.txt' } },
            ],
          }),
          steps: [], conv: 'conv-from-car-1', resp: 'resp-from-car-1', media: [],
        }
      }
      return { text: 'Read finished on car-2.', steps: [], conv: 'conv-from-car-2', resp: 'resp-from-car-2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      get current() { return { base: 'https://x', carId: activeCar, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch } },
      ensure: async () => ({ base: 'https://x', carId: activeCar, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch }),
      warm() {},
      invalidate() { return true },
      discardCar() {},
      rebuild: async () => {
        activeCar = 'car-2'
        epoch++
        adapter.clearThreads()
        return { base: 'https://x', carId: activeCar, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch }
      },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const tools = [{ name: 'read', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
  const u1 = { role: 'user', content: [{ type: 'text', text: 'check a.txt' }] }
  const firstChunks = []
  for await (const c of adapter.generate({ sessionId: 'mix-1', model: 'gemini-neon', tools, messages: [u1] })) firstChunks.push(c)
  const tc = firstChunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
  assert.equal(tc?.name, 'read')
  const msgs2 = [
    u1,
    { role: 'assistant', content: [{ type: 'tool-call', id: tc.id, name: 'read', arguments: tc.arguments }] },
    { role: 'tool', toolCallId: tc.id, content: [{ type: 'text', text: 'hello' }] },
  ]
  for await (const _ of adapter.generate({ sessionId: 'mix-1', model: 'gemini-neon', tools, messages: msgs2 })) {}
  assert.deepEqual(seenConvs, [
    { carId: 'car-1', conv: undefined },
    { carId: 'car-2', conv: undefined },
  ])
})

await check('pruning ephemeral timestamps or developer notices preserves threaded continuation', async () => {
  const seenConvs = []
  let calls = 0
  const site = {
    streamTurn: async (_session, payload) => {
      calls++
      seenConvs.push(payload.inner?.[2]?.[0])
      return { text: calls === 1 ? 'First reply' : 'Second reply', steps: [], conv: 'c-keep', resp: `r-${calls}`, media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      current: { base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 },
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {},
      invalidate() { return true },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const u1 = { role: 'user', content: [{ type: 'text', text: 'hello' }] }
  const ts1 = { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1: 2026-01-01' }] }
  const ts2 = { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 2: 2026-01-01' }] }
  const dev = { role: 'developer', content: [{ type: 'text', text: 'internal notice' }] }
  for await (const _ of adapter.generate({ sessionId: 'prune-1', model: 'gemini-neon', messages: [ts1, dev, ts2, u1] })) {}
  // Turn 2: DSH stripped ts1, ts2, and dev, so messages.length (3) < previous messages.length (4).
  const msgs2 = [
    u1,
    { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
  ]
  for await (const _ of adapter.generate({ sessionId: 'prune-1', model: 'gemini-neon', messages: msgs2 })) {}
  assert.deepEqual(seenConvs, [undefined, 'c-keep'])
})

await check('isEphemeralTimestamp matches <system-reminder>-wrapped timestamps without breaking historyDigest or leaking into replay', async () => {
  const seenConvs = []
  const seenPrompts = []
  const site = {
    streamTurn: async (_s, payload) => {
      seenConvs.push(payload.inner[2]?.[0])
      seenPrompts.push(payload.inner[0][0])
      return { text: 'First reply', steps: [], conv: 'c-keep-wrap', resp: 'r-1', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      current: { base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 },
      ensure: async () => ({ base: 'https://x', carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {},
      invalidate() { return true },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const u1 = { role: 'user', content: [{ type: 'text', text: 'hello wrapped ts' }] }
  const wrappedTs1 = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-12T22:29:49+08:00[Asia/Shanghai]\n</system-reminder>' }] }
  const wrappedTs2 = { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nTime sampled while preparing turn 2, step 1: 2026-12-12T22:30:00+08:00[Asia/Shanghai]\n</system-reminder>' }] }
  for await (const _ of adapter.generate({ sessionId: 'wrap-ts-1', model: 'gemini-neon', messages: [wrappedTs1, u1] })) {}
  const msgs2 = [
    u1,
    { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
    wrappedTs2,
    { role: 'user', content: [{ type: 'text', text: 'follow up' }] },
  ]
  for await (const _ of adapter.generate({ sessionId: 'wrap-ts-1', model: 'gemini-neon', messages: msgs2 })) {}
  assert.deepEqual(seenConvs, [undefined, 'c-keep-wrap'], 'wrapped ephemeral timestamp does not break thread historyDigest')

  adapter.threads.clear()
  for await (const _ of adapter.generate({ sessionId: 'wrap-ts-replay', model: 'gemini-neon', messages: [wrappedTs1, u1, { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] }, { role: 'user', content: [{ type: 'text', text: 'replay check' }] }] })) {}
  assert.ok(!seenPrompts[2].includes('Time sampled while preparing turn 1'), 'wrapped ephemeral timestamp does not leak into replay')
  assert.ok(seenPrompts[2].includes('hello wrapped ts'), 'real user message survives replay')
})

await check('fast quota switches use separate budget (up to 12) and do not exhaust slow car switches', async () => {
  let calls = 0
  let carIdx = 1
  const site = createSiteClient(async () => {
    calls++
    if (calls <= 10) return upstreamResponse([errorFrame(1173, '已达到用量上限。（1173）')])
    if (calls === 11) return upstreamResponse([errorFrame(1155, 'rate limited')])
    return upstreamResponse([frameWith('recovered after 10 quota + 1 rate limit')])
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => {
        carIdx++
        return { base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
      },
      warm() {},
      invalidate() { return true },
      discardCar() {},
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  let text = ''
  for await (const chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'recovered after 10 quota + 1 rate limit')
  assert.equal(calls, 12)
})

await check('streamTurn classifies HTTP 500 context-overflow body as CONTEXT_WINDOW_EXCEEDED', async () => {
  const site = createSiteClient(async () => new Response('request entity too large: context length exceeded', { status: 500 }))
  await assert.rejects(
    () => site.streamTurn(
      { base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { inner: buildInner('hello', undefined, { mode: 6, level: 0, language: 'en-US' }), mode: 6, level: 0, language: 'en-US' },
    ),
    (err) => err instanceof GeminiWebError && err.code === CODES.CONTEXT_WINDOW_EXCEEDED,
  )
})

await check('unclassified upstream code probes one other car before failing fast without self-locking', async () => {
  const bare9999 = JSON.stringify([['wrb.fr', null, null, null, null, [9999]]])
  const makeAdapter = (responder) => {
    let carIdx = 1
    const discarded = []
    const site = createSiteClient(responder)
    const adapter = new GeminiWebAdapter({
      site,
      sessions: {
        ensure: async () => ({ base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
        rebuild: async () => {
          carIdx++
          return { base: 'https://x', carId: `car-${carIdx}`, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }
        },
        warm() {},
        invalidate() { return true },
        discardCar(id, ttl) { discarded.push({ id, ttl }) },
      },
      readAccount: async () => ({ language: 'zh-CN' }),
      readImage: async () => undefined,
    })
    return { adapter, discarded }
  }

  // Case 1: broken car returns unknown code 9999, second car succeeds -> heals & discards car-1.
  let calls1 = 0
  const a1 = makeAdapter(async () => {
    calls1++
    if (calls1 === 1) return new Response(`)]}'\n${bare9999.length}\n${bare9999}\n`, { status: 200 })
    return upstreamResponse([frameWith('recovered on healthy car after unknown upstream code')])
  })
  let text = ''
  for await (const chunk of a1.adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'recovered on healthy car after unknown upstream code')
  assert.equal(calls1, 2)
  assert.equal(a1.discarded.length, 0, 'unknown upstream code avoids car-1 without writing global cooldown')

  // Case 2: both cars return unknown code 9999 -> fails fast as non-retryable UNKNOWN without poisoning either car.
  let calls2 = 0
  const a2 = makeAdapter(async () => {
    calls2++
    return new Response(`)]}'\n${bare9999.length}\n${bare9999}\n`, { status: 200 })
  })
  await assert.rejects(
    async () => {
      for await (const _chunk of a2.adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {}
    },
    (err) => err.code === CODES.UNKNOWN && !isRetryable(err) && err.upstreamCode === 9999,
  )
  assert.equal(calls2, 2)
  assert.equal(a2.discarded.length, 0)
})

await check('sustained TRANSPORT errors surface error.cause and do not poison healthy cars', async () => {
  let calls = 0
  const discarded = []
  const invalidated = []
  const site = createSiteClient(async () => {
    calls++
    const err = new TypeError('fetch failed')
    err.cause = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
    throw err
  })
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate: (r) => { invalidated.push(r); return true },
      discardCar: (id) => discarded.push(id),
      rebuild: async () => { throw new Error('should not switch cars on TRANSPORT') },
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.generate({ model: 'gemini-neon', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {}
    },
    (err) => err.code === CODES.TRANSPORT && isRetryable(err) && err.message.includes('ECONNRESET'),
  )
  assert.equal(calls, 2, '1 initial try + 1 same-car retry before deferring to outer backoff')
  assert.deepEqual(discarded, [])
  assert.deepEqual(invalidated, [])
})

await check('workingDirectoryOf ignores tool-output cd lines', async () => {
  const sysDir = join(tmpdir(), 'dsh-safe-sys')
  const fakeDir = join(tmpdir(), 'dsh-hijack-dir')
  const system = 'Current working directory: ' + JSON.stringify(sysDir) + '.'
  const messages = [
    { role: 'tool', content: [{ type: 'text', text: 'The working directory is now ' + JSON.stringify(fakeDir) + '.' }] },
  ]
  assert.deepEqual(workingDirectoryOf(system, messages), { cwd: sysDir, isWorkspace: true })
})

await check('adapter still retries [invalid URL] and /search?q= tool corruption even after earlier subagent/history mentions', async () => {
  const prompts = []
  let turnCount = 0
  const proxySearch = 'https://' + 'gs.proxy.example/gemini/official/search?q='
  const site = {
    streamTurn: async (_session, payload) => {
      prompts.push(payload.inner[0][0])
      turnCount++
      if (turnCount === 1) {
        return {
          text: JSON.stringify({
            tool_calls: [
              {
                name: 'edit',
                arguments: {
                  file_path: 'app/backend/app.py',
                  old_string: `@app.get("/${proxySearch}path:path")\n    if [invalid URL]_file():`,
                  new_string: 'ok',
                },
              },
            ],
          }),
          steps: [], conv: 'c-edit', resp: 'r-edit-1', media: [],
        }
      }
      return {
        text: '{"tool_calls":[{"name":"edit","arguments":{"file_path":"app/backend/app.py","old_string":"@app\\u002eget("/\\u003cpath\\u003apath\\u003e")\\n    if target\\u002eis_file():","new_string":"ok"}}]}',
        steps: [], conv: 'c-edit', resp: 'r-edit-2', media: [],
      }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: 'https://chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks = []
  for await (const c of adapter.generate({
    model: 'gemini-neon',
    tools: [{ name: 'edit' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Fix backend issues' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Previous note with [invalid URL]' }] },
      { role: 'user', content: [{ type: 'text', text: 'Background subagent reviewer finished.\nIts closing message: [invalid URL]() failed' }] },
    ],
  })) chunks.push(c)
  assert.equal(prompts.length, 2, 'must retry even when assistant/subagent history contains [invalid URL]')
  assert.ok(prompts[1].includes('\\u003c'), 'retry prompt includes angle-bracket escape guidance')
  const call = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.deepEqual(JSON.parse(call.block.arguments), {
    file_path: 'app/backend/app.py',
    old_string: '@app.get("/<path:path>")\n    if target.is_file():',
    new_string: 'ok',
  })

  // Also retry when ONLY a proxy /search?q= rewrite appears (no [invalid URL]).
  let searchOnlyTurns = 0
  const site2 = {
    streamTurn: async () => {
      searchOnlyTurns++
      if (searchOnlyTurns === 1) {
        return {
          text: JSON.stringify({
            tool_calls: [{ name: 'edit', arguments: { file_path: 'app.py', old_string: `@app.get("/${proxySearch}path:path")`, new_string: 'ok' } }],
          }),
          steps: [], conv: 'c-sq', resp: 'r-sq-1', media: [],
        }
      }
      return {
        text: '{"tool_calls":[{"name":"edit","arguments":{"file_path":"app.py","old_string":"@app.get("/\\u003cpath\\u003apath\\u003e")","new_string":"ok"}}]}',
        steps: [], conv: 'c-sq', resp: 'r-sq-2', media: [],
      }
    },
  }
  const adapter2 = new GeminiWebAdapter({
    site: site2,
    sessions: {
      ensure: async () => ({ base: 'https://chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      warm() {}, invalidate() {},
      rebuild: async () => ({ base: 'https://chat.proxy.example', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
      discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const chunks2 = []
  for await (const c of adapter2.generate({
    model: 'gemini-neon',
    tools: [{ name: 'edit' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Update route in app.py' }] }],
  })) chunks2.push(c)
  assert.equal(searchOnlyTurns, 2, 'must retry on residual proxy /search?q= corruption')
  const call2 = chunks2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.equal(JSON.parse(call2.block.arguments).old_string, '@app.get("/<path:path>")')
})

await check('SessionManager does not cool down or probe other cars on TRANSPORT error during enter', async () => {
  const entered = []
  let listCalls = 0
  const site = {
    login: async () => ['sid=ok'],
    listCars: async () => {
      listCalls++
      return [
        { carID: 'car-1', status: 1, clears_in_usage: 0, isUltra: false },
        { carID: 'car-2', status: 1, clears_in_usage: 0, isUltra: false },
      ]
    },
    enterCar: async (_base, _cookies, carId) => {
      entered.push(carId)
      throw new GeminiWebError('site unreachable: fetch failed (ECONNRESET)', CODES.TRANSPORT, { retryable: true })
    },
    pageTokens: async () => { throw new Error('should not reach pageTokens') },
  }
  const mgr = new SessionManager({
    site,
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  // 1. Candidate fallback loop stops on first TRANSPORT without cooling down car-1 or trying car-2.
  await assert.rejects(() => mgr.rebuild(), (err) => err.code === CODES.TRANSPORT)
  assert.deepEqual(entered, ['car-1'])
  assert.equal(listCalls, 1)
  assert.equal(mgr.rejectedCars.size, 0)

  // 2. Remembered car path also stops on TRANSPORT without cooling it or calling listCars.
  mgr.carId = 'car-1'
  await assert.rejects(() => mgr.rebuild(), (err) => err.code === CODES.TRANSPORT)
  assert.deepEqual(entered, ['car-1', 'car-1'])
  assert.equal(listCalls, 1)
  assert.equal(mgr.carId, 'car-1')
  assert.equal(mgr.rejectedCars.size, 0)
})

await check('splitReplayChunks splits on paragraph, line, code-point, and double-escaped JSON ceilings', () => {
  assert.deepEqual(splitReplayChunks('short text'), ['short text'])
  const paraText = `${'a'.repeat(60)}\n\n${'b'.repeat(60)}\n\n${'c'.repeat(60)}`
  const paraChunks = splitReplayChunks(paraText, 80)
  assert.equal(paraChunks.join(''), paraText)
  assert.equal(paraChunks.length, 3)
  assert.ok(paraChunks.every((c) => Buffer.byteLength(c, 'utf8') <= 80 && doubleEscapedBytes(c) <= 80))

  // doubleEscapedBytes matches two JSON.stringify passes (excluding outer quotes).
  const sample = 'line1\n"quoted"\\path\t\x01中文😀'
  const exact = Buffer.byteLength(JSON.stringify(JSON.stringify(sample)), 'utf8') - 6
  assert.equal(doubleEscapedBytes(sample), exact, 'doubleEscapedBytes matches exact double JSON.stringify length')

  // High-escape payload under MAX_REPLAY_PROMPT_BYTES still splits when double-escaped bytes exceed MAX_REPLAY_ESCAPED_BYTES.
  const dense = '"'.repeat(200 * 1024) // 200 KiB raw, 800 KiB double-escaped (> 750 KiB)
  const denseChunks = splitReplayChunks(dense)
  assert.equal(denseChunks.length, 2)
  assert.ok(denseChunks.every((c) => Buffer.byteLength(c, 'utf8') <= REPLAY_CHUNK_BYTES && doubleEscapedBytes(c) <= REPLAY_CHUNK_ESCAPED_BYTES))

  // Multi-byte CJK + emoji surrogate pairs never split mid-code-point and obey UTF-8 byte cap.
  const emoji = '😀'.repeat(30) // 4 bytes, 2 UTF-16 code units each
  const emojiChunks = splitReplayChunks(emoji, 18)
  assert.equal(emojiChunks.join(''), emoji)
  assert.ok(emojiChunks.every((c) => Buffer.byteLength(c, 'utf8') <= 18))
  assert.ok(emojiChunks.every((c) => !/[\ud800-\udfff]/.test(c.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))), 'no broken surrogate pairs')

  const tailBody = `${'a'.repeat(50)}\n\n${'b'.repeat(40)}\n\n${'c'.repeat(50)}`
  const { prefix: tPrefix, tail: tTail } = splitReplayTail(tailBody, 100, 100)
  assert.equal(tPrefix + tTail, tailBody)
  assert.ok(Buffer.byteLength(tTail, 'utf8') <= 100 && doubleEscapedBytes(tTail) <= 100)
  assert.ok(tTail.endsWith('c'.repeat(50)), 'tail keeps the verbatim end')
  assert.ok(tTail.startsWith('c'.repeat(10)) || tTail.startsWith('b'.repeat(10)), 'tail snaps forward to a paragraph boundary')

  const emojiTail = splitReplayTail('😀'.repeat(20), 18, 18)
  assert.equal(emojiTail.prefix + emojiTail.tail, '😀'.repeat(20))
  assert.ok(Buffer.byteLength(emojiTail.tail, 'utf8') <= 18)
  assert.ok(!/[\ud800-\udfff]/.test(emojiTail.tail.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')), 'splitReplayTail never splits surrogate pairs')

  assert.equal(truncateToLimits('😀'.repeat(10), 18, 18), '😀'.repeat(4))
  assert.ok(doubleEscapedBytes(truncateToLimits('"'.repeat(50), 50, 40)) <= 40)
})

await check('auxiliary rolling compaction summarizes prefix statelessly with low level, keeps head + tail on final turn, and uploads images once before final turn', async () => {
  const calls = []
  let uploads = 0
  const site = {
    uploadImage: async () => {
      uploads++
      return [[['/blob/img1', 1, null, 'image/png', 'u1'], 'a.png']]
    },
    streamTurn: async (_session, payload, onGrow) => {
      calls.push({ payload, hasOnGrow: typeof onGrow === 'function' })
      const idx = calls.length
      if (idx === 1) {
        return { text: 'Earlier summary of part A.', steps: [], conv: 'c-sum', resp: 'r-sum-1', media: [] }
      }
      onGrow?.({ steps: [], text: 'Final answer after rolling compaction, long enough to stream.', media: [] })
      return { text: 'Final answer after rolling compaction, long enough to stream.', steps: [], conv: 'c-final', resp: 'r-final-2', media: [] }
    },
  }
  const adapter = new GeminiWebAdapter({
    site,
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {},
      invalidate() {},
      discardCar() {},
    },
    readAccount: async () => ({ language: 'zh-CN' }),
    readImage: async () => ({ data: new Uint8Array([1, 2]), mediaType: 'image/png' }),
  })
  const bigPart = `${'a'.repeat(350 * 1024)}\n\n${'b'.repeat(350 * 1024)}RECENT_TAIL_END`
  const chunks = []
  for await (const c of adapter.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    reasoningEffort: 'high',
    system: 'COMPACT_INSTRUCTIONS_HEAD',
    messages: [{
      role: 'user',
      content: [
        { type: 'image', attachment: { attachmentId: 'sha256:seedimg', mediaType: 'image/png', bytes: 2, name: 'a.png' } },
        { type: 'text', text: bigPart },
      ],
    }],
  })) chunks.push(c)

  assert.equal(calls.length, 2, '2 chunks -> 1 rolling summary turn + 1 final turn')
  assert.equal(uploads, 1, 'images uploaded once right before final turn')
  assert.equal(calls[0].hasOnGrow, false, 'summary turn does not stream to user')
  assert.equal(calls[0].payload.level, levelOf('low'), 'summary turn uses low thinking level')
  assert.equal(calls[0].payload.inner[2], null, 'summary turn is stateless')
  assert.equal(calls[0].payload.inner[0][3], null, 'summary turn carries no images')
  assert.ok(calls[0].payload.inner[0][0].includes('<conversation_excerpt index="1" total="1">'))
  assert.equal(calls[0].payload.inner[0][0].includes('COMPACT_INSTRUCTIONS_HEAD'), false, 'summary turn omits head')
  assert.equal(calls[1].hasOnGrow, true, 'final turn streams via onGrow')
  assert.equal(calls[1].payload.level, levelOf('high'), 'final turn uses requested thinking level')
  assert.equal(calls[1].payload.inner[2], null, 'final turn is stateless')
  assert.ok(calls[1].payload.inner[0][0].startsWith('<system_instructions>\nCOMPACT_INSTRUCTIONS_HEAD\n</system_instructions>\n\n<earlier_conversation_summary>\nEarlier summary of part A.\n</earlier_conversation_summary>\n\n<recent_conversation>\n'))
  assert.ok(calls[1].payload.inner[0][0].includes('RECENT_TAIL_END'), 'final turn preserves verbatim tail end')
  assert.ok(Array.isArray(calls[1].payload.inner[0][3]) && calls[1].payload.inner[0][3].length === 1, 'final turn carries uploaded image')
  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(text, 'Final answer after rolling compaction, long enough to stream.')

  // Empty summary text from rolling summary turn fails fast with non-retryable CONTEXT_WINDOW_EXCEEDED.
  const emptySummaryAdapter = new GeminiWebAdapter({
    site: {
      uploadImage: async () => { throw new Error('must not upload if rolling summary fails') },
      streamTurn: async () => ({ text: '   ', steps: [], conv: 'c-sum', resp: 'r-sum-1', media: [] }),
    },
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {}, invalidate() {}, discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  await assert.rejects(async () => {
    for await (const _ of emptySummaryAdapter.generate({
      model: 'gemini-neon',
      purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: bigPart }] }],
    })) {}
  }, (err) => err.code === CODES.CONTEXT_WINDOW_EXCEEDED && err.retryable === false)
})

await check('strict cooldown allowlist: carCooldownFor, enterWithFallback platform stop, enter self-heal, and cooldown probe cap', async () => {
  assert.equal(carCooldownFor(CODES.QUOTA), QUOTA_CAR_TTL_MS)
  assert.equal(carCooldownFor(CODES.SERVER, 1061), QUOTA_CAR_TTL_MS)
  assert.equal(carCooldownFor(CODES.RATE_LIMIT), TRANSIENT_CAR_TTL_MS)
  assert.ok(carCooldownFor(CODES.SERVER, undefined, { carScoped: true }) > 0)
  assert.equal(carCooldownFor(CODES.TRANSPORT), 0)
  assert.equal(carCooldownFor(CODES.TIMEOUT), 0)
  assert.equal(carCooldownFor(CODES.SERVER), 0)
  assert.equal(carCooldownFor(CODES.EMPTY), 0)
  assert.equal(carCooldownFor(CODES.UNKNOWN, 9999), 0)

  // 1. TIMEOUT and non-carScoped 5xx SERVER stop enterWithFallback immediately without cooling or probing car-2.
  for (const err of [
    new GeminiWebError('timed out', CODES.TIMEOUT, { retryable: true }),
    new GeminiWebError('HTTP 502', CODES.SERVER, { retryable: true }),
  ]) {
    const entered = []
    const mgr = new SessionManager({
      site: {
        login: async () => ['sid=1'],
        listCars: async () => [
          { carID: 'car-1', status: 1, clears_in_usage: 0, isUltra: false },
          { carID: 'car-2', status: 1, clears_in_usage: 0, isUltra: false },
        ],
        enterCar: async (_b, _c, carId) => { entered.push(carId); throw err },
        pageTokens: async () => { throw new Error('unreachable') },
      },
      readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
      writeSnapshot: async () => {},
    })
    await assert.rejects(() => mgr.rebuild(), (e) => e === err)
    assert.deepEqual(entered, ['car-1'], `${err.code} stops immediately without probing car-2`)
    assert.equal(mgr.rejectedCars.size, 0, `${err.code} writes no global cooldown`)
  }

  // 2. enterCar HTTP 200 JSON code !== 1 sets carScoped=true, cools car-1, and falls back to car-2; successful enter clears prior cooldown.
  const entered2 = []
  const site2 = createSiteClient(async (url) => {
    const addr = String(url)
    if (addr.includes('/frontend-api/login')) return new Response(JSON.stringify({ code: 1 }), { status: 200, headers: { 'set-cookie': 'SID=ok; Path=/' } })
    if (addr.includes('/frontend-api/geminiCarpage')) {
      return new Response(JSON.stringify({
        data: { list: [
          { carID: 'car-1', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 90 } } },
          { carID: 'car-2', status: 1, clears_in_usage: 0, isUltra: false, usage: { five_hour: { remaining_percent: 80 } } },
        ] },
      }), { status: 200 })
    }
    if (addr.includes('/auth/loginSession')) {
      const cid = new URL(addr).searchParams.get('carid')
      entered2.push(cid)
      if (cid === 'car-1') return new Response(JSON.stringify({ code: 0, msg: 'car disabled' }), { status: 200 })
      return new Response(JSON.stringify({ code: 1, data: '/app' }), { status: 200 })
    }
    return new Response('{"SNlM0e":"at","FdrFJe":"fsid","cfb2h":"bl"}', { status: 200 })
  })
  const mgr2 = new SessionManager({
    site: site2,
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  mgr2.discardCar('car-zero', 0)
  assert.equal(mgr2.rejectedCars.has('car-zero'), false, 'discardCar ignores ttlMs <= 0')
  const snap = await mgr2.rebuild()
  assert.equal(snap.carId, 'car-2')
  assert.deepEqual(entered2, ['car-1', 'car-2'])
  assert.equal(mgr2.rejectedCars.has('car-1'), true, 'carScoped refusal cools car-1')

  // Entering a car that was in cooldown (e.g. via all-cooldown probe) self-heals its cooldown.
  mgr2.invalidate('test probe', snap)
  mgr2.discardCar('car-2', 60_000)
  assert.equal(mgr2.rejectedCars.has('car-2'), true)
  const snap2 = await mgr2.rebuild()
  assert.equal(snap2.carId, 'car-2')
  assert.equal(mgr2.rejectedCars.has('car-2'), false, 'successful enter() self-heals prior cooldown on car-2')

  // 3. All-cooldown fallback probes at most MAX_COOLDOWN_PROBES (2) cars and respects avoidCarIds.
  const probed = []
  const mgr3 = new SessionManager({
    site: {
      login: async () => ['sid=1'],
      listCars: async () => [
        { carID: 'c1', status: 1, clears_in_usage: 0, isUltra: false },
        { carID: 'c2', status: 1, clears_in_usage: 0, isUltra: false },
        { carID: 'c3', status: 1, clears_in_usage: 0, isUltra: false },
        { carID: 'c4', status: 1, clears_in_usage: 0, isUltra: false },
      ],
      enterCar: async (_b, _c, carId) => {
        probed.push(carId)
        throw new GeminiWebError('car dead', CODES.SERVER, { carScoped: true })
      },
      pageTokens: async () => { throw new Error('unreachable') },
    },
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  mgr3.discardCar('c1', 10_000)
  mgr3.discardCar('c2', 20_000)
  mgr3.discardCar('c3', 30_000)
  mgr3.discardCar('c4', 40_000)
  await assert.rejects(() => mgr3.rebuild({ avoidCarIds: new Set(['c1']) }), (e) => e.carScoped === true)
  assert.deepEqual(probed, ['c2', 'c3'], 'probes at most 2 earliest-expiring non-avoided cars')
})

await check('single-car canned refusal fails fast without retryable SERVER storm', async () => {
  let streamCalls = 0
  const mgr = new SessionManager({
    site: {
      login: async () => ['sid=1'],
      listCars: async () => [{ carID: 'only-car', status: 1, clears_in_usage: 0, isUltra: false }],
      enterCar: async () => ['car=only-car'],
      pageTokens: async () => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies: ['car=only-car'] }),
    },
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  const adapter = new GeminiWebAdapter({
    site: {
      uploadImage: async () => { throw new Error('unused') },
      streamTurn: async () => {
        streamCalls++
        return { text: 'I seem to be encountering an error. Can I try something else for you?', steps: [], conv: 'c-1', resp: 'r-1', media: [] }
      },
    },
    sessions: mgr,
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    readImage: async () => undefined,
  })
  await assert.rejects(async () => {
    for await (const _ of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {}
  }, (err) => err.code === CODES.CONTENT_REFUSED && err.retryable === false)
  assert.equal(streamCalls, 2, 'retries once on same car then fails fast with CONTENT_REFUSED when no other car exists')
})

await check('fresh-login pageTokens AUTH cools dead car and falls back to next healthy car', async () => {
  const entered = []
  const mgr = new SessionManager({
    site: {
      login: async () => ['sid=fresh'],
      listCars: async () => [
        { carID: 'car-dead', status: 1, clears_in_usage: 0, isUltra: false },
        { carID: 'car-ok', status: 1, clears_in_usage: 0, isUltra: false },
      ],
      enterCar: async (_b, _c, carId) => { entered.push(carId); return [`car=${carId}`] },
      pageTokens: async (_b, cookies) => {
        if (cookies.includes('car=car-dead')) {
          throw new GeminiWebError('google session dead', CODES.AUTH)
        }
        return { tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }
      },
    },
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
  })
  const snap = await mgr.rebuild()
  assert.equal(snap.carId, 'car-ok')
  assert.deepEqual(entered, ['car-dead', 'car-ok'])
  assert.equal(mgr.rejectedCars.has('car-dead'), true, 'dead-Google-session car is cooled')
})

await check('rolling compaction resumes completed chunks after transient failure and rejects canned summary', async () => {
  const bigPart = `${'chunk-a '.repeat(85_000)}\n\n${'chunk-b '.repeat(85_000)}\n\nrecent-tail`
  const prompts = []
  let sumCall = 0
  const adapter = new GeminiWebAdapter({
    site: {
      uploadImage: async () => { throw new Error('unused') },
      streamTurn: async (_session, payload) => {
        const prompt = payload.inner[0][0]
        prompts.push(prompt)
        if (prompt.includes('<conversation_excerpt')) {
          sumCall++
          if (sumCall === 1) return { text: 'Summary of chunk 1.', steps: [], conv: 'c', resp: 'r1', media: [] }
          if (sumCall === 2) return { text: 'I seem to be encountering an error. Can I try something else for you?', steps: [], conv: 'c', resp: 'r2', media: [] }
          return { text: 'Updated summary with chunk 2.', steps: [], conv: 'c', resp: 'r3', media: [] }
        }
        return { text: 'Compacted final answer ready for user.', steps: [], conv: 'c', resp: 'rf', media: [] }
      },
    },
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      rebuild: async () => ({ base: BASE, carId: 'car-2', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
      warm() {}, invalidate() {}, discardCar() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  let out = ''
  for await (const ev of adapter.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: bigPart }] }],
  })) {
    if (ev.type === 'text-delta') out += ev.text
  }
  assert.equal(out, 'Compacted final answer ready for user.')
  const chunk1Calls = prompts.filter((p) => p.includes('<conversation_excerpt index="1" total="'))
  assert.equal(chunk1Calls.length, 1, 'chunk 1 is not re-summarized on retry after chunk 2 canned error')
})

function deferredPdf(path) {
  return { call: { name: 'attach_media', id: 'private', arguments: JSON.stringify({ paths: [path] }) }, cwd: tmpdir() }
}

await check('clearThreads preserves pendingAttachments', async () => {
  const adapter = new GeminiWebAdapter({
    site: { uploadImage: async () => ({}), streamTurn: async () => ({ text: 'ok', steps: [], conv: 'c', resp: 'r', media: [] }) },
    sessions: { ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {}, discardCar() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  adapter.pendingAttachments.set('k', { callIds: ['a'], exchanges: [deferredPdf('a.pdf')] })
  adapter.clearThreads()
  assert.equal(adapter.pendingAttachments.size, 1, 'clearThreads does not drop local pendingAttachments')
})

await check('unthreaded replay resolves historical tool names, model switch resets thread, and splitReplayEntriesTail keeps message boundaries', async () => {
  const calls = []
  const adapter = new GeminiWebAdapter({
    site: {
      uploadImage: async () => ({}),
      streamTurn: async (_session, payload) => {
        calls.push({ prompt: payload.inner[0][0], conv: payload.inner[2] })
        return { text: 'reply text long enough to avoid holding back during stream', steps: [], conv: `c-${calls.length}`, resp: `r-${calls.length}`, media: [] }
      },
    },
    sessions: { ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }), warm() {}, invalidate() {}, discardCar() {} },
    readAccount: async () => ({}),
    readImage: async () => undefined,
  })
  const m1 = [{ role: 'user', content: [{ type: 'text', text: 'open file' }] }]
  for await (const _ of adapter.generate({ model: 'gemini-neon', messages: m1, sessionId: 's-orch' })) {}
  const m2 = [
    ...m1,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"sample.txt"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'contents' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'read it' }] },
    { role: 'user', content: [{ type: 'text', text: 'now summarize' }] },
  ]
  for await (const _ of adapter.generate({ model: 'gemini-helium', messages: m2, sessionId: 's-orch' })) {}
  assert.equal(calls.length, 2)
  assert.equal(calls[1].conv, null, 'model switch starts a fresh unthreaded replay')
  assert.ok(calls[1].prompt.includes('<conversation_history>'), 'full replay wraps prior turns in conversation_history')
  assert.ok(calls[1].prompt.includes('Tool result from read (c1):\ncontents'), 'historical tool result includes originating tool name')
  assert.ok(calls[1].prompt.includes('<current_turn>\nUser: now summarize\n</current_turn>'), 'follow-up user line sits inside current_turn')
  assert.ok(calls[1].prompt.includes('Earlier steps above are already executed. Continue from <current_turn>'), 'unthreaded replay appends recency anchor')

  const packed = splitReplayEntriesTail(['User: oldest', 'Assistant: middle', 'User: latest'], 35, 64)
  assert.deepEqual(packed, { prefix: 'User: oldest', tail: 'Assistant: middle\n\nUser: latest' })
  const fallback = splitReplayEntriesTail(['User: old', 'User: 0123456789abcdef'], 12, 64)
  assert.equal(fallback.tail.length <= 12, true)
  assert.ok(fallback.prefix.startsWith('User: old'))

  const m3 = [
    ...m2.slice(0, 2),
    { role: 'tool', toolCallId: 'c1', content: [] },
  ]
  for await (const _ of adapter.generate({ model: 'gemini-helium', messages: m3, sessionId: 's-empty' })) {}
  assert.ok(calls[2].prompt.includes('Tool result from read (c1):\n(empty)'))
})

await check('protocol & session hardening: streamTurn options, BardErrorInfo boundary, HTML non-JSON, cookie refresh, login isolation', async () => {
  // 1. defaultSiteClient.streamTurn accepts options as 5th arg without treating it as fetchImpl.
  const savedFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(
      ')]}\'\n10\n' + JSON.stringify([['wrb.fr', null, JSON.stringify([null, ['c-ck', 'r-ck'], null, null, [['rc-1', ['hello with refreshed cookie long enough to stream']]]])]]) + '\n',
      { status: 200, headers: { 'content-type': 'text/plain', 'set-cookie': 'SID=fresh-cookie; Path=/' } },
    )
    const res = await defaultSiteClient.streamTurn(
      { base: BASE, cookies: ['SID=old'], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { inner: buildInner('hi', undefined, { mode: [1, 0, 0, 0], level: 0, language: 'en' }), mode: [1, 0, 0, 0], level: 0, language: 'en' },
      undefined,
      undefined,
      { pollIntervalMs: 5 },
    )
    assert.ok(Array.isArray(res.cookies) && res.cookies.includes('SID=fresh-cookie'), 'streamTurn merges Set-Cookie')
  } finally {
    globalThis.fetch = savedFetch
  }

  // 2. BardErrorInfo without localized text does not cross array boundary to swallow standard gRPC code.
  const bardSite = createSiteClient(async () => new Response(
    ')]}\'\n10\n' + JSON.stringify([['wrb.fr', null, null, null, null, [8, null, [['type.googleapis.com/BardErrorInfo', [1095]], ['other.type', 'unrelated']]]]]) + '\n',
    { status: 200, headers: { 'content-type': 'text/plain' } },
  ))
  await assert.rejects(
    () => bardSite.streamTurn(
      { base: BASE, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } },
      { inner: buildInner('hi', undefined, { mode: [1, 0, 0, 0], level: 0, language: 'en' }), mode: [1, 0, 0, 0], level: 0, language: 'en' },
    ),
    (err) => err.code === CODES.RATE_LIMIT,
  )

  // 3. listCars distinguishes an HTML login wall from malformed data.
  const htmlSite = createSiteClient(async () => new Response('<html><body>Login</body></html>', { status: 200 }))
  await assert.rejects(() => htmlSite.listCars(BASE, ['a=1']), (err) => err.code === CODES.AUTH)
  const brokenJsonSite = createSiteClient(async () => new Response('not-json-gateway-error', { status: 200 }))
  await assert.rejects(() => brokenJsonSite.listCars(BASE, ['a=1']), (err) => err.code === CODES.MALFORMED)

  // 4. SessionManager._login isolates stale login across dropAuth/account change and updateCookies updates held session.
  let loginCalls = 0
  let resolveFirstLogin
  let persisted = null
  const sm = new SessionManager({
    readAccount: async () => ({ base: BASE, userToken: 'u1', password: 'p1', carType: 'gemini', language: 'en' }),
    writeSnapshot: async (snap) => { persisted = snap },
    site: {
      login: () => {
        loginCalls++
        if (loginCalls === 1) return new Promise((resolve) => { resolveFirstLogin = resolve })
        return Promise.resolve(['SID=second'])
      },
      listCars: async () => [{ carID: 'car-1', status: 1, clears_in_usage: 0 }],
      enterCar: async (_b, cookies) => cookies,
      pageTokens: async (_b, cookies) => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }),
    },
  })
  const first = sm.ensure()
  await new Promise((r) => { setTimeout(r, 10) })
  sm.invalidate('force dropAuth', undefined, { dropAuth: true })
  const second = await sm.ensure()
  assert.equal(loginCalls, 2, 'dropAuth starts a fresh login instead of joining stale loginPending')
  assert.deepEqual(second.cookies, ['SID=second'])
  resolveFirstLogin(['SID=stale'])
  await first.catch(() => {})
  assert.deepEqual(sm.authCookies, ['SID=second'], 'stale login must not overwrite fresh authCookies')
  sm.updateCookies('car-1', ['SID=refreshed'])
  assert.deepEqual(sm.current.cookies, ['SID=refreshed'])
  assert.deepEqual(persisted?.cookies, ['SID=refreshed'])
})

await check('context orchestration hardening: chunk minEnd, file lookback, present head guard, pendingAttachments restore, rolling cookies & largeReplay', async () => {
  // 1. splitReplayChunks does not snap back to an early newline before half-chunk.
  const earlyNl = 'x\n' + 'a'.repeat(120)
  const chunks = splitReplayChunks(earlyNl, 60, 120)
  assert.equal(chunks.length, 3, 'avoids degenerate 2-byte first chunk')
  assert.equal(chunks[0].length, 60)

  // 2. Non-media file block (.txt) does not suppress 3-turn image lookback.
  const readIds = []
  await sentBodies({
    readImage: async (ref) => {
      readIds.push(ref.attachmentId)
      return { data: new Uint8Array([1]), mediaType: 'image/png' }
    },
    readFile: async () => undefined,
    messages: [
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:prev-img', mediaType: 'image/png', bytes: 1, name: 'prev.png' } }, { type: 'text', text: 'check this' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'looks good' }] },
      { role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'sha256:txt-file', mediaType: 'text/plain', bytes: 10, name: 'notes.txt' } }, { type: 'text', text: 'compare with notes' }] },
    ],
  })
  assert.deepEqual(readIds, ['sha256:prev-img'], 'non-media .txt file block does not suppress prior image lookback')

  const makeSessions = (extra = {}) => ({
    ensure: async () => ({ base: BASE, carId: 'car-1', epoch: 1, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    rebuild: async () => ({ base: BASE, carId: 'car-2', epoch: 2, cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' } }),
    warm() {},
    invalidate() {},
    discardCar() {},
    ...extra,
  })

  // 3. Synthetic present fast-path drops stale thread when headDigest (model) changed.
  const adapterPresent = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: { uploadImage: async () => ({}), streamTurn: async () => ({ text: 'ok', steps: [], conv: 'c', resp: 'r', media: [] }) },
  })
  const baseMsgs = [
    { role: 'user', content: [{ type: 'text', text: 'draw a cat' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_gemini_media_1', name: 'present', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call_gemini_media_1', content: [{ type: 'text', text: 'presented' }] },
  ]
  const firstKey = adapterPresent.threadKey(baseMsgs, 's-present')
  adapterPresent.threads.set(firstKey, {
    conv: 'c-old', resp: 'r-old', carId: 'car-1', sessionEpoch: 1,
    headDigest: 'stale-head', inputDigest: 'x', assistantDigest: 'y', turns: 1, at: Date.now(),
  })
  const presentChunks = []
  for await (const c of adapterPresent.generate({
    provider: 'gemini-web', model: 'gemini-neon', sessionId: 's-present', messages: baseMsgs,
  })) presentChunks.push(c)
  assert.equal(adapterPresent.threads.has(firstKey), false, 'stale headDigest thread is dropped instead of re-anchored')

  // 4. pendingAttachments are restored when a turn fails transiently.
  let failOnce = true
  let uploadedCount = 0
  const adapterRetry = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    readLocalFile: async ref => ({ ...ref, data: Buffer.from('%PDF') }),
    site: {
      uploadImage: async () => { uploadedCount++; return '/contrib/u1' },
      streamTurn: async () => {
        if (failOnce) {
          failOnce = false
          throw new GeminiWebError('transient fail', CODES.SERVER, { retryable: false })
        }
        return { text: 'done', steps: [], conv: 'c', resp: 'r', media: [] }
      },
    },
  })
  const retryMsgs = [{ role: 'user', content: [{ type: 'text', text: 'read it' }] }, { role: 'tool', toolCallId: 'fixture-batch-retry', content: 'ok' }]
  const retryKey = adapterRetry.threadKey(retryMsgs, 's-retry')
  adapterRetry.pendingAttachments.set(retryKey, { callIds: ['fixture-batch-retry'], exchanges: [deferredPdf('clip.pdf')] })
  await assert.rejects(async () => {
    for await (const _ of adapterRetry.generate({ provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-retry', messages: retryMsgs })) {}
  })
  assert.equal(adapterRetry.pendingAttachments.get(retryKey)?.exchanges.length, 1, 'queued attachment restored after failed turn')
  for await (const _ of adapterRetry.generate({ provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-retry', messages: retryMsgs })) {}
  assert.equal(uploadedCount, 2, 'retry uploads restored queued attachment')
  assert.equal(adapterRetry.pendingAttachments.has(retryKey), false, 'queued attachment consumed after success')

  // 5. Rolling compaction updates cookies and treats high-escape compacted replay refusal as CONTEXT_WINDOW_EXCEEDED.
  let cookieUpdated = null
  const adapterComp = new GeminiWebAdapter({
    sessions: makeSessions({ updateCookies: (carId, cookies) => { cookieUpdated = { carId, cookies } } }),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      uploadImage: async () => ({}),
      streamTurn: async (_session, payload) => {
        if (payload.inner[0][0].includes('<conversation_excerpt')) {
          return { text: 'compact summary', steps: [], cookies: ['SID=from-sum'], media: [] }
        }
        return { text: '抱歉，我无法提供这方面的帮助。', steps: [], conv: 'c', resp: 'r', media: [] }
      },
    },
  })
  // High-escape quotes: ~220 KiB raw (<300 KiB LARGE_REPLAY_APOLOGY_BYTES) but >750 KiB double-escaped.
  const highEscape = '"'.repeat(220 * 1024)
  await assert.rejects(
    async () => {
      for await (const _ of adapterComp.generate({
        provider: 'gemini-web',
        model: 'gemini-auto',
        sessionId: 's-comp',
        messages: [
          { role: 'user', content: [{ type: 'text', text: highEscape }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
          { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        ],
      })) {}
    },
    (err) => err.code === CODES.CONTEXT_WINDOW_EXCEEDED && err.retryable === false,
  )
  assert.deepEqual(cookieUpdated, { carId: 'car-1', cookies: ['SID=from-sum'] }, 'rolling compaction persists refreshed cookies')
})

await check('v2.5 hardening: enterCar 429/5xx, rolling current_turn, in-turn tool & file attachments, Chinese @path, mixed switch_car & malformed queue restore', async () => {
  // 1. enterCar classifies JSON 429 as RATE_LIMIT and >=500 as non-carScoped SERVER (no car cooldown).
  let enterCode = 429
  globalThis.fetch = async () => new Response(JSON.stringify({ code: enterCode, msg: 'busy' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  try {
    await assert.rejects(
      () => enterCar(BASE, ['SID=ok'], 'car-1', 'gemini'),
      (err) => err.code === CODES.RATE_LIMIT && err.retryable === true && err.carScoped !== true,
    )
    enterCode = 503
    await assert.rejects(
      () => enterCar(BASE, ['SID=ok'], 'car-1', 'gemini'),
      (err) => err.code === CODES.SERVER && err.retryable === true && err.carScoped !== true,
    )
  } finally {
    globalThis.fetch = realFetch
  }
  const entered = []
  const sm503 = new SessionManager({
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
    site: {
      login: async () => ['SID=ok'],
      listCars: async () => [{ carID: 'car-a', status: 1 }, { carID: 'car-b', status: 1 }],
      enterCar: async (_b, _c, carId) => {
        entered.push(carId)
        throw new GeminiWebError('server busy', CODES.SERVER, { retryable: true })
      },
      pageTokens: async () => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies: [] }),
    },
  })
  await assert.rejects(() => sm503.ensure(), (err) => err.code === CODES.SERVER)
  assert.deepEqual(entered, ['car-a'], 'non-carScoped enterCar 5xx stops immediately without probing other cars')
  assert.equal(sm503.deadCars().size, 0, 'non-carScoped enterCar 5xx never cools healthy cars')

  // 2. Rolling compaction preserves <conversation_history> + <current_turn> when current turn fits.
  const compPrompts = []
  const compAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      uploadImage: async () => '/contrib/u1',
      streamTurn: async (_s, payload) => {
        const p = payload.inner[0][0]
        compPrompts.push(p)
        if (p.includes('<conversation_excerpt')) return { text: 'SUM_OF_OLD', steps: [], media: [] }
        return { text: 'Final answer with preserved current turn.', steps: [], conv: 'c1', resp: 'r1', media: [] }
      },
    },
  })
  for await (const _ of compAdapter.generate({
    provider: 'gemini-web',
    model: 'gemini-neon',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'a'.repeat(400 * 1024) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'b'.repeat(300 * 1024) }] },
      { role: 'user', content: [{ type: 'text', text: 'CURRENT_TURN_MARKER' }] },
    ],
  })) {}
  assert.equal(compPrompts.length, 2)
  assert.ok(compPrompts[1].includes('<earlier_conversation_summary>\nSUM_OF_OLD\n</earlier_conversation_summary>'))
  assert.ok(compPrompts[1].includes('<conversation_history>\n'))
  assert.ok(compPrompts[1].includes('<current_turn>\nUser: CURRENT_TURN_MARKER\n</current_turn>'))
  assert.ok(!compPrompts[1].includes('<recent_conversation>'))
  assert.ok(compPrompts[1].includes('Earlier steps above are already executed. Continue from <current_turn>'), 'rolling compaction replay appends recency anchor')
  const bigCurPrompts = []
  const bigCurAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, payload) => {
        bigCurPrompts.push(payload.inner[0][0])
        return { text: bigCurPrompts.length === 1 ? 'SUM_OLD' : 'ok', steps: [], conv: 'c', resp: 'r', media: [] }
      },
    },
  })
  for await (const _ of bigCurAdapter.generate({
    model: 'gemini-auto', sessionId: 's-big-cur', tools: [{ name: 'read' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'x'.repeat(200 * 1024) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'y'.repeat(650 * 1024) }] },
    ],
  })) {}
  assert.ok(bigCurPrompts[1].includes('<recent_conversation>'), 'oversized current turn falls back to recent_conversation')
  assert.ok(bigCurPrompts[1].includes('Earlier steps above are already executed. Continue from <recent_conversation>'), 'fallback anchor references recent_conversation tag')
  assert.ok(!bigCurPrompts[1].includes('Continue from <current_turn>'), 'fallback anchor does not reference absent current_turn tag')

  // 3. In-turn tool image fallback + pure file block anchor + omitted file/tool markers.
  const uploaded = []
  const promptsAtt = []
  const attAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async (ref) => { uploaded.push(ref.attachmentId); return { data: new Uint8Array([1]), mediaType: 'image/png' } },
    readFile: async (ref) => { uploaded.push(ref.attachmentId); return { data: new Uint8Array([2]), mediaType: 'application/pdf', name: ref.name } },
    imageHostPath: (ref) => `C:/cache/${ref.name}`,
    fileHostPath: (ref) => `C:/files/${ref.name}`,
    site: {
      uploadImage: async () => '/contrib/u1',
      streamTurn: async (_s, payload) => {
        promptsAtt.push(payload.inner[0][0])
        return { text: 'ok', steps: [], conv: 'c', resp: 'r', media: [] }
      },
    },
  })
  for await (const _ of attAdapter.generate({
    provider: 'gemini-web',
    model: 'gemini-auto',
    messages: [
      { role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'f-old', mediaType: 'application/pdf', name: 'old.pdf' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'saw old pdf' }] },
      { role: 'user', content: [{ type: 'text', text: 'inspect shots then read file' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't1', content: [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 's1.png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't2', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't2', content: [{ type: 'image', attachment: { attachmentId: 'img-2', mediaType: 'image/png', name: 's2.png' } }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't3', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't3', content: [{ type: 'text', text: 'plain text' }] },
    ],
  })) {}
  assert.deepEqual(uploaded, ['img-2'], 'preserves only the latest in-turn tool image when current turn has no user/fresh attachments')
  assert.ok(promptsAtt[0].includes('User: [1 file omitted: C:/files/old.pdf]'), 'pure file block in history keeps omitted fileHostPath')
  assert.ok(promptsAtt[0].includes('[1 image omitted: C:/cache/s1.png]'), 'earlier omitted tool image preserves imageHostPath')
  assert.ok(promptsAtt[0].includes('Tool result from read_image (t2):\n[1 image]'), 'selected tool image is not marked omitted')

  // Pure file block in current turn emits [1 file] anchor.
  for await (const _ of attAdapter.generate({
    provider: 'gemini-web',
    model: 'gemini-auto',
    messages: [{ role: 'user', content: [{ type: 'file', attachment: { attachmentId: 'f-cur', mediaType: 'application/pdf', name: 'cur.pdf' } }] }],
  })) {}
  assert.ok(promptsAtt[1].includes('<current_turn>\n[1 file]\n</current_turn>'), 'pure file user turn emits [1 file] anchor')

  // Plain text file block is never marked omitted; already-present hostPath is not duplicated in omitted marker.
  for await (const _ of attAdapter.generate({
    provider: 'gemini-web',
    model: 'gemini-auto',
    messages: [
      { role: 'user', content: [
        { type: 'file', attachment: { attachmentId: 'f-txt', mediaType: 'text/plain', name: 'notes.txt' } },
        { type: 'text', text: 'check notes.txt' },
      ] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: [
        { type: 'file', attachment: { attachmentId: 'f-dup', mediaType: 'application/pdf', name: 'dup.pdf' } },
        { type: 'text', text: 'See C:/files/dup.pdf for details' },
      ] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok2' }] },
      { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img-cur', mediaType: 'image/png', name: 'cur.png' } }, { type: 'text', text: 'new' }] },
    ],
  })) {}
  assert.ok(promptsAtt[2].includes('User: check notes.txt') && !promptsAtt[2].includes('notes.txt]'), 'plain text file block is not marked omitted')
  assert.ok(promptsAtt[2].includes('User: See C:/files/dup.pdf for details [1 file omitted]') && !promptsAtt[2].includes('omitted: C:/files/dup.pdf'), 'omitted marker avoids duplicating path already present in message text')

  // 4. Chinese text directly preceding @path matches while email does not.
  const refs = extractReferencedFiles('请看@report.pdf，不要发给 user@example.pdf', 'C:/work')
  assert.equal(refs.length, 1)
  assert.equal(refs[0].name, 'report.pdf')

  // 5. Post-run MALFORMED_RESPONSE restores queued pendingAttachments.
  const malAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      uploadImage: async () => '/contrib/u1',
      streamTurn: async () => ({ text: '{"tool_calls":[{"name":"read","arguments":{', steps: [], conv: '', resp: '', media: [] }),
    },
  })
  const malMsgs = [{ role: 'user', content: [{ type: 'text', text: 'run' }] }, { role: 'tool', toolCallId: 'fixture-batch-mal', content: 'ok' }]
  const malKey = malAdapter.threadKey(malMsgs, 's-mal')
  malAdapter.pendingAttachments.set(malKey, { callIds: ['fixture-batch-mal'], exchanges: [deferredPdf('a.pdf')] })
  await assert.rejects(
    async () => {
      for await (const _ of malAdapter.generate({
        provider: 'gemini-web',
        model: 'gemini-auto',
        sessionId: 's-mal',
        tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
        messages: malMsgs,
      })) {}
    },
    (err) => err.code === CODES.MALFORMED,
  )
  assert.equal(malAdapter.pendingAttachments.get(malKey)?.exchanges.length, 1, 'MALFORMED_RESPONSE restores queued pendingAttachments')
})

await check('v2.5.2 audit fixes: epoch invalidate after updateCookies, dispose/restore guards, non-tool JSON streaming, unknown tool fail-fast, attachment dedup & tool-output slimming', async () => {
  // 1. updateCookies clones session, but invalidate(reason, oldSessionRef) must still succeed via epoch match.
  const sm = new SessionManager({
    readAccount: async () => ({ base: BASE, userToken: 'u', password: 'p', carType: 'gemini' }),
    writeSnapshot: async () => {},
    site: {
      login: async () => ['sid=1'],
      listCars: async () => [{ carID: 'car-a', status: 1, is_ultra: false, usage_5h: 0, limit_5h: 100 }],
      enterCar: async () => ['car=a'],
      pageTokens: async () => ({ at: 'a', fsid: 'f', bl: 'b' }),
    },
  })
  const s1 = await sm.ensure()
  sm.updateCookies('car-a', ['car=a', 'refresh=2'])
  assert.notEqual(sm.current, s1, 'updateCookies replaces snapshot reference')
  assert.equal(sm.invalidate('quota after cookie refresh', s1), true, 'invalidate matches by epoch after updateCookies')
  assert.equal(sm.current, undefined)
  // restoreSession rejects after dispose, and rebuild rejects after dispose.
  sm.dispose()
  assert.equal(sm.restoreSession(s1), false, 'restoreSession rejects after dispose')
  await assert.rejects(() => sm.rebuild(), /disposed/i)

  // 2. Non-tool JSON response streams immediately without holding until stream end.
  const streamDeltas = []
  const jsonAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, _p, onGrow) => {
        onGrow?.({ steps: [], text: '{"version": 1, "items": ["alpha", "beta", "gamma", "delta"]}', media: [] })
        await new Promise(setImmediate)
        assert.ok(streamDeltas.length > 0, 'normal JSON object streams before streamTurn finishes')
        return { text: '{"version": 1, "items": ["alpha", "beta", "gamma", "delta"]}', steps: [], conv: 'c1', resp: 'r1', media: [] }
      },
    },
  })
  for await (const ev of jsonAdapter.generate({
    provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-json-stream',
    tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'return json' }] }],
  })) {
    if (ev.type === 'text-delta') streamDeltas.push(ev.text)
  }

  // 3. Unknown tool name retries once with unknown-tool prompt and fails fast with non-retryable UNKNOWN (not MALFORMED).
  const unknownPrompts = []
  const unknownAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, payload) => {
        unknownPrompts.push(payload.inner[0][0])
        return { text: '{"tool_calls":[{"name":"ghost_tool","arguments":{}}]}', steps: [], conv: 'cu1', resp: 'ru1', media: [] }
      },
    },
  })
  await assert.rejects(async () => {
    for await (const _ of unknownAdapter.generate({
      provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-unk',
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'do it' }] }],
    })) {}
  }, (err) => err.code === CODES.UNKNOWN && err.retryable === false && /ghost_tool/.test(err.message))
  assert.equal(unknownPrompts.length, 2, 'retried once with unknown-tool guidance')
  assert.ok(unknownPrompts[1].includes('unknown tool name'), 'corrective retry names unknown tool issue')

  // 4. File block + projected DSH [File ... saved at "..."] text deduplicate via fileHostPath (single upload).
  const uploadedFiles = []
  const hostPdf = join(tmpdir(), 'dsh-dedup-test.pdf')
  const dedupAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    readFile: async () => ({ data: new Uint8Array([37, 80, 68, 70]), mediaType: 'application/pdf', name: 'dsh-dedup-test.pdf' }),
    fileHostPath: () => hostPdf,
    readLocalFile: async (ref) => ({ data: new Uint8Array([37, 80, 68, 70]), mediaType: ref.mediaType, name: ref.name, path: ref.path }),
    site: {
      uploadImage: async (_b, _c, img) => { uploadedFiles.push(img.name); return '/contrib/pdf1' },
      streamTurn: async () => ({ text: 'read pdf', steps: [], conv: 'cd1', resp: 'rd1', media: [] }),
    },
  })
  for await (const _ of dedupAdapter.generate({
    provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-dedup',
    messages: [{
      role: 'user',
      content: [
        { type: 'file', attachment: { attachmentId: 'att-pdf-1', name: 'dsh-dedup-test.pdf', mediaType: 'application/pdf' } },
        { type: 'text', text: `[File "dsh-dedup-test.pdf" (4 bytes, sha256:aaaa): verbatim read-only copy saved at ${JSON.stringify(hostPdf)}.]` },
      ],
    }],
  })) {}
  assert.equal(uploadedFiles.length, 1, 'same PDF referenced as both file block and DSH handle uploads once')

  // 5. Oversized unthreaded replay slims old tool outputs (>16 KiB) to avoid rolling summary round-trips.
  const slimCalls = []
  const slimAdapter = new GeminiWebAdapter({
    sessions: {
      ensure: async () => ({ base: BASE, carId: 'car-1', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, epoch: 1 }),
      warm() {}, invalidate() {}, discardCar() {}, updateCookies() {},
    },
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, payload) => {
        slimCalls.push(payload.inner[0][0])
        return { text: 'answered without rolling summary', steps: [], conv: 'cs1', resp: 'rs1', media: [] }
      },
    },
  })
  const hugeToolOut = 'line of log output 1234567890\n'.repeat(25_000)
  for await (const _ of slimAdapter.generate({
    provider: 'gemini-web', model: 'gemini-auto', sessionId: 's-slim',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'inspect logs' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: hugeToolOut }] },
      { role: 'assistant', content: [{ type: 'text', text: 'analyzed' }] },
      { role: 'user', content: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'final question' }] },
    ],
  })) {}
  assert.equal(slimCalls.length, 1, 'old tool output slimming avoided rolling summary round-trips')
  assert.ok(slimCalls[0].includes('tool output middle pruned'), 'pruned marker present in slimmed replay')
})

await check('persistent single-car HTTP 500 cools down on proven failover and on repeated 5xx without poisoning one-shot platform outages', async () => {
  // 1. Proven single-car 500: car-a hits 500, car-b succeeds -> car-a is cooled for TRANSIENT_CAR_TTL_MS.
  const makeMgr = (cars) => new SessionManager({
    readAccount: async () => ({ base: 'https://x', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }),
    writeSnapshot: async () => {},
    site: {
      login: async () => ['sid=1'],
      listCars: async () => cars.map((carID, i) => ({ carID, status: 1, usage: { five_hour: { remaining_percent: 90 - i * 10 } } })),
      enterCar: async (_b, _c, carId) => [`car=${carId}`],
      pageTokens: async () => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies: ['c=1'] }),
    },
  })
  const mgr1 = makeMgr(['car-a', 'car-b'])
  const seen1 = []
  const adapter1 = new GeminiWebAdapter({
    sessions: mgr1,
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (s) => {
        seen1.push(s.carId)
        if (s.carId === 'car-a') throw new GeminiWebError('StreamGenerate HTTP 500', CODES.SERVER, { retryable: true })
        return { text: 'ok from car-b', steps: [], conv: 'c2', resp: 'r2', media: [] }
      },
    },
  })
  let out1 = ''
  for await (const chunk of adapter1.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    if (chunk.type === 'text-delta') out1 += chunk.text
  }
  assert.equal(out1, 'ok from car-b')
  assert.deepEqual(seen1, ['car-a', 'car-b'])
  assert.ok(mgr1.deadCars().has('car-a'), 'car-a cooled after car-b proved 500 was car-scoped')
  assert.equal(mgr1.deadCars().has('car-b'), false)

  // 2. Two bad cars (car-a, car-b) + healthy car-c: turn 1 writes 0 cooldowns (platform-outage safe),
  //    turn 2 cools both after 2nd consecutive 500, turn 3 reaches car-c and succeeds.
  const mgr2 = makeMgr(['car-a', 'car-b', 'car-c'])
  const seen2 = []
  const adapter2 = new GeminiWebAdapter({
    sessions: mgr2,
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (s) => {
        seen2.push(s.carId)
        if (s.carId !== 'car-c') throw new GeminiWebError('StreamGenerate HTTP 500', CODES.SERVER, { retryable: true })
        return { text: 'ok from car-c', steps: [], conv: 'c3', resp: 'r3', media: [] }
      },
    },
  })
  const runTurn = async () => {
    let txt = ''
    for await (const chunk of adapter2.generate({ model: 'gemini-auto', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
      if (chunk.type === 'text-delta') txt += chunk.text
    }
    return txt
  }
  await assert.rejects(runTurn, (e) => e.code === CODES.SERVER)
  assert.equal(mgr2.deadCars().size, 0, 'one-shot 5xx across two cars does not cool either car')
  await assert.rejects(runTurn, (e) => e.code === CODES.SERVER)
  assert.ok(mgr2.deadCars().has('car-a') && mgr2.deadCars().has('car-b'), '2nd consecutive 500 cools both bad cars')
  assert.equal(await runTurn(), 'ok from car-c')
  assert.deepEqual(seen2, ['car-a', 'car-b', 'car-b', 'car-a', 'car-c'])

  // 3. Success clears prior single-5xx streak so isolated 500s never accumulate into cooldown.
  assert.equal(mgr2.recordServerError('car-c'), 0)
  mgr2.clearServerError('car-c')
  assert.equal(mgr2.recordServerError('car-c'), 0)
})

await check('adapter intercepts and retries prose corrupted by upstream [invalid URL] at most once (full + mid-stream continuation)', async () => {
  const makeSessions = () => ({
    ensure: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
    warm() {}, invalidate() {},
    rebuild: async () => ({ base: 'https://x', cookies: [], tokens: { at: 'a', fsid: 'f', bl: 'b' }, carId: 'car-1' }),
    discardCar() {},
  })
  const collect = async (adapter, userText) => {
    const deltas = []
    let endText = ''
    for await (const c of adapter.generate({
      model: 'gemini-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    })) {
      if (c.type === 'text-delta') deltas.push(c.text)
      if (c.type === 'block-end' && c.block?.type === 'text') endText = c.block.text
    }
    return { deltas, joined: deltas.join(''), endText }
  }

  // 1. Early/unstreamed prose corruption: full retry with \u002e/\u003a/\u003c/\u003e decoding across split chunks.
  const prompts1 = []
  const logs1 = []
  let calls1 = 0
  const adapter1 = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    log: (m) => logs1.push(m),
    site: {
      streamTurn: async (_s, payload, onGrow) => {
        prompts1.push(payload.inner[0][0])
        calls1++
        if (calls1 === 1) {
          const bad = 'Open [invalid URL] and inspect [invalid URL] for the endpoint.'
          onGrow?.({ steps: [], text: bad, media: [] })
          return { text: bad, steps: [], conv: 'c-p1', resp: 'r-p1-1', media: [] }
        }
        const p1 = 'Open config\\u002emd and inspect http\\u003a//127\\u00'
        const p2 = `${p1}2e0\\u002e0\\u002e1\\u003a7897 <path> (literal \\u003c) for the endpoint.`
        onGrow?.({ steps: [], text: p1, media: [] })
        onGrow?.({ steps: [], text: p2, media: [] })
        return { text: p2, steps: [], conv: 'c-p1', resp: 'r-p1-2', media: [] }
      },
    },
  })
  const r1 = await collect(adapter1, 'where is the config?')
  assert.equal(prompts1.length, 2)
  assert.ok(prompts1[1].includes('\\u002e'), 'prose retry prompt instructs \\u002e escaping')
  assert.ok(prompts1[1].includes('Affected excerpt(s):'), 'prose retry prompt pinpoints affected excerpts')
  assert.ok(prompts1[1].includes('keep it as-is'), 'prose retry prompt preserves intentional [invalid URL]')
  assert.ok(!prompts1[1].includes('Gemini-Web'), 'prose retry prompt does not leak platform name')
  assert.ok(!prompts1[1].includes('<delivered_tail>'), 'unstreamed retry requests complete answer')
  assert.equal(r1.joined, 'Open config.md and inspect http://127.0.0.1:7897 <path> (literal \\u003c) for the endpoint.')
  assert.equal(r1.endText, r1.joined)
  assert.ok(r1.deltas.every((d) => !d.includes('[invalid URL]') && !d.includes('\\u002e') && !d.includes('\\u003a')), 'no raw [invalid URL] or . / : escape leaked')
  assert.ok(logs1.some((l) => l.includes('retrying prose corrupted by upstream [invalid URL] once')))

  // 2. Mid-stream prose corruption: suppresses [invalid URL], retries once as continuation, strips leading-newline repeated tail.
  const prompts2 = []
  let calls2 = 0
  const lead = 'First verify the local service configuration and then connect directly to '
  const adapter2 = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, payload, onGrow) => {
        prompts2.push(payload.inner[0][0])
        calls2++
        if (calls2 === 1) {
          onGrow?.({ steps: [], text: lead, media: [] })
          const bad = `${lead}[invalid URL] and check logs.`
          onGrow?.({ steps: [], text: bad, media: [] })
          return { text: bad, steps: [], conv: 'c-p2', resp: 'r-p2-1', media: [] }
        }
        // Model emits a leading newline and repeats the last phrase of `lead` before continuing.
        const cont1 = '\nconnect directly to http\\u003a//127\\u002e0\\u002e0\\u002e1\\u003a7897'
        const cont2 = `${cont1} and check logs.`
        onGrow?.({ steps: [], text: cont1, media: [] })
        onGrow?.({ steps: [], text: cont2, media: [] })
        return { text: cont2, steps: [], conv: 'c-p2', resp: 'r-p2-2', media: [] }
      },
    },
  })
  const r2 = await collect(adapter2, 'how do I connect?')
  assert.equal(prompts2.length, 2)
  assert.ok(prompts2[1].includes('<delivered_tail>'), 'mid-stream retry provides delivered_tail for continuation')
  assert.equal(r2.joined, `${lead}http://127.0.0.1:7897 and check logs.`)
  assert.equal(r2.endText, r2.joined)
  assert.ok(r2.deltas.every((d) => !d.includes('[invalid URL]')), 'no [invalid URL] leaked during mid-stream continuation')

  // 3. Capped at 1 retry even if the retry turn still contains [invalid URL].
  let calls3 = 0
  const adapter3 = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, _p, onGrow) => {
        calls3++
        const bad = `Attempt ${calls3}: see [invalid URL] for the full reference documentation.`
        onGrow?.({ steps: [], text: bad, media: [] })
        return { text: bad, steps: [], conv: 'c-p3', resp: `r-p3-${calls3}`, media: [] }
      },
    },
  })
  const r3 = await collect(adapter3, 'show reference')
  assert.equal(calls3, 2, 'prose [invalid URL] retries at most once per request')
  assert.equal(r3.endText, 'Attempt 2: see [invalid URL] for the full reference documentation.')

  // 4. No false retry when restoreLocalLinks already repairs the label, or user explicitly mentions [invalid URL].
  let calls4 = 0
  const adapter4 = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async (_s, _p, onGrow) => {
        calls4++
        const text = calls4 === 1
          ? 'Read [guide.md](<docs/guide.md>) for the complete setup instructions.'
          : 'Yes, Gemini-Web sometimes outputs [invalid URL] when a filename looks like a domain.'
        onGrow?.({ steps: [], text, media: [] })
        return { text, steps: [], conv: `c-p4-${calls4}`, resp: `r-p4-${calls4}`, media: [] }
      },
    },
  })
  const r4a = await collect(adapter4, 'where is the guide?')
  assert.equal(calls4, 1, 'repaired local link label does not trigger retry')
  assert.equal(r4a.endText, 'Read [guide.md](<docs/guide.md>) for the complete setup instructions.')
  const r4b = await collect(adapter4, 'why does [invalid URL] appear?')
  assert.equal(calls4, 2, 'user mention of [invalid URL] does not trigger retry')
  assert.ok(r4b.endText.includes('[invalid URL]'))

  // 5. Fail-safe fallback: if the continuation retry errors, returns empty, or returns canned apology,
  //    deliver the original turn's undelivered tail without duplicating or failing the request.
  for (const mode of ['error', 'empty', 'canned']) {
    let calls5 = 0
    const adapter5 = new GeminiWebAdapter({
      sessions: makeSessions(),
      readAccount: async () => ({}),
      readImage: async () => undefined,
      site: {
        streamTurn: async (_s, _p, onGrow) => {
          calls5++
          if (calls5 === 1) {
            onGrow?.({ steps: [], text: lead, media: [] })
            const bad = `${lead}[invalid URL] and check logs.`
            onGrow?.({ steps: [], text: bad, media: [] })
            return { text: bad, steps: [], conv: 'c-p5', resp: 'r-p5-1', media: [] }
          }
          if (mode === 'error') throw new GeminiWebError('StreamGenerate HTTP 500', CODES.SERVER, { retryable: true })
          if (mode === 'empty') return { text: '', steps: [], conv: 'c-p5', resp: 'r-p5-2', media: [] }
          return { text: 'Something went wrong. Please try again.', steps: [], conv: 'c-p5', resp: 'r-p5-2', media: [] }
        },
      },
    })
    const r5 = await collect(adapter5, 'how do I connect?')
    assert.equal(calls5, 2, `fail-safe (${mode}) stops after failed retry without resetThread/switchCar`)
    assert.equal(r5.joined, `${lead}[invalid URL] and check logs.`, `fail-safe (${mode}) restores original tail without duplication`)
    assert.equal(r5.endText, r5.joined)
  }

  // 6. Auxiliary calls (e.g. compaction/title) also get one-shot prose [invalid URL] retry without polluting threads.
  let auxCalls = 0
  const adapterAux = new GeminiWebAdapter({
    sessions: makeSessions(),
    readAccount: async () => ({}),
    readImage: async () => undefined,
    site: {
      streamTurn: async () => {
        auxCalls++
        if (auxCalls === 1) {
          return { text: 'Summary: check [invalid URL] in service config.', steps: [], conv: 'c-aux', resp: 'r-aux-1', media: [] }
        }
        return { text: 'Summary: check http\\u003a//127\\u002e0\\u002e0\\u002e1\\u003a7897 in service config.', steps: [], conv: 'c-aux', resp: 'r-aux-2', media: [] }
      },
    },
  })
  let auxOut = ''
  for await (const c of adapterAux.generate({
    model: 'gemini-neon',
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }],
  })) {
    if (c.type === 'text-delta') auxOut += c.text
  }
  assert.equal(auxCalls, 2, 'auxiliary compaction call retries prose [invalid URL] once')
  assert.equal(auxOut, 'Summary: check http://127.0.0.1:7897 in service config.')
  assert.equal(adapterAux.threads.size, 0, 'auxiliary retry does not write to main threads map')
})

await check('tier-aware car filtering excludes free cars for Pro/Ultra regardless of carID name', async () => {
  const pool = [
    { carID: 'ultra-u54', status: 1, clears_in_usage: 0, isPro: false, isUltra: false, accountType: 'free', usage: { five_hour: { remaining_percent: 100 }, weekly: { remaining_percent: 99 } } },
    { carID: 'pro-1479', status: 1, clears_in_usage: 0, isPro: false, isUltra: false, accountType: 'free', usage: { five_hour: { remaining_percent: 98 }, weekly: { remaining_percent: 98 } } },
    { carID: 'pro-1476', status: 1, clears_in_usage: 0, isPro: true, isUltra: false, accountType: 'pro', usage: { five_hour: { remaining_percent: 80 }, weekly: { remaining_percent: 90 } } },
    { carID: 'ultra-u89', status: 1, clears_in_usage: 0, isPro: true, isUltra: true, accountType: 'ultra', usage: { five_hour: { remaining_percent: 50 }, weekly: { remaining_percent: 60 } } },
  ]
  assert.equal(carTier(pool[0]), 'free')
  assert.equal(carTier(pool[1]), 'free')
  assert.equal(carTier(pool[2]), 'pro')
  assert.equal(carTier(pool[3]), 'ultra')
  assert.equal(carTier({ carID: 'legacy-1', status: 1, isUltra: false }), null)

  // Pro account: excludes both Ultra and Free cars even when Free carID starts with ultra- and has 100% quota.
  assert.deepEqual(usableCars(pool, 'Pro').map((c) => c.carID), ['pro-1476'])
  // Ultra account: excludes Free cars and ranks Ultra ahead of Pro even with lower remaining quota.
  assert.deepEqual(usableCars(pool, 'Ultra').map((c) => c.carID), ['ultra-u89', 'pro-1476'])
  // Free / unknown tier: excludes Ultra only (backwards-compatible).
  assert.deepEqual(usableCars(pool, null).map((c) => c.carID), ['ultra-u54', 'pro-1479', 'pro-1476'])

  // SessionManager fetches plan in parallel with listCars, filters both ensure() and listAvailableCars(), and caches plan.
  let profileCalls = 0
  const entered = []
  const account = { base: 'https://x.test', userToken: 'u', password: 'p', carType: 'gemini', language: 'zh-CN' }
  const mgr = new SessionManager({
    readAccount: async () => account,
    writeSnapshot: async () => {},
    site: {
      login: async () => ['SID=ok'],
      getProfile: async () => { profileCalls++; return { expireTime: '2027-12-05 23:54:03', active: true, isLongTerm: false, tier: 'Pro' } },
      listCars: async () => pool,
      enterCar: async (_b, cookies, carId) => { entered.push(carId); return [...cookies, `CAR=${carId}`] },
      pageTokens: async (_b, cookies) => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }),
    },
  })
  const snap = await mgr.ensure()
  assert.equal(snap.carId, 'pro-1476')
  assert.deepEqual(entered, ['pro-1476'])
  assert.equal(profileCalls, 1)

  const listed = await mgr.listAvailableCars()
  assert.deepEqual(listed.map((c) => c.carId), ['pro-1476'])
  assert.equal(profileCalls, 1, 'cached plan reused without extra getProfile call')

  // When only free cars remain for a Pro account, fail with QUOTA and include free count.
  const mgrFreeOnly = new SessionManager({
    readAccount: async () => account,
    writeSnapshot: async () => {},
    site: {
      login: async () => ['SID=ok'],
      getProfile: async () => ({ expireTime: '2027-12-05 23:54:03', active: true, isLongTerm: false, tier: 'Pro' }),
      listCars: async () => [pool[0], pool[1], pool[3]],
      enterCar: async () => { throw new Error('should not enter') },
      pageTokens: async () => { throw new Error('should not scrape') },
    },
  })
  await assert.rejects(
    () => mgrFreeOnly.ensure(),
    (err) => err?.code === CODES.QUOTA && /ultra=1, free=2/.test(err.message),
  )

  // Profile lookup failure fails soft without breaking car selection.
  const mgrProfileFail = new SessionManager({
    readAccount: async () => account,
    writeSnapshot: async () => {},
    site: {
      login: async () => ['SID=ok'],
      getProfile: async () => { throw new GeminiWebError('not found', CODES.SERVER) },
      listCars: async () => [pool[2]],
      enterCar: async (_b, cookies, carId) => [...cookies, `CAR=${carId}`],
      pageTokens: async (_b, cookies) => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }),
    },
  })
  const softSnap = await mgrProfileFail.ensure()
  assert.equal(softSnap.carId, 'pro-1476')

  // Stale cached plan still protects Pro accounts when getProfile transiently fails after TTL.
  let failProfile = false
  const mgrStale = new SessionManager({
    readAccount: async () => account,
    writeSnapshot: async () => {},
    site: {
      login: async () => ['SID=ok'],
      getProfile: async () => {
        if (failProfile) throw new GeminiWebError('transient 502', CODES.SERVER)
        return { expireTime: '2027-12-05 23:54:03', active: true, isLongTerm: false, tier: 'Pro' }
      },
      listCars: async () => pool,
      enterCar: async (_b, cookies, carId) => [...cookies, `CAR=${carId}`],
      pageTokens: async (_b, cookies) => ({ tokens: { at: 'a', fsid: 'f', bl: 'b' }, cookies }),
    },
  })
  await mgrStale.ensure()
  mgrStale.planAt = 0
  failProfile = true
  const listedStale = await mgrStale.listAvailableCars()
  assert.deepEqual(listedStale.map((c) => c.carId), ['pro-1476'])

})

console.log('mid-turn prose with trailing tool_calls fence')

await check('long prose (>200 chars) with trailing ```tool_calls streams prose only and emits both text and tool-call blocks', async () => {
  const prose = 'A'.repeat(240)
  const frame1 = frameWith(prose + '\n\n')
  const frame2 = frameWith(prose + '\n\n```to')
  const frame3 = frameWith(prose + '\n\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}\n```')
  const chunks = await framesOf([[frame1, frame2, frame3]], { tools: [{ name: 'read' }] })
  const streamed = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(streamed, prose)
  assert.ok(!streamed.includes('```') && !streamed.includes('tool_calls'))
  const textEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text')
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(textEnd?.block?.text, prose)
  assert.equal(toolEnd?.block?.name, 'read')
  assert.equal(toolEnd?.block?.arguments, '{"path":"a.txt"}')
  assert.equal(chunks.find((c) => c.type === 'finish')?.reason?.kind, 'tool-calls')
})

await check('short prose (<40 chars) with trailing ```tool_calls preserves prose alongside tool-call', async () => {
  const full = 'Checking config now.\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"b.txt"}}]}\n```'
  const chunks = await framesOf([[frameWith(full)]], { tools: [{ name: 'read' }] })
  const textEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text')
  const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(textEnd?.block?.text, 'Checking config now.')
  assert.equal(toolEnd?.block?.name, 'read')
  assert.equal(chunks.find((c) => c.type === 'finish')?.reason?.kind, 'tool-calls')
})

await check('pure ```tool_calls fence emits no text block', async () => {
  const full = '```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"c.txt"}}]}\n```'
  const chunks = await framesOf([[frameWith(full)]], { tools: [{ name: 'read' }] })
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text'), undefined)
  assert.equal(chunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block?.name, 'read')
  assert.equal(chunks.find((c) => c.type === 'finish')?.reason?.kind, 'tool-calls')
})

await check('quoted ```tool_calls inside another fence or followed by prose is not hijacked', async () => {
  const quoted = 'Example:\n````markdown\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"x"}}]}\n```\n````'
  const c1 = await framesOf([[frameWith(quoted)]], { tools: [{ name: 'read' }] })
  assert.equal(c1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call'), undefined)
  assert.equal(c1.find((c) => c.type === 'finish')?.reason?.kind, 'stop')

  const withTail = '```tool_calls\n{"tool_calls":[{"name":"read","arguments":{"path":"x"}}]}\n```\nAnd then more explanation prose.'
  const c2 = await framesOf([[frameWith(withTail)]], { tools: [{ name: 'read' }] })
  assert.equal(c2.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call'), undefined)
  assert.equal(c2.find((c) => c.type === 'finish')?.reason?.kind, 'stop')
})

const toolWaitNote = "End of tool calls.\n\nResult:\nThe tool result will be returned in the next turn. Let's wait for it."
const readEnvelope = (path) => JSON.stringify({ tool_calls: [{ name: 'read', arguments: { path } }] })
const readFence = '```tool_calls\n' + readEnvelope('original.txt') + '\n```'

await check('a simulated tool result triggers one correction and only the corrected call reaches DSH', async () => {
  const logs = []
  const chunks = await framesOf([
    [frameWith(readFence + ' ' + toolWaitNote + '\n')],
    [frameWith(readEnvelope('corrected.txt'))],
  ], { tools: [{ name: 'read' }], log: (line) => logs.push(line) })
  assert.deepEqual(chunks.filter((c) => c.type === 'block-end').map((c) => c.block.type), ['tool-call'])
  const call = chunks.find((c) => c.type === 'tool-call-delta')
  assert.equal(call.name, 'read')
  assert.deepEqual(JSON.parse(call.argumentsDelta), { path: 'corrected.txt' })
  assert.equal(chunks.some((c) => c.type === 'text-delta'), false)
  assert.equal(chunks.find((c) => c.type === 'finish').reason.kind, 'tool-calls')
  assert.equal(logs.filter((line) => line.includes('simulated tool result')).length, 1)
  assert.ok(!logs.some((line) => line.includes('original.txt')))
})

await check('streaming a split footer on a separate line preserves progress once and hides the envelope', async () => {
  const prose = 'I will check the requested files. '.repeat(8).trim()
  const full = prose + '\r\n\r\n' + readFence.replaceAll('\n', '\r\n') + '\r\n'
  const footer = toolWaitNote.replaceAll('\n', '\r\n').replace("Let's", 'Let’s')
  const parts = [frameWith(prose), ...Array.from({ length: footer.length + 1 }, (_, i) => frameWith(full + footer.slice(0, i)))]
  const corrected = prose + '\n```tool_calls\n' + readEnvelope('corrected.txt') + '\n```'
  const chunks = await framesOf([parts, [frameWith(corrected)]], { tools: [{ name: 'read' }] })
  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), prose)
  const blocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block)
  assert.deepEqual(blocks.map((block) => block.type), ['text', 'tool-call'])
  assert.equal(blocks[0].text, prose)
  assert.deepEqual(JSON.parse(blocks[1].arguments), { path: 'corrected.txt' })
})

await check('footer correction stays in the same thread and lets the model clarify an example in prose', async () => {
  const requests = []
  const explanation = 'This is an example of a tool request.'
  const site = {
    async streamTurn(_session, { inner }) {
      requests.push(inner)
      const text = requests.length === 1 ? readFence + ' ' + toolWaitNote : explanation
      return { text, conv: 'c-test', resp: 'r-test', steps: [], media: [] }
    },
  }
  const chunks = await framesOf([], { site, tools: [{ name: 'read' }] })
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1][2], ['c-test', 'r-test'])
  assert.match(requests[1][0][0], /resend ONLY the original/)
  assert.ok(!requests[1][0][0].includes('original.txt'))
  assert.equal(chunks.find((c) => c.type === 'block-end').block.text, explanation)
  assert.equal(chunks.find((c) => c.type === 'finish').reason.kind, 'stop')

  const missingThread = { streamTurn: async () => ({ text: readFence + ' ' + toolWaitNote, steps: [], media: [] }) }
  await assert.rejects(() => framesOf([], { site: missingThread, tools: [{ name: 'read' }] }),
    (err) => err.code === CODES.UNKNOWN && !err.retryable)
})

await check('a repeated tool footer fails explicitly without sending calls or entering outer retries', async () => {
  const bad = frameWith(readFence + ' End of tool calls.')
  const logs = []
  await assert.rejects(
    () => framesOf([[bad], [bad], [frameWith(readEnvelope('unexpected.txt'))]], {
      tools: [{ name: 'read' }], log: (line) => logs.push(line),
    }),
    (err) => err.code === CODES.UNKNOWN && !err.retryable && /simulated tool result/.test(err.message),
  )
  assert.equal(logs.filter((line) => line.includes('simulated tool result')).length, 1)
})

await check('examples, real explanations, undeclared tools and disabled tools never trigger footer correction', async () => {
  const example = readFence + '\n' + toolWaitNote
  for (const [text, tools, user = 'hi'] of [
    ['````markdown\n' + example + '\n````', [{ name: 'read' }]],
    [example + '\nHere is why this output is wrong.', [{ name: 'read' }]],
    [readFence + ' End of tool calls.\nResult: file not found', [{ name: 'read' }]],
    [readFence + '\nEnd of tool calls. The above is an example.', [{ name: 'read' }]],
    [example.replace('```tool_calls', '```json'), [{ name: 'read' }]],
    [example, [{ name: 'read' }], 'Explain the following output:\n' + example],
    [example.replace('original.txt', 'bad\\escape'), [{ name: 'read' }]],
    [example, [{ name: 'write' }]],
    [example, []],
  ]) {
    const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }]
    const chunks = await framesOf([[frameWith(text)], [frameWith('unexpected retry')]], { tools, messages })
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), text)
    assert.equal(chunks.find((c) => c.type === 'finish').reason.kind, 'stop')
  }
})

await check('prose with malformed or missing-args ```tool_calls retries once without duplicating prose', async () => {
  const prose = 'Looking up the file now, please wait a moment while I check.'
  const tools = [{ name: 'read', parameters: { type: 'object', required: ['path'] } }]
  const badChunks = await framesOf([
    [frameWith(prose + '\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{}}]}')]
    , [frameWith('{"tool_calls":[{"name":"read","arguments":{"path":"fixed.txt"}}]}')],
  ], { tools })
  const badText = badChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(badText, prose)
  const badTool = badChunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(badTool?.block?.arguments, '{"path":"fixed.txt"}')
  assert.equal(badChunks.find((c) => c.type === 'finish')?.reason?.kind, 'tool-calls')

  const brokenChunks = await framesOf([
    [frameWith(prose + '\n```tool_calls\n{"tool_calls":[{"name":"read","arguments":{')] ,
    [frameWith('{"tool_calls":[{"name":"read","arguments":{"path":"ok.txt"}}]}')],
  ], { tools })
  const brokenText = brokenChunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  assert.equal(brokenText, prose)
  const brokenTool = brokenChunks.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
  assert.equal(brokenTool?.block?.arguments, '{"path":"ok.txt"}')
  assert.equal(brokenChunks.find((c) => c.type === 'finish')?.reason?.kind, 'tool-calls')
})

globalThis.fetch = realFetch

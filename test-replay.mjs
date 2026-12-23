/** Independent wire-size oracle and reproducible, generated replay cases. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_REPLAY_PROMPT_BYTES, MAX_REPLAY_ESCAPED_BYTES, MAX_REPLAY_CHUNKS, MAX_AUX_REPLAY_CHUNKS,
  REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES, ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES,
  capSummary, doubleEscapedBytes, finalReplayPrompt, fitsSingleTurn, planReplay, splitReplayChunks,
  splitReplayTail, summaryPrompt, truncateToLimits,
} from './src/replay.mjs'

const bytes = Buffer.byteLength
const encoded = value => bytes(JSON.stringify(JSON.stringify(value))) - 6
const rawLimit = MAX_REPLAY_PROMPT_BYTES, wireLimit = MAX_REPLAY_ESCAPED_BYTES
function checkBudget(text, raw = rawLimit, wire = wireLimit) {
  assert.ok(bytes(text) <= raw, `raw ${bytes(text)} exceeds ${raw}`)
  assert.ok(encoded(text) <= wire, `escaped ${encoded(text)} exceeds ${wire}`)
}
function verifyPlan(plan, auxiliary = false) {
  if (!plan.prompt) {
    assert.ok(plan.chunks.length > 0)
    assert.ok(plan.chunks.length < (auxiliary ? MAX_AUX_REPLAY_CHUNKS : MAX_REPLAY_CHUNKS))
    for (const chunk of plan.chunks) {
      checkBudget(chunk, REPLAY_CHUNK_BYTES, REPLAY_CHUNK_ESCAPED_BYTES)
      checkBudget(summaryPrompt(plan))
      plan.summary = capSummary(('\\"\t😀\udfff中文'.repeat(12_000)))
      checkBudget(plan.summary, ROLLING_SUMMARY_MAX_BYTES, ROLLING_SUMMARY_MAX_ESCAPED_BYTES)
      plan.next++
    }
  }
  const final = finalReplayPrompt(plan)
  checkBudget(final)
  return final
}

test('2,000 seeded inputs agree with two JSON encodings, retain every code point and fit both budgets', () => {
  let seed = 0x2a91ff03
  const draw = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 2 ** 32 * n) }
  const pool = ['a', '中', '€', 'é', '😀', '\u0301', '\u200d', '\ud800', '\udfff', '\\', '"', '\n\n', '\r\n', '\u2028', '\u2029',
    ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i))]
  for (let i = 0; i < 2000; i++) {
    const text = Array.from({ length: draw(130) }, () => pool[draw(pool.length)]).join('')
    assert.equal(doubleEscapedBytes(text), encoded(text))
    const raw = draw(180) + 4, wire = draw(240) + 7
    const head = truncateToLimits(text, raw, wire)
    checkBudget(head, raw, wire)
    if (head.length < text.length) {
      const next = head + String.fromCodePoint(text.codePointAt(head.length))
      assert.ok(bytes(next) > raw || encoded(next) > wire)
    }
    const { prefix, tail } = splitReplayTail(text, raw, wire)
    assert.equal(prefix + tail, text)
    checkBudget(tail, raw, wire)
    assert.equal(bytes(prefix) + bytes(tail), bytes(text))
    const chunks = splitReplayChunks(text, raw, wire)
    assert.equal(chunks.join(''), text)
    assert.equal(chunks.reduce((a, c) => a + bytes(c), 0), bytes(text))
    for (const chunk of chunks) checkBudget(chunk, raw, wire)
  }
})

test('raw and escaped ceilings are inclusive and cannot split a UTF-16 pair', () => {
  for (const [c, len] of [['x', rawLimit], ['"', wireLimit / 4], ['\u0001', Math.floor(wireLimit / 7)], ['😀', rawLimit / 4]]) {
    assert.equal(fitsSingleTurn(c.repeat(len)), true)
    assert.equal(fitsSingleTurn(c.repeat(len + 1)), false)
  }
  assert.equal(truncateToLimits('😀', 3, 4), '')
  assert.equal(splitReplayTail('😀', 4, 3).tail, '')
  assert.throws(() => splitReplayChunks('😀', 3, 4), RangeError)
})

test('all intermediate and final requests fit the byte ceilings across escaped and multilingual histories', () => {
  for (const auxiliary of [false, true]) {
    for (const pattern of ['a', '汉字', '🧪\ud800a', '\u0000\t\r\n"\\', 'P\n\n\nQ']) {
      const fill = n => pattern.repeat(Math.floor(n / encoded(pattern)))
      for (const [historySize, currentSize] of [[730_000, 30_000], [1_150_000, 350_000], [10_000, 820_000]]) {
        const history = ['User: old', 'Assistant: ' + fill(historySize), 'Assistant: recent']
        const latest = 'User: DIRECTIVE-at-the-end'
        const plan = planReplay('HEAD ' + fill(50_000), { historyEntries: history, currentEntries: [fill(currentSize), latest] }, { isAuxiliary: auxiliary, hasTools: !auxiliary })
        const final = verifyPlan(plan, auxiliary)
        assert.ok(final.startsWith('HEAD '))
        assert.ok(final.includes(latest))
        if (auxiliary) assert.doesNotMatch(final, /Earlier steps above/)
      }
    }
  }
})

test('only the oldest tool output required to fit is pruned and recent results stay whole', () => {
  const history = ['User: original', 'Tool result from read (a):\n' + 'a'.repeat(350_000), 'Tool result from read (b):\n' + 'b'.repeat(340_000), 'Tool error from test (c):\nmissing', 'Assistant: retained']
  const final = verifyPlan(planReplay('HEAD', { historyEntries: history, currentEntries: ['User: continue'] }, {}))
  assert.equal(final.match(/middle pruned/g)?.length, 1)
  for (const index of [0, 2, 3, 4]) assert.ok(final.includes(history[index]))
  assert.equal(history[1].includes('pruned'), false)
  const auxiliary = planReplay('HEAD', { historyEntries: history, currentEntries: ['checkpoint'] }, { isAuxiliary: true })
  assert.ok(verifyPlan(auxiliary, true).includes('checkpoint'))
  assert.ok(auxiliary.chunks.join('').includes(history[1]))
})

test('near-limit replay prunes only the byte deficit from the middle of an old tool result', () => {
  for (const unit of ['a', '🧪', '\\', '\u0001', '中\n\t🧪']) {
    const count = Math.min(Math.floor(rawLimit / bytes(unit)), Math.floor(wireLimit / encoded(unit)))
    const entry = 'Tool result from read (a):\nSTART' + unit.repeat(count + 700) + 'END'
    const history = [entry, 'Assistant: ok', 'User: go on']
    const final = verifyPlan(planReplay('HEAD', { historyEntries: history, currentEntries: ['User: next'] }, {}))
    assert.match(final, /START[\s\S]*middle pruned[\s\S]*END/)
    assert.ok(rawLimit - bytes(final) < 8 || wireLimit - encoded(final) < 8, `${JSON.stringify(unit)}: unnecessary pruning`)
    assert.doesNotMatch(final, /[\ud800-\udfff]/u)
  }
})

test('a paragraph preference cannot create an otherwise avoidable overflow', () => {
  const history = ['User: ' + ('y'.repeat(325_000) + '\n\n').repeat(5), 'Assistant: ' + 'z'.repeat(200_000)]
  const plan = planReplay('HEAD', { historyEntries: history, currentEntries: ['User: newest'] }, {})
  const final = verifyPlan(plan)
  assert.ok(final.includes('User: newest'))
  assert.equal((plan.chunks.join('') + final).match(/y{10,}/g)?.reduce((sum, s) => sum + s.length, 0), 5 * 325_000)
})

test('too-large heads or inputs fail locally without producing a partial plan', () => {
  for (const isAuxiliary of [true, false]) {
    const limit = isAuxiliary ? MAX_AUX_REPLAY_CHUNKS : MAX_REPLAY_CHUNKS
    for (const [head, body] of [['x'.repeat(rawLimit), 'go'], ['HEAD', 'x'.repeat(rawLimit * limit)], ['HEAD', '"'.repeat(wireLimit * limit / 4)]]) {
      assert.throws(() => planReplay(head, { historyEntries: [], currentEntries: [body] }, { isAuxiliary }), { code: 'CONTEXT_WINDOW_EXCEEDED', retryable: false })
    }
  }
})

test('a split tool error keeps its label, ID and last evidence even with later fresh entries', () => {
  const label = 'Tool error from stat (job-42):\n'
  const latestRequest = 'What failed?'
  for (const unit of ['e', '中', '\\', '🧪']) {
    const message = label + unit.repeat(Math.ceil(850_000 / encoded(unit))) + '-end-of-evidence'
    const entries = [message, 'User: follow-up instruction']
    const plan = planReplay('HEAD', { historyEntries: ['User: ' + latestRequest, 'Assistant called stat [job-42]({})'], currentEntries: entries }, { latestRequest, hasTools: true })
    const final = verifyPlan(plan)
    assert.ok(final.includes(label))
    assert.ok(final.includes(latestRequest))
    assert.ok(final.includes('-end-of-evidence\n\nUser: follow-up instruction'))
    const prefix = plan.chunks.join('').split(label).at(-1)
    const suffix = final.split('[earlier output summarized]\n').at(-1).split('-end-of-evidence')[0]
    assert.ok(label + prefix + suffix + '-end-of-evidence' === message)
  }
})

test('a duplicated user instruction cannot consume the last summary slot at the escaped ceiling', () => {
  const latestRequest = 'READONLY!'.repeat(1024)
  const body = '\\'.repeat(668_000)
  const historyEntries = ['User: ' + latestRequest, 'Assistant called read [one]({})']
  const currentEntries = ['Tool result from read (one):\n' + body + 'END', 'Tool result from attach_media (two):\nattached']
  const plan = planReplay('h'.repeat(4000), { historyEntries, currentEntries }, { latestRequest, hasTools: true })
  const final = verifyPlan(plan)
  assert.ok(final.includes(`<latest_user_request>\n${latestRequest}\n</latest_user_request>`))
  assert.ok(final.includes('END\n\nTool result from attach_media (two)'))
  assert.equal(plan.chunks.length, 3)
  assert.equal((plan.chunks.join('') + plan.tail).split('\\').length - 1, body.length)
})

test('a narrow gap before a complete checkpoint directive can summarize the entire last tool result', () => {
  const directive = 'User: compact now'
  const tool = 'Tool error from stat (job-42):\n' + 'x'.repeat(100_000)
  const content = { historyEntries: [tool], currentEntries: [directive] }
  for (const head of ['h'.repeat(642_470), '"'.repeat(181_485)]) {
    const plan = planReplay(head, content, { isAuxiliary: true, preserveLast: true })
    assert.equal(plan.chunks.join(''), tool)
    assert.equal(plan.tail, `<current_turn>\n${directive}\n</current_turn>`)
    checkBudget(finalReplayPrompt(plan, 'summary'))
  }
})

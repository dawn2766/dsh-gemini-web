/** Offline media regressions. Run with `node test-media-regression.mjs`. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { afterEach, mock, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { GeminiWebAdapter } from './src/adapter.mjs'
import {
  extractReferencedFiles, mapLimit, readLocalMediaFileDetailed, saveGeneratedMedia, workingDirectoryOf,
} from './src/media.mjs'

const cwd = resolve('synthetic-workspace')
const system = `Current working directory: ${JSON.stringify(cwd)}.`
const item = { kind: 'image', url: 'frame' }
const asset = { data: Uint8Array.of(1, 2), mediaType: 'image/png', ext: '.png' }

// Keep file operations in memory, including failures between open and close.
function mockFiles(methods) {
  for (const [name, fn] of Object.entries(methods)) mock.method(fs, name, fn)
  syncBuiltinESMExports()
}
afterEach(() => {
  mock.restoreAll()
  syncBuiltinESMExports()
})

test('a projected handle owns its entire name and path, including embedded @ mentions', () => {
  const path = join(cwd, 'store', '@stored.mp4')
  const handle = `[File "clip @draft.mp4" (2 bytes, sha256:abcd): verbatim read-only copy saved at ${JSON.stringify(path)}.]`
  const refs = extractReferencedFiles(`@cover.png ${handle} @"last song.mp3" @cover.png`, cwd)
  assert.deepEqual(refs.map(f => f.name), ['cover.png', 'clip @draft.mp4', 'last song.mp3'])
  assert.equal(refs[1].path, path)
})

test('local and foreign execution paths retain the path syntax of the referenced filesystem', () => {
  const text = '@clip.pdf @/mounted/clip.png @C:\\demo\\report.pdf'
  for (const [cwd, path] of [['/work', '/work/clip.pdf'], ['C:\\work', 'C:\\work\\clip.pdf']]) {
    const files = extractReferencedFiles(text, cwd)
    assert.deepEqual(files.map(f => f.name), ['clip.pdf', 'clip.png', 'report.pdf'])
    assert.deepEqual(files.map(f => f.path), [path, '/mounted/clip.png', 'C:\\demo\\report.pdf'])
  }
})

test('quoted cd prose in later history does not move the workspace', () => {
  const moved = join(cwd, 'moved')
  const notice = `The working directory is now ${JSON.stringify(moved)}.`
  const messages = [{ role: 'user', content: notice }, { role: 'user', content: `Explain this log: The working directory is now ${JSON.stringify(cwd)}.` }]
  assert.equal(workingDirectoryOf(system, messages).cwd, moved)
})

test('a failed worker stops peers from taking queued uploads', async () => {
  const started = []
  await assert.rejects(mapLimit([0, 1, 2, 3], 2, async i => {
    started.push(i)
    if (i === 0) throw new Error('upload failed')
    await setImmediate()
  }), /upload failed/)
  await setImmediate()
  assert.deepEqual(started, [0, 1])
})

test('pre-cancelled reads and saves skip stat and download', async () => {
  const signal = AbortSignal.abort(new Error('cancelled'))
  const unexpected = mock.fn(async () => { throw new Error('unexpected I/O') })
  mockFiles({ stat: unexpected })
  await assert.rejects(readLocalMediaFileDetailed({ path: 'missing.pdf' }, signal), signal.reason)
  await assert.rejects(saveGeneratedMedia({ cwd, signal, items: [item], site: { downloadMedia: unexpected } }), signal.reason)
  assert.equal(unexpected.mock.callCount(), 0)
})

test('cancellation during stat takes precedence over an empty-file result', async () => {
  const controller = new AbortController()
  mockFiles({ stat: async () => {
    controller.abort()
    return { isFile: () => true, size: 0 }
  } })
  await assert.rejects(readLocalMediaFileDetailed({ path: 'empty.pdf' }, controller.signal), { name: 'AbortError' })
})

test('cancellation during directory creation prevents the write', async () => {
  const controller = new AbortController()
  const open = mock.fn()
  mockFiles({ mkdir: async () => controller.abort(), open })
  const prefetched = new Map([[item.url, Promise.resolve(asset)]])
  await assert.rejects(saveGeneratedMedia({ cwd, items: [item], prefetched, signal: controller.signal }), { name: 'AbortError' })
  assert.equal(open.mock.callCount(), 0)
})

test('a cancelled write closes and removes only its own incomplete file', async () => {
  const controller = new AbortController()
  const events = []
  mockFiles({
    mkdir: async () => {},
    open: async (path, flags) => {
      assert.equal(flags, 'wx')
      events.push(['open', path])
      return {
        async writeFile(data, { signal }) {
          assert.equal(signal, controller.signal)
          controller.abort()
          signal.throwIfAborted()
        },
        async close() { events.push(['close', path]) },
      }
    },
    unlink: async path => events.push(['unlink', path]),
  })
  const site = { downloadMedia: async () => asset }
  await assert.rejects(saveGeneratedMedia({ cwd, items: [item], site, signal: controller.signal }), { name: 'AbortError' })
  const path = events[0][1]
  assert.deepEqual(events, [['open', path], ['close', path], ['unlink', path]])
})

test('takeover preserves the latest tool image, prefetch order and the local present round trip', async () => {
  const files = new Map()
  const mkdir = mock.fn(async () => {})
  const unlink = mock.fn()
  mockFiles({
    mkdir, unlink,
    open: async path => {
      if (basename(path).includes('-scene-1-')) throw Object.assign(new Error('already exists'), { code: 'EEXIST' })
      return { async writeFile(data) { files.set(path, data[0]) }, async close() {} }
    },
  })
  const uploads = []
  const downloads = []
  const media = Array.from({ length: 6 }, (_, i) => ({ ...item, url: String(i), alt: `Scene ${i}` }))
  const site = {
    async uploadImage(_base, _cookies, file) { uploads.push(file.name); return [[file.name]] },
    async downloadMedia(_session, frame) {
      downloads.push(frame.url)
      if (frame.url === '0') await setImmediate()
      return { ...asset, data: Uint8Array.of(Number(frame.url)) }
    },
    async streamTurn(_session, _payload, grow) {
      const turn = { text: '', steps: [], media, conv: 'c', resp: 'r' }
      grow(turn)
      return turn
    },
  }
  const adapter = new GeminiWebAdapter({
    site, sessions: { ensure: async () => ({}), warm() {} },
    readAccount: async () => ({ language: 'en' }), readImage: async () => asset,
  })
  const messages = [{ role: 'user', content: 'edit the latest screenshot' }]
  for (const name of ['old.png', 'latest.png']) {
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: name, name: 'read_image', arguments: '{}' }] })
    messages.push({ role: 'tool', toolCallId: name, content: [{ type: 'image', attachment: { name, attachmentId: name } }] })
  }
  messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: 't', name: 'read', arguments: '{}' }] })
  messages.push({ role: 'tool', toolCallId: 't', content: 'done' })
  const run = async () => {
    const blocks = []
    for await (const chunk of adapter.generate({ model: 'gemini-neon', system, messages, tools: [{ name: 'present' }] })) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
    }
    return blocks
  }
  const [call] = await run()
  assert.deepEqual(uploads, ['latest.png'])
  assert.equal(call.name, 'present')
  assert.deepEqual(JSON.parse(call.arguments).files.map(f => files.get(f.path)), [0, 2, 3, 4])
  messages.push({ role: 'assistant', content: [call] }, { role: 'tool', toolCallId: call.id, content: 'presented' })
  const [note] = await run()
  assert.deepEqual(downloads, media.map(f => f.url))
  assert.equal(mkdir.mock.callCount(), 1)
  assert.equal(unlink.mock.callCount(), 0)
  assert.equal(files.size, 5)
  for (const path of files.keys()) assert.ok(note.text.includes(basename(path)))
  assert.match(note.text, /already exists/)
})

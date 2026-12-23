/** Select, read and upload the binary inputs for a single Gemini-Web request. */
import { directoryFor, isDirectUserMessage, isUploadableFileBlock, selectAttachmentMessages } from './context.mjs'
import {
  extractReferencedFiles, formatBytes, isAttachableMediaType, mapLimit, mediaTypeForFilename,
  mediaPathKey, readLocalMediaFileDetailed, resolveMediaPath,
} from './media.mjs'

/** How many attachment reads/uploads run at once. */
const IO_CONCURRENCY = 4

/** Maximum files accepted in a single `attach_media` call. */
const MAX_ATTACH_MEDIA_FILES = 10

/** A projected file handle, an explicit mention and a private request can name the same file. */
export function mergeAttachments(base, extra) {
  if (!extra.length) return base
  const seen = new Set(base.map(item => mediaPathKey(item.path)))
  const result = [...base]
  for (const item of extra) {
    const path = mediaPathKey(item.path)
    if (path && seen.has(path)) continue
    seen.add(path)
    result.push(item)
  }
  return result
}

/** Stop sibling uploads on failure before another attempt can begin. */
export async function uploadAttachments(site, session, images, turnSignal) {
  turnSignal.throwIfAborted()
  if (!images.length) return []
  const batch = new AbortController()
  const signal = AbortSignal.any([turnSignal, batch.signal])
  try {
    const refs = await mapLimit(images, IO_CONCURRENCY, image => {
      signal.throwIfAborted()
      return site.uploadImage(session.base, session.cookies, image, signal)
    })
    return refs.flat()
  } catch (error) {
    batch.abort(error)
    throw error
  }
}

/** A denied workspace read is final. Do not try the same spelling on the host. */
async function readReference(ref, { readLocalFile, log }, signal) {
  if (!readLocalFile) return readLocalMediaFileDetailed(ref, signal)
  try {
    const file = await readLocalFile(ref, signal, log)
    signal?.throwIfAborted()
    return file ? { ok: true, file: { ...ref, ...file, path: ref.path } } : { ok: false, error: 'could not read file' }
  } catch (error) {
    signal?.throwIfAborted()
    return { ok: false, error: error?.message ?? 'could not read file' }
  }
}

/** Collect the same user and tool attachments selected for the transcript. */
export async function attachmentsOf(messages, threaded, options, signal) {
  signal?.throwIfAborted()
  const { readImage, readFile, fileHostPath, log } = options
  const considered = selectAttachmentMessages(messages, threaded, options)
  const items = []
  const seenIds = new Set()
  const seenPaths = new Set()
  const pushReferencedText = (text, cwd) => {
    for (const ref of extractReferencedFiles(text, cwd)) {
      const key = mediaPathKey(ref.path)
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      items.push({ kind: 'local', ref })
    }
  }
  for (const message of considered) {
    const isUserDialogue = isDirectUserMessage(message)
    const cwd = directoryFor(message, options)
    if (typeof message?.content === 'string') {
      if (isUserDialogue) pushReferencedText(message.content, cwd)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'image' && block.offloaded !== true) {
        const id = block.attachment?.attachmentId
        if (typeof id === 'string' && id.length > 0) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
        }
        items.push({ kind: 'image', attachment: block.attachment })
      } else if (isUploadableFileBlock(block) && !block.offloaded) {
        const id = block.attachment?.attachmentId
        if (typeof id === 'string' && id.length > 0) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
        }
        const hostPath = typeof fileHostPath === 'function' ? fileHostPath(block.attachment) : undefined
        const hostKey = mediaPathKey(hostPath)
        if (hostKey !== undefined) {
          if (seenPaths.has(hostKey)) continue
          seenPaths.add(hostKey)
        }
        items.push({ kind: 'file', attachment: block.attachment, path: hostPath })
      } else if (isUserDialogue && block?.type === 'text' && typeof block.text === 'string') {
        pushReferencedText(block.text, cwd)
      }
    }
  }
  const stored = await mapLimit(items, IO_CONCURRENCY, async (item) => {
    signal?.throwIfAborted()
    if (item.kind === 'image') {
      const image = await readImage?.(item.attachment, signal)
      return image === undefined ? undefined : { ...image, name: item.attachment?.name }
    }
    if (item.kind === 'file') {
      const file = await readFile?.(item.attachment, signal)
      return file === undefined ? undefined : { ...file, name: file.name ?? item.attachment?.name, ...(item.path ? { path: item.path } : {}) }
    }
    const outcome = await readReference(item.ref, options, signal)
    if (outcome.ok) return outcome.file
    log?.(`could not read referenced file "${item.ref.name}": ${outcome.error}`)
  })
  signal?.throwIfAborted()
  for (let i = 0; i < items.length; i++) {
    if (stored[i] === undefined && items[i].kind !== 'local') {
      const ref = items[i].attachment
      options.missingAttachments?.add(ref?.attachmentId ?? ref)
    }
  }
  return stored.filter((attachment) => attachment !== undefined)
}

/** Execute an adapter-internal `attach_media` call, reading requested video/audio/PDF files. */
export async function resolveAttachMediaCall(call, { cwd, readLocalFile, signal, log }) {
  let args
  try { args = JSON.parse(call.arguments) } catch { args = {} }
  const rawList = Array.isArray(args?.paths)
    ? args.paths
    : (typeof args?.paths === 'string' ? [args.paths] : (typeof args?.path === 'string' ? [args.path] : []))
  const cleaned = rawList.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
  if (cleaned.length === 0) {
    return { files: [], isError: true, text: 'attach_media requires at least one file path in "paths".' }
  }
  const truncated = cleaned.length > MAX_ATTACH_MEDIA_FILES
  const batch = cleaned.slice(0, MAX_ATTACH_MEDIA_FILES)
  const seen = new Set()
  const pending = []
  const errors = []
  for (const rawPath of batch) {
    const ref = resolveMediaPath(rawPath, cwd)
    if (!ref) {
      errors.push(`"${rawPath}": relative path cannot be resolved without a workspace directory`)
      continue
    }
    const dedupeKey = mediaPathKey(ref.path)
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const mediaType = mediaTypeForFilename(ref.name)
    if (!isAttachableMediaType(mediaType)) {
      if (typeof mediaType === 'string' && mediaType.startsWith('image/')) {
        errors.push(`"${rawPath}": use read_image for image files; attach_media is for video, audio, and PDF files`)
      } else {
        errors.push(`"${rawPath}": unsupported file type (attach_media only supports video, audio, and PDF files)`)
      }
      continue
    }
    pending.push({ rawPath, ref: { ...ref, mediaType } })
  }
  const loaded = await mapLimit(pending, IO_CONCURRENCY, async ({ rawPath, ref }) => {
    signal?.throwIfAborted()
    const outcome = await readReference(ref, { readLocalFile, log }, signal)
    return outcome.ok
      ? { file: outcome.file }
      : { error: `"${rawPath}": ${outcome.error}` }
  })
  signal?.throwIfAborted()
  const files = []
  for (const item of loaded) {
    if (item.error !== undefined) errors.push(item.error)
    else if (item.file !== undefined) files.push(item.file)
  }
  const lines = []
  if (files.length > 0) {
    const summary = files.map((file) => `${file.name} (${file.mediaType}, ${formatBytes(file.data.byteLength)})`).join(', ')
    lines.push(`Attached ${files.length} file${files.length === 1 ? '' : 's'} to this turn: ${summary}. The file content is attached directly to this message—inspect it and answer the user.`)
  }
  if (truncated) {
    lines.push(`Note: capped at ${MAX_ATTACH_MEDIA_FILES} files per call; remaining paths were skipped.`)
  }
  if (errors.length > 0) {
    lines.push(`Failed to attach:\n${errors.map((err) => `- ${err}`).join('\n')}`)
  }
  return { files, isError: files.length === 0, text: lines.join('\n\n') }
}

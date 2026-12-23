/** DSH message projection shared by full replay, live threads and attachment selection. */
import { createHash } from 'node:crypto'
import { extractReferencedFiles, isAttachableMediaType, mediaTypeForFilename } from './media.mjs'

export const MAX_REPLAY_IMAGE_LOOKBACK_TURNS = 3

function blocksOf(message) {
  return Array.isArray(message?.content) ? message.content : []
}

export function textOf(message) {
  if (typeof message?.content === 'string') return message.content
  return blocksOf(message).map(block => block?.type === 'text' ? block.text : '').join('')
}

export function isUploadableFileBlock(block) {
  if (block?.type !== 'file') return false
  const { mediaType, name } = block.attachment ?? {}
  return mediaTypeForFilename(name) !== undefined || isAttachableMediaType(mediaType) || (typeof mediaType === 'string' && mediaType.startsWith('image/'))
}

/** DSH admits named system sections as deltas. Rebuild just the effective head on replay. */
export function systemPromptOf({ system, messages }) {
  const legacy = []
  const sections = new Map()
  for (const message of messages) {
    if (message.role !== 'system') continue
    const source = message.source
    if (source?.reset === true || source?.complete === true) {
      sections.clear()
      legacy.length = 0
    }
    if (source?.kind === 'system-prompt' && Array.isArray(source.sections)) {
      for (const section of source.sections) {
        if (section.state === 'retired') sections.delete(section.name)
        else {
          const text = message.content[section.contentIndex]?.text?.trim()
          sections.set(section.name, { name: section.name, order: section.order, text })
        }
      }
    } else if (typeof message.content === 'string') {
      legacy.push(message.content.trim())
    } else {
      for (const block of blocksOf(message)) if (block?.type === 'text') legacy.push(block.text.trim())
    }
  }
  const effective = [...sections.values()].sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1))
  return [system, ...legacy, ...effective.map(section => section.text)].filter(Boolean).join('\n\n')
}

export function isCheckpoint(message) {
  return message.source?.kind === 'compact-checkpoint'
}

/** DSH 0.4 can replace every assistant turn with a single user-role checkpoint. */
export function stepBoundary(messages) {
  return messages.findLastIndex(message => message.role === 'assistant' || isCheckpoint(message))
}

function hasAttachment(message) {
  return blocksOf(message).some(block => block?.type === 'image' || isUploadableFileBlock(block))
}

export function isEphemeralTimestamp(message) {
  if (message?.role !== 'user') return false
  if (message.source?.kind) return message.source.kind === 'time-context'
  return !hasAttachment(message) && /^(?:<system-reminder>\s*)?Time sampled while preparing turn \d+/i.test(textOf(message).trimStart())
}

/** Context producers use the user role too. Quoted instructions and checkpoints are not new uploads. */
export function isDirectUserMessage(message) {
  if (message?.role !== 'user') return false
  if (message.source?.kind) return message.source.kind === 'user'
  return hasAttachment(message) || !/^(?:<system-reminder>|Time sampled while preparing turn \d+|Background subagent\b)/i.test(textOf(message).trimStart())
}

function inHistory(message) {
  return message.role !== 'system' && message.role !== 'developer' && !isEphemeralTimestamp(message)
}

/** The rendered order matters. Adjacent text blocks can merge, but a tool call
 * between them must stay between them even when the concatenated prose matches. */
function hashCall(hash, call) {
  hash.update(`\0tc:${call.id ?? ''}\0${call.name ?? ''}\0${call.arguments ?? ''}\0`)
}

function hashContent(hash, message) {
  if (typeof message.content === 'string') return hash.update(message.content)
  for (const block of blocksOf(message)) {
    if (block?.type === 'text') hash.update(block.text)
    else if (block?.type === 'tool-call') hashCall(hash, block)
    else if (block?.type === 'image' || block?.type === 'file') {
      // An offload does not erase an image already sent to a live conversation.
      hash.update(`\0${block.type}:${block.attachment?.attachmentId ?? ''}\0`)
    }
  }
  return hash
}

export function historyDigest(messages, end = messages.length) {
  const hash = createHash('sha256')
  for (let i = 0; i < end; i++) {
    const message = messages[i]
    if (!inHistory(message)) continue
    hash.update(isCheckpoint(message) ? 'compact-checkpoint' : message.role).update('\0')
    if (message.role === 'tool') hash.update(`${message.toolCallId ?? ''}\0${message.isError === true ? 1 : 0}\0`)
    hashContent(hash, message).update('\x01')
  }
  return hash.digest('hex').slice(0, 32)
}

export function assistantDigestOf(text, calls = []) {
  const hash = createHash('sha256').update(text)
  for (const call of calls) hashCall(hash, call)
  return hash.digest('hex').slice(0, 32)
}

export function assistantMessageDigest(message) {
  return hashContent(createHash('sha256'), message).digest('hex').slice(0, 32)
}

// Keep the existing 1 KiB / 4 visual heuristic. The site provides no token
// counters. DSH's spill policy needs a price for each occurrence, including
// repeats and offloads, even when an attachment store isn't mounted.
export const IMAGE_TOKENS = 256
export const imagePricing = {
  priceImages(images) {
    return images.map(block => ({
      visualTokens: block.offloaded ? 0 : IMAGE_TOKENS,
      text: markers({ content: [block] }, {}, false, ''),
    }))
  },
}

/** Retain offload handles, including on otherwise empty user and tool messages. */
function markers(message, { imageHostPath, fileHostPath, mapHostPath, missingAttachments }, omitted, text) {
  const parts = []
  const norm = value => value.replace(/\\\\?/g, '/')
  for (const type of ['image', 'file']) {
    let sent = 0, skipped = 0
    const hints = []
    for (const block of blocksOf(message)) {
      if (type === 'image' ? block?.type !== 'image' : !isUploadableFileBlock(block)) continue
      const ref = block.attachment
      if (!omitted && !block.offloaded && !missingAttachments?.has(ref?.attachmentId ?? ref)) { sent++; continue }
      skipped++
      const hostPath = (type === 'image' ? imageHostPath : fileHostPath)?.(ref)
      const path = hostPath && mapHostPath ? mapHostPath(hostPath) : hostPath
      const label = path || ref?.name || ref?.attachmentId
      if (label && !norm(text).includes(norm(label))) hints.push(label)
    }
    const count = n => `${n} ${type}${n === 1 ? '' : 's'}`
    if (sent) parts.push(`[${count(sent)}]`)
    if (skipped) parts.push(`[${count(skipped)} omitted${hints.length ? ': ' + hints.join(', ') : ''}]`)
  }
  return parts.join(' ')
}

function formatInput(message, toolNames, options, omitted, labelUser) {
  const text = textOf(message)
  const marker = markers(message, options, omitted, text)
  if (message.role === 'tool') {
    const id = message.toolCallId
    const name = toolNames.get(id)
    const target = id ? ' from ' + (name ? `${name} (${id})` : id) : ''
    const body = [text, marker].filter(Boolean).join('\n') || '(empty)'
    return `Tool ${message.isError === true ? 'error' : 'result'}${target}:\n${body}`
  }
  const body = [text, marker].filter(Boolean).join(' ')
  return labelUser && body && !isCheckpoint(message) ? 'User: ' + body : body
}

/** Keep assistant text and calls in original block order. Names are scoped to preceding calls. */
function appendAssistant(message, history, names) {
  let text = typeof message.content === 'string' ? message.content : ''
  const flushText = () => {
    if (text) history.push('Assistant: ' + text)
    text = ''
  }
  for (const block of blocksOf(message)) {
    if (block?.type === 'text') text += block.text
    if (block?.type !== 'tool-call') continue
    flushText()
    if (block.id) names.set(block.id, block.name)
    const id = block.id ? ` [${block.id}]` : ''
    history.push(`Assistant called ${block.name}${id}(${block.arguments ?? '{}'})`)
  }
  flushText()
}

/** Render the current step in order. A replay also needs a transcript of earlier steps. */
export function renderMessages(messages, threaded, options = {}) {
  let last = stepBoundary(messages)
  // A checkpoint can itself ask us to resume if there is no newer request or tool result.
  if (!threaded && last >= 0 && isCheckpoint(messages[last])
    && !messages.slice(last + 1).some(m => m.role === 'tool' || isDirectUserMessage(m))) {
    last--
  }
  const clock = messages.findLastIndex(message => message.source?.kind === 'time-context')
  const runtime = messages.findLastIndex(message => message.source?.kind === 'runtime-context' && message.source.form === 'snapshot')
  const historyEntries = [], currentEntries = []
  const names = new Map()
  const selected = new Set(selectAttachmentMessages(messages, threaded, options))
  if (threaded) {
    for (const block of blocksOf(messages[last])) if (block?.type === 'tool-call') names.set(block.id, block.name)
  } else {
    for (let i = 0; i <= last; i++) {
      const message = messages[i]
      if (!inHistory(message) || (i < runtime && message.source?.kind === 'runtime-context')) continue
      if (message.role === 'assistant') appendAssistant(message, historyEntries, names)
      else {
        const entry = formatInput(message, names, options, !selected.has(message), true)
        if (entry) historyEntries.push(entry)
      }
    }
    // DSH can wait ten minutes before refreshing the browser time zone. Keep
    // the latest snapshot on a fresh upstream thread, even after a long replay.
    if (clock >= 0 && clock <= last) currentEntries.push(textOf(messages[clock]))
  }
  const fresh = messages.slice(last + 1)
  const labelUser = historyEntries.length > 0 || fresh.some(message => message.role === 'tool')
  for (let i = last + 1; i < messages.length; i++) {
    const message = messages[i]
    if (message.role === 'system' || message.role === 'developer') continue
    if (i < runtime && message.source?.kind === 'runtime-context') continue
    if (message.source?.kind === 'time-context' && message !== messages[clock]) continue
    const entry = formatInput(message, names, options, !selected.has(message), labelUser)
    if (entry) currentEntries.push(entry)
  }
  return { historyEntries, currentEntries }
}

export function directoryFor(message, { cwd, directories }) {
  return directories?.has(message) ? directories.get(message) : cwd
}

function messageHasAttachments(message, options) {
  const { readFile } = options
  const cwd = directoryFor(message, options)
  const isUserDialogue = isDirectUserMessage(message)
  if (typeof message?.content === 'string') {
    return isUserDialogue && extractReferencedFiles(message.content, cwd).length > 0
  }
  if (!Array.isArray(message?.content)) return false
  for (const block of message.content) {
    if (block?.type === 'image' && block.offloaded !== true) return true
    if (typeof readFile === 'function' && !block?.offloaded && isUploadableFileBlock(block)) return true
    if (isUserDialogue && block?.type === 'text' && typeof block.text === 'string' && extractReferencedFiles(block.text, cwd).length > 0) return true
  }
  return false
}

/** Preserve the most recent tool step as a group. A pair of parallel
 * read_image results can be two halves of the same comparison. */
function lastToolAttachments(messages, start, end, options) {
  const selected = []
  for (let i = end - 1; i >= start; i--) {
    const message = messages[i]
    if (message.role === 'assistant' && selected.length) break
    if (message.role === 'tool' && messageHasAttachments(message, options)) selected.push(message)
  }
  return selected.reverse()
}

/** Messages whose binary attachments will be uploaded for this turn. */
export function selectAttachmentMessages(messages, threaded, options = {}) {
  const freshStart = stepBoundary(messages) + 1
  const fresh = messages.slice(freshStart)
  if (threaded) return fresh
  // A checkpoint may hide the user request while leaving later tool steps
  // visible. Never look back through it for an attachment from a prior task.
  const checkpoint = messages.findLastIndex(isCheckpoint)
  const lastUser = Math.max(checkpoint, messages.findLastIndex(isDirectUserMessage))
  if (lastUser < 0) return fresh
  const users = messages.slice(lastUser, freshStart).filter(m => m.role === 'user' && !isCheckpoint(m))
  const current = users.concat(fresh)
  // Without a new upload, both the reference supplied by the user and the
  // latest comparison shots can still be relevant in an unfinished step.
  if (fresh.some(m => messageHasAttachments(m, options))) return current
  const tools = lastToolAttachments(messages, lastUser + 1, freshStart, options)
  if (tools.length) return users.concat(tools, fresh)
  if (users.some(m => messageHasAttachments(m, options))) return current
  // Look back by user turns, regardless of the number of intervening tools.
  let previous = checkpoint
  let scanned = 0
  for (let i = lastUser - 1; i > checkpoint && scanned < MAX_REPLAY_IMAGE_LOOKBACK_TURNS; i--) {
    if (!isDirectUserMessage(messages[i])) continue
    if (scanned++ === 0) previous = i
    if (i < freshStart && messageHasAttachments(messages[i], options)) return [messages[i], ...current]
  }
  return lastToolAttachments(messages, previous + 1, Math.min(lastUser, freshStart), options).concat(current)
}

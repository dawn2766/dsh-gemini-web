/** Local completion controls for a site without stop or token-limit fields. */
import { truncateToLimits } from './replay.mjs'
import { mayBeEnvelope, scanToolFences } from './tools.mjs'

// A consumer exception ends the body reader immediately, before the next
// snapshot or tool dispatch. Never keep IDs for a locally shortened answer.
export class OutputCut extends Error {
  constructor(text, kind, hasTools) {
    super(kind)
    if (hasTools) {
      if (mayBeEnvelope(text)) text = ''
      else if (text.includes('`')) text = text.slice(0, scanToolFences(text).safeEnd)
    }
    this.turn = { text, localFinish: kind }
  }
}

/** Bound the raw candidate before tool parsing. The caller supplies cumulative
 * snapshots, so a partial stop marker must wait until the next frame or EOF. */
export function outputControl(maxTokens, stop, hasTools, committed = '') {
  // A private round can commit progress text before the next answer starts.
  // Count what the caller kept, not the hidden protocol of failed attempts.
  const maxBytes = Math.max(0, maxTokens * 4 - Buffer.byteLength(committed))
  const stops = Array.isArray(stop) ? stop.filter(s => typeof s === 'string' && s.length) : []
  return (text, final = false) => {
    let end = text.length
    for (const marker of stops) {
      const at = text.indexOf(marker)
      if (at >= 0 && at < end) end = at
    }
    const stopped = end < text.length
    if (!final && !stopped) {
      // Hold only a suffix that can actually become a stop marker, so a
      // long delimiter does not delay unrelated prose by its full length.
      for (const marker of stops) {
        const start = Math.max(0, text.length - marker.length + 1)
        for (let i = text.indexOf(marker[0], start); i >= 0 && i < end; i = text.indexOf(marker[0], i + 1)) {
          if (marker.startsWith(text.slice(i))) { end = i; break }
        }
      }
      const last = text.charCodeAt(end - 1)
      if (last >= 0xd800 && last <= 0xdbff) end--
    }
    const prefix = text.slice(0, end)
    // Three bytes per UTF-16 unit is an upper bound. Almost every normal
    // frame fits without another UTF-8 pass over the whole growing candidate.
    if (end * 3 > maxBytes && Buffer.byteLength(prefix) > maxBytes) {
      throw new OutputCut(truncateToLimits(prefix, maxBytes, Infinity), 'max-tokens', hasTools)
    }
    if (stopped) throw new OutputCut(prefix, 'stop', hasTools)
    return prefix
  }
}

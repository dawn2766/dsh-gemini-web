/** Restore proxy-rewritten links in model text and JSON arguments. */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDirectUserMessage, textOf } from './context.mjs'

/**
 * Unwrap Gemini-Web's server-side Markdown auto-linkification of bare URLs
 * (`[url](url)` -> `url`).
 * Only unwraps when the link label and target are the same http(s) URL (up to
 * a trailing slash), leaving intentional Markdown links untouched.
 * @param {string} text - a string value inside tool call arguments.
 * @returns {string} cleaned string.
 */
function unwrapAutoLinks(text) {
  if (!text.includes('](') || !text.includes('http')) return text
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const open = text.indexOf('[http', cursor)
    if (open === -1) {
      out += text.slice(cursor)
      break
    }
    const mid = text.indexOf('](', open + 1)
    if (mid === -1) {
      out += text.slice(cursor)
      break
    }
    const label = text.slice(open + 1, mid)
    if (/^https?:\/\/\S+$/.test(label)) {
      const hrefStart = mid + 2
      const altLabel = label.endsWith('/') ? label.slice(0, -1) : `${label}/`
      let matchLen = 0
      if (text.startsWith(label, hrefStart) && text[hrefStart + label.length] === ')') {
        matchLen = label.length + 1
      } else if (text.startsWith(altLabel, hrefStart) && text[hrefStart + altLabel.length] === ')') {
        matchLen = altLabel.length + 1
      } else if (text[hrefStart] === '<') {
        if (text.startsWith(label, hrefStart + 1) && text.startsWith('>)', hrefStart + 1 + label.length)) {
          matchLen = label.length + 3
        } else if (text.startsWith(altLabel, hrefStart + 1) && text.startsWith('>)', hrefStart + 1 + altLabel.length)) {
          matchLen = altLabel.length + 3
        }
      }
      if (matchLen > 0) {
        out += text.slice(cursor, open) + label
        cursor = hrefStart + matchLen
        continue
      }
    }
    out += text.slice(cursor, open + 1)
    cursor = open + 1
  }
  return out
}

/** Registrable parent domain for matching sibling proxy subdomains (e.g. `gs.proxy.com` <-> `chat.proxy.com`). */
function parentDomainOf(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (!host.includes('.') || /^\d+(?:\.\d+)+$/.test(host) || host.includes(':')) return ''
  const parts = host.split('.')
  if (parts.length < 2) return ''
  const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  const multiTld = /^(?:co|com|org|net|edu|gov|ac)\.[a-z]{2}$/.test(tail2)
  return parts.length >= 3 && multiTld ? parts.slice(-3).join('.') : tail2
}

/** Extract the Markdown link label immediately before `](` at `offset`, handling nested `[...]` labels. */
function linkLabelBefore(text, offset, prefix = '') {
  const start = Math.max(0, offset - LABEL_WINDOW)
  const slice = text.slice(start, offset + 1)
  const combined = start === 0 && prefix.length > 0 ? prefix + slice : slice
  const open = matchingBracketStart(combined, combined.length - 1)
  return open >= 0 ? combined.slice(open + 1, combined.length - 1) : ''
}

function isSearchLabel(label) {
  return RE_SEARCH_LABEL.test(label) && !RE_HTTP_URL.test(label)
}

/** Offset of the closing label bracket before a Markdown destination, or -1. */
function destinationLabelEnd(text, offset) {
  if (offset >= 2 && text.startsWith('](', offset - 2)) return offset - 2
  if (offset >= 3 && text.startsWith('](<', offset - 3)) return offset - 3
  return -1
}

/** Cached filesystem existence check for a candidate workspace path. */
function pathExistsInCwd(cwd, pathPart, existsCache) {
  if (!cwd) return false
  const full = resolve(cwd, pathPart)
  if (existsCache?.has(full)) return existsCache.get(full)
  let ok = false
  try { ok = existsSync(full) } catch {}
  existsCache?.set(full, ok)
  return ok
}

const EXTENSIONLESS_FILENAMES = new Set(['Makefile', 'Dockerfile', 'LICENSE', 'README', 'CHANGELOG', 'Gemfile', 'Procfile', 'Justfile', 'Rakefile'])

const DOTFILE_RE = /^\.[a-z][a-z0-9._-]*$/i
const RE_URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const RE_WIN_DRIVE = /^[a-z]:[\\/]/i
const SEARCH_OPERATOR = '(?:site|filetype|inurl|intitle|ext):'
const RE_SEARCH_OPERATOR = new RegExp('(?:^|\\s)' + SEARCH_OPERATOR, 'i')
const RE_LEADING_SEARCH_OPERATOR = new RegExp('^' + SEARCH_OPERATOR, 'i')
const RE_WEB_HOST_SEG = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|gov|edu|cn|co|uk|de|jp|fr|ru|info|biz|me|tv|cc|xyz)$/i
const RE_LINE_ANCHOR = /^#L\d+(?:-L?\d+)?$/i
const RE_REL_OR_ROOT = /^(?:\.\.?[\\/]|\/|~\/)/
const RE_FILE_EXT = /\.([a-z0-9]{1,10})$/i
const RE_SINGLE_FILE = /^[a-z0-9._-]+\.[a-z][a-z0-9]{0,9}$/i
const RE_SEARCH_LABEL = /\b(?:google|search)\b|搜索|检索/i
const RE_HTTP_LINK = /\]\((?:<(https?:\/\/[^<>\s]+)>|(https?:\/\/[^\s<>()]+))\)/g
const RE_GOOGLE_HOST = /^(?:www\.)?google\.com$/
const RE_GEMINI_SEARCH_PATH = /^\/gemini\/.+\/search$/i
const RE_NAME_PREFIX_TAIL = /([a-z0-9._-]+)$/i
const RE_PCT_ENCODED = /%[0-9a-f]{2}/i
const RE_HTTP_URL = /^https?:\/\/\S+$/i
// A bare URL ends at either bracket of an adjacent Markdown citation.
const RE_BARE_HTTP_URL = /https?:\/\/[^\s<>()"'[\]`]+/g

let cachedBaseUrl = ''
let cachedBaseOrigin = ''
let cachedBaseParent = ''

/** Resolve and cache origin + registrable parent domain for `opts.base`. */
function baseOriginParentOf(base) {
  if (typeof base !== 'string' || base.length === 0) return { baseOrigin: '', baseParent: '' }
  if (base === cachedBaseUrl) return { baseOrigin: cachedBaseOrigin, baseParent: cachedBaseParent }
  let baseOrigin = ''
  let baseParent = ''
  try {
    const parsed = new URL(base)
    baseOrigin = parsed.origin
    baseParent = parentDomainOf(parsed.hostname)
  } catch {}
  cachedBaseUrl = base
  cachedBaseOrigin = baseOrigin
  cachedBaseParent = baseParent
  return { baseOrigin, baseParent }
}

/** Whether a decoded `search?q=` value is a local file reference rather than a web query. */
function looksLikeLocalPath(raw, { cwd, existsCache, hasAngles = false, getLabel } = {}) {
  const value = raw.trim()
  if (value.length === 0 || /[\r\n]/.test(value)) return false
  if (RE_URI_SCHEME.test(value) && !RE_WIN_DRIVE.test(value)) return false
  if (RE_SEARCH_OPERATOR.test(value) || value.includes('"') || value.includes("'")) return false
  const hashIdx = value.indexOf('#')
  const pathPart = hashIdx >= 0 ? value.slice(0, hashIdx) : value
  const hashPart = hashIdx >= 0 ? value.slice(hashIdx) : ''
  if (pathPart.length === 0 || pathPart.includes('?')) return false
  const segments = pathPart.split(/[\\/]/)
  const firstSeg = segments[0]
  const lastSeg = segments[segments.length - 1]
  if (RE_WEB_HOST_SEG.test(firstSeg)) return false
  // Tier 1: unambiguous file-reference syntax (line anchors, drive/relative/root prefixes, multi-segment file/dotfile/known filename).
  if (RE_LINE_ANCHOR.test(hashPart)) return true
  if (RE_WIN_DRIVE.test(pathPart)) return true
  if (RE_REL_OR_ROOT.test(pathPart)) return true
  if (segments.length > 1 && lastSeg.length > 0) {
    const extMatch = lastSeg.match(RE_FILE_EXT)
    if (extMatch && !/^\d+$/.test(extMatch[1])) return true
    if (DOTFILE_RE.test(lastSeg) || EXTENSIONLESS_FILENAMES.has(lastSeg)) return true
  }
  // Reject explicit web-search labels before looser workspace/angle-bracket tiers (computed lazily).
  const label = typeof getLabel === 'function' ? getLabel() : ''
  if (label.length > 0 && RE_SEARCH_LABEL.test(label)) return false
  // Tier 2: verified against the actual workspace directory (cached per turn).
  if (cwd) {
    const hasSep = segments.length > 1
    const hasDot = pathPart.includes('.')
    if ((hasSep || hasDot || hasAngles || EXTENSIONLESS_FILENAMES.has(pathPart)) && pathExistsInCwd(cwd, pathPart, existsCache)) {
      return true
    }
    // Angle-bracketed dotfiles (e.g. `<.gitignore>`) are unambiguous file refs even before creation.
    if (hasAngles && DOTFILE_RE.test(pathPart)) return true
    return false
  }
  // Tier 3: without a workspace cwd, restore single filenames (including dotfiles) only when explicitly angle-bracketed.
  if (hasAngles) {
    if (RE_SINGLE_FILE.test(pathPart) || DOTFILE_RE.test(pathPart) || EXTENSIONLESS_FILENAMES.has(pathPart)) {
      return true
    }
  }
  return false
}

/** Literal placeholder Gemini-Web's server-side URL filter substitutes for ccTLD-like filenames (`.md`, `.py`, etc.). */
export const INVALID_URL_TOKEN = '[invalid URL]'
const RE_PROSE_URL_ESCAPE = /\\u00(?:2[eE]|3[aA])/g
const RE_TRAILING_PROSE_ESCAPE = /\\(?:u(?:0(?:0(?:[23])?)?)?)?$/

/** Decode `\u002e` (`.`) and `\u003a` (`:`) escapes emitted on a prose `[invalid URL]` retry turn. */
export function decodeProseUrlEscapes(text) {
  if (typeof text !== 'string' || !text.includes('\\u00')) return text
  return text.replace(RE_PROSE_URL_ESCAPE, (m) => (m[4] === '2' ? '.' : ':'))
}

/** Hold back a partial trailing `\u002e`/`\u003a` escape across stream chunk boundaries. */
export function trimIncompleteEscape(text) {
  const start = Math.max(0, text.length - 5)
  const bs = text.indexOf('\\', start)
  if (bs === -1) return text
  return RE_TRAILING_PROSE_ESCAPE.test(text.slice(bs)) ? text.slice(0, bs) : text
}

/** Extract up to 2 short context snippets around `[invalid URL]` to pinpoint corrupted tokens on retry. */
export function extractInvalidUrlSnippets(text) {
  const snippets = []
  let pos = 0
  while (snippets.length < 2) {
    const idx = text.indexOf(INVALID_URL_TOKEN, pos)
    if (idx === -1) break
    const start = Math.max(0, idx - 25)
    const end = Math.min(text.length, idx + INVALID_URL_TOKEN.length + 25)
    const slice = text.slice(start, end).replace(/\s+/g, ' ').trim()
    snippets.push(`${start > 0 ? '...' : ''}${slice}${end < text.length ? '...' : ''}`)
    pos = idx + INVALID_URL_TOKEN.length
  }
  return snippets
}

/** Strip an accidental repeated prefix when a mid-stream prose retry continues from `committed`. */
export function trimContinuationOverlap(committed, continuation) {
  if (committed.length === 0 || continuation.length === 0) return continuation
  if (continuation.startsWith(committed)) return continuation.slice(committed.length)
  const maxOverlap = Math.min(committed.length, continuation.length, 160)
  for (let len = maxOverlap; len >= 4; len--) {
    if (continuation.startsWith(committed.slice(committed.length - len))) {
      return continuation.slice(len)
    }
  }
  const trimmed = continuation.trimStart()
  if (trimmed.length !== continuation.length && trimmed.length >= 8) {
    if (trimmed.startsWith(committed)) return trimmed.slice(committed.length)
    const maxTrimmed = Math.min(committed.length, trimmed.length, 160)
    for (let len = maxTrimmed; len >= 8; len--) {
      if (trimmed.startsWith(committed.slice(committed.length - len))) {
        return trimmed.slice(len)
      }
    }
  }
  return continuation
}

/**
 * Repair Markdown link labels corrupted by Gemini-Web's `[invalid URL]` filter
 * using the link's own local file target (e.g. `[[invalid URL]](<a/state.md>)` -> `[state.md](<a/state.md>)`,
 * `[check_[invalid URL]](<a/check_prose.py>)` -> `[check_prose.py](<a/check_prose.py>)`).
 */
function restoreInvalidUrlLabels(text) {
  if (!text.includes(INVALID_URL_TOKEN) || !text.includes('](')) return text
  let out = ''
  let lastCopy = 0
  let pos = 0
  while (pos < text.length) {
    const mid = text.indexOf('](', pos)
    if (mid === -1) break
    pos = mid + 2
    const open = matchingBracketStart(text, mid, lastCopy)
    if (open === -1) continue
    const label = text.slice(open + 1, mid)
    const idx = label.indexOf(INVALID_URL_TOKEN)
    if (idx === -1 || label.lastIndexOf(INVALID_URL_TOKEN) !== idx) continue
    const destStart = mid + 2
    let dest = ''
    let isAngle = false
    let closeParen = -1
    if (text[destStart] === '<') {
      const closeAngle = text.indexOf('>', destStart + 1)
      if (closeAngle === -1 || text[closeAngle + 1] !== ')') continue
      dest = text.slice(destStart + 1, closeAngle)
      if (dest.length === 0 || /[<>\r\n]/.test(dest)) continue
      isAngle = true
      closeParen = closeAngle + 1
    } else {
      closeParen = text.indexOf(')', destStart)
      if (closeParen === -1) continue
      dest = text.slice(destStart, closeParen)
      if (dest.length === 0 || /[\s<>()\r\n]/.test(dest)) continue
    }
    const before = label.slice(0, idx)
    const after = label.slice(idx + INVALID_URL_TOKEN.length)
    const tailMatch = before.match(RE_NAME_PREFIX_TAIL)
    const namePrefix = tailMatch ? tailMatch[1] : ''
    const leadPrefix = tailMatch ? before.slice(0, before.length - namePrefix.length) : before
    let base = ''
    if (RE_URI_SCHEME.test(dest) && !RE_WIN_DRIVE.test(dest)) {
      // Repair non-search http(s) links from dest; skip non-http schemes and search URLs.
      if (!isHttpUrl(dest) || dest.includes('/search?')) continue
      base = dest
      if (namePrefix.length > 0) {
        try {
          const pathPart = new URL(dest).pathname.replace(/\/+$/, '')
          const slash = pathPart.lastIndexOf('/')
          const rawUrlBase = slash >= 0 ? pathPart.slice(slash + 1) : pathPart
          let urlBase = rawUrlBase
          if (RE_PCT_ENCODED.test(rawUrlBase)) {
            try { urlBase = decodeURIComponent(rawUrlBase) } catch {}
          }
          if (urlBase.length > 0 && urlBase.toLowerCase().startsWith(namePrefix.toLowerCase())) base = urlBase
        } catch {}
      }
    } else {
      const hashIdx = dest.indexOf('#')
      const pathPart = (hashIdx >= 0 ? dest.slice(0, hashIdx) : dest).replace(/[\\/]+$/, '')
      const lastSlash = Math.max(pathPart.lastIndexOf('/'), pathPart.lastIndexOf('\\'))
      const rawBase = lastSlash >= 0 ? pathPart.slice(lastSlash + 1) : pathPart
      if (rawBase.length === 0) continue
      base = rawBase
      if (RE_PCT_ENCODED.test(rawBase)) {
        try { base = decodeURIComponent(rawBase) } catch {}
      }
    }
    const restoredLabel = namePrefix.length > 0 && base.toLowerCase().startsWith(namePrefix.toLowerCase())
      ? `${leadPrefix}${base}${after}`
      : `${before}${base}${after}`
    out += text.slice(lastCopy, open) + `[${restoredLabel}](${isAngle ? `<${dest}>` : dest})`
    lastCopy = closeParen + 1
    pos = lastCopy
  }
  return lastCopy === 0 ? text : out + text.slice(lastCopy)
}

/** Whether `value` is a single standalone `http(s)://` URL (not a multi-word search query). */
function isHttpUrl(value) {
  if (!RE_HTTP_URL.test(value)) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/**
 * Extract the single `q` target from a Google or Gemini-Web proxy `/search?q=...` URL.
 * Returns `undefined` for non-search URLs, external search engines, or multi-parameter search queries.
 */
function extractSearchQuery(rawUrl, baseOrigin, baseParent) {
  if (!rawUrl.includes('/search?')) return undefined
  let parsed
  try { parsed = new URL(rawUrl) } catch { return undefined }
  const host = parsed.hostname.toLowerCase()
  const isGoogleSearch = RE_GOOGLE_HOST.test(host) && parsed.pathname === '/search'
  const isProxySearch = parsed.pathname.endsWith('/search') && (
    (baseOrigin.length > 0 && parsed.origin === baseOrigin)
    || (baseParent.length > 0 && parentDomainOf(host) === baseParent)
    || RE_GEMINI_SEARCH_PATH.test(parsed.pathname)
  )
  if (!isGoogleSearch && !isProxySearch) return undefined
  let q = ''
  let paramCount = 0
  let unencodedInnerQuery = false
  for (const [k, v] of parsed.searchParams) {
    if (paramCount === 0) {
      if (k !== 'q') return undefined
      q = v
      unencodedInnerQuery = parsed.search.startsWith('?q=http') && RE_HTTP_URL.test(q) && q.includes('?')
    } else if (!unencodedInnerQuery) {
      return undefined
    }
    paramCount++
  }
  if (!q) return undefined
  if (unencodedInnerQuery && paramCount > 1) q = parsed.search.slice(3)
  if (parsed.hash && !q.includes('#')) q += parsed.hash
  return q
}

/**
 * Restore local file or http(s) Markdown links that Gemini-Web (and reverse proxies)
 * rewrite into `.../search?q=<target>` web URLs, and repair local link labels
 * redacted to `[invalid URL]`.
 * @param {string} text - answer prose or tool argument string.
 * @param {string | { base?: string, cwd?: string, existsCache?: Map<string, boolean>, prefix?: string }} [baseOrOpts]
 * @returns {string} text with local file and rewritten http(s) links restored.
 */
export function restoreLocalLinks(text, baseOrOpts) {
  if (typeof text !== 'string') return text
  const hasLink = text.includes('](')
  const hasSearch = text.includes('/search?')
  const hasInvalidLabel = hasLink && text.includes(INVALID_URL_TOKEN)
  if (!hasSearch && !hasInvalidLabel) return text
  let out = text
  if (hasSearch) {
    const opts = typeof baseOrOpts === 'string' ? { base: baseOrOpts } : (baseOrOpts ?? {})
    const { baseOrigin, baseParent } = baseOriginParentOf(opts.base)
    if (hasLink) {
      out = out.replace(RE_HTTP_LINK, (match, angleUrl, bareUrl, offset, full) => {
        const q = extractSearchQuery(angleUrl ?? bareUrl, baseOrigin, baseParent)
        if (q === undefined) return match
        const getLabel = () => linkLabelBefore(full, offset, opts.prefix)
        if (isHttpUrl(q)) {
          if (isSearchLabel(getLabel())) return match
        } else if (!looksLikeLocalPath(q, { cwd: opts.cwd, existsCache: opts.existsCache, hasAngles: angleUrl !== undefined, getLabel })) {
          return match
        }
        const needsAngles = angleUrl !== undefined || /[\s()]/.test(q)
        return needsAngles ? `](<${q}>)` : `](${q})`
      })
    }
    if (out.includes('/search?')) {
      out = out.replace(RE_BARE_HTTP_URL, (match, offset, full) => {
        // Do not override Markdown links intentionally preserved by RE_SEARCH_LABEL above.
        if (destinationLabelEnd(full, offset) !== -1) return match
        const q = extractSearchQuery(match, baseOrigin, baseParent)
        return q !== undefined && isHttpUrl(q) ? q : match
      })
    }
  }
  return hasInvalidLabel ? restoreInvalidUrlLabels(out) : out
}

/** restoreLocalLinks already handles embedded bare URLs. Only a whole argument
 * can additionally stand for a local path. Never reprocess a Markdown target. */
function unwrapSearchArgument(text, opts) {
  if (!text.includes('/search?')) return text
  const trimmed = text.trim()
  if (!RE_HTTP_URL.test(trimmed)) return text
  const { baseOrigin, baseParent } = baseOriginParentOf(typeof opts === 'string' ? opts : opts?.base)
  const q = extractSearchQuery(trimmed, baseOrigin, baseParent)
  if (q === undefined || !(isHttpUrl(q) || looksLikeLocalPath(q, opts ?? {}))) return text
  return text.length === trimmed.length ? q : text.replace(trimmed, () => q)
}

/** Find the opening `[` index on the current line that matches the `]` at `closeIdx`, or -1. */
function matchingBracketStart(text, closeIdx, minStart = 0) {
  let depth = 0
  for (let i = closeIdx; i >= minStart; i--) {
    const ch = text.charCodeAt(i)
    if (ch === 10 || ch === 13) return -1
    if (ch === 93) depth++
    else if (ch === 91 && --depth === 0) return i
  }
  return -1
}

const LINK_WINDOW = 512
const LABEL_WINDOW = 160

/** Exclusive end of a short Markdown destination. Parentheses inside <...>
 * are literal. A bare target may itself contain balanced parentheses. */
function destinationEnd(text, start) {
  const angle = text[start] === '<'
  const limit = Math.min(text.length, start + LINK_WINDOW)
  let depth = 0
  for (let i = start; i < limit; i++) {
    const ch = text[i]
    if (ch === '\n' || ch === '\r') break
    if (angle) {
      if (ch === '>' && text[i + 1] === ')') return i + 2
    } else if (ch === '(') depth++
    else if (ch === ')') {
      if (!depth) return i + 1
      depth--
    }
  }
  return -1
}

/** Hold back an unclosed Markdown link, `[...]` label, or bare `/search` URL at the end of a streamed chunk. */
export function trimIncompleteLink(text) {
  const hasBracket = text.includes('[') || text.includes(']')
  if (hasBracket) {
    const open = text.lastIndexOf('](')
    if (open !== -1) {
      const tailStart = open + 2
      if (text.length - tailStart < LINK_WINDOW && text.indexOf('\n', tailStart) === -1 && destinationEnd(text, tailStart) < 0) {
        const labelStart = matchingBracketStart(text, open)
        if (labelStart !== -1 && text.slice(labelStart, open).includes(INVALID_URL_TOKEN)) {
          return text.slice(0, labelStart)
        }
        return text.slice(0, open)
      }
    }
    const lineStart = text.lastIndexOf('\n') + 1
    if (text.indexOf('[', lineStart) !== -1) {
      const stack = []
      let lastClosedStart = -1
      for (let i = lineStart; i < text.length; i++) {
        const ch = text.charCodeAt(i)
        if (ch === 91) stack.push(i)
        else if (ch === 93 && stack.length > 0) lastClosedStart = stack.pop()
      }
      const holdIdx = stack.find((idx) => text.length - idx < LABEL_WINDOW)
      if (holdIdx !== undefined) {
        return text.slice(0, holdIdx)
      }
      if (text.endsWith(']')) {
        if (lastClosedStart !== -1 && text.length - lastClosedStart < LABEL_WINDOW && text.slice(lastClosedStart).includes(INVALID_URL_TOKEN)) {
          return text.slice(0, lastClosedStart)
        }
        return text.slice(0, -1)
      }
    } else if (text.endsWith(']')) {
      return text.slice(0, -1)
    }
  }
  // A proxy URL may be split before the first character of `/search`.
  // Hold at most one unfinished URL, including a partial scheme, not the line.
  const tail = text.slice(-LINK_WINDOW)
  const url = /https?:\/\/[^\s<>()"'[\]`]*$/i.exec(tail)
  if (url) return text.slice(0, -url[0].length)
  const h = tail.toLowerCase().lastIndexOf('h')
  if (h >= 0 && tail.length - h < 8) {
    const part = tail.slice(h).toLowerCase()
    if ('https://'.startsWith(part) || 'http://'.startsWith(part)) return text.slice(0, -part.length)
  }
  return text
}

/** Split off prose already sent after a short redacted filename or URL. Only
 * accept an exact replay of that suffix, including a single closing mark. */
function afterRedaction(old, rest) {
  const stop = old.search(/[\s,;!，。；：！？、）】》”’`"']|[.:?](?![a-z0-9/\\])/i)
  let end = stop < 0 ? old.length : stop
  // Chinese prose often follows an ASCII file extension without a space.
  const ext = /\.[a-z0-9]{1,10}(?=[\u3400-\u9fff])/i.exec(old.slice(0, end))
  if (ext) end = ext.index + ext[0].length
  // Keep a closing delimiter outside the token only if it reappears verbatim.
  if (/[)\]}]/.test(old[end - 1]) && rest.startsWith(old.slice(end - 1))) end--
  if (!/[.:/]/.test(old.slice(0, end))) return undefined
  const suffix = old.slice(end)
  if (rest.startsWith(suffix)) return rest.slice(suffix.length)
  if (suffix.startsWith(rest)) return ''
}

/**
 * Reconcile an upstream mid-stream rewrite against already-emitted text so
 * streamed deltas and the final text block stay strictly monotonic.
 * When upstream retroactively replaces an earlier URL/domain with `[invalid URL]`,
 * preserve the clean emitted prefix and append only the genuinely new tail.
 */
export function reconcileRewrittenTail(emitted, candidate) {
  if (emitted.length === 0 || candidate.startsWith(emitted)) return candidate
  let lcp = 0
  const minLen = Math.min(emitted.length, candidate.length)
  while (lcp < minLen && emitted.charCodeAt(lcp) === candidate.charCodeAt(lcp)) lcp++
  const emittedAfterLen = emitted.length - lcp
  if (lcp === candidate.length) return emitted

  // Do not align a generic suffix inside the new label or destination. Both
  // can contain the entire old filename, leaving a dangling ](target) or ).
  let anchorStart = lcp
  if (emittedAfterLen <= LINK_WINDOW && candidate[lcp] === '[') {
    const head = candidate.slice(lcp, lcp + 1 + LABEL_WINDOW + 2)
    const close = head.indexOf('](')
    if (close > 1 && matchingBracketStart(head, close) === 0) {
      const start = lcp + close + 2
      const end = destinationEnd(candidate, start)
      if (end < 0) return emitted
      const target = candidate[start] === '<' ? candidate.slice(start + 1, end - 2) : candidate.slice(start, end - 1)
      const file = target.slice(Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\')) + 1)
      for (const match of [head.slice(1, close), file.includes('.') ? file : '']) {
        if (!match || !emitted.startsWith(match, lcp)) continue
        const suffix = emitted.slice(lcp + match.length)
        if (candidate.startsWith(suffix, end)) return emitted + candidate.slice(end + suffix.length)
      }
      anchorStart = end
    } else if (head.length <= 1 + LABEL_WINDOW && !head.includes(']')) {
      // The streaming link guard can hold back the closing bracket itself.
      return emitted
    }
  }
  if (candidate.startsWith(INVALID_URL_TOKEN, lcp) && emittedAfterLen <= LINK_WINDOW) {
    const extra = afterRedaction(emitted.slice(lcp), candidate.slice(lcp + INVALID_URL_TOKEN.length))
    if (extra !== undefined) return emitted + extra
  }
  // A short final numeric revision (e.g. 2025 -> 2026) has a known end if
  // the width is unchanged. Keep the delivered number and only add new text.
  if (lcp >= 8 && emittedAfterLen <= 16 && candidate.length > emitted.length
      && /^\d+$/.test(emitted.slice(lcp)) && /^\d+$/.test(candidate.slice(lcp, emitted.length))
      && !/\d/.test(candidate[emitted.length])) return emitted + candidate.slice(emitted.length)

  // Keep exact suffix matches near the delivered boundary. A distant mention
  // in a new paragraph is not evidence that the intervening text was delivered.
  const maxAnchor = Math.min(emittedAfterLen, 48)
  const start = Math.max(anchorStart, emitted.length - maxAnchor - LINK_WINDOW)
  const nearby = candidate.slice(start, emitted.length + LINK_WINDOW)
  for (let len = maxAnchor; len >= 6; len--) {
    const pos = nearby.indexOf(emitted.slice(-len))
    if (pos !== -1) return emitted + candidate.slice(start + pos + len)
  }
  const lastToken = nearby.lastIndexOf(INVALID_URL_TOKEN)
  if (lastToken >= 0) {
    const rest = candidate.slice(start + lastToken + INVALID_URL_TOKEN.length)
    for (let len = Math.min(emittedAfterLen, 5); len >= 3; len--) {
      const anchor = emitted.slice(emitted.length - len)
      if (rest.startsWith(anchor)) {
        return emitted + rest.slice(len)
      }
    }
  }
  return emitted
}

/** Latest direct human user message text (ignoring system/assistant/tool history, reminders, and subagent notices). */
export function latestDirectUserText(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (messages[i].source?.kind === 'compact-checkpoint') break
    if (!isDirectUserMessage(messages[i])) continue
    const text = textOf(messages[i]).trimStart()
    if (text.length > 0) return text
  }
  return ''
}

/** Whether any string leaf inside a parsed JSON value satisfies `predicate`. */
function someStringLeaf(value, predicate) {
  if (typeof value === 'string') return predicate(value)
  if (Array.isArray(value)) return value.some((item) => someStringLeaf(item, predicate))
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) {
      if (someStringLeaf(item, predicate)) return true
    }
  }
  return false
}

/** Whether a decoded string contains a residual upstream-rewritten Google/proxy `/search?q=` link. */
function hasCorruptedSearchUrl(text, latestUserText, linkOpts) {
  if (!text.includes('/search?')) return false
  const { baseOrigin, baseParent } = baseOriginParentOf(linkOpts?.base)
  for (const match of text.matchAll(RE_BARE_HTTP_URL)) {
    const url = match[0]
    const q = extractSearchQuery(url, baseOrigin, baseParent)
    if (q === undefined) continue
    if (latestUserText.length > 0 && latestUserText.includes(url)) continue
    let host = ''
    try { host = new URL(url).hostname.toLowerCase() } catch { continue }
    const end = destinationLabelEnd(text, match.index)
    if (end >= 0 && isHttpUrl(q) && isSearchLabel(linkLabelBefore(text, end))) continue
    // Only a leading operator such as site: can masquerade as a URI scheme.
    if (!RE_GOOGLE_HOST.test(host) || (RE_URI_SCHEME.test(q) && !RE_LEADING_SEARCH_OPERATOR.test(q))) return true
  }
  return false
}

/** Return unique tool names whose parsed arguments were corrupted by upstream `[invalid URL]` or `/search?q=` rewrites. */
export function corruptedToolCallNames(calls, latestUser, linkOpts) {
  if (!Array.isArray(calls) || calls.length === 0) return []
  const allowInvalidToken = latestUser.includes(INVALID_URL_TOKEN)
  const names = []
  const seen = new Set()
  for (const call of calls) {
    if (typeof call?.arguments !== 'string') continue
    const hasInvalid = !allowInvalidToken && call.arguments.includes(INVALID_URL_TOKEN)
    let hasSearch = false
    if (!hasInvalid && call.arguments.includes('/search?')) {
      try {
        hasSearch = someStringLeaf(JSON.parse(call.arguments), (s) => hasCorruptedSearchUrl(s, latestUser, linkOpts))
      } catch {}
    }
    if ((hasInvalid || hasSearch) && !seen.has(call.name)) {
      seen.add(call.name)
      names.push(call.name)
    }
  }
  return names
}

/** Recursively sanitize auto-linkified URLs and rewritten search/local links inside tool call arguments. */
export function sanitizeArguments(value, linkOpts) {
  if (typeof value === 'string') {
    const unwrapped = unwrapAutoLinks(value)
    const restored = restoreLocalLinks(unwrapped, linkOpts)
    const cleaned = restored !== unwrapped ? unwrapAutoLinks(restored) : restored
    return unwrapSearchArgument(cleaned, linkOpts)
  }
  if (Array.isArray(value)) return value.map(item => sanitizeArguments(item, linkOpts))
  if (value !== null && typeof value === 'object') {
    const cleaned = Object.create(null)
    for (const [k, v] of Object.entries(value)) cleaned[k] = sanitizeArguments(v, linkOpts)
    return cleaned
  }
  return value
}

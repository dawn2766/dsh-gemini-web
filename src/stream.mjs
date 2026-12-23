/** Translate cumulative snapshots into append-only DSH blocks, including private follow-ups. */
import {
  INVALID_URL_TOKEN, decodeProseUrlEscapes, reconcileRewrittenTail, restoreLocalLinks,
  trimContinuationOverlap, trimIncompleteEscape, trimIncompleteLink,
} from './links.mjs'
import { mayBeEnvelope, scanToolFences } from './tools.mjs'

/** How many characters of an answer are held back before any of it streams. */
const HOLD_BACK = 40

/** Shared regex fragments for whole-message anchored canned fallback/refusal detection. */
const R = String.raw
const EN_APOLOGY_OPENER = R`(?:(?:(?:(?:i'?m|we'?re)\s+)?sorry|oops|apologies)[,!.\s:]+(?:but\s+)?)?`
const EN_RETRY_TAIL = R`(?:please\s+)?try(?:\s+your\s+request)?\s+again(?:\s+(?:later|in\s+a\s+(?:moment|few\s+(?:moments|seconds|minutes))))?`
const ZH_APOLOGY_OPENER = R`(?:(?:很?抱歉|对不起|對不起|不好意思)[，,。！!：:\s]*)?`
const ZH_SERVICE = R`(?:系统|系統|服务器|伺服器|服务|服務)`
const ZH_ERROR_NOUN = R`(?:问题|問題|故障|异常|異常|错误|錯誤)`
const ZH_REQ_REPLY = R`(?:(?:处理|處理)(?:你|您)的(?:请求|請求|要求)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應))`
const ZH_RETRY_TAIL = R`(?:请|請)?(?:稍[后後候])?(?:再|重|重新)(?:试|試|尝[试試]|嘗試)(?:一次|一下|(?:你|您)的(?:请求|請求|要求))?`
const ZH_LLM_IDENTITY = R`(?:(?:我)?(?:作为|作為)(?:一个|一個)?(?:大型)?(?:语言|語言)模型|我(?:只是|僅是)(?:一个|一個)(?:文本|语言|語言)\s*(?:AI|模型))`

/**
 * Whole-message anchored canned fallback errors (transient/overload) from Gemini-Web.
 *
 * Every pattern is anchored (^...$) and paired with a 120-char ceiling so normal
 * short replies quoting an error, reporting a command failure, or adding real
 * follow-up content never trigger retries or car switches.
 */
const CANNED_FALLBACK_PATTERNS = [
  // English fallback errors (error phrase + retry prompt)
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`something went wrong(?:\s+while\s+(?:processing|generating)\s+(?:your\s+request|(?:a|the)\s+response))?`
    + R`|an(?:\s+unexpected|\s+internal)?\s+error(?:\s+has)?\s+occurred`
    + R`|there was an error(?:\s+(?:generating|processing)\s+(?:(?:a|the)\s+response|your\s+request))?`
    + R`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)\s+your\s+request(?:\s+right\s+now)?`
    + R`)[.,!?\s]+${EN_RETRY_TAIL}[.!?]?$`,
    'i',
  ),
  // Chinese fallback errors (error phrase + retry prompt)
  new RegExp(
    R`^${ZH_APOLOGY_OPENER}(?:`
    + R`(?:${ZH_SERVICE}|我(?:似乎)?)?(?:出了[点點]|(?:出现|出現|发生|發生|遇到)(?:了)?(?:一[些点點]|一个|一個|未知|内部|內部)?)(?:小)?${ZH_ERROR_NOUN}`
    + R`|${ZH_SERVICE}?(?:出错|出錯)了?`
    + R`|${ZH_REQ_REPLY}(?:(?:时|時)(?:出错|出錯|(?:发生|發生|出现|出現)(?:了)?(?:错误|錯誤|问题|問題))|(?:失败|失敗))`
    + R`|(?:暂时|暫時)?(?:无法|無法)${ZH_REQ_REPLY}`
    + R`|(?:当前|當前)?${ZH_SERVICE}(?:暂时|暫時)?(?:内部|內部)?(?:不可用|无法使用|無法使用|繁忙|异常|異常|故障|错误|錯誤)`
    + R`|(?:请求|請求)(?:(?:过于|過於)?(?:频繁|頻繁)|(?:失败|失敗))`
    + R`|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)`
    + R`)[，,。！!.\s]*${ZH_RETRY_TAIL}[。！!.?？]?$`,
  ),
]

/** Whole-message anchored canned capability/policy refusals from Gemini-Web. */
const CANNED_REFUSAL_PATTERNS = [
  // English canned refusals (first-person error/fulfillment refusal + optional canned tail)
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering an error|having (?:a hard time|trouble) fulfilling(?:\s+your\s+request)?)`
    + R`|(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+encountered an error`
    + R`)(?:\s+(?:and\s+(?:can(?:'t|not)|could(?:n't|\s+not))\s+(?:answer|complete|process|fulfill)\s+(?:that|your\s+request)(?:\s+right\s+now)?|while\s+(?:processing|generating)\s+(?:your\s+request|a\s+response)))?`
    + R`(?:[.,!?\s]+(?:${EN_RETRY_TAIL}|can\s+i\s+(?:try|help(?:\s+you)?(?:\s+with)?)\s+something\s+else(?:\s+for\s+you)?|sorry\s+about\s+this))?[.!?]?$`,
    'i',
  ),
  // English LLM/text-AI identity refusals
  new RegExp(
    R`^${EN_APOLOGY_OPENER}(?:`
    + R`as\s+an?\s+(?:ai|large\s+language|language|text-based)\s+(?:model|ai|assistant)[,\s]+(?:i\s+)?(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist|answer|do|fulfill)(?:\s+(?:with\s+)?(?:that|this|your\s+request))?`
    + R`|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based\s+ai[,\s]+(?:and\s+)?(?:that\s+is\s+outside\s+(?:of\s+)?my\s+capabilities|i\s+(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist)(?:\s+with\s+that)?)`
    + R`)[.!?]?$`,
    'i',
  ),
  // Chinese canned refusals (requires LLM/text-AI identity or explicit "这方面/此类" scope)
  new RegExp(
    R`^${ZH_APOLOGY_OPENER}(?:`
    + R`${ZH_LLM_IDENTITY}[，,。！!\s]+(?:我)?(?:暂时|暫時)?(?:在(?:这|這)(?:方面|个问题上|個問題上))?(?:无法|無法|没法|沒法)(?:提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|帮(?:到|得了|助)(?:你|您))`
    + R`|我(?:暂时|暫時)?(?:(?:无法|無法|没法|沒法)提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|在(?:这|這)(?:方面|个问题上|個問題上)(?:无法|無法|没法|沒法)帮(?:到|得了|助)(?:你|您))(?:[，,。！!\s]+(?:因为|因為)?${ZH_LLM_IDENTITY})?`
    + R`)[。！!.?？]?$`,
    'i',
  ),
]

/** Compact prefix check used only during streaming hold-back (<=120 chars) so chunked apologies do not leak before settling. */
const CANNED_APOLOGY_PREFIX = new RegExp(
  R`^(?:`
  + R`(?:(?:i'?m|we'?re)\s+)?sorry[,!.\s:]|(?:oops|apologies)[,!.\s:]`
  + R`|something went wrong|an(?:\s+unexpected|\s+internal)?\s+error|there was an error`
  + R`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)`
  + R`|i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering|having\s+(?:a\s+hard\s+time|trouble))`
  + R`|(?:i|we)(?:'ve|\s+have)?\s+encountered`
  + R`|as\s+an?\s+(?:ai|large\s+language|language|text-based)|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based`
  + R`|很?抱歉|对不起|對不起|不好意思`
  + R`|(?:当前|當前)?${ZH_SERVICE}|出了[点點]|出现|出現|发生|發生|遇到|出错|出錯`
  + R`|(?:处理|處理)(?:你|您)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應)|(?:暂时|暫時)?(?:无法|無法)`
  + R`|(?:请求|請求)(?:过于|過於|频繁|頻繁|失败|失敗)|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)`
  + R`|(?:我)?(?:作为|作為)|我(?:似乎|只是|僅是|暂时|暫時|无法|無法|没法|沒法|在[这這])`
  + R`)`,
  'i',
)

/** A canned apology is a short refusal, never a long answer that quotes one. */
const APOLOGY_MAX_CHARS = 120

/**
 * Classify a short settled answer as an upstream canned fallback error or refusal.
 * @param {string} text - the settled answer.
 * @returns {'fallback' | 'refusal' | undefined}
 */
export function classifyCannedResponse(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > APOLOGY_MAX_CHARS) return undefined
  if (CANNED_FALLBACK_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'fallback'
  if (CANNED_REFUSAL_PATTERNS.some((pattern) => pattern.test(trimmed))) return 'refusal'
  return undefined
}

/** Whether a streamed prefix could still settle into a canned apology. */
function mayBeApology(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trimStart()
  return trimmed.length > 0 && trimmed.length <= APOLOGY_MAX_CHARS && CANNED_APOLOGY_PREFIX.test(trimmed)
}

/** One instance owns all text and reasoning delivered for one Harness step. */
export class AnswerStream {
  constructor(push, { hasTools, allowInvalidUrlToken, linkOptions }) {
    this.push = push
    this.hasTools = hasTools
    this.holdInvalidUrl = !allowInvalidUrlToken
    this.linkOptions = linkOptions
    this.nextIndex = 0
    this.reasoning = ''
    this.committed = ''
    this.round = ''
    this.decodeEscapes = false
    this.overlap = false
    this.beginRound()
  }

  /** A private tool has completed. Keep a single reasoning block across rounds.
   * Retries within this round use beginAttempt() and retain the step prefix. */
  beginRound() {
    this.roundReasoning = ''
    this.roundStart = this.committed.length
    this.beginAttempt()
  }

  beginAttempt() {
    this.fences = {}
    this.rawPrefix = ''
    this.heldReplay = ''
    this.holding = true
    this.suppressed = false
  }

  get text() { return this.committed + this.round }

  format(raw, prefix = '') {
    return restoreLocalLinks(this.decodeEscapes ? decodeProseUrlEscapes(raw) : raw, this.linkOptions(prefix))
  }

  /** The append-only stream cannot retract a prefix replaced by the site. */
  restore(raw) {
    const extending = raw.slice(0, this.rawPrefix.length) === this.rawPrefix
    let text = extending ? this.format(raw.slice(this.rawPrefix.length), this.rawPrefix.slice(-160)) : this.format(raw)
    if (!this.round && this.overlap) text = trimContinuationOverlap(this.committed.slice(this.roundStart), text)
    return extending ? this.round + text : reconcileRewrittenTail(this.round, text)
  }

  /** Never match already-sent prose against a string inside a replacement tool request. */
  beforeTool(text, fence) {
    return fence?.proseEnd ? this.restore(text.slice(0, fence.proseEnd)) : this.round
  }

  append(delta) {
    if (!delta) return
    if (this.textIndex === undefined) {
      this.textIndex = this.nextIndex++
      this.push({ type: 'block-start', index: this.textIndex, blockType: 'text' })
    }
    this.push({ type: 'text-delta', index: this.textIndex, text: delta })
    this.round += delta
  }

  /** Flush held punctuation before a correction or an internal tool result. */
  commit(prose, paragraph = false) {
    this.append(prose.slice(this.round.length))
    if (paragraph) {
      // Correction may already have committed the whole progress note.
      const end = this.committed.slice(-2) + this.round.slice(-2)
      if (end && !end.endsWith('\n\n')) this.append(end.endsWith('\n') ? '\n' : '\n\n')
    }
    this.committed += this.round
    this.round = ''
    this.overlap = !paragraph && this.committed.length > this.roundStart
  }

  grow({ steps, text }) {
    // A retry can replay these steps with different wording. Emit only strict extensions.
    const reasoning = steps.join('\n\n')
    if (reasoning.length > this.roundReasoning.length && reasoning.startsWith(this.roundReasoning)) {
      if (this.reasoningIndex === undefined) {
        this.reasoningIndex = this.nextIndex++
        this.push({ type: 'block-start', index: this.reasoningIndex, blockType: 'reasoning' })
      }
      const separator = this.reasoning && !this.roundReasoning ? '\n\n' : ''
      const delta = separator + reasoning.slice(this.roundReasoning.length)
      this.push({ type: 'reasoning-delta', index: this.reasoningIndex, text: delta })
      this.reasoning += delta
      this.roundReasoning = reasoning
    }
    if (this.suppressed) return
    if (this.holding) {
      if (text.trimStart().length < HOLD_BACK || mayBeApology(text)) return
      this.holding = false
    }
    // A rewrite can replace the entire snapshot, even after prose started streaming.
    if (this.hasTools && mayBeEnvelope(text)) return
    const raw = this.hasTools ? text.slice(0, scanToolFences(text, this.fences).safeEnd) : text
    // The fence can grow for many frames while its preceding note is unchanged.
    if (this.overlap && raw === this.heldReplay) return
    const extending = raw.slice(0, this.rawPrefix.length) === this.rawPrefix
    const offset = extending ? this.rawPrefix.length : 0
    let tail = trimIncompleteLink(raw.slice(offset))
    if (this.decodeEscapes) tail = trimIncompleteEscape(tail)
    if (!tail) return
    let delta = this.format(tail, extending ? this.rawPrefix.slice(-160) : '')
    if (this.overlap) {
      // Decide only on streamable prose. A partial URL or the hidden fence can
      // make a replay look distinct before the last held character arrives.
      const previous = this.committed.slice(this.roundStart)
      const probe = delta.trimStart()
      if (!probe || previous.startsWith(probe) || (probe.length < 160 && previous.slice(-160).includes(probe))) {
        this.heldReplay = raw
        return
      }
      delta = trimContinuationOverlap(previous, delta)
    }
    if (!extending) {
      delta = reconcileRewrittenTail(this.round, delta).slice(this.round.length)
      if (!delta) return
    }
    if (this.holdInvalidUrl && delta.includes(INVALID_URL_TOKEN)) {
      this.suppressed = true
      return
    }
    this.overlap = false
    this.rawPrefix = raw.slice(0, offset + tail.length)
    this.append(delta)
  }

  close(answer, calls) {
    this.append(answer.slice(this.text.length))
    if (this.textIndex !== undefined) {
      this.push({ type: 'block-end', index: this.textIndex, block: { type: 'text', text: this.text } })
    }
    for (const call of calls ?? []) {
      const index = this.nextIndex++
      this.push({ type: 'block-start', index, blockType: 'tool-call' })
      this.push({ type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments })
      this.push({ type: 'block-end', index, block: { type: 'tool-call', ...call } })
    }
    if (this.reasoningIndex !== undefined) {
      this.push({ type: 'block-end', index: this.reasoningIndex, block: { type: 'reasoning', text: this.reasoning } })
    }
  }
}

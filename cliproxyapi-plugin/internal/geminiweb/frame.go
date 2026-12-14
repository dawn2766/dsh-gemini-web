package geminiweb

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	cardContentRE = regexp.MustCompile(`^\s*https?://googleusercontent\.com/card_content/[\w-]+`)
	artifactURLRE = regexp.MustCompile(`[ \t]*https?://googleusercontent\.com/[\w-]+/[\w-]+(?:\?[^\s]*)?[ \t]*\n*`)
	multiNewlineRE = regexp.MustCompile(`\n{3,}`)
	blankLineRE    = regexp.MustCompile(`\r?\n\s*\r?\n`)
	enApologyOpener = `(?:(?:(?:(?:i'?m|we'?re)\s+)?sorry|oops|apologies)[,!.\s:]+(?:but\s+)?)?`
	enRetryTail     = `(?:please\s+)?try(?:\s+your\s+request)?\s+again(?:\s+(?:later|in\s+a\s+(?:moment|few\s+(?:moments|seconds|minutes))))?`
	zhApologyOpener = `(?:(?:很?抱歉|对不起|對不起|不好意思)[，,。！!：:\s]*)?`
	zhService       = `(?:系统|系統|服务器|伺服器|服务|服務)`
	zhErrorNoun     = `(?:问题|問題|故障|异常|異常|错误|錯誤)`
	zhReqReply      = `(?:(?:处理|處理)(?:你|您)的(?:请求|請求|要求)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應))`
	zhRetryTail     = `(?:请|請)?(?:稍[后後候])?(?:再|重|重新)(?:试|試|尝[试試]|嘗試)(?:一次|一下|(?:你|您)的(?:请求|請求|要求))?`
	zhLLMIdentity   = `(?:(?:我)?(?:作为|作為)(?:一个|一個)?(?:大型)?(?:语言|語言)模型|我(?:只是|僅是)(?:一个|一個)(?:文本|语言|語言)\s*(?:AI|模型))`

	fallbackPatterns = []*regexp.Regexp{
		// English fallback errors (error phrase + retry prompt)
		regexp.MustCompile(`(?i)^` + enApologyOpener + `(?:` +
			`something went wrong(?:\s+while\s+(?:processing|generating)\s+(?:your\s+request|(?:a|the)\s+response))?` +
			`|an(?:\s+unexpected|\s+internal)?\s+error(?:\s+has)?\s+occurred` +
			`|there was an error(?:\s+(?:generating|processing)\s+(?:(?:a|the)\s+response|your\s+request))?` +
			`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)\s+your\s+request(?:\s+right\s+now)?` +
			`)[.,!?\s]+` + enRetryTail + `[.!?]?$`),
		// Chinese fallback errors (error phrase + retry prompt)
		regexp.MustCompile(`^` + zhApologyOpener + `(?:` +
			`(?:` + zhService + `|我(?:似乎)?)?(?:出了[点點]|(?:出现|出現|发生|發生|遇到)(?:了)?(?:一[些点點]|一个|一個|未知|内部|內部)?)(?:小)?` + zhErrorNoun +
			`|` + zhService + `?(?:出错|出錯)了?` +
			`|` + zhReqReply + `(?:(?:时|時)(?:出错|出錯|(?:发生|發生|出现|出現)(?:了)?(?:错误|錯誤|问题|問題))|(?:失败|失敗))` +
			`|(?:暂时|暫時)?(?:无法|無法)` + zhReqReply +
			`|(?:当前|當前)?` + zhService + `(?:暂时|暫時)?(?:内部|內部)?(?:不可用|无法使用|無法使用|繁忙|异常|異常|故障|错误|錯誤)` +
			`|(?:请求|請求)(?:(?:过于|過於)?(?:频繁|頻繁)|(?:失败|失敗))` +
			`|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)` +
			`)[，,。！!.\s]*` + zhRetryTail + `[。！!.?？]?$`),
	}
	refusalPatterns = []*regexp.Regexp{
		// English canned refusals (first-person error/fulfillment refusal + optional canned tail)
		regexp.MustCompile(`(?i)^` + enApologyOpener + `(?:` +
			`i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering an error|having (?:a hard time|trouble) fulfilling(?:\s+your\s+request)?)` +
			`|(?:i(?:'ve|\s+have)?|we(?:'ve|\s+have)?)\s+encountered an error` +
			`)(?:\s+(?:and\s+(?:can(?:'t|not)|could(?:n't|\s+not))\s+(?:answer|complete|process|fulfill)\s+(?:that|your\s+request)(?:\s+right\s+now)?|while\s+(?:processing|generating)\s+(?:your\s+request|a\s+response)))?` +
			`(?:[.,!?\s]+(?:` + enRetryTail + `|can\s+i\s+(?:try|help(?:\s+you)?(?:\s+with)?)\s+something\s+else(?:\s+for\s+you)?|sorry\s+about\s+this))?[.!?]?$`),
		// English LLM/text-AI identity refusals
		regexp.MustCompile(`(?i)^` + enApologyOpener + `(?:` +
			`as\s+an?\s+(?:ai|large\s+language|language|text-based)\s+(?:model|ai|assistant)[,\s]+(?:i\s+)?(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist|answer|do|fulfill)(?:\s+(?:with\s+)?(?:that|this|your\s+request))?` +
			`|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based\s+ai[,\s]+(?:and\s+)?(?:that\s+is\s+outside\s+(?:of\s+)?my\s+capabilities|i\s+(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:help|assist)(?:\s+with\s+that)?)` +
			`)[.!?]?$`),
		// Chinese canned refusals (requires LLM/text-AI identity or explicit "这方面/此类" scope)
		regexp.MustCompile(`(?i)^` + zhApologyOpener + `(?:` +
			zhLLMIdentity + `[，,。！!\s]+(?:我)?(?:暂时|暫時)?(?:在(?:这|這)(?:方面|个问题上|個問題上))?(?:无法|無法|没法|沒法)(?:提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|帮(?:到|得了|助)(?:你|您))` +
			`|我(?:暂时|暫時)?(?:(?:无法|無法|没法|沒法)提供(?:这|這)(?:方面|类|類)的(?:帮助|幫助|协助|協助)|在(?:这|這)(?:方面|个问题上|個問題上)(?:无法|無法|没法|沒法)帮(?:到|得了|助)(?:你|您))(?:[，,。！!\s]+(?:因为|因為)?` + zhLLMIdentity + `)?` +
			`)[。！!.?？]?$`),
	}
	apologyPrefixRE = regexp.MustCompile(`(?i)^(?:` +
		`(?:(?:i'?m|we'?re)\s+)?sorry[,!.\s:]|(?:oops|apologies)[,!.\s:]` +
		`|something went wrong|an(?:\s+unexpected|\s+internal)?\s+error|there was an error` +
		`|(?:i(?:'m|\s+am)?\s+)?(?:unable to|couldn'?t|could not|can'?t|cannot)\s+(?:process|complete|fulfill)` +
		`|i(?:'m|\s+am|\s+seem\s+to\s+be)\s+(?:encountering|having\s+(?:a\s+hard\s+time|trouble))` +
		`|(?:i|we)(?:'ve|\s+have)?\s+encountered` +
		`|as\s+an?\s+(?:ai|large\s+language|language|text-based)|i(?:'m|\s+am)\s+(?:just\s+)?a\s+text-based` +
		`|很?抱歉|对不起|對不起|不好意思` +
		`|(?:当前|當前)?` + zhService + `|出了[点點]|出现|出現|发生|發生|遇到|出错|出錯` +
		`|(?:处理|處理)(?:你|您)|(?:生成|产生|產生)(?:回复|回覆|回答|响应|回應)|(?:暂时|暫時)?(?:无法|無法)` +
		`|(?:请求|請求)(?:过于|過於|频繁|頻繁|失败|失敗)|(?:网络|網路|網絡)(?:异常|異常|故障|错误|錯誤)` +
		`|(?:我)?(?:作为|作為)|我(?:似乎|只是|僅是|暂时|暫時|无法|無法|没法|沒法|在[这這])` +
		`)`)
	flaggedWordRE = regexp.MustCompile(`【([^】]{1,40})】`)
	bardErrorInfoRE = regexp.MustCompile(`BardErrorInfo[^\[]*\[(\d+)[^"\]]*"([^"]+)"`)
)

const maxFrameBytes = 16 * 1024 * 1024

// FrameScanner incrementally extracts top-level balanced JSON arrays from
// Gemini-Web's StreamGenerate response stream (ignoring unreliable length prefixes).
type FrameScanner struct {
	buf      strings.Builder
	depth    int
	inString bool
	escaped  bool
	active   bool
}

// Push feeds a text chunk and returns all complete parsed JSON array frames.
func (s *FrameScanner) Push(chunk string) [][]any {
	var frames [][]any
	for i := 0; i < len(chunk); i++ {
		c := chunk[i]
		if !s.active {
			if c == '[' {
				s.active = true
				s.depth = 1
				s.inString = false
				s.escaped = false
				s.buf.Reset()
				s.buf.WriteByte(c)
			}
			continue
		}

		if s.buf.Len() >= maxFrameBytes {
			s.buf.Reset()
			s.active = false
			s.depth = 0
			s.inString = false
			s.escaped = false
			continue
		}
		s.buf.WriteByte(c)
		if s.inString {
			if s.escaped {
				s.escaped = false
				continue
			}
			if c == '\\' {
				s.escaped = true
			} else if c == '"' {
				s.inString = false
			}
			continue
		}

		switch c {
		case '"':
			s.inString = true
		case '[':
			s.depth++
		case ']':
			s.depth--
			if s.depth == 0 {
				raw := s.buf.String()
				s.buf.Reset()
				s.active = false
				var frame []any
				if err := json.Unmarshal([]byte(raw), &frame); err == nil {
					frames = append(frames, frame)
				}
			}
		}
	}
	return frames
}

// StepsOf extracts deduplicated thinking step titles from a candidate array.
func StepsOf(cand []any) string {
	if len(cand) <= 37 {
		return ""
	}
	slot37, ok := cand[37].([]any)
	if !ok || len(slot37) <= 1 {
		return ""
	}
	stepsArr, ok := slot37[1].([]any)
	if !ok || len(stepsArr) == 0 {
		return ""
	}
	seen := make(map[string]struct{}, len(stepsArr))
	out := make([]string, 0, len(stepsArr))
	for _, item := range stepsArr {
		tuple, ok := item.([]any)
		if !ok || len(tuple) == 0 {
			continue
		}
		raw, ok := tuple[0].(string)
		if !ok {
			continue
		}
		for _, part := range blankLineRE.Split(raw, -1) {
			title := strings.TrimSpace(part)
			if title == "" {
				continue
			}
			if _, dup := seen[title]; dup {
				continue
			}
			seen[title] = struct{}{}
			out = append(out, title)
		}
	}
	return strings.Join(out, "\n\n")
}

// AnswerOf extracts cleaned answer text from a candidate array.
func AnswerOf(cand []any) string {
	if len(cand) <= 1 {
		return ""
	}
	parts, ok := cand[1].([]any)
	if !ok || len(parts) == 0 {
		return ""
	}
	raw, ok := parts[0].(string)
	if !ok {
		return ""
	}
	if cardContentRE.MatchString(raw) && len(cand) > 22 {
		if alt, ok := cand[22].([]any); ok && len(alt) > 0 {
			if s, ok := alt[0].(string); ok && s != "" {
				raw = s
			}
		}
	}
	cleaned := artifactURLRE.ReplaceAllString(raw, "")
	cleaned = multiNewlineRE.ReplaceAllString(cleaned, "\n\n")
	if strings.TrimSpace(cleaned) == "" {
		return ""
	}
	return cleaned
}

// ClassifyCannedResponse classifies a short settled answer as "fallback", "refusal", or "".
func ClassifyCannedResponse(text string) string {
	trimmed := strings.TrimSpace(text)
	n := utf8.RuneCountInString(trimmed)
	if n == 0 || n > 120 {
		return ""
	}
	for _, re := range fallbackPatterns {
		if re.MatchString(trimmed) {
			return "fallback"
		}
	}
	for _, re := range refusalPatterns {
		if re.MatchString(trimmed) {
			return "refusal"
		}
	}
	return ""
}

// IsApology reports whether text looks like Gemini-Web's transient canned apology or fallback error.
func IsApology(text string) bool {
	return ClassifyCannedResponse(text) != ""
}

// MayBeApology reports whether a streamed prefix could still settle into a canned apology.
func MayBeApology(text string) bool {
	trimmed := strings.TrimLeft(text, " \t\r\n")
	n := utf8.RuneCountInString(trimmed)
	if n == 0 || n > 120 {
		return false
	}
	return apologyPrefixRE.MatchString(trimmed)
}

// ExtractFlaggedWords extracts words enclosed in 【...】 from a content refusal body.
func ExtractFlaggedWords(body string) []string {
	matches := flaggedWordRE.FindAllStringSubmatch(body, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		w := strings.TrimSpace(m[1])
		if w == "" {
			continue
		}
		if _, ok := seen[w]; ok {
			continue
		}
		seen[w] = struct{}{}
		out = append(out, w)
	}
	return out
}

// MaskWords inserts zero-width spaces between runes of each flagged word.
func MaskWords(text string, words []string) string {
	for _, w := range words {
		runes := []rune(w)
		if len(runes) < 2 {
			continue
		}
		var b strings.Builder
		for i, r := range runes {
			if i > 0 {
				b.WriteRune('\u200b')
			}
			b.WriteRune(r)
		}
		text = strings.ReplaceAll(text, w, b.String())
	}
	return text
}

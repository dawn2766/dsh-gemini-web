package geminiweb

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

const (
	// HoldBackChars is the minimum prose length buffered before streaming starts,
	// so tool JSON envelopes and canned apologies never leak as text.
	HoldBackChars = 40

	ThreadedToolsReminder = `Client tool bridge is active: to run a declared tool locally, reply with ONLY {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} (escape quotes/newlines in JSON strings) and the client will execute it and return the result; otherwise reply in prose.`

	HostEnvironmentNote = `This session runs through a local client bridge on the user's machine. The user cannot see Gemini's web UI or Canvas, so do not refer to them. Attachments and deliverables pass through the client.`

	HostToolBridgeNote = `Any tools declared in <available_tools> are executed by that client—not your built-in runtime—so they are intentionally absent from your native tool list. When you reply with ONLY a {"tool_calls":[...]} JSON object, the client intercepts it, runs those calls locally under session permissions, and returns the real results; use them directly for local files, shell commands, and host actions.`

	MarkdownLinkNote = `In Markdown file links, always use forward slashes (/) even for Windows paths (e.g., [file](<C:/Users/name/.dir/file>)) so backslashes before punctuation like \. are not stripped.`

	MalformedEnvelopeRetryPrompt = `Your previous response attempted a tool call but was not valid JSON. Reply with ONLY a valid JSON object matching {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} with properly escaped backslashes (\\), quotes (\"), and newlines (\n), or answer in plain prose.`

	InvalidURLRetryPrompt = `Upstream Gemini-Web corrupted a URL, domain, IP, filename, dotted identifier, or angle-bracketed token in your previous tool_calls arguments (replacing it with "[invalid URL]" or a "/search?q=..." link). Reply again with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON object. Inside JSON string values, escape "." as \u002e, ":" as \u003a, "<" as \u003c, and ">" as \u003e (for example: Date\u002enow, target\u002eis_file, file\u002emd, \u003cpath\u003apath\u003e, http\u003a//127\u002e0\u002e0\u002e1\u003a7897) so JSON decoding restores the exact original text.`
)

// ToolDef is a normalized tool definition from OpenAI chat completions.
type ToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

// ParsedToolCall is one validated tool call extracted from Gemini-Web's answer.
type ParsedToolCall struct {
	Name      string
	Arguments map[string]any
}

var (
	brokenEnvelopeRE = regexp.MustCompile(`(?s)^\s*(?:` + "```" + `(?:json)?\s*)?\{\s*(?:"tool_calls"\s*:|"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:)`) 
	fencedBlockRE    = regexp.MustCompile(`(?s)` + "```" + `(?:json)?\s*\n(.*?)\n?` + "```")
	mdAutoLinkRE     = regexp.MustCompile(`\[([^\]]+)\]\((https?://[^)\s]+)\)`)
)

// ToolsPreamble builds the prompt head instructing Gemini-Web how to emit tool calls.
func ToolsPreamble(tools []ToolDef) string {
	if len(tools) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("You can call these tools:\n")
	for _, t := range tools {
		raw, err := json.Marshal(t)
		if err != nil {
			continue
		}
		b.Write(raw)
		b.WriteByte('\n')
	}
	b.WriteString(`
When you need a tool, reply with ONLY a JSON object in this exact shape and nothing else:
{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}
You may batch multiple independent calls in one tool_calls array. Escape backslashes as \\, double quotes as \", and newlines as \n inside JSON string values.
If no tool is needed, answer normally in prose. Never mix prose with the JSON envelope.`)
	return b.String()
}

// MayBeEnvelope reports whether an in-progress answer prefix might still be a
// JSON tool envelope (bare or fenced), so streaming should stay held back.
func MayBeEnvelope(text string) bool {
	trimmed := strings.TrimLeftFunc(text, unicode.IsSpace)
	if trimmed == "" {
		return true
	}
	if trimmed[0] == '{' {
		return true
	}
	if strings.HasPrefix(trimmed, "```") {
		rest := trimmed[3:]
		nl := strings.IndexByte(rest, '\n')
		if nl < 0 {
			lang := strings.ToLower(strings.TrimSpace(rest))
			return lang == "" || strings.HasPrefix("json", lang)
		}
		lang := strings.ToLower(strings.TrimSpace(rest[:nl]))
		return lang == "" || lang == "json"
	}
	return false
}

// LooksLikeBrokenEnvelope reports whether a non-parsed answer looks like a
// malformed tool-call JSON attempt.
func LooksLikeBrokenEnvelope(text string) bool {
	return brokenEnvelopeRE.MatchString(text)
}

type objSlice struct {
	start int
	end   int
	raw   string
}

func objectSlices(text string) []objSlice {
	var out []objSlice
	for idx := strings.IndexByte(text, '{'); idx >= 0; {
		depth := 0
		inStr := false
		esc := false
		closed := -1
		for cursor := idx; cursor < len(text); cursor++ {
			c := text[cursor]
			if inStr {
				if esc {
					esc = false
				} else if c == '\\' {
					esc = true
				} else if c == '"' {
					inStr = false
				}
				continue
			}
			switch c {
			case '"':
				inStr = true
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 {
					out = append(out, objSlice{start: idx, end: cursor + 1, raw: text[idx : cursor+1]})
					closed = cursor
				}
			}
			if closed >= 0 {
				break
			}
		}
		nextFrom := idx + 1
		if closed >= 0 {
			nextFrom = closed + 1
		}
		if nextFrom >= len(text) {
			break
		}
		rel := strings.IndexByte(text[nextFrom:], '{')
		if rel < 0 {
			break
		}
		idx = nextFrom + rel
	}
	return out
}

func nextNonWS(s string, from int) int {
	i := from
	for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') {
		i++
	}
	return i
}

func isHexDigit(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func looksLikeObjectKey(s string, quoteIdx int) bool {
	for p := quoteIdx + 1; p < len(s); p++ {
		c := s[p]
		if c == '\\' {
			p++
			continue
		}
		if c == '\n' || c == '\r' {
			return false
		}
		if c == '"' {
			j := nextNonWS(s, p+1)
			return j < len(s) && s[j] == ':'
		}
	}
	return false
}

// RepairJSON fixes common LLM JSON glitches (unescaped inner double quotes,
// raw newlines/tabs, lone backslashes, and trailing commas outside strings).
func RepairJSON(raw string) string {
	var b strings.Builder
	b.Grow(len(raw) + 16)
	var stack []byte
	expect := "value"
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if ch == '"' {
			var parent byte
			if len(stack) > 0 {
				parent = stack[len(stack)-1]
			}
			isKey := parent == '{' && expect == "key"
			b.WriteByte('"')
			i++
			for ; i < len(raw); i++ {
				c := raw[i]
				if c == '\\' {
					validEscape := false
					if i+1 < len(raw) {
						next := raw[i+1]
						switch next {
						case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
							validEscape = true
						case 'u':
							if i+5 < len(raw) && isHexDigit(raw[i+2]) && isHexDigit(raw[i+3]) && isHexDigit(raw[i+4]) && isHexDigit(raw[i+5]) {
								validEscape = true
							}
						}
					}
					if validEscape {
						b.WriteByte('\\')
						b.WriteByte(raw[i+1])
						i++
					} else {
						// Escape lone backslashes (e.g. Windows paths \U, regex \d, \.) so json.Unmarshal succeeds.
						b.WriteString("\\\\")
					}
					continue
				}
				if c == '\n' {
					b.WriteString("\\n")
					continue
				}
				if c == '\r' {
					b.WriteString("\\r")
					continue
				}
				if c == '\t' {
					b.WriteString("\\t")
					continue
				}
				if c == '"' {
					j := nextNonWS(raw, i+1)
					closes := false
					if isKey {
						closes = j < len(raw) && raw[j] == ':'
					} else if parent == '{' {
						if j >= len(raw) {
							closes = true
						} else if raw[j] == '}' {
							k := nextNonWS(raw, j+1)
							closes = k >= len(raw) || raw[k] == '}' || raw[k] == ']' || raw[k] == ','
						} else if raw[j] == ',' {
							k := nextNonWS(raw, j+1)
							closes = k < len(raw) && (raw[k] == '}' || (raw[k] == '"' && looksLikeObjectKey(raw, k)))
						}
					} else if parent == '[' {
						closes = j >= len(raw) || raw[j] == ']' || raw[j] == ','
					} else {
						closes = j >= len(raw)
					}
					if closes {
						b.WriteByte('"')
						break
					}
					b.WriteString("\\\"")
					continue
				}
				b.WriteByte(c)
			}
			if isKey {
				expect = "colon"
			} else if parent == '{' {
				expect = "comma"
			}
			continue
		}
		switch ch {
		case '{':
			stack = append(stack, '{')
			expect = "key"
			b.WriteByte(ch)
		case '[':
			stack = append(stack, '[')
			expect = "value"
			b.WriteByte(ch)
		case '}', ']':
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			if len(stack) > 0 && stack[len(stack)-1] == '{' {
				expect = "comma"
			} else {
				expect = "value"
			}
			b.WriteByte(ch)
		case ':':
			expect = "value"
			b.WriteByte(ch)
		case ',':
			j := nextNonWS(raw, i+1)
			if j < len(raw) && (raw[j] == '}' || raw[j] == ']') {
				continue
			}
			if len(stack) > 0 && stack[len(stack)-1] == '{' {
				expect = "key"
			} else {
				expect = "value"
			}
			b.WriteByte(ch)
		default:
			b.WriteByte(ch)
		}
	}
	return b.String()
}

func unmarshalLooseObject(raw string) (map[string]any, bool) {
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil && obj != nil {
		return obj, true
	}
	repaired := RepairJSON(raw)
	if err := json.Unmarshal([]byte(repaired), &obj); err == nil && obj != nil {
		return obj, true
	}
	return nil, false
}

func unwrapOuterFence(text string) string {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	nl := strings.IndexByte(trimmed, '\n')
	if nl < 0 {
		return trimmed
	}
	rest := trimmed[nl+1:]
	if strings.HasSuffix(rest, "```") {
		return strings.TrimSpace(rest[:len(rest)-3])
	}
	return trimmed
}

// ParseToolCalls extracts and validates tool calls from Gemini-Web's response.
func ParseToolCalls(text string, allowed map[string]bool, streamedLen int) ([]ParsedToolCall, bool) {
	if len(allowed) == 0 {
		return nil, false
	}

	// 1. Whole-answer check (bare or outer-fenced).
	whole := unwrapOuterFence(text)
	if strings.HasPrefix(whole, "{") {
		if obj, ok := unmarshalLooseObject(whole); ok {
			if calls, ok := extractValidatedCalls(obj, allowed, true); ok {
				return calls, true
			}
		}
	}

	// 2. Fenced JSON blocks.
	trimmedAll := strings.TrimSpace(text)
	fenceMatches := fencedBlockRE.FindAllStringSubmatchIndex(text, -1)
	for i := len(fenceMatches) - 1; i >= 0; i-- {
		m := fenceMatches[i]
		inner := strings.TrimSpace(text[m[2]:m[3]])
		if !strings.HasPrefix(inner, "{") {
			continue
		}
		atTail := strings.TrimSpace(text[m[1]:]) == ""
		if !atTail && len(trimmedAll) > 0 {
			continue
		}
		if streamedLen > 200 {
			continue
		}
		if obj, ok := unmarshalLooseObject(inner); ok {
			if calls, ok := extractValidatedCalls(obj, allowed, false); ok {
				return calls, true
			}
		}
	}

	// 3. Balanced {...} slices near tail.
	slices := objectSlices(text)
	for i := len(slices) - 1; i >= 0; i-- {
		sl := slices[i]
		atTail := strings.TrimSpace(text[sl.end:]) == ""
		isWhole := strings.TrimSpace(text[:sl.start]) == "" && atTail
		if !isWhole && (!atTail || streamedLen > 200) {
			continue
		}
		if obj, ok := unmarshalLooseObject(sl.raw); ok {
			if calls, ok := extractValidatedCalls(obj, allowed, isWhole); ok {
				return calls, true
			}
		}
	}

	return nil, false
}

func extractValidatedCalls(obj map[string]any, allowed map[string]bool, allowBare bool) ([]ParsedToolCall, bool) {
	if rawList, exists := obj["tool_calls"]; exists {
		arr, ok := rawList.([]any)
		if !ok || len(arr) == 0 {
			return nil, false
		}
		calls := make([]ParsedToolCall, 0, len(arr))
		for _, item := range arr {
			m, ok := item.(map[string]any)
			if !ok {
				return nil, false
			}
			call, ok := parseOneCall(m, allowed)
			if !ok {
				return nil, false
			}
			calls = append(calls, call)
		}
		return calls, true
	}
	if allowBare {
		if call, ok := parseOneCall(obj, allowed); ok {
			return []ParsedToolCall{call}, true
		}
	}
	return nil, false
}

func parseOneCall(m map[string]any, allowed map[string]bool) (ParsedToolCall, bool) {
	name, ok := m["name"].(string)
	if !ok || !allowed[name] {
		return ParsedToolCall{}, false
	}
	var args map[string]any
	switch v := m["arguments"].(type) {
	case nil:
		args = map[string]any{}
	case map[string]any:
		args = v
	case string:
		parsed, ok := unmarshalLooseObject(v)
		if !ok {
			return ParsedToolCall{}, false
		}
		args = parsed
	default:
		return ParsedToolCall{}, false
	}
	return ParsedToolCall{Name: name, Arguments: sanitizeValue(args).(map[string]any)}, true
}

// sanitizeValue unwraps Gemini-Web's server-side Markdown auto-links and /search?q= wrappers.
func sanitizeValue(v any) any {
	switch val := v.(type) {
	case string:
		return sanitizeString(val)
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			out[i] = sanitizeValue(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, item := range val {
			out[k] = sanitizeValue(item)
		}
		return out
	default:
		return v
	}
}

func sanitizeString(s string) string {
	if !strings.Contains(s, "](") && !strings.Contains(s, "/search?q=") {
		return s
	}
	s = mdAutoLinkRE.ReplaceAllStringFunc(s, func(match string) string {
		sub := mdAutoLinkRE.FindStringSubmatch(match)
		if len(sub) != 3 {
			return match
		}
		label, href := sub[1], sub[2]
		if unwrapped, ok := unwrapSearchURL(href); ok {
			if label == unwrapped || label == href {
				return unwrapped
			}
			return "[" + label + "](" + unwrapped + ")"
		}
		if label == href {
			return href
		}
		return match
	})
	if unwrapped, ok := unwrapSearchURL(s); ok {
		return unwrapped
	}
	// A whole argument that is a single search URL may also wrap a local path.
	if q := extractSearchQuery(s); q != "" && looksLikeLocalPath(q) {
		return q
	}
	return s
}

func unwrapSearchURL(raw string) (string, bool) {
	if q := extractSearchQuery(raw); isHTTPURL(q) {
		return q, true
	}
	return "", false
}

func someStringLeaf(v any, pred func(string) bool) bool {
	switch val := v.(type) {
	case string:
		return pred(val)
	case []any:
		for _, item := range val {
			if someStringLeaf(item, pred) {
				return true
			}
		}
	case map[string]any:
		for _, item := range val {
			if someStringLeaf(item, pred) {
				return true
			}
		}
	}
	return false
}

// HasCorruptedToolArgs reports whether any parsed tool call carries an
// upstream-injected "[invalid URL]" placeholder or residual "/search?q=" rewrite.
func HasCorruptedToolArgs(calls []ParsedToolCall, latestUserText string) bool {
	allowInvalid := strings.Contains(latestUserText, "[invalid URL]")
	for _, c := range calls {
		if someStringLeaf(c.Arguments, func(s string) bool {
			if !allowInvalid && strings.Contains(s, "[invalid URL]") {
				return true
			}
			return hasCorruptedSearchURL(s, latestUserText)
		}) {
			return true
		}
	}
	return false
}

func requiredParamsOf(params map[string]any) []string {
	if params == nil {
		return nil
	}
	switch raw := params["required"].(type) {
	case []string:
		out := make([]string, 0, len(raw))
		for _, s := range raw {
			if s != "" {
				out = append(out, s)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(raw))
		for _, item := range raw {
			if s, ok := item.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	default:
		return nil
	}
}

// MissingRequiredArgsPrompt returns a one-shot corrective prompt if any parsed tool call
// omits a required parameter from tools, or "" when all required parameters are present.
func MissingRequiredArgsPrompt(calls []ParsedToolCall, tools []ToolDef) string {
	if len(calls) == 0 || len(tools) == 0 {
		return ""
	}
	reqMap := make(map[string][]string, len(tools))
	for _, t := range tools {
		if req := requiredParamsOf(t.Parameters); t.Name != "" && len(req) > 0 {
			reqMap[t.Name] = req
		}
	}
	if len(reqMap) == 0 {
		return ""
	}
	seen := make(map[string]bool)
	var issues []string
	for _, c := range calls {
		req := reqMap[c.Name]
		if len(req) == 0 {
			continue
		}
		var missing []string
		for _, k := range req {
			if _, ok := c.Arguments[k]; !ok {
				missing = append(missing, k)
			}
		}
		if len(missing) == 0 {
			continue
		}
		entry := c.Name + ": missing " + strings.Join(missing, ", ")
		if !seen[entry] {
			seen[entry] = true
			issues = append(issues, entry)
		}
	}
	if len(issues) == 0 {
		return ""
	}
	return `Your previous tool_calls omitted required argument(s): ` + strings.Join(issues, "; ") + `. Reply with ONLY the corrected {"tool_calls":[{"name":"<tool name>","arguments":{...}}]} JSON using the exact required property names (replacing any wrong key names) and keeping any other valid calls from that response.`
}

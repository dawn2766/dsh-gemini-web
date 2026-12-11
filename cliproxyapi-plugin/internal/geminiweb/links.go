package geminiweb

import (
	"net/url"
	"regexp"
	"strings"
)

// Gemini-Web (and the reverse proxies in front of it) rewrite Markdown link
// targets into web-search URLs such as
// https://host/gemini/official/search?q=C:%5Cwork%5Cmain.py, which breaks local
// file links in answers and tool arguments. This mirrors restoreLocalLinks in
// src/adapter.mjs for the unambiguous (tier 1) local-path cases.

var (
	geminiSearchPathRE = regexp.MustCompile(`(?i)^/gemini/.+/search$`)
	googleHostRE       = regexp.MustCompile(`^(?:www\.)?google\.com$`)
	httpURLRE          = regexp.MustCompile(`(?i)^https?://\S+$`)
	mdHTTPLinkRE       = regexp.MustCompile(`\]\((?:<(https?://[^<>\s]+)>|(https?://[^\s<>()]+))\)`)
	winDriveRE         = regexp.MustCompile(`(?i)^[a-z]:[\\/]`)
	uriSchemeRE        = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*:`)
	relOrRootRE        = regexp.MustCompile(`^(?:\.\.?[\\/]|/|~/)`)
	lineAnchorRE       = regexp.MustCompile(`(?i)^#L\d+(?:-L?\d+)?$`)
	fileExtRE          = regexp.MustCompile(`(?i)\.([a-z0-9]{1,10})$`)
	searchOperatorRE   = regexp.MustCompile(`(?i)(?:^|\s)(?:site|filetype|inurl|intitle|ext):`)
	webHostSegRE       = regexp.MustCompile(`(?i)^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|app|gov|edu|cn|co|uk|de|jp|fr|ru|info|biz|me|tv|cc|xyz)$`)
	pathSepRE          = regexp.MustCompile(`[\\/]`)
	bareHTTPURLRE      = regexp.MustCompile("(?i)https?://[^\\s<>()\"'\\]`]+")
)

// extractSearchQuery returns the single q target of a Google or Gemini-Web proxy
// /search?q=... URL, or "" when raw is not such a URL.
func extractSearchQuery(raw string) string {
	if !strings.Contains(raw, "/search?") {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	isGoogle := googleHostRE.MatchString(host) && u.Path == "/search"
	isProxy := geminiSearchPathRE.MatchString(u.Path)
	if !isGoogle && !isProxy {
		return ""
	}
	values := u.Query()
	if len(values) != 1 || len(values["q"]) != 1 {
		return ""
	}
	q := values.Get("q")
	if q != "" && u.Fragment != "" && !strings.Contains(q, "#") {
		q += "#" + u.Fragment
	}
	return q
}

// looksLikeLocalPath reports whether a decoded q value is an unambiguous local
// file reference (drive letter, relative/root prefix, line anchor, or a
// multi-segment path ending in a file extension) rather than a web query.
func looksLikeLocalPath(raw string) bool {
	v := strings.TrimSpace(raw)
	if v == "" || strings.ContainsAny(v, "\r\n\"'") {
		return false
	}
	if uriSchemeRE.MatchString(v) && !winDriveRE.MatchString(v) {
		return false
	}
	if searchOperatorRE.MatchString(v) {
		return false
	}
	pathPart, hashPart := v, ""
	if i := strings.Index(v, "#"); i >= 0 {
		pathPart, hashPart = v[:i], v[i:]
	}
	if pathPart == "" || strings.Contains(pathPart, "?") {
		return false
	}
	segs := pathSepRE.Split(pathPart, -1)
	if webHostSegRE.MatchString(segs[0]) {
		return false
	}
	if lineAnchorRE.MatchString(hashPart) || winDriveRE.MatchString(pathPart) || relOrRootRE.MatchString(pathPart) {
		return true
	}
	if last := segs[len(segs)-1]; len(segs) > 1 && last != "" {
		if m := fileExtRE.FindStringSubmatch(last); m != nil && strings.Trim(m[1], "0123456789") != "" {
			return true
		}
	}
	return false
}

func isHTTPURL(v string) bool {
	if !httpURLRE.MatchString(v) {
		return false
	}
	u, err := url.Parse(v)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != ""
}

// hasCorruptedSearchURL reports whether text contains a residual Google/proxy
// /search?q= rewrite that was not already present in the latest user prompt.
func hasCorruptedSearchURL(text, latestUserText string) bool {
	if !strings.Contains(text, "/search?") {
		return false
	}
	for _, rawURL := range bareHTTPURLRE.FindAllString(text, -1) {
		q := extractSearchQuery(rawURL)
		if q == "" {
			continue
		}
		if latestUserText != "" && strings.Contains(latestUserText, rawURL) {
			continue
		}
		u, err := url.Parse(rawURL)
		if err != nil {
			continue
		}
		if !googleHostRE.MatchString(strings.ToLower(u.Hostname())) || uriSchemeRE.MatchString(q) {
			return true
		}
	}
	return false
}

// RestoreLocalLinks rewrites Markdown link targets that Gemini-Web turned into
// search URLs back to the original http(s) URL or local file path.
func RestoreLocalLinks(text string) string {
	if !strings.Contains(text, "/search?") || !strings.Contains(text, "](") {
		return text
	}
	return mdHTTPLinkRE.ReplaceAllStringFunc(text, func(match string) string {
		sub := mdHTTPLinkRE.FindStringSubmatch(match)
		angle, target := sub[1] != "", sub[1]+sub[2]
		q := extractSearchQuery(target)
		if q == "" || (!isHTTPURL(q) && !looksLikeLocalPath(q)) {
			return match
		}
		if angle || strings.ContainsAny(q, " \t()") {
			return "](<" + q + ">)"
		}
		return "](" + q + ")"
	})
}

// StreamSafeLength returns how much of text can be emitted without splitting a
// Markdown link whose target is still arriving, so a later RestoreLocalLinks
// pass never has to change text that was already streamed.
func StreamSafeLength(text string) int {
	open := strings.LastIndex(text, "](")
	if open < 0 {
		return len(text)
	}
	tail := text[open+2:]
	if len(tail) > 512 || strings.ContainsAny(tail, "\r\n") {
		return len(text)
	}
	if strings.HasPrefix(tail, "<") {
		if strings.Contains(tail, ">)") {
			return len(text)
		}
	} else if strings.Contains(tail, ")") {
		return len(text)
	}
	if start := strings.LastIndex(text[:open], "["); start >= 0 {
		return start
	}
	return open
}

package geminiweb

import (
	"strings"
	"testing"
)

func TestRestoreLocalLinks(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{
			name: "proxy search wrapping a windows path",
			in:   "see [fft_demo.py](https://gs.example.com/gemini/official/search?q=C:%5CUsers%5Cme%5Cfft_demo.py)",
			want: "see [fft_demo.py](C:\\Users\\me\\fft_demo.py)",
		},
		{
			name: "proxy search wrapping a relative path with line anchor",
			in:   "[main](https://gs.example.com/gemini/x/search?q=./src/main.go#L10)",
			want: "[main](./src/main.go#L10)",
		},
		{
			name: "google search wrapping an http url",
			in:   "[docs](https://www.google.com/search?q=https://go.dev/doc)",
			want: "[docs](https://go.dev/doc)",
		},
		{
			name: "path with spaces gets angle brackets",
			in:   "[a](https://h.example/gemini/o/search?q=C:%5Cmy%20dir%5Ca.py)",
			want: "[a](<C:\\my dir\\a.py>)",
		},
		{
			name: "real web query is left alone",
			in:   "[q](https://gs.example.com/gemini/official/search?q=what+is+fft)",
			want: "[q](https://gs.example.com/gemini/official/search?q=what+is+fft)",
		},
		{
			name: "non-proxy search path is left alone",
			in:   "[x](https://example.com/search?q=C:%5Ca.py)",
			want: "[x](https://example.com/search?q=C:%5Ca.py)",
		},
		{
			name: "web host is not mistaken for a path",
			in:   "[x](https://gs.example.com/gemini/o/search?q=github.com/a/b.go)",
			want: "[x](https://gs.example.com/gemini/o/search?q=github.com/a/b.go)",
		},
		{
			name: "duplicate q parameter is left alone",
			in:   "[x](https://gs.example.com/gemini/o/search?q=C:%5Ca.py&q=other)",
			want: "[x](https://gs.example.com/gemini/o/search?q=C:%5Ca.py&q=other)",
		},
	}
	for _, c := range cases {
		if got := RestoreLocalLinks(c.in); got != c.want {
			t.Errorf("%s:\n got  %q\n want %q", c.name, got, c.want)
		}
	}
}

func TestSanitizeToolArgLocalPath(t *testing.T) {
	got := sanitizeString("https://gs.example.com/gemini/official/search?q=C:%5Cwork%5Cnotes.txt")
	if got != `C:\work\notes.txt` {
		t.Fatalf("got %q", got)
	}
	if got := sanitizeString("https://gs.example.com/gemini/official/search?q=plain+words"); !strings.Contains(got, "/search?") {
		t.Fatalf("web query should be kept, got %q", got)
	}
}

func TestStreamSafeLength(t *testing.T) {
	cases := map[string]int{
		"plain text":                     len("plain text"),
		"see [a](https://x/gemini/o/sea": len("see "),
		"see [a](https://x) done":        len("see [a](https://x) done"),
	}
	proto := "https:" + "//"
	cases["see [a](<"+proto+"x/gemini/o/search?q=C:%5CProgram%20(x86)"] = len("see ")
	closedAngle := "see [a](<" + proto + "x/gemini/o/search?q=C:%5CProgram%20(x86)>) ok"
	cases[closedAngle] = len(closedAngle)
	cases["literal ]( in prose\nnext line"] = len("literal ]( in prose\nnext line")
	longLiteral := "literal ]( " + strings.Repeat("a", 520)
	cases[longLiteral] = len(longLiteral)
	for in, want := range cases {
		if got := StreamSafeLength(in); got != want {
			t.Errorf("StreamSafeLength(%q) = %d, want %d", in, got, want)
		}
	}
}

func TestHasCorruptedToolArgsAndLatestDirectUserText(t *testing.T) {
	msgs := []ChatMessage{
		{Role: "user", Content: "Fix backend routes"},
		{Role: "assistant", Content: "Prior note with [invalid URL]"},
		{Role: "user", Content: "Background subagent reviewer finished.\n[invalid URL]() failed"},
		{Role: "user", Content: "<system-reminder>internal [invalid URL]</system-reminder>"},
	}
	if got := latestDirectUserText(msgs); got != "Fix backend routes" {
		t.Fatalf("latestDirectUserText = %q, want %q", got, "Fix backend routes")
	}

	invCalls := []ParsedToolCall{{
		Name:      "edit",
		Arguments: map[string]any{"old_string": "if [invalid URL]_file():"},
	}}
	if !HasCorruptedToolArgs(invCalls, latestDirectUserText(msgs)) {
		t.Fatalf("expected [invalid URL] corruption to be detected")
	}
	if HasCorruptedToolArgs(invCalls, "grep for [invalid URL] in code") {
		t.Fatalf("expected intentional user [invalid URL] mention to skip retry")
	}

	sqCalls := []ParsedToolCall{{
		Name:      "edit",
		Arguments: map[string]any{"old_string": `@app.get("/https://gs.example.com/gemini/official/search?q=path:path")`},
	}}
	if !HasCorruptedToolArgs(sqCalls, "Fix backend routes") {
		t.Fatalf("expected proxy /search?q= corruption to be detected")
	}

	legitGoogle := []ParsedToolCall{{
		Name:      "web_fetch",
		Arguments: map[string]any{"url": "https://www.google.com/search?q=golang+testing"},
	}}
	if HasCorruptedToolArgs(legitGoogle, "fetch google search") {
		t.Fatalf("expected legitimate google search URL not to trigger retry")
	}
}

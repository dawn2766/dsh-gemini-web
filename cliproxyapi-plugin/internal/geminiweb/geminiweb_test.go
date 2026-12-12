package geminiweb

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestFrameScannerAndExtractors(t *testing.T) {
	payload := []any{
		nil,
		[]any{"c_123", "r_456"},
		nil,
		nil,
		[]any{
			func() []any {
				c := make([]any, 38)
				c[0] = "rc_789"
				c[1] = []any{"Hello world\nhttps://googleusercontent.com/img/abc123\n\nDone!"}
				c[37] = []any{nil, []any{[]any{"Step 1"}, []any{"Step 1"}, []any{"Step 2"}, []any{"Step 1\n\nStep 2"}}}
				return c
			}(),
		},
	}
	innerBytes, _ := json.Marshal(payload)
	wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(innerBytes)}})
	raw := ")]}'\n9999\n" + string(wrapper) + "\n"

	var sc FrameScanner
	var frames [][]any
	for i := 0; i < len(raw); i += 17 {
		end := i + 17
		if end > len(raw) {
			end = len(raw)
		}
		frames = append(frames, sc.Push(raw[i:end])...)
	}
	if len(frames) != 1 {
		t.Fatalf("got %d frames, want 1", len(frames))
	}
	row := frames[0][0].([]any)
	var data []any
	if err := json.Unmarshal([]byte(row[2].(string)), &data); err != nil {
		t.Fatal(err)
	}
	cand := data[4].([]any)[0].([]any)
	if got := StepsOf(cand); got != "Step 1\n\nStep 2" {
		t.Fatalf("StepsOf = %q, want %q", got, "Step 1\n\nStep 2")
	}
	if got := AnswerOf(cand); got != "Hello world\nDone!" {
		t.Fatalf("AnswerOf = %q, want %q", got, "Hello world\nDone!")
	}
}

func TestIsApology(t *testing.T) {
	positives := []string{
		"I seem to be encountering an error. Can I try something else for you?",
		"I am encountering an error and cannot answer that right now, sorry about this.",
		"I'm having a hard time fulfilling your request. Can I help you with something else?",
		"Sorry, I encountered an error while processing your request.",
		"作为一个语言模型，我无法提供这方面的帮助。",
		"作為一個語言模型，我無法提供這方面的幫助。",
		"我无法提供这方面的帮助，因为我只是一个语言模型。",
		"我只是一个文本 AI，在这方面没法帮到你。",
		"抱歉，作为一个语言模型，我暂时无法提供这方面的帮助。",
		"出了点问题。请稍后重试。",
		"  出了點問題。請稍後再試。\n",
		"很抱歉，出现了一些问题，请稍后再试。",
		"发生未知错误，请稍后重试。",
		"处理您的请求时发生错误，请稍后重试。",
		"生成回复时出错，请稍后再试。",
		"暂时无法处理你的请求，请稍后重试。",
		"服务暂时不可用，请稍后再试。",
		"服务繁忙，请稍后再试。",
		"生成回复失败，请稍后重试。",
		"服务器内部错误，请稍后再试。",
		"As a language model, I can't help with that.",
		"Something went wrong while generating the response. Please try again.",
		"请求过于频繁，请稍后再试。",
		"网络异常，请稍后重试。",
		"系统异常，请稍后再试。",
		"服务器故障，请稍后重试。",
		"出现错误，请稍后重试。",
		"服务器繁忙，请稍后再试。",
		"请求失败，请稍后重试。",
		"无法生成回复，请稍后重试。",
		"We're sorry, but we encountered an error.",
		"I'm having trouble fulfilling your request.",
		"Something went wrong. Please try again later.",
		"Sorry, something went wrong. Please try your request again.",
		"Oops, something went wrong. Try again.",
		"An unexpected error occurred. Please try again later.",
		"There was an error generating a response. Please try again.",
		"I'm unable to process your request right now. Please try again in a few moments.",
	}
	for _, tc := range positives {
		if !IsApology(tc) {
			t.Errorf("IsApology(%q) = false, want true", tc)
		}
	}

	negatives := []string{
		"",
		"   ",
		"根因是上游返回了「出了点问题。请稍后重试。」",
		"错误文案：出了点问题。请稍后重试。",
		`已将 "Something went wrong. Please try again later." 加入单测。`,
		"系统出了点问题，正在排查中。",
		"处理你的请求时出错：缺少 API Key。",
		"Something went wrong.",
		"Please try again later.",
		"请稍后重试。",
		"Sorry, something went wrong while parsing line 42. Please try again.",
		"根因是模型返回了「我无法提供这方面的帮助，因为我只是一个语言模型。」",
		"「我只是一个文本 AI，在这方面没法帮到你。」这是旧模板。",
		"作为一个语言模型，我认为这个方案有两个优点。",
		"日志显示 encountered an error，正在排查。",
		"The build encountered an error on line 42.",
		"I encountered an error running npm test: exit code 1.",
		"I encountered an error while processing your request. Let me check the logs.",
		"I encountered an error with your request. Here is the fix: restart the service.",
		"I am encountering an error. Sorry, I meant a different one.",
		"作为语言模型，我们不能忽视数据质量。",
		"作为语言模型应用，它无法处理长文本。",
		"我只是一个文本 AI，不能直接执行命令。",
		"我无法提供这方面的帮助，因为缺少配置文件。",
		"我无法帮助你。",
		"抱歉，我暂时无法帮助你。",
		"sorrysomething went wrong. try again.",
		"I seem to be encountering an error. Can I try something else for you? Here is the actual diagnostic summary explaining why the upstream stream failed in detail.",
	}
	for _, tc := range negatives {
		if IsApology(tc) {
			t.Errorf("IsApology(%q) = true, want false", tc)
		}
	}

	for _, prefix := range []string{
		"Sorry, something went wrong. Please try your ",
		"I am encountering an error and cannot answer ",
		"There was an error generating a response. Ple",
		"I'm sorry, I seem to be encountering an ",
		"I'm sorry, but I'm unable to process you",
		"Apologies, I am unable to complete your ",
		"I'm sorry, I'm having a hard time fulfil",
	} {
		if !MayBeApology(prefix) {
			t.Errorf("MayBeApology(%q) = false, want true", prefix)
		}
	}
	if MayBeApology("Here is the normal answer that starts streaming immediately.") {
		t.Error("MayBeApology matched normal prose")
	}
}

func TestUsableCarsAndCookies(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cars := []Car{
		{CarID: "ultra", Status: 1, IsUltra: true, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(99)}}},
		{CarID: "dead", Status: 0, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(90)}}},
		{CarID: "zero", Status: 1, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(0)}}},
		{CarID: "clearing", Status: 1, ClearsInUsage: 1, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(80)}}},
		{CarID: "low", Status: 1, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(30)}, Weekly: &CarUsageWindow{RemainingPercent: f(90)}}},
		{CarID: "high", Status: 1, Usage: &CarUsage{FiveHour: &CarUsageWindow{RemainingPercent: f(85)}, Weekly: &CarUsageWindow{RemainingPercent: f(70)}}},
	}
	got := UsableCars(cars)
	if len(got) != 2 || got[0].CarID != "high" || got[1].CarID != "low" {
		t.Fatalf("UsableCars = %+v, want [high low]", got)
	}

	merged := MergeCookies([]string{"a=1; Path=/", "b=2"}, []string{"a=9; HttpOnly", "c=3"})
	if CookieHeader(merged) != "a=9; b=2; c=3" {
		t.Fatalf("CookieHeader = %q", CookieHeader(merged))
	}
}

func TestToolBridgeParseAndSanitize(t *testing.T) {
	allowed := map[string]bool{"read": true, "fetch": true}

	if !MayBeEnvelope("  ```json\n{\"tool_calls\":") {
		t.Fatal("expected fenced json prefix to be envelope candidate")
	}
	if MayBeEnvelope("Hello, here is a normal response.") {
		t.Fatal("normal prose should not be envelope candidate")
	}

	broken := "```json\n{\"tool_calls\":[{\"name\":\"read\",\"arguments\":{\"path\":\"C:\\Users\\demo\\file.txt\",\"note\":\"line1\nline2\",}},]}\n```"
	calls, ok := ParseToolCalls(broken, allowed, 0)
	if !ok || len(calls) != 1 {
		t.Fatalf("ParseToolCalls failed on repairable JSON: ok=%v calls=%+v", ok, calls)
	}
	if calls[0].Name != "read" {
		t.Fatalf("name = %q, want read", calls[0].Name)
	}

	if _, ok := ParseToolCalls(`{"tool_calls":[{"name":"evil","arguments":{}}]}`, allowed, 0); ok {
		t.Fatal("disallowed tool should be rejected")
	}

	wrapped := `{"tool_calls":[{"name":"fetch","arguments":{"url":"https://example.com/api"}}]}`
	calls, ok = ParseToolCalls(wrapped, allowed, 0)
	if !ok || calls[0].Arguments["url"] != "https://example.com/api" {
		t.Fatalf("unwrapped url = %v", calls[0].Arguments["url"])
	}

	defs := []ToolDef{
		{Name: "read", Parameters: map[string]any{"required": []any{"file_path"}}},
		{Name: "pwsh", Parameters: map[string]any{"required": []string{"description", "command"}}},
		{Name: "list_agents", Parameters: map[string]any{}},
	}
	missPrompt := MissingRequiredArgsPrompt([]ParsedToolCall{{Name: "read", Arguments: map[string]any{"path": "a.txt"}}}, defs)
	if !strings.Contains(missPrompt, "read: missing file_path.") || strings.Contains(missPrompt, "(required:") || !strings.Contains(missPrompt, "keeping any other valid calls from that response") {
		t.Fatalf("unexpected MissingRequiredArgsPrompt: %q", missPrompt)
	}
	if got := MissingRequiredArgsPrompt([]ParsedToolCall{{Name: "read", Arguments: map[string]any{"file_path": "a.txt"}}}, defs); got != "" {
		t.Fatalf("expected empty MissingRequiredArgsPrompt when satisfied, got %q", got)
	}
}

func TestAdapterEndToEndAndFailover(t *testing.T) {
	var streamCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/frontend-api/login":
			w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
			_, _ = w.Write([]byte(`{"code":1}`))
		case "/frontend-api/geminiCarpage":
			_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}},{"carID":"car-2","status":1,"usage":{"five_hour":{"remaining_percent":80}}}],"total":2}}`))
		case "/auth/loginSession":
			carID := r.URL.Query().Get("carid")
			w.Header().Add("Set-Cookie", "car="+carID+"; Path=/")
			_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
		case "/app/":
			_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
		case rpcPath:
			n := streamCalls.Add(1)
			if n == 1 {
				_, _ = w.Write([]byte(")]}'\n[[\"wrb.fr\",null,null,null,null,[1173,\"quota\"]]]\n"))
				return
			}
			payload := []any{
				nil,
				[]any{"c_conv1", "r_resp1"},
				nil,
				nil,
				[]any{
					func() []any {
						c := make([]any, 38)
						c[0] = "rc_1"
						c[1] = []any{"This is a full answer that is definitely longer than forty characters to trigger streaming."}
						c[37] = []any{nil, []any{[]any{"Thinking step"}}}
						return c
					}(),
				},
			}
			inner, _ := json.Marshal(payload)
			wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
			_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	snapPath := filepath.Join(t.TempDir(), "session.json")
	client, _ := NewSiteClient("")
	sessions := NewSessionManager(client, AccountConfig{
		Base:      srv.URL,
		UserToken: "alice",
		Password:  "secret",
	}, snapPath)
	adapter := NewAdapter(client, sessions, "en-US")

	var gotReasoning, gotContent strings.Builder
	res, err := adapter.Complete(context.Background(), ChatRequest{
		Model: "gemini-neon",
		Messages: []ChatMessage{
			{Role: "user", Content: "Hello"},
		},
	}, StreamCallbacks{
		OnReasoning: func(d string) { gotReasoning.WriteString(d) },
		OnContent:   func(d string) { gotContent.WriteString(d) },
	})
	if err != nil {
		t.Fatalf("Complete() error = %v", err)
	}
	if streamCalls.Load() != 2 {
		t.Fatalf("expected 2 StreamGenerate calls, got %d", streamCalls.Load())
	}
	if gotReasoning.String() != "Thinking step" {
		t.Fatalf("reasoning = %q", gotReasoning.String())
	}
	if !strings.Contains(res.Content, "trigger streaming") || gotContent.String() != res.Content {
		t.Fatalf("content mismatch: res=%q streamed=%q", res.Content, gotContent.String())
	}

	sessions2 := NewSessionManager(client, AccountConfig{
		Base:      srv.URL,
		UserToken: "alice",
		Password:  "secret",
	}, snapPath)
	snap, err := sessions2.Get(context.Background())
	if err != nil || snap.CarID != "car-2" {
		t.Fatalf("warm snapshot adoption failed: snap=%+v err=%v", snap, err)
	}
}

func TestBuildHeadAppendsEnvironmentAndMarkdownNotes(t *testing.T) {
	head := buildHead([]ToolDef{{Name: "read"}}, "CALLER-SYSTEM")
	sysIdx := strings.Index(head, "CALLER-SYSTEM")
	envIdx := strings.Index(head, HostEnvironmentNote)
	mdIdx := strings.Index(head, MarkdownLinkNote)
	if sysIdx < 0 || envIdx < 0 || mdIdx < 0 {
		t.Fatalf("buildHead missing expected sections: %q", head)
	}
	if !(sysIdx < envIdx && envIdx < mdIdx) {
		t.Fatalf("unexpected section order: sys=%d env=%d md=%d", sysIdx, envIdx, mdIdx)
	}
	noTools := buildHead(nil, "")
	if !strings.Contains(noTools, HostEnvironmentNote) || !strings.Contains(noTools, MarkdownLinkNote) {
		t.Fatalf("buildHead without tools missing notes: %q", noTools)
	}
}

func TestAdapterEveryCarApologyClassification(t *testing.T) {
	makeServer := func(refusal string, calls *atomic.Int32) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}},{"carID":"car-2","status":1,"usage":{"five_hour":{"remaining_percent":80}}}],"total":2}}`))
			case "/auth/loginSession":
				carID := r.URL.Query().Get("carid")
				w.Header().Add("Set-Cookie", "car="+carID+"; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case rpcPath:
				calls.Add(1)
				payload := []any{
					nil,
					[]any{"c_conv", "r_resp"},
					nil,
					nil,
					[]any{[]any{"rc_1", []any{refusal}}},
				}
				inner, _ := json.Marshal(payload)
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			default:
				http.NotFound(w, r)
			}
		}))
	}

	t.Run("normal prompt canned refusal returns non-retryable CONTENT_REFUSED after 3 attempts", func(t *testing.T) {
		var calls atomic.Int32
		srv := makeServer("I seem to be encountering an error. Can I try something else for you?", &calls)
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: "hello"}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeContentRefused || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeContentRefused", err)
		}
		if calls.Load() != 3 {
			t.Fatalf("expected 3 StreamGenerate calls (2 on car-1 + 1 on car-2), got %d", calls.Load())
		}
	})

	t.Run("normal prompt canned fallback returns non-retryable SERVER after 3 attempts", func(t *testing.T) {
		var calls atomic.Int32
		srv := makeServer("出了点问题。请稍后重试。", &calls)
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: "hello"}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeServer || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeServer", err)
		}
		if calls.Load() != 3 {
			t.Fatalf("expected 3 StreamGenerate calls (2 on car-1 + 1 on car-2), got %d", calls.Load())
		}
	})

	t.Run("threaded canned fallback counts thread reset as same-car retry and fails after 3 attempts", func(t *testing.T) {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}},{"carID":"car-2","status":1,"usage":{"five_hour":{"remaining_percent":80}}}],"total":2}}`))
			case "/auth/loginSession":
				carID := r.URL.Query().Get("carid")
				w.Header().Add("Set-Cookie", "car="+carID+"; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case rpcPath:
				n := calls.Add(1)
				text := "出了点问题。请稍后重试。"
				if n == 1 {
					text = "Initial threaded answer long enough to settle cleanly."
				}
				payload := []any{nil, []any{"c_conv", "r_resp"}, nil, nil, []any{[]any{"rc_1", []any{text}}}}
				inner, _ := json.Marshal(payload)
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		m1 := []ChatMessage{{Role: "user", Content: "first"}}
		if _, err := adapter.Complete(context.Background(), ChatRequest{Model: "gemini-neon", Messages: m1}, StreamCallbacks{}); err != nil {
			t.Fatalf("turn 1 failed: %v", err)
		}
		m2 := []ChatMessage{
			{Role: "user", Content: "first"},
			{Role: "assistant", Content: "Initial threaded answer long enough to settle cleanly."},
			{Role: "user", Content: "second"},
		}
		_, err := adapter.Complete(context.Background(), ChatRequest{Model: "gemini-neon", Messages: m2}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeServer || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeServer", err)
		}
		// 1 call for turn 1 + 3 calls for turn 2 (threaded + reset replay on car-1 + car-2) = 4 total
		if calls.Load() != 4 {
			t.Fatalf("expected 4 total StreamGenerate calls, got %d", calls.Load())
		}
	})

	t.Run("large full replay skips same-car retry and returns CONTEXT_WINDOW_EXCEEDED", func(t *testing.T) {
		var calls atomic.Int32
		srv := makeServer("出了点问题。请稍后重试。", &calls)
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		big := strings.Repeat("x", LargeReplayApologyBytes+1024)
		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: big}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeContextWindowExceeded || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeContextWindowExceeded", err)
		}
		if calls.Load() != 2 {
			t.Fatalf("expected 2 StreamGenerate calls (1 on car-1 + 1 on car-2), got %d", calls.Load())
		}
	})

	t.Run("prompt past MaxReplayPromptBytes fails fast with CONTEXT_WINDOW_EXCEEDED before network calls", func(t *testing.T) {
		var calls atomic.Int32
		srv := makeServer("ok", &calls)
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		overCap := strings.Repeat("x", MaxReplayPromptBytes+1024)
		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: overCap}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeContextWindowExceeded || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeContextWindowExceeded", err)
		}
		if calls.Load() != 0 {
			t.Fatalf("expected 0 StreamGenerate calls, got %d", calls.Load())
		}
	})

	t.Run("formatFullReplay skips ancient attachments beyond ReplayAttachmentTail", func(t *testing.T) {
		msgs := []ChatMessage{
			{
				Role: "user",
				Content: []any{
					map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,QU5DSUVOVA=="}},
					map[string]any{"type": "text", "text": "ancient image"},
				},
			},
			{Role: "assistant", Content: "saw ancient"},
		}
		for i := 0; i < ReplayAttachmentTail; i++ {
			if i == ReplayAttachmentTail-2 {
				msgs = append(msgs, ChatMessage{
					Role: "user",
					Content: []any{
						map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,UkVDRU5U"}},
						map[string]any{"type": "text", "text": "recent image"},
					},
				})
			} else {
				role := "user"
				if i%2 == 1 {
					role = "assistant"
				}
				msgs = append(msgs, ChatMessage{Role: role, Content: fmt.Sprintf("msg %d", i)})
			}
		}
		msgs = append(msgs, ChatMessage{Role: "assistant", Content: "last assistant"})
		msgs = append(msgs, ChatMessage{Role: "user", Content: "current question"})

		_, atts := formatFullReplay("", msgs)
		if len(atts) != 1 || string(atts[0].Data) != "RECENT" {
			t.Fatalf("got %d attachments (%q), want 1 attachment with RECENT", len(atts), func() string {
				if len(atts) > 0 {
					return string(atts[0].Data)
				}
				return ""
			}())
		}
	})

	t.Run("HTTPStatusFor maps context.DeadlineExceeded to 504", func(t *testing.T) {
		if got := HTTPStatusFor(context.DeadlineExceeded); got != http.StatusGatewayTimeout {
			t.Fatalf("got %d, want %d", got, http.StatusGatewayTimeout)
		}
	})

	t.Run("CarCooldownFor maps 1061 to QuotaCarTTL and an all-cooled pool probes the earliest-expiring car", func(t *testing.T) {
		if got := CarCooldownFor(CodeServer, UpstreamCodeAccountUnavailable); got != QuotaCarTTL {
			t.Fatalf("CarCooldownFor(CodeServer, 1061) = %v, want %v", got, QuotaCarTTL)
		}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/frontend-api/login"):
				http.SetCookie(w, &http.Cookie{Name: "SID", Value: "ok", Path: "/"})
				_, _ = w.Write([]byte(`{"code":1}`))
			case strings.Contains(r.URL.Path, "/frontend-api/geminiCarpage"):
				_, _ = w.Write([]byte(`{"data":{"list":[{"carID":"car-a","status":1,"clears_in_usage":0,"isUltra":false},{"carID":"car-b","status":1,"clears_in_usage":0,"isUltra":false}]}}`))
			case strings.Contains(r.URL.Path, "/auth/loginSession"):
				w.Header().Add("Set-Cookie", "car="+r.URL.Query().Get("carid")+"; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case strings.Contains(r.URL.Path, "/app/"):
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			default:
				t.Errorf("unexpected request to %s", r.URL.Path)
				w.WriteHeader(http.StatusInternalServerError)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		sessions.DropCar("car-a", QuotaCarTTL*2)
		sessions.DropCar("car-b", QuotaCarTTL)

		// The site still lists both as usable, so the earliest-expiring one is entered and
		// its own answer decides: a local 60-min cooldown is not proof of exhaustion.
		snap, err := sessions.Get(context.Background())
		if err != nil || snap.CarID != "car-b" {
			t.Fatalf("expected probe of the earliest-expiring cooled car, got snap=%+v err=%v", snap, err)
		}
	})

	t.Run("matchThread rejects diverged last assistant message and computeThreadKey isolates conversations per user", func(t *testing.T) {
		a := NewAdapter(nil, nil, "zh-CN")
		msgs1 := []ChatMessage{{Role: "user", Content: "topic A"}}
		k1 := computeThreadKey("alice", msgs1)
		k2 := computeThreadKey("alice", []ChatMessage{{Role: "user", Content: "topic B"}})
		if k1 == k2 {
			t.Fatalf("expected distinct thread keys for different conversations of same user, both got %q", k1)
		}
		headHash := hashString("head")
		a.saveThread(k1, "car-1", "c1", "r1", headHash, msgs1, &ChatResult{Content: "original reply"})

		goodNext := []ChatMessage{
			{Role: "user", Content: "topic A"},
			{Role: "assistant", Content: "original reply"},
			{Role: "user", Content: "follow up"},
		}
		if got := a.matchThread(k1, "car-1", headHash, goodNext); got == nil {
			t.Fatal("expected matchThread to succeed on matching assistant reply")
		}

		editedNext := []ChatMessage{
			{Role: "user", Content: "topic A"},
			{Role: "assistant", Content: "edited reply"},
			{Role: "user", Content: "follow up"},
		}
		if got := a.matchThread(k1, "car-1", headHash, editedNext); got != nil {
			t.Fatalf("expected matchThread to reject diverged assistant reply, got %+v", got)
		}
	})

	t.Run("RepairJSON preserves string commas, fixes unescaped inner quotes, and objectSlices skips unbalanced brace", func(t *testing.T) {
		raw := `{"tool_calls":[{"name":"write","arguments":{"code":"arr = [1, 2, ]; say \"hi\"","cmd":"echo "hello" world",},}],}`
		repaired := RepairJSON(raw)
		calls, ok := ParseToolCalls(repaired, map[string]bool{"write": true}, 0)
		if !ok || len(calls) != 1 {
			t.Fatalf("ParseToolCalls(%s) failed: ok=%v calls=%+v", repaired, ok, calls)
		}
		if got, _ := calls[0].Arguments["code"].(string); got != `arr = [1, 2, ]; say "hi"` {
			t.Fatalf("code arg corrupted: %q", got)
		}
		if got, _ := calls[0].Arguments["cmd"].(string); got != `echo "hello" world` {
			t.Fatalf("cmd arg = %q, want %q", got, `echo "hello" world`)
		}

		withLeading := `note { unbalanced then {"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}`
		calls2, ok2 := ParseToolCalls(withLeading, map[string]bool{"read": true}, 0)
		if !ok2 || len(calls2) != 1 || calls2[0].Name != "read" {
			t.Fatalf("expected unbalanced leading brace to not block later envelope, got ok=%v calls=%+v", ok2, calls2)
		}
	})

	t.Run("classifyUpstreamError handles gRPC 4/8/14/16", func(t *testing.T) {
		cases := []struct {
			code      int
			wantCode  ErrorCode
			retryable bool
		}{
			{UpstreamCodeResourceExhausted, CodeRateLimit, true},
			{UpstreamCodeDeadlineExceeded, CodeTimeout, true},
			{UpstreamCodeUnavailable, CodeServer, true},
			{UpstreamCodeUnauthenticated, CodeAuth, false},
		}
		for _, tc := range cases {
			got := classifyUpstreamError(tc.code, "", false)
			if got.Code != tc.wantCode || got.Retryable != tc.retryable || got.UpstreamCode != tc.code {
				t.Fatalf("classifyUpstreamError(%d) = %+v, want code=%s retryable=%v", tc.code, got, tc.wantCode, tc.retryable)
			}
		}
	})

	t.Run("SessionManager stops immediately on TRANSPORT during EnterCar without cooling healthy cars", func(t *testing.T) {
		var entered []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/frontend-api/login"):
				http.SetCookie(w, &http.Cookie{Name: "SID", Value: "ok", Path: "/"})
				_, _ = w.Write([]byte(`{"code":1}`))
			case strings.Contains(r.URL.Path, "/frontend-api/geminiCarpage"):
				_, _ = w.Write([]byte(`{"data":{"list":[{"carID":"car-a","status":1,"clears_in_usage":0,"isUltra":false},{"carID":"car-b","status":1,"clears_in_usage":0,"isUltra":false}]}}`))
			case strings.Contains(r.URL.Path, "/auth/loginSession"):
				entered = append(entered, r.URL.Query().Get("carid"))
				hj, ok := w.(http.Hijacker)
				if ok {
					if conn, _, err := hj.Hijack(); err == nil {
						_ = conn.Close()
						return
					}
				}
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))

		_, err := sessions.Get(context.Background())
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeTransport {
			t.Fatalf("expected CodeTransport error, got %v", err)
		}
		if len(entered) == 0 {
			t.Fatal("expected EnterCar to be called at least once")
		}
		for _, id := range entered {
			if id != "car-a" {
				t.Fatalf("expected transport error to stop before probing other cars, entered=%v", entered)
			}
		}
		sessions.mu.Lock()
		cooled := len(sessions.cooldowns)
		sessions.mu.Unlock()
		if cooled != 0 {
			t.Fatalf("expected 0 cooled cars on TRANSPORT, got %d", cooled)
		}
	})
}

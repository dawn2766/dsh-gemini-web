package geminiweb

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"unicode/utf8"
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
	head := buildHead([]ToolDef{{Name: "read"}}, "CALLER-SYSTEM", false)
	sysIdx := strings.Index(head, "CALLER-SYSTEM")
	envIdx := strings.Index(head, HostEnvironmentNote)
	bridgeIdx := strings.Index(head, HostToolBridgeNote)
	mdIdx := strings.Index(head, MarkdownLinkNote)
	closeSysIdx := strings.Index(head, "</system_instructions>")
	toolsIdx := strings.Index(head, "<available_tools>\n")
	if sysIdx < 0 || envIdx < 0 || bridgeIdx < 0 || mdIdx < 0 || closeSysIdx < 0 || toolsIdx < 0 {
		t.Fatalf("buildHead missing expected sections: %q", head)
	}
	if !(sysIdx < envIdx && envIdx < bridgeIdx && bridgeIdx < mdIdx && mdIdx < closeSysIdx && closeSysIdx < toolsIdx) {
		t.Fatalf("unexpected section order: sys=%d env=%d bridge=%d md=%d closeSys=%d tools=%d", sysIdx, envIdx, bridgeIdx, mdIdx, closeSysIdx, toolsIdx)
	}
	if !strings.Contains(head, "Any tools declared in <available_tools>") {
		t.Fatalf("HostToolBridgeNote missing available_tools reference: %q", head)
	}
	noTools := buildHead(nil, "", false)
	if !strings.Contains(noTools, HostEnvironmentNote) || !strings.Contains(noTools, MarkdownLinkNote) {
		t.Fatalf("buildHead without tools missing notes: %q", noTools)
	}
	if strings.Contains(noTools, HostToolBridgeNote) || strings.Contains(noTools, "<available_tools>") || strings.Contains(noTools, "tool_calls") {
		t.Fatalf("buildHead without tools should omit tool bridge instructions: %q", noTools)
	}
	aux := buildHead(nil, "COMPACT", true)
	if strings.Contains(aux, HostEnvironmentNote) || strings.Contains(aux, HostToolBridgeNote) || strings.Contains(aux, MarkdownLinkNote) {
		t.Fatalf("auxiliary buildHead should omit environment/markdown notes: %q", aux)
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

	t.Run("auxiliary rolling summary is stateless, preserves right-aligned tail, and uploads attachments only before final turn", func(t *testing.T) {
		var (
			mu         sync.Mutex
			events     []string
			reqPrompts []string
			reqConvs   []string
			reqLevels  []int
			reqHasImg  []bool
		)
		var srvURL string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}}],"total":1}}`))
			case "/auth/loginSession":
				w.Header().Add("Set-Cookie", "car=car-1; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case "/gemini/push/upload/":
				mu.Lock()
				events = append(events, "upload")
				mu.Unlock()
				w.Header().Set("x-goog-upload-url", srvURL+"/upload-finalize")
				w.WriteHeader(http.StatusOK)
			case "/upload-finalize":
				_, _ = w.Write([]byte("/contrib_service/ttl_1d/blob123"))
			case rpcPath:
				_ = r.ParseForm()
				var outer []any
				_ = json.Unmarshal([]byte(r.FormValue("f.req")), &outer)
				var inner []any
				if len(outer) > 1 {
					if s, ok := outer[1].(string); ok {
						_ = json.Unmarshal([]byte(s), &inner)
					}
				}
				promptStr := ""
				hasImg := false
				if len(inner) > 0 {
					if slot0, ok := inner[0].([]any); ok && len(slot0) > 3 {
						promptStr, _ = slot0[0].(string)
						hasImg = slot0[3] != nil
					}
				}
				convStr := ""
				if len(inner) > 2 {
					if slot2, ok := inner[2].([]any); ok && len(slot2) > 0 {
						convStr, _ = slot2[0].(string)
					}
				}
				levelVal := 0
				if len(inner) > 80 {
					if f, ok := toFloat(inner[80]); ok {
						levelVal = int(f)
					}
				}
				mu.Lock()
				callIdx := len(reqPrompts)
				events = append(events, fmt.Sprintf("stream-%d", callIdx+1))
				reqPrompts = append(reqPrompts, promptStr)
				reqConvs = append(reqConvs, convStr)
				reqLevels = append(reqLevels, levelVal)
				reqHasImg = append(reqHasImg, hasImg)
				mu.Unlock()

				answer := "ROLLING_SUMMARY_1"
				convOut, respOut := "c_sum1", "r_sum1"
				if callIdx > 0 {
					answer = "Final compacted answer after rolling summary and verbatim tail."
					convOut, respOut = "c_final", "r_final"
				}
				payload := []any{nil, []any{convOut, respOut}, nil, nil, []any{[]any{"rc_1", []any{answer}}}}
				innerBytes, _ := json.Marshal(payload)
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(innerBytes)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			default:
				http.NotFound(w, r)
			}
		}))
		srvURL = srv.URL
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		// Verify doubleEscapedBytes matches two json.Marshal passes (minus outer quotes).
		sample := "line1\n\"quoted\"\\path\t<tag>&\x01中文😀"
		m1, _ := json.Marshal(sample)
		m2, _ := json.Marshal(string(m1))
		if got, want := doubleEscapedBytes(sample), len(m2)-6; got != want {
			t.Fatalf("doubleEscapedBytes(%q) = %d, want %d", sample, got, want)
		}
		// High-escape payload under MaxReplayPromptBytes still splits when double-escaped exceeds MaxReplayEscapedBytes.
		denseChunks := splitReplayChunks(strings.Repeat(`"`, 200*1024), ReplayChunkBytes, ReplayChunkEscapedBytes)
		if len(denseChunks) != 2 {
			t.Fatalf("expected 2 chunks for high-escape payload, got %d", len(denseChunks))
		}
		for i, c := range denseChunks {
			if len(c) > ReplayChunkBytes || doubleEscapedBytes(c) > ReplayChunkEscapedBytes {
				t.Fatalf("dense chunk %d oversized: raw=%d escaped=%d", i, len(c), doubleEscapedBytes(c))
			}
		}

		// ~704 KiB multi-byte UTF-8 prompt split across paragraph boundaries -> 2 chunks.
		para := strings.Repeat("测试", 500) + "\n\n"
		tailSentinel := "RECENT_TAIL_SENTINEL_XYZ"
		bigPrompt := strings.Repeat(para, 240) + tailSentinel
		chunks := splitReplayChunks(bigPrompt, ReplayChunkBytes, ReplayChunkEscapedBytes)
		if len(chunks) != 2 {
			t.Fatalf("expected 2 chunks, got %d", len(chunks))
		}
		for i, c := range chunks {
			if !utf8.ValidString(c) || len(c) > ReplayChunkBytes || doubleEscapedBytes(c) > ReplayChunkEscapedBytes {
				t.Fatalf("chunk %d invalid or oversized: bytes=%d escaped=%d valid=%v", i, len(c), doubleEscapedBytes(c), utf8.ValidString(c))
			}
		}

		res, err := adapter.Complete(context.Background(), ChatRequest{
			Model:           "gemini-neon",
			Purpose:         "compaction",
			ReasoningEffort: "high",
			Messages: []ChatMessage{
				{Role: "system", Content: "SYSTEM_SEED_HEAD"},
				{
					Role: "user",
					Content: []any{
						map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,SU1BR0U="}},
						map[string]any{"type": "text", "text": bigPrompt},
					},
				},
			},
		}, StreamCallbacks{})
		if err != nil {
			t.Fatalf("Complete() error = %v", err)
		}
		if !strings.Contains(res.Content, "Final compacted answer") {
			t.Fatalf("unexpected final content: %q", res.Content)
		}
		if strings.Join(events, ",") != "stream-1,upload,stream-2" {
			t.Fatalf("unexpected event order: %v, want [stream-1 upload stream-2]", events)
		}
		if reqConvs[0] != "" || reqConvs[1] != "" {
			t.Fatalf("expected stateless empty convs, got %v", reqConvs)
		}
		if reqLevels[0] != 1 || reqLevels[1] != 2 {
			t.Fatalf("unexpected thinking levels: seed=%d final=%d, want 1/2", reqLevels[0], reqLevels[1])
		}
		if reqHasImg[0] || !reqHasImg[1] {
			t.Fatalf("unexpected attachment placement: seed=%v final=%v, want false/true", reqHasImg[0], reqHasImg[1])
		}
		if !strings.Contains(reqPrompts[0], `<conversation_excerpt index="1" total="1">`) || strings.Contains(reqPrompts[0], "SYSTEM_SEED_HEAD") {
			t.Fatalf("unexpected rolling summary prompt or head leaked into summary turn")
		}
		if !strings.Contains(reqPrompts[1], "SYSTEM_SEED_HEAD") ||
			!strings.Contains(reqPrompts[1], "<earlier_conversation_summary>\nROLLING_SUMMARY_1") ||
			!strings.Contains(reqPrompts[1], "<recent_conversation>\n") ||
			!strings.Contains(reqPrompts[1], tailSentinel) {
			t.Fatalf("final prompt missing head, rolling summary, or verbatim tail")
		}
	})

	t.Run("non-auxiliary prompt exceeding MaxReplayPromptBytes rolls summary up to MaxReplayChunks and fails fast past cap", func(t *testing.T) {
		var calls atomic.Int32
		srv := makeServer("ok", &calls)
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		withinCap := strings.Repeat("x", MaxReplayPromptBytes+4096)
		res, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: withinCap}},
		}, StreamCallbacks{})
		if err != nil || res == nil || res.Content != "ok" {
			t.Fatalf("expected rolling replay within MaxReplayChunks to succeed, got res=%+v err=%v", res, err)
		}
		if calls.Load() != 2 {
			t.Fatalf("expected 2 StreamGenerate calls (1 summary + 1 final), got %d", calls.Load())
		}

		calls.Store(0)
		overCap := strings.Repeat("x", MaxReplayChunks*MaxReplayPromptBytes+4096)
		_, err = adapter.Complete(context.Background(), ChatRequest{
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

	t.Run("auxiliary compaction runs stateless multi-chunk rolling summary up to MaxAuxReplayChunks without caching thread and rejects over cap", func(t *testing.T) {
		var mu sync.Mutex
		var reqConvs []string
		var reqLevels []int
		var reqPromptLens []int
		var reqPrompts []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}}],"total":1}}`))
			case "/auth/loginSession":
				w.Header().Add("Set-Cookie", "car=car-1; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case rpcPath:
				_ = r.ParseForm()
				var outer []any
				_ = json.Unmarshal([]byte(r.FormValue("f.req")), &outer)
				var inner []any
				if len(outer) > 1 {
					if s, ok := outer[1].(string); ok {
						_ = json.Unmarshal([]byte(s), &inner)
					}
				}
				promptStr := ""
				if len(inner) > 0 {
					if seg, ok := inner[0].([]any); ok && len(seg) > 0 {
						if ps, ok := seg[0].(string); ok {
							promptStr = ps
						}
					}
				}
				convStr := ""
				if len(inner) > 2 {
					if seg, ok := inner[2].([]any); ok && len(seg) > 0 {
						convStr, _ = seg[0].(string)
					}
				}
				levelVal := 0
				if len(inner) > 80 {
					if f, ok := toFloat(inner[80]); ok {
						levelVal = int(f)
					}
				}
				mu.Lock()
				callIdx := len(reqPromptLens)
				reqConvs = append(reqConvs, convStr)
				reqLevels = append(reqLevels, levelVal)
				reqPromptLens = append(reqPromptLens, len(promptStr))
				reqPrompts = append(reqPrompts, promptStr)
				mu.Unlock()

				answer := fmt.Sprintf("SUMMARY_%d", callIdx+1)
				if callIdx == 4 {
					answer = "Compacted summary from five chunks."
				}
				payload := []any{nil, []any{"c_aux", fmt.Sprintf("r_aux_%d", callIdx+1)}, nil, nil, []any{[]any{"rc_1", []any{answer}}}}
				innerBytes, _ := json.Marshal(payload)
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(innerBytes)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		tailSentinel := "MULTI_CHUNK_TAIL_END"
		fiveChunks := strings.Repeat("x", 3*ReplayChunkBytes+700*1024) + tailSentinel
		res, err := adapter.Complete(context.Background(), ChatRequest{
			Model:           "gemini-neon",
			ReasoningEffort: "high",
			User:            "u-aux",
			Purpose:         "compaction",
			Messages:        []ChatMessage{{Role: "user", Content: fiveChunks}},
		}, StreamCallbacks{})
		if err != nil {
			t.Fatalf("auxiliary Complete() error = %v", err)
		}
		if !strings.Contains(res.Content, "Compacted summary") {
			t.Fatalf("unexpected summary: %q", res.Content)
		}
		if len(reqPromptLens) != 5 {
			t.Fatalf("expected 5 StreamGenerate calls, got %d", len(reqPromptLens))
		}
		for i := 0; i < 4; i++ {
			if reqLevels[i] != 1 {
				t.Fatalf("summary %d level = %d, want 1 (low)", i, reqLevels[i])
			}
			if reqPromptLens[i] > MaxReplayPromptBytes {
				t.Fatalf("summary %d prompt bytes = %d > %d", i, reqPromptLens[i], MaxReplayPromptBytes)
			}
			if reqConvs[i] != "" {
				t.Fatalf("summary %d conv = %q, want empty (stateless)", i, reqConvs[i])
			}
			if !strings.Contains(reqPrompts[i], fmt.Sprintf(`<conversation_excerpt index="%d" total="4">`, i+1)) {
				t.Fatalf("summary %d missing excerpt header", i)
			}
			if i > 0 && !strings.Contains(reqPrompts[i], fmt.Sprintf("<previous_summary>\nSUMMARY_%d", i)) {
				t.Fatalf("summary %d missing previous rolling summary", i)
			}
		}
		if reqLevels[4] != 2 || reqConvs[4] != "" {
			t.Fatalf("final turn level=%d conv=%q, want 2/empty", reqLevels[4], reqConvs[4])
		}
		if !strings.Contains(reqPrompts[4], "<earlier_conversation_summary>\nSUMMARY_4") ||
			!strings.Contains(reqPrompts[4], "<recent_conversation>\n") ||
			!strings.Contains(reqPrompts[4], tailSentinel) {
			t.Fatalf("final turn missing rolling summary or right-aligned tail")
		}
		adapter.mu.Lock()
		threadCount := len(adapter.threads)
		adapter.mu.Unlock()
		if threadCount != 0 {
			t.Fatalf("auxiliary call should not cache thread, got %d", threadCount)
		}

		// Exceeding MaxAuxReplayChunks fails fast with 0 additional network calls.
		overAux := strings.Repeat("y", MaxAuxReplayChunks*MaxReplayPromptBytes+64*1024)
		_, err = adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Purpose:  "compaction",
			Messages: []ChatMessage{{Role: "user", Content: overAux}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeContextWindowExceeded || gwErr.Retryable {
			t.Fatalf("got err=%v, want non-retryable CodeContextWindowExceeded", err)
		}
		if len(reqPromptLens) != 5 {
			t.Fatalf("expected no extra calls past MaxAuxReplayChunks, got %d", len(reqPromptLens))
		}
	})

	t.Run("formatFullReplay smart attachment filtering", func(t *testing.T) {
		imgMsg := func(role, b64, text string) ChatMessage {
			return ChatMessage{
				Role: role,
				Content: []any{
					map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64," + b64}},
					map[string]any{"type": "text", "text": text},
				},
			}
		}
		gotData := func(atts []RawAttachment) []string {
			out := make([]string, len(atts))
			for i, a := range atts {
				out[i] = string(a.Data)
			}
			return out
		}

		// 1. Multi-tool turn: keeps current user image + fresh tool image, skips ancient user and historical tool images and marks them omitted.
		msgsTool := []ChatMessage{
			imgMsg("user", "QU5DSUVOVA==", "ancient user"), // ANCIENT
			{Role: "assistant", Content: "saw ancient"},
			imgMsg("user", "Q1VSUg==", "current user"), // CURR
			{Role: "assistant", Content: "calling tool 1"},
			imgMsg("tool", "T0xEX1RPT0w=", "old tool img"), // OLD_TOOL
			{Role: "assistant", Content: "calling tool 2"},
			imgMsg("tool", "RlJFU0hfVE9PTA==", "fresh tool img"), // FRESH_TOOL
		}
		replay1, _, _, atts1 := formatFullReplayEntries("", msgsTool)
		if got := strings.Join(gotData(atts1), ","); got != "CURR,FRESH_TOOL" {
			t.Fatalf("multi-tool replay attachments = %q, want CURR,FRESH_TOOL", got)
		}
		if !strings.Contains(replay1, "User: ancient user [1 image omitted]") {
			t.Fatalf("expected omitted marker on ancient unselected image, got %q", replay1)
		}
		if !strings.Contains(replay1, "old tool img\n[1 image omitted]") {
			t.Fatalf("expected omitted marker on skipped historical tool image, got %q", replay1)
		}
		if !strings.Contains(replay1, "User: current user [1 image]") {
			t.Fatalf("expected uploaded marker on selected current user image, got %q", replay1)
		}

		// 1b. In-turn tool image followed by text-only tool step (no user/fresh attachment) preserves only the latest in-turn tool image.
		msgsInTurnTool := []ChatMessage{
			{Role: "user", Content: "inspect screenshot then read file"},
			{Role: "assistant", Content: "step 1"},
			imgMsg("tool", "T0xEX1RPT0w=", "first shot"),  // OLD_TOOL
			{Role: "assistant", Content: "step 2"},
			imgMsg("tool", "TEFURVNU", "second shot"),     // LATEST
			{Role: "assistant", Content: "step 3"},
			{Role: "tool", ToolCallID: "c3", Content: "file text"},
		}
		replayInTurn, _, _, attsInTurn := formatFullReplayEntries("", msgsInTurnTool)
		if got := strings.Join(gotData(attsInTurn), ","); got != "LATEST" {
			t.Fatalf("in-turn tool fallback attachments = %q, want LATEST", got)
		}
		if !strings.Contains(replayInTurn, "first shot\n[1 image omitted]") {
			t.Fatalf("expected omitted marker on earlier in-turn tool image, got %q", replayInTurn)
		}

		// 2. Pure chat follow-up (no tool messages between prevUser and lastUser): retains prevUser image.
		msgsChat := []ChatMessage{
			imgMsg("user", "QU5DSUVOVA==", "ancient"), // ANCIENT
			{Role: "assistant", Content: "reply 1"},
			imgMsg("user", "UFJFVg==", "prev image"), // PREV
			{Role: "assistant", Content: "reply 2"},
			{Role: "user", Content: "<system-reminder>ignore me</system-reminder>"},
			{Role: "user", Content: "what color is the shirt?"},
		}
		_, _, _, atts2 := formatFullReplayEntries("", msgsChat)
		if got := strings.Join(gotData(atts2), ","); got != "PREV" {
			t.Fatalf("pure-chat follow-up attachments = %q, want PREV", got)
		}

		// 3. Text follow-up after a tool turn: retains recent prevUser image across tool calls.
		msgsAfterTool := []ChatMessage{
			imgMsg("user", "UFJFVg==", "prev image"), // PREV
			{Role: "assistant", Content: "calling tool"},
			{Role: "tool", Content: "tool output"},
			{Role: "assistant", Content: "done"},
			{Role: "user", Content: "next unrelated question"},
		}
		_, _, _, atts3 := formatFullReplayEntries("", msgsAfterTool)
		if got := strings.Join(gotData(atts3), ","); got != "PREV" {
			t.Fatalf("follow-up after tool turn attachments = %q, want PREV", got)
		}

		// 4. Tool image fallback when no recent user image; ancient image > lookback dropped.
		msgsToolFallback := []ChatMessage{
			imgMsg("user", "QU5DSUVOVA==", "ancient"), // ANCIENT (> 3 turns ago)
			{Role: "assistant", Content: "r1"},
			{Role: "user", Content: "turn 2"},
			{Role: "assistant", Content: "r2"},
			{Role: "user", Content: "turn 3"},
			{Role: "assistant", Content: "r3"},
			{Role: "user", Content: "turn 4"},
			{Role: "assistant", Content: "calling read_image"},
			imgMsg("tool", "VE9PTF9JTUc=", "tool img"), // TOOL_IMG
			{Role: "assistant", Content: "saw tool img"},
			{Role: "user", Content: "follow-up on tool image"},
		}
		_, _, _, atts4 := formatFullReplayEntries("", msgsToolFallback)
		if got := strings.Join(gotData(atts4), ","); got != "TOOL_IMG" {
			t.Fatalf("tool-image fallback attachments = %q, want TOOL_IMG", got)
		}

		imgOnly := ChatMessage{Role: "user", Content: []any{map[string]any{"type": "input_image", "url": "data:image/png;base64,UFJF\nVg=="}}}
		line, imgOnlyAtts := formatMessageLine(imgOnly, nil)
		if line != "User: [1 image]" || len(imgOnlyAtts) != 1 {
			t.Fatalf("image-only formatMessageLine = (%q, %d), want (User: [1 image], 1)", line, len(imgOnlyAtts))
		}
		if !isDirectUserMessage(ChatMessage{Role: "user", Content: []any{map[string]any{"type": "text", "text": "<system-reminder>meta</system-reminder>"}, map[string]any{"type": "image_url", "image_url": "data:image/png;base64,UFJFVg=="}}}) {
			t.Fatal("expected user message with attachment and system-reminder text to count as direct user message")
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
		sessions.mu.Lock()
		_, stillCooled := sessions.cooldowns["car-b"]
		sessions.mu.Unlock()
		if stillCooled {
			t.Fatal("expected successful entry to clear car-b cooldown")
		}
	})

	t.Run("CarCooldownForErr enforces strict whitelist", func(t *testing.T) {
		if got := CarCooldownForErr(&Error{Code: CodeQuota}); got != QuotaCarTTL {
			t.Fatalf("CodeQuota = %v, want %v", got, QuotaCarTTL)
		}
		if got := CarCooldownForErr(&Error{Code: CodeServer, UpstreamCode: UpstreamCodeAccountUnavailable}); got != QuotaCarTTL {
			t.Fatalf("1061 = %v, want %v", got, QuotaCarTTL)
		}
		if got := CarCooldownForErr(&Error{Code: CodeRateLimit}); got != TransientCarTTL {
			t.Fatalf("CodeRateLimit = %v, want %v", got, TransientCarTTL)
		}
		if got := CarCooldownForErr(&Error{Code: CodeServer, CarScoped: true}); got != DeadCarTTL {
			t.Fatalf("CarScoped = %v, want %v", got, DeadCarTTL)
		}
		for _, err := range []*Error{
			nil,
			{Code: CodeServer, HTTPStatus: 502, Retryable: true},
			{Code: CodeTimeout, Retryable: true},
			{Code: CodeTransport, Retryable: true},
			{Code: CodeEmpty, Retryable: true},
			{Code: CodeUnknown, UpstreamCode: 9999},
		} {
			if got := CarCooldownForErr(err); got != 0 {
				t.Fatalf("CarCooldownForErr(%+v) = %v, want 0", err, got)
			}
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
		a.saveThread(k1, "car-1", 1, "c1", "r1", headHash, msgs1, &ChatResult{Content: "original reply"})

		goodNext := []ChatMessage{
			{Role: "user", Content: "topic A"},
			{Role: "assistant", Content: "original reply"},
			{Role: "user", Content: "follow up"},
		}
		if got := a.matchThread(k1, "car-1", 1, headHash, goodNext); got == nil {
			t.Fatal("expected matchThread to succeed on matching assistant reply")
		}
		if got := a.matchThread(k1, "car-1", 2, headHash, goodNext); got != nil {
			t.Fatalf("expected matchThread to reject mismatched SessionEpoch, got %+v", got)
		}
		a.saveThread(k1, "car-1", 1, "c1", "r1", headHash, msgs1, &ChatResult{Content: "original reply"})

		editedNext := []ChatMessage{
			{Role: "user", Content: "topic A"},
			{Role: "assistant", Content: "edited reply"},
			{Role: "user", Content: "follow up"},
		}
		if got := a.matchThread(k1, "car-1", 1, headHash, editedNext); got != nil {
			t.Fatalf("expected matchThread to reject diverged assistant reply, got %+v", got)
		}
	})

	t.Run("truncateToLimits respects UTF-8 rune boundaries and escaped byte cap", func(t *testing.T) {
		if got := truncateToLimits("abc", 10, 20); got != "abc" {
			t.Fatalf("unchanged = %q, want abc", got)
		}
		if got := truncateToLimits("abc", 0, 10); got != "" {
			t.Fatalf("zero limit = %q, want empty", got)
		}
		cjk := "测试中文字符" // 6 runes * 3 bytes = 18 bytes
		gotCJK := truncateToLimits(cjk, 10, 100)
		if !utf8.ValidString(gotCJK) || len(gotCJK) > 10 || gotCJK != "测试中" {
			t.Fatalf("gotCJK = %q (bytes=%d valid=%v), want 测试中", gotCJK, len(gotCJK), utf8.ValidString(gotCJK))
		}
		// Each quote has doubleEscapedBytes == 4.
		quotes := strings.Repeat(`"`, 10)
		gotEsc := truncateToLimits(quotes, 100, 13)
		if gotEsc != `"""` || doubleEscapedBytes(gotEsc) > 13 {
			t.Fatalf("gotEsc = %q (escaped=%d), want 3 quotes", gotEsc, doubleEscapedBytes(gotEsc))
		}
	})

	t.Run("splitReplayTail preserves right-aligned tail, snaps cleanly, and avoids splitting runes", func(t *testing.T) {
		if p, tail := splitReplayTail("short", 100, 100); p != "" || tail != "short" {
			t.Fatalf("fits = (%q, %q), want (\"\", \"short\")", p, tail)
		}
		// Paragraph snap when boundary is in first half of tail.
		bodyPara := "aaaa\n\nbbbbbbbbbb\n\ncccccccccc"
		p, tail := splitReplayTail(bodyPara, 20, 100)
		if p != "aaaa\n\nbbbbbbbbbb" || tail != "cccccccccc" {
			t.Fatalf("para snap = (%q, %q), want (%q, %q)", p, tail, "aaaa\n\nbbbbbbbbbb", "cccccccccc")
		}
		// Line snap when no paragraph boundary exists in first half of tail.
		bodyLine := "aaaa\nbbbbbb\ncccccccccc"
		p2, tail2 := splitReplayTail(bodyLine, 15, 100)
		if p2 != "aaaa\nbbbbbb" || tail2 != "cccccccccc" {
			t.Fatalf("line snap = (%q, %q), want (%q, %q)", p2, tail2, "aaaa\nbbbbbb", "cccccccccc")
		}
		// Multi-byte UTF-8 without newlines never splits a rune.
		cjk := strings.Repeat("测", 10) // 30 bytes
		p3, tail3 := splitReplayTail(cjk, 10, 100)
		if !utf8.ValidString(p3) || !utf8.ValidString(tail3) || p3+tail3 != cjk || len(tail3) > 10 {
			t.Fatalf("cjk split = (%q, %q), len(tail)=%d", p3, tail3, len(tail3))
		}
		// Escaped byte cap binds before raw byte cap.
		quotes := strings.Repeat(`"`, 10)
		p4, tail4 := splitReplayTail(quotes, 100, 12)
		if p4+tail4 != quotes || tail4 != `"""` || doubleEscapedBytes(tail4) > 12 {
			t.Fatalf("escaped split = (%q, %q), escaped=%d", p4, tail4, doubleEscapedBytes(tail4))
		}
	})

	t.Run("isEphemeralTimestamp and matchThread ignore ephemeral timestamps and developer messages", func(t *testing.T) {
		tsPlain := ChatMessage{Role: "user", Content: "  time sampled while preparing turn 3: 2026-01-01T00:00:00Z"}
		tsWrapped := ChatMessage{Role: "user", Content: "<system-reminder>\nTime sampled while preparing turn 4: 2026-01-01T00:00:05Z\n</system-reminder>"}
		tsWithImg := ChatMessage{
			Role: "user",
			Content: []any{
				map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,SU1BR0U="}},
				map[string]any{"type": "text", "text": "Time sampled while preparing turn 5"},
			},
		}
		normalUser := ChatMessage{Role: "user", Content: "hello world"}
		if !isEphemeralTimestamp(tsPlain) || !isEphemeralTimestamp(tsWrapped) {
			t.Fatal("expected plain and system-reminder-wrapped timestamps to match isEphemeralTimestamp")
		}
		if isEphemeralTimestamp(tsWithImg) || isEphemeralTimestamp(normalUser) || isEphemeralTimestamp(ChatMessage{Role: "assistant", Content: "Time sampled while preparing turn 1"}) {
			t.Fatal("unexpected isEphemeralTimestamp positive")
		}
		if !isIgnoredHistoryMessage(ChatMessage{Role: "developer", Content: "internal"}) || !isIgnoredHistoryMessage(tsWrapped) {
			t.Fatal("expected developer and ephemeral timestamp messages to be ignored in history")
		}

		a := NewAdapter(nil, nil, "zh-CN")
		msgs1 := []ChatMessage{{Role: "user", Content: "topic T"}, tsPlain}
		k := computeThreadKey("bob", msgs1)
		headHash := hashString("head")
		a.saveThread(k, "car-1", 1, "c1", "r1", headHash, msgs1, &ChatResult{Content: "reply 1"})

		// Next turn drops the old timestamp and adds a developer notice before the assistant reply.
		nextMsgs := []ChatMessage{
			{Role: "user", Content: "topic T"},
			{Role: "developer", Content: "tool update"},
			{Role: "assistant", Content: "reply 1"},
			tsWrapped,
			{Role: "user", Content: "follow up"},
		}
		if got := a.matchThread(k, "car-1", 1, headHash, nextMsgs); got == nil {
			t.Fatal("expected matchThread to ignore ephemeral timestamps and developer messages")
		}

		// formatFullReplay skips ignored history messages before freshStart.
		replayMsgs := []ChatMessage{
			{Role: "user", Content: "first"},
			tsPlain,
			{Role: "developer", Content: "dev-hidden"},
			{Role: "assistant", Content: "reply 1"},
			{Role: "user", Content: "second"},
		}
		replayText, _, _, _ := formatFullReplayEntries("", replayMsgs)
		if strings.Contains(replayText, "time sampled") || strings.Contains(replayText, "dev-hidden") {
			t.Fatalf("formatFullReplay leaked ignored history message: %q", replayText)
		}
		if !strings.Contains(replayText, "User: first") || !strings.Contains(replayText, "User: second") {
			t.Fatalf("formatFullReplay missing expected messages: %q", replayText)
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

	t.Run("SessionManager stops immediately on 5xx during EnterCar without cooling, but cools CarScoped JSON failure", func(t *testing.T) {
		var entered5xx []string
		srv5xx := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/frontend-api/login"):
				http.SetCookie(w, &http.Cookie{Name: "SID", Value: "ok", Path: "/"})
				_, _ = w.Write([]byte(`{"code":1}`))
			case strings.Contains(r.URL.Path, "/frontend-api/geminiCarpage"):
				_, _ = w.Write([]byte(`{"data":{"list":[{"carID":"car-a","status":1},{"carID":"car-b","status":1}]}}`))
			case strings.Contains(r.URL.Path, "/auth/loginSession"):
				entered5xx = append(entered5xx, r.URL.Query().Get("carid"))
				w.WriteHeader(http.StatusBadGateway)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv5xx.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv5xx.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		_, err := sessions.Get(context.Background())
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeServer || gwErr.CarScoped {
			t.Fatalf("expected non-CarScoped CodeServer, got %v", err)
		}
		for _, id := range entered5xx {
			if id != "car-a" {
				t.Fatalf("expected 5xx to stop before probing other cars, entered=%v", entered5xx)
			}
		}
		sessions.mu.Lock()
		cooled := len(sessions.cooldowns)
		sessions.mu.Unlock()
		if cooled != 0 {
			t.Fatalf("expected 0 cooled cars on 5xx, got %d", cooled)
		}

		// HTTP 408 (CodeTimeout) during EnterCar also stops immediately without cooling.
		var entered408 []string
		srv408 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/frontend-api/login"):
				http.SetCookie(w, &http.Cookie{Name: "SID", Value: "ok", Path: "/"})
				_, _ = w.Write([]byte(`{"code":1}`))
			case strings.Contains(r.URL.Path, "/frontend-api/geminiCarpage"):
				_, _ = w.Write([]byte(`{"data":{"list":[{"carID":"car-a","status":1},{"carID":"car-b","status":1}]}}`))
			case strings.Contains(r.URL.Path, "/auth/loginSession"):
				entered408 = append(entered408, r.URL.Query().Get("carid"))
				w.WriteHeader(http.StatusRequestTimeout)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv408.Close()

		sessions408 := NewSessionManager(client, AccountConfig{Base: srv408.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s408.json"))
		_, err = sessions408.Get(context.Background())
		gwErr, ok = AsError(err)
		if !ok || gwErr.Code != CodeTimeout {
			t.Fatalf("expected CodeTimeout, got %v", err)
		}
		if len(entered408) != 1 || entered408[0] != "car-a" {
			t.Fatalf("expected 408 timeout to stop on car-a, entered=%v", entered408)
		}
		sessions408.mu.Lock()
		cooled408 := len(sessions408.cooldowns)
		sessions408.mu.Unlock()
		if cooled408 != 0 {
			t.Fatalf("expected 0 cooled cars on timeout, got %d", cooled408)
		}

		// Car-scoped JSON rejection (HTTP 200, code != 1) cools car-a and advances to car-b.
		srvCarScoped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Path, "/frontend-api/login"):
				http.SetCookie(w, &http.Cookie{Name: "SID", Value: "ok", Path: "/"})
				_, _ = w.Write([]byte(`{"code":1}`))
			case strings.Contains(r.URL.Path, "/frontend-api/geminiCarpage"):
				_, _ = w.Write([]byte(`{"data":{"list":[{"carID":"car-a","status":1},{"carID":"car-b","status":1}]}}`))
			case strings.Contains(r.URL.Path, "/auth/loginSession"):
				if r.URL.Query().Get("carid") == "car-a" {
					_, _ = w.Write([]byte(`{"code":0,"msg":"car unavailable"}`))
					return
				}
				w.Header().Add("Set-Cookie", "car=car-b; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case strings.Contains(r.URL.Path, "/app/"):
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srvCarScoped.Close()

		sessions2 := NewSessionManager(client, AccountConfig{Base: srvCarScoped.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s2.json"))
		snap, err := sessions2.Get(context.Background())
		if err != nil || snap.CarID != "car-b" {
			t.Fatalf("expected failover to car-b, got snap=%+v err=%v", snap, err)
		}
		sessions2.mu.Lock()
		_, carACooled := sessions2.cooldowns["car-a"]
		sessions2.mu.Unlock()
		if !carACooled {
			t.Fatal("expected car-a to be cooled after CarScoped EnterCar failure")
		}
	})

	t.Run("Adapter switches at most once on platform 5xx without polluting global cooldowns", func(t *testing.T) {
		var streamCalls atomic.Int32
		var entered []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}},{"carID":"car-2","status":1,"usage":{"five_hour":{"remaining_percent":80}}},{"carID":"car-3","status":1,"usage":{"five_hour":{"remaining_percent":70}}}],"total":3}}`))
			case "/auth/loginSession":
				carID := r.URL.Query().Get("carid")
				entered = append(entered, carID)
				w.Header().Add("Set-Cookie", "car="+carID+"; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case rpcPath:
				streamCalls.Add(1)
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte("bad gateway"))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")

		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: "hello"}},
		}, StreamCallbacks{})
		gwErr, ok := AsError(err)
		if !ok || gwErr.Code != CodeServer {
			t.Fatalf("got err=%v, want CodeServer", err)
		}
		if streamCalls.Load() != 2 {
			t.Fatalf("expected 2 StreamGenerate calls (at most 1 platform switch), got %d", streamCalls.Load())
		}
		if len(entered) != 2 || entered[0] != "car-1" || entered[1] != "car-2" {
			t.Fatalf("expected cars [car-1 car-2], got %v", entered)
		}
		sessions.mu.Lock()
		cooled := len(sessions.cooldowns)
		sessions.mu.Unlock()
		if cooled != 0 {
			t.Fatalf("expected 0 cooled cars on platform 5xx, got %d", cooled)
		}
	})

	t.Run("computeThreadKey skips ephemeral timestamp messages", func(t *testing.T) {
		k1 := computeThreadKey("u1", []ChatMessage{
			{Role: "user", Content: "hello"},
		})
		k2 := computeThreadKey("u1", []ChatMessage{
			{Role: "user", Content: "<system-reminder>Time sampled while preparing turn 1: 2026-01-01</system-reminder>"},
			{Role: "user", Content: "hello"},
		})
		if k1 == "" || k1 != k2 {
			t.Fatalf("expected identical thread keys when ephemeral timestamp precedes user message: %q vs %q", k1, k2)
		}
	})

	t.Run("reconcileRewrittenTail recovers streaming after prefix URL rewrite", func(t *testing.T) {
		emitted := "Check [file](https://gs.jurieo.com/gemini/official/search?q=%5Cu003cC%5Cu003a/a/b%5Cu002ego%5Cu003e) and keep reading this sentence"
		candidate := "Check [file](https://gs.jurieo.com/gemini/official/search?q=https%5Cu003a//example%5Cu002ecom/search%3Fq%3Db%5Cu002ego) and keep reading this sentence plus new tail!"
		got := reconcileRewrittenTail(emitted, candidate)
		want := emitted + " plus new tail!"
		if got != want {
			t.Fatalf("reconcileRewrittenTail = %q, want %q", got, want)
		}
	})

	t.Run("DropCar records cooldown even when session is already nil", func(t *testing.T) {
		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: "https://example.com", UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		sessions.DropCar("car-quota", QuotaCarTTL)
		sessions.mu.Lock()
		_, ok := sessions.cooldowns["car-quota"]
		sessions.mu.Unlock()
		if !ok {
			t.Fatal("expected DropCar to record cooldown even when active session is nil")
		}
	})

	t.Run("MissingRequiredArgsPrompt accepts explicit nil values", func(t *testing.T) {
		defs := []ToolDef{{Name: "set", Parameters: map[string]any{"type": "object", "required": []any{"value"}}}}
		if got := MissingRequiredArgsPrompt([]ParsedToolCall{{Name: "set", Arguments: map[string]any{"value": nil}}}, defs); got != "" {
			t.Fatalf("expected explicit nil required arg to pass, got %q", got)
		}
	})

	t.Run("prompt orchestration wraps XML tags resolves historical tool names and preserves entry boundaries", func(t *testing.T) {
		msgs := []ChatMessage{
			{Role: "user", Content: "open file"},
			{Role: "assistant", ToolCalls: []ChatToolCall{{ID: "c1", Type: "function", Function: ChatToolFunction{Name: "read", Arguments: `{"file_path":"sample.txt"}`}}}},
			{Role: "tool", ToolCallID: "c1", Content: "contents"},
			{Role: "assistant", Content: "read it"},
			{Role: "user", Content: "now summarize"},
		}
		replay, _, _, _ := formatFullReplayEntries("", msgs)
		for _, want := range []string{
			"<conversation_history>\n",
			"Assistant called read [c1](",
			"Tool result from read (c1):\ncontents",
			"<current_turn>\nUser: now summarize\n</current_turn>",
		} {
			if !strings.Contains(replay, want) {
				t.Fatalf("formatFullReplay missing %q in %q", want, replay)
			}
		}
		emptyReplay, _, _, _ := formatFullReplayEntries("", []ChatMessage{
			msgs[0],
			msgs[1],
			{Role: "tool", ToolCallID: "c1", Content: ""},
		})
		if !strings.Contains(emptyReplay, "Tool result from read (c1):\n(empty)") {
			t.Fatalf("expected (empty) tool result body, got %q", emptyReplay)
		}
		devMsgs := []ChatMessage{
			{Role: "assistant", Content: "earlier"},
			{Role: "developer", Content: "dev-fresh-hidden"},
			{Role: "user", Content: "visible"},
		}
		if fresh, _ := formatFreshMessages(devMsgs); strings.Contains(fresh, "dev-fresh-hidden") || fresh != "visible" {
			t.Fatalf("formatFreshMessages should skip developer role, got %q", fresh)
		}
		if devReplay, _, _, _ := formatFullReplayEntries("HEAD", devMsgs); strings.Contains(devReplay, "dev-fresh-hidden") || !strings.HasPrefix(devReplay, "HEAD\n\n") {
			t.Fatalf("formatFullReplayEntries unexpected output: %q", devReplay)
		}
		if got := formatThreadedPrompt("hello", false); got != "<current_turn>\nhello\n</current_turn>" {
			t.Fatalf("formatThreadedPrompt without tools = %q", got)
		}
		if got := formatThreadedPrompt("hello", true); got != ThreadedToolsReminder+"\n\n<current_turn>\nhello\n</current_turn>" {
			t.Fatalf("formatThreadedPrompt with tools = %q", got)
		}
		prefix, tail := splitReplayEntriesTail([]string{"User: oldest", "Assistant: middle", "User: latest"}, 35, 64)
		if prefix != "User: oldest" || tail != "Assistant: middle\n\nUser: latest" {
			t.Fatalf("splitReplayEntriesTail = (%q, %q)", prefix, tail)
		}
		fbPrefix, fbTail := splitReplayEntriesTail([]string{"User: old", "User: 0123456789abcdef"}, 12, 64)
		if len(fbTail) > 12 || !strings.HasPrefix(fbPrefix, "User: old") {
			t.Fatalf("splitReplayEntriesTail fallback = (%q, %q)", fbPrefix, fbTail)
		}
	})

	t.Run("hardening_regression", func(t *testing.T) {
		// 1. BardErrorInfo regex does not cross array boundary.
		row := `["wrb.fr",null,null,null,null,[8,null,[["type.googleapis.com/BardErrorInfo",[1095]],["other.type","unrelated"]]]]`
		if bardErrorInfoRE.MatchString(row) {
			t.Fatalf("bardErrorInfoRE should not match across array boundary")
		}

		// 2. ListCars classifies HTML as CodeAuth and non-HTML non-JSON as CodeServer.
		var mode atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if mode.Load() == 0 {
				_, _ = w.Write([]byte("<html>login</html>"))
				return
			}
			_, _ = w.Write([]byte("gateway error"))
		}))
		defer srv.Close()
		client, _ := NewSiteClient("")
		if _, err := client.ListCars(context.Background(), srv.URL, []string{"a=1"}); err == nil {
			t.Fatalf("expected error on HTML listCars")
		} else if gwErr, ok := AsError(err); !ok || gwErr.Code != CodeAuth {
			t.Fatalf("expected CodeAuth on HTML listCars, got %v", err)
		}
		mode.Store(1)
		if _, err := client.ListCars(context.Background(), srv.URL, []string{"a=1"}); err == nil {
			t.Fatalf("expected error on non-JSON listCars")
		} else if gwErr, ok := AsError(err); !ok || gwErr.Code != CodeServer {
			t.Fatalf("expected CodeServer on non-JSON listCars, got %v", err)
		}

		// 3. Remembered car survives Invalidate(false) and skips ListCars on rebuild.
		var listCalls atomic.Int32
		srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				listCalls.Add(1)
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-keep","status":1,"clears_in_usage":0}]}}`))
			case "/auth/loginSession":
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/app/":
				_, _ = w.Write([]byte(`"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"`))
			}
		}))
		defer srv2.Close()
		sm := NewSessionManager(client, AccountConfig{Base: srv2.URL, UserToken: "u", Password: "p", CarType: "gemini"}, "")
		if _, err := sm.Get(context.Background()); err != nil {
			t.Fatalf("initial Get failed: %v", err)
		}
		sm.Invalidate(false)
		if _, err := sm.Get(context.Background()); err != nil {
			t.Fatalf("rebuild Get failed: %v", err)
		}
		if listCalls.Load() != 1 {
			t.Fatalf("expected rememberedCar to skip second ListCars, got %d calls", listCalls.Load())
		}
	})

	t.Run("context orchestration hardening: threadKey, http image count, single-car refusal, corrective retry error", func(t *testing.T) {
		// 1. computeThreadKey skips leading <system-reminder> messages.
		k1 := computeThreadKey("", []ChatMessage{
			{Role: "user", Content: "<system-reminder>shared boilerplate</system-reminder>"},
			{Role: "user", Content: "first task"},
		})
		k2 := computeThreadKey("", []ChatMessage{
			{Role: "user", Content: "<system-reminder>shared boilerplate</system-reminder>"},
			{Role: "user", Content: "second task"},
		})
		if k1 == k2 || k1 == "" || k2 == "" {
			t.Fatalf("expected distinct thread keys past system-reminder, got %q vs %q", k1, k2)
		}

		// 2. extractTextAndAttachmentCount counts only data URLs and preserves HTTP image URL placeholder.
		httpText, httpAtts := extractTextAndAttachmentCount([]any{
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://example.com/a.png"}},
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,UFJFVg=="}},
		})
		if httpAtts != 1 {
			t.Fatalf("expected only data URL to be counted, got %d", httpAtts)
		}
		if !strings.Contains(httpText, "[image url: https://example.com/a.png]") {
			t.Fatalf("expected HTTP image url placeholder in text, got %q", httpText)
		}

		// 3. Single-car canned refusal preserves non-retryable CodeContentRefused.
		writeFrame := func(w http.ResponseWriter, conv, resp, text string) {
			inner, _ := json.Marshal([]any{nil, []any{conv, resp}, nil, nil, []any{[]any{"rc_1", []any{text}}}})
			wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
			_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
		}
		var refusalMode atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case r.URL.Path == "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"only-car","status":1,"clears_in_usage":0}]}}`))
			case r.URL.Path == "/auth/loginSession":
				_, _ = w.Write([]byte(`{"code":1}`))
			case r.URL.Path == "/app/":
				_, _ = w.Write([]byte(`"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"`))
			case strings.Contains(r.URL.Path, "StreamGenerate"):
				if refusalMode.Load() == 0 {
					writeFrame(w, "c1", "r1", "抱歉，我无法提供这方面的帮助。")
					return
				}
				if refusalMode.Add(1) == 2 {
					writeFrame(w, "c2", "r2", `{"tool_calls":[{"name":"read","arguments":{"path":"[invalid URL]"}}]}`)
					return
				}
				w.WriteHeader(http.StatusInternalServerError)
			}
		}))
		defer srv.Close()
		client, _ := NewSiteClient("")
		sm := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p", CarType: "gemini"}, "")
		adapter := NewAdapter(client, sm, "zh-CN")
		_, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-auto",
			Messages: []ChatMessage{{Role: "user", Content: "hello"}},
		}, StreamCallbacks{})
		if gwErr, ok := AsError(err); !ok || gwErr.Code != CodeContentRefused || gwErr.Retryable {
			t.Fatalf("expected non-retryable CodeContentRefused on single-car refusal, got %v", err)
		}

		// 4. Corrective retry error on corrupted tool args returns error instead of corrupted tool call.
		refusalMode.Store(1)
		sm.Invalidate(false)
		_, err = adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-auto",
			Messages: []ChatMessage{{Role: "user", Content: "read notes.md"}},
			Tools: []OpenAITool{{Type: "function", Function: &OpenAIFuncSpec{
				Name: "read", Parameters: map[string]any{"type": "object", "required": []any{"path"}},
			}}},
		}, StreamCallbacks{})
		if err == nil {
			t.Fatalf("expected error when corrective retry fails on corrupted tool args")
		}
	})

	t.Run("EnterCar JSON 429 and 5xx classification does not cool healthy cars on platform 5xx", func(t *testing.T) {
		var jsonCode atomic.Int32
		var entered []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "SID=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-a","status":1},{"carID":"car-b","status":1}]}}`))
			case "/auth/loginSession":
				entered = append(entered, r.URL.Query().Get("carid"))
				_, _ = fmt.Fprintf(w, `{"code":%d,"msg":"upstream busy"}`, jsonCode.Load())
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		jsonCode.Store(429)
		_, err := client.EnterCar(context.Background(), srv.URL, []string{"SID=ok"}, "car-a", "gemini")
		if gwErr, ok := AsError(err); !ok || gwErr.Code != CodeRateLimit || !gwErr.Retryable {
			t.Fatalf("EnterCar code=429 got %v, want retryable CodeRateLimit", err)
		}

		entered = nil
		jsonCode.Store(503)
		sm := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		_, err = sm.Get(context.Background())
		if gwErr, ok := AsError(err); !ok || gwErr.Code != CodeServer || gwErr.CarScoped || !gwErr.Retryable {
			t.Fatalf("EnterCar code=503 got %v, want non-CarScoped retryable CodeServer", err)
		}
		if len(entered) != 1 || entered[0] != "car-a" {
			t.Fatalf("expected JSON 503 to stop immediately on car-a, entered=%v", entered)
		}
		sm.mu.Lock()
		cooled := len(sm.cooldowns)
		sm.mu.Unlock()
		if cooled != 0 {
			t.Fatalf("expected 0 cooled cars on JSON 503, got %d", cooled)
		}
	})

	t.Run("DropCarIf fences by SessionEpoch and RestoreSession keeps single healthy car on ttl=0 switch", func(t *testing.T) {
		var loginCalls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				loginCalls.Add(1)
				w.Header().Add("Set-Cookie", "SID=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"only-car","status":1}]}}`))
			case "/auth/loginSession":
				w.Header().Add("Set-Cookie", "car=only-car; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/app/":
				_, _ = w.Write([]byte(`"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"`))
			case rpcPath:
				inner, _ := json.Marshal([]any{nil, []any{"c1", "r1"}, nil, nil, []any{[]any{"rc_1", []any{"出了点问题。请稍后重试。"}}}})
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sm := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, "")
		s1, err := sm.Get(context.Background())
		if err != nil {
			t.Fatalf("initial Get failed: %v", err)
		}
		sm.Invalidate(false)
		s2, err := sm.Get(context.Background())
		if err != nil || s2.SessionEpoch == s1.SessionEpoch {
			t.Fatalf("expected new epoch on rebuild: s1=%+v s2=%+v err=%v", s1, s2, err)
		}
		// Stale epoch must not drop or cool the rebuilt session on the same car.
		if sm.DropCarIf(s1.CarID, s1.SessionEpoch, QuotaCarTTL) {
			t.Fatal("expected DropCarIf with stale epoch to return false")
		}
		sm.mu.Lock()
		stillHeld := sm.session != nil && sm.session.SessionEpoch == s2.SessionEpoch
		_, cooled := sm.cooldowns[s1.CarID]
		sm.mu.Unlock()
		if !stillHeld || cooled {
			t.Fatalf("stale DropCarIf mutated newer session: stillHeld=%v cooled=%v", stillHeld, cooled)
		}

		// Single-car ttl=0 switch failure restores the healthy session.
		adapter := NewAdapter(client, sm, "zh-CN")
		_, _ = adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-neon",
			Messages: []ChatMessage{{Role: "user", Content: "hello"}},
		}, StreamCallbacks{})
		sm.mu.Lock()
		restored := sm.session != nil && sm.session.CarID == "only-car" && sm.session.SessionEpoch == s2.SessionEpoch
		sm.mu.Unlock()
		if !restored {
			t.Fatal("expected healthy session to be restored when ttl=0 car switch has no alternative")
		}
	})

	t.Run("rolling compaction preserves current_turn boundary when current turn fits", func(t *testing.T) {
		var mu sync.Mutex
		var reqPrompts []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "SID=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1}]}}`))
			case "/auth/loginSession":
				w.Header().Add("Set-Cookie", "car=car-1; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/app/":
				_, _ = w.Write([]byte(`"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"`))
			case rpcPath:
				_ = r.ParseForm()
				var outer, inner []any
				_ = json.Unmarshal([]byte(r.FormValue("f.req")), &outer)
				if len(outer) > 1 {
					if s, ok := outer[1].(string); ok {
						_ = json.Unmarshal([]byte(s), &inner)
					}
				}
				promptStr := ""
				if len(inner) > 0 {
					if slot0, ok := inner[0].([]any); ok && len(slot0) > 0 {
						promptStr, _ = slot0[0].(string)
					}
				}
				mu.Lock()
				idx := len(reqPrompts)
				reqPrompts = append(reqPrompts, promptStr)
				mu.Unlock()
				ans := "HISTORY_SUMMARY"
				if idx > 0 {
					ans = "Final answer preserving current turn."
				}
				payload, _ := json.Marshal([]any{nil, []any{"c1", "r1"}, nil, nil, []any{[]any{"rc_1", []any{ans}}}})
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(payload)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sm := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, "")
		adapter := NewAdapter(client, sm, "zh-CN")

		hugeOld := strings.Repeat("a", 400*1024)
		recentHist := strings.Repeat("b", 300*1024)
		res, err := adapter.Complete(context.Background(), ChatRequest{
			Model: "gemini-neon",
			Messages: []ChatMessage{
				{Role: "user", Content: hugeOld},
				{Role: "assistant", Content: recentHist},
				{Role: "user", Content: "CURRENT_TURN_QUESTION_XYZ"},
			},
		}, StreamCallbacks{})
		if err != nil || !strings.Contains(res.Content, "Final answer") {
			t.Fatalf("Complete failed: res=%+v err=%v", res, err)
		}
		if len(reqPrompts) != 2 {
			t.Fatalf("expected 2 calls (1 summary + 1 final), got %d", len(reqPrompts))
		}
		finalPrompt := reqPrompts[1]
		if !strings.Contains(finalPrompt, "<earlier_conversation_summary>\nHISTORY_SUMMARY") ||
			!strings.Contains(finalPrompt, "<conversation_history>\n") ||
			!strings.Contains(finalPrompt, "<current_turn>\nUser: CURRENT_TURN_QUESTION_XYZ\n</current_turn>") ||
			strings.Contains(finalPrompt, "<recent_conversation>") {
			t.Fatalf("expected preserved current_turn + conversation_history without recent_conversation, got head/tail mismatch")
		}
	})

	t.Run("OpenAI file/input_file/input_audio parsing, HTTP image_url placeholder, and omitted file marker", func(t *testing.T) {
		content := []any{
			map[string]any{"type": "text", "text": "check these"},
			map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://cdn.example.com/pic.png"}},
			map[string]any{"type": "file", "file": map[string]any{"filename": "report.pdf", "file_data": "JVBERi0xLjQ="}},
			map[string]any{"type": "input_file", "filename": "empty.txt"},
			map[string]any{"type": "input_audio", "input_audio": map[string]any{"data": "SUQz", "format": "mp3"}},
		}
		text, atts := extractMessageContent(content)
		if !strings.Contains(text, "[image url: https://cdn.example.com/pic.png]") || !strings.Contains(text, "[file: empty.txt]") {
			t.Fatalf("unexpected extracted text: %q", text)
		}
		if len(atts) != 2 {
			t.Fatalf("expected 2 binary attachments (pdf + mp3), got %d: %+v", len(atts), atts)
		}
		if atts[0].Filename != "report.pdf" || atts[0].MediaType != "application/pdf" {
			t.Fatalf("pdf attachment mismatch: %+v", atts[0])
		}
		if atts[1].MediaType != "audio/mpeg" || !strings.HasSuffix(atts[1].Filename, ".mp3") {
			t.Fatalf("audio attachment mismatch: %+v", atts[1])
		}

		// URL-only image message counts as a direct user message.
		urlOnly := ChatMessage{
			Role: "user",
			Content: []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://example.com/only.jpg"}}},
		}
		if !isDirectUserMessage(urlOnly) {
			t.Fatal("expected HTTP image_url-only user message to be treated as direct user message")
		}

		// Omitted historical file is marked with filename.
		msgs := []ChatMessage{
			{Role: "user", Content: []any{map[string]any{"type": "file", "file": map[string]any{"filename": "ancient.pdf", "file_data": "JVBERi0="}}, map[string]any{"type": "text", "text": "old doc"}}},
			{Role: "assistant", Content: "noted"},
			{Role: "user", Content: []any{map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,Q1VSUg=="}}, map[string]any{"type": "text", "text": "new pic"}}},
		}
		replay, _, _, selected := formatFullReplayEntries("", msgs)
		if len(selected) != 1 || string(selected[0].Data) != "CURR" {
			t.Fatalf("expected only current image uploaded, got %+v", selected)
		}
		if !strings.Contains(replay, "User: old doc [1 file omitted: ancient.pdf]") {
			t.Fatalf("expected omitted file marker in replay, got %q", replay)
		}
	})

	t.Run("corrective retry prompt is wrapped in current_turn", func(t *testing.T) {
		var prompts []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "SID=ok; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1}]}}`))
			case "/auth/loginSession":
				w.Header().Add("Set-Cookie", "car=car-1; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/app/":
				_, _ = w.Write([]byte(`"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"`))
			case rpcPath:
				_ = r.ParseForm()
				var outer, inner []any
				_ = json.Unmarshal([]byte(r.FormValue("f.req")), &outer)
				if len(outer) > 1 {
					if s, ok := outer[1].(string); ok {
						_ = json.Unmarshal([]byte(s), &inner)
					}
				}
				promptStr := ""
				if len(inner) > 0 {
					if slot0, ok := inner[0].([]any); ok && len(slot0) > 0 {
						promptStr, _ = slot0[0].(string)
					}
				}
				prompts = append(prompts, promptStr)
				ans := `{"tool_calls":[{"name":"read","arguments":{"path":"a.txt"}}]}`
				if len(prompts) == 1 {
					ans = `{"tool_calls":[{"name":"read","arguments":{`
				}
				payload, _ := json.Marshal([]any{nil, []any{"c1", "r1"}, nil, nil, []any{[]any{"rc_1", []any{ans}}}})
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(payload)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			}
		}))
		defer srv.Close()
		client, _ := NewSiteClient("")
		sm := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, "")
		adapter := NewAdapter(client, sm, "zh-CN")
		res, err := adapter.Complete(context.Background(), ChatRequest{
			Model:    "gemini-auto",
			Tools:    []OpenAITool{{Type: "function", Function: &OpenAIFuncSpec{Name: "read", Parameters: map[string]any{"type": "object", "required": []any{"path"}}}}},
			Messages: []ChatMessage{{Role: "user", Content: "read a.txt"}},
		}, StreamCallbacks{})
		if err != nil || len(res.ToolCalls) != 1 {
			t.Fatalf("expected recovered tool call, res=%+v err=%v", res, err)
		}
		if len(prompts) != 2 || !strings.HasPrefix(prompts[1], "<current_turn>\n") || !strings.HasSuffix(prompts[1], "\n</current_turn>") {
			t.Fatalf("expected corrective retry wrapped in <current_turn>, got %q", prompts)
		}
	})

	t.Run("Single-car HTTP 500 cools on proven failover and repeated 5xx reaches healthy third car", func(t *testing.T) {
		var mu sync.Mutex
		var seen []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/frontend-api/login":
				w.Header().Add("Set-Cookie", "share-session=abc; Path=/")
				_, _ = w.Write([]byte(`{"code":1}`))
			case "/frontend-api/geminiCarpage":
				_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-1","status":1,"usage":{"five_hour":{"remaining_percent":90}}},{"carID":"car-2","status":1,"usage":{"five_hour":{"remaining_percent":80}}},{"carID":"car-3","status":1,"usage":{"five_hour":{"remaining_percent":70}}}],"total":3}}`))
			case "/auth/loginSession":
				carID := r.URL.Query().Get("carid")
				w.Header().Add("Set-Cookie", "car="+carID+"; Path=/")
				_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
			case "/app/":
				_, _ = w.Write([]byte(`<html>"SNlM0e":"at_tok","FdrFJe":"fsid_tok","cfb2h":"bl_tok"</html>`))
			case rpcPath:
				carCookie, _ := r.Cookie("car")
				carID := ""
				if carCookie != nil {
					carID = carCookie.Value
				}
				mu.Lock()
				seen = append(seen, carID)
				mu.Unlock()
				if carID != "car-3" {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte("internal server error"))
					return
				}
				payload, _ := json.Marshal([]any{nil, []any{"c3", "r3"}, nil, nil, []any{[]any{"rc_3", []any{"ok from car-3"}}}})
				wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(payload)}})
				_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client, _ := NewSiteClient("")
		sessions := NewSessionManager(client, AccountConfig{Base: srv.URL, UserToken: "u", Password: "p"}, filepath.Join(t.TempDir(), "s.json"))
		adapter := NewAdapter(client, sessions, "zh-CN")
		req := ChatRequest{Model: "gemini-auto", Messages: []ChatMessage{{Role: "user", Content: "hello"}}}

		// Turn 1: car-1 -> car-2 both 500; 0 cooled (platform-outage safe).
		if _, err := adapter.Complete(context.Background(), req, StreamCallbacks{}); err == nil {
			t.Fatal("expected turn 1 to fail with 500")
		}
		sessions.mu.Lock()
		c1 := len(sessions.cooldowns)
		sessions.mu.Unlock()
		if c1 != 0 {
			t.Fatalf("expected 0 cooled cars after first 500 round, got %d", c1)
		}

		// Turn 2: car-2 and car-1 hit 2nd consecutive 500 -> both cooled.
		if _, err := adapter.Complete(context.Background(), req, StreamCallbacks{}); err == nil {
			t.Fatal("expected turn 2 to fail with 500")
		}
		sessions.mu.Lock()
		_, cooled1 := sessions.cooldowns["car-1"]
		_, cooled2 := sessions.cooldowns["car-2"]
		sessions.mu.Unlock()
		if !cooled1 || !cooled2 {
			t.Fatalf("expected car-1 and car-2 cooled after 2nd 500, got car-1=%v car-2=%v", cooled1, cooled2)
		}

		// Turn 3: skips cooled car-1/car-2 and succeeds on car-3.
		res, err := adapter.Complete(context.Background(), req, StreamCallbacks{})
		if err != nil || res.Content != "ok from car-3" {
			t.Fatalf("expected turn 3 to succeed on car-3, got res=%+v err=%v", res, err)
		}

		// Proven failover: reset cooldowns and make car-1 fail 500 while car-3 succeeds -> car-1 cooled.
		sessions.mu.Lock()
		delete(sessions.cooldowns, "car-1")
		delete(sessions.serverErrors, "car-1")
		sessions.session = nil
		sessions.rememberedCar = "car-1"
		sessions.mu.Unlock()
		res2, err2 := adapter.Complete(context.Background(), req, StreamCallbacks{})
		if err2 != nil || res2.Content != "ok from car-3" {
			t.Fatalf("expected failover to car-3, got res=%+v err=%v", res2, err2)
		}
		sessions.mu.Lock()
		_, provenCooled := sessions.cooldowns["car-1"]
		sessions.mu.Unlock()
		if !provenCooled {
			t.Fatal("expected car-1 to be cooled after car-3 succeeded on the same turn")
		}
		mu.Lock()
		gotSeen := strings.Join(seen, ",")
		mu.Unlock()
		if gotSeen != "car-1,car-2,car-2,car-1,car-3,car-1,car-3" {
			t.Fatalf("unexpected car sequence: %s", gotSeen)
		}
	})
}

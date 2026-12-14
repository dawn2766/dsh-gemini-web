package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
)

func newMockGeminiServer(t *testing.T, answer string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/frontend-api/login":
			w.Header().Add("Set-Cookie", "share-session=xyz; Path=/")
			_, _ = w.Write([]byte(`{"code":1}`))
		case "/frontend-api/geminiCarpage":
			_, _ = w.Write([]byte(`{"code":1,"data":{"list":[{"carID":"car-a","status":1,"usage":{"five_hour":{"remaining_percent":95}}}],"total":1}}`))
		case "/auth/loginSession":
			w.Header().Add("Set-Cookie", "car=car-a; Path=/")
			_, _ = w.Write([]byte(`{"code":1,"data":"/app"}`))
		case "/app/":
			_, _ = w.Write([]byte(`<html>"SNlM0e":"at1","FdrFJe":"fs1","cfb2h":"bl1"</html>`))
		case "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate":
			payload := []any{
				nil,
				[]any{"c1", "r1"},
				nil,
				nil,
				[]any{[]any{"rc1", []any{answer}}},
			}
			inner, _ := json.Marshal(payload)
			wrapper, _ := json.Marshal([]any{[]any{"wrb.fr", nil, string(inner)}})
			_, _ = fmt.Fprintf(w, ")]}'\n100\n%s\n", string(wrapper))
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestPluginLifecycleAndExecute(t *testing.T) {
	srv := newMockGeminiServer(t, "Hello from Gemini-Web plugin!")
	defer srv.Close()

	snapPath := filepath.Join(t.TempDir(), "snap.json")
	cfgYAML := fmt.Sprintf("base_url: %q\nuser_token: u1\npassword: p1\nsnapshot_path: %q\n", srv.URL, snapPath)

	var (
		mu       sync.Mutex
		emitted  []string
		closedCh = make(chan struct{})
	)
	rt := NewRuntime(func(method string, payload []byte) ([]byte, error) {
		switch method {
		case pluginabi.MethodHostStreamEmit:
			var req rpcStreamEmitRequest
			_ = json.Unmarshal(payload, &req)
			mu.Lock()
			emitted = append(emitted, string(req.Payload))
			mu.Unlock()
		case pluginabi.MethodHostStreamClose:
			close(closedCh)
		}
		return []byte(`{"ok":true}`), nil
	})

	regReq, _ := json.Marshal(rpcLifecycleRequest{ConfigYAML: []byte(cfgYAML), SchemaVersion: pluginabi.SchemaVersion})
	regRaw := rt.HandleMethod(pluginabi.MethodPluginRegister, regReq)
	var env pluginabi.Envelope
	if err := json.Unmarshal(regRaw, &env); err != nil || !env.OK {
		t.Fatalf("register failed: %s", string(regRaw))
	}

	modRaw := rt.HandleMethod(pluginabi.MethodModelStatic, nil)
	if !strings.Contains(string(modRaw), "gemini-neon") || !strings.Contains(string(modRaw), "gemini-auto") {
		t.Fatalf("unexpected model.static: %s", string(modRaw))
	}

	execPayload := `{"model":"gemini-auto","messages":[{"role":"user","content":"hi"}]}`
	execReq, _ := json.Marshal(map[string]any{"Model": "gemini-auto", "Payload": []byte(execPayload)})
	execRaw := rt.HandleMethod(pluginabi.MethodExecutorExecute, execReq)
	if err := json.Unmarshal(execRaw, &env); err != nil || !env.OK {
		t.Fatalf("execute failed: %s", string(execRaw))
	}
	var execResp struct {
		Payload []byte `json:"Payload"`
	}
	_ = json.Unmarshal(env.Result, &execResp)
	if !strings.Contains(string(execResp.Payload), "Hello from Gemini-Web plugin!") {
		t.Fatalf("unexpected execute payload: %s", string(execResp.Payload))
	}
	var parsed struct {
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
			TotalTokens      int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(execResp.Payload, &parsed); err != nil {
		t.Fatalf("unmarshal execute payload: %v", err)
	}
	if parsed.Usage.PromptTokens <= 0 || parsed.Usage.CompletionTokens <= 0 || parsed.Usage.TotalTokens != parsed.Usage.PromptTokens+parsed.Usage.CompletionTokens {
		t.Fatalf("unexpected estimated usage: %+v", parsed.Usage)
	}

	streamReq, _ := json.Marshal(map[string]any{
		"Model":     "gemini-auto",
		"Stream":    true,
		"stream_id": "s1",
		"Payload":   []byte(execPayload),
	})
	streamRaw := rt.HandleMethod(pluginabi.MethodExecutorExecuteStream, streamReq)
	if err := json.Unmarshal(streamRaw, &env); err != nil || !env.OK {
		t.Fatalf("execute_stream failed: %s", string(streamRaw))
	}
	select {
	case <-closedCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for async stream close")
	}
	mu.Lock()
	joined := strings.Join(emitted, "")
	mu.Unlock()
	if !strings.Contains(joined, "Hello from Gemini-Web plugin!") || !strings.Contains(joined, "\"usage\":{") || !strings.Contains(joined, "data: [DONE]") {
		t.Fatalf("unexpected stream output: %s", joined)
	}

	ctRaw := rt.HandleMethod(pluginabi.MethodExecutorCountTokens, nil)
	if err := json.Unmarshal(ctRaw, &env); err != nil || env.OK || env.Error == nil || env.Error.Code != pluginabi.ErrorCodeNotImplemented {
		t.Fatalf("unexpected count_tokens response: %s", string(ctRaw))
	}
}

func TestModelRouteClaimsGeminiWebModels(t *testing.T) {
	rt := NewRuntime(nil)
	route := func(model string) pluginapi.ModelRouteResponse {
		t.Helper()
		req, _ := json.Marshal(pluginapi.ModelRouteRequest{RequestedModel: model})
		var env pluginabi.Envelope
		if err := json.Unmarshal(rt.HandleMethod(pluginabi.MethodModelRoute, req), &env); err != nil || !env.OK {
			t.Fatalf("model.route %q: env=%+v err=%v", model, env, err)
		}
		var resp pluginapi.ModelRouteResponse
		_ = json.Unmarshal(env.Result, &resp)
		return resp
	}
	for _, m := range []string{"gemini-neon", "gemini-hydrogen(high)", "Gemini-Auto"} {
		if resp := route(m); !resp.Handled || resp.TargetKind != pluginapi.ModelRouteTargetSelf {
			t.Errorf("%s should route to self, got %+v", m, resp)
		}
	}
	for _, m := range []string{"gpt-6-luna", "gemini-3-flash", ""} {
		if resp := route(m); resp.Handled {
			t.Errorf("%s should not be handled, got %+v", m, resp)
		}
	}
	if !NewRuntime(nil).Registration().Capabilities.ModelRouter {
		t.Error("registration must advertise model_router")
	}
}

func TestDecodeChatRequestSplitsModelLevelSuffix(t *testing.T) {
	req, err := decodeChatRequest(rpcExecutorRequest{
		ExecutorRequest: pluginapi.ExecutorRequest{
			Model:   "gemini-hydrogen(high)",
			Payload: []byte(`{"model":"gemini-hydrogen(high)","messages":[{"role":"user","content":"hi"}]}`),
		},
	})
	if err != nil {
		t.Fatalf("decodeChatRequest error: %v", err)
	}
	if req.Model != "gemini-hydrogen" || req.ReasoningEffort != "high" {
		t.Fatalf("got model=%q effort=%q, want gemini-hydrogen / high", req.Model, req.ReasoningEffort)
	}
}

func TestLifecycleRejectsMalformedJSONAndMapsCanceled(t *testing.T) {
	rt := NewRuntime(nil)
	var env pluginabi.Envelope
	if err := json.Unmarshal(rt.HandleMethod(pluginabi.MethodPluginRegister, []byte(`{bad-json`)), &env); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if env.OK || env.Error == nil || env.Error.HTTPStatus != http.StatusBadRequest {
		t.Fatalf("expected 400 error on malformed register JSON, got %+v", env)
	}
	detail := mapGeminiABIError(context.Canceled)
	if detail.HTTPStatus != 499 || detail.Retryable {
		t.Fatalf("unexpected canceled mapping: %+v", detail)
	}
}

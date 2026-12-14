package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/dawn2766/dsh-gemini-web/cliproxyapi-plugin/internal/geminiweb"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginabi"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/pluginapi"
	"gopkg.in/yaml.v3"
)

const (
	pluginID     = "gemini-web"
	pluginName   = "Gemini-Web"
	pluginAuthor = "dawn2766"
	pluginRepo   = "https://github.com/dawn2766/dsh-gemini-web"
	pluginLogo   = "https://raw.githubusercontent.com/dawn2766/dsh-gemini-web/main/icon.svg"
)

var pluginVersion = "0.1.30"

// PluginConfig is unmarshaled from plugins.configs.gemini-web in CLIProxyAPI config.yaml.
type PluginConfig struct {
	Enabled      bool   `yaml:"enabled"`
	Priority     int    `yaml:"priority"`
	BaseURL      string `yaml:"base_url"`
	UserToken    string `yaml:"user_token"`
	Password     string `yaml:"password"`
	CarType      string `yaml:"car_type"`
	Language     string `yaml:"language"`
	ProxyURL     string `yaml:"proxy_url"`
	SnapshotPath string `yaml:"snapshot_path"`
}

type rpcLifecycleRequest struct {
	ConfigYAML    []byte `json:"config_yaml"`
	SchemaVersion uint32 `json:"schema_version"`
}

type rpcRegistration struct {
	SchemaVersion uint32             `json:"schema_version"`
	Metadata      pluginapi.Metadata `json:"metadata"`
	Capabilities  rpcCapabilities    `json:"capabilities"`
}

type rpcCapabilities struct {
	ModelRegistrar        bool                         `json:"model_registrar"`
	ModelProvider         bool                         `json:"model_provider"`
	ModelRouter           bool                         `json:"model_router"`
	Executor              bool                         `json:"executor"`
	ExecutorModelScope    pluginapi.ExecutorModelScope `json:"executor_model_scope"`
	ExecutorInputFormats  []string                     `json:"executor_input_formats,omitempty"`
	ExecutorOutputFormats []string                     `json:"executor_output_formats,omitempty"`
}

type rpcIdentifierResponse struct {
	Identifier string `json:"identifier"`
}

type rpcExecutorRequest struct {
	pluginapi.ExecutorRequest
	StreamID       string `json:"stream_id,omitempty"`
	HostCallbackID string `json:"host_callback_id,omitempty"`
}

type rpcExecutorStreamResponse struct {
	Headers http.Header                     `json:"headers,omitempty"`
	Chunks  []pluginapi.ExecutorStreamChunk `json:"chunks,omitempty"`
}

type rpcStreamEmitRequest struct {
	StreamID    string           `json:"stream_id"`
	Payload     []byte           `json:"payload,omitempty"`
	Error       string           `json:"error,omitempty"`
	ErrorDetail *pluginabi.Error `json:"error_detail,omitempty"`
}

type rpcStreamCloseRequest struct {
	StreamID    string           `json:"stream_id"`
	Error       string           `json:"error,omitempty"`
	ErrorDetail *pluginabi.Error `json:"error_detail,omitempty"`
}

// HostCaller abstracts host callback invocation so unit tests can mock host.stream.*.
type HostCaller func(method string, payload []byte) ([]byte, error)

// Runtime holds the live configured Gemini-Web adapter for this plugin instance.
type Runtime struct {
	lifecycleMu sync.Mutex
	mu          sync.RWMutex
	cfg         PluginConfig
	client      *geminiweb.SiteClient
	adapter     *geminiweb.Adapter
	hostCaller  HostCaller
	baseCtx     context.Context
	baseCancel  context.CancelFunc
	stopped     bool
	wg          sync.WaitGroup
}

// NewRuntime constructs a Runtime with a host callback function.
func NewRuntime(caller HostCaller) *Runtime {
	ctx, cancel := context.WithCancel(context.Background())
	return &Runtime{hostCaller: caller, baseCtx: ctx, baseCancel: cancel}
}

// acquireRequest registers an active request on wg while holding r.mu.RLock so
// Shutdown cannot race wg.Wait() against wg.Add(1).
func (r *Runtime) acquireRequest() (context.Context, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.stopped {
		return nil, false
	}
	ctx := r.baseCtx
	if ctx == nil {
		ctx = context.Background()
	}
	r.wg.Add(1)
	return ctx, true
}

// Shutdown cancels all in-flight async streams and waits for them to finish.
func (r *Runtime) Shutdown() {
	r.lifecycleMu.Lock()
	defer r.lifecycleMu.Unlock()
	r.mu.Lock()
	r.stopped = true
	cancel := r.baseCancel
	oldClient := r.client
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.wg.Wait()
	if oldClient != nil {
		oldClient.CloseIdleConnections()
	}
}

func defaultSnapshotPath() string {
	dir, err := os.UserCacheDir()
	if err != nil || dir == "" {
		dir = os.TempDir()
	}
	return filepath.Join(dir, "cliproxyapi-gemini-web", "session.json")
}

// Configure parses YAML config (with env fallbacks) and initializes the Gemini-Web adapter.
func (r *Runtime) Configure(configYAML []byte) error {
	r.lifecycleMu.Lock()
	defer r.lifecycleMu.Unlock()
	var cfg PluginConfig
	if len(configYAML) > 0 {
		if err := yaml.Unmarshal(configYAML, &cfg); err != nil {
			return fmt.Errorf("parse gemini-web config: %w", err)
		}
	}
	if strings.TrimSpace(cfg.BaseURL) == "" {
		cfg.BaseURL = os.Getenv("GEMINI_WEB_BASE_URL")
	}
	if strings.TrimSpace(cfg.UserToken) == "" {
		cfg.UserToken = os.Getenv("GEMINI_WEB_USER_TOKEN")
	}
	if strings.TrimSpace(cfg.Password) == "" {
		cfg.Password = os.Getenv("GEMINI_WEB_PASSWORD")
	}
	if strings.TrimSpace(cfg.ProxyURL) == "" {
		cfg.ProxyURL = os.Getenv("GEMINI_WEB_PROXY_URL")
	}
	if strings.TrimSpace(cfg.CarType) == "" {
		cfg.CarType = "gemini"
	}
	if strings.TrimSpace(cfg.Language) == "" {
		cfg.Language = "zh-CN"
	}
	if strings.TrimSpace(cfg.SnapshotPath) == "" {
		cfg.SnapshotPath = defaultSnapshotPath()
	}

	client, err := geminiweb.NewSiteClient(cfg.ProxyURL)
	if err != nil {
		return err
	}
	sessions := geminiweb.NewSessionManager(client, geminiweb.AccountConfig{
		Base:      cfg.BaseURL,
		UserToken: cfg.UserToken,
		Password:  cfg.Password,
		CarType:   cfg.CarType,
		ProxyURL:  cfg.ProxyURL,
	}, cfg.SnapshotPath)
	adapter := geminiweb.NewAdapter(client, sessions, cfg.Language)

	r.mu.Lock()
	oldClient := r.client
	r.cfg = cfg
	r.client = client
	r.adapter = adapter
	if r.stopped || r.baseCtx == nil || r.baseCtx.Err() != nil {
		r.baseCtx, r.baseCancel = context.WithCancel(context.Background())
		r.stopped = false
	}
	r.mu.Unlock()
	if oldClient != nil {
		oldClient.CloseIdleConnections()
	}
	return nil
}

func (r *Runtime) getAdapter() *geminiweb.Adapter {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.adapter
}

// Registration returns the CLIProxyAPI plugin registration metadata and capabilities.
func (r *Runtime) Registration() rpcRegistration {
	return rpcRegistration{
		SchemaVersion: pluginabi.SchemaVersion,
		Metadata: pluginapi.Metadata{
			Name:             pluginName,
			Version:          pluginVersion,
			Author:           pluginAuthor,
			GitHubRepository: pluginRepo,
			Logo:             pluginLogo,
			ConfigFields: []pluginapi.ConfigField{
				{Name: "base_url", Type: pluginapi.ConfigFieldTypeString, Description: "Gemini-Web site base URL (e.g. https://your-site.example.com)."},
				{Name: "user_token", Type: pluginapi.ConfigFieldTypeString, Description: "Site login username / userToken."},
				{Name: "password", Type: pluginapi.ConfigFieldTypeString, Description: "Site login password."},
				{Name: "car_type", Type: pluginapi.ConfigFieldTypeString, Default: "gemini", Description: "Site car family (default: gemini)."},
				{Name: "language", Type: pluginapi.ConfigFieldTypeString, Default: "zh-CN", Description: "Locale passed to StreamGenerate (default: zh-CN)."},
				{Name: "proxy_url", Type: pluginapi.ConfigFieldTypeString, Description: "Optional HTTP/SOCKS proxy URL for upstream requests."},
				{Name: "snapshot_path", Type: pluginapi.ConfigFieldTypeString, Description: "Optional path to persist session cookies across restarts."},
			},
		},
		Capabilities: rpcCapabilities{
			ModelRegistrar:        true,
			ModelProvider:         true,
			ModelRouter:           true,
			Executor:              true,
			ExecutorModelScope:    pluginapi.ExecutorModelScopeStatic,
			ExecutorInputFormats:  []string{"chat-completions"},
			ExecutorOutputFormats: []string{"chat-completions"},
		},
	}
}

// Models returns the static Gemini-Web model catalog.
func Models() []pluginapi.ModelInfo {
	thinking := &pluginapi.ThinkingSupport{
		ZeroAllowed:    true,
		DynamicAllowed: true,
		Levels:         []string{"low", "medium", "high"},
	}
	return []pluginapi.ModelInfo{
		{
			ID:                         "gemini-auto",
			Object:                     "model",
			OwnedBy:                    pluginID,
			Type:                       "gemini",
			DisplayName:                "Gemini Auto",
			Description:                "Automatic model choice on Gemini-Web.",
			InputTokenLimit:            geminiweb.DefaultContextWindow,
			OutputTokenLimit:           geminiweb.DefaultMaxTokens,
			ContextLength:              geminiweb.DefaultContextWindow,
			MaxCompletionTokens:        geminiweb.DefaultMaxTokens,
			SupportedGenerationMethods: []string{"chat"},
			SupportedInputModalities:   []string{"text", "image"},
			SupportedOutputModalities:  []string{"text"},
		},
		{
			ID:                         "gemini-hydrogen",
			Object:                     "model",
			OwnedBy:                    pluginID,
			Type:                       "gemini",
			DisplayName:                "Gemini Hydrogen",
			Description:                "Faster answers, lighter reasoning on Gemini-Web.",
			InputTokenLimit:            geminiweb.DefaultContextWindow,
			OutputTokenLimit:           geminiweb.DefaultMaxTokens,
			ContextLength:              geminiweb.DefaultContextWindow,
			MaxCompletionTokens:        geminiweb.DefaultMaxTokens,
			SupportedGenerationMethods: []string{"chat"},
			SupportedInputModalities:   []string{"text", "image"},
			SupportedOutputModalities:  []string{"text"},
			Thinking:                   thinking,
		},
		{
			ID:                         "gemini-neon",
			Object:                     "model",
			OwnedBy:                    pluginID,
			Type:                       "gemini",
			DisplayName:                "Gemini Neon",
			Description:                "Deeper reasoning on harder questions on Gemini-Web.",
			InputTokenLimit:            geminiweb.DefaultContextWindow,
			OutputTokenLimit:           geminiweb.DefaultMaxTokens,
			ContextLength:              geminiweb.DefaultContextWindow,
			MaxCompletionTokens:        geminiweb.DefaultMaxTokens,
			SupportedGenerationMethods: []string{"chat"},
			SupportedInputModalities:   []string{"text", "image"},
			SupportedOutputModalities:  []string{"text"},
			Thinking:                   thinking,
		},
	}
}

// handleModelRoute claims requests for the Gemini-Web models and sends them to
// this plugin's executor before CPA's auth selection. The site login lives in
// the plugin config, so there is no CPA auth record to pick; without this route
// CPA fails with auth_not_found unless a placeholder auth file exists.
func handleModelRoute(request []byte) []byte {
	var req pluginapi.ModelRouteRequest
	if err := json.Unmarshal(request, &req); err != nil {
		return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
	}
	if !isGeminiWebModel(req.RequestedModel) {
		return okEnvelope(pluginapi.ModelRouteResponse{Handled: false})
	}
	return okEnvelope(pluginapi.ModelRouteResponse{
		Handled:    true,
		TargetKind: pluginapi.ModelRouteTargetSelf,
		Reason:     "gemini_web_model",
	})
}

// splitModelLevel separates an optional "(level)" thinking suffix from a model id.
func splitModelLevel(model string) (string, string) {
	name := strings.TrimSpace(model)
	if i := strings.Index(name, "("); i > 0 && strings.HasSuffix(name, ")") {
		return strings.TrimSpace(name[:i]), strings.TrimSpace(name[i+1 : len(name)-1])
	}
	return name, ""
}

// isGeminiWebModel reports whether model (optionally with a "(level)" thinking
// suffix) is one of the models served by this plugin.
func isGeminiWebModel(model string) bool {
	name, _ := splitModelLevel(model)
	switch strings.ToLower(name) {
	case "gemini-auto", "gemini-hydrogen", "gemini-neon":
		return true
	default:
		return false
	}
}

// HandleMethod dispatches one CLIProxyAPI C ABI RPC call.
func (r *Runtime) HandleMethod(method string, request []byte) []byte {
	switch method {
	case pluginabi.MethodPluginRegister, pluginabi.MethodPluginReconfigure:
		var req rpcLifecycleRequest
		if len(request) > 0 {
			if err := json.Unmarshal(request, &req); err != nil {
				return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
			}
		}
		if err := r.Configure(req.ConfigYAML); err != nil {
			return abiErrorEnvelope("config_error", err.Error(), http.StatusInternalServerError, false)
		}
		return okEnvelope(r.Registration())

	case pluginabi.MethodPluginQuiesce, pluginabi.MethodPluginShutdown:
		r.Shutdown()
		return okEnvelope(map[string]any{})

	case pluginabi.MethodModelRegister:
		return okEnvelope(pluginapi.ModelRegistrationResponse{
			Provider: pluginID,
			Models:   Models(),
		})

	case pluginabi.MethodModelStatic, pluginabi.MethodModelForAuth:
		return okEnvelope(pluginapi.ModelResponse{
			Provider: pluginID,
			Models:   Models(),
		})

	case pluginabi.MethodModelRoute:
		return handleModelRoute(request)

	case pluginabi.MethodExecutorIdentifier:
		return okEnvelope(rpcIdentifierResponse{Identifier: pluginID})

	case pluginabi.MethodExecutorExecute:
		return r.handleExecute(request)

	case pluginabi.MethodExecutorExecuteStream:
		return r.handleExecuteStream(request)

	case pluginabi.MethodExecutorCountTokens:
		return abiErrorEnvelope(pluginabi.ErrorCodeNotImplemented, "count_tokens is not supported by gemini-web", http.StatusNotImplemented, false)

	default:
		return abiErrorEnvelope("unknown_method", "unknown method: "+method, http.StatusNotImplemented, false)
	}
}

func decodeChatRequest(rpcReq rpcExecutorRequest) (geminiweb.ChatRequest, error) {
	raw := rpcReq.Payload
	if len(raw) == 0 {
		raw = rpcReq.OriginalRequest
	}
	var chatReq geminiweb.ChatRequest
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &chatReq); err != nil {
			return geminiweb.ChatRequest{}, fmt.Errorf("decode chat completions request: %w", err)
		}
	}
	if strings.TrimSpace(rpcReq.Model) != "" {
		chatReq.Model = strings.TrimSpace(rpcReq.Model)
	}
	baseModel, suffixLevel := splitModelLevel(chatReq.Model)
	chatReq.Model = baseModel
	if suffixLevel != "" && strings.TrimSpace(chatReq.ReasoningEffort) == "" {
		chatReq.ReasoningEffort = suffixLevel
	}
	if chatReq.Model == "" {
		chatReq.Model = "gemini-auto"
	}
	return chatReq, nil
}

func (r *Runtime) handleExecute(request []byte) []byte {
	var rpcReq rpcExecutorRequest
	if err := json.Unmarshal(request, &rpcReq); err != nil {
		return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
	}
	adapter := r.getAdapter()
	if adapter == nil {
		return abiErrorEnvelope("not_configured", "gemini-web plugin is not configured", http.StatusInternalServerError, false)
	}
	chatReq, err := decodeChatRequest(rpcReq)
	if err != nil {
		return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
	}

	baseCtx, ok := r.acquireRequest()
	if !ok {
		return abiErrorEnvelope("shutting_down", "gemini-web plugin is shutting down", http.StatusServiceUnavailable, true)
	}
	defer r.wg.Done()
	ctx, cancel := context.WithTimeout(baseCtx, 10*time.Minute)
	defer cancel()

	res, err := adapter.Complete(ctx, chatReq, geminiweb.StreamCallbacks{})
	if err != nil {
		return mapGeminiErrorEnvelope(err)
	}
	payload, err := marshalChatCompletion(res)
	if err != nil {
		return abiErrorEnvelope("marshal_error", err.Error(), http.StatusInternalServerError, false)
	}
	return okEnvelope(pluginapi.ExecutorResponse{
		Payload: payload,
		Headers: http.Header{"Content-Type": []string{"application/json; charset=utf-8"}},
	})
}

func (r *Runtime) handleExecuteStream(request []byte) []byte {
	var rpcReq rpcExecutorRequest
	if err := json.Unmarshal(request, &rpcReq); err != nil {
		return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
	}
	adapter := r.getAdapter()
	if adapter == nil {
		return abiErrorEnvelope("not_configured", "gemini-web plugin is not configured", http.StatusInternalServerError, false)
	}
	chatReq, err := decodeChatRequest(rpcReq)
	if err != nil {
		return abiErrorEnvelope(pluginabi.ErrorCodeRequestScoped, err.Error(), http.StatusBadRequest, false)
	}

	// When StreamID and hostCaller are present, stream asynchronously via host.stream.emit/close.
	if rpcReq.StreamID != "" && r.hostCaller != nil {
		baseCtx, ok := r.acquireRequest()
		if !ok {
			return abiErrorEnvelope("shutting_down", "gemini-web plugin is shutting down", http.StatusServiceUnavailable, true)
		}
		go r.runAsyncStream(baseCtx, rpcReq.StreamID, adapter, chatReq)
		return okEnvelope(rpcExecutorStreamResponse{
			Headers: http.Header{"Content-Type": []string{"text/event-stream; charset=utf-8"}},
		})
	}

	// Fallback synchronous chunked response if host did not supply a StreamID.
	baseCtx, ok := r.acquireRequest()
	if !ok {
		return abiErrorEnvelope("shutting_down", "gemini-web plugin is shutting down", http.StatusServiceUnavailable, true)
	}
	defer r.wg.Done()
	ctx, cancel := context.WithTimeout(baseCtx, 10*time.Minute)
	defer cancel()
	var chunks []pluginapi.ExecutorStreamChunk
	streamID := fmt.Sprintf("chatcmpl-%d", time.Now().UnixNano())
	streamModel := strings.TrimSpace(chatReq.Model)
	if streamModel == "" {
		streamModel = "gemini-auto"
	}
	created := time.Now().Unix()
	roleSent := false

	res, err := adapter.Complete(ctx, chatReq, geminiweb.StreamCallbacks{
		OnReasoning: func(delta string) {
			chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseChunk(streamID, streamModel, created, !roleSent, delta, "", nil, "")})
			roleSent = true
		},
		OnContent: func(delta string) {
			chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseChunk(streamID, streamModel, created, !roleSent, "", delta, nil, "")})
			roleSent = true
		},
	})
	if err != nil {
		return mapGeminiErrorEnvelope(err)
	}
	if len(res.ToolCalls) > 0 {
		chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseChunk(streamID, res.Model, created, !roleSent, "", "", res.ToolCalls, "")})
		chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseChunk(streamID, res.Model, created, false, "", "", nil, "tool_calls")})
	} else {
		chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseChunk(streamID, res.Model, created, !roleSent, "", "", nil, "stop")})
	}
	chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: sseUsageChunk(streamID, res.Model, created, res.Usage)})
	chunks = append(chunks, pluginapi.ExecutorStreamChunk{Payload: []byte("data: [DONE]\n\n")})
	return okEnvelope(rpcExecutorStreamResponse{
		Headers: http.Header{"Content-Type": []string{"text/event-stream; charset=utf-8"}},
		Chunks:  chunks,
	})
}

func (r *Runtime) runAsyncStream(baseCtx context.Context, streamID string, adapter *geminiweb.Adapter, chatReq geminiweb.ChatRequest) {
	defer r.wg.Done()
	ctx, cancel := context.WithTimeout(baseCtx, 10*time.Minute)
	defer cancel()

	completionID := fmt.Sprintf("chatcmpl-%d", time.Now().UnixNano())
	streamModel := strings.TrimSpace(chatReq.Model)
	if streamModel == "" {
		streamModel = "gemini-auto"
	}
	created := time.Now().Unix()
	roleSent := false
	emitFailed := false

	emit := func(payload []byte) {
		if emitFailed {
			return
		}
		reqBytes, err := json.Marshal(rpcStreamEmitRequest{
			StreamID: streamID,
			Payload:  payload,
		})
		if err != nil {
			return
		}
		if _, err := r.hostCaller(pluginabi.MethodHostStreamEmit, reqBytes); err != nil {
			emitFailed = true
			cancel()
		}
	}

	closeStream := func(err error) {
		closeReq := rpcStreamCloseRequest{StreamID: streamID}
		if err != nil {
			detail := mapGeminiABIError(err)
			closeReq.Error = detail.Message
			closeReq.ErrorDetail = detail
		}
		reqBytes, mErr := json.Marshal(closeReq)
		if mErr != nil {
			return
		}
		_, _ = r.hostCaller(pluginabi.MethodHostStreamClose, reqBytes)
	}
	defer func() {
		if rec := recover(); rec != nil {
			closeStream(&geminiweb.Error{Code: geminiweb.CodeServer, Message: fmt.Sprintf("stream panic: %v", rec)})
		}
	}()

	res, err := adapter.Complete(ctx, chatReq, geminiweb.StreamCallbacks{
		OnReasoning: func(delta string) {
			emit(sseChunk(completionID, streamModel, created, !roleSent, delta, "", nil, ""))
			roleSent = true
		},
		OnContent: func(delta string) {
			emit(sseChunk(completionID, streamModel, created, !roleSent, "", delta, nil, ""))
			roleSent = true
		},
	})
	if err != nil {
		closeStream(err)
		return
	}

	if len(res.ToolCalls) > 0 {
		emit(sseChunk(completionID, res.Model, created, !roleSent, "", "", res.ToolCalls, ""))
		emit(sseChunk(completionID, res.Model, created, false, "", "", nil, "tool_calls"))
	} else {
		emit(sseChunk(completionID, res.Model, created, !roleSent, "", "", nil, "stop"))
	}
	emit(sseUsageChunk(completionID, res.Model, created, res.Usage))
	emit([]byte("data: [DONE]\n\n"))
	closeStream(nil)
}

func marshalChatCompletion(res *geminiweb.ChatResult) ([]byte, error) {
	finishReason := "stop"
	msg := map[string]any{
		"role": "assistant",
	}
	if res.Reasoning != "" {
		msg["reasoning_content"] = res.Reasoning
	}
	if len(res.ToolCalls) > 0 {
		finishReason = "tool_calls"
		msg["content"] = nil
		msg["tool_calls"] = res.ToolCalls
	} else {
		msg["content"] = res.Content
	}
	resp := map[string]any{
		"id":      res.ID,
		"object":  "chat.completion",
		"created": res.Created,
		"model":   res.Model,
		"choices": []map[string]any{
			{
				"index":         0,
				"message":       msg,
				"finish_reason": finishReason,
			},
		},
		"usage": usageMap(res.Usage),
	}
	return json.Marshal(resp)
}

func usageMap(u geminiweb.ChatUsage) map[string]any {
	m := map[string]any{
		"prompt_tokens":     u.PromptTokens,
		"completion_tokens": u.CompletionTokens,
		"total_tokens":      u.TotalTokens,
	}
	if u.CachedTokens > 0 {
		m["prompt_tokens_details"] = map[string]int{"cached_tokens": u.CachedTokens}
	}
	if u.ReasoningTokens > 0 {
		m["completion_tokens_details"] = map[string]int{"reasoning_tokens": u.ReasoningTokens}
	}
	return m
}

func sseUsageChunk(id, model string, created int64, u geminiweb.ChatUsage) []byte {
	chunk := map[string]any{
		"id":      id,
		"object":  "chat.completion.chunk",
		"created": created,
		"model":   model,
		"choices": []map[string]any{},
		"usage":   usageMap(u),
	}
	raw, _ := json.Marshal(chunk)
	return []byte("data: " + string(raw) + "\n\n")
}

func sseChunk(id, model string, created int64, includeRole bool, reasoning, content string, toolCalls []geminiweb.ChatToolCall, finishReason string) []byte {
	delta := map[string]any{}
	if includeRole {
		delta["role"] = "assistant"
	}
	if reasoning != "" {
		delta["reasoning_content"] = reasoning
	}
	if content != "" {
		delta["content"] = content
	}
	if len(toolCalls) > 0 {
		indexed := make([]map[string]any, 0, len(toolCalls))
		for i, tc := range toolCalls {
			indexed = append(indexed, map[string]any{
				"index": i,
				"id":    tc.ID,
				"type":  tc.Type,
				"function": map[string]string{
					"name":      tc.Function.Name,
					"arguments": tc.Function.Arguments,
				},
			})
		}
		delta["tool_calls"] = indexed
	}
	var fr any
	if finishReason != "" {
		fr = finishReason
	}
	chunk := map[string]any{
		"id":      id,
		"object":  "chat.completion.chunk",
		"created": created,
		"model":   model,
		"choices": []map[string]any{
			{
				"index":         0,
				"delta":         delta,
				"finish_reason": fr,
			},
		},
	}
	raw, _ := json.Marshal(chunk)
	return []byte("data: " + string(raw) + "\n\n")
}

func mapGeminiABIError(err error) *pluginabi.Error {
	if errors.Is(err, context.Canceled) {
		return &pluginabi.Error{
			Code:       "canceled",
			Message:    err.Error(),
			Retryable:  false,
			HTTPStatus: 499,
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &pluginabi.Error{
			Code:       pluginabi.ErrorCodeTransientTransport,
			Message:    err.Error(),
			Retryable:  true,
			HTTPStatus: http.StatusGatewayTimeout,
		}
	}
	status := geminiweb.HTTPStatusFor(err)
	gwErr, ok := geminiweb.AsError(err)
	if !ok {
		return &pluginabi.Error{Code: "gemini_web_error", Message: err.Error(), HTTPStatus: status}
	}
	code := string(gwErr.Code)
	switch gwErr.Code {
	case geminiweb.CodeContextWindowExceeded, geminiweb.CodeContentRefused:
		code = pluginabi.ErrorCodeRequestScoped
	case geminiweb.CodeRateLimit:
		code = pluginabi.ErrorCodeTransientRateLimit
	case geminiweb.CodeTransport, geminiweb.CodeTimeout:
		code = pluginabi.ErrorCodeTransientTransport
	}
	return &pluginabi.Error{
		Code:       code,
		Message:    gwErr.Error(),
		Retryable:  gwErr.Retryable,
		HTTPStatus: status,
	}
}

func mapGeminiErrorEnvelope(err error) []byte {
	abiErr := mapGeminiABIError(err)
	raw, _ := json.Marshal(pluginabi.Envelope{OK: false, Error: abiErr})
	return raw
}

func okEnvelope(v any) []byte {
	raw, err := json.Marshal(v)
	if err != nil {
		return abiErrorEnvelope("marshal_error", err.Error(), http.StatusInternalServerError, false)
	}
	out, _ := json.Marshal(pluginabi.Envelope{OK: true, Result: raw})
	return out
}

func abiErrorEnvelope(code, message string, httpStatus int, retryable bool) []byte {
	out, _ := json.Marshal(pluginabi.Envelope{
		OK: false,
		Error: &pluginabi.Error{
			Code:       code,
			Message:    message,
			HTTPStatus: httpStatus,
			Retryable:  retryable,
		},
	})
	return out
}

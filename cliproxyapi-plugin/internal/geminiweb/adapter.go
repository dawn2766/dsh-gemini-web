package geminiweb

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	MaxCarSwitches     = 3
	MaxFastCarSwitches = 12
	ApologyRetries = 1
	MaxMaskRetries = 3
	MaxThreadTurns   = 200
	MaxCachedThreads = 200

	DefaultContextWindow = 400000
	DefaultMaxTokens     = 128000

	// LargeReplayApologyBytes is the full-replay byte floor above which an
	// every-car canned refusal is classified as CONTEXT_WINDOW_EXCEEDED so
	// callers can compact while keeping the 400K window for threaded turns.
	LargeReplayApologyBytes = 300 * 1024

	// MaxReplayPromptBytes and MaxReplayEscapedBytes are the dual single-turn
	// ceilings (raw UTF-8 and double-JSON-escaped f.req payload) safely below
	// Gemini Web's silent truncation cliff.
	MaxReplayPromptBytes  = 660 * 1024
	MaxReplayEscapedBytes = 750 * 1024

	// ReplayChunkBytes and ReplayChunkEscapedBytes cap each summarized prefix chunk.
	ReplayChunkBytes        = 560 * 1024
	ReplayChunkEscapedBytes = 640 * 1024

	// RollingSummaryMaxBytes and RollingSummaryMaxEscapedBytes cap the rolling summary.
	RollingSummaryMaxBytes        = 32 * 1024
	RollingSummaryMaxEscapedBytes = 40 * 1024

	// MaxAuxReplayChunks caps rolling-summary + tail turns for auxiliary calls such as compaction.
	MaxAuxReplayChunks = 12

	// MaxReplayChunks caps stateless rolling-summary + tail turns for non-auxiliary unthreaded replays.
	MaxReplayChunks = 4

	// MaxReplayImageLookbackTurns bounds how many prior direct user turns unthreaded replay scans for images.
	MaxReplayImageLookbackTurns = 3
)

// ChatMessage is an OpenAI-compatible chat message.
type ChatMessage struct {
	Role       string         `json:"role"`
	Content    any            `json:"content"`
	Name       string         `json:"name,omitempty"`
	ToolCallID string         `json:"tool_call_id,omitempty"`
	ToolCalls  []ChatToolCall `json:"tool_calls,omitempty"`
}

// ChatToolCall is an OpenAI-compatible tool call object.
type ChatToolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function ChatToolFunction `json:"function"`
}

// ChatToolFunction holds the function name and JSON-encoded arguments.
type ChatToolFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// OpenAITool is an OpenAI tool specification.
type OpenAITool struct {
	Type     string           `json:"type"`
	Function *OpenAIFuncSpec  `json:"function,omitempty"`
	Name     string           `json:"name,omitempty"`
	Desc     string           `json:"description,omitempty"`
	Params   map[string]any   `json:"parameters,omitempty"`
}

// OpenAIFuncSpec is the nested function definition inside an OpenAI tool.
type OpenAIFuncSpec struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

// ChatRequest is the subset of OpenAI /v1/chat/completions we handle.
type ChatRequest struct {
	Model           string        `json:"model"`
	Messages        []ChatMessage `json:"messages"`
	Tools           []OpenAITool  `json:"tools,omitempty"`
	Stream          bool          `json:"stream,omitempty"`
	ReasoningEffort string        `json:"reasoning_effort,omitempty"`
	User            string        `json:"user,omitempty"`
	Purpose         string        `json:"purpose,omitempty"`
}

// RawAttachment is an inline binary attachment decoded from a data URL.
type RawAttachment struct {
	Data      []byte
	MediaType string
	Filename  string
}

// ChatUsage holds approximate token counts (UTF-8 bytes / 4, rounded up)
// because Gemini-Web does not return upstream token metrics.
type ChatUsage struct {
	PromptTokens     int
	CompletionTokens int
	TotalTokens      int
	CachedTokens     int
	ReasoningTokens  int
}

// ChatResult is the completed result of one Gemini-Web turn.
type ChatResult struct {
	ID        string
	Model     string
	Reasoning string
	Content   string
	ToolCalls []ChatToolCall
	Usage     ChatUsage
	Created   int64
}

// StreamCallbacks receives incremental OpenAI-ready deltas.
type StreamCallbacks struct {
	OnReasoning func(delta string)
	OnContent   func(delta string)
}

type threadEntry struct {
	CarID          string
	SessionEpoch   uint64
	Conv           string
	Resp           string
	HeadHash       string
	HistoryHash    string
	LastAssistHash string
	Turns          int
	UpdatedAt      time.Time
}

// Adapter bridges OpenAI chat completion requests to Gemini-Web's StreamGenerate RPC.
type Adapter struct {
	Client   *SiteClient
	Sessions *SessionManager
	Language string

	mu      sync.Mutex
	threads map[string]*threadEntry
}

// NewAdapter constructs an Adapter.
func NewAdapter(client *SiteClient, sessions *SessionManager, language string) *Adapter {
	if strings.TrimSpace(language) == "" {
		language = "zh-CN"
	}
	a := &Adapter{
		Client:   client,
		Sessions: sessions,
		Language: language,
		threads:  make(map[string]*threadEntry),
	}
	if sessions != nil {
		sessions.OnRebuild = a.ClearThreads
	}
	return a
}

// ClearThreads forgets every cached upstream conversation.
func (a *Adapter) ClearThreads() {
	a.mu.Lock()
	clear(a.threads)
	a.mu.Unlock()
}

// Complete runs a full Gemini-Web turn with session healing, car failover, and tool parsing.
func (a *Adapter) Complete(ctx context.Context, req ChatRequest, cb StreamCallbacks) (*ChatResult, error) {
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = "gemini-auto"
	}
	isAuxiliary := strings.TrimSpace(req.Purpose) != ""
	tools, allowedTools := normalizeTools(req.Tools)
	sysPrompt, nonSys := splitSystemAndMessages(req.Messages)
	head := buildHead(tools, sysPrompt, isAuxiliary)
	headHash := hashString(model + "\x00" + head)
	threadKey := computeThreadKey(req.User, nonSys)

	var (
		carSwitches      = 0
		fastCarSwitches  = 0
		platformSwitches = 0
		authRetried      = false
		transRetried     = false
		threadDead       = false
		apologyCount     = 0
		apologySwitched  = false
		unknownSwitched  = false
		maskRetries      = 0
		flaggedWords     []string
		flaggedSet       = make(map[string]bool)
		forceReplay      = false
		uploadedCache    []UploadedAttachment
		uploadedCarID    string
		uploadedCount    int
		avoidCarIDs      = make(map[string]struct{})
		serverFailedCars = make(map[string]struct{})
		rollingMaskedLen int
		rollingFlagged   int
		rollingChunks    int
		rollingDoneIdx   int
		rollingSummary   string
		lastCannedErr    error
		lastUncooledSess *SessionSnapshot
	)

	switchCar := func(sess *SessionSnapshot, ttl time.Duration) {
		if sess == nil {
			return
		}
		if sess.CarID != "" {
			avoidCarIDs[sess.CarID] = struct{}{}
		}
		uploadedCarID = ""
		if a.Sessions.DropCarIf(sess.CarID, sess.SessionEpoch, ttl) && ttl == 0 {
			lastUncooledSess = sess
		} else if ttl > 0 {
			lastUncooledSess = nil
		}
	}
	cleanupBadCar := func(sess *SessionSnapshot, err error) {
		if sess == nil {
			return
		}
		if gwErr, ok := AsError(err); ok {
			if gwErr.Code == CodeAuth {
				a.Sessions.InvalidateIf(sess.CarID, true)
			} else if ttl := CarCooldownForErr(gwErr); ttl > 0 {
				a.Sessions.DropCarIf(sess.CarID, sess.SessionEpoch, ttl)
			}
		}
	}

	for {
		sess, err := a.Sessions.GetAvoiding(ctx, avoidCarIDs)
		if err != nil {
			if lastUncooledSess != nil && ctx.Err() == nil {
				a.Sessions.RestoreSession(lastUncooledSess)
				lastUncooledSess = nil
			}
			if lastCannedErr != nil && ctx.Err() == nil {
				return nil, lastCannedErr
			}
			return nil, err
		}
		lastUncooledSess = nil
		lastCannedErr = nil

		var activeThread *threadEntry
		if !forceReplay && !isAuxiliary && threadKey != "" {
			activeThread = a.matchThread(threadKey, sess.CarID, sess.SessionEpoch, headHash, nonSys)
		}

		var promptText string
		var historyEntries, currentEntries []string
		var rawAtts []RawAttachment
		conv, respID := "", ""
		if activeThread != nil {
			conv = activeThread.Conv
			respID = activeThread.Resp
			freshText, atts := formatFreshMessages(nonSys)
			promptText = formatThreadedPrompt(freshText, len(tools) > 0)
			rawAtts = atts
		} else {
			promptText, historyEntries, currentEntries, rawAtts = formatFullReplayEntries(head, nonSys)
		}

		maskedHead := head
		maskedHistory := historyEntries
		maskedCurrent := currentEntries
		if len(flaggedWords) > 0 {
			promptText = MaskWords(promptText, flaggedWords)
			maskedHead = MaskWords(maskedHead, flaggedWords)
			if len(historyEntries) > 0 {
				maskedHistory = make([]string, len(historyEntries))
				for i, entry := range historyEntries {
					maskedHistory[i] = MaskWords(entry, flaggedWords)
				}
			}
			if len(currentEntries) > 0 {
				maskedCurrent = make([]string, len(currentEntries))
				for i, entry := range currentEntries {
					maskedCurrent[i] = MaskWords(entry, flaggedWords)
				}
			}
		}
		origPromptBytes := len(promptText)
		retryHint := "compact the conversation and retry"
		if isAuxiliary {
			retryHint = "trim or split the compaction input and retry"
		}
		fitsSingleTurn := func(s string) bool {
			return len(s) <= MaxReplayPromptBytes && doubleEscapedBytes(s) <= MaxReplayEscapedBytes
		}
		var prefixChunks []string
		var tail string
		var preserveCurrent bool
		var currentSection string
		var historyTail string
		if !fitsSingleTurn(promptText) {
			if activeThread != nil {
				return nil, &Error{
					Code:      CodeContextWindowExceeded,
					Message:   fmt.Sprintf("prompt size (%d bytes, %d escaped bytes) exceeds Gemini Web's safe single-turn limit (%d / %d bytes); %s", origPromptBytes, doubleEscapedBytes(promptText), MaxReplayPromptBytes, MaxReplayEscapedBytes, retryHint),
					Retryable: false,
				}
			}
			maxChunks := MaxReplayChunks
			if isAuxiliary {
				maxChunks = MaxAuxReplayChunks
			}
			if origPromptBytes > maxChunks*MaxReplayPromptBytes {
				estChunks := (origPromptBytes + MaxReplayPromptBytes - 1) / MaxReplayPromptBytes
				return nil, &Error{
					Code:      CodeContextWindowExceeded,
					Message:   fmt.Sprintf("prompt size (%d bytes, ~%d chunks) exceeds Gemini Web's chunked replay limit (%d chunks); %s", origPromptBytes, estChunks, maxChunks, retryHint),
					Retryable: false,
				}
			}
			tailMaxBytes := MaxReplayPromptBytes - len(maskedHead) - RollingSummaryMaxBytes - 512
			tailMaxEscaped := MaxReplayEscapedBytes - doubleEscapedBytes(maskedHead) - RollingSummaryMaxEscapedBytes - 1024
			if tailMaxBytes <= 0 || tailMaxEscaped <= 0 {
				return nil, &Error{
					Code:      CodeContextWindowExceeded,
					Message:   fmt.Sprintf("prompt head (%d bytes) exceeds Gemini Web's safe single-turn limit; %s", len(maskedHead), retryHint),
					Retryable: false,
				}
			}
			var prefix string
			if len(maskedHistory) > 0 && len(maskedCurrent) > 0 {
				candidateCurrent := wrapTag("current_turn", strings.Join(maskedCurrent, "\n\n"))
				if len(candidateCurrent) <= tailMaxBytes && doubleEscapedBytes(candidateCurrent) <= tailMaxEscaped {
					preserveCurrent = true
					currentSection = candidateCurrent
					histMaxBytes := tailMaxBytes - len(currentSection) - 64
					histMaxEscaped := tailMaxEscaped - doubleEscapedBytes(currentSection) - 128
					if histMaxBytes > 0 && histMaxEscaped > 0 {
						prefix, historyTail = splitReplayEntriesTail(maskedHistory, histMaxBytes, histMaxEscaped)
					} else {
						prefix = strings.Join(maskedHistory, "\n\n")
					}
				}
			}
			if !preserveCurrent {
				allMasked := make([]string, 0, len(maskedHistory)+len(maskedCurrent))
				allMasked = append(allMasked, maskedHistory...)
				allMasked = append(allMasked, maskedCurrent...)
				prefix, tail = splitReplayEntriesTail(allMasked, tailMaxBytes, tailMaxEscaped)
			}
			if prefix != "" {
				prefixChunks = splitReplayChunks(prefix, ReplayChunkBytes, ReplayChunkEscapedBytes)
			}
			if len(prefixChunks)+1 > maxChunks {
				return nil, &Error{
					Code:      CodeContextWindowExceeded,
					Message:   fmt.Sprintf("prompt size (%d bytes, %d chunks) exceeds Gemini Web's chunked replay limit (%d chunks); %s", origPromptBytes, len(prefixChunks)+1, maxChunks, retryHint),
					Retryable: false,
				}
			}
		}

		sessCookies := sess.Cookies
		var seedErr error
		if len(prefixChunks) > 0 {
			if rollingMaskedLen != origPromptBytes || rollingFlagged != len(flaggedWords) || rollingChunks != len(prefixChunks) {
				rollingMaskedLen = origPromptBytes
				rollingFlagged = len(flaggedWords)
				rollingChunks = len(prefixChunks)
				rollingDoneIdx = 0
				rollingSummary = ""
			}
			for i := rollingDoneIdx; i < len(prefixChunks); i++ {
				part := prefixChunks[i]
				var sumPrompt string
				if i == 0 {
					sumPrompt = fmt.Sprintf("Summarize the following conversation excerpt concisely for session compaction. Preserve key facts, decisions, file paths, symbol names, errors, and open tasks. Output only the summary.\n\n<conversation_excerpt index=\"1\" total=\"%d\">\n%s\n</conversation_excerpt>", len(prefixChunks), part)
				} else {
					sumPrompt = fmt.Sprintf("Update the running summary with the next conversation excerpt for session compaction. Preserve key facts, decisions, file paths, symbol names, errors, and open tasks. Output only the updated summary.\n\n%s\n\n<conversation_excerpt index=\"%d\" total=\"%d\">\n%s\n</conversation_excerpt>", wrapTag("previous_summary", rollingSummary), i+1, len(prefixChunks), part)
				}
				sumRes, serr := a.Client.StreamGenerate(ctx, StreamGenerateRequest{
					Base:        sess.Base,
					Cookies:     sessCookies,
					Tokens:      sess.Tokens,
					Prompt:      sumPrompt,
					Model:       model,
					Level:       "low",
					Language:    a.Language,
					Conv:        "",
					Resp:        "",
					Attachments: nil,
					OnGrow:      nil,
				})
				if serr != nil {
					seedErr = serr
					break
				}
				if len(sumRes.Cookies) > 0 {
					sessCookies = sumRes.Cookies
					a.Sessions.UpdateCookies(sess.CarID, sessCookies)
				}
				summaryText := strings.TrimSpace(sumRes.Text)
				if summaryText == "" {
					return nil, &Error{
						Code:      CodeContextWindowExceeded,
						Message:   fmt.Sprintf("rolling summarization part %d/%d returned empty summary", i+1, len(prefixChunks)),
						Retryable: false,
					}
				}
				if kind := ClassifyCannedResponse(summaryText); kind != "" {
					seedErr = &Error{
						Code:      CodeServer,
						Message:   fmt.Sprintf("rolling summarization part %d/%d returned canned %s", i+1, len(prefixChunks), kind),
						Retryable: true,
					}
					break
				}
				rollingSummary = truncateToLimits(summaryText, RollingSummaryMaxBytes, RollingSummaryMaxEscapedBytes)
				rollingDoneIdx = i + 1
			}
			if seedErr == nil {
				var finalParts []string
				if maskedHead != "" {
					finalParts = append(finalParts, maskedHead)
				}
				if rollingSummary != "" {
					summaryBody := rollingSummary
					if len(flaggedWords) > 0 {
						summaryBody = MaskWords(summaryBody, flaggedWords)
					}
					finalParts = append(finalParts, wrapTag("earlier_conversation_summary", summaryBody))
				}
				if preserveCurrent {
					if historyTail != "" {
						finalParts = append(finalParts, wrapTag("conversation_history", historyTail))
					}
					if currentSection != "" {
						finalParts = append(finalParts, currentSection)
					}
				} else if tail != "" {
					finalParts = append(finalParts, wrapTag("recent_conversation", tail))
				}
				promptText = strings.Join(finalParts, "\n\n")
			}
		}

		var uploaded []UploadedAttachment
		if seedErr == nil && len(rawAtts) > 0 {
			if uploadedCarID == sess.CarID && uploadedCount == len(rawAtts) && len(uploadedCache) == len(rawAtts) {
				uploaded = uploadedCache
			} else {
				uploaded = make([]UploadedAttachment, 0, len(rawAtts))
				var uploadErr error
				for _, att := range rawAtts {
					u, uerr := a.Client.UploadMedia(ctx, sess.Base, sessCookies, att.Data, att.Filename, att.MediaType)
					if uerr != nil {
						uploadErr = uerr
						break
					}
					uploaded = append(uploaded, u)
				}
				if uploadErr != nil {
					gwErr, ok := AsError(uploadErr)
					if ok && gwErr.Code == CodeAuth && !authRetried {
						authRetried = true
						a.Sessions.InvalidateIf(sess.CarID, true)
						uploadedCarID = ""
						continue
					}
					if ok && gwErr.Code == CodeTransport && !transRetried {
						transRetried = true
						if !sleepCtx(ctx, jitteredDelay(500*time.Millisecond)) {
							return nil, ctx.Err()
						}
						continue
					}
					if ok && gwErr.Code == CodeRateLimit && carSwitches < MaxCarSwitches {
						carSwitches++
						switchCar(sess, CarCooldownForErr(gwErr))
						forceReplay = true
						continue
					}
					if ok && (gwErr.Code == CodeQuota || gwErr.UpstreamCode == UpstreamCodeAccountUnavailable) && fastCarSwitches < MaxFastCarSwitches {
						fastCarSwitches++
						switchCar(sess, CarCooldownForErr(gwErr))
						forceReplay = true
						continue
					}
					if ok && gwErr.Code == CodeTimeout && platformSwitches < 1 && carSwitches < MaxCarSwitches {
						platformSwitches++
						carSwitches++
						switchCar(sess, 0)
						forceReplay = true
						continue
					}
					if ok && gwErr.Code == CodeServer && gwErr.Retryable {
						serverTTL := a.Sessions.RecordServerError(sess.CarID)
						if platformSwitches < 1 && carSwitches < MaxCarSwitches {
							platformSwitches++
							carSwitches++
							if serverTTL == 0 && sess.CarID != "" {
								serverFailedCars[sess.CarID] = struct{}{}
							}
							switchCar(sess, serverTTL)
							forceReplay = true
							continue
						}
						if serverTTL > 0 {
							a.Sessions.DropCarIf(sess.CarID, sess.SessionEpoch, serverTTL)
						}
					}
					cleanupBadCar(sess, uploadErr)
					return nil, uploadErr
				}
				uploadedCache = uploaded
				uploadedCarID = sess.CarID
				uploadedCount = len(rawAtts)
			}
		}

		var (
			emittedSteps string
			emittedText  string
			emittedOut   string // restored text actually sent through OnContent
			holding      = true
			hasTools     = len(tools) > 0
		)

		// emitRestored streams the link-restored form of text, holding back an
		// unfinished Markdown link so its target can still be rewritten.
		emitRestored := func(text string, final bool) {
			out := RestoreLocalLinks(text)
			if !final {
				out = out[:StreamSafeLength(out)]
			}
			out = reconcileRewrittenTail(emittedOut, out)
			if cb.OnContent != nil && len(out) > len(emittedOut) && strings.HasPrefix(out, emittedOut) {
				cb.OnContent(out[len(emittedOut):])
				emittedOut = out
			}
		}

		onGrow := func(upd StreamUpdate) {
			if len(upd.Steps) > len(emittedSteps) && strings.HasPrefix(upd.Steps, emittedSteps) {
				delta := upd.Steps[len(emittedSteps):]
				emittedSteps = upd.Steps
				if cb.OnReasoning != nil && delta != "" {
					cb.OnReasoning(delta)
				}
			}
			if upd.Text == "" {
				return
			}
			if holding {
				if utf8.RuneCountInString(strings.TrimLeft(upd.Text, " \t\r\n")) < HoldBackChars {
					return
				}
				if (hasTools && MayBeEnvelope(upd.Text)) || MayBeApology(upd.Text) {
					return
				}
				holding = false
			}
			nextText := reconcileRewrittenTail(emittedText, upd.Text)
			if len(nextText) > len(emittedText) && strings.HasPrefix(nextText, emittedText) {
				emittedText = nextText
				emitRestored(nextText, false)
			}
		}

		var streamRes *StreamResult
		if seedErr != nil {
			err = seedErr
		} else {
			streamRes, err = a.Client.StreamGenerate(ctx, StreamGenerateRequest{
				Base:        sess.Base,
				Cookies:     sessCookies,
				Tokens:      sess.Tokens,
				Prompt:      promptText,
				Model:       model,
				Level:       req.ReasoningEffort,
				Language:    a.Language,
				Conv:        conv,
				Resp:        respID,
				Attachments: uploaded,
				OnGrow:      onGrow,
			})
		}
		if err != nil {
			if emittedText != "" {
				cleanupBadCar(sess, err)
				return nil, err
			}
			gwErr, ok := AsError(err)
			if !ok {
				return nil, err
			}
			switch gwErr.Code {
			case CodeContentRefused:
				if len(gwErr.FlaggedWords) > 0 && maskRetries < MaxMaskRetries {
					added := 0
					for _, w := range gwErr.FlaggedWords {
						if utf8.RuneCountInString(w) >= 2 && !flaggedSet[w] {
							flaggedSet[w] = true
							flaggedWords = append(flaggedWords, w)
							added++
						}
					}
					if added > 0 {
						maskRetries++
						continue
					}
				}
				return nil, err
			case CodeContextWindowExceeded:
				// Upstream 3 while threaded usually means a stale conv/resp pair; reset the thread once before failing.
				if gwErr.UpstreamCode == UpstreamCodeInvalidArg && activeThread != nil && !threadDead {
					threadDead = true
					a.dropThread(threadKey)
					uploadedCarID = ""
					forceReplay = true
					continue
				}
				return nil, err
			case CodeAuth:
				if !authRetried {
					authRetried = true
					a.Sessions.InvalidateIf(sess.CarID, true)
					uploadedCarID = ""
					forceReplay = true
					continue
				}
				cleanupBadCar(sess, err)
				return nil, err
			case CodeQuota:
				if fastCarSwitches < MaxFastCarSwitches {
					fastCarSwitches++
					switchCar(sess, CarCooldownForErr(gwErr))
					forceReplay = true
					continue
				}
				cleanupBadCar(sess, err)
				return nil, err
			case CodeRateLimit:
				if carSwitches < MaxCarSwitches {
					carSwitches++
					switchCar(sess, CarCooldownForErr(gwErr))
					forceReplay = true
					continue
				}
				cleanupBadCar(sess, err)
				return nil, err
			case CodeTimeout:
				// TIMEOUT already spent 45-120s; switch cars at most once without writing global cooldown.
				if platformSwitches < 1 && carSwitches < MaxCarSwitches {
					platformSwitches++
					carSwitches++
					switchCar(sess, 0)
					forceReplay = true
					continue
				}
				return nil, err
			case CodeServer:
				if gwErr.UpstreamCode == UpstreamCodeThreadDead && activeThread != nil && !threadDead {
					threadDead = true
					a.dropThread(threadKey)
					uploadedCarID = ""
					forceReplay = true
					continue
				}
				if gwErr.UpstreamCode == UpstreamCodeAccountUnavailable {
					if fastCarSwitches < MaxFastCarSwitches {
						fastCarSwitches++
						switchCar(sess, CarCooldownForErr(gwErr))
						forceReplay = true
						continue
					}
					cleanupBadCar(sess, err)
					return nil, err
				}
				if gwErr.Retryable {
					isPlatform := gwErr.UpstreamCode != UpstreamCodeThreadDead
					serverTTL := CarCooldownForErr(gwErr)
					if isPlatform && serverTTL == 0 {
						serverTTL = a.Sessions.RecordServerError(sess.CarID)
					}
					if (!isPlatform || platformSwitches < 1) && carSwitches < MaxCarSwitches {
						if isPlatform {
							platformSwitches++
							if serverTTL == 0 && sess.CarID != "" {
								serverFailedCars[sess.CarID] = struct{}{}
							}
						}
						carSwitches++
						switchCar(sess, serverTTL)
						forceReplay = true
						continue
					}
					if serverTTL > 0 {
						a.Sessions.DropCarIf(sess.CarID, sess.SessionEpoch, serverTTL)
						return nil, err
					}
				}
				cleanupBadCar(sess, err)
				return nil, err
			case CodeTransport:
				if !transRetried {
					transRetried = true
					if !sleepCtx(ctx, jitteredDelay(500*time.Millisecond)) {
						return nil, ctx.Err()
					}
					continue
				}
				// Site/network-level transport failure: do not poison healthy cars;
				// surface retryable TRANSPORT to the host retry layer.
				return nil, err
			case CodeEmpty:
				if activeThread != nil && !threadDead {
					threadDead = true
					a.dropThread(threadKey)
					uploadedCarID = ""
					forceReplay = true
					continue
				}
				if carSwitches < MaxCarSwitches {
					carSwitches++
					switchCar(sess, CarCooldownForErr(gwErr))
					forceReplay = true
					continue
				}
				return nil, err
			case CodeUnknown:
				if gwErr.UpstreamCode != 0 && !unknownSwitched {
					unknownSwitched = true
					switchCar(sess, CarCooldownForErr(gwErr))
					forceReplay = true
					continue
				}
				return nil, err
			default:
				return nil, err
			}
		}

		a.Sessions.UpdateCookies(sess.CarID, streamRes.Cookies)

		// Check tool calls before flushing held-back text; once prose has streamed,
		// do not hijack the turn into tool_calls and double-emit.
		var parsedCalls []ParsedToolCall
		var hasCalls bool
		if hasTools && emittedText == "" {
			parsedCalls, hasCalls = ParseToolCalls(streamRes.Text, allowedTools, 0)
		}

		// Chained corrective retries on broken tool envelope, [invalid URL] redaction, or missing required args.
		malformedRetried := false
		invalidURLRetried := false
		missingArgsRetried := false
		for hasTools && emittedText == "" && streamRes.Conv != "" && streamRes.Resp != "" {
			var retryPrompt string
			if !hasCalls && LooksLikeBrokenEnvelope(streamRes.Text) {
				if (strings.Contains(streamRes.Text, "[invalid URL]") || strings.Contains(streamRes.Text, "/search?q=")) && !invalidURLRetried {
					invalidURLRetried = true
					retryPrompt = InvalidURLRetryPrompt
				} else if !malformedRetried {
					malformedRetried = true
					retryPrompt = MalformedEnvelopeRetryPrompt
				}
			} else if hasCalls && !invalidURLRetried && HasCorruptedToolArgs(parsedCalls, latestDirectUserText(nonSys)) {
				invalidURLRetried = true
				retryPrompt = InvalidURLRetryPrompt
			} else if hasCalls && !missingArgsRetried {
				if p := MissingRequiredArgsPrompt(parsedCalls, tools); p != "" {
					missingArgsRetried = true
					retryPrompt = p
				}
			}
			if retryPrompt == "" {
				break
			}
			retryRes, rerr := a.Client.StreamGenerate(ctx, StreamGenerateRequest{
				Base:     sess.Base,
				Cookies:  streamRes.Cookies,
				Tokens:   sess.Tokens,
				Prompt:   wrapTag("current_turn", retryPrompt),
				Model:    model,
				Level:    req.ReasoningEffort,
				Language: a.Language,
				Conv:     streamRes.Conv,
				Resp:     streamRes.Resp,
			})
			if rerr != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				cleanupBadCar(sess, rerr)
				return nil, rerr
			}
			if retryRes == nil {
				return nil, &Error{Code: CodeEmpty, Message: "corrective retry returned empty response", Retryable: true}
			}
			streamRes = retryRes
			a.Sessions.UpdateCookies(sess.CarID, streamRes.Cookies)
			parsedCalls, hasCalls = ParseToolCalls(streamRes.Text, allowedTools, 0)
		}
		if hasTools && emittedText == "" && !hasCalls && LooksLikeBrokenEnvelope(streamRes.Text) {
			return nil, &Error{Code: CodeServer, Message: "malformed or truncated tool_calls envelope", Retryable: true}
		}
		if !hasCalls && emittedText == "" && strings.TrimSpace(streamRes.Text) == "" {
			if activeThread != nil && !threadDead {
				threadDead = true
				a.dropThread(threadKey)
				uploadedCarID = ""
				forceReplay = true
				continue
			}
			if carSwitches < MaxCarSwitches {
				carSwitches++
				switchCar(sess, 0)
				forceReplay = true
				continue
			}
			return nil, &Error{Code: CodeEmpty, Message: "StreamGenerate returned empty response", Retryable: true}
		}

		// Canned fallback/refusal recovery (only when nothing has streamed yet and no tool call parsed).
		cannedKind := ""
		if !hasCalls && emittedText == "" {
			cannedKind = ClassifyCannedResponse(streamRes.Text)
		}
		if cannedKind != "" {
			if activeThread != nil && !threadDead {
				threadDead = true
				apologyCount++
				a.dropThread(threadKey)
				uploadedCarID = ""
				forceReplay = true
				continue
			}
			largeReplay := activeThread == nil && (len(prefixChunks) > 0 || origPromptBytes >= LargeReplayApologyBytes)
			cannedErr := func() error {
				if largeReplay {
					return &Error{
						Code:      CodeContextWindowExceeded,
						Message:   fmt.Sprintf("every car returned a canned %s on large replay (%d bytes)", cannedKind, origPromptBytes),
						Retryable: false,
					}
				}
				if cannedKind == "refusal" {
					return &Error{
						Code:      CodeContentRefused,
						Message:   "every car returned a canned refusal",
						Retryable: false,
					}
				}
				return &Error{
					Code:      CodeServer,
					Message:   fmt.Sprintf("every car returned an upstream fallback error: %s", truncate(streamRes.Text, 80)),
					Retryable: false,
				}
			}
			if apologySwitched {
				return nil, cannedErr()
			}
			retriesForApology := ApologyRetries
			if largeReplay {
				retriesForApology = 0
			}
			apologyCount++
			if apologyCount > retriesForApology {
				apologySwitched = true
				apologyCount = 0
				if carSwitches < MaxCarSwitches {
					carSwitches++
					lastCannedErr = cannedErr()
					switchCar(sess, 0)
					forceReplay = true
					continue
				}
				return nil, cannedErr()
			}
			continue
		}

		a.Sessions.ClearServerError(sess.CarID)
		for badCarID := range serverFailedCars {
			if badCarID != sess.CarID {
				a.Sessions.DropCar(badCarID, TransientCarTTL)
			}
			delete(serverFailedCars, badCarID)
		}

		// Flush remaining reasoning & text if not a tool-call turn.
		if len(streamRes.Steps) > len(emittedSteps) && strings.HasPrefix(streamRes.Steps, emittedSteps) {
			if cb.OnReasoning != nil {
				cb.OnReasoning(streamRes.Steps[len(emittedSteps):])
			}
		}

		result := &ChatResult{
			ID:        "chatcmpl-" + strings.ReplaceAll(newUUID(), "-", "")[:24],
			Model:     model,
			Reasoning: streamRes.Steps,
			Created:   time.Now().Unix(),
		}

		if hasCalls {
			result.ToolCalls = make([]ChatToolCall, 0, len(parsedCalls))
			for i, pc := range parsedCalls {
				argBytes, _ := json.Marshal(pc.Arguments)
				result.ToolCalls = append(result.ToolCalls, ChatToolCall{
					ID:   fmt.Sprintf("call_%s_%d", strings.ReplaceAll(newUUID(), "-", "")[:12], i),
					Type: "function",
					Function: ChatToolFunction{
						Name:      pc.Name,
						Arguments: string(argBytes),
					},
				})
			}
		} else {
			finalText := reconcileRewrittenTail(emittedText, streamRes.Text)
			result.Content = reconcileRewrittenTail(emittedOut, RestoreLocalLinks(finalText))
			emitRestored(finalText, true)
		}

		promptTokens := estimateContextTokens(head, nonSys)
		cachedTokens := 0
		if activeThread != nil {
			inc := estimateTextTokens(promptText) + len(rawAtts)*256
			if promptTokens > inc {
				cachedTokens = promptTokens - inc
			}
		}
		reasoningTokens := estimateTextTokens(streamRes.Steps)
		outputTokens := estimateTextTokens(result.Content)
		if hasCalls {
			callBytes := 0
			for _, tc := range result.ToolCalls {
				callBytes += len(tc.Function.Name) + len(tc.Function.Arguments)
			}
			outputTokens = (callBytes + 3) / 4
		}
		completionTokens := outputTokens + reasoningTokens
		result.Usage = ChatUsage{
			PromptTokens:     promptTokens,
			CompletionTokens: completionTokens,
			TotalTokens:      promptTokens + completionTokens,
			CachedTokens:     cachedTokens,
			ReasoningTokens:  reasoningTokens,
		}

		if !isAuxiliary && threadKey != "" && streamRes.Conv != "" && streamRes.Resp != "" {
			a.saveThread(threadKey, sess.CarID, sess.SessionEpoch, streamRes.Conv, streamRes.Resp, headHash, nonSys, result)
		}
		return result, nil
	}
}

const invalidURLToken = "[invalid " + "URL]"

// reconcileRewrittenTail recovers streaming when Gemini Web retroactively
// rewrites an earlier link in upd.Text, breaking strings.HasPrefix(candidate, emitted).
func reconcileRewrittenTail(emitted, candidate string) string {
	if len(emitted) == 0 || strings.HasPrefix(candidate, emitted) {
		return candidate
	}
	minLen := min(len(emitted), len(candidate))
	lcp := 0
	for lcp < minLen && emitted[lcp] == candidate[lcp] {
		lcp++
	}
	emittedAfterLen := len(emitted) - lcp
	maxAnchor := min(emittedAfterLen, 48)
	for anchorLen := maxAnchor; anchorLen >= 6; anchorLen-- {
		anchor := emitted[len(emitted)-anchorLen:]
		if pos := strings.Index(candidate[lcp:], anchor); pos >= 0 {
			return emitted + candidate[lcp+pos+anchorLen:]
		}
	}
	if lastToken := strings.LastIndex(candidate, invalidURLToken); lastToken >= lcp {
		rest := candidate[lastToken+len(invalidURLToken):]
		for anchorLen := min(emittedAfterLen, 5); anchorLen >= 3; anchorLen-- {
			anchor := emitted[len(emitted)-anchorLen:]
			if strings.HasPrefix(rest, anchor) {
				return emitted + rest[anchorLen:]
			}
		}
	}
	return emitted
}

func normalizeTools(tools []OpenAITool) ([]ToolDef, map[string]bool) {
	if len(tools) == 0 {
		return nil, nil
	}
	defs := make([]ToolDef, 0, len(tools))
	allowed := make(map[string]bool, len(tools))
	for _, t := range tools {
		var name, desc string
		var params map[string]any
		if t.Function != nil && strings.TrimSpace(t.Function.Name) != "" {
			name = strings.TrimSpace(t.Function.Name)
			desc = t.Function.Description
			params = t.Function.Parameters
		} else if strings.TrimSpace(t.Name) != "" {
			name = strings.TrimSpace(t.Name)
			desc = t.Desc
			params = t.Params
		}
		if name == "" || allowed[name] {
			continue
		}
		allowed[name] = true
		defs = append(defs, ToolDef{Name: name, Description: desc, Parameters: params})
	}
	return defs, allowed
}

func splitSystemAndMessages(msgs []ChatMessage) (string, []ChatMessage) {
	var sysParts []string
	var rest []ChatMessage
	for _, m := range msgs {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		if role == "system" || role == "developer" {
			text, _ := extractTextAndAttachmentCount(m.Content)
			if strings.TrimSpace(text) != "" {
				sysParts = append(sysParts, strings.TrimSpace(text))
			}
			continue
		}
		rest = append(rest, m)
	}
	return strings.Join(sysParts, "\n\n"), rest
}

func extractTextAndAttachmentCount(content any) (string, int) {
	switch v := content.(type) {
	case nil:
		return "", 0
	case string:
		return v, 0
	case []any:
		var texts []string
		attCount := 0
		for _, item := range v {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			typ, _ := m["type"].(string)
			switch typ {
			case "text", "input_text":
				if s, ok := m["text"].(string); ok && s != "" {
					texts = append(texts, s)
				}
			case "image_url", "input_image":
				rawURL := extractImageURL(m)
				if isBase64DataURL(rawURL) {
					attCount++
				} else if trimmed := strings.TrimSpace(rawURL); isHTTPURL(trimmed) {
					texts = append(texts, "[image url: "+trimmed+"]")
				}
			case "file", "input_file":
				filename, fileData := extractFileFields(m)
				if hasBase64Payload(fileData) {
					attCount++
				} else if filename != "" {
					texts = append(texts, "[file: "+filename+"]")
				}
			case "input_audio":
				dataStr, _ := extractAudioFields(m)
				if hasBase64Payload(dataStr) {
					attCount++
				}
			}
		}
		return strings.Join(texts, "\n"), attCount
	default:
		raw, _ := json.Marshal(v)
		return string(raw), 0
	}
}

func isDirectUserMessage(m ChatMessage) bool {
	if strings.ToLower(strings.TrimSpace(m.Role)) != "user" {
		return false
	}
	text, attCount := extractTextAndAttachmentCount(m.Content)
	if attCount > 0 {
		return true
	}
	trimmed := strings.TrimLeft(text, " \t\r\n")
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "<system-reminder>") {
		return false
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "time sampled while preparing turn ") || strings.HasPrefix(lower, "background subagent ") {
		return false
	}
	return true
}

func isEphemeralTimestamp(m ChatMessage) bool {
	if strings.ToLower(strings.TrimSpace(m.Role)) != "user" {
		return false
	}
	text, attCount := extractTextAndAttachmentCount(m.Content)
	if attCount > 0 {
		return false
	}
	trimmed := strings.TrimLeft(text, " \t\r\n")
	if strings.HasPrefix(trimmed, "<system-reminder>") {
		trimmed = strings.TrimLeft(trimmed[len("<system-reminder>"):], " \t\r\n")
	}
	return strings.HasPrefix(strings.ToLower(trimmed), "time sampled while preparing turn ")
}

func isIgnoredHistoryMessage(m ChatMessage) bool {
	role := strings.ToLower(strings.TrimSpace(m.Role))
	return role == "system" || role == "developer" || isEphemeralTimestamp(m)
}

func latestDirectUserText(msgs []ChatMessage) string {
	for i := len(msgs) - 1; i >= 0; i-- {
		if !isDirectUserMessage(msgs[i]) {
			continue
		}
		text, _ := extractTextAndAttachmentCount(msgs[i].Content)
		trimmed := strings.TrimLeft(text, " \t\r\n")
		if trimmed == "" {
			continue
		}
		return trimmed
	}
	return ""
}

func wrapTag(tag, content string) string {
	if content == "" {
		return ""
	}
	return "<" + tag + ">\n" + content + "\n</" + tag + ">"
}

func imageCountTag(count int) string {
	if count <= 0 {
		return ""
	}
	if count == 1 {
		return "[1 image]"
	}
	return fmt.Sprintf("[%d images]", count)
}

func formatThreadedPrompt(body string, hasTools bool) string {
	wrapped := wrapTag("current_turn", body)
	if !hasTools {
		return wrapped
	}
	if wrapped == "" {
		return ThreadedToolsReminder
	}
	return ThreadedToolsReminder + "\n\n" + wrapped
}

func toolNamesOf(msgs []ChatMessage) map[string]string {
	names := make(map[string]string)
	for _, m := range msgs {
		if strings.ToLower(strings.TrimSpace(m.Role)) != "assistant" {
			continue
		}
		for _, tc := range m.ToolCalls {
			if tc.ID != "" && tc.Function.Name != "" {
				names[tc.ID] = tc.Function.Name
			}
		}
	}
	return names
}

func buildHead(tools []ToolDef, sysPrompt string, isAuxiliary bool) string {
	var sysParts []string
	if trimmed := strings.TrimSpace(sysPrompt); trimmed != "" {
		sysParts = append(sysParts, trimmed)
	}
	if !isAuxiliary {
		sysParts = append(sysParts, HostEnvironmentNote)
		if len(tools) > 0 {
			sysParts = append(sysParts, HostToolBridgeNote)
		}
		sysParts = append(sysParts, MarkdownLinkNote)
	}
	var parts []string
	if len(sysParts) > 0 {
		parts = append(parts, wrapTag("system_instructions", strings.Join(sysParts, "\n\n")))
	}
	if p := ToolsPreamble(tools); p != "" {
		parts = append(parts, wrapTag("available_tools", p))
	}
	return strings.Join(parts, "\n\n")
}

func extractMessageContent(content any) (string, []RawAttachment) {
	switch v := content.(type) {
	case nil:
		return "", nil
	case string:
		return v, nil
	case []any:
		var texts []string
		var atts []RawAttachment
		for idx, item := range v {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			typ, _ := m["type"].(string)
			switch typ {
			case "text", "input_text":
				if s, ok := m["text"].(string); ok && s != "" {
					texts = append(texts, s)
				}
			case "image_url", "input_image":
				rawURL := extractImageURL(m)
				if att, ok := decodeDataURL(rawURL, idx); ok {
					atts = append(atts, att)
				} else if trimmed := strings.TrimSpace(rawURL); isHTTPURL(trimmed) {
					texts = append(texts, "[image url: "+trimmed+"]")
				}
			case "file", "input_file":
				if att, ok := decodeFilePart(m, idx); ok {
					atts = append(atts, att)
				} else if filename, _ := extractFileFields(m); filename != "" {
					texts = append(texts, "[file: "+filename+"]")
				}
			case "input_audio":
				if att, ok := decodeAudioPart(m, idx); ok {
					atts = append(atts, att)
				}
			}
		}
		return strings.Join(texts, "\n"), atts
	default:
		raw, _ := json.Marshal(v)
		return string(raw), nil
	}
}

func extractImageURL(m map[string]any) string {
	var rawURL string
	switch iu := m["image_url"].(type) {
	case string:
		rawURL = iu
	case map[string]any:
		rawURL, _ = iu["url"].(string)
	}
	if rawURL == "" {
		rawURL, _ = m["url"].(string)
	}
	return rawURL
}

func isBase64DataURL(raw string) bool {
	if !strings.HasPrefix(raw, "data:") {
		return false
	}
	comma := strings.IndexByte(raw, ',')
	if comma < 0 {
		return false
	}
	return strings.Contains(raw[5:comma], ";base64") && len(strings.TrimSpace(raw[comma+1:])) > 0
}

func hasBase64Payload(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "data:") {
		return isBase64DataURL(trimmed)
	}
	return true
}

func extractFileFields(m map[string]any) (filename, fileData string) {
	var nested map[string]any
	if f, ok := m["file"].(map[string]any); ok {
		nested = f
	}
	pick := func(keys ...string) string {
		for _, src := range []map[string]any{nested, m} {
			if src == nil {
				continue
			}
			for _, k := range keys {
				if s, ok := src[k].(string); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
		}
		return ""
	}
	return pick("filename", "name"), pick("file_data", "data")
}

func extractAudioFields(m map[string]any) (dataStr, format string) {
	var nested map[string]any
	if a, ok := m["input_audio"].(map[string]any); ok {
		nested = a
	}
	pick := func(key string) string {
		for _, src := range []map[string]any{nested, m} {
			if src == nil {
				continue
			}
			if s, ok := src[key].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		return ""
	}
	return pick("data"), pick("format")
}

func mimeForFilename(name string) string {
	dot := strings.LastIndexByte(name, '.')
	if dot < 0 || dot+1 >= len(name) {
		return "application/octet-stream"
	}
	switch strings.ToLower(name[dot+1:]) {
	case "pdf":
		return "application/pdf"
	case "png":
		return "image/png"
	case "jpg", "jpeg":
		return "image/jpeg"
	case "webp":
		return "image/webp"
	case "gif":
		return "image/gif"
	case "mp3":
		return "audio/mpeg"
	case "wav":
		return "audio/wav"
	case "ogg":
		return "audio/ogg"
	case "m4a":
		return "audio/mp4"
	case "flac":
		return "audio/flac"
	case "mp4":
		return "video/mp4"
	case "webm":
		return "video/webm"
	case "mov":
		return "video/quicktime"
	case "txt":
		return "text/plain"
	case "md":
		return "text/markdown"
	case "csv":
		return "text/csv"
	case "json":
		return "application/json"
	case "xml":
		return "application/xml"
	case "html", "htm":
		return "text/html"
	default:
		return "application/octet-stream"
	}
}

func decodeRawBase64(payload string) ([]byte, bool) {
	clean := strings.NewReplacer("\r", "", "\n", "", " ", "", "\t", "").Replace(payload)
	data, err := base64.StdEncoding.DecodeString(clean)
	if err != nil || len(data) == 0 {
		return nil, false
	}
	return data, true
}

func decodeFilePart(m map[string]any, idx int) (RawAttachment, bool) {
	filename, fileData := extractFileFields(m)
	if fileData == "" {
		return RawAttachment{}, false
	}
	if strings.HasPrefix(fileData, "data:") {
		att, ok := decodeDataURL(fileData, idx)
		if !ok {
			return RawAttachment{}, false
		}
		if filename != "" {
			att.Filename = filename
			if att.MediaType == "" || att.MediaType == "application/octet-stream" {
				att.MediaType = mimeForFilename(filename)
			}
		}
		return att, true
	}
	data, ok := decodeRawBase64(fileData)
	if !ok {
		return RawAttachment{}, false
	}
	if filename == "" {
		filename = fmt.Sprintf("file-%d.bin", idx+1)
	}
	return RawAttachment{
		Data:      data,
		MediaType: mimeForFilename(filename),
		Filename:  filename,
	}, true
}

func decodeAudioPart(m map[string]any, idx int) (RawAttachment, bool) {
	dataStr, format := extractAudioFields(m)
	if dataStr == "" {
		return RawAttachment{}, false
	}
	if strings.HasPrefix(dataStr, "data:") {
		return decodeDataURL(dataStr, idx)
	}
	data, ok := decodeRawBase64(dataStr)
	if !ok {
		return RawAttachment{}, false
	}
	ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(format), "."))
	if ext == "" {
		ext = "wav"
	}
	mediaType := "audio/" + ext
	switch ext {
	case "mp3":
		mediaType = "audio/mpeg"
	case "m4a":
		mediaType = "audio/mp4"
	}
	return RawAttachment{
		Data:      data,
		MediaType: mediaType,
		Filename:  fmt.Sprintf("audio-%d.%s", idx+1, ext),
	}, true
}

func attachmentTags(atts []RawAttachment, omitted bool) string {
	if len(atts) == 0 {
		return ""
	}
	imgCount := 0
	var fileNames []string
	for _, a := range atts {
		if strings.HasPrefix(strings.ToLower(a.MediaType), "image/") {
			imgCount++
		} else {
			name := a.Filename
			if name == "" {
				name = "attachment"
			}
			fileNames = append(fileNames, name)
		}
	}
	var parts []string
	if imgCount > 0 {
		if omitted {
			if imgCount == 1 {
				parts = append(parts, "[1 image omitted]")
			} else {
				parts = append(parts, fmt.Sprintf("[%d images omitted]", imgCount))
			}
		} else {
			parts = append(parts, imageCountTag(imgCount))
		}
	}
	if len(fileNames) > 0 {
		noun := "files"
		if len(fileNames) == 1 {
			noun = "file"
		}
		if omitted {
			parts = append(parts, fmt.Sprintf("[%d %s omitted: %s]", len(fileNames), noun, strings.Join(fileNames, ", ")))
		} else {
			parts = append(parts, fmt.Sprintf("[%d %s: %s]", len(fileNames), noun, strings.Join(fileNames, ", ")))
		}
	}
	return strings.Join(parts, " ")
}
func decodeDataURL(raw string, idx int) (RawAttachment, bool) {
	if !strings.HasPrefix(raw, "data:") {
		return RawAttachment{}, false
	}
	comma := strings.IndexByte(raw, ',')
	if comma < 0 {
		return RawAttachment{}, false
	}
	meta := raw[5:comma]
	payload := raw[comma+1:]
	if !strings.Contains(meta, ";base64") {
		return RawAttachment{}, false
	}
	mediaType := strings.SplitN(meta, ";", 2)[0]
	if mediaType == "" {
		mediaType = "image/png"
	}
	cleanPayload := strings.NewReplacer("\r", "", "\n", "", " ", "", "\t", "").Replace(payload)
	data, err := base64.StdEncoding.DecodeString(cleanPayload)
	if err != nil || len(data) == 0 {
		return RawAttachment{}, false
	}
	ext := "bin"
	if slash := strings.IndexByte(mediaType, '/'); slash >= 0 && slash+1 < len(mediaType) {
		ext = strings.SplitN(mediaType[slash+1:], "+", 2)[0]
		if ext == "jpeg" {
			ext = "jpg"
		}
	}
	return RawAttachment{
		Data:      data,
		MediaType: mediaType,
		Filename:  fmt.Sprintf("image-%d.%s", idx+1, ext),
	}, true
}

func formatMessageLine(m ChatMessage, toolNames map[string]string) (string, []RawAttachment) {
	text, atts := extractMessageContent(m.Content)
	return formatMessageLineWithContent(m, text, atts, toolNames, false), atts
}

func formatMessageLineWithContent(m ChatMessage, text string, atts []RawAttachment, toolNames map[string]string, omitted bool) string {
	role := strings.ToLower(strings.TrimSpace(m.Role))
	switch role {
	case "assistant":
		var parts []string
		if strings.TrimSpace(text) != "" {
			parts = append(parts, "Assistant: "+text)
		}
		for _, tc := range m.ToolCalls {
			id := ""
			if tc.ID != "" {
				id = " [" + tc.ID + "]"
			}
			parts = append(parts, fmt.Sprintf("Assistant called %s%s(%s)", tc.Function.Name, id, tc.Function.Arguments))
		}
		return strings.Join(parts, "\n")
	case "tool":
		callName := m.Name
		if callName == "" && m.ToolCallID != "" && toolNames != nil {
			callName = toolNames[m.ToolCallID]
		}
		label := "Tool result"
		if callName != "" && m.ToolCallID != "" {
			label += " from " + callName + " (" + m.ToolCallID + ")"
		} else if callName != "" {
			label += " from " + callName
		} else if m.ToolCallID != "" {
			label += " from " + m.ToolCallID
		}
		pic := attachmentTags(atts, omitted)
		body := text
		switch {
		case body == "" && pic == "":
			body = "(empty)"
		case body == "":
			body = pic
		case pic != "":
			body = body + "\n" + pic
		}
		return label + ":\n" + body
	default:
		pic := attachmentTags(atts, omitted)
		if strings.TrimSpace(text) == "" && pic != "" {
			return "User: " + pic
		}
		if pic != "" {
			return "User: " + text + " " + pic
		}
		return "User: " + text
	}
}

// doubleEscapedBytes returns the exact UTF-8 byte length of s after the two
// encoding/json.Marshal passes that wrap inner[0][0] inside f.req.
func doubleEscapedBytes(s string) int {
	extra := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\', '"':
			extra += 3
		case '\n', '\r', '\t':
			extra += 2
		case '<', '>', '&':
			extra += 6
		default:
			if s[i] < 0x20 {
				extra += 6
			}
		}
	}
	return len(s) + extra
}

// truncateToLimits truncates s from the end to fit both raw UTF-8 byte and
// double-escaped byte limits without splitting a UTF-8 rune.
func truncateToLimits(s string, maxBytes, maxEscaped int) string {
	if maxBytes <= 0 || maxEscaped <= 0 || s == "" {
		return ""
	}
	if len(s) <= maxBytes && doubleEscapedBytes(s) <= maxEscaped {
		return s
	}
	lo, hi := 0, min(len(s), maxBytes)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		if doubleEscapedBytes(s[:mid]) <= maxEscaped {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	cut := lo
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// splitReplayTail performs a right-aligned split where tail is the largest
// suffix of body fitting (maxBytes, maxEscaped), snapping the cut forward to a
// paragraph or line boundary when that keeps at least half of the tail.
func splitReplayTail(body string, maxBytes, maxEscaped int) (string, string) {
	if body == "" || maxBytes <= 0 || maxEscaped <= 0 {
		return body, ""
	}
	if len(body) <= maxBytes && doubleEscapedBytes(body) <= maxEscaped {
		return "", body
	}
	minStart := len(body) - maxBytes
	if minStart < 0 {
		minStart = 0
	}
	lo, hi := minStart, len(body)
	for lo < hi {
		mid := (lo + hi) / 2
		if doubleEscapedBytes(body[mid:]) <= maxEscaped {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	start := lo
	for start < len(body) && !utf8.RuneStart(body[start]) {
		start++
	}
	if start >= len(body) {
		return body, ""
	}
	tailLen := len(body) - start
	maxSnap := tailLen / 2
	window := body[start : start+maxSnap]
	if idx := strings.Index(window, "\n\n"); idx >= 0 {
		return body[:start+idx], body[start+idx+2:]
	}
	if idx := strings.IndexByte(window, '\n'); idx >= 0 {
		return body[:start+idx], body[start+idx+1:]
	}
	return body[:start], body[start:]
}

// splitReplayEntriesTail packs whole formatted message entries from the tail
// before falling back to character-level splitReplayTail on an oversized last entry.
func splitReplayEntriesTail(entries []string, maxBytes, maxEscaped int) (string, string) {
	list := make([]string, 0, len(entries))
	for _, e := range entries {
		if e != "" {
			list = append(list, e)
		}
	}
	if len(list) == 0 {
		return "", ""
	}
	rawLens := make([]int, len(list))
	escLens := make([]int, len(list))
	// "\n\n" is 2 raw UTF-8 bytes and 6 double-JSON-escaped bytes.
	const sepRaw, sepEsc = 2, 6
	totalRaw, totalEsc := 0, 0
	for i, e := range list {
		rawLens[i] = len(e)
		escLens[i] = doubleEscapedBytes(e)
		if i > 0 {
			totalRaw += sepRaw
			totalEsc += sepEsc
		}
		totalRaw += rawLens[i]
		totalEsc += escLens[i]
	}
	if totalRaw <= maxBytes && totalEsc <= maxEscaped {
		return "", strings.Join(list, "\n\n")
	}
	if maxBytes <= 0 || maxEscaped <= 0 {
		return strings.Join(list, "\n\n"), ""
	}
	tailRaw, tailEsc := 0, 0
	tailStart := len(list)
	for i := len(list) - 1; i >= 0; i-- {
		addRaw := rawLens[i]
		addEsc := escLens[i]
		if tailStart < len(list) {
			addRaw += sepRaw
			addEsc += sepEsc
		}
		if tailRaw+addRaw > maxBytes || tailEsc+addEsc > maxEscaped {
			break
		}
		tailRaw += addRaw
		tailEsc += addEsc
		tailStart = i
	}
	if tailStart < len(list) {
		return strings.Join(list[:tailStart], "\n\n"), strings.Join(list[tailStart:], "\n\n")
	}
	lastPrefix, tail := splitReplayTail(list[len(list)-1], maxBytes, maxEscaped)
	earlier := append([]string(nil), list[:len(list)-1]...)
	if lastPrefix != "" {
		earlier = append(earlier, lastPrefix)
	}
	return strings.Join(earlier, "\n\n"), tail
}

func splitReplayChunks(prompt string, maxBytes, maxEscaped int) []string {
	if maxBytes <= 0 {
		maxBytes = ReplayChunkBytes
	}
	if maxEscaped <= 0 {
		maxEscaped = maxBytes
	}
	fits := func(s string, bLimit, eLimit int) bool {
		return len(s) <= bLimit && doubleEscapedBytes(s) <= eLimit
	}
	if fits(prompt, maxBytes, maxEscaped) {
		return []string{prompt}
	}
	var chunks []string
	rem := prompt
	for len(rem) > 0 {
		if fits(rem, maxBytes, maxEscaped) {
			chunks = append(chunks, rem)
			break
		}
		lo, hi := 1, maxBytes
		if hi > len(rem) {
			hi = len(rem)
		}
		for lo < hi {
			mid := (lo + hi + 1) / 2
			if fits(rem[:mid], maxBytes, maxEscaped) {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		cut := lo
		if cut < len(rem) {
			for cut > 0 && !utf8.RuneStart(rem[cut]) {
				cut--
			}
		}
		if cut == 0 {
			_, sz := utf8.DecodeRuneInString(rem)
			cut = sz
		}
		window := rem[:cut]
		minCut := cut / 2
		if idx := strings.LastIndex(window, "\n\n"); idx > 0 && idx >= minCut {
			chunks = append(chunks, rem[:idx])
			rem = rem[idx+2:]
			continue
		}
		if idx := strings.LastIndexByte(window, '\n'); idx > 0 && idx >= minCut {
			chunks = append(chunks, rem[:idx])
			rem = rem[idx+1:]
			continue
		}
		chunks = append(chunks, rem[:cut])
		rem = rem[cut:]
	}
	return chunks
}

func freshStartIndex(msgs []ChatMessage) int {
	for i := len(msgs) - 1; i >= 0; i-- {
		if strings.ToLower(strings.TrimSpace(msgs[i].Role)) == "assistant" {
			return i + 1
		}
	}
	return 0
}

func extractFreshEntries(fresh []ChatMessage, toolNames map[string]string, hasHistory bool) ([]string, [][]RawAttachment) {
	toolEntries := make([]string, 0)
	userTexts := make([]string, 0)
	msgAtts := make([][]RawAttachment, len(fresh))
	for i, m := range fresh {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		if role == "system" || role == "developer" {
			continue
		}
		if role == "tool" {
			line, a := formatMessageLine(m, toolNames)
			msgAtts[i] = a
			if line != "" {
				toolEntries = append(toolEntries, line)
			}
			continue
		}
		text, a := extractMessageContent(m.Content)
		msgAtts[i] = a
		if strings.TrimSpace(text) != "" {
			userTexts = append(userTexts, text)
		} else if pic := attachmentTags(a, false); pic != "" {
			userTexts = append(userTexts, pic)
		}
	}
	entries := append([]string(nil), toolEntries...)
	if len(userTexts) > 0 {
		joinedUser := strings.Join(userTexts, "\n\n")
		if hasHistory || len(toolEntries) > 0 {
			entries = append(entries, "User: "+joinedUser)
		} else {
			entries = append(entries, joinedUser)
		}
	}
	return entries, msgAtts
}

func formatFullReplayEntries(head string, msgs []ChatMessage) (string, []string, []string, []RawAttachment) {
	if len(msgs) == 0 {
		return head, nil, nil, nil
	}
	toolNames := toolNamesOf(msgs)
	freshStart := freshStartIndex(msgs)
	lastUserIdx := -1
	for i := len(msgs) - 1; i >= 0; i-- {
		if isDirectUserMessage(msgs[i]) {
			lastUserIdx = i
			break
		}
	}
	msgTexts := make([]string, len(msgs))
	msgAtts := make([][]RawAttachment, len(msgs))
	hasHistory := false
	for i := 0; i < freshStart; i++ {
		if isIgnoredHistoryMessage(msgs[i]) {
			continue
		}
		text, a := extractMessageContent(msgs[i].Content)
		msgTexts[i] = text
		role := strings.ToLower(strings.TrimSpace(msgs[i].Role))
		if role != "assistant" {
			msgAtts[i] = a
			hasHistory = true
		} else if strings.TrimSpace(text) != "" || len(msgs[i].ToolCalls) > 0 {
			hasHistory = true
		}
	}
	currentEntries, freshAtts := extractFreshEntries(msgs[freshStart:], toolNames, hasHistory)
	copy(msgAtts[freshStart:], freshAtts)
	hasAttFromLastUser := false
	if lastUserIdx >= 0 {
		for i := lastUserIdx; i < len(msgs); i++ {
			if len(msgAtts[i]) == 0 {
				continue
			}
			role := strings.ToLower(strings.TrimSpace(msgs[i].Role))
			if i >= freshStart || role == "user" {
				hasAttFromLastUser = true
				break
			}
		}
	}
	priorAttIdx := -1
	if !hasAttFromLastUser && lastUserIdx >= 0 {
		// First preserve the latest tool attachment from the current turn.
		for i := freshStart - 1; i > lastUserIdx; i-- {
			if strings.ToLower(strings.TrimSpace(msgs[i].Role)) == "tool" && len(msgAtts[i]) > 0 {
				priorAttIdx = i
				break
			}
		}
		prevUserIdx := -1
		scanned := 0
		for i := lastUserIdx - 1; priorAttIdx < 0 && i >= 0 && scanned < MaxReplayImageLookbackTurns; i-- {
			if !isDirectUserMessage(msgs[i]) {
				continue
			}
			if prevUserIdx < 0 {
				prevUserIdx = i
			}
			scanned++
			if i < freshStart && len(msgAtts[i]) > 0 {
				priorAttIdx = i
				break
			}
		}
		if priorAttIdx < 0 {
			for i := lastUserIdx - 1; i > prevUserIdx; i-- {
				if i < freshStart && strings.ToLower(strings.TrimSpace(msgs[i].Role)) == "tool" && len(msgAtts[i]) > 0 {
					priorAttIdx = i
					break
				}
			}
		}
	}
	var atts []RawAttachment
	selectedIndices := make(map[int]bool)
	for i, a := range msgAtts {
		if len(a) == 0 {
			continue
		}
		role := strings.ToLower(strings.TrimSpace(msgs[i].Role))
		if i >= freshStart || i == priorAttIdx || (lastUserIdx >= 0 && i >= lastUserIdx && role == "user") {
			selectedIndices[i] = true
			atts = append(atts, a...)
		}
	}
	historyEntries := make([]string, 0, freshStart)
	for i := 0; i < freshStart; i++ {
		if isIgnoredHistoryMessage(msgs[i]) {
			continue
		}
		line := formatMessageLineWithContent(msgs[i], msgTexts[i], msgAtts[i], toolNames, !selectedIndices[i])
		if line != "" {
			historyEntries = append(historyEntries, line)
		}
	}
	var sections []string
	if len(historyEntries) > 0 {
		sections = append(sections, wrapTag("conversation_history", strings.Join(historyEntries, "\n\n")))
	}
	if len(currentEntries) > 0 {
		sections = append(sections, wrapTag("current_turn", strings.Join(currentEntries, "\n\n")))
	}
	body := strings.Join(sections, "\n\n")
	switch {
	case head == "":
		return body, historyEntries, currentEntries, atts
	case body == "":
		return head, historyEntries, currentEntries, atts
	default:
		return head + "\n\n" + body, historyEntries, currentEntries, atts
	}
}

func formatFreshMessages(msgs []ChatMessage) (string, []RawAttachment) {
	freshStart := freshStartIndex(msgs)
	entries, freshAtts := extractFreshEntries(msgs[freshStart:], toolNamesOf(msgs), false)
	var atts []RawAttachment
	for _, a := range freshAtts {
		atts = append(atts, a...)
	}
	return strings.Join(entries, "\n\n"), atts
}

func hashString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:32]
}

func computeThreadKey(user string, msgs []ChatMessage) string {
	firstHash := ""
	fallbackHash := ""
	for _, m := range msgs {
		if isIgnoredHistoryMessage(m) {
			continue
		}
		if isDirectUserMessage(m) {
			text, attCount := extractTextAndAttachmentCount(m.Content)
			firstHash = hashString(fmt.Sprintf("%s\x00%d", text, attCount))
			break
		}
		if fallbackHash == "" && strings.ToLower(strings.TrimSpace(m.Role)) == "user" {
			text, attCount := extractTextAndAttachmentCount(m.Content)
			fallbackHash = hashString(fmt.Sprintf("%s\x00%d", text, attCount))
		}
	}
	if firstHash == "" {
		firstHash = fallbackHash
	}
	u := strings.TrimSpace(user)
	if u != "" {
		if firstHash != "" {
			return "user:" + u + ":" + firstHash
		}
		return "user:" + u
	}
	return firstHash
}

func hashMessages(msgs []ChatMessage) string {
	h := sha256.New()
	for _, m := range msgs {
		if isIgnoredHistoryMessage(m) {
			continue
		}
		text, attCount := extractTextAndAttachmentCount(m.Content)
		_, _ = fmt.Fprintf(h, "%s\x00%s\x00%s\x00%s\x00%d", strings.ToLower(strings.TrimSpace(m.Role)), m.Name, m.ToolCallID, text, attCount)
		for _, tc := range m.ToolCalls {
			_, _ = fmt.Fprintf(h, "\x00%s\x00%s\x00%s", tc.ID, tc.Function.Name, tc.Function.Arguments)
		}
		_, _ = h.Write([]byte{0xff})
	}
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func hashAssistantMessage(m ChatMessage) string {
	text, _ := extractTextAndAttachmentCount(m.Content)
	var b strings.Builder
	b.WriteString(strings.TrimSpace(text))
	for _, tc := range m.ToolCalls {
		b.WriteByte(0)
		b.WriteString(tc.Function.Name)
		b.WriteByte(0)
		b.WriteString(tc.Function.Arguments)
	}
	return hashString(b.String())
}

func (a *Adapter) matchThread(key, carID string, epoch uint64, headHash string, msgs []ChatMessage) *threadEntry {
	a.mu.Lock()
	entry, ok := a.threads[key]
	if !ok {
		a.mu.Unlock()
		return nil
	}
	if entry.CarID != carID || entry.SessionEpoch != epoch || entry.HeadHash != headHash || entry.Turns >= MaxThreadTurns || time.Since(entry.UpdatedAt) > SessionTTL {
		delete(a.threads, key)
		a.mu.Unlock()
		return nil
	}
	expectedHist := entry.HistoryHash
	expectedLast := entry.LastAssistHash
	entryCopy := *entry
	a.mu.Unlock()

	// Verify prior history prefix and last assistant message match the saved thread.
	lastAssist := -1
	for i := len(msgs) - 1; i >= 0; i-- {
		if strings.ToLower(strings.TrimSpace(msgs[i].Role)) == "assistant" {
			lastAssist = i
			break
		}
	}
	if lastAssist < 0 || hashMessages(msgs[:lastAssist]) != expectedHist || (expectedLast != "" && hashAssistantMessage(msgs[lastAssist]) != expectedLast) {
		a.dropThread(key)
		return nil
	}
	return &entryCopy
}

func (a *Adapter) saveThread(key, carID string, epoch uint64, conv, respID, headHash string, msgs []ChatMessage, res *ChatResult) {
	assistMsg := ChatMessage{Role: "assistant", Content: res.Content, ToolCalls: res.ToolCalls}
	histHash := hashMessages(msgs)
	lastAssistHash := hashAssistantMessage(assistMsg)
	now := time.Now()

	a.mu.Lock()
	defer a.mu.Unlock()
	turns := 1
	if prev, ok := a.threads[key]; ok && prev.Conv == conv {
		turns = prev.Turns + 1
	}
	a.threads[key] = &threadEntry{
		CarID:          carID,
		SessionEpoch:   epoch,
		Conv:           conv,
		Resp:           respID,
		HeadHash:       headHash,
		HistoryHash:    histHash,
		LastAssistHash: lastAssistHash,
		Turns:          turns,
		UpdatedAt:      now,
	}
	if len(a.threads) > MaxCachedThreads {
		var oldestKey string
		var oldestAt time.Time
		for k, e := range a.threads {
			if now.Sub(e.UpdatedAt) > SessionTTL {
				delete(a.threads, k)
				continue
			}
			if oldestKey == "" || e.UpdatedAt.Before(oldestAt) {
				oldestKey = k
				oldestAt = e.UpdatedAt
			}
		}
		if len(a.threads) > MaxCachedThreads && oldestKey != "" {
			delete(a.threads, oldestKey)
		}
	}
}

func (a *Adapter) dropThread(key string) {
	a.mu.Lock()
	delete(a.threads, key)
	a.mu.Unlock()
}

func estimateTextTokens(s string) int {
	if len(s) == 0 {
		return 0
	}
	return (len(s) + 3) / 4
}

func estimateContextTokens(head string, msgs []ChatMessage) int {
	bytes := len(head)
	for _, m := range msgs {
		text, attCount := extractTextAndAttachmentCount(m.Content)
		bytes += len(text) + 16
		for _, tc := range m.ToolCalls {
			bytes += len(tc.Function.Name) + len(tc.Function.Arguments) + 16
		}
		bytes += attCount * 1024
	}
	if bytes == 0 {
		return 0
	}
	return (bytes + 3) / 4
}

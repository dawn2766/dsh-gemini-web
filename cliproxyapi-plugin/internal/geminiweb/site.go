package geminiweb

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

	rpcPath = "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate"

	UpstreamCodeAccountUnavailable = 1061
	UpstreamCodeThreadDead         = 1097
	UpstreamCodeRateLimit          = 1155
	UpstreamCodeInvalidArg         = 3
	UpstreamCodeDeadlineExceeded   = 4
	UpstreamCodeResourceExhausted  = 8
	UpstreamCodeInternal           = 13
	UpstreamCodeUnavailable        = 14
	UpstreamCodeUnauthenticated    = 16

	MaxRequestBytes = 10*1024*1024 - 1024
	StallTimeout    = 90 * time.Second
)

var (
	quotaCodes = map[int]bool{1003: true, 1173: true}

	authMsgRE         = regexp.MustCompile(`(?i)login|auth|unauthoriz|token|session|登录|认证|凭证`)
	contentRefusalRE  = regexp.MustCompile(`(?i)敏感词|违禁内容|sensitive words?|prohibited content`)
	contextOverflowRE = regexp.MustCompile(`(?i)context.{0,24}(?:length|window|limit|exceed)|prompt.{0,20}too\s+long|payload\s+too\s+large|request\s+entity\s+too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:token|length|size|context)|输入过长|上下文超限|超出.{0,12}(?:长度|限制|上限)`)

	atTokenRE   = regexp.MustCompile(`"SNlM0e":"([^"]+)"`)
	fsidTokenRE = regexp.MustCompile(`"FdrFJe":"([^"]+)"`)
	blTokenRE   = regexp.MustCompile(`"cfb2h":"([^"]+)"`)
)

// ModeOf maps a model suffix or full model id to the site's slot-14 mode code.
func ModeOf(model string) int {
	suffix := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(model)), "gemini-")
	switch suffix {
	case "hydrogen":
		return 1
	case "neon":
		return 3
	default:
		return 6
	}
}

// LevelOf maps a thinking level string to the site's slot-15 / inner[80] code.
func LevelOf(model, level string) int {
	suffix := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(model)), "gemini-")
	if suffix == "auto" || suffix == "" {
		return 0
	}
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "low":
		return 1
	case "medium":
		return 4
	case "high", "max":
		return 2
	default:
		return 0
	}
}

// PageTokens holds the tokens scraped from /app/ for a car session.
type PageTokens struct {
	AtToken string `json:"at"`
	Fsid    string `json:"fsid"`
	Bl      string `json:"bl"`
}

// CarUsageWindow represents one usage meter returned by /frontend-api/geminiCarpage.
type CarUsageWindow struct {
	RemainingPercent *float64 `json:"remaining_percent"`
}

// CarUsage holds five-hour and weekly quota meters.
type CarUsage struct {
	FiveHour *CarUsageWindow `json:"five_hour"`
	Weekly   *CarUsageWindow `json:"weekly"`
}

// Car describes one Gemini-Web car (account instance).
type Car struct {
	CarID          string    `json:"carID"`
	Status         any       `json:"status"`
	ClearsInUsage  any       `json:"clears_in_usage"`
	IsUltra        bool      `json:"isUltra"`
	Usage          *CarUsage `json:"usage"`
}

func toFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(n), 64)
		return f, err == nil
	default:
		return 0, false
	}
}

// RemainingPercent returns the minimum remaining percentage across usage windows.
func (c Car) RemainingPercent() float64 {
	five := 100.0
	weekly := 100.0
	if c.Usage != nil {
		if c.Usage.FiveHour != nil && c.Usage.FiveHour.RemainingPercent != nil {
			five = *c.Usage.FiveHour.RemainingPercent
		}
		if c.Usage.Weekly != nil && c.Usage.Weekly.RemainingPercent != nil {
			weekly = *c.Usage.Weekly.RemainingPercent
		}
	}
	if five < weekly {
		return five
	}
	return weekly
}

// UsableCars filters out unavailable, clearing, Ultra, or exhausted cars and sorts
// descending by remaining percentage.
func UsableCars(cars []Car) []Car {
	usable := make([]Car, 0, len(cars))
	for _, car := range cars {
		if strings.TrimSpace(car.CarID) == "" {
			continue
		}
		st, ok := toFloat(car.Status)
		if !ok || st != 1 {
			continue
		}
		if clears, ok := toFloat(car.ClearsInUsage); ok && clears > 0 {
			continue
		}
		if car.IsUltra {
			continue
		}
		if car.RemainingPercent() <= 0 {
			continue
		}
		usable = append(usable, car)
	}
	sort.SliceStable(usable, func(i, j int) bool {
		return usable[i].RemainingPercent() > usable[j].RemainingPercent()
	})
	return usable
}

// MergeCookies merges raw Set-Cookie headers into an existing cookie list (newest wins).
func MergeCookies(existing []string, setCookies []string) []string {
	order := make([]string, 0, len(existing)+len(setCookies))
	vals := make(map[string]string, len(existing)+len(setCookies))
	add := func(raw string) {
		pair := strings.TrimSpace(strings.SplitN(raw, ";", 2)[0])
		if pair == "" {
			return
		}
		eq := strings.IndexByte(pair, '=')
		if eq <= 0 {
			return
		}
		name := strings.TrimSpace(pair[:eq])
		if _, seen := vals[name]; !seen {
			order = append(order, name)
		}
		vals[name] = pair
	}
	for _, c := range existing {
		add(c)
	}
	for _, c := range setCookies {
		add(c)
	}
	out := make([]string, 0, len(order))
	for _, name := range order {
		out = append(out, vals[name])
	}
	return out
}

// CookieHeader joins a cookie list into an HTTP Cookie header value.
func CookieHeader(cookies []string) string {
	return strings.Join(cookies, "; ")
}

// UploadedAttachment represents a file uploaded via /gemini/push/upload/.
type UploadedAttachment struct {
	Blob      string
	MediaType string
	Filename  string
}

// StreamUpdate is emitted whenever thinking steps or answer text grow.
type StreamUpdate struct {
	Steps string
	Text  string
}

// StreamResult is the final result of one StreamGenerate RPC.
type StreamResult struct {
	Steps   string
	Text    string
	Conv    string
	Resp    string
	RCID    string
	Cookies []string
}

// StreamGenerateRequest holds parameters for one StreamGenerate RPC.
type StreamGenerateRequest struct {
	Base        string
	Cookies     []string
	Tokens      PageTokens
	Prompt      string
	Model       string
	Level       string
	Language    string
	Conv        string
	Resp        string
	Attachments []UploadedAttachment
	OnGrow      func(StreamUpdate)
}

// SiteClient talks to the Gemini-Web HTTP site directly.
type SiteClient struct {
	HTTP *http.Client
}

// NewSiteClient creates a SiteClient with an optional proxy URL.
func NewSiteClient(proxyURL string) (*SiteClient, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 64
	transport.MaxIdleConnsPerHost = 32
	transport.IdleConnTimeout = 90 * time.Second
	if strings.TrimSpace(proxyURL) != "" {
		u, err := url.Parse(strings.TrimSpace(proxyURL))
		if err != nil {
			return nil, fmt.Errorf("invalid proxy_url")
		}
		transport.Proxy = http.ProxyURL(u)
	}
	// Do not follow redirects automatically with a shared jar; we manage Cookie headers explicitly.
	return &SiteClient{
		HTTP: &http.Client{
			Transport: transport,
		},
	}, nil
}

// CloseIdleConnections closes idle HTTP connections held by this client.
func (c *SiteClient) CloseIdleConnections() {
	if c != nil && c.HTTP != nil {
		c.HTTP.CloseIdleConnections()
	}
}

func (c *SiteClient) httpClient() *http.Client {
	if c != nil && c.HTTP != nil {
		return c.HTTP
	}
	return http.DefaultClient
}

func (c *SiteClient) doWithRetry(ctx context.Context, buildReq func(context.Context) (*http.Request, error), tries int, timeout time.Duration) (*http.Response, error) {
	if tries < 1 {
		tries = 1
	}
	var lastErr error
	for attempt := 0; attempt < tries; attempt++ {
		reqCtx, cancel := context.WithTimeout(ctx, timeout)
		req, err := buildReq(reqCtx)
		if err != nil {
			cancel()
			return nil, err
		}
		resp, err := c.httpClient().Do(req)
		if err == nil {
			if resp.StatusCode >= 500 && attempt+1 < tries {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
				cancel()
				lastErr = &Error{Code: CodeServer, HTTPStatus: resp.StatusCode, Message: fmt.Sprintf("HTTP %d", resp.StatusCode), Retryable: true}
				if !sleepCtx(ctx, jitteredDelay(time.Duration(attempt+1)*300*time.Millisecond)) {
					return nil, ctx.Err()
				}
				continue
			}
			// Wrap body so cancel runs when body closes.
			resp.Body = &cancelReadCloser{ReadCloser: resp.Body, cancel: cancel}
			return resp, nil
		}
		cancel()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		code := CodeTransport
		if reqCtx.Err() == context.DeadlineExceeded {
			code = CodeTimeout
		}
		lastErr = &Error{Code: code, Message: err.Error(), Retryable: true, Cause: err}
		if attempt+1 < tries {
			if !sleepCtx(ctx, jitteredDelay(time.Duration(attempt+1)*300*time.Millisecond)) {
				return nil, ctx.Err()
			}
		}
	}
	return nil, lastErr
}

func jitteredDelay(base time.Duration) time.Duration {
	if base <= 0 {
		return 0
	}
	// ±20% jitter using crypto-backed randomReqID to avoid retry thundering herds.
	factor := 0.8 + float64(randomReqID()%401)/1000.0
	return time.Duration(float64(base) * factor)
}

func readBoundedBody(ctx context.Context, r io.Reader, limit int64, what string) ([]byte, error) {
	body, err := io.ReadAll(io.LimitReader(r, limit))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &Error{Code: CodeTransport, Message: fmt.Sprintf("%s body read failed: %v", what, err), Retryable: true, Cause: err}
	}
	return body, nil
}

type cancelReadCloser struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelReadCloser) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func trimBase(base string) string {
	return strings.TrimRight(strings.TrimSpace(base), "/")
}

// Login authenticates with /frontend-api/login and returns the initial session cookies.
func (c *SiteClient) Login(ctx context.Context, base, userToken, password string) ([]string, error) {
	base = trimBase(base)
	payload, err := json.Marshal(map[string]string{
		"userToken": userToken,
		"password":  password,
	})
	if err != nil {
		return nil, err
	}
	resp, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(rctx, http.MethodPost, base+"/frontend-api/login", bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", UserAgent)
		return req, nil
	}, 4, 20*time.Second)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, rerr := readBoundedBody(ctx, resp.Body, 256*1024, "login")
	if rerr != nil {
		return nil, rerr
	}
	if resp.StatusCode != http.StatusOK {
		return nil, classifyHTTPError(resp.StatusCode, string(body), "login", false, false)
	}
	var parsed struct {
		Code    int    `json:"code"`
		Msg     string `json:"msg"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		if bytes.HasPrefix(bytes.TrimSpace(body), []byte("<")) {
			return nil, &Error{Code: CodeAuth, Message: "login returned HTML instead of JSON"}
		}
		return nil, &Error{Code: CodeServer, Message: "login returned non-JSON response", Retryable: true}
	}
	cookies := MergeCookies(nil, resp.Header.Values("Set-Cookie"))
	if parsed.Code != 1 || len(cookies) == 0 {
		msg := parsed.Msg
		if msg == "" {
			msg = parsed.Message
		}
		if msg == "" {
			msg = fmt.Sprintf("login rejected (code=%d)", parsed.Code)
		}
		return nil, &Error{Code: CodeAuth, UpstreamCode: parsed.Code, Message: msg}
	}
	return cookies, nil
}

// ListCars paginates /frontend-api/geminiCarpage and returns all cars.
func (c *SiteClient) ListCars(ctx context.Context, base string, cookies []string) ([]Car, error) {
	base = trimBase(base)
	var all []Car
	for page := 1; page <= 10; page++ {
		payload, _ := json.Marshal(map[string]int{"page": page, "size": 200})
		resp, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
			req, err := http.NewRequestWithContext(rctx, http.MethodPost, base+"/frontend-api/geminiCarpage", bytes.NewReader(payload))
			if err != nil {
				return nil, err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("User-Agent", UserAgent)
			req.Header.Set("Cookie", CookieHeader(cookies))
			return req, nil
		}, 4, 20*time.Second)
		if err != nil {
			return nil, err
		}
		body, rerr := readBoundedBody(ctx, resp.Body, 2*1024*1024, "car list")
		_ = resp.Body.Close()
		if rerr != nil {
			return nil, rerr
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, classifyHTTPError(resp.StatusCode, string(body), "car list", false, false)
		}
		var parsed struct {
			Code    int    `json:"code"`
			Msg     string `json:"msg"`
			Message string `json:"message"`
			Data    struct {
				List       []Car `json:"list"`
				Total      int   `json:"total"`
				Pagination *struct {
					Total int `json:"total"`
				} `json:"pagination"`
			} `json:"data"`
		}
		if err := json.Unmarshal(body, &parsed); err != nil {
			if bytes.HasPrefix(bytes.TrimSpace(body), []byte("<")) {
				return nil, &Error{Code: CodeAuth, Message: "car list returned HTML instead of JSON"}
			}
			return nil, &Error{Code: CodeServer, Message: "car list returned non-JSON", Retryable: true}
		}
		if len(parsed.Data.List) == 0 && parsed.Code != 1 && parsed.Code != 200 {
			msg := parsed.Msg
			if msg == "" {
				msg = parsed.Message
			}
			if parsed.Code == 401 || parsed.Code == 403 || authMsgRE.MatchString(msg) {
				return nil, &Error{Code: CodeAuth, UpstreamCode: parsed.Code, Message: msg}
			}
			if parsed.Code == 429 {
				return nil, &Error{Code: CodeRateLimit, UpstreamCode: parsed.Code, Message: msg, Retryable: true}
			}
			return nil, &Error{Code: CodeServer, UpstreamCode: parsed.Code, Message: msg, Retryable: true}
		}
		all = append(all, parsed.Data.List...)
		total := parsed.Data.Total
		if parsed.Data.Pagination != nil && parsed.Data.Pagination.Total > 0 {
			total = parsed.Data.Pagination.Total
		}
		if len(parsed.Data.List) == 0 || total <= len(all) {
			break
		}
	}
	return all, nil
}

// EnterCar binds the session jar to a specific car and returns updated cookies.
func (c *SiteClient) EnterCar(ctx context.Context, base string, cookies []string, carID, carType string) ([]string, error) {
	base = trimBase(base)
	if carType == "" {
		carType = "gemini"
	}
	u := fmt.Sprintf("%s/auth/loginSession?carid=%s&carType=%s", base, url.QueryEscape(carID), url.QueryEscape(carType))
	resp, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(rctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Cookie", CookieHeader(cookies))
		return req, nil
	}, 2, 20*time.Second)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, rerr := readBoundedBody(ctx, resp.Body, 256*1024, "enter car")
	if rerr != nil {
		return nil, rerr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, classifyHTTPError(resp.StatusCode, string(body), "enter car", false, false)
	}
	var parsed struct {
		Code    int    `json:"code"`
		Msg     string `json:"msg"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		if bytes.HasPrefix(bytes.TrimSpace(body), []byte("<")) {
			return nil, &Error{Code: CodeAuth, Message: "enter car returned HTML instead of JSON"}
		}
		return nil, &Error{Code: CodeServer, Message: "enter car returned non-JSON", Retryable: true}
	}
	if parsed.Code != 1 {
		msg := parsed.Msg
		if msg == "" {
			msg = parsed.Message
		}
		if parsed.Code == 401 || parsed.Code == 403 || authMsgRE.MatchString(msg) {
			return nil, &Error{Code: CodeAuth, UpstreamCode: parsed.Code, Message: msg}
		}
		if parsed.Code == 429 {
			return nil, &Error{Code: CodeRateLimit, UpstreamCode: parsed.Code, Message: msg, Retryable: true}
		}
		if parsed.Code >= 500 {
			return nil, &Error{Code: CodeServer, UpstreamCode: parsed.Code, Message: msg, Retryable: true, CarScoped: false}
		}
		return nil, &Error{Code: CodeServer, UpstreamCode: parsed.Code, Message: msg, Retryable: true, CarScoped: true}
	}
	return MergeCookies(cookies, resp.Header.Values("Set-Cookie")), nil
}

// ScrapeTokens streams /app/ until SNlM0e (at), FdrFJe (fsid), and cfb2h (bl) are found.
func (c *SiteClient) ScrapeTokens(ctx context.Context, base string, cookies []string) (PageTokens, []string, error) {
	base = trimBase(base)
	resp, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(rctx, http.MethodGet, base+"/app/", nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Cookie", CookieHeader(cookies))
		return req, nil
	}, 2, 20*time.Second)
	if err != nil {
		return PageTokens{}, nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return PageTokens{}, nil, classifyHTTPError(resp.StatusCode, "", "app page", false, false)
	}
	var tokens PageTokens
	buf := make([]byte, 32*1024)
	tail := ""
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			window := tail + string(buf[:n])
			if tokens.AtToken == "" {
				if m := atTokenRE.FindStringSubmatch(window); len(m) == 2 {
					tokens.AtToken = m[1]
				}
			}
			if tokens.Fsid == "" {
				if m := fsidTokenRE.FindStringSubmatch(window); len(m) == 2 {
					tokens.Fsid = m[1]
				}
			}
			if tokens.Bl == "" {
				if m := blTokenRE.FindStringSubmatch(window); len(m) == 2 {
					tokens.Bl = m[1]
				}
			}
			if tokens.AtToken != "" && tokens.Fsid != "" && tokens.Bl != "" {
				break
			}
			if len(window) > 512 {
				tail = window[len(window)-512:]
			} else {
				tail = window
			}
		}
		if rerr != nil {
			if rerr == io.EOF {
				break
			}
			if ctx.Err() != nil {
				return PageTokens{}, nil, ctx.Err()
			}
			return PageTokens{}, nil, &Error{Code: CodeTransport, Message: rerr.Error(), Retryable: true, Cause: rerr}
		}
	}
	if tokens.AtToken == "" || tokens.Fsid == "" || tokens.Bl == "" {
		return PageTokens{}, nil, &Error{Code: CodeAuth, Message: "missing page tokens from /app/"}
	}
	return tokens, MergeCookies(cookies, resp.Header.Values("Set-Cookie")), nil
}

// UploadMedia performs Gemini-Web's 2-step resumable upload.
func (c *SiteClient) UploadMedia(ctx context.Context, base string, cookies []string, data []byte, filename, mediaType string) (UploadedAttachment, error) {
	base = trimBase(base)
	if filename == "" {
		filename = "attachment.bin"
	}
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	// Step 1: start upload
	startBody := []byte("File name: " + filename)
	resp1, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(rctx, http.MethodPost, base+"/gemini/push/upload/", bytes.NewReader(startBody))
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Cookie", CookieHeader(cookies))
		req.Header.Set("Origin", base)
		req.Header.Set("Referer", base+"/")
		req.Header.Set("push-id", "feeds/mcudyrk2a4khkz")
		req.Header.Set("x-tenant-id", "bard-storage")
		req.Header.Set("x-goog-upload-protocol", "resumable")
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8")
		req.Header.Set("x-goog-upload-command", "start")
		req.Header.Set("x-goog-upload-header-content-length", strconv.Itoa(len(data)))
		return req, nil
	}, 2, 20*time.Second)
	if err != nil {
		return UploadedAttachment{}, err
	}
	_, _ = io.Copy(io.Discard, resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode < 200 || resp1.StatusCode >= 300 {
		return UploadedAttachment{}, classifyHTTPError(resp1.StatusCode, "", "upload start", false, false)
	}
	uploadURL := strings.TrimSpace(resp1.Header.Get("x-goog-upload-url"))
	if uploadURL == "" {
		return UploadedAttachment{}, &Error{Code: CodeServer, HTTPStatus: resp1.StatusCode, Message: "missing x-goog-upload-url"}
	}

	// Step 2: upload and finalize
	secs := 20 + int(math.Ceil(float64(len(data))/(512*1024)))
	if secs < 30 {
		secs = 30
	}
	if secs > 300 {
		secs = 300
	}
	resp2, err := c.doWithRetry(ctx, func(rctx context.Context) (*http.Request, error) {
		req, err := http.NewRequestWithContext(rctx, http.MethodPost, uploadURL, bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Cookie", CookieHeader(cookies))
		req.Header.Set("Origin", base)
		req.Header.Set("Referer", base+"/")
		req.Header.Set("push-id", "feeds/mcudyrk2a4khkz")
		req.Header.Set("x-tenant-id", "bard-storage")
		req.Header.Set("x-goog-upload-protocol", "resumable")
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded;charset=utf-8")
		req.Header.Set("x-goog-upload-command", "upload, finalize")
		req.Header.Set("x-goog-upload-offset", "0")
		return req, nil
	}, 2, time.Duration(secs)*time.Second)
	if err != nil {
		return UploadedAttachment{}, err
	}
	defer resp2.Body.Close()
	body2, rerr := readBoundedBody(ctx, resp2.Body, 64*1024, "upload finalize")
	if rerr != nil {
		return UploadedAttachment{}, rerr
	}
	if resp2.StatusCode < 200 || resp2.StatusCode >= 300 {
		return UploadedAttachment{}, classifyHTTPError(resp2.StatusCode, string(body2), "upload finalize", false, false)
	}
	blob := strings.TrimSpace(string(body2))
	if !strings.HasPrefix(blob, "/") {
		return UploadedAttachment{}, &Error{Code: CodeServer, HTTPStatus: resp2.StatusCode, Message: "invalid upload blob path"}
	}
	return UploadedAttachment{Blob: blob, MediaType: mediaType, Filename: filename}, nil
}

// BuildInner constructs the 99-slot sparse JSON array expected by StreamGenerate.
func BuildInner(prompt, language, conv, resp string, level int, attachments []UploadedAttachment) []any {
	if language == "" {
		language = "zh-CN"
	}
	var images any
	if len(attachments) > 0 {
		arr := make([]any, 0, len(attachments))
		for _, a := range attachments {
			arr = append(arr, []any{
				[]any{a.Blob, 1, nil, a.MediaType, newUUID()},
				a.Filename, nil, nil, nil, nil, nil, nil, []any{0},
			})
		}
		images = arr
	}
	inner := make([]any, 99)
	inner[0] = []any{prompt, 0, nil, images, nil, nil, 0}
	inner[1] = []any{language}
	if conv != "" && resp != "" {
		inner[2] = []any{conv, resp}
	}
	inner[6] = []any{1}
	inner[7] = 1
	inner[10] = 1
	inner[11] = 0
	inner[18] = 0
	inner[27] = 1
	inner[30] = []any{4, 27, 28, 16, 19, 12}
	inner[41] = []any{2}
	inner[49] = 0
	inner[53] = 0
	inner[61] = []any{}
	inner[68] = 2
	if level > 0 {
		inner[80] = level
		inner[96] = 1
	}
	return inner
}

func buildJspbHeader(language string, mode, level int) string {
	if language == "" {
		language = "zh-CN"
	}
	slots := make([]any, 20)
	slots[0] = 1
	slots[6] = language
	slots[14] = mode
	if level > 0 {
		slots[15] = level
	}
	slots[16] = strings.ToUpper(newUUID())
	raw, _ := json.Marshal(slots)
	return string(raw)
}

func randomReqID() int {
	n, err := rand.Int(rand.Reader, big.NewInt(900000))
	if err != nil {
		return 100000
	}
	return 100000 + int(n.Int64())
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// StreamGenerate invokes the StreamGenerate RPC and streams thinking/answer deltas.
func (c *SiteClient) StreamGenerate(ctx context.Context, req StreamGenerateRequest) (*StreamResult, error) {
	base := trimBase(req.Base)
	lang := req.Language
	if lang == "" {
		lang = "zh-CN"
	}
	mode := ModeOf(req.Model)
	level := LevelOf(req.Model, req.Level)
	inner := BuildInner(req.Prompt, lang, req.Conv, req.Resp, level, req.Attachments)
	innerJSON, err := json.Marshal(inner)
	if err != nil {
		return nil, err
	}
	outerJSON, err := json.Marshal([]any{nil, string(innerJSON)})
	if err != nil {
		return nil, err
	}
	form := url.Values{}
	form.Set("at", req.Tokens.AtToken)
	form.Set("f.req", string(outerJSON))
	encodedBody := form.Encode()
	if len(encodedBody) > MaxRequestBytes {
		return nil, &Error{Code: CodeContextWindowExceeded, Message: fmt.Sprintf("request body %d bytes exceeds limit %d", len(encodedBody), MaxRequestBytes)}
	}

	hasNonImage := false
	for _, a := range req.Attachments {
		if !strings.HasPrefix(a.MediaType, "image/") {
			hasNonImage = true
			break
		}
	}
	minSecs := 45
	if hasNonImage {
		minSecs = 90
	}
	headerSecs := 45 + len(encodedBody)/20000
	if headerSecs < minSecs {
		headerSecs = minSecs
	}
	if headerSecs > 120 {
		headerSecs = 120
	}

	q := url.Values{}
	q.Set("bl", req.Tokens.Bl)
	q.Set("f.sid", req.Tokens.Fsid)
	q.Set("hl", lang)
	q.Set("_reqid", strconv.Itoa(randomReqID()))
	q.Set("rt", "c")
	endpoint := base + rpcPath + "?" + q.Encode()

	// Use a header-phase timer; once headers arrive we switch to per-read stall deadlines.
	streamCtx, cancelStream := context.WithCancel(ctx)
	defer cancelStream()
	var headerDone, headerTimedOut atomic.Bool
	headerTimer := time.AfterFunc(time.Duration(headerSecs)*time.Second, func() {
		if headerDone.CompareAndSwap(false, true) {
			headerTimedOut.Store(true)
			cancelStream()
		}
	})

	httpReq, err := http.NewRequestWithContext(streamCtx, http.MethodPost, endpoint, strings.NewReader(encodedBody))
	if err != nil {
		headerDone.Store(true)
		headerTimer.Stop()
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/x-www-form-urlencoded;charset=utf-8")
	httpReq.Header.Set("User-Agent", UserAgent)
	httpReq.Header.Set("Cookie", CookieHeader(req.Cookies))
	httpReq.Header.Set("Origin", base)
	httpReq.Header.Set("Referer", base+"/app/")
	httpReq.Header.Set("x-same-domain", "1")
	httpReq.Header.Set("x-goog-ext-525001261-jspb", buildJspbHeader(lang, mode, level))
	httpReq.Header.Set("x-goog-ext-73010989-jspb", "[0]")
	httpReq.Header.Set("x-goog-ext-73010990-jspb", "[0,0,0]")

	resp, err := c.httpClient().Do(httpReq)
	headerDone.Store(true)
	headerTimer.Stop()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if headerTimedOut.Load() || streamCtx.Err() != nil {
			return nil, &Error{Code: CodeTimeout, Message: "StreamGenerate header timeout", Retryable: true, Cause: err}
		}
		return nil, &Error{Code: CodeTransport, Message: err.Error(), Retryable: true, Cause: err}
	}
	defer resp.Body.Close()
	if headerTimedOut.Load() {
		return nil, &Error{Code: CodeTimeout, Message: "StreamGenerate header timeout", Retryable: true}
	}

	mergedCookies := MergeCookies(req.Cookies, resp.Header.Values("Set-Cookie"))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		bodyText := string(bodyBytes)
		return nil, classifyHTTPError(resp.StatusCode, bodyText, "StreamGenerate", true, true)
	}

	if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/html") {
		return nil, &Error{Code: CodeAuth, HTTPStatus: resp.StatusCode, Message: "StreamGenerate returned HTML (session expired)"}
	}

	var (
		scanner    FrameScanner
		steps      string
		text       string
		conv       string
		respID     string
		rcid       string
		rawHead    strings.Builder
		upCode     int
		upMsg      string
		upER       bool
	)

	buf := make([]byte, 16*1024)
	var stallActive, stallTimedOut atomic.Bool
	stallTimer := time.AfterFunc(StallTimeout, func() {
		if stallActive.CompareAndSwap(true, false) {
			stallTimedOut.Store(true)
			cancelStream()
		}
	})
	defer stallTimer.Stop()
	for {
		stallActive.Store(true)
		stallTimer.Reset(StallTimeout)
		n, rerr := resp.Body.Read(buf)
		stallActive.Store(false)
		stallTimer.Stop()
		if n > 0 {
			chunk := string(buf[:n])
			if rawHead.Len() < 512 {
				rem := 512 - rawHead.Len()
				if len(chunk) < rem {
					rem = len(chunk)
				}
				rawHead.WriteString(chunk[:rem])
			}
			frames := scanner.Push(chunk)
			for _, frame := range frames {
				for _, rowAny := range frame {
					row, ok := rowAny.([]any)
					if !ok || len(row) == 0 {
						continue
					}
					kind, _ := row[0].(string)
					switch kind {
					case "er":
						if len(row) > 5 {
							if code, ok := toFloat(row[5]); ok {
								upCode = int(code)
							}
						}
						if len(row) > 6 {
							if s, ok := row[6].(string); ok {
								upMsg = truncate(s, 160)
							}
						}
						upER = true
					case "wrb.fr":
						if len(row) <= 2 {
							continue
						}
						payloadStr, isStr := row[2].(string)
						if !isStr {
							code, msg := extractWrbError(row)
							if code != 0 {
								upCode = code
								upMsg = msg
							}
							continue
						}
						var data []any
						if err := json.Unmarshal([]byte(payloadStr), &data); err != nil {
							continue
						}
						if len(data) > 1 {
							if meta, ok := data[1].([]any); ok {
								if len(meta) > 0 {
									if s, ok := meta[0].(string); ok && s != "" {
										conv = s
									}
								}
								if len(meta) > 1 {
									if s, ok := meta[1].(string); ok && s != "" {
										respID = s
									}
								}
							}
						}
						if len(data) > 4 {
							if cands, ok := data[4].([]any); ok && len(cands) > 0 {
								if cand, ok := cands[0].([]any); ok {
									if len(cand) > 0 {
										if s, ok := cand[0].(string); ok && s != "" {
											rcid = s
										}
									}
									grew := false
									if nextSteps := StepsOf(cand); len(nextSteps) > len(steps) {
										steps = nextSteps
										grew = true
									}
									if nextText := AnswerOf(cand); len(nextText) > len(text) {
										text = nextText
										grew = true
									}
									if grew && req.OnGrow != nil {
										req.OnGrow(StreamUpdate{Steps: steps, Text: text})
									}
								}
							}
						}
					}
				}
			}
		}
		if rerr != nil {
			if rerr == io.EOF {
				break
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if stallTimedOut.Load() || streamCtx.Err() != nil {
				return nil, &Error{Code: CodeTimeout, Message: "StreamGenerate stall timeout", Retryable: true, Cause: rerr}
			}
			return nil, &Error{Code: CodeTransport, Message: rerr.Error(), Retryable: true, Cause: rerr}
		}
	}

	if text == "" {
		if upCode != 0 {
			return nil, classifyUpstreamError(upCode, upMsg, upER)
		}
		if headErr := classifyEmptyHead(rawHead.String()); headErr != nil {
			return nil, headErr
		}
		return nil, &Error{Code: CodeEmpty, Message: "StreamGenerate returned empty response", Retryable: true}
	}

	return &StreamResult{
		Steps:   steps,
		Text:    text,
		Conv:    conv,
		Resp:    respID,
		RCID:    rcid,
		Cookies: mergedCookies,
	}, nil
}

func extractWrbError(row []any) (int, string) {
	raw, _ := json.Marshal(row)
	if m := bardErrorInfoRE.FindSubmatch(raw); len(m) == 3 {
		if code, err := strconv.Atoi(string(m[1])); err == nil {
			return code, truncate(string(m[2]), 160)
		}
	}
	if len(row) > 5 {
		if arr, ok := row[5].([]any); ok && len(arr) > 0 {
			if code, ok := toFloat(arr[0]); ok {
				msg := ""
				if len(row) > 6 {
					if s, ok := row[6].(string); ok {
						msg = s
					}
				}
				if msg == "" && len(arr) > 1 {
					if s, ok := arr[1].(string); ok {
						msg = s
					}
				}
				return int(code), truncate(msg, 160)
			}
		}
	}
	return 0, ""
}

func classifyHTTPError(status int, body, what string, checkFilter, checkOverflow bool) *Error {
	snippet := truncate(body, 200)
	if checkFilter && contentRefusalRE.MatchString(body) {
		return &Error{
			Code:         CodeContentRefused,
			HTTPStatus:   status,
			Message:      snippet,
			FlaggedWords: ExtractFlaggedWords(body),
		}
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return &Error{Code: CodeAuth, HTTPStatus: status, Message: fmt.Sprintf("%s unauthorized (HTTP %d)", what, status)}
	}
	if checkOverflow && (status == http.StatusRequestEntityTooLarge || ((status == http.StatusBadRequest || status >= 500) && contextOverflowRE.MatchString(body))) {
		return &Error{Code: CodeContextWindowExceeded, HTTPStatus: status, Message: snippet}
	}
	if status == http.StatusTooManyRequests {
		return &Error{Code: CodeRateLimit, HTTPStatus: status, Message: fmt.Sprintf("%s rate limited (HTTP 429)", what), Retryable: true}
	}
	if status == http.StatusRequestTimeout {
		return &Error{Code: CodeTimeout, HTTPStatus: status, Message: fmt.Sprintf("%s timed out (HTTP 408)", what), Retryable: true}
	}
	msg := fmt.Sprintf("%s HTTP %d", what, status)
	if snippet != "" {
		msg = fmt.Sprintf("%s HTTP %d: %s", what, status, snippet)
	}
	return &Error{Code: CodeServer, HTTPStatus: status, Message: msg, Retryable: status >= 500}
}

func classifyUpstreamError(code int, msg string, isER bool) *Error {
	if msg == "" {
		msg = fmt.Sprintf("upstream error %d", code)
	}
	switch {
	case contextOverflowRE.MatchString(msg):
		return &Error{Code: CodeContextWindowExceeded, UpstreamCode: code, Message: msg}
	case contentRefusalRE.MatchString(msg):
		return &Error{Code: CodeContentRefused, UpstreamCode: code, Message: msg, FlaggedWords: ExtractFlaggedWords(msg)}
	case code == 401 || code == 403 || code == UpstreamCodeUnauthenticated || (isER && code == 400):
		return &Error{Code: CodeAuth, UpstreamCode: code, Message: msg}
	case quotaCodes[code]:
		return &Error{Code: CodeQuota, UpstreamCode: code, Message: msg}
	case code == UpstreamCodeRateLimit || code == UpstreamCodeResourceExhausted || code == 429:
		return &Error{Code: CodeRateLimit, UpstreamCode: code, Message: msg, Retryable: true}
	case code == UpstreamCodeDeadlineExceeded:
		return &Error{Code: CodeTimeout, UpstreamCode: code, Message: msg, Retryable: true}
	case code == UpstreamCodeThreadDead || code == UpstreamCodeAccountUnavailable || code == UpstreamCodeInternal || code == UpstreamCodeUnavailable || (code >= 500 && code <= 599):
		return &Error{Code: CodeServer, UpstreamCode: code, Message: msg, Retryable: true}
	case code == UpstreamCodeInvalidArg:
		return &Error{Code: CodeContextWindowExceeded, UpstreamCode: code, Message: msg}
	default:
		return &Error{Code: CodeUnknown, UpstreamCode: code, Message: msg}
	}
}

func classifyEmptyHead(head string) *Error {
	trimmed := strings.TrimSpace(head)
	if trimmed == "" {
		return nil
	}
	if strings.HasPrefix(trimmed, "<") {
		return &Error{Code: CodeAuth, Message: "HTML response instead of stream (session expired)"}
	}
	if strings.HasPrefix(trimmed, "{") {
		var obj struct {
			Code    int    `json:"code"`
			Msg     string `json:"msg"`
			Message string `json:"message"`
		}
		msg := trimmed
		code := 0
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil {
			code = obj.Code
			if obj.Msg != "" {
				msg = obj.Msg
			} else if obj.Message != "" {
				msg = obj.Message
			}
		}
		if code == 413 || contextOverflowRE.MatchString(msg) {
			return &Error{Code: CodeContextWindowExceeded, UpstreamCode: code, Message: truncate(msg, 160)}
		}
		if contentRefusalRE.MatchString(msg) {
			return &Error{Code: CodeContentRefused, UpstreamCode: code, Message: truncate(msg, 160), FlaggedWords: ExtractFlaggedWords(msg)}
		}
		if code == 429 {
			return &Error{Code: CodeRateLimit, UpstreamCode: code, Message: truncate(msg, 160), Retryable: true}
		}
		if code == 401 || code == 403 || authMsgRE.MatchString(msg) {
			return &Error{Code: CodeAuth, UpstreamCode: code, Message: truncate(msg, 160)}
		}
		return &Error{Code: CodeServer, UpstreamCode: code, Message: "unexpected JSON response: " + truncate(msg, 160), Retryable: true}
	}
	return nil
}

func truncate(s string, max int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max])
}

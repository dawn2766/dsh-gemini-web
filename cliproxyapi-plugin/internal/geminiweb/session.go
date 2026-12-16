package geminiweb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	SessionTTL        = 20 * time.Hour
	DeadCarTTL        = 10 * time.Minute
	QuotaCarTTL       = 60 * time.Minute
	TransientCarTTL   = 2 * time.Minute
	MaxCarAttempts    = 5
	MaxCooldownProbes = 2
	// ServerErrorCooldownThreshold is the number of consecutive retryable 5xx hits
	// on the same car within TransientCarTTL before it gets a 2-minute cooldown.
	ServerErrorCooldownThreshold = 2
)

// CarCooldownFor maps a car-level failure code (and optional upstream code) to its local cooldown duration.
// Strict whitelist: only confirmed car-scoped quota/rate-limit failures return a non-zero cooldown.
func CarCooldownFor(code ErrorCode, upstreamCode int) time.Duration {
	if code == CodeQuota || upstreamCode == UpstreamCodeAccountUnavailable {
		return QuotaCarTTL
	}
	if code == CodeRateLimit {
		return TransientCarTTL
	}
	return 0
}

// CarCooldownForErr maps a structured *Error to its local cooldown duration using a strict whitelist.
func CarCooldownForErr(err *Error) time.Duration {
	if err == nil {
		return 0
	}
	if ttl := CarCooldownFor(err.Code, err.UpstreamCode); ttl > 0 {
		return ttl
	}
	if err.CarScoped {
		return DeadCarTTL
	}
	return 0
}

// AccountConfig holds the user's Gemini-Web site credentials.
type AccountConfig struct {
	Base      string `json:"base"`
	UserToken string `json:"userToken"`
	Password  string `json:"password"`
	CarType   string `json:"carType"`
	ProxyURL  string `json:"proxyUrl,omitempty"`
}

// CredHash returns the first 16 hex chars of sha256(password).
func CredHash(password string) string {
	sum := sha256.Sum256([]byte(password))
	return hex.EncodeToString(sum[:])[:16]
}

// SessionSnapshot is the active car session and persisted cache format.
type SessionSnapshot struct {
	Base        string     `json:"base"`
	UserToken   string     `json:"userToken"`
	CarType     string     `json:"carType"`
	CredHash    string     `json:"credHash"`
	CarID       string     `json:"carId"`
	Cookies     []string   `json:"cookies"`
	Tokens      PageTokens `json:"tokens"`
	CreatedAtMs int64      `json:"at"`
	SessionEpoch uint64    `json:"-"`
}

// SessionManager owns login cookies, car selection, cooldowns, and single-flight builds.
type SessionManager struct {
	mu            sync.Mutex
	saveMu        sync.Mutex
	client        *SiteClient
	cfg           AccountConfig
	snapshotPath  string
	session       *SessionSnapshot
	rememberedCar string
	authCookies   []string
	authAt        time.Time
	cooldowns     map[string]time.Time
	serverErrors  map[string]serverErrorStreak
	generation    uint64
	epoch         uint64
	hasEntered    bool
	inFlight      *inFlightBuild
	OnRebuild     func()
}

type serverErrorStreak struct {
	count int
	at    time.Time
}

type inFlightBuild struct {
	gen  uint64
	done chan struct{}
	sess *SessionSnapshot
	err  error
}

// NewSessionManager creates a SessionManager and optionally adopts a cached snapshot.
func NewSessionManager(client *SiteClient, cfg AccountConfig, snapshotPath string) *SessionManager {
	if cfg.CarType == "" {
		cfg.CarType = "gemini"
	}
	cfg.Base = trimBase(cfg.Base)
	m := &SessionManager{
		client:       client,
		cfg:          cfg,
		snapshotPath: snapshotPath,
		cooldowns:    make(map[string]time.Time),
		serverErrors: make(map[string]serverErrorStreak),
	}
	m.loadSnapshotLocked()
	return m
}

// Get returns a valid SessionSnapshot, building or refreshing it if needed.
func (m *SessionManager) Get(ctx context.Context) (*SessionSnapshot, error) {
	return m.GetAvoiding(ctx, nil)
}

// GetAvoiding returns a valid SessionSnapshot whose CarID is not in avoid, building or refreshing if needed.
func (m *SessionManager) GetAvoiding(ctx context.Context, avoid map[string]struct{}) (*SessionSnapshot, error) {
	for {
		m.mu.Lock()
		if m.session != nil && time.Since(time.UnixMilli(m.session.CreatedAtMs)) < SessionTTL {
			if _, skip := avoid[m.session.CarID]; !skip {
				sess := cloneSnapshot(m.session)
				m.mu.Unlock()
				return sess, nil
			}
		}
		if m.inFlight != nil && m.inFlight.gen == m.generation {
			flight := m.inFlight
			m.mu.Unlock()
			select {
			case <-flight.done:
				if flight.err != nil {
					return nil, flight.err
				}
				if flight.sess != nil {
					if _, skip := avoid[flight.sess.CarID]; !skip {
						return cloneSnapshot(flight.sess), nil
					}
					continue
				}
				return nil, &Error{Code: CodeServer, Message: "session build returned empty snapshot", Retryable: true}
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		gen := m.generation
		flight := &inFlightBuild{gen: gen, done: make(chan struct{})}
		m.inFlight = flight
		var avoidCopy map[string]struct{}
		if len(avoid) > 0 {
			avoidCopy = make(map[string]struct{}, len(avoid))
			for k := range avoid {
				avoidCopy[k] = struct{}{}
			}
		}
		m.mu.Unlock()

		// Detach shared build from the first caller's cancel so one client abort
		// never aborts concurrent waiters joining the same single-flight build,
		// while bounding total build duration to avoid leaked goroutines.
		go func() {
			var sess *SessionSnapshot
			var err error
			defer func() {
				if rec := recover(); rec != nil {
					sess = nil
					err = &Error{Code: CodeServer, Message: fmt.Sprintf("session build panic: %v", rec)}
				}
				m.mu.Lock()
				flight.sess = sess
				flight.err = err
				close(flight.done)
				if m.inFlight == flight {
					m.inFlight = nil
				}
				m.mu.Unlock()
			}()
			buildCtx, buildCancel := context.WithTimeout(context.WithoutCancel(ctx), 90*time.Second)
			defer buildCancel()
			sess, err = m.buildSession(buildCtx, gen, avoidCopy)
		}()

		select {
		case <-flight.done:
			if flight.err != nil {
				return nil, flight.err
			}
			return cloneSnapshot(flight.sess), nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// UpdateCookies persists refreshed cookies from a successful StreamGenerate call.
func (m *SessionManager) UpdateCookies(carID string, cookies []string) {
	if len(cookies) == 0 {
		return
	}
	m.mu.Lock()
	var snap *SessionSnapshot
	if m.session != nil && m.session.CarID == carID && !cookiesEqual(m.session.Cookies, cookies) {
		m.session.Cookies = append([]string(nil), cookies...)
		snap = cloneSnapshot(m.session)
	}
	m.mu.Unlock()
	if snap != nil {
		m.saveSnapshot(snap)
	}
}

func cookiesEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// Invalidate drops the current session; if dropAuth is true, login cookies are also discarded.
func (m *SessionManager) Invalidate(dropAuth bool) {
	m.InvalidateIf("", dropAuth)
}

// InvalidateIf drops the session only if expectedCarID is empty or still matches the held session.
func (m *SessionManager) InvalidateIf(expectedCarID string, dropAuth bool) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if expectedCarID != "" && (m.session == nil || m.session.CarID != expectedCarID) {
		return false
	}
	m.generation++
	m.session = nil
	if dropAuth {
		m.authCookies = nil
		m.authAt = time.Time{}
	}
	return true
}

// DropCar puts carID into cooldown when ttl > 0 and invalidates the active session if it uses carID.
func (m *SessionManager) DropCar(carID string, ttl time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ttl > 0 && carID != "" {
		m.cooldowns[carID] = time.Now().Add(ttl)
		delete(m.serverErrors, carID)
	}
	if m.rememberedCar == carID {
		m.rememberedCar = ""
	}
	if m.session != nil && m.session.CarID == carID {
		m.generation++
		m.session = nil
	}
}

// DropCarIf invalidates the active session (and records cooldown when ttl > 0) only if
// expectedCarID and expectedEpoch (when > 0) still match the held session.
func (m *SessionManager) DropCarIf(expectedCarID string, expectedEpoch uint64, ttl time.Duration) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if expectedCarID == "" || m.session == nil || m.session.CarID != expectedCarID {
		return false
	}
	if expectedEpoch > 0 && m.session.SessionEpoch != expectedEpoch {
		return false
	}
	if ttl > 0 {
		m.cooldowns[expectedCarID] = time.Now().Add(ttl)
		delete(m.serverErrors, expectedCarID)
	}
	if m.rememberedCar == expectedCarID {
		m.rememberedCar = ""
	}
	m.generation++
	m.session = nil
	return true
}

// RestoreSession reinstates a previously held session when an uncooled car switch finds no
// alternative car and no replacement session has been built in the meantime.
func (m *SessionManager) RestoreSession(snap *SessionSnapshot) bool {
	if snap == nil || snap.CarID == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.session != nil || time.Since(time.UnixMilli(snap.CreatedAtMs)) >= SessionTTL {
		return false
	}
	if until, ok := m.cooldowns[snap.CarID]; ok && until.After(time.Now()) {
		return false
	}
	m.session = cloneSnapshot(snap)
	m.rememberedCar = snap.CarID
	return true
}

func (m *SessionManager) buildSession(ctx context.Context, gen uint64, avoid map[string]struct{}) (*SessionSnapshot, error) {
	m.mu.Lock()
	cfg := m.cfg
	authCookies := append([]string(nil), m.authCookies...)
	authFresh := len(authCookies) > 0 && time.Since(m.authAt) < SessionTTL
	rememberedCar := m.rememberedCar
	if rememberedCar == "" && m.session != nil {
		rememberedCar = m.session.CarID
	}
	rememberedCooled := false
	if rememberedCar != "" {
		if until, ok := m.cooldowns[rememberedCar]; ok && until.After(time.Now()) {
			rememberedCooled = true
		}
	}
	m.mu.Unlock()

	invalidateIfGen := func() {
		m.mu.Lock()
		if m.generation == gen {
			m.generation++
			m.session = nil
			m.authCookies = nil
			m.authAt = time.Time{}
		}
		m.mu.Unlock()
	}

	if cfg.Base == "" || cfg.UserToken == "" || cfg.Password == "" {
		return nil, &Error{Code: CodeAuth, Message: "gemini-web account not configured (base_url, user_token, password required)"}
	}

	freshLogin := false
	if !authFresh {
		cookies, err := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
		if err != nil {
			return nil, err
		}
		authCookies = cookies
		freshLogin = true
		m.mu.Lock()
		if m.generation == gen {
			m.authCookies = append([]string(nil), cookies...)
			m.authAt = time.Now()
		}
		m.mu.Unlock()
	}

	tryEnter := func(cands []string, cookies []string, isFreshLogin bool) (*SessionSnapshot, error, bool, bool) {
		// Returns (stop, authFailed): site/platform errors, auth, and context
		// cancellation stop immediately without cooling healthy cars.
		classifyEnterErr := func(carID string, err error) (bool, bool) {
			if ctx.Err() != nil {
				return true, false
			}
			gwErr, ok := AsError(err)
			if !ok {
				return true, false
			}
			if gwErr.Code == CodeAuth {
				return true, true
			}
			if gwErr.Code == CodeTransport || gwErr.Code == CodeTimeout {
				return true, false
			}
			if gwErr.Code == CodeServer && !gwErr.CarScoped && gwErr.UpstreamCode != UpstreamCodeAccountUnavailable {
				return true, false
			}
			if ttl := CarCooldownForErr(gwErr); ttl > 0 {
				m.markCooldown(carID, ttl)
			}
			return false, false
		}
		var lastErr error
		attempted := 0
		for _, carID := range cands {
			if attempted >= MaxCarAttempts {
				break
			}
			attempted++
			carCookies, err := m.client.EnterCar(ctx, cfg.Base, cookies, carID, cfg.CarType)
			if err != nil {
				lastErr = err
				if stop, authFailed := classifyEnterErr(carID, err); stop {
					return nil, err, true, authFailed
				}
				continue
			}
			tokens, fullCookies, err := m.client.ScrapeTokens(ctx, cfg.Base, carCookies)
			if err != nil {
				// After a fresh login + successful EnterCar, a Google-session auth error
				// belongs to this car rather than the user's site login; cool and skip it.
				if isFreshLogin {
					if gwErr, ok := AsError(err); ok && gwErr.Code == CodeAuth {
						err = &Error{Code: CodeServer, HTTPStatus: gwErr.HTTPStatus, Message: gwErr.Message, Retryable: true, CarScoped: true}
					}
				}
				lastErr = err
				if stop, authFailed := classifyEnterErr(carID, err); stop {
					return nil, err, true, authFailed
				}
				continue
			}
			m.mu.Lock()
			delete(m.cooldowns, carID)
			createdAt := m.authAt
			if createdAt.IsZero() {
				createdAt = time.Now()
			}
			m.epoch++
			sess := &SessionSnapshot{
				Base:         cfg.Base,
				UserToken:    cfg.UserToken,
				CarType:      cfg.CarType,
				CredHash:     CredHash(cfg.Password),
				CarID:        carID,
				Cookies:      fullCookies,
				Tokens:       tokens,
				CreatedAtMs:  createdAt.UnixMilli(),
				SessionEpoch: m.epoch,
			}
			var onRebuild func()
			var snapToSave *SessionSnapshot
			if m.generation == gen {
				wasEntered := m.hasEntered
				m.session = sess
				m.rememberedCar = carID
				m.hasEntered = true
				snapToSave = cloneSnapshot(sess)
				if wasEntered {
					onRebuild = m.OnRebuild
				}
			}
			m.mu.Unlock()
			if snapToSave != nil {
				m.saveSnapshot(snapToSave)
			}
			if onRebuild != nil {
				onRebuild()
			}
			return sess, nil, false, false
		}
		return nil, lastErr, false, false
	}

	// Try the remembered car directly before calling ListCars (saves 1 RTT).
	var triedRemembered string
	if rememberedCar != "" && !rememberedCooled {
		if _, skip := avoid[rememberedCar]; !skip {
			sess, rerr, stopped, authFailed := tryEnter([]string{rememberedCar}, authCookies, freshLogin)
			if sess != nil {
				return sess, nil
			}
			if stopped {
				if !authFailed {
					return nil, rerr
				}
				if !authFresh {
					invalidateIfGen()
					return nil, rerr
				}
			} else {
				triedRemembered = rememberedCar
			}
		}
	}

	listAvoid := avoid
	if triedRemembered != "" {
		listAvoid = make(map[string]struct{}, len(avoid)+1)
		for k := range avoid {
			listAvoid[k] = struct{}{}
		}
		listAvoid[triedRemembered] = struct{}{}
	}
	candidates, err := m.pickCandidates(ctx, cfg.Base, authCookies, rememberedCar, listAvoid)
	if err != nil {
		if gwErr, ok := AsError(err); ok && gwErr.Code == CodeAuth && authFresh {
			// Re-login once if cached auth cookies expired server-side.
			cookies, lerr := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
			if lerr != nil {
				return nil, lerr
			}
			authCookies = cookies
			freshLogin = true
			authFresh = false
			m.mu.Lock()
			if m.generation == gen {
				m.authCookies = append([]string(nil), cookies...)
				m.authAt = time.Now()
			}
			m.mu.Unlock()
			candidates, err = m.pickCandidates(ctx, cfg.Base, authCookies, "", avoid)
		}
		if err != nil {
			return nil, err
		}
	}

	sess, lastErr, _, authFailed := tryEnter(candidates, authCookies, freshLogin)
	if sess != nil {
		return sess, nil
	}
	if authFailed && authFresh {
		// Re-login once if cached auth cookies expired during EnterCar/ScrapeTokens.
		cookies, lerr := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
		if lerr != nil {
			invalidateIfGen()
			return nil, lerr
		}
		authCookies = cookies
		freshLogin = true
		m.mu.Lock()
		if m.generation == gen {
			m.authCookies = append([]string(nil), cookies...)
			m.authAt = time.Now()
		}
		m.mu.Unlock()
		sess, lastErr, _, authFailed = tryEnter(candidates, authCookies, freshLogin)
		if sess != nil {
			return sess, nil
		}
	}
	if authFailed {
		invalidateIfGen()
		return nil, lastErr
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, &Error{Code: CodeQuota, Message: "no usable gemini-web car available"}
}

func (m *SessionManager) pickCandidates(ctx context.Context, base string, authCookies []string, remembered string, avoid map[string]struct{}) ([]string, error) {
	now := time.Now()
	cars, err := m.client.ListCars(ctx, base, authCookies)
	if err != nil {
		return nil, err
	}
	usable := UsableCars(cars)
	if len(usable) == 0 {
		return nil, &Error{Code: CodeQuota, Message: "no usable gemini-web car in pool"}
	}

	m.mu.Lock()
	active := make([]string, 0, len(usable))
	cooled := make([]struct {
		id    string
		until time.Time
	}, 0)
	for _, car := range usable {
		if _, skip := avoid[car.CarID]; skip {
			continue
		}
		if until, ok := m.cooldowns[car.CarID]; ok && until.After(now) {
			cooled = append(cooled, struct {
				id    string
				until time.Time
			}{id: car.CarID, until: until})
			continue
		}
		delete(m.cooldowns, car.CarID)
		active = append(active, car.CarID)
	}
	m.mu.Unlock()

	if remembered != "" {
		for i, id := range active {
			if id == remembered {
				active = append([]string{remembered}, append(active[:i], active[i+1:]...)...)
				break
			}
		}
	}
	if len(active) > 0 {
		return active, nil
	}
	if len(cooled) == 0 {
		return nil, &Error{Code: CodeServer, Message: "every usable car was refused", Retryable: true}
	}
	// The site still lists these cars as usable, so a local cooldown may only order the
	// pool, never veto it: probe up to MaxCooldownProbes earliest-expiring cars.
	sort.Slice(cooled, func(i, j int) bool {
		return cooled[i].until.Before(cooled[j].until)
	})
	if len(cooled) > MaxCooldownProbes {
		cooled = cooled[:MaxCooldownProbes]
	}
	out := make([]string, len(cooled))
	for i, c := range cooled {
		out[i] = c.id
	}
	return out, nil
}

func (m *SessionManager) markCooldown(carID string, ttl time.Duration) {
	if carID == "" || ttl <= 0 {
		return
	}
	m.mu.Lock()
	m.cooldowns[carID] = time.Now().Add(ttl)
	delete(m.serverErrors, carID)
	if m.rememberedCar == carID {
		m.rememberedCar = ""
	}
	m.mu.Unlock()
}

// RecordServerError records a retryable 5xx failure on carID and returns
// TransientCarTTL once consecutive hits reach ServerErrorCooldownThreshold.
func (m *SessionManager) RecordServerError(carID string) time.Duration {
	if carID == "" {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.serverErrors == nil {
		m.serverErrors = make(map[string]serverErrorStreak)
	}
	now := time.Now()
	prev := m.serverErrors[carID]
	count := 1
	if prev.count > 0 && now.Sub(prev.at) <= TransientCarTTL {
		count = prev.count + 1
	}
	if count >= ServerErrorCooldownThreshold {
		delete(m.serverErrors, carID)
		return TransientCarTTL
	}
	m.serverErrors[carID] = serverErrorStreak{count: count, at: now}
	return 0
}

// ClearServerError clears consecutive server-error tracking after a successful turn.
func (m *SessionManager) ClearServerError(carID string) {
	if carID == "" {
		return
	}
	m.mu.Lock()
	delete(m.serverErrors, carID)
	m.mu.Unlock()
}

func (m *SessionManager) loadSnapshotLocked() {
	if strings.TrimSpace(m.snapshotPath) == "" {
		return
	}
	raw, err := os.ReadFile(m.snapshotPath)
	if err != nil {
		return
	}
	var snap SessionSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return
	}
	if snap.Base != m.cfg.Base || snap.UserToken != m.cfg.UserToken || snap.CarType != m.cfg.CarType || snap.CredHash != CredHash(m.cfg.Password) {
		return
	}
	if snap.CarID == "" || len(snap.Cookies) == 0 || snap.Tokens.AtToken == "" || snap.Tokens.Fsid == "" || snap.Tokens.Bl == "" {
		return
	}
	if time.Since(time.UnixMilli(snap.CreatedAtMs)) >= SessionTTL {
		return
	}
	m.epoch++
	snap.SessionEpoch = m.epoch
	m.session = &snap
	m.rememberedCar = snap.CarID
	m.hasEntered = true
	m.authCookies = append([]string(nil), snap.Cookies...)
	m.authAt = time.UnixMilli(snap.CreatedAtMs)
}

func (m *SessionManager) saveSnapshot(snap *SessionSnapshot) {
	if strings.TrimSpace(m.snapshotPath) == "" || snap == nil {
		return
	}
	raw, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return
	}
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	_ = os.MkdirAll(filepath.Dir(m.snapshotPath), 0o700)
	tmpPath := m.snapshotPath + ".tmp"
	if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmpPath, m.snapshotPath); err != nil {
		_ = os.WriteFile(m.snapshotPath, raw, 0o600)
		_ = os.Remove(tmpPath)
	}
}

func cloneSnapshot(s *SessionSnapshot) *SessionSnapshot {
	if s == nil {
		return nil
	}
	cp := *s
	cp.Cookies = append([]string(nil), s.Cookies...)
	return &cp
}

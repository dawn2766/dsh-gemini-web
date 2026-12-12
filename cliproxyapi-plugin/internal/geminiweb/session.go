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
	SessionTTL      = 20 * time.Hour
	DeadCarTTL      = 10 * time.Minute
	QuotaCarTTL     = 60 * time.Minute
	TransientCarTTL = 2 * time.Minute
	MaxCarAttempts  = 5
)

// CarCooldownFor maps a car-level failure code (and optional upstream code) to its local cooldown duration.
func CarCooldownFor(code ErrorCode, upstreamCode int) time.Duration {
	if code == CodeQuota || upstreamCode == UpstreamCodeAccountUnavailable {
		return QuotaCarTTL
	}
	switch code {
	case CodeRateLimit, CodeTimeout, CodeTransport, CodeEmpty:
		return TransientCarTTL
	default:
		return DeadCarTTL
	}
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
}

// SessionManager owns login cookies, car selection, cooldowns, and single-flight builds.
type SessionManager struct {
	mu            sync.Mutex
	saveMu        sync.Mutex
	client        *SiteClient
	cfg           AccountConfig
	snapshotPath  string
	session       *SessionSnapshot
	authCookies   []string
	authAt        time.Time
	cooldowns     map[string]time.Time
	generation    uint64
	hasEntered    bool
	inFlight      *inFlightBuild
	OnRebuild     func()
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
	}
	m.loadSnapshotLocked()
	return m
}

// Get returns a valid SessionSnapshot, building or refreshing it if needed.
func (m *SessionManager) Get(ctx context.Context) (*SessionSnapshot, error) {
	m.mu.Lock()
	if m.session != nil && time.Since(time.UnixMilli(m.session.CreatedAtMs)) < SessionTTL {
		sess := cloneSnapshot(m.session)
		m.mu.Unlock()
		return sess, nil
	}
	if m.inFlight != nil && m.inFlight.gen == m.generation {
		flight := m.inFlight
		m.mu.Unlock()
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
	gen := m.generation
	flight := &inFlightBuild{gen: gen, done: make(chan struct{})}
	m.inFlight = flight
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
		sess, err = m.buildSession(buildCtx, gen)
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

// DropCar puts carID into cooldown and invalidates the active session if it uses carID.
func (m *SessionManager) DropCar(carID string, ttl time.Duration) {
	if ttl <= 0 {
		ttl = DeadCarTTL
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if carID != "" {
		m.cooldowns[carID] = time.Now().Add(ttl)
	}
	if m.session != nil && m.session.CarID == carID {
		m.generation++
		m.session = nil
	}
}

func (m *SessionManager) buildSession(ctx context.Context, gen uint64) (*SessionSnapshot, error) {
	m.mu.Lock()
	cfg := m.cfg
	authCookies := append([]string(nil), m.authCookies...)
	authFresh := len(authCookies) > 0 && time.Since(m.authAt) < SessionTTL
	rememberedCar := ""
	if m.session != nil {
		rememberedCar = m.session.CarID
	}
	m.mu.Unlock()

	if cfg.Base == "" || cfg.UserToken == "" || cfg.Password == "" {
		return nil, &Error{Code: CodeAuth, Message: "gemini-web account not configured (base_url, user_token, password required)"}
	}

	if !authFresh {
		cookies, err := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
		if err != nil {
			return nil, err
		}
		authCookies = cookies
		m.mu.Lock()
		m.authCookies = append([]string(nil), cookies...)
		m.authAt = time.Now()
		m.mu.Unlock()
	}

	candidates, err := m.pickCandidates(ctx, cfg.Base, authCookies, rememberedCar)
	if err != nil {
		if gwErr, ok := AsError(err); ok && gwErr.Code == CodeAuth && authFresh {
			// Re-login once if cached auth cookies expired server-side.
			cookies, lerr := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
			if lerr != nil {
				return nil, lerr
			}
			authCookies = cookies
			m.mu.Lock()
			m.authCookies = append([]string(nil), cookies...)
			m.authAt = time.Now()
			m.mu.Unlock()
			candidates, err = m.pickCandidates(ctx, cfg.Base, authCookies, "")
		}
		if err != nil {
			return nil, err
		}
	}

	tryEnter := func(cands []string, cookies []string) (*SessionSnapshot, error, bool) {
		// Returns (stop, authFailed): site/network-scoped transport errors, auth,
		// and context cancellation stop immediately without cooling healthy cars.
		classifyEnterErr := func(carID string, err error) (bool, bool) {
			if ctx.Err() != nil {
				return true, false
			}
			if gwErr, ok := AsError(err); ok {
				if gwErr.Code == CodeAuth {
					return true, true
				}
				if gwErr.Code == CodeTransport {
					return true, false
				}
				m.markCooldown(carID, CarCooldownFor(gwErr.Code, gwErr.UpstreamCode))
			} else {
				m.markCooldown(carID, DeadCarTTL)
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
					return nil, err, authFailed
				}
				continue
			}
			tokens, fullCookies, err := m.client.ScrapeTokens(ctx, cfg.Base, carCookies)
			if err != nil {
				lastErr = err
				if stop, authFailed := classifyEnterErr(carID, err); stop {
					return nil, err, authFailed
				}
				continue
			}
			m.mu.Lock()
			createdAt := m.authAt
			if createdAt.IsZero() {
				createdAt = time.Now()
			}
			sess := &SessionSnapshot{
				Base:        cfg.Base,
				UserToken:   cfg.UserToken,
				CarType:     cfg.CarType,
				CredHash:    CredHash(cfg.Password),
				CarID:       carID,
				Cookies:     fullCookies,
				Tokens:      tokens,
				CreatedAtMs: createdAt.UnixMilli(),
			}
			var onRebuild func()
			if m.generation == gen {
				wasEntered := m.hasEntered
				m.session = sess
				m.hasEntered = true
				m.saveSnapshotLocked()
				if wasEntered {
					onRebuild = m.OnRebuild
				}
			}
			m.mu.Unlock()
			if onRebuild != nil {
				onRebuild()
			}
			return sess, nil, false
		}
		return nil, lastErr, false
	}

	sess, lastErr, authFailed := tryEnter(candidates, authCookies)
	if sess != nil {
		return sess, nil
	}
	if authFailed && authFresh {
		// Re-login once if cached auth cookies expired during EnterCar/ScrapeTokens.
		cookies, lerr := m.client.Login(ctx, cfg.Base, cfg.UserToken, cfg.Password)
		if lerr != nil {
			m.Invalidate(true)
			return nil, lerr
		}
		authCookies = cookies
		m.mu.Lock()
		m.authCookies = append([]string(nil), cookies...)
		m.authAt = time.Now()
		m.mu.Unlock()
		var perr error
		candidates, perr = m.pickCandidates(ctx, cfg.Base, authCookies, "")
		if perr != nil {
			return nil, perr
		}
		sess, lastErr, authFailed = tryEnter(candidates, authCookies)
		if sess != nil {
			return sess, nil
		}
	}
	if authFailed {
		m.Invalidate(true)
		return nil, lastErr
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, &Error{Code: CodeQuota, Message: "no usable gemini-web car available"}
}

func (m *SessionManager) pickCandidates(ctx context.Context, base string, authCookies []string, remembered string) ([]string, error) {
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
	// The site still lists these cars as usable, so a local cooldown may only order the
	// pool, never veto it: retry the earliest-expiring ones and let the site decide.
	sort.Slice(cooled, func(i, j int) bool {
		return cooled[i].until.Before(cooled[j].until)
	})
	out := make([]string, len(cooled))
	for i, c := range cooled {
		out[i] = c.id
	}
	return out, nil
}

func (m *SessionManager) markCooldown(carID string, ttl time.Duration) {
	m.mu.Lock()
	m.cooldowns[carID] = time.Now().Add(ttl)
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
	m.session = &snap
	m.hasEntered = true
	m.authCookies = append([]string(nil), snap.Cookies...)
	m.authAt = time.UnixMilli(snap.CreatedAtMs)
}

func (m *SessionManager) saveSnapshotLocked() {
	if m.session == nil {
		return
	}
	m.saveSnapshot(cloneSnapshot(m.session))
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

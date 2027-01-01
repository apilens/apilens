package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/recovery"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// fakeRedeemer is an in-memory PreAuthRedeemer.
type fakeRedeemer struct {
	tokens     map[string]*PreAuth
	attemptErr error
	deleteErr  error
}

func (f *fakeRedeemer) Attempt(_ context.Context, raw string, maxAttempts int) (PreAuth, error) {
	if f.attemptErr != nil {
		return PreAuth{}, f.attemptErr
	}
	p, ok := f.tokens[raw]
	if !ok {
		return PreAuth{}, ErrPreAuthNotFound
	}
	if p.Attempts >= maxAttempts {
		delete(f.tokens, raw)
		return PreAuth{}, ErrPreAuthNotFound
	}
	p.Attempts++
	return *p, nil
}

func (f *fakeRedeemer) Peek(_ context.Context, raw string) (PreAuth, time.Duration, error) {
	if f.attemptErr != nil {
		return PreAuth{}, 0, f.attemptErr
	}
	p, ok := f.tokens[raw]
	if !ok {
		return PreAuth{}, 0, ErrPreAuthNotFound
	}
	return *p, 4 * time.Minute, nil
}

func (f *fakeRedeemer) Delete(_ context.Context, raw string) (bool, error) {
	if f.deleteErr != nil {
		return false, f.deleteErr
	}
	_, ok := f.tokens[raw]
	delete(f.tokens, raw)
	return ok, nil
}

// fakeSecondFactor accepts code "123456" and backup code "abcd-efgh".
type fakeSecondFactor struct {
	user  db.User
	err   error
	calls []twofactor.Proof
	left  int
}

func (f *fakeSecondFactor) BackupCodesLeft(context.Context, uuid.UUID) (int, error) {
	return f.left, nil
}

func (f *fakeSecondFactor) SignIn(_ context.Context, id uuid.UUID, p twofactor.Proof) (db.User, string, error) {
	f.calls = append(f.calls, p)
	switch {
	case f.err != nil:
		return db.User{}, "", f.err
	case id != f.user.ID:
		return db.User{}, "", twofactor.ErrUserNotFound
	case p.Code == "123456":
		return f.user, "totp", nil
	case p.BackupCode == "abcd-efgh":
		return f.user, "backup_code", nil
	}
	return db.User{}, "", twofactor.ErrInvalidCode
}

type exchangeHarness struct {
	api      humatest.TestAPI
	pre      *fakeRedeemer
	factor   *fakeSecondFactor
	users    *fakeSignInUsers
	sessions *fakeSessionCreator
	audit    *fakeAudit
}

func newExchangeHarness(t *testing.T) *exchangeHarness {
	t.Helper()
	now := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	h := &exchangeHarness{
		pre: &fakeRedeemer{tokens: map[string]*PreAuth{
			"pre": {UserID: knownUser.ID, AMR: []string{"email"}, Remember: true, Next: "/acme"},
		}},
		factor:   &fakeSecondFactor{user: knownUser},
		users:    &fakeSignInUsers{},
		sessions: &fakeSessionCreator{now: func() time.Time { return now }},
		audit:    &fakeAudit{},
	}
	x := NewTwoFactorExchange(TwoFactorExchangeDeps{
		PreAuth: h.pre, TwoFactor: h.factor, Users: h.users, Sessions: h.sessions, Audit: h.audit,
	}, slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)))
	x.now = func() time.Time { return now }
	_, h.api = humatest.New(t)
	x.Register(h.api)
	return h
}

func (h *exchangeHarness) exchange(t *testing.T, body map[string]any) (int, map[string]any) {
	t.Helper()
	resp := h.api.Post(TwoFactorPrefix+"/exchange", body)
	var out map[string]any
	if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
		t.Fatalf("body %q: %v", resp.Body, err)
	}
	return resp.Code, out
}

func TestTwoFactorExchangeTOTP(t *testing.T) {
	h := newExchangeHarness(t)
	status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"})
	if status != http.StatusOK || body["access_token"] != "access-token" || body["next"] != "/acme" {
		t.Fatalf("exchange: %d %v", status, body)
	}
	if len(h.sessions.metas) != 1 || !slices.Equal(h.sessions.metas[0].AMR, []string{"email", "totp"}) || !h.sessions.remember[0] {
		t.Fatalf("session = %+v remember %v", h.sessions.metas, h.sessions.remember)
	}
	if len(h.users.touched) != 1 || h.users.touched[0] != knownUser.ID {
		t.Fatalf("touched = %v", h.users.touched)
	}
	if len(h.audit.events) != 1 || h.audit.events[0].Kind != audit.LoginSucceeded ||
		h.audit.events[0].Meta["method"] != "email" || h.audit.events[0].Meta["second_factor"] != "totp" {
		t.Fatalf("audit = %+v", h.audit.events)
	}
	// Single use.
	if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"}); status != http.StatusUnauthorized || body["code"] != string(CodeInvalidToken) {
		t.Fatalf("reuse: %d %v", status, body)
	}
}

func TestTwoFactorExchangeBackupCode(t *testing.T) {
	h := newExchangeHarness(t)
	status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "backup_code": "abcd-efgh"})
	if status != http.StatusOK {
		t.Fatalf("exchange: %d %v", status, body)
	}
	if !slices.Equal(h.sessions.metas[0].AMR, []string{"email", "backup_code"}) {
		t.Fatalf("amr = %v", h.sessions.metas[0].AMR)
	}
	if _, ok := h.audit.events[0].Meta["org_id"]; ok {
		t.Fatalf("non-SSO sign-in audited an org: %v", h.audit.events[0].Meta)
	}
}

func TestTwoFactorExchangeSSORecordsOrg(t *testing.T) {
	h := newExchangeHarness(t)
	org := uuid.New().String()
	h.pre.tokens["pre"].AMR = []string{"sso"}
	h.pre.tokens["pre"].OrgID = org
	if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"}); status != http.StatusOK {
		t.Fatalf("exchange: %d %v", status, body)
	}
	if m := h.audit.events[0].Meta; m["method"] != "sso" || m["org_id"] != org {
		t.Fatalf("audit meta = %v", m)
	}
}

func TestTwoFactorExchangeProofRequired(t *testing.T) {
	h := newExchangeHarness(t)
	for name, body := range map[string]map[string]any{
		"neither": {"pre_auth_token": "pre"},
		"both":    {"pre_auth_token": "pre", "code": "123456", "backup_code": "abcd-efgh"},
	} {
		if status, out := h.exchange(t, body); status != http.StatusBadRequest || out["code"] != string(CodeInvalidRequest) {
			t.Fatalf("%s: %d %v", name, status, out)
		}
	}
	// No attempt was spent.
	if h.pre.tokens["pre"].Attempts != 0 || len(h.factor.calls) != 0 {
		t.Fatalf("attempts = %d, calls = %v", h.pre.tokens["pre"].Attempts, h.factor.calls)
	}
}

func TestTwoFactorExchangeUnknownToken(t *testing.T) {
	h := newExchangeHarness(t)
	if status, body := h.exchange(t, map[string]any{"pre_auth_token": "nope", "code": "123456"}); status != http.StatusUnauthorized || body["code"] != string(CodeInvalidToken) {
		t.Fatalf("unknown: %d %v", status, body)
	}
}

func TestTwoFactorExchangeAttemptsExhausted(t *testing.T) {
	h := newExchangeHarness(t)
	for i := 1; i < PreAuthMaxAttempts; i++ {
		if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "000000"}); status != http.StatusBadRequest || body["code"] != string(CodeInvalidCode) {
			t.Fatalf("attempt %d: %d %v", i, status, body)
		}
	}
	if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "000000"}); status != http.StatusTooManyRequests || body["code"] != string(CodeTooManyAttempts) {
		t.Fatalf("last attempt: %d %v", status, body)
	}
	if _, ok := h.pre.tokens["pre"]; ok {
		t.Fatal("token kept after the last attempt")
	}
	// Even the right code is too late now.
	if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"}); status != http.StatusUnauthorized || body["code"] != string(CodeInvalidToken) {
		t.Fatalf("after exhaustion: %d %v", status, body)
	}
	if len(h.sessions.metas) != 0 {
		t.Fatalf("sessions = %v", h.sessions.metas)
	}
	fails := 0
	for _, e := range h.audit.events {
		if e.Kind == audit.LoginFailed && *e.User == knownUser.ID {
			fails++
		}
	}
	if fails != PreAuthMaxAttempts {
		t.Fatalf("login.failed events = %d, want %d", fails, PreAuthMaxAttempts)
	}
}

func TestTwoFactorExchangeFailures(t *testing.T) {
	for name, tc := range map[string]struct {
		setup  func(h *exchangeHarness)
		status int
		code   ErrCode
	}{
		"deleted user":   {func(h *exchangeHarness) { h.factor.err = twofactor.ErrUserNotFound }, http.StatusUnauthorized, CodeInvalidToken},
		"2fa turned off": {func(h *exchangeHarness) { h.factor.err = twofactor.ErrNotEnabled }, http.StatusBadRequest, CodeInvalidCode},
		"store down":     {func(h *exchangeHarness) { h.pre.attemptErr = ErrPreAuthUnavailable }, http.StatusInternalServerError, CodeInternal},
		"check fails":    {func(h *exchangeHarness) { h.factor.err = errors.New("boom") }, http.StatusInternalServerError, CodeInternal},
		"delete fails":   {func(h *exchangeHarness) { h.pre.deleteErr = errors.New("boom") }, http.StatusInternalServerError, CodeInternal},
		"session fails":  {func(h *exchangeHarness) { h.sessions.err = errors.New("boom") }, http.StatusInternalServerError, CodeInternal},
	} {
		t.Run(name, func(t *testing.T) {
			h := newExchangeHarness(t)
			tc.setup(h)
			status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"})
			if status != tc.status || body["code"] != string(tc.code) {
				t.Fatalf("%d %v, want %d %s", status, body, tc.status, tc.code)
			}
		})
	}
}

func TestTwoFactorExchangeUsedCodes(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		body map[string]any
		code ErrCode
	}{
		"replayed code":    {twofactor.ErrCodeUsed, map[string]any{"pre_auth_token": "pre", "code": "123456"}, CodeCodeUsed},
		"spent backup":     {twofactor.ErrBackupCodeUsed, map[string]any{"pre_auth_token": "pre", "backup_code": "abcd-efgh"}, CodeBackupCodeUsed},
		"wrong code stays": {twofactor.ErrInvalidCode, map[string]any{"pre_auth_token": "pre", "code": "000000"}, CodeInvalidCode},
	} {
		t.Run(name, func(t *testing.T) {
			h := newExchangeHarness(t)
			h.factor.err = tc.err
			if status, body := h.exchange(t, tc.body); status != http.StatusBadRequest || body["code"] != string(tc.code) {
				t.Fatalf("exchange: %d %v", status, body)
			}
			// A refused reuse counts as an attempt and is audited.
			if h.pre.tokens["pre"].Attempts != 1 {
				t.Fatalf("attempts = %d", h.pre.tokens["pre"].Attempts)
			}
			if len(h.audit.events) != 1 || h.audit.events[0].Meta["reason"] != string(tc.code) {
				t.Fatalf("audit = %+v", h.audit.events)
			}
		})
	}
	t.Run("last attempt locks", func(t *testing.T) {
		h := newExchangeHarness(t)
		h.factor.err = twofactor.ErrCodeUsed
		h.pre.tokens["pre"].Attempts = PreAuthMaxAttempts - 1
		if status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"}); status != http.StatusTooManyRequests || body["code"] != string(CodeTooManyAttempts) {
			t.Fatalf("exchange: %d %v", status, body)
		}
	})
}

func TestTwoFactorExchangeBackupCodesRemaining(t *testing.T) {
	h := newExchangeHarness(t)
	h.factor.left = 0
	_, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "backup_code": "abcd-efgh"})
	// 0 is sent: the last code was just spent.
	if n, ok := body["backup_codes_remaining"].(float64); !ok || n != 0 {
		t.Fatalf("backup_codes_remaining = %v in %v", body["backup_codes_remaining"], body)
	}
	h = newExchangeHarness(t)
	_, body = h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"})
	if _, ok := body["backup_codes_remaining"]; ok {
		t.Fatalf("totp sign-in carries backup_codes_remaining: %v", body)
	}
}

func TestTwoFactorPending(t *testing.T) {
	h := newExchangeHarness(t)
	pending := func(token string) map[string]any {
		t.Helper()
		resp := h.api.Post(TwoFactorPrefix+"/pending", map[string]any{"pre_auth_token": token})
		if resp.Code != http.StatusOK {
			t.Fatalf("pending: %d %s", resp.Code, resp.Body)
		}
		var out map[string]any
		if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	if out := pending("pre"); out["status"] != PendingActive || out["attempts_left"] != float64(PreAuthMaxAttempts) || out["expires_in"] != float64(240) {
		t.Fatalf("active = %v", out)
	}
	// Checking spends no attempt.
	if h.pre.tokens["pre"].Attempts != 0 {
		t.Fatalf("attempts = %d", h.pre.tokens["pre"].Attempts)
	}
	h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "000000"})
	if out := pending("pre"); out["attempts_left"] != float64(PreAuthMaxAttempts-1) {
		t.Fatalf("after a wrong code = %v", out)
	}
	if out := pending("nope"); out["status"] != PendingExpired || out["expires_in"] != nil {
		t.Fatalf("unknown = %v", out)
	}
}

// fakeTrust trusts the browser token "browser" for knownUser.
type fakeTrust struct {
	allowed bool
	issued  int
}

func (f *fakeTrust) TrustAllowed(context.Context, uuid.UUID) (bool, error) { return f.allowed, nil }

func (f *fakeTrust) TrustBrowser(context.Context, uuid.UUID) (twofactor.TrustedBrowser, error) {
	f.issued++
	return twofactor.TrustedBrowser{Token: "browser", ExpiresAt: time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)}, nil
}

func (f *fakeTrust) BrowserTrusted(_ context.Context, user uuid.UUID, raw string) (db.User, bool, error) {
	return knownUser, user == knownUser.ID && raw == "browser", nil
}

func newTrustHarness(t *testing.T, allowed bool) (*exchangeHarness, *fakeTrust) {
	t.Helper()
	h := newExchangeHarness(t)
	trust := &fakeTrust{allowed: allowed}
	x := NewTwoFactorExchange(TwoFactorExchangeDeps{
		PreAuth: h.pre, TwoFactor: h.factor, Users: h.users, Sessions: h.sessions, Audit: h.audit, Trust: trust,
	}, slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)))
	_, h.api = humatest.New(t)
	x.Register(h.api)
	return h, trust
}

func TestTwoFactorExchangeTrustsBrowser(t *testing.T) {
	h, trust := newTrustHarness(t, true)
	status, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456", "trust_browser": true})
	if status != http.StatusOK || body["trusted_browser_token"] != "browser" || body["trusted_browser_expires_at"] != "2026-12-04T12:00:00Z" {
		t.Fatalf("exchange: %d %v", status, body)
	}
	// Not asked: not trusted.
	h, trust = newTrustHarness(t, true)
	if _, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456"}); body["trusted_browser_token"] != nil || trust.issued != 0 {
		t.Fatalf("unasked trust: %v", body)
	}
	// Policy says every time: never trusted, even when asked.
	h, trust = newTrustHarness(t, false)
	if _, body := h.exchange(t, map[string]any{"pre_auth_token": "pre", "code": "123456", "trust_browser": true}); body["trusted_browser_token"] != nil || trust.issued != 0 {
		t.Fatalf("trust against policy: %v", body)
	}
}

func TestTwoFactorTrustedBrowser(t *testing.T) {
	trusted := func(h *exchangeHarness, browser string) (int, map[string]any) {
		resp := h.api.Post(TwoFactorPrefix+"/trusted", map[string]any{"pre_auth_token": "pre", "trusted_browser_token": browser})
		var out map[string]any
		if err := json.Unmarshal(resp.Body.Bytes(), &out); err != nil {
			t.Fatalf("body %q: %v", resp.Body, err)
		}
		return resp.Code, out
	}

	h, _ := newTrustHarness(t, true)
	if status, body := trusted(h, "stranger"); status != http.StatusBadRequest || body["code"] != string(CodeInvalidCode) {
		t.Fatalf("untrusted browser: %d %v", status, body)
	}
	// The pending sign-in is still there, with every attempt left.
	if p, ok := h.pre.tokens["pre"]; !ok || p.Attempts != 0 {
		t.Fatalf("pending after an untrusted browser = %+v", p)
	}
	status, body := trusted(h, "browser")
	if status != http.StatusOK || body["access_token"] != "access-token" || body["next"] != "/acme" {
		t.Fatalf("trusted browser: %d %v", status, body)
	}
	// No second factor was presented: the first factor's amr only.
	if !slices.Equal(h.sessions.metas[0].AMR, []string{"email"}) || !h.sessions.remember[0] {
		t.Fatalf("session = %+v", h.sessions.metas)
	}
	if e := h.audit.events[0]; e.Kind != audit.LoginSucceeded || e.Meta["second_factor"] != "trusted_browser" {
		t.Fatalf("audit = %+v", h.audit.events)
	}
	if status, body := trusted(h, "browser"); status != http.StatusUnauthorized || body["code"] != string(CodeInvalidToken) {
		t.Fatalf("pending sign-in reused: %d %v", status, body)
	}

	// A policy requiring the second factor every time ignores trust.
	h, _ = newTrustHarness(t, false)
	if status, body := trusted(h, "browser"); status != http.StatusBadRequest || body["code"] != string(CodeInvalidCode) {
		t.Fatalf("against policy: %d %v", status, body)
	}
	resp := h.api.Post(TwoFactorPrefix+"/pending", map[string]any{"pre_auth_token": "pre"})
	if strings.Contains(resp.Body.String(), "trust_allowed") {
		t.Fatalf("pending offers trust against policy: %s", resp.Body)
	}
	h, _ = newTrustHarness(t, true)
	resp = h.api.Post(TwoFactorPrefix+"/pending", map[string]any{"pre_auth_token": "pre"})
	if !strings.Contains(resp.Body.String(), `"trust_allowed":true`) {
		t.Fatalf("pending hides trust: %s", resp.Body)
	}
}

type fakePendingRecovery struct {
	st recovery.Status
	ok bool
}

func (f fakePendingRecovery) Pending(context.Context, uuid.UUID) (recovery.Status, bool, error) {
	return f.st, f.ok, nil
}

func TestTwoFactorPendingRecovery(t *testing.T) {
	ready := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		rec  fakePendingRecovery
		want string
	}{
		"none":    {fakePendingRecovery{}, ""},
		"waiting": {fakePendingRecovery{st: recovery.Status{State: recovery.StatePending, ReadyAt: ready}, ok: true}, `"recovery":{"status":"pending","ready_at":"2026-11-05T12:00:00Z"}`},
		"ready":   {fakePendingRecovery{st: recovery.Status{State: recovery.StateReady, ReadyAt: ready}, ok: true}, `"recovery":{"status":"ready","ready_at":"2026-11-05T12:00:00Z"}`},
	} {
		t.Run(name, func(t *testing.T) {
			h := newExchangeHarness(t)
			x := NewTwoFactorExchange(TwoFactorExchangeDeps{
				PreAuth: h.pre, TwoFactor: h.factor, Users: h.users, Sessions: h.sessions, Audit: h.audit, Recovery: tc.rec,
			}, slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil)))
			_, h.api = humatest.New(t)
			x.Register(h.api)
			body := h.api.Post(TwoFactorPrefix+"/pending", map[string]any{"pre_auth_token": "pre"}).Body.String()
			if tc.want == "" && strings.Contains(body, "recovery") || tc.want != "" && !strings.Contains(body, tc.want) {
				t.Fatalf("pending = %s, want %s", body, tc.want)
			}
		})
	}
}

// With a per-user limit the exchange consults the limiter before checking
// the factor; a limiter that is down refuses (fails closed).
func TestTwoFactorExchangeRateLimiterUnavailable(t *testing.T) {
	h := newExchangeHarness(t)
	logger := slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))
	limiter, _ := ratelimit.New(nil, logger, nil) // no Valkey: fails closed
	x := NewTwoFactorExchange(TwoFactorExchangeDeps{
		PreAuth: h.pre, TwoFactor: h.factor, Users: h.users, Sessions: h.sessions, Audit: h.audit,
	}, logger).WithRateLimit(limiter, ratelimit.Rate{Limit: 10, Window: time.Minute})
	_, api := humatest.New(t)
	x.Register(api)
	resp := api.Post(TwoFactorPrefix+"/exchange", map[string]any{"pre_auth_token": "pre", "code": "123456"})
	if resp.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503: %s", resp.Code, resp.Body)
	}
	if len(h.factor.calls) != 0 || len(h.sessions.metas) != 0 {
		t.Fatalf("factor checked (%v) or session created (%d) past a refused limiter", h.factor.calls, len(h.sessions.metas))
	}
}

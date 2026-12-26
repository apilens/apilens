package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/passkey"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// fakePasskeyLogin is a PasskeyAuthenticator returning canned results.
type fakePasskeyLogin struct {
	res      passkey.LoginResult
	err      error
	hints    []string
	verified int
}

func (f *fakePasskeyLogin) Options(_ context.Context, email string) (string, *protocol.CredentialAssertion, error) {
	f.hints = append(f.hints, email)
	return "ch_1", &protocol.CredentialAssertion{}, nil
}

func (f *fakePasskeyLogin) Verify(context.Context, string, []byte) (passkey.LoginResult, error) {
	f.verified++
	return f.res, f.err
}

// fakeConfirmStore is a PasskeyConfirmStore in memory.
type fakeConfirmStore struct {
	held map[string]PreAuth
	ttls []time.Duration
	n    int
}

func (f *fakeConfirmStore) Issue(_ context.Context, p PreAuth, ttl time.Duration) (string, error) {
	f.n++
	raw := fmt.Sprintf("pending-%d", f.n)
	f.held[raw] = p
	f.ttls = append(f.ttls, ttl)
	return raw, nil
}

func (f *fakeConfirmStore) Take(_ context.Context, raw string) (PreAuth, error) {
	p, ok := f.held[raw]
	if !ok {
		return PreAuth{}, ErrPreAuthNotFound
	}
	delete(f.held, raw)
	return p, nil
}

// fakeAccounts is a UserByID over a map.
type fakeAccounts map[uuid.UUID]db.User

func (f fakeAccounts) GetUserByID(_ context.Context, id uuid.UUID) (db.User, error) {
	u, ok := f[id]
	if !ok {
		return db.User{}, pgx.ErrNoRows
	}
	return u, nil
}

type passkeyLoginHarness struct {
	api      humatest.TestAPI
	login    *fakePasskeyLogin
	users    *fakeSignInUsers
	sessions *fakeSessionCreator
	audit    *fakeAudit
	pre      *fakeRedeemer
	confirm  *fakeConfirmStore
	accounts fakeAccounts
}

func newPasskeyLoginHarness(t *testing.T, cfg config.IdentityConfig, opts ...func(*PasskeyLoginDeps)) *passkeyLoginHarness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	limiter, err := ratelimit.New(nil, logger, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := &passkeyLoginHarness{
		login:    &fakePasskeyLogin{},
		users:    &fakeSignInUsers{},
		sessions: &fakeSessionCreator{now: time.Now},
		audit:    &fakeAudit{},
		pre:      &fakeRedeemer{tokens: map[string]*PreAuth{"pending": {UserID: uuid.New()}}},
		confirm:  &fakeConfirmStore{held: map[string]PreAuth{}},
		accounts: fakeAccounts{},
	}
	_, h.api = humatest.New(t)
	deps := PasskeyLoginDeps{
		Login: h.login, Users: h.users, Sessions: h.sessions, Audit: h.audit, PreAuth: h.pre,
		Confirm: h.confirm, Accounts: h.accounts,
	}
	for _, o := range opts {
		o(&deps)
	}
	NewPasskeyLogin(cfg, deps, limiter, logger).Register(h.api)
	return h
}

func TestPasskeyLoginOptions(t *testing.T) {
	h := newPasskeyLoginHarness(t, config.IdentityConfig{})
	if r := h.api.Post(PasskeyLoginPrefix + "/options"); r.Code != http.StatusOK {
		t.Fatalf("no body: %d %s", r.Code, r.Body)
	}
	r := h.api.Post(PasskeyLoginPrefix+"/options", map[string]any{"email": " Ada@Example.com "})
	if r.Code != http.StatusOK {
		t.Fatalf("hint: %d %s", r.Code, r.Body)
	}
	var out PasskeyLoginOptionsResponse
	if err := json.Unmarshal(r.Body.Bytes(), &out); err != nil || out.ChallengeID != "ch_1" || len(out.Options) == 0 {
		t.Fatalf("body = %s (%v)", r.Body, err)
	}
	if !slices.Equal(h.login.hints, []string{"", "ada@example.com"}) {
		t.Fatalf("hints = %q", h.login.hints)
	}
	if r := h.api.Post(PasskeyLoginPrefix+"/options", map[string]any{"email": "nope"}); r.Code != http.StatusBadRequest {
		t.Fatalf("bad hint: %d %s", r.Code, r.Body)
	}
}

func TestPasskeyLoginVerify(t *testing.T) {
	user := db.User{ID: uuid.New(), Email: "ada@example.com"}
	cred := db.PasskeyCredential{ID: uuid.New(), UserID: user.ID}
	body := map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}, "remember": true, "next": "/projects"}
	for _, tc := range []struct {
		name   string
		err    error
		status int
		code   ErrCode
		reason string
	}{
		{"ok", nil, http.StatusOK, "", ""},
		{"unknown credential", passkey.ErrUnknownCredential, http.StatusUnauthorized, CodePasskeyUnknown, "unknown_credential"},
		{"cloned", passkey.ErrCloned, http.StatusUnauthorized, CodePasskeyFailed, "sign_count_regressed"},
		{"replayed challenge", passkey.ErrChallengeNotFound, http.StatusUnauthorized, CodePasskeyFailed, "challenge_not_found"},
		{"bad assertion", fmt.Errorf("%w: bad signature", passkey.ErrVerification), http.StatusUnauthorized, CodePasskeyFailed, "verification_failed"},
		{"store down", errors.New("boom"), http.StatusInternalServerError, CodeInternal, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newPasskeyLoginHarness(t, config.IdentityConfig{})
			h.login.res, h.login.err = passkey.LoginResult{User: user, Credential: cred}, tc.err
			r := h.api.Post(PasskeyLoginPrefix+"/verify", body)
			if r.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", r.Code, tc.status, r.Body)
			}
			if tc.code != "" {
				var p Problem
				_ = json.Unmarshal(r.Body.Bytes(), &p)
				if p.Code != tc.code {
					t.Fatalf("code = %q, want %q", p.Code, tc.code)
				}
				if len(h.sessions.metas) != 0 {
					t.Fatal("session created for a failed sign-in")
				}
			}
			if tc.reason != "" {
				if len(h.audit.events) != 1 || h.audit.events[0].Kind != audit.LoginFailed || h.audit.events[0].Meta["reason"] != tc.reason {
					t.Fatalf("audit = %+v", h.audit.events)
				}
			}
			if tc.err != nil {
				return
			}
			var out SignInResponse
			if err := json.Unmarshal(r.Body.Bytes(), &out); err != nil || out.AccessToken == "" || out.Next != "/projects" || out.Status != "" {
				t.Fatalf("body = %s (%v)", r.Body, err)
			}
			if len(h.sessions.metas) != 1 || !slices.Equal(h.sessions.metas[0].AMR, []string{token.AMRPasskey}) || !h.sessions.remember[0] {
				t.Fatalf("sessions = %+v %v", h.sessions.metas, h.sessions.remember)
			}
			if !slices.Equal(h.users.touched, []uuid.UUID{user.ID}) {
				t.Fatalf("touched = %v", h.users.touched)
			}
			if len(h.audit.events) != 1 || h.audit.events[0].Kind != audit.LoginSucceeded || h.audit.events[0].Meta["method"] != "passkey" {
				t.Fatalf("audit = %+v", h.audit.events)
			}
		})
	}
}

// "Use a passkey" on the 2FA step: the pending sign-in it replaces is
// dropped once the passkey signs in, and kept when it does not.
func TestPasskeyLoginVerifyDropsPendingTwoFactor(t *testing.T) {
	user := db.User{ID: uuid.New(), Email: "ada@example.com"}
	body := map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}, "pre_auth_token": "pending"}

	h := newPasskeyLoginHarness(t, config.IdentityConfig{})
	h.login.err = passkey.ErrVerification
	if r := h.api.Post(PasskeyLoginPrefix+"/verify", body); r.Code != http.StatusUnauthorized {
		t.Fatalf("failed passkey: %d %s", r.Code, r.Body)
	}
	if _, ok := h.pre.tokens["pending"]; !ok {
		t.Fatal("a failed passkey dropped the pending sign-in")
	}

	h.login.err = nil
	h.login.res = passkey.LoginResult{User: user, Credential: db.PasskeyCredential{ID: uuid.New(), UserID: user.ID}}
	if r := h.api.Post(PasskeyLoginPrefix+"/verify", body); r.Code != http.StatusOK {
		t.Fatalf("passkey: %d %s", r.Code, r.Body)
	}
	if _, ok := h.pre.tokens["pending"]; ok {
		t.Fatal("pending sign-in kept after the passkey signed in")
	}
}

// K6: a typed address and another account's passkey never switch accounts
// silently. Verify holds the sign-in behind a short-lived token; confirm
// spends it, once, for the passkey's account.
func TestPasskeyLoginAccountMismatch(t *testing.T) {
	amit := db.User{ID: uuid.New(), Email: "amit@example.com"}
	cred := db.PasskeyCredential{ID: uuid.New(), UserID: amit.ID}
	body := map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}, "remember": true, "next": "/projects", "email": "neel@acme.dev"}

	h := newPasskeyLoginHarness(t, config.IdentityConfig{PreAuthTTL: 3 * time.Minute})
	h.accounts[amit.ID] = amit
	h.login.res = passkey.LoginResult{User: amit, Credential: cred}

	r := h.api.Post(PasskeyLoginPrefix+"/verify", body)
	if r.Code != http.StatusConflict {
		t.Fatalf("mismatch: status = %d: %s", r.Code, r.Body)
	}
	var p Problem
	if err := json.Unmarshal(r.Body.Bytes(), &p); err != nil || p.Code != CodePasskeyAccountMismatch || p.Email != amit.Email || p.PendingToken == "" {
		t.Fatalf("problem = %+v (%v)", p, err)
	}
	if len(h.sessions.metas) != 0 || len(h.audit.events) != 0 {
		t.Fatalf("signed in before confirming: sessions %d, audit %+v", len(h.sessions.metas), h.audit.events)
	}
	held := h.confirm.held[p.PendingToken]
	if held.UserID != amit.ID || !held.Remember || held.Next != "/projects" || held.PasskeyID != cred.ID.String() || h.confirm.ttls[0] != 3*time.Minute {
		t.Fatalf("held = %+v, ttls %v", held, h.confirm.ttls)
	}

	r = h.api.Post(PasskeyLoginPrefix+"/confirm", map[string]any{"pending_token": p.PendingToken})
	if r.Code != http.StatusOK {
		t.Fatalf("confirm: status = %d: %s", r.Code, r.Body)
	}
	var out SignInResponse
	if err := json.Unmarshal(r.Body.Bytes(), &out); err != nil || out.AccessToken == "" || out.Next != "/projects" {
		t.Fatalf("confirm body = %s (%v)", r.Body, err)
	}
	if len(h.sessions.metas) != 1 || !slices.Equal(h.sessions.metas[0].AMR, []string{token.AMRPasskey}) || !h.sessions.remember[0] {
		t.Fatalf("sessions = %+v %v", h.sessions.metas, h.sessions.remember)
	}
	if len(h.audit.events) != 1 || h.audit.events[0].Kind != audit.LoginSucceeded || h.audit.events[0].Meta["confirmed_account"] != true || h.audit.events[0].Meta["passkey_id"] != cred.ID.String() {
		t.Fatalf("audit = %+v", h.audit.events)
	}

	// Single use, and nothing else is a token.
	for _, raw := range []string{p.PendingToken, "pending", "nope"} {
		if r := h.api.Post(PasskeyLoginPrefix+"/confirm", map[string]any{"pending_token": raw}); r.Code != http.StatusUnauthorized {
			t.Fatalf("confirm %q: status = %d: %s", raw, r.Code, r.Body)
		}
	}

	// The account went away before the confirm: the token is spent, no session.
	r = h.api.Post(PasskeyLoginPrefix+"/verify", body)
	_ = json.Unmarshal(r.Body.Bytes(), &p)
	delete(h.accounts, amit.ID)
	if r := h.api.Post(PasskeyLoginPrefix+"/confirm", map[string]any{"pending_token": p.PendingToken}); r.Code != http.StatusUnauthorized {
		t.Fatalf("gone account: status = %d: %s", r.Code, r.Body)
	}
	if len(h.sessions.metas) != 1 {
		t.Fatalf("sessions = %d", len(h.sessions.metas))
	}
}

// The typed address of the passkey's own account (in any case) signs in
// straight away; so does no typed address at all.
func TestPasskeyLoginSameAccountSignsIn(t *testing.T) {
	ada := db.User{ID: uuid.New(), Email: "ada@example.com"}
	for _, typed := range []string{"Ada@Example.com", ""} {
		h := newPasskeyLoginHarness(t, config.IdentityConfig{})
		h.login.res = passkey.LoginResult{User: ada, Credential: db.PasskeyCredential{ID: uuid.New(), UserID: ada.ID}}
		body := map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}}
		if typed != "" {
			body["email"] = typed
		}
		if r := h.api.Post(PasskeyLoginPrefix+"/verify", body); r.Code != http.StatusOK {
			t.Fatalf("typed %q: status = %d: %s", typed, r.Code, r.Body)
		}
		if len(h.confirm.held) != 0 {
			t.Fatalf("typed %q: held %+v", typed, h.confirm.held)
		}
	}
}

// K7: a passkey cannot stand in for an organization's enforced single
// sign-on, from verify or from a confirm, and the refusal says where SSO
// starts and for which account.
func TestPasskeyLoginRefusesSSOEnforcedDomains(t *testing.T) {
	neel := db.User{ID: uuid.New(), Email: "Neel@Acme.dev"}
	cred := db.PasskeyCredential{ID: uuid.New(), UserID: neel.ID}
	sso := func(d *PasskeyLoginDeps) {
		d.SSO = NewSSOEnforcement(fakeSSOLookup{
			"acme.dev":  {Slug: "acme", Name: "Acme", Enforce: true},
			"loose.dev": {Slug: "loose", Name: "Loose", Enforce: false},
		}, ssoTestIssuer)
	}
	body := map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}}

	h := newPasskeyLoginHarness(t, config.IdentityConfig{}, sso)
	h.login.res = passkey.LoginResult{User: neel, Credential: cred}
	r := h.api.Post(PasskeyLoginPrefix+"/verify", body)
	if r.Code != http.StatusForbidden {
		t.Fatalf("enforced: status = %d: %s", r.Code, r.Body)
	}
	var p Problem
	if err := json.Unmarshal(r.Body.Bytes(), &p); err != nil || p.Code != CodeSSORequired || p.StartURL != SSOStartURL(ssoTestIssuer, "acme") || p.Email != neel.Email {
		t.Fatalf("problem = %+v (%v)", p, err)
	}
	if len(h.sessions.metas) != 0 {
		t.Fatal("session created for an SSO-enforced account")
	}
	if len(h.audit.events) != 1 || h.audit.events[0].Kind != audit.LoginFailed || h.audit.events[0].Meta["reason"] != "sso_required" {
		t.Fatalf("audit = %+v", h.audit.events)
	}

	// Typed another address: still refused, never parked for a confirm.
	body["email"] = "amit@example.com"
	if r := h.api.Post(PasskeyLoginPrefix+"/verify", body); r.Code != http.StatusForbidden || len(h.confirm.held) != 0 {
		t.Fatalf("enforced with a typed address: %d %s (held %d)", r.Code, r.Body, len(h.confirm.held))
	}

	// Enforced between the verify and the confirm.
	h.confirm.held["parked"] = PreAuth{UserID: neel.ID, AMR: []string{token.AMRPasskey}}
	h.accounts[neel.ID] = neel
	if r := h.api.Post(PasskeyLoginPrefix+"/confirm", map[string]any{"pending_token": "parked"}); r.Code != http.StatusForbidden {
		t.Fatalf("confirm: status = %d: %s", r.Code, r.Body)
	}

	// SSO offered but not enforced leaves the passkey alone.
	loose := db.User{ID: uuid.New(), Email: "ada@loose.dev"}
	h2 := newPasskeyLoginHarness(t, config.IdentityConfig{}, sso)
	h2.login.res = passkey.LoginResult{User: loose, Credential: db.PasskeyCredential{ID: uuid.New(), UserID: loose.ID}}
	if r := h2.api.Post(PasskeyLoginPrefix+"/verify", map[string]any{"challenge_id": "ch_1", "response": map[string]any{"id": "x"}}); r.Code != http.StatusOK {
		t.Fatalf("not enforced: status = %d: %s", r.Code, r.Body)
	}
}

func TestPasskeyLoginVerifyRejectsBadInput(t *testing.T) {
	h := newPasskeyLoginHarness(t, config.IdentityConfig{})
	for name, body := range map[string]map[string]any{
		"unsafe next": {"challenge_id": "ch_1", "response": map[string]any{}, "next": "//evil.example"},
		"no response": {"challenge_id": "ch_1", "response": nil},
		"bad email":   {"challenge_id": "ch_1", "response": map[string]any{}, "email": "nope"},
	} {
		if r := h.api.Post(PasskeyLoginPrefix+"/verify", body); r.Code != http.StatusBadRequest {
			t.Errorf("%s: status = %d: %s", name, r.Code, r.Body)
		}
	}
	if h.login.verified != 0 {
		t.Fatalf("verified %d times", h.login.verified)
	}
}

func TestPasskeyLoginIsRateLimitedPerIP(t *testing.T) {
	// With a limit configured and no Valkey the limiter fails closed: the 503
	// proves the per-IP limit guards both operations. The 429 path is covered
	// by the integration test.
	var cfg config.IdentityConfig
	cfg.RateLimits.PasskeyLoginPerIP = config.RateLimit{Limit: 5, Window: time.Minute}
	h := newPasskeyLoginHarness(t, cfg)
	if r := h.api.Post(PasskeyLoginPrefix + "/options"); r.Code != http.StatusServiceUnavailable {
		t.Fatalf("options: status = %d, want 503", r.Code)
	}
	if r := h.api.Post(PasskeyLoginPrefix+"/verify", map[string]any{"challenge_id": "c", "response": map[string]any{}}); r.Code != http.StatusServiceUnavailable {
		t.Fatalf("verify: status = %d, want 503", r.Code)
	}
	if len(h.login.hints) != 0 || h.login.verified != 0 {
		t.Fatal("limited request reached the ceremony")
	}
}

func TestPasskeyLoginOperationsArePublic(t *testing.T) {
	h := newPasskeyLoginHarness(t, config.IdentityConfig{})
	for _, p := range []string{"/options", "/verify", "/confirm"} {
		op := h.api.OpenAPI().Paths[PasskeyLoginPrefix+p].Post
		if op == nil {
			t.Fatalf("POST %s not registered", p)
		}
		if len(op.Security) != 0 {
			t.Errorf("%s: security = %v, want none (public)", p, op.Security)
		}
		if op.RequestBody != nil && p == "/options" && op.RequestBody.Required {
			t.Errorf("options body is required, want optional")
		}
	}
}

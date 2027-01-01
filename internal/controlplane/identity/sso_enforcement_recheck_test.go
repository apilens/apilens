package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// Acme enforces SSO for acme.example.com; example.com is not enforced.
var recheckSSO = NewSSOEnforcement(fakeSSOLookup{"acme.example.com": {Slug: "acme", Enforce: true}}, "https://id.example.com")

const recheckStartURL = "https://id.example.com/api/v1/auth/sso/acme/start"

// failingSSOLookup fails every lookup.
type failingSSOLookup struct{}

func (failingSSOLookup) LookupOrgSSOForDomain(context.Context, string) (db.LookupOrgSSOForDomainRow, error) {
	return db.LookupOrgSSOForDomainRow{}, errors.New("db down")
}

func recheckLimiter(t *testing.T) (*ratelimit.Limiter, *slog.Logger) {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	limiter, err := ratelimit.New(nil, logger, nil)
	if err != nil {
		t.Fatal(err)
	}
	return limiter, logger
}

func decodeBody(t *testing.T, b *bytes.Buffer) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(b.Bytes(), &out); err != nil {
		t.Fatalf("body %q: %v", b, err)
	}
	return out
}

func wantSSORequired(t *testing.T, code int, body map[string]any) {
	t.Helper()
	if code != http.StatusForbidden || body["code"] != string(CodeSSORequired) || body["start_url"] != recheckStartURL {
		t.Fatalf("got %d %v, want 403 sso_required with start_url", code, body)
	}
}

func TestEmailVerifyRechecksSSOEnforcement(t *testing.T) {
	for _, tc := range []struct {
		name, path string
		body       map[string]any
	}{
		{"code", AuthPrefix + "/email/verify", map[string]any{"email": "ada@acme.example.com", "code": "123456"}},
		{"link", AuthPrefix + "/email/verify-link", map[string]any{"token": "link-token"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			limiter, logger := recheckLimiter(t)
			codes := &fakeCodes{row: db.AuthEmailToken{ID: uuid.New(), Email: "ada@acme.example.com", Intent: "signin"}}
			users := &fakeSignInUsers{byEmail: map[string]db.User{}, totp: map[uuid.UUID]bool{}}
			sessions := &fakeSessionCreator{now: time.Now}
			rec := &fakeAudit{}
			deps := EmailVerifyDeps{Codes: codes, Users: users, Sessions: sessions, PreAuth: &fakePreAuth{}, Audit: rec, SSO: recheckSSO}
			_, api := humatest.New(t)
			NewEmailVerify(config.IdentityConfig{}, deps, limiter, logger).Register(api)

			// The email was sent before acme started enforcing SSO.
			resp := api.Post(tc.path, tc.body)
			wantSSORequired(t, resp.Code, decodeBody(t, resp.Body))
			if len(sessions.metas) != 0 || len(users.byEmail) != 0 {
				t.Fatalf("signed in anyway: sessions %v users %v", sessions.metas, users.byEmail)
			}
			if len(rec.events) != 1 || rec.events[0].Kind != audit.LoginFailed || rec.events[0].Meta["reason"] != string(CodeSSORequired) {
				t.Fatalf("audit = %+v", rec.events)
			}

			// An address outside an enforcing organization still signs in.
			codes.row.Email = "ada@example.com"
			tc.body["email"] = "ada@example.com"
			if tc.name == "link" {
				delete(tc.body, "email")
			}
			if resp := api.Post(tc.path, tc.body); resp.Code != http.StatusOK {
				t.Fatalf("not enforced: %d %s", resp.Code, resp.Body)
			}
		})
	}
}

func newRecheckSessions(t *testing.T, svc SessionService, sso *SSOEnforcement) humatest.TestAPI {
	t.Helper()
	limiter, logger := recheckLimiter(t)
	_, api := humatest.New(t)
	NewSessions(config.IdentityConfig{}, svc, limiter, logger).WithSSOEnforcement(sso).Register(api)
	return api
}

func TestRefreshRechecksSSOEnforcement(t *testing.T) {
	tokens := func(email string, amr ...string) session.Tokens {
		return session.Tokens{
			AccessToken: "access", AccessExpiresAt: time.Now().Add(15 * time.Minute), RefreshToken: "next-refresh",
			Session: db.Session{ID: uuid.New(), Amr: amr}, User: db.User{ID: uuid.New(), Email: email},
		}
	}
	body := map[string]any{"refresh_token": testRefresh}

	// A session that signed in by email before acme enforced SSO is ended.
	svc := &fakeSessions{tokens: tokens("ada@acme.example.com", token.AMREmail, token.AMRTOTP)}
	resp := newRecheckSessions(t, svc, recheckSSO).Post(AuthPrefix+"/refresh", body)
	wantSSORequired(t, resp.Code, decodeBody(t, resp.Body))
	if !slices.Equal(svc.got, []string{testRefresh, "next-refresh"}) {
		t.Fatalf("calls = %v, want refresh then logout of the new token", svc.got)
	}

	for name, tc := range map[string]struct {
		tokens session.Tokens
		sso    *SSOEnforcement
	}{
		"signed in through sso":     {tokens("ada@acme.example.com", token.AMRSSO, token.AMRTOTP), recheckSSO},
		"not enforced":              {tokens("ada@example.com", token.AMREmail), recheckSSO},
		"no enforcement configured": {tokens("ada@acme.example.com", token.AMREmail), nil},
		// The token is already rotated: a failed lookup must not sign the
		// user out; the next refresh checks again.
		"lookup fails": {tokens("ada@acme.example.com", token.AMREmail), NewSSOEnforcement(failingSSOLookup{}, "https://id.example.com")},
	} {
		t.Run(name, func(t *testing.T) {
			svc := &fakeSessions{tokens: tc.tokens}
			if resp := newRecheckSessions(t, svc, tc.sso).Post(AuthPrefix+"/refresh", body); resp.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", resp.Code, resp.Body)
			}
			if len(svc.got) != 1 {
				t.Fatalf("calls = %v, want the refresh only", svc.got)
			}
		})
	}
}

// accessTokenWithAMR is an access token carrying amr; the handoff reads it
// without a signature check.
func accessTokenWithAMR(t *testing.T, amr ...string) string {
	t.Helper()
	raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, token.Claims{AMR: amr}).SignedString([]byte("k"))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestHandoffRechecksSSOEnforcement(t *testing.T) {
	bundle := func(email string, amr ...string) SignInResponse {
		return SignInResponse{
			AccessToken: accessTokenWithAMR(t, amr...), RefreshToken: "handed-refresh", ExpiresIn: 900,
			User: &AuthUser{ID: uuid.NewString(), Email: email}, Next: "/",
		}
	}
	redeem := func(t *testing.T, res SignInResponse, sso *SSOEnforcement) (*fakeSessions, int, map[string]any) {
		t.Helper()
		store := &memHandoff{m: map[string]HandoffEntry{"code": {Response: res, Binding: testBinding}}}
		svc := &fakeSessions{}
		limiter, logger := recheckLimiter(t)
		_, api := humatest.New(t)
		NewHandoff(config.IdentityConfig{}, store, limiter, logger).WithSSOEnforcement(sso, svc).Register(api)
		resp := api.Post(AuthPrefix+"/handoff", map[string]any{"code": "code", "binding": testNonce})
		return svc, resp.Code, decodeBody(t, resp.Body)
	}

	// A Google sign-in that finished as acme turned enforcement on.
	svc, code, body := redeem(t, bundle("ada@acme.example.com", token.AMRGoogle), recheckSSO)
	wantSSORequired(t, code, body)
	if _, ok := body["access_token"]; ok {
		t.Fatalf("tokens handed out: %v", body)
	}
	if !slices.Equal(svc.got, []string{"handed-refresh"}) {
		t.Fatalf("logout calls = %v, want the handed-off session ended", svc.got)
	}

	for name, res := range map[string]SignInResponse{
		"sso sign-in":  bundle("ada@acme.example.com", token.AMRSSO),
		"not enforced": bundle("ada@example.com", token.AMRGoogle),
		"2fa_required": NewSignInTwoFactor("pre-auth", "/"),
	} {
		t.Run(name, func(t *testing.T) {
			svc, code, body := redeem(t, res, recheckSSO)
			if code != http.StatusOK || len(svc.got) != 0 {
				t.Fatalf("got %d %v, logout calls %v", code, body, svc.got)
			}
		})
	}
}

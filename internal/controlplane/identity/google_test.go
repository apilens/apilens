package identity

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
)

// fakeGoogleUsers is the user store behind the Google sign-in tests.
type fakeGoogleUsers struct {
	byEmail  map[string]db.User
	deleting map[string]bool
	totp     map[uuid.UUID]bool
	names    map[uuid.UUID]string
	touched  []uuid.UUID
}

func (f *fakeGoogleUsers) FindOrCreateGoogle(_ context.Context, email string) (db.User, bool, error) {
	u, ok := f.byEmail[email]
	if !ok {
		u = db.User{ID: uuid.New(), Email: email}
		f.byEmail[email] = u
	}
	return u, !ok, nil
}

func (f *fakeGoogleUsers) DeletionPending(_ context.Context, email string) (bool, error) {
	return f.deleting[email], nil
}

func (f *fakeGoogleUsers) SetNameIfEmpty(_ context.Context, id uuid.UUID, name string) error {
	if _, ok := f.names[id]; !ok {
		f.names[id] = name
	}
	return nil
}

func (f *fakeGoogleUsers) TOTPConfirmed(_ context.Context, id uuid.UUID) (bool, error) {
	return f.totp[id], nil
}

func (f *fakeGoogleUsers) TouchLastLogin(_ context.Context, id uuid.UUID) error {
	f.touched = append(f.touched, id)
	return nil
}

type googleHarness struct {
	api     humatest.TestAPI
	g       *Google
	idp     *fakeIdP
	states  *memStates
	users   *fakeGoogleUsers
	preAuth *fakePreAuth
	handoff *memHandoff
	audit   *fakeAudit
}

func newGoogleHarness(t *testing.T, sso fakeSSOLookup) *googleHarness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	limiter, err := ratelimit.New(nil, logger, nil)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	h := &googleHarness{
		idp:     newFakeIdP(t),
		states:  newMemStates(),
		users:   &fakeGoogleUsers{byEmail: map[string]db.User{}, totp: map[uuid.UUID]bool{}, names: map[uuid.UUID]string{}},
		preAuth: &fakePreAuth{},
		handoff: &memHandoff{m: map[string]HandoffEntry{}},
		audit:   &fakeAudit{},
	}
	cfg := config.IdentityConfig{
		Issuer: ssoTestIssuer + "/", PublicUIURL: testUIURL, PreAuthTTL: 3 * time.Minute,
		Google: config.GoogleConfig{ClientID: "g-id", ClientSecret: "g-secret"},
	}
	h.g = NewGoogle(cfg, h.states, GoogleDeps{
		Users:    h.users,
		Sessions: &fakeSessionCreator{now: func() time.Time { return now }},
		PreAuth:  h.preAuth,
		Handoff:  h.handoff,
		Audit:    h.audit,
		SSO:      NewSSOEnforcement(sso, ssoTestIssuer),
	}, limiter, logger)
	h.g.providerIssuer = h.idp.srv.URL
	h.g.now = func() time.Time { return now }
	_, h.api = humatest.New(t)
	h.g.Register(h.api)
	return h
}

func (h *googleHarness) begin(t *testing.T, query string) (startedFlow, *url.URL) {
	t.Helper()
	p := AuthPrefix + "/google/start"
	p += "?binding=" + testBinding
	if query != "" {
		p += "&" + query
	}
	loc := mustLocation(t, h.api.Get(p))
	q := loc.Query()
	return startedFlow{state: q.Get("state"), challenge: q.Get("code_challenge"), nonce: q.Get("nonce")}, loc
}

func (h *googleHarness) callback(t *testing.T, q url.Values) *url.URL {
	t.Helper()
	resp := h.api.Get(AuthPrefix + "/google/callback?" + q.Encode())
	if resp.Code != http.StatusFound {
		t.Fatalf("callback status = %d: %s", resp.Code, resp.Body)
	}
	if resp.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("headers = %v", resp.Header())
	}
	u, err := url.Parse(resp.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func (h *googleHarness) handedOff(t *testing.T, loc *url.URL) SignInResponse {
	t.Helper()
	if got := loc.Scheme + "://" + loc.Host + loc.Path; got != testUIURL+"/auth/callback" {
		t.Fatalf("redirect = %s, want the UI callback", loc)
	}
	res, err := h.handoff.Take(context.Background(), loc.Query().Get("code"))
	if err != nil {
		t.Fatal(err)
	}
	if res.Binding != testBinding {
		t.Fatalf("handoff binding = %q, want the start's %q", res.Binding, testBinding)
	}
	return res.Response
}

func googleGrant(f startedFlow, email string, verified bool) idpGrant {
	return idpGrant{challenge: f.challenge, claims: map[string]any{
		"sub": "google-sub-1", "nonce": f.nonce, "email": email, "email_verified": verified, "name": "Ada Lovelace",
	}}
}

func TestGoogleStartRedirectsToGoogle(t *testing.T) {
	h := newGoogleHarness(t, nil)
	f, loc := h.begin(t, "next=%2Finvite%2Fabc&remember=true")
	if got := loc.Scheme + "://" + loc.Host + loc.Path; got != h.idp.srv.URL+"/authorize" {
		t.Fatalf("location = %s", loc)
	}
	q := loc.Query()
	if q.Get("client_id") != "g-id" || q.Get("response_type") != "code" ||
		q.Get("redirect_uri") != ssoTestIssuer+"/api/v1/auth/google/callback" ||
		q.Get("code_challenge_method") != "S256" || f.nonce == "" || f.state == "" ||
		!strings.Contains(q.Get("scope"), "email") {
		t.Fatalf("authorize query = %v", q)
	}
	st := h.states.m[f.state]
	if st.Provider != GoogleProvider || st.Next != "/invite/abc" || !st.Remember || st.Nonce != f.nonce || s256(st.Verifier) != f.challenge {
		t.Fatalf("state = %+v", st)
	}
	if st.Binding != testBinding || q.Has("binding") {
		t.Fatalf("binding: state %q, authorize query %v", st.Binding, q)
	}
	if resp := h.api.Get(AuthPrefix + "/google/start?binding=" + testBinding + "&next=https%3A%2F%2Fevil.example.com"); resp.Code != http.StatusBadRequest {
		t.Fatalf("foreign next: %d", resp.Code)
	}
	if resp := h.api.Get(AuthPrefix + "/google/start?next=%2F"); resp.Code != http.StatusBadRequest {
		t.Fatalf("no browser binding: %d", resp.Code)
	}
}

func TestGoogleNewUserStartsOnboardingWithTheirName(t *testing.T) {
	h := newGoogleHarness(t, nil)
	f, _ := h.begin(t, "")
	h.idp.Grant("c1", googleGrant(f, "Ada@Example.com", true))

	res := h.handedOff(t, h.callback(t, url.Values{"code": {"c1"}, "state": {f.state}}))
	if res.AccessToken == "" || res.User == nil || res.User.Email != "ada@example.com" || res.Next != "/onboarding/welcome" {
		t.Fatalf("handoff = %+v", res)
	}
	if h.users.names[h.users.byEmail["ada@example.com"].ID] != "Ada Lovelace" {
		t.Errorf("names = %v", h.users.names)
	}
}

func TestGoogleExistingUserKeepsTheRequestedNext(t *testing.T) {
	h := newGoogleHarness(t, nil)
	h.users.byEmail["ada@example.com"] = db.User{ID: uuid.New(), Email: "ada@example.com"}
	f, _ := h.begin(t, "next=%2Finvite%2Fabc")
	h.idp.Grant("c1", googleGrant(f, "ada@example.com", true))

	res := h.handedOff(t, h.callback(t, url.Values{"code": {"c1"}, "state": {f.state}}))
	if res.Next != "/invite/abc" || res.User == nil || res.User.Email != "ada@example.com" {
		t.Fatalf("handoff = %+v", res)
	}
}

func TestGoogleTwoFactorAsksForTheSecondFactor(t *testing.T) {
	h := newGoogleHarness(t, nil)
	u := db.User{ID: uuid.New(), Email: "ada@example.com"}
	h.users.byEmail[u.Email] = u
	h.users.totp[u.ID] = true
	f, _ := h.begin(t, "")
	h.idp.Grant("c1", googleGrant(f, u.Email, true))

	res := h.handedOff(t, h.callback(t, url.Values{"code": {"c1"}, "state": {f.state}}))
	if res.Status != "2fa_required" || res.AccessToken != "" {
		t.Fatalf("handoff = %+v", res)
	}
}

func TestGoogleRefuses(t *testing.T) {
	enforced := fakeSSOLookup{"acme.example.com": {Slug: "acme", Enforce: true}}
	for _, tt := range []struct {
		name string
		run  func(h *googleHarness, f startedFlow) url.Values
		want string
	}{
		{"unverified email", func(h *googleHarness, f startedFlow) url.Values {
			h.idp.Grant("c1", googleGrant(f, "ada@example.com", false))
			return url.Values{"code": {"c1"}, "state": {f.state}}
		}, "oauth_email_unverified"},
		{"domain enforces SSO", func(h *googleHarness, f startedFlow) url.Values {
			h.idp.Grant("c1", googleGrant(f, "ada@acme.example.com", true))
			return url.Values{"code": {"c1"}, "state": {f.state}}
		}, "sso_required"},
		{"wrong nonce", func(h *googleHarness, f startedFlow) url.Values {
			g := googleGrant(f, "ada@example.com", true)
			g.claims["nonce"] = "other"
			h.idp.Grant("c1", g)
			return url.Values{"code": {"c1"}, "state": {f.state}}
		}, "oauth_state_mismatch"},
		{"unknown state", func(h *googleHarness, f startedFlow) url.Values {
			return url.Values{"code": {"c1"}, "state": {"nope"}}
		}, "oauth_state_mismatch"},
		{"account in its deletion grace period", func(h *googleHarness, f startedFlow) url.Values {
			h.users.deleting = map[string]bool{"ada@example.com": true}
			h.idp.Grant("c1", googleGrant(f, "ada@example.com", true))
			return url.Values{"code": {"c1"}, "state": {f.state}}
		}, "account_deleting"},
		{"declined", func(h *googleHarness, f startedFlow) url.Values {
			return url.Values{"error": {"access_denied"}, "state": {f.state}}
		}, "oauth_denied"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			h := newGoogleHarness(t, enforced)
			f, _ := h.begin(t, "")
			wantSignInError(t, h.callback(t, tt.run(h, f)), tt.want)
			if len(h.users.byEmail) != 0 {
				t.Errorf("a user was created: %v", h.users.byEmail)
			}
		})
	}
}

func TestGoogleStateIsSingleUse(t *testing.T) {
	h := newGoogleHarness(t, nil)
	f, _ := h.begin(t, "")
	h.idp.Grant("c1", googleGrant(f, "ada@example.com", true))
	h.handedOff(t, h.callback(t, url.Values{"code": {"c1"}, "state": {f.state}}))
	h.idp.Grant("c2", googleGrant(f, "ada@example.com", true))
	wantSignInError(t, h.callback(t, url.Values{"code": {"c2"}, "state": {f.state}}), "oauth_state_mismatch")
}

func TestGoogleNotConfigured(t *testing.T) {
	_, api := humatest.New(t)
	NewGoogle(config.IdentityConfig{}, newMemStates(), GoogleDeps{}, nil, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))).Register(api)
	if resp := api.Get(AuthPrefix + "/google/start"); resp.Code != http.StatusNotFound {
		t.Fatalf("start without config: %d", resp.Code)
	}
}

package identity

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/oauth2"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/controlplane/identity/users"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// GoogleProvider names Google sign-in in sign-in states and audit events.
const GoogleProvider = "google"

// GoogleIssuer is Google's OIDC issuer.
const GoogleIssuer = "https://accounts.google.com"

var googleScopes = []string{oidc.ScopeOpenID, "email", "profile"}

// GoogleUsers is the user store behind Google sign-in; *PGSignInUsers
// satisfies it.
type GoogleUsers interface {
	FindOrCreateGoogle(ctx context.Context, email string) (db.User, bool, error)
	// DeletionPending reports whether email's only account is deleted and
	// still inside its grace period (an active account wins).
	DeletionPending(ctx context.Context, email string) (bool, error)
	SetNameIfEmpty(ctx context.Context, user uuid.UUID, name string) error
	TOTPConfirmed(ctx context.Context, user uuid.UUID) (bool, error)
	TouchLastLogin(ctx context.Context, user uuid.UUID) error
}

// GoogleDeps are the collaborators of Google sign-in.
type GoogleDeps struct {
	Users    GoogleUsers
	Sessions SessionCreator
	PreAuth  PreAuthStore
	Handoff  HandoffStore
	Audit    AuditRecorder
	// SSO refuses addresses whose organization enforces single sign-on, so
	// Google is never a way around it. Nil checks nothing.
	SSO *SSOEnforcement
}

// Google serves "Continue with Google": GET /api/v1/auth/google/start and
// …/callback, the same authorization-code flow as SSO (state, PKCE, nonce,
// handoff code) against Google. The account is the Google-verified email.
type Google struct {
	cfg        config.GoogleConfig
	deps       GoogleDeps
	states     OAuthStateStore
	limiter    *ratelimit.Limiter
	limit      ratelimit.Rate
	logger     *slog.Logger
	redirect   string
	uiURL      string
	preAuthTTL time.Duration
	client     *http.Client
	now        func() time.Time
	// providerIssuer is Google's issuer; tests point it at a fake.
	providerIssuer string

	mu sync.Mutex
	op *oidc.Provider
}

// NewGoogle returns the Google sign-in endpoints. Without identity.google
// configured both answer 404.
func NewGoogle(cfg config.IdentityConfig, states OAuthStateStore, deps GoogleDeps, limiter *ratelimit.Limiter, logger *slog.Logger) *Google {
	ttl := cfg.PreAuthTTL
	if ttl <= 0 {
		ttl = defaultPreAuthTTL
	}
	return &Google{
		cfg:            cfg.Google,
		deps:           deps,
		states:         states,
		limiter:        limiter,
		limit:          ratelimit.Rate(cfg.RateLimits.OAuthStartPerIP),
		logger:         logger,
		redirect:       cfg.GoogleRedirectURI(),
		uiURL:          strings.TrimRight(cfg.PublicUIURL, "/"),
		preAuthTTL:     ttl,
		client:         &http.Client{Timeout: providerTimeout},
		now:            time.Now,
		providerIssuer: GoogleIssuer,
	}
}

// GoogleStartInput is the request of GET /api/v1/auth/google/start.
type GoogleStartInput struct {
	Next     string `query:"next" maxLength:"2048" doc:"Relative path (starting with a single /) to open after sign-in."`
	Remember bool   `query:"remember" doc:"Keep the session for the long refresh-token lifetime."`
	Binding  string `query:"binding" maxLength:"64" doc:"Required. The browser binding: SHA-256 (base64url) of a random nonce the UI keeps in an httpOnly cookie on the starting browser. The handoff code is redeemable only with that nonce (login CSRF guard)."`
}

// GoogleCallbackInput is the request of GET /api/v1/auth/google/callback.
type GoogleCallbackInput struct {
	Code  string `query:"code" maxLength:"2048" doc:"Authorization code from Google."`
	State string `query:"state" maxLength:"512" doc:"The state the sign-in was started with."`
	Error string `query:"error" maxLength:"256" doc:"Set by Google when the user declined or the request failed."`
}

// Register mounts GET /api/v1/auth/google/start and …/callback.
func (g *Google) Register(api huma.API) {
	mw := huma.Middlewares{}
	if g.limiter != nil {
		mw = append(mw, g.limiter.Limit(api, "google_start", g.limit, ratelimit.Key{}))
	}
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "start-google",
		Method:      http.MethodGet,
		Path:        AuthPrefix + "/google/start",
		Summary:     "Start Google sign-in",
		Description: "Public browser navigation. Starts an authorization-code flow with PKCE and an OIDC nonce against Google, keeps the attempt server-side for 10 minutes keyed by a random state, and redirects (302) to Google. " +
			"Rate-limited per client IP. Answers 404 when Google sign-in is not configured.",
		Tags:          []string{server.TagAuth},
		DefaultStatus: http.StatusFound,
		Middlewares:   mw,
	}, CodeInvalidRequest, CodeRateLimited, CodeInternal), g.start)
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "google-callback",
		Method:      http.MethodGet,
		Path:        AuthPrefix + "/google/callback",
		Summary:     "Finish Google sign-in",
		Description: "Public browser navigation; Google redirects here. Takes the sign-in state (single use), exchanges the code with the PKCE verifier and verifies the `id_token` (signature, issuer, audience, expiry, nonce); its email must be verified. " +
			"An address whose organization enforces single sign-on is refused. The user is found by email or created (a new user starts onboarding, named from Google). " +
			"The session bundle, or the `2fa_required` answer, is kept for 60 seconds under a one-time code and the browser is redirected (302) to `{public_ui_url}/auth/callback?code=…`. " +
			"Failures redirect to `{public_ui_url}/sign-in?error=<code>`: `oauth_state_mismatch`, `oauth_email_unverified`, `oauth_denied`, `sso_required`, `account_deleting` (the address's account is deleted and inside its grace period), `invalid_request` or `internal_error`.",
		Tags:          []string{server.TagAuth},
		DefaultStatus: http.StatusFound,
	}), g.callback)
}

func (g *Google) start(ctx context.Context, in *GoogleStartInput) (*OAuthStartOutput, error) {
	if !g.cfg.Enabled() {
		return nil, huma.Error404NotFound("Google sign-in is not configured")
	}
	next, ok := SafeNext(in.Next)
	if !ok || !validBinding(in.Binding) {
		return nil, Err(CodeInvalidRequest)
	}
	op, err := g.discover(ctx)
	if err != nil {
		g.logger.ErrorContext(ctx, "google start: provider unavailable", "error", err)
		return nil, Err(CodeInternal)
	}
	state, err := randomToken()
	if err != nil {
		return nil, Err(CodeInternal)
	}
	st := OAuthState{Provider: GoogleProvider, Next: next, Intent: OAuthIntentLogin, Remember: in.Remember, Verifier: oauth2.GenerateVerifier(), Binding: in.Binding}
	if st.Nonce, err = randomToken(); err != nil {
		return nil, Err(CodeInternal)
	}
	if err := g.states.Put(ctx, state, st, OAuthStateTTL); err != nil {
		g.logger.ErrorContext(ctx, "google start: store state", "error", err)
		if errors.Is(err, ErrOAuthStateUnavailable) {
			return nil, huma.Error503ServiceUnavailable("sign-in state store unavailable, retry later")
		}
		return nil, Err(CodeInternal)
	}
	loc := g.oauth2(op).AuthCodeURL(state, oauth2.S256ChallengeOption(st.Verifier), oidc.Nonce(st.Nonce),
		oauth2.SetAuthURLParam("prompt", "select_account"))
	return &OAuthStartOutput{Status: http.StatusFound, Location: loc}, nil
}

func (g *Google) oauth2(op *oidc.Provider) *oauth2.Config {
	return &oauth2.Config{ClientID: g.cfg.ClientID, ClientSecret: g.cfg.ClientSecret, Endpoint: op.Endpoint(), RedirectURL: g.redirect, Scopes: googleScopes}
}

// discover fetches Google's OIDC metadata once; a failure is retried next time.
func (g *Google) discover(ctx context.Context) (*oidc.Provider, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.op != nil {
		return g.op, nil
	}
	dctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), discoveryTimeout)
	defer cancel()
	op, err := oidc.NewProvider(oidc.ClientContext(dctx, g.client), g.providerIssuer)
	if err != nil {
		return nil, fmt.Errorf("identity: google oidc discovery: %w", err)
	}
	g.op = op
	return op, nil
}

func (g *Google) callback(ctx context.Context, in *GoogleCallbackInput) (*OAuthCallbackOutput, error) {
	if !g.cfg.Enabled() {
		return nil, huma.Error404NotFound("Google sign-in is not configured")
	}
	res, binding, err := g.finish(ctx, in)
	if err != nil {
		var f *callbackFailure
		if !errors.As(err, &f) {
			f = failure(CodeInternal, "internal", err)
		}
		return g.fail(ctx, f), nil
	}
	code, err := g.deps.Handoff.Issue(ctx, HandoffEntry{Response: *res, Binding: binding}, HandoffTTL)
	if err != nil {
		g.logger.ErrorContext(ctx, "google callback: issue handoff code", "error", err)
		return g.to("/sign-in?" + url.Values{"error": {string(CodeInternal)}}.Encode()), nil
	}
	return g.to("/auth/callback?" + url.Values{"code": {code}}.Encode()), nil
}

type googleClaims struct {
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	Name          string `json:"name"`
}

func (g *Google) finish(ctx context.Context, in *GoogleCallbackInput) (*SignInResponse, string, error) {
	if in.State == "" {
		return nil, "", failure(CodeOAuthStateMismatch, "missing_state", nil)
	}
	// Taking the state burns it whatever happens next.
	st, err := g.states.Take(ctx, in.State)
	switch {
	case errors.Is(err, ErrOAuthStateNotFound):
		return nil, "", failure(CodeOAuthStateMismatch, "unknown_state", nil)
	case err != nil:
		return nil, "", failure(CodeInternal, "load_state", err)
	}
	if st.Provider != GoogleProvider || st.Intent != OAuthIntentLogin {
		return nil, "", failure(CodeOAuthStateMismatch, "provider_mismatch", nil)
	}
	if in.Error != "" {
		if in.Error == "access_denied" {
			return nil, "", &callbackFailure{code: string(CodeOAuthDenied), reason: "access_denied"}
		}
		return nil, "", &callbackFailure{code: string(CodeOAuthDenied), reason: "provider_error", err: errors.New(in.Error)}
	}
	if in.Code == "" {
		return nil, "", failure(CodeInvalidRequest, "missing_code", nil)
	}
	addr, name, err := g.identify(ctx, st, in.Code)
	if err != nil {
		return nil, "", err
	}
	res, err := g.signIn(ctx, addr, name, st)
	return res, st.Binding, err
}

// identify exchanges code, verifies the id_token and returns its verified email and name.
func (g *Google) identify(ctx context.Context, st OAuthState, code string) (string, string, error) {
	op, err := g.discover(ctx)
	if err != nil {
		return "", "", failure(CodeInternal, "provider_unavailable", err)
	}
	pctx := context.WithValue(ctx, oauth2.HTTPClient, g.client)
	tok, err := g.oauth2(op).Exchange(pctx, code, oauth2.VerifierOption(st.Verifier))
	if err != nil {
		var re *oauth2.RetrieveError
		if errors.As(err, &re) {
			return "", "", failure(CodeOAuthStateMismatch, "exchange_rejected", err)
		}
		return "", "", failure(CodeInternal, "exchange", err)
	}
	raw, _ := tok.Extra("id_token").(string)
	if raw == "" {
		return "", "", failure(CodeOAuthStateMismatch, "missing_id_token", nil)
	}
	idt, err := op.Verifier(&oidc.Config{ClientID: g.cfg.ClientID}).Verify(pctx, raw)
	if err != nil {
		return "", "", failure(CodeOAuthStateMismatch, "invalid_id_token", err)
	}
	if st.Nonce == "" || idt.Nonce != st.Nonce {
		return "", "", failure(CodeOAuthStateMismatch, "nonce_mismatch", nil)
	}
	var c googleClaims
	if err := idt.Claims(&c); err != nil {
		return "", "", failure(CodeOAuthStateMismatch, "invalid_id_token", err)
	}
	if !c.EmailVerified {
		return "", "", failure(CodeOAuthEmailUnverified, "email_unverified", nil)
	}
	addr, ok := NormalizeEmail(c.Email)
	if !ok {
		return "", "", failure(CodeOAuthEmailUnverified, "invalid_email", nil)
	}
	return addr, c.Name, nil
}

func (g *Google) signIn(ctx context.Context, addr, name string, st OAuthState) (*SignInResponse, error) {
	d := g.deps
	if d.Users == nil || d.Sessions == nil || d.PreAuth == nil || d.Handoff == nil || d.Audit == nil {
		return nil, failure(CodeInternal, "not_configured", errors.New("google sign-in collaborators not set"))
	}
	if _, required, err := d.SSO.Required(ctx, addr); err != nil {
		return nil, failure(CodeInternal, "sso_enforcement", err)
	} else if required {
		return nil, failure(CodeSSORequired, "sso_required", nil)
	}
	// An account deleted within its grace period is not replaced by a fresh
	// one behind the user's back: Google refuses it, as the email code does,
	// and the account can still be restored.
	if pending, err := d.Users.DeletionPending(ctx, addr); err != nil {
		return nil, failure(CodeInternal, "deletion_pending", err)
	} else if pending {
		return nil, failure(CodeAccountDeleting, "account_deleting", nil)
	}
	user, created, err := d.Users.FindOrCreateGoogle(ctx, addr)
	if err != nil {
		return nil, failure(CodeInternal, "find_or_create_user", err)
	}
	if n := users.CleanName(name); n != "" {
		if err := d.Users.SetNameIfEmpty(ctx, user.ID, n); err != nil {
			g.logger.WarnContext(ctx, "google: could not save profile name", "error", err, "user_id", user.ID.String())
		}
	}
	next := st.Next
	// A new user starts onboarding unless the sign-in asked to go elsewhere.
	if created && (next == "" || next == "/") {
		next = users.OnboardingPath
	}
	if next == "" {
		next = "/"
	}
	amr := []string{token.AMRGoogle}

	twoFactor, err := d.Users.TOTPConfirmed(ctx, user.ID)
	if err != nil {
		return nil, failure(CodeInternal, "load_two_factor", err)
	}
	if twoFactor {
		pre, err := d.PreAuth.Issue(ctx, PreAuth{UserID: user.ID, AMR: amr, Remember: st.Remember, Next: next}, g.preAuthTTL)
		if err != nil {
			return nil, failure(CodeInternal, "issue_pre_auth", err)
		}
		res := NewSignInTwoFactor(pre, next)
		res.Remember = st.Remember
		return &res, nil
	}
	t, err := d.Sessions.Create(ctx, user, st.Remember, session.Meta{AMR: amr})
	if err != nil {
		return nil, failure(CodeInternal, "create_session", err)
	}
	if err := d.Users.TouchLastLogin(ctx, user.ID); err != nil {
		g.logger.ErrorContext(ctx, "google callback: touch last login", "error", err, "user_id", user.ID)
	}
	if err := d.Audit.Record(ctx, audit.Event{
		User:  &user.ID,
		Actor: &user.ID,
		Kind:  audit.LoginSucceeded,
		Meta:  map[string]any{"method": GoogleProvider, "amr": amr, "session_id": t.Session.ID.String(), "remember": st.Remember, "created": created},
	}); err != nil {
		g.logger.ErrorContext(ctx, "google callback: audit", "error", err, "user_id", user.ID)
	}
	res := NewSignInSession(t, next, g.now())
	res.Remember = st.Remember
	return &res, nil
}

// fail logs and audits a failed callback and sends the browser to sign-in with its code.
func (g *Google) fail(ctx context.Context, f *callbackFailure) *OAuthCallbackOutput {
	if f.code == string(CodeInternal) {
		g.logger.ErrorContext(ctx, "google callback failed", "reason", f.reason, "error", f.err)
	} else {
		g.logger.InfoContext(ctx, "google callback rejected", "reason", f.reason, "error", f.err)
	}
	if g.deps.Audit != nil {
		if err := g.deps.Audit.Record(ctx, audit.Event{
			Kind: audit.LoginFailed,
			Meta: map[string]any{"method": GoogleProvider, "reason": f.reason, "code": f.code},
		}); err != nil {
			g.logger.ErrorContext(ctx, "google callback: audit", "error", err)
		}
	}
	return g.to("/sign-in?" + url.Values{"error": {f.code}}.Encode())
}

func (g *Google) to(path string) *OAuthCallbackOutput {
	return &OAuthCallbackOutput{Status: http.StatusFound, Location: g.uiURL + path, CacheControl: "no-store", Referrer: "no-referrer"}
}

// DeletionPending implements GoogleUsers.
func (s *PGSignInUsers) DeletionPending(ctx context.Context, email string) (bool, error) {
	_, err := s.q.GetPendingDeletionUserByEmail(ctx, email)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return false, nil
	case err != nil:
		return false, fmt.Errorf("identity: pending deletion: %w", err)
	}
	return true, nil
}

// FindOrCreateGoogle implements GoogleUsers.
func (s *PGSignInUsers) FindOrCreateGoogle(ctx context.Context, email string) (db.User, bool, error) {
	return s.users.FindOrCreateByVerifiedEmail(ctx, email, users.SourceGoogle)
}

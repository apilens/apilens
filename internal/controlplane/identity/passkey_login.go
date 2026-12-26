package identity

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/passkey"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// PasskeyLoginPrefix is the path prefix of the passkey sign-in ceremony.
const PasskeyLoginPrefix = AuthPrefix + "/passkeys/login"

// PasskeyAuthenticator runs the discoverable sign-in ceremony;
// *passkey.Login satisfies it.
type PasskeyAuthenticator interface {
	Options(ctx context.Context, email string) (string, *protocol.CredentialAssertion, error)
	Verify(ctx context.Context, challengeID string, response []byte) (passkey.LoginResult, error)
}

// LastLoginToucher records a completed sign-in; *PGSignInUsers satisfies
// it.
type LastLoginToucher interface {
	TouchLastLogin(ctx context.Context, user uuid.UUID) error
}

// PreAuthDropper deletes a pending second-factor sign-in;
// *ValkeyPreAuthStore satisfies it.
type PreAuthDropper interface {
	Delete(ctx context.Context, raw string) (bool, error)
}

// PasskeyConfirmStore keeps passkey sign-ins waiting for the person to
// confirm the account; *ValkeyPreAuthStore from
// NewValkeyPasskeyConfirmStore satisfies it.
type PasskeyConfirmStore interface {
	Issue(ctx context.Context, p PreAuth, ttl time.Duration) (string, error)
	// Take removes raw and returns it (ErrPreAuthNotFound when unknown,
	// expired or used).
	Take(ctx context.Context, raw string) (PreAuth, error)
}

// UserByID loads an active user; *db.Queries satisfies it.
type UserByID interface {
	GetUserByID(ctx context.Context, id uuid.UUID) (db.User, error)
}

// PasskeyLoginDeps are the collaborators of the passkey sign-in endpoints.
type PasskeyLoginDeps struct {
	Login    PasskeyAuthenticator
	Users    LastLoginToucher
	Sessions SessionCreator
	Audit    AuditRecorder
	// PreAuth drops the pending 2FA sign-in a passkey sign-in replaces
	// (pre_auth_token). Nil: such tokens are left to expire.
	PreAuth PreAuthDropper
	// Confirm holds a passkey sign-in for another account than the typed
	// address until the person confirms it, and Accounts loads that
	// account again then. Nil Confirm: no check, the passkey signs in.
	Confirm  PasskeyConfirmStore
	Accounts UserByID
	// SSO refuses accounts at a domain whose organization enforces single
	// sign-on (sso_required), like the email start. Nil checks nothing.
	SSO *SSOEnforcement
}

// PasskeyLoginOptionsBody is the optional request body of POST
// …/passkeys/login/options.
type PasskeyLoginOptionsBody struct {
	Email string `json:"email,omitempty" maxLength:"254" doc:"Optional hint. When it names an account with passkeys, allowCredentials lists them; otherwise the options are fully discoverable."`
}

// PasskeyLoginOptionsInput is the request of POST …/passkeys/login/options.
type PasskeyLoginOptionsInput struct {
	Body *PasskeyLoginOptionsBody
}

// PasskeyLoginOptionsResponse is the body of POST …/passkeys/login/options.
type PasskeyLoginOptionsResponse struct {
	ChallengeID string          `json:"challenge_id" doc:"Send back with the verify request. Valid for 5 minutes, once."`
	Options     json.RawMessage `json:"options" doc:"CredentialRequestOptions ({publicKey: ...}) for navigator.credentials.get(); add mediation: \"conditional\" for autofill."`
}

// PasskeyLoginOptionsOutput is the response of POST
// …/passkeys/login/options.
type PasskeyLoginOptionsOutput struct {
	Body PasskeyLoginOptionsResponse
}

// PasskeyLoginVerifyBody is the request body of POST
// …/passkeys/login/verify.
type PasskeyLoginVerifyBody struct {
	ChallengeID string          `json:"challenge_id" minLength:"1" maxLength:"128" doc:"The challenge_id from the options response."`
	Response    json.RawMessage `json:"response" doc:"The PublicKeyCredential from navigator.credentials.get(), JSON-encoded (PublicKeyCredential.toJSON())."`
	Remember    bool            `json:"remember,omitempty" doc:"Keep the session for identity.refresh_token_ttl (30 days) instead of identity.refresh_token_ttl_short (24 hours)."`
	Next        string          `json:"next,omitempty" maxLength:"512" doc:"Relative path (starting with a single /) to open after sign-in; echoed back."`
	// The 2FA step's "use a passkey": the passkey finishes the sign-in, so
	// the half-done one must not stay usable for its remaining minutes.
	PreAuthToken string `json:"pre_auth_token,omitempty" maxLength:"128" doc:"When signing in from the two-factor step: the pending sign-in's pre_auth_token, deleted once the passkey signs in."`
	// The sign-in page's typed address: a passkey of another account must
	// not switch accounts without asking.
	Email string `json:"email,omitempty" maxLength:"254" doc:"The address typed on the sign-in page, if any. When the passkey belongs to another account, the answer is 409 passkey_account_mismatch (with that account's email and a pending_token for POST …/login/confirm) instead of a session."`
}

// PasskeyLoginVerifyInput is the request of POST …/passkeys/login/verify.
type PasskeyLoginVerifyInput struct {
	Body PasskeyLoginVerifyBody
}

// PasskeyLoginConfirmBody is the request body of POST
// …/passkeys/login/confirm.
type PasskeyLoginConfirmBody struct {
	PendingToken string `json:"pending_token" minLength:"1" maxLength:"128" doc:"The pending_token of a passkey_account_mismatch answer."`
}

// PasskeyLoginConfirmInput is the request of POST …/passkeys/login/confirm.
type PasskeyLoginConfirmInput struct {
	Body PasskeyLoginConfirmBody
}

// PasskeyLogin serves the passkey sign-in endpoints.
type PasskeyLogin struct {
	deps       PasskeyLoginDeps
	limiter    *ratelimit.Limiter
	perIP      ratelimit.Rate
	confirmTTL time.Duration
	logger     *slog.Logger
	now        func() time.Time
}

// NewPasskeyLogin returns the passkey sign-in endpoints. limiter enforces
// identity.rate_limits.passkey_login_per_ip on each of them.
func NewPasskeyLogin(cfg config.IdentityConfig, deps PasskeyLoginDeps, limiter *ratelimit.Limiter, logger *slog.Logger) *PasskeyLogin {
	ttl := cfg.PreAuthTTL
	if ttl <= 0 {
		ttl = defaultPreAuthTTL
	}
	return &PasskeyLogin{
		deps:       deps,
		limiter:    limiter,
		perIP:      ratelimit.Rate(cfg.RateLimits.PasskeyLoginPerIP),
		confirmTTL: ttl,
		logger:     logger,
		now:        time.Now,
	}
}

// Register mounts POST …/passkeys/login/options, …/login/verify and
// …/login/confirm. All are public.
func (p *PasskeyLogin) Register(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "passkey-login-options",
		Method:      http.MethodPost,
		Path:        PasskeyLoginPrefix + "/options",
		Summary:     "Start signing in with a passkey",
		Description: "Public. Starts a discoverable (username-less) passkey sign-in, also usable for conditional UI (autofill). " +
			"Returns a `challenge_id` (valid 5 minutes, once) and the `options` for `navigator.credentials.get()`. " +
			"An optional `email` hint narrows `allowCredentials` to that account's passkeys; an unknown address gets fully discoverable options. " +
			"Rate-limited per IP (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{p.limiter.Limit(api, "passkey_login_options", p.perIP, ratelimit.Key{})},
	}, CodeInvalidRequest, CodeRateLimited, CodeInternal), p.options)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "passkey-login-verify",
		Method:      http.MethodPost,
		Path:        PasskeyLoginPrefix + "/verify",
		Summary:     "Sign in with a passkey",
		Description: "Public. Verifies the authenticator's assertion for the options of `challenge_id`, resolving the user from the passkey's user handle, " +
			"and answers the session bundle (`amr: [\"passkey\"]`; `remember` picks the session lifetime) with `next` echoed. " +
			"A passkey is phishing-resistant and user-verifying, so two-factor authentication is not asked for; " +
			"from the two-factor step, send that sign-in's `pre_auth_token` and it is deleted once the passkey signs in. " +
			"An account at a domain whose organization enforces single sign-on gets 403 `sso_required` with the organization's `start_url` and the account's `email`: a passkey cannot stand in for the identity provider. " +
			"With `email` (the address typed on the sign-in page), a passkey of another account answers 409 `passkey_account_mismatch` with that account's `email` and a `pending_token` instead of a session: POST …/login/confirm signs it in once the person agrees. " +
			"Answers 401 `passkey_unknown` for a passkey that is not registered, and 401 `passkey_failed` when the challenge is unknown, expired or used, " +
			"the assertion does not verify, or its signature counter went backwards (a possibly cloned authenticator). " +
			"Rate-limited per IP (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{p.limiter.Limit(api, "passkey_login_verify", p.perIP, ratelimit.Key{})},
	}, CodeInvalidRequest, CodePasskeyUnknown, CodePasskeyFailed, CodePasskeyAccountMismatch, CodeSSORequired, CodeRateLimited, CodeInternal), p.verify)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "passkey-login-confirm",
		Method:      http.MethodPost,
		Path:        PasskeyLoginPrefix + "/confirm",
		Summary:     "Sign in to a passkey's account after confirming it",
		Description: "Public. Finishes a passkey sign-in that answered 409 `passkey_account_mismatch`: the person chose to continue as the passkey's account. " +
			"Answers that account's session bundle (`amr: [\"passkey\"]`) with the `remember` and `next` of the verify request. " +
			"The `pending_token` is valid 5 minutes, once; an unknown, expired or used one answers 401 `invalid_token`. " +
			"An account whose domain enforced single sign-on meanwhile answers 403 `sso_required`. " +
			"Rate-limited per IP (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{p.limiter.Limit(api, "passkey_login_confirm", p.perIP, ratelimit.Key{})},
	}, CodeInvalidRequest, CodeInvalidToken, CodeSSORequired, CodeRateLimited, CodeInternal), p.confirm)
}

func (p *PasskeyLogin) options(ctx context.Context, in *PasskeyLoginOptionsInput) (*PasskeyLoginOptionsOutput, error) {
	var addr string
	if in.Body != nil && in.Body.Email != "" {
		var ok bool
		if addr, ok = NormalizeEmail(in.Body.Email); !ok {
			return nil, Err(CodeInvalidRequest)
		}
	}
	id, assertion, err := p.deps.Login.Options(ctx, addr)
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey login options", "error", err)
		return nil, Err(CodeInternal)
	}
	b, err := json.Marshal(assertion)
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey login options: encode", "error", err)
		return nil, Err(CodeInternal)
	}
	return &PasskeyLoginOptionsOutput{Body: PasskeyLoginOptionsResponse{ChallengeID: id, Options: b}}, nil
}

func (p *PasskeyLogin) verify(ctx context.Context, in *PasskeyLoginVerifyInput) (*SignInOutput, error) {
	if len(in.Body.Response) == 0 || len(in.Body.Response) > maxPasskeyResponse || string(in.Body.Response) == "null" {
		return nil, Err(CodeInvalidRequest)
	}
	var next string
	if in.Body.Next != "" {
		n, ok := SafeNext(in.Body.Next)
		if !ok {
			return nil, Err(CodeInvalidRequest)
		}
		next = n
	}

	var typed string
	if in.Body.Email != "" {
		var ok bool
		if typed, ok = NormalizeEmail(in.Body.Email); !ok {
			return nil, Err(CodeInvalidRequest)
		}
	}

	res, err := p.deps.Login.Verify(ctx, in.Body.ChallengeID, in.Body.Response)
	switch {
	case err == nil:
	case errors.Is(err, passkey.ErrUnknownCredential):
		return nil, p.fail(ctx, nil, CodePasskeyUnknown, "unknown_credential", err)
	case errors.Is(err, passkey.ErrCloned):
		return nil, p.fail(ctx, &res, CodePasskeyFailed, "sign_count_regressed", err)
	case errors.Is(err, passkey.ErrChallengeNotFound):
		return nil, p.fail(ctx, nil, CodePasskeyFailed, "challenge_not_found", err)
	case errors.Is(err, passkey.ErrVerification):
		return nil, p.fail(ctx, nil, CodePasskeyFailed, "verification_failed", err)
	default:
		p.logger.ErrorContext(ctx, "passkey login verify", "error", err)
		return nil, Err(CodeInternal)
	}

	user := res.User
	// SSO enforced for the account's domain: the identity provider is the
	// only way in, passkey or not (K7).
	if err := p.ssoRequired(ctx, user, res.Credential.ID.String()); err != nil {
		return nil, err
	}
	// Typed one address, picked another account's passkey: ask first.
	if typed != "" && p.deps.Confirm != nil && !strings.EqualFold(typed, user.Email) {
		return nil, p.holdForConfirm(ctx, res, in.Body.Remember, next)
	}
	if in.Body.PreAuthToken != "" && p.deps.PreAuth != nil {
		// Whoever's passkey it was, the pending sign-in in this browser is
		// abandoned. A failure only leaves it to expire.
		if _, err := p.deps.PreAuth.Delete(ctx, in.Body.PreAuthToken); err != nil {
			p.logger.ErrorContext(ctx, "passkey login verify: drop pre-auth", "error", err, "user_id", user.ID)
		}
	}
	return p.signIn(ctx, user, res.Credential.ID.String(), in.Body.Remember, next, nil)
}

// holdForConfirm parks a verified passkey sign-in whose account is not the
// typed address and answers passkey_account_mismatch with its token.
func (p *PasskeyLogin) holdForConfirm(ctx context.Context, res passkey.LoginResult, remember bool, next string) error {
	raw, err := p.deps.Confirm.Issue(ctx, PreAuth{
		UserID:    res.User.ID,
		AMR:       []string{token.AMRPasskey},
		Remember:  remember,
		Next:      next,
		PasskeyID: res.Credential.ID.String(),
	}, p.confirmTTL)
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey login verify: hold for confirm", "error", err, "user_id", res.User.ID)
		return Err(CodeInternal)
	}
	return ErrPasskeyAccountMismatch(raw, res.User.Email)
}

// confirm signs in the passkey's account of a passkey_account_mismatch
// answer.
func (p *PasskeyLogin) confirm(ctx context.Context, in *PasskeyLoginConfirmInput) (*SignInOutput, error) {
	if p.deps.Confirm == nil || p.deps.Accounts == nil {
		return nil, Err(CodeInvalidToken)
	}
	pre, err := p.deps.Confirm.Take(ctx, in.Body.PendingToken)
	switch {
	case err == nil:
	case errors.Is(err, ErrPreAuthNotFound):
		return nil, Err(CodeInvalidToken)
	default:
		p.logger.ErrorContext(ctx, "passkey login confirm: take", "error", err)
		return nil, Err(CodeInternal)
	}
	// Deleted or deactivated meanwhile: the token is spent either way.
	user, err := p.deps.Accounts.GetUserByID(ctx, pre.UserID)
	switch {
	case err == nil:
	case errors.Is(err, pgx.ErrNoRows):
		return nil, Err(CodeInvalidToken)
	default:
		p.logger.ErrorContext(ctx, "passkey login confirm: load user", "error", err, "user_id", pre.UserID)
		return nil, Err(CodeInternal)
	}
	if err := p.ssoRequired(ctx, user, pre.PasskeyID); err != nil {
		return nil, err
	}
	return p.signIn(ctx, user, pre.PasskeyID, pre.Remember, pre.Next, map[string]any{"confirmed_account": true})
}

// ssoRequired refuses user, audited as login.failed, when their domain's
// organization enforces single sign-on; nil otherwise.
func (p *PasskeyLogin) ssoRequired(ctx context.Context, user db.User, passkeyID string) error {
	startURL, required, err := p.deps.SSO.Required(ctx, strings.ToLower(user.Email))
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey login: sso enforcement", "error", err, "user_id", user.ID)
		return Err(CodeInternal)
	}
	if !required {
		return nil
	}
	p.logger.InfoContext(ctx, "passkey login refused: sso enforced", "user_id", user.ID)
	ev := audit.Event{User: &user.ID, Kind: audit.LoginFailed, Meta: map[string]any{"method": "passkey", "reason": "sso_required", "passkey_id": passkeyID}}
	if err := p.deps.Audit.Record(ctx, ev); err != nil {
		p.logger.ErrorContext(ctx, "passkey login: audit", "error", err)
	}
	prob := ErrSSORequired(startURL)
	prob.Email = user.Email
	return prob
}

// signIn creates the passkey session of user and records it.
func (p *PasskeyLogin) signIn(ctx context.Context, user db.User, passkeyID string, remember bool, next string, meta map[string]any) (*SignInOutput, error) {
	t, err := p.deps.Sessions.Create(ctx, user, remember, session.Meta{AMR: []string{token.AMRPasskey}})
	if err != nil {
		p.logger.ErrorContext(ctx, "passkey login: create session", "error", err, "user_id", user.ID)
		return nil, Err(CodeInternal)
	}
	// The session exists: bookkeeping failures below are logged, not
	// returned.
	if err := p.deps.Users.TouchLastLogin(ctx, user.ID); err != nil {
		p.logger.ErrorContext(ctx, "passkey login: touch last login", "error", err, "user_id", user.ID)
	}
	ev := map[string]any{
		"method":     "passkey",
		"passkey_id": passkeyID,
		"session_id": t.Session.ID.String(),
		"remember":   remember,
	}
	for k, v := range meta {
		ev[k] = v
	}
	if err := p.deps.Audit.Record(ctx, audit.Event{User: &user.ID, Actor: &user.ID, Kind: audit.LoginSucceeded, Meta: ev}); err != nil {
		p.logger.ErrorContext(ctx, "passkey login: audit", "error", err, "user_id", user.ID)
	}
	return &SignInOutput{Body: NewSignInSession(t, next, p.now())}, nil
}

// fail audits login.failed and returns the problem for code. res names the
// user and passkey when they are known (a regressed counter).
func (p *PasskeyLogin) fail(ctx context.Context, res *passkey.LoginResult, code ErrCode, reason string, cause error) error {
	p.logger.InfoContext(ctx, "passkey login verify rejected", "reason", reason, "error", cause)
	ev := audit.Event{Kind: audit.LoginFailed, Meta: map[string]any{"method": "passkey", "reason": reason}}
	if res != nil && res.User.ID != uuid.Nil {
		ev.User = &res.User.ID
		ev.Meta["passkey_id"] = res.Credential.ID.String()
	}
	if err := p.deps.Audit.Record(ctx, ev); err != nil {
		p.logger.ErrorContext(ctx, "passkey login verify: audit", "error", err)
	}
	return Err(code)
}

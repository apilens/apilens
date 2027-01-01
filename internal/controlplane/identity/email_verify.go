package identity

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/controlplane/identity/users"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// defaultPreAuthTTL applies when identity.pre_auth_ttl is unset (tests, the
// OpenAPI dump); config validation requires it in a running server.
const defaultPreAuthTTL = 5 * time.Minute

// EmailCodes verifies emailed sign-in codes and magic links;
// *emailauth.Service satisfies it.
type EmailCodes interface {
	VerifyCode(ctx context.Context, email, code string) (db.AuthEmailToken, error)
	VerifyLink(ctx context.Context, token string) (db.AuthEmailToken, error)
}

// SessionCreator starts sessions; *session.Service satisfies it.
type SessionCreator interface {
	Create(ctx context.Context, user db.User, remember bool, meta session.Meta) (session.Tokens, error)
}

// EmailVerifyUsers is SignInUsers plus naming a new user from the sign-up
// form; *PGSignInUsers satisfies it.
type EmailVerifyUsers interface {
	SignInUsers
	// SetNameIfEmpty gives the user a name unless they already have one.
	SetNameIfEmpty(ctx context.Context, user uuid.UUID, name string) error
}

// EmailVerifyDeps are the collaborators of the email-verify endpoint.
type EmailVerifyDeps struct {
	Codes    EmailCodes
	Users    EmailVerifyUsers
	Sessions SessionCreator
	PreAuth  PreAuthStore
	Audit    AuditRecorder
	// SSO refuses a code or link of an address whose organization enforces
	// single sign-on (sso_required), also one emailed before enforcement was
	// turned on. Nil checks nothing.
	SSO *SSOEnforcement
}

// EmailVerifyBody is the request body of POST /api/v1/auth/email/verify.
type EmailVerifyBody struct {
	Email    string `json:"email" format:"email" minLength:"3" maxLength:"254" doc:"Address the code was emailed to."`
	Code     string `json:"code" minLength:"1" maxLength:"64" doc:"The 6-digit code from the email. Spaces and hyphens are ignored."`
	Remember bool   `json:"remember,omitempty" doc:"Keep the session for identity.refresh_token_ttl (30 days) instead of identity.refresh_token_ttl_short (24 hours)."`
}

// EmailVerifyInput is the request of POST /api/v1/auth/email/verify.
type EmailVerifyInput struct {
	Body EmailVerifyBody
}

// SignInOutput is the response of a first-factor sign-in.
type SignInOutput struct {
	Body SignInResponse
}

// EmailVerify serves POST /api/v1/auth/email/verify, POST
// /api/v1/auth/email/verify-link and GET /api/v1/auth/email/link.
type EmailVerify struct {
	deps       EmailVerifyDeps
	uiURL      string
	limiter    *ratelimit.Limiter
	perEmail   ratelimit.Rate
	preAuthTTL time.Duration
	logger     *slog.Logger
	now        func() time.Time
}

// NewEmailVerify returns the email-verify endpoint. limiter enforces
// identity.rate_limits.code_verify_per_email.
func NewEmailVerify(cfg config.IdentityConfig, deps EmailVerifyDeps, limiter *ratelimit.Limiter, logger *slog.Logger) *EmailVerify {
	ttl := cfg.PreAuthTTL
	if ttl <= 0 {
		ttl = defaultPreAuthTTL
	}
	return &EmailVerify{
		deps:       deps,
		uiURL:      strings.TrimRight(cfg.PublicUIURL, "/"),
		limiter:    limiter,
		perEmail:   ratelimit.Rate(cfg.RateLimits.CodeVerifyPerEmail),
		preAuthTTL: ttl,
		logger:     logger,
		now:        time.Now,
	}
}

// Register mounts POST /api/v1/auth/email/verify, POST
// /api/v1/auth/email/verify-link and GET /api/v1/auth/email/link.
func (e *EmailVerify) Register(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "verify-email-code",
		Method:      http.MethodPost,
		Path:        AuthPrefix + "/email/verify",
		Summary:     "Sign in with an emailed code",
		Description: "Public. Checks the 6-digit code of the latest sign-in email sent to the address and consumes it. " +
			"The user is found or, on first sign-in, created, and the address is marked verified. " +
			"Answers the session bundle (`amr: [\"email\"]`; `remember` picks the session lifetime) or, " +
			"when the user has two-factor authentication enabled, `{status: \"2fa_required\", pre_auth_token}`. " +
			"Either answer carries the `next` path the email was requested with; a new user who requested none gets `/onboarding/welcome`. " +
			"A wrong code, an unknown address and an address with no outstanding email all answer `invalid_code`; " +
			"a wrong guess counted against a live code also carries `attempts_left`, kept on the server so a page refresh does not reset it; " +
			"a code whose email was already used (by its link or code) or superseded by a resend answers `code_used` and counts no attempt; " +
			"the fifth wrong code locks the email (`too_many_attempts`) until a new one is requested. " +
			"An address whose organization enforces single sign-on (also when it started enforcing after the email was sent) answers 403 `sso_required` with `start_url`. " +
			"Rate-limited per email address (429 `rate_limited` with Retry-After).",
		Tags: []string{server.TagAuth},
	}, CodeInvalidRequest, CodeInvalidCode, CodeCodeUsed, CodeCodeExpired, CodeTooManyAttempts, CodeSSORequired, CodeRateLimited, CodeInternal), e.verify)
	e.registerLink(api)
}

func (e *EmailVerify) verify(ctx context.Context, in *EmailVerifyInput) (*SignInOutput, error) {
	addr, ok := NormalizeEmail(in.Body.Email)
	if !ok {
		return nil, Err(CodeInvalidRequest)
	}
	row, err := e.checkCode(ctx, addr, in.Body.Code)
	if err != nil {
		return nil, err
	}
	return e.signIn(ctx, addr, row, in.Body.Remember, "email verify")
}

// checkCode consumes the sign-in code emailed to addr (normalized) and returns
// its email row, or the problem to answer.
func (e *EmailVerify) checkCode(ctx context.Context, addr, code string) (db.AuthEmailToken, error) {
	res, err := e.limiter.Allow(ctx, "code_verify:email", addr, e.perEmail)
	if err != nil {
		e.logger.ErrorContext(ctx, "email verify: rate limiter unavailable; refusing", "error", err)
		return db.AuthEmailToken{}, huma.Error503ServiceUnavailable("rate limiter unavailable, retry later")
	}
	if !res.Allowed {
		return db.AuthEmailToken{}, ErrRetryAfter(CodeRateLimited, res.RetryAfter)
	}

	row, err := e.deps.Codes.VerifyCode(ctx, addr, code)
	switch {
	case err == nil:
	case errors.Is(err, emailauth.ErrCodeUsed):
		return db.AuthEmailToken{}, e.fail(ctx, addr, CodeCodeUsed)
	case errors.Is(err, emailauth.ErrInvalidCode):
		p := e.fail(ctx, addr, CodeInvalidCode)
		if left, ok := emailauth.AttemptsLeft(err); ok {
			p.AttemptsLeft = left
		}
		return db.AuthEmailToken{}, p
	case errors.Is(err, emailauth.ErrCodeExpired):
		return db.AuthEmailToken{}, e.fail(ctx, addr, CodeCodeExpired)
	case errors.Is(err, emailauth.ErrTooManyAttempts):
		return db.AuthEmailToken{}, e.fail(ctx, addr, CodeTooManyAttempts)
	default:
		e.logger.ErrorContext(ctx, "email verify: verify code", "error", err)
		return db.AuthEmailToken{}, Err(CodeInternal)
	}
	// Only sign-in and sign-up emails sign in; a code sent to verify or
	// change an address does not.
	if !signInIntent(row) {
		return db.AuthEmailToken{}, e.fail(ctx, addr, CodeInvalidCode)
	}
	return row, nil
}

// signInIntent reports whether the email row may sign in: only sign-in and
// sign-up emails do, not one sent to verify or change an address.
func signInIntent(row db.AuthEmailToken) bool {
	intent := emailauth.Intent(row.Intent)
	return intent == emailauth.IntentSignIn || intent == emailauth.IntentSignUp
}

// signIn finishes a sign-in from the consumed email row sent to addr: it
// finds or creates the user of addr and answers the session bundle or
// 2fa_required. op prefixes log messages.
func (e *EmailVerify) signIn(ctx context.Context, addr string, row db.AuthEmailToken, remember bool, op string) (*SignInOutput, error) {
	startURL, required, err := e.deps.SSO.Required(ctx, addr)
	if err != nil {
		e.logger.ErrorContext(ctx, op+": sso enforcement", "error", err)
		return nil, Err(CodeInternal)
	}
	if required {
		p := e.fail(ctx, addr, CodeSSORequired)
		p.StartURL = startURL
		return nil, p
	}
	user, created, err := e.deps.Users.FindOrCreateVerified(ctx, addr)
	if err != nil {
		e.logger.ErrorContext(ctx, op+": find or create user", "error", err)
		return nil, Err(CodeInternal)
	}
	return e.finish(ctx, user, created, row, remember, "email", op)
}

// finish signs user in after their address was proven, by the code of row or
// by an invitation link. method is what the audit trail records.
func (e *EmailVerify) finish(ctx context.Context, user db.User, created bool, row db.AuthEmailToken, remember bool, method, op string) (*SignInOutput, error) {
	var next string
	if row.NextPath != nil {
		next = *row.NextPath
	}
	// A new user starts onboarding unless the sign-in asked to go elsewhere.
	if created && next == "" {
		next = users.OnboardingPath
	}
	// The names typed on sign up name only the account this code created; an
	// account that already existed keeps its own. The sign-in goes on without
	// them on failure: onboarding's name step asks again.
	if created {
		if name := signUpName(row); name != "" {
			if err := e.deps.Users.SetNameIfEmpty(ctx, user.ID, name); err != nil {
				e.logger.ErrorContext(ctx, op+": set sign-up name", "error", err, "user_id", user.ID)
			} else {
				user.Name = name
			}
		}
	}
	amr := []string{token.AMREmail}

	twoFactor, err := e.deps.Users.TOTPConfirmed(ctx, user.ID)
	if err != nil {
		e.logger.ErrorContext(ctx, op+": load two-factor state", "error", err, "user_id", user.ID)
		return nil, Err(CodeInternal)
	}
	if twoFactor {
		pre, err := e.deps.PreAuth.Issue(ctx, PreAuth{UserID: user.ID, AMR: amr, Remember: remember, Next: next}, e.preAuthTTL)
		if err != nil {
			e.logger.ErrorContext(ctx, op+": issue pre-auth token", "error", err, "user_id", user.ID)
			return nil, Err(CodeInternal)
		}
		return &SignInOutput{Body: NewSignInTwoFactor(pre, next)}, nil
	}

	t, err := e.deps.Sessions.Create(ctx, user, remember, session.Meta{AMR: amr})
	if err != nil {
		e.logger.ErrorContext(ctx, op+": create session", "error", err, "user_id", user.ID)
		return nil, Err(CodeInternal)
	}
	// The session exists: bookkeeping failures below are logged, not
	// returned.
	if err := e.deps.Users.TouchLastLogin(ctx, user.ID); err != nil {
		e.logger.ErrorContext(ctx, op+": touch last login", "error", err, "user_id", user.ID)
	}
	if err := e.deps.Audit.Record(ctx, audit.Event{
		User:  &user.ID,
		Actor: &user.ID,
		Kind:  audit.LoginSucceeded,
		Meta:  map[string]any{"method": method, "session_id": t.Session.ID.String(), "remember": remember},
	}); err != nil {
		e.logger.ErrorContext(ctx, op+": audit", "error", err, "user_id", user.ID)
	}
	return &SignInOutput{Body: NewSignInSession(t, next, e.now())}, nil
}

// signUpName is the display name from the names a sign-up email carries:
// "First Last", or the first name alone when the two do not fit users.name's
// 100 characters. Empty when the email carries none.
func signUpName(row db.AuthEmailToken) string {
	var parts []string
	for _, p := range []*string{row.FirstName, row.LastName} {
		if p != nil && strings.TrimSpace(*p) != "" {
			parts = append(parts, strings.TrimSpace(*p))
		}
	}
	if name := users.CleanName(strings.Join(parts, " ")); name != "" || len(parts) == 0 {
		return name
	}
	return users.CleanName(parts[0])
}

// fail audits login.failed and returns the problem for code. The user is not
// looked up, so the audit trail costs no extra query per guess.
func (e *EmailVerify) fail(ctx context.Context, addr string, code ErrCode) *Problem {
	if err := e.deps.Audit.Record(ctx, audit.Event{
		Kind: audit.LoginFailed,
		Meta: map[string]any{"method": "email", "email": addr, "reason": string(code)},
	}); err != nil {
		e.logger.ErrorContext(ctx, "email verify: audit", "error", err)
	}
	return Err(code)
}

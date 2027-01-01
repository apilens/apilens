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

	"github.com/apilens/apilens/internal/controlplane/identity/emailauth"
	"github.com/apilens/apilens/internal/controlplane/identity/emailchange"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// Paths of the email change of the signed-in user.
const (
	EmailChangePath  = MePath + "/email/change"
	EmailConfirmPath = MePath + "/email/confirm"
)

// EmailChangeService starts and confirms email changes;
// *emailchange.Service satisfies it.
type EmailChangeService interface {
	Start(ctx context.Context, id uuid.UUID, newEmail string) (emailchange.Pending, error)
	Confirm(ctx context.Context, id, currentSession uuid.UUID, code string) (db.User, error)
	// PendingEmail is the address of id's pending change, "" when none.
	PendingEmail(ctx context.Context, id uuid.UUID) (string, error)
}

// EmailChangeInput is the request of POST /api/v1/users/me/email/change.
type EmailChangeInput struct {
	Body struct {
		NewEmail string `json:"new_email" format:"email" minLength:"3" maxLength:"254" doc:"Address to move the account to. A code is emailed to it."`
	}
}

// EmailChangeOutput is the response of POST /api/v1/users/me/email/change.
type EmailChangeOutput struct {
	Body struct {
		PendingEmail string    `json:"pending_email" format:"email" doc:"The address the confirmation code was sent to."`
		ExpiresAt    time.Time `json:"expires_at" doc:"When the code stops working."`
	}
}

// EmailConfirmInput is the request of POST /api/v1/users/me/email/confirm.
type EmailConfirmInput struct {
	Body struct {
		Code string `json:"code" minLength:"1" maxLength:"64" doc:"The 6-digit code emailed to the new address; spaces and hyphens are ignored."`
	}
}

// EmailChange serves POST /api/v1/users/me/email/change and /confirm.
type EmailChange struct {
	svc    EmailChangeService
	logger *slog.Logger
	// recentAuth guards start (authz.RequireRecentAuth); nil checks nothing.
	recentAuth   func(huma.Context, func(huma.Context))
	limiter      *ratelimit.Limiter
	perUser      ratelimit.Rate
	perEmail     ratelimit.Rate
	codePerEmail ratelimit.Rate
}

// NewEmailChange returns the email change endpoints over svc.
func NewEmailChange(svc EmailChangeService, logger *slog.Logger) *EmailChange {
	return &EmailChange{svc: svc, logger: logger}
}

// WithRecentAuth runs mw, authz.RequireRecentAuth with
// identity.sensitive_action_max_age, before start: a stolen session must
// not move the account to another address (an older sign-in answers
// reauth_required). authz imports this package, hence the middleware is
// passed in.
func (e *EmailChange) WithRecentAuth(mw func(huma.Context, func(huma.Context))) *EmailChange {
	e.recentAuth = mw
	return e
}

// WithRateLimit limits start and confirm each to email_change_per_user per
// user, start to email_start_per_email per new address (no email bombing of
// an address), and confirm to code_verify_per_email per pending address,
// shared with sign-in code checks so no path adds guesses at a code sent
// there. Without it they are not limited.
func (e *EmailChange) WithRateLimit(limiter *ratelimit.Limiter, limits config.RateLimitsConfig) *EmailChange {
	e.limiter = limiter
	e.perUser = ratelimit.Rate(limits.EmailChangePerUser)
	e.perEmail = ratelimit.Rate(limits.EmailStartPerEmail)
	e.codePerEmail = ratelimit.Rate(limits.CodeVerifyPerEmail)
	return e
}

// allow spends one request of key under scope at rate; it answers
// rate_limited with the wait once they are used up, and fails closed when
// the limiter is down.
func (e *EmailChange) allow(ctx context.Context, scope, key string, rate ratelimit.Rate) error {
	if e.limiter == nil {
		return nil
	}
	res, err := e.limiter.Allow(ctx, scope, key, rate)
	if err != nil {
		e.logger.ErrorContext(ctx, "email change: rate limiter unavailable; refusing", "error", err)
		return huma.Error503ServiceUnavailable("rate limiter unavailable, retry later")
	}
	if !res.Allowed {
		return ErrRetryAfter(CodeRateLimited, res.RetryAfter)
	}
	return nil
}

// Register mounts the email change operations. They declare the session
// scheme, so authn.Middleware must be installed on api before.
func (e *EmailChange) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	var recent huma.Middlewares
	if e.recentAuth != nil {
		recent = huma.Middlewares{e.recentAuth}
	}
	huma.Register(api, Operation(api, huma.Operation{
		OperationID:   "start-email-change",
		Method:        http.MethodPost,
		Path:          EmailChangePath,
		DefaultStatus: http.StatusAccepted,
		Summary:       "Start changing the signed-in user's email",
		Description: "Emails a 6-digit code to `new_email`; confirm it with `/users/me/email/confirm`. A new request replaces the pending one. Answers `email_taken` when another account uses the address, and `invalid_request` when it is already the user's. " +
			"Needs a recent sign-in (`identity.sensitive_action_max_age`, 403 `reauth_required` otherwise; see `/auth/reauth`). " +
			"Limited per user (`identity.rate_limits.email_change_per_user`) and per new address (`email_start_per_email`); 429 `rate_limited` with Retry-After.",
		Tags:        []string{server.TagUsers},
		Security:    security,
		Middlewares: recent,
	}, CodeInvalidRequest, CodeEmailTaken, CodeUnauthenticated, CodeSessionExpired, CodeReauthRequired, CodeRateLimited, CodeInternal), e.start)

	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "confirm-email-change",
		Method:      http.MethodPost,
		Path:        EmailConfirmPath,
		Summary:     "Confirm the signed-in user's new email",
		Description: "Checks the code sent to the new address and makes it the account's verified email. Every other session is signed out and the old address gets a security alert. Audited as `email.changed`. " +
			"Limited per user (`identity.rate_limits.email_change_per_user`) and per pending address (`code_verify_per_email`, shared with sign-in code checks); 429 `rate_limited` with Retry-After.",
		Tags:     []string{server.TagUsers},
		Security: security,
	}, CodeInvalidCode, CodeCodeExpired, CodeTooManyAttempts, CodeEmailTaken, CodeUnauthenticated, CodeSessionExpired, CodeRateLimited, CodeInternal), e.confirm)
}

func (e *EmailChange) start(ctx context.Context, in *EmailChangeInput) (*EmailChangeOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, Err(CodeUnauthenticated)
	}
	if err := e.allow(ctx, "email_change:user", p.UserID.String(), e.perUser); err != nil {
		return nil, err
	}
	addr := strings.ToLower(strings.TrimSpace(in.Body.NewEmail))
	if err := e.allow(ctx, "email_change:email", addr, e.perEmail); err != nil {
		return nil, err
	}
	pending, err := e.svc.Start(ctx, p.UserID, in.Body.NewEmail)
	if err != nil {
		return nil, e.fail(ctx, "start email change", err)
	}
	out := &EmailChangeOutput{}
	out.Body.PendingEmail = pending.Email
	out.Body.ExpiresAt = pending.ExpiresAt.UTC()
	return out, nil
}

func (e *EmailChange) confirm(ctx context.Context, in *EmailConfirmInput) (*MeOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, Err(CodeUnauthenticated)
	}
	if err := e.allow(ctx, "email_confirm:user", p.UserID.String(), e.perUser); err != nil {
		return nil, err
	}
	if e.limiter != nil {
		addr, err := e.svc.PendingEmail(ctx, p.UserID)
		if err != nil {
			return nil, e.fail(ctx, "confirm email change: pending", err)
		}
		// No pending change: Confirm answers invalid_code, nothing to guess.
		if addr != "" {
			if err := e.allow(ctx, "code_verify:email", strings.ToLower(addr), e.codePerEmail); err != nil {
				return nil, err
			}
		}
	}
	u, err := e.svc.Confirm(ctx, p.UserID, p.SessionID, in.Body.Code)
	if err != nil {
		return nil, e.fail(ctx, "confirm email change", err)
	}
	return &MeOutput{Body: NewMe(u, p.AMR)}, nil
}

// fail maps a service error to its problem. A user (or session) gone while
// the access token is still valid answers session_expired.
func (e *EmailChange) fail(ctx context.Context, op string, err error) error {
	switch {
	case errors.Is(err, emailchange.ErrNotFound):
		return Err(CodeSessionExpired)
	case errors.Is(err, emailchange.ErrEmailTaken):
		return Err(CodeEmailTaken)
	case errors.Is(err, emailchange.ErrSameEmail):
		return Err(CodeInvalidRequest)
	case errors.Is(err, emailauth.ErrInvalidCode):
		return Err(CodeInvalidCode)
	case errors.Is(err, emailauth.ErrCodeExpired):
		return Err(CodeCodeExpired)
	case errors.Is(err, emailauth.ErrTooManyAttempts):
		return Err(CodeTooManyAttempts)
	default:
		e.logger.ErrorContext(ctx, op, "error", err)
		return Err(CodeInternal)
	}
}

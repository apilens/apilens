package identity

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/twofactor"
	"github.com/apilens/apilens/internal/platform/server"
)

// TwoFactorTrustedInput is the request of POST /api/v1/auth/2fa/trusted.
type TwoFactorTrustedInput struct {
	Body struct {
		PreAuthToken        string `json:"pre_auth_token" minLength:"1" maxLength:"128" doc:"The pre_auth_token of the 2fa_required sign-in answer."`
		TrustedBrowserToken string `json:"trusted_browser_token" minLength:"1" maxLength:"128" doc:"The trusted_browser_token an earlier exchange with trust_browser handed this browser."`
	}
}

// registerTrusted mounts POST /api/v1/auth/2fa/trusted.
func (x *TwoFactorExchange) registerTrusted(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "exchange-2fa-trusted-browser",
		Method:      http.MethodPost,
		Path:        TwoFactorPrefix + "/trusted",
		Summary:     "Finish signing in on a trusted browser",
		Description: "Public. Completes a sign-in that answered `2fa_required` without a second factor, on a browser trusted within the last 30 days " +
			"(`trust_browser` on /exchange). Answers the session bundle with the first factor's `amr` only: no second factor was presented. " +
			"A token that is unknown, expired, of another account, or cleared (2FA turned off, recovery, sign out everywhere), or a policy that requires " +
			"the second factor every time, answers `invalid_code` and the pending sign-in stays usable at /exchange. " +
			"An unknown, expired or used pre-auth token answers `invalid_token`. Audited as `login.succeeded` with `second_factor: trusted_browser`.",
		Tags: []string{server.TagAuth},
	}, CodeInvalidCode, CodeInvalidToken, CodeInternal), x.trusted)
}

func (x *TwoFactorExchange) trusted(ctx context.Context, in *TwoFactorTrustedInput) (*SignInOutput, error) {
	raw := in.Body.PreAuthToken
	// Peek, not Attempt: a 256-bit browser token is not guessable, and a
	// cleared one must leave all five attempts to the form.
	pre, _, err := x.deps.PreAuth.Peek(ctx, raw)
	switch {
	case errors.Is(err, ErrPreAuthNotFound):
		return nil, Err(CodeInvalidToken)
	case err != nil:
		x.logger.ErrorContext(ctx, "2fa trusted: load pre-auth", "error", err)
		return nil, Err(CodeInternal)
	}
	if x.deps.Trust == nil {
		return nil, Err(CodeInvalidCode)
	}
	allowed, err := x.deps.Trust.TrustAllowed(ctx, pre.UserID)
	if err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: trust policy", "error", err, "user_id", pre.UserID)
		return nil, Err(CodeInternal)
	}
	if !allowed {
		return nil, Err(CodeInvalidCode)
	}
	user, ok, err := x.deps.Trust.BrowserTrusted(ctx, pre.UserID, in.Body.TrustedBrowserToken)
	if errors.Is(err, twofactor.ErrUserNotFound) {
		return nil, Err(CodeInvalidToken)
	}
	if err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: check browser", "error", err, "user_id", pre.UserID)
		return nil, Err(CodeInternal)
	}
	if !ok {
		return nil, Err(CodeInvalidCode)
	}

	deleted, err := x.deps.PreAuth.Delete(ctx, raw)
	if err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: delete pre-auth", "error", err, "user_id", pre.UserID)
		return nil, Err(CodeInternal)
	}
	if !deleted {
		return nil, Err(CodeInvalidToken)
	}
	amr := slices.Clone(pre.AMR)
	t, err := x.deps.Sessions.Create(ctx, user, pre.Remember, session.Meta{AMR: amr})
	if err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: create session", "error", err, "user_id", user.ID)
		return nil, Err(CodeInternal)
	}
	if err := x.deps.Users.TouchLastLogin(ctx, user.ID); err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: touch last login", "error", err, "user_id", user.ID)
	}
	meta := map[string]any{
		"method":        firstFactor(pre.AMR),
		"second_factor": "trusted_browser",
		"amr":           amr,
		"session_id":    t.Session.ID.String(),
		"remember":      pre.Remember,
	}
	if pre.OrgID != "" {
		meta["org_id"] = pre.OrgID
	}
	if err := x.deps.Audit.Record(ctx, audit.Event{User: &user.ID, Actor: &user.ID, Kind: audit.LoginSucceeded, Meta: meta}); err != nil {
		x.logger.ErrorContext(ctx, "2fa trusted: audit", "error", err, "user_id", user.ID)
	}
	return &SignInOutput{Body: NewSignInSession(t, pre.Next, x.now())}, nil
}

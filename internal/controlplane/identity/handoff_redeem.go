package identity

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/golang-jwt/jwt/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/token"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// HandoffBody is the request body of POST /api/v1/auth/handoff.
type HandoffBody struct {
	Code string `json:"code" minLength:"1" maxLength:"256" doc:"The one-time code from the {public_ui_url}/auth/callback?code=… redirect of a Google, GitHub or SSO sign-in."`
}

// HandoffInput is the request of POST /api/v1/auth/handoff.
type HandoffInput struct {
	Body HandoffBody
}

// Handoff serves POST /api/v1/auth/handoff: the UI's /auth/callback Route
// Handler redeems the one-time code a browser sign-in redirected with for
// the stored sign-in answer.
type Handoff struct {
	store    HandoffStore
	sso      *SSOEnforcement
	sessions SessionService
	limiter  *ratelimit.Limiter
	perIP    ratelimit.Rate
	logger   *slog.Logger
}

// NewHandoff returns the handoff endpoint. limiter enforces
// identity.rate_limits.handoff_per_ip.
func NewHandoff(cfg config.IdentityConfig, store HandoffStore, limiter *ratelimit.Limiter, logger *slog.Logger) *Handoff {
	return &Handoff{
		store:   store,
		limiter: limiter,
		perIP:   ratelimit.Rate(cfg.RateLimits.HandoffPerIP),
		logger:  logger,
	}
}

// WithSSOEnforcement makes a redemption end the handed-off session of a
// sign-in that did not go through SSO when the user's organization enforces
// it, also when it started enforcing after the sign-in (sso_required).
// sessions ends it. Without it nothing is checked.
func (h *Handoff) WithSSOEnforcement(sso *SSOEnforcement, sessions SessionService) *Handoff {
	h.sso, h.sessions = sso, sessions
	return h
}

// Register mounts POST /api/v1/auth/handoff.
func (h *Handoff) Register(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "redeem-handoff",
		Method:      http.MethodPost,
		Path:        AuthPrefix + "/handoff",
		Summary:     "Redeem a one-time sign-in handoff code",
		Description: "Public. After a Google, GitHub or SSO sign-in the browser lands on `{public_ui_url}/auth/callback?code=…`; the UI's server side posts that code here. " +
			"Answers what the sign-in produced: the session bundle or, when the user has two-factor authentication enabled, `{status: \"2fa_required\", pre_auth_token}`, either with the `next` path the sign-in started with. " +
			"The code is deleted as it is read (atomic GETDEL), so it works once: an unknown, expired (60 s) or already redeemed code answers `invalid_token`. " +
			"A session from a Google or GitHub sign-in of a user whose organization started enforcing single sign-on meanwhile is ended and answers 403 `sso_required` with `start_url`. " +
			"Rate-limited per client IP (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{h.limiter.Limit(api, "handoff", h.perIP, ratelimit.Key{})},
	}, CodeInvalidToken, CodeSSORequired, CodeRateLimited, CodeInternal), h.redeem)
}

func (h *Handoff) redeem(ctx context.Context, in *HandoffInput) (*SignInOutput, error) {
	res, err := h.store.Take(ctx, in.Body.Code)
	switch {
	case errors.Is(err, ErrHandoffNotFound):
		return nil, Err(CodeInvalidToken)
	case err != nil:
		h.logger.ErrorContext(ctx, "handoff: redeem code", "error", err)
		return nil, Err(CodeInternal)
	}
	if err := h.ssoRequired(ctx, res); err != nil {
		return nil, err
	}
	return &SignInOutput{Body: res}, nil
}

// ssoRequired ends the handed-off session of res and answers sso_required
// when its user's organization enforces single sign-on and the sign-in did
// not go through it; nil otherwise. A 2fa_required answer holds no session
// yet: the session it leads to is checked when it is refreshed.
func (h *Handoff) ssoRequired(ctx context.Context, res SignInResponse) error {
	if h.sso == nil || res.RefreshToken == "" || res.User == nil {
		return nil
	}
	// This server stored the bundle, so its access token needs no signature
	// check to read how the sign-in authenticated.
	var claims token.Claims
	if _, _, err := jwt.NewParser().ParseUnverified(res.AccessToken, &claims); err != nil {
		h.logger.WarnContext(ctx, "handoff: read access token", "error", err)
	}
	startURL, required, err := h.sso.RequiredFor(ctx, res.User.Email, claims.AMR)
	if err != nil {
		h.logger.ErrorContext(ctx, "handoff: sso enforcement", "error", err)
		return Err(CodeInternal)
	}
	if !required {
		return nil
	}
	h.logger.InfoContext(ctx, "handoff refused: sso enforced", "user_id", res.User.ID)
	if h.sessions != nil {
		if err := h.sessions.Logout(ctx, res.RefreshToken); err != nil {
			h.logger.ErrorContext(ctx, "handoff: end session of sso-enforced user", "error", err, "user_id", res.User.ID)
		}
	}
	return ErrSSORequired(startURL)
}

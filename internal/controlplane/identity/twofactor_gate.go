package identity

import (
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// setupAllowedPrefixes are the paths a session restricted to setting up
// two-factor authentication may use: identity's own endpoints (2FA setup,
// passkeys, re-authentication, sign-out, refresh) and the signed-in user's
// own account (/users/me and below: profile, context, sessions, passkeys).
var setupAllowedPrefixes = []string{AuthPrefix, server.APIPrefix + "/users/me"}

// SetupAllowed reports whether a session restricted to setting up
// two-factor authentication may call the operation at path (its template).
func SetupAllowed(path string) bool {
	for _, p := range setupAllowedPrefixes {
		if path == p || strings.HasPrefix(path, p+"/") {
			return true
		}
	}
	return false
}

// ErrOrgRequiresTwoFactor is the two_factor_required problem of an
// organization's requirement: 403, unlike the sign-in step (401), so a
// client does not take it for an expired token.
func ErrOrgRequiresTwoFactor() *Problem {
	p := Err(CodeTwoFactorRequired)
	p.Status = http.StatusForbidden
	p.Title = "Two-factor authentication required by your organization"
	p.Detail = "An organization you belong to requires two-factor authentication. Set up an authenticator app or a passkey first."
	return p
}

// TwoFactorSetupGate is an API-wide middleware, installed right after
// authn.Middleware: a user whose access token carries `setup_2fa` (an
// organization requires two-factor authentication and they have no second
// factor) gets 403 two_factor_required from every operation outside
// SetupAllowed. The next token issued after they set one up is no longer
// restricted.
func TwoFactorSetupGate(api huma.API) func(huma.Context, func(huma.Context)) {
	return func(ctx huma.Context, next func(huma.Context)) {
		p, ok := authn.FromContext(ctx.Context())
		if !ok || p.Kind != authn.KindUser || !p.SetupTwoFactor || SetupAllowed(ctx.Operation().Path) {
			next(ctx)
			return
		}
		prob := ErrOrgRequiresTwoFactor()
		ctx.SetHeader("Content-Type", ProblemContentType)
		ctx.SetStatus(prob.Status)
		_ = api.Marshal(ctx.BodyWriter(), ProblemContentType, prob)
	}
}

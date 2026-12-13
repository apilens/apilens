package identity

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/platform/server"
)

// Pending second-factor states answered by POST /api/v1/auth/2fa/pending.
const (
	// PendingActive: the pre-auth token can still be exchanged.
	PendingActive = "active"
	// PendingExpired: the token is unknown, expired, used or out of
	// attempts; the sign-in has to start over.
	PendingExpired = "expired"
)

// TwoFactorPendingInput is the request of POST /api/v1/auth/2fa/pending.
type TwoFactorPendingInput struct {
	Body struct {
		PreAuthToken string `json:"pre_auth_token" minLength:"1" maxLength:"128" doc:"The pre_auth_token of the 2fa_required sign-in answer."`
	}
}

// PendingRecoveryInfo is a recovery the signing-in user already asked for.
type PendingRecoveryInfo struct {
	Status  string    `json:"status" enum:"pending,ready" doc:"pending: still in its 24-hour wait; ready: it can be finished from the emailed link."`
	ReadyAt time.Time `json:"ready_at" doc:"When the wait ends (or ended)."`
}

// TwoFactorPendingResponse is the body of POST /api/v1/auth/2fa/pending.
type TwoFactorPendingResponse struct {
	Status       string               `json:"status" enum:"active,expired" doc:"active: the second factor can still be sent to /exchange; expired: the sign-in timed out, was used or ran out of attempts, so it starts over."`
	ExpiresIn    int                  `json:"expires_in,omitempty" minimum:"1" doc:"Only when active: seconds until the pending sign-in expires."`
	AttemptsLeft int                  `json:"attempts_left,omitempty" minimum:"1" doc:"Only when active: how many more second factors /exchange accepts before the pending sign-in is dropped."`
	Recovery     *PendingRecoveryInfo `json:"recovery,omitempty" doc:"Only when active and the user has an open account recovery request: where it stands, so the step can say so instead of offering a new one."`
	TrustAllowed bool                 `json:"trust_allowed,omitempty" doc:"Only when active: whether \"trust this browser for 30 days\" may be offered (false when policy requires the second factor every time)."`
}

// TwoFactorPendingOutput is the response of POST /api/v1/auth/2fa/pending.
type TwoFactorPendingOutput struct {
	Body TwoFactorPendingResponse
}

// registerPending mounts POST /api/v1/auth/2fa/pending.
func (x *TwoFactorExchange) registerPending(api huma.API) {
	huma.Register(api, Operation(api, huma.Operation{
		OperationID: "get-2fa-pending",
		Method:      http.MethodPost,
		Path:        TwoFactorPrefix + "/pending",
		Summary:     "Check a pending two-factor sign-in",
		Description: "Public; authenticated by the `pre_auth_token` in the body (a POST, so the token stays out of URLs and logs). " +
			"Lets the two-factor page check, before showing its form, whether the sign-in it finishes is still `active` or has `expired` " +
			"(timed out after 5 minutes, used, or out of attempts). An active one also says whether trust may be offered and, under `recovery`, " +
			"whether the user already has an account recovery request open. Counts no attempt. An unusable token answers 200 `expired`, never an error.",
		Tags: []string{server.TagAuth},
	}, CodeInternal), x.pending)
}

func (x *TwoFactorExchange) pending(ctx context.Context, in *TwoFactorPendingInput) (*TwoFactorPendingOutput, error) {
	pre, ttl, err := x.deps.PreAuth.Peek(ctx, in.Body.PreAuthToken)
	switch {
	case errors.Is(err, ErrPreAuthNotFound):
		return &TwoFactorPendingOutput{Body: TwoFactorPendingResponse{Status: PendingExpired}}, nil
	case err != nil:
		x.logger.ErrorContext(ctx, "2fa pending: load pre-auth", "error", err)
		return nil, Err(CodeInternal)
	}
	left := PreAuthMaxAttempts - pre.Attempts
	if left <= 0 {
		return &TwoFactorPendingOutput{Body: TwoFactorPendingResponse{Status: PendingExpired}}, nil
	}
	trust := false
	if x.deps.Trust != nil {
		if trust, err = x.deps.Trust.TrustAllowed(ctx, pre.UserID); err != nil {
			// Only the checkbox depends on it: leave it out.
			x.logger.ErrorContext(ctx, "2fa pending: trust policy", "error", err, "user_id", pre.UserID)
			trust = false
		}
	}
	body := TwoFactorPendingResponse{
		Status:       PendingActive,
		ExpiresIn:    max(1, int(ttl.Seconds())),
		AttemptsLeft: left,
		TrustAllowed: trust,
	}
	if x.deps.Recovery != nil {
		// The first factor passed, so telling this person about their own
		// recovery reveals nothing. A failure only leaves it out.
		st, ok, err := x.deps.Recovery.Pending(ctx, pre.UserID)
		switch {
		case err != nil:
			x.logger.ErrorContext(ctx, "2fa pending: recovery", "error", err, "user_id", pre.UserID)
		case ok:
			body.Recovery = &PendingRecoveryInfo{Status: string(st.State), ReadyAt: st.ReadyAt.UTC()}
		}
	}
	return &TwoFactorPendingOutput{Body: body}, nil
}

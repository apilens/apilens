package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/features/alerts"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// Paths of the alert email unsubscribe endpoints. They live under
// /api/v1/auth with the other public, token-addressed links.
const (
	UnsubscribePath   = identity.AuthPrefix + "/email-unsubscribe/{token}"
	ResubscribePath   = UnsubscribePath + "/resubscribe"
	unsubscribeBucket = "email_unsubscribe"
)

// UnsubscribeService looks up and changes alert email subscriptions by
// their emailed token; *alerts.Unsubscribes satisfies it.
type UnsubscribeService interface {
	Lookup(ctx context.Context, token string) (alerts.Subscription, error)
	Set(ctx context.Context, token string, unsubscribed bool) (alerts.Subscription, error)
}

// UnsubscribeTokenInput names a subscription by its emailed token.
type UnsubscribeTokenInput struct {
	Token string `path:"token" minLength:"1" maxLength:"64" doc:"The token of the unsubscribe link (/unsubscribe/{token})."`
}

// Subscription is an alert email subscription as the unsubscribe page shows
// it.
type Subscription struct {
	AddressMasked  string     `json:"address_masked" doc:"The address, with most of its local part hidden (n***@example.com)."`
	Channel        string     `json:"channel" doc:"The notification channel the address is on."`
	Project        string     `json:"project" doc:"The channel's project."`
	Unsubscribed   bool       `json:"unsubscribed" doc:"Whether the address stopped getting this channel's alert and incident emails."`
	UnsubscribedAt *time.Time `json:"unsubscribed_at,omitempty" doc:"When it unsubscribed."`
}

// SubscriptionOutput is the response of the unsubscribe endpoints.
type SubscriptionOutput struct {
	Body Subscription
}

// Unsubscribes serves the public alert email unsubscribe endpoints.
type Unsubscribes struct {
	svc     UnsubscribeService
	limiter *ratelimit.Limiter
	perIP   ratelimit.Rate
	logger  *slog.Logger
}

// NewUnsubscribes returns the unsubscribe endpoints over svc, rate-limited
// to perIP per client IP.
func NewUnsubscribes(svc UnsubscribeService, limiter *ratelimit.Limiter, perIP ratelimit.Rate, logger *slog.Logger) *Unsubscribes {
	return &Unsubscribes{svc: svc, limiter: limiter, perIP: perIP, logger: logger}
}

// Register mounts the unsubscribe operations.
func (h *Unsubscribes) Register(api huma.API) {
	limit := huma.Middlewares{h.limiter.Limit(api, unsubscribeBucket, h.perIP, ratelimit.Key{})}
	codes := []identity.ErrCode{identity.CodeInvalidRequest, identity.CodeInvalidToken, identity.CodeRateLimited, identity.CodeInternal}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-email-subscription",
		Method:      http.MethodGet,
		Path:        UnsubscribePath,
		Summary:     "Look up an alert email unsubscribe link",
		Description: "Public. The `/unsubscribe/{token}` page calls it to show which address (masked), notification channel and project the link is for, and whether it already unsubscribed. An unknown token, or one whose channel or project is gone, answers `invalid_token`. Rate-limited per client IP.",
		Tags:        []string{server.TagAuth},
		Middlewares: limit,
	}, codes...), h.lookup)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "unsubscribe-email",
		Method:      http.MethodPost,
		Path:        UnsubscribePath,
		Summary:     "Unsubscribe from alert emails",
		Description: "Public. Stops the alert and incident emails of the link's notification channel to the link's address; the channel itself is unchanged. Mail clients call it for one-click unsubscribe (RFC 8058, through the UI's `/api/unsubscribe/{token}`). Unsubscribing again changes nothing. Rate-limited per client IP.",
		Tags:        []string{server.TagAuth},
		Middlewares: limit,
	}, codes...), h.unsubscribe)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "resubscribe-email",
		Method:      http.MethodPost,
		Path:        ResubscribePath,
		Summary:     "Subscribe to alert emails again",
		Description: "Public. Undoes an unsubscribe: the link's address gets the channel's alert and incident emails again. Rate-limited per client IP.",
		Tags:        []string{server.TagAuth},
		Middlewares: limit,
	}, codes...), h.resubscribe)
}

func (h *Unsubscribes) lookup(ctx context.Context, in *UnsubscribeTokenInput) (*SubscriptionOutput, error) {
	s, err := h.svc.Lookup(ctx, in.Token)
	return h.out(ctx, "look up subscription", s, err)
}

func (h *Unsubscribes) unsubscribe(ctx context.Context, in *UnsubscribeTokenInput) (*SubscriptionOutput, error) {
	s, err := h.svc.Set(ctx, in.Token, true)
	return h.out(ctx, "unsubscribe", s, err)
}

func (h *Unsubscribes) resubscribe(ctx context.Context, in *UnsubscribeTokenInput) (*SubscriptionOutput, error) {
	s, err := h.svc.Set(ctx, in.Token, false)
	return h.out(ctx, "resubscribe", s, err)
}

func (h *Unsubscribes) out(ctx context.Context, op string, s alerts.Subscription, err error) (*SubscriptionOutput, error) {
	switch {
	case err == nil:
	case errors.Is(err, alerts.ErrUnsubscribeNotFound):
		return nil, identity.Err(identity.CodeInvalidToken)
	default:
		h.logger.ErrorContext(ctx, op, "error", err)
		return nil, identity.Err(identity.CodeInternal)
	}
	return &SubscriptionOutput{Body: Subscription{
		AddressMasked: s.AddressMasked, Channel: s.Channel, Project: s.Project,
		Unsubscribed: s.UnsubscribedAt != nil, UnsubscribedAt: s.UnsubscribedAt,
	}}, nil
}

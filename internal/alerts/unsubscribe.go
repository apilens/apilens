package alerts

// One-click unsubscribe from alert and incident emails. Every address of an
// email channel has a token (email_unsubscribes), created the first time an
// alert email goes to it. The email carries it in List-Unsubscribe and the
// "Stop these emails" link; unsubscribing makes delivery skip the address
// until the person subscribes again from the same link. The channel's
// config is not changed.

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/mail"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// ErrUnsubscribeNotFound means the token is unknown, or its channel or
// project is gone.
var ErrUnsubscribeNotFound = errors.New("alerts: unknown unsubscribe token")

// unsubscribeTokenBytes is the token's entropy; base64url makes it 32
// characters.
const unsubscribeTokenBytes = 24

// MaxUnsubscribeTokenLen bounds a token from a link; real ones are 32
// characters.
const MaxUnsubscribeTokenLen = 64

// unsubscribeToken returns the unsubscribe token of address on channel,
// creating it, and whether the address unsubscribed.
func unsubscribeToken(ctx context.Context, q NotifyStore, channel uuid.UUID, address string) (string, bool, error) {
	b := make([]byte, unsubscribeTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", false, fmt.Errorf("alerts: unsubscribe token: %w", err)
	}
	row, err := q.UpsertEmailUnsubscribe(ctx, db.UpsertEmailUnsubscribeParams{
		Token: base64.RawURLEncoding.EncodeToString(b), ChannelID: channel, Address: address,
	})
	if err != nil {
		return "", false, fmt.Errorf("alerts: unsubscribe token: %w", err)
	}
	return row.Token, row.UnsubscribedAt != nil, nil
}

// Subscription is what an unsubscribe link is about.
type Subscription struct {
	// AddressMasked is the address with most of its local part hidden.
	AddressMasked string
	Channel       string
	Project       string
	// UnsubscribedAt is when the address opted out; nil while subscribed.
	UnsubscribedAt *time.Time
}

// Unsubscribes looks up and changes subscriptions by their token.
type Unsubscribes struct{ q *db.Queries }

// NewUnsubscribes returns Unsubscribes over dbtx (a pool).
func NewUnsubscribes(dbtx db.DBTX) *Unsubscribes { return &Unsubscribes{q: db.New(dbtx)} }

// Lookup returns the subscription of token, or ErrUnsubscribeNotFound.
func (u *Unsubscribes) Lookup(ctx context.Context, token string) (Subscription, error) {
	if token == "" || len(token) > MaxUnsubscribeTokenLen {
		return Subscription{}, ErrUnsubscribeNotFound
	}
	row, err := u.q.GetEmailUnsubscribe(ctx, token)
	if errors.Is(err, pgx.ErrNoRows) {
		return Subscription{}, ErrUnsubscribeNotFound
	}
	if err != nil {
		return Subscription{}, fmt.Errorf("alerts: get unsubscribe: %w", err)
	}
	return Subscription{
		AddressMasked: maskAddress(row.Address), Channel: row.ChannelName, Project: row.ProjectName,
		UnsubscribedAt: row.UnsubscribedAt,
	}, nil
}

// Set unsubscribes the address of token (unsubscribed true) or subscribes it
// again, and returns the subscription. Unsubscribing twice keeps the first
// time.
func (u *Unsubscribes) Set(ctx context.Context, token string, unsubscribed bool) (Subscription, error) {
	if token == "" || len(token) > MaxUnsubscribeTokenLen {
		return Subscription{}, ErrUnsubscribeNotFound
	}
	if _, err := u.Lookup(ctx, token); err != nil {
		return Subscription{}, err
	}
	if _, err := u.q.SetEmailUnsubscribed(ctx, db.SetEmailUnsubscribedParams{Token: token, Unsubscribed: unsubscribed}); err != nil {
		return Subscription{}, fmt.Errorf("alerts: set unsubscribe: %w", err)
	}
	return u.Lookup(ctx, token)
}

// maskAddress hides most of an address's local part: "n***@acme.dev".
func maskAddress(addr string) string {
	a, err := mail.ParseAddress(addr)
	if err == nil {
		addr = a.Address
	}
	local, domain, ok := strings.Cut(addr, "@")
	if !ok || local == "" {
		return "***"
	}
	return local[:1] + "***@" + domain
}

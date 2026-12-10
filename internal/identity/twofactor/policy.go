package twofactor

// An organization can require two-factor authentication of its members
// (organizations.require_two_factor). A second factor is a confirmed
// authenticator app or a passkey. Policy answers the two questions identity
// asks about it: whether a session must be restricted to setting one up
// (sign-in, refresh, re-authentication), and whether the user may give up a
// factor (turning the app off, removing a passkey).

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/identity/store/db"
)

// Factors are a user's second factors.
type Factors struct {
	TOTP     bool
	Passkeys int
}

// Any reports whether the user has a second factor.
func (f Factors) Any() bool { return f.TOTP || f.Passkeys > 0 }

// RequiringOrg is an organization that requires two-factor authentication.
type RequiringOrg struct {
	ID   uuid.UUID
	Slug string
	Name string
}

// Policy reads organizations' two-factor requirement for a user.
type Policy struct{ q *db.Queries }

// NewPolicy returns a Policy reading through dbtx (a pool or a
// transaction).
func NewPolicy(dbtx db.DBTX) *Policy { return &Policy{q: db.New(dbtx)} }

// Orgs returns the active organizations of user that require two-factor
// authentication, by name.
func (p *Policy) Orgs(ctx context.Context, user uuid.UUID) ([]RequiringOrg, error) {
	rows, err := p.q.OrgsRequiringTwoFactorForUser(ctx, user)
	if err != nil {
		return nil, fmt.Errorf("twofactor: requiring orgs: %w", err)
	}
	out := make([]RequiringOrg, len(rows))
	for i, r := range rows {
		out[i] = RequiringOrg{ID: r.ID, Slug: r.Slug, Name: r.Name}
	}
	return out, nil
}

// Factors returns user's second factors.
func (p *Policy) Factors(ctx context.Context, user uuid.UUID) (Factors, error) {
	r, err := p.q.CountSecondFactorsForUser(ctx, user)
	if err != nil {
		return Factors{}, fmt.Errorf("twofactor: count factors: %w", err)
	}
	return Factors{TOTP: r.Totp > 0, Passkeys: int(r.Passkeys)}, nil
}

// SetupRequired reports whether an organization of user requires
// two-factor authentication and user has no second factor yet: their
// session may then only set one up.
func (p *Policy) SetupRequired(ctx context.Context, user uuid.UUID) (bool, error) {
	orgs, err := p.Orgs(ctx, user)
	if err != nil || len(orgs) == 0 {
		return false, err
	}
	f, err := p.Factors(ctx, user)
	if err != nil {
		return false, err
	}
	return !f.Any(), nil
}

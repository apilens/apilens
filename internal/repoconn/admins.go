package repoconn

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Admins decides who administers the install: a signed-in user whose
// verified email is in the identity.instance_admins list. With an empty list
// nobody does.
type Admins struct {
	pool   *pgxpool.Pool
	emails map[string]bool
}

// NewAdmins returns Admins for the configured emails (compared without
// regard to case).
func NewAdmins(pool *pgxpool.Pool, emails []string) *Admins {
	set := make(map[string]bool, len(emails))
	for _, e := range emails {
		set[strings.ToLower(strings.TrimSpace(e))] = true
	}
	return &Admins{pool: pool, emails: set}
}

// Contains reports whether email is an instance admin's.
func (a *Admins) Contains(email string) bool {
	return a != nil && a.emails[strings.ToLower(email)]
}

// IsInstanceAdmin reports whether user is an instance admin.
func (a *Admins) IsInstanceAdmin(ctx context.Context, user uuid.UUID) (bool, error) {
	if a == nil || len(a.emails) == 0 {
		return false, nil
	}
	var email string
	var verified bool
	err := a.pool.QueryRow(ctx, `SELECT email, email_verified_at IS NOT NULL FROM users WHERE id = $1 AND deleted_at IS NULL`, user).Scan(&email, &verified)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("repoconn: get user email: %w", err)
	}
	return verified && a.Contains(email), nil
}

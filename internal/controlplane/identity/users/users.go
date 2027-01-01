// Package users holds the one "find or create user" step every sign-in
// method ends in. Email codes and links, Google, GitHub and SSO callbacks all
// prove control of an email address and then call
// Service.FindOrCreateByVerifiedEmail; nothing else creates users (a test
// checks), so every new account starts with the same defaults and audit
// trail.
//
// A first login bootstraps the user: the address is verified, last_login_at
// is set, preferences start as {home: "endpoints"} and onboarding as
// {step: "welcome"}, and user.created is audited with the sign-in source. The
// caller learns the user is new (created) and sends them to OnboardingPath.
package users

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/apilens/apilens/internal/controlplane/identity/account"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
)

// Source is the sign-in method that verified the address. It is recorded as
// the `method` of the user.created audit event.
type Source string

// The sign-in sources.
const (
	SourceEmail  Source = "email"
	SourceGoogle Source = "google"
	SourceGitHub Source = "github"
	SourceSSO    Source = "sso"
	// SourceOperator is an account created by an operator from the CLI
	// (`apilens seed`, `apilens user create`), not by a sign-in.
	SourceOperator Source = "operator"
)

// Valid reports whether s is a known source.
func (s Source) Valid() bool {
	switch s {
	case SourceEmail, SourceGoogle, SourceGitHub, SourceSSO, SourceOperator:
		return true
	}
	return false
}

// OnboardingPath is where a newly created user goes after signing in.
const OnboardingPath = "/onboarding/welcome"

// OnboardingStepWelcome is the first onboarding step, stored as
// onboarding.step for a new user.
const OnboardingStepWelcome = "welcome"

// OnboardingStepDone is the step stored once onboarding is complete.
const OnboardingStepDone = "done"

// ErrInvalidSource means FindOrCreateByVerifiedEmail was called with an
// unknown Source.
var ErrInvalidSource = errors.New("users: invalid sign-in source")

// ErrSSONotLinked means FindOrCreateForSSO found an account with the address
// that is not a member of the connection's organization.
var ErrSSONotLinked = errors.New("users: account not linked to the sso organization")

// DefaultPreferences returns the preferences a new user starts with.
func DefaultPreferences() map[string]any {
	return map[string]any{"home": account.HomeEndpoints}
}

// DefaultOnboarding returns the onboarding state a new user starts with.
func DefaultOnboarding() map[string]any {
	return map[string]any{"step": OnboardingStepWelcome}
}

// TxBeginner starts transactions; *pgxpool.Pool satisfies it.
type TxBeginner interface {
	db.DBTX
	Begin(ctx context.Context) (pgx.Tx, error)
}

// Service finds or creates users by verified email.
type Service struct {
	pool  TxBeginner
	q     *db.Queries
	audit *audit.Recorder
	now   func() time.Time
}

// New returns a Service over pool.
func New(pool TxBeginner) *Service {
	return &Service{pool: pool, q: db.New(pool), audit: audit.New(pool), now: time.Now}
}

// FindOrCreateByVerifiedEmail returns the active user with address email,
// marking the address verified if it was not, or creates and bootstraps one
// (see the package doc). created reports which. The lookup ignores case.
//
// Of two concurrent first logins for one address one creates the user and
// the other, losing on the unique users_email_active index, retries once and
// finds it.
func (s *Service) FindOrCreateByVerifiedEmail(ctx context.Context, email string, source Source) (user db.User, created bool, err error) {
	return s.findOrCreateRetrying(ctx, email, source, nil)
}

// FindOrCreateForSSO is FindOrCreateByVerifiedEmail with source sso for a
// sign-in through the SSO connection of organization org, except that an
// existing account is only returned when it is a member of org. Any other
// existing account is ErrSSONotLinked and is left as it is (its address is
// not marked verified): the organization's identity provider vouching for an
// address is not proof enough to take over an account made some other way.
func (s *Service) FindOrCreateForSSO(ctx context.Context, email string, org uuid.UUID) (user db.User, created bool, err error) {
	return s.findOrCreateRetrying(ctx, email, SourceSSO, func(ctx context.Context, q *db.Queries, u db.User) error {
		member, err := q.IsOrgMember(ctx, db.IsOrgMemberParams{OrgID: org, UserID: u.ID})
		if err != nil {
			return fmt.Errorf("users: check sso membership: %w", err)
		}
		if !member {
			return ErrSSONotLinked
		}
		return nil
	})
}

// existingCheck decides, in the transaction, whether an existing account
// found by address may be returned; nil allows every one.
type existingCheck func(ctx context.Context, q *db.Queries, user db.User) error

func (s *Service) findOrCreateRetrying(ctx context.Context, email string, source Source, allow existingCheck) (db.User, bool, error) {
	if !source.Valid() {
		return db.User{}, false, fmt.Errorf("%w: %q", ErrInvalidSource, source)
	}
	for attempt := 0; ; attempt++ {
		user, created, err := s.findOrCreate(ctx, email, source, allow)
		var pgErr *pgconn.PgError
		if err != nil && attempt == 0 && errors.As(err, &pgErr) && pgErr.Code == "23505" {
			continue
		}
		return user, created, err
	}
}

func (s *Service) findOrCreate(ctx context.Context, email string, source Source, allow existingCheck) (db.User, bool, error) {
	var (
		user    db.User
		created bool
	)
	err := s.inTx(ctx, func(ctx context.Context, q *db.Queries) error {
		var err error
		user, err = q.GetUserByEmail(ctx, email)
		switch {
		case err == nil:
			if allow != nil {
				if err := allow(ctx, q, user); err != nil {
					return err
				}
			}
			if user.EmailVerifiedAt == nil {
				if user, err = q.MarkUserEmailVerified(ctx, user.ID); err != nil {
					return fmt.Errorf("users: mark email verified: %w", err)
				}
			}
			return nil
		case !errors.Is(err, pgx.ErrNoRows):
			return fmt.Errorf("users: look up user: %w", err)
		}
		prefs, err := json.Marshal(DefaultPreferences())
		if err != nil {
			return fmt.Errorf("users: encode preferences: %w", err)
		}
		onboarding, err := json.Marshal(DefaultOnboarding())
		if err != nil {
			return fmt.Errorf("users: encode onboarding: %w", err)
		}
		now := s.now()
		user, err = q.CreateFirstLoginUser(ctx, db.CreateFirstLoginUserParams{
			ID:              uuid.New(),
			Email:           email,
			EmailVerifiedAt: &now,
			Preferences:     prefs,
			Onboarding:      onboarding,
			LastLoginAt:     &now,
		})
		if err != nil {
			return fmt.Errorf("users: create user: %w", err)
		}
		created = true
		return s.audit.Record(ctx, audit.Event{
			User:  &user.ID,
			Actor: &user.ID,
			Kind:  audit.UserCreated,
			Meta:  map[string]any{"method": string(source)},
		})
	})
	if err != nil {
		return db.User{}, false, err
	}
	return user, created, nil
}

// CompleteOnboarding marks user's onboarding done, for users who need none
// (an SSO sign-in that already made them a member). completed_at is stamped
// once, so later calls keep the first time.
func (s *Service) CompleteOnboarding(ctx context.Context, user uuid.UUID) error {
	patch, err := json.Marshal(map[string]any{"step": OnboardingStepDone})
	if err != nil {
		return fmt.Errorf("users: onboarding patch: %w", err)
	}
	done := true
	if _, err := s.q.MergeUserOnboarding(ctx, db.MergeUserOnboardingParams{ID: user, Patch: patch, Answers: []byte("{}"), Completed: &done}); err != nil {
		return fmt.Errorf("users: complete onboarding: %w", err)
	}
	return nil
}

// ProfileName is the trimmed name claim of a provider profile, empty when it
// is missing, blank or over 100 runes.
func ProfileName(profile map[string]any) string {
	name, _ := profile["name"].(string)
	return CleanName(name)
}

// CleanName trims name; it is empty when blank or over 100 runes.
func CleanName(name string) string {
	name = strings.TrimSpace(name)
	if utf8.RuneCountInString(name) > 100 {
		return ""
	}
	return name
}

// SetNameIfEmpty gives user name unless it is empty or the user already has one.
func (s *Service) SetNameIfEmpty(ctx context.Context, user uuid.UUID, name string) error {
	if name == "" {
		return nil
	}
	if _, err := s.q.SetUserNameIfEmpty(ctx, db.SetUserNameIfEmptyParams{Name: name, ID: user}); err != nil {
		return fmt.Errorf("users: set name: %w", err)
	}
	return nil
}

// inTx runs fn in a transaction whose audit events commit with it.
func (s *Service) inTx(ctx context.Context, fn func(context.Context, *db.Queries) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("users: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(audit.WithTx(ctx, tx), s.q.WithTx(tx)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("users: commit: %w", err)
	}
	return nil
}

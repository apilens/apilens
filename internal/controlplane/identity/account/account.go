// Package account manages the signed-in user's own account: reading the
// profile, updating profile and preferences, and deleting the account with a
// grace period. It backs GET/PATCH/DELETE /api/v1/users/me.
//
// Deleting is a soft delete: the user row is hidden at once (its email is
// free to sign up again), every session is revoked, and delete_after is set
// to now + Grace. A purge job hard-deletes the row once delete_after has
// passed; until then the account can be restored.
package account

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"time"
	// The zone database ships in the binary so `timezone` validates the same
	// in a scratch image as on a dev machine.
	_ "time/tzdata"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/identity/session"
	"github.com/apilens/apilens/internal/controlplane/identity/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

// Grace is how long a deleted account is kept before the purge job removes
// it for good.
const Grace = 30 * 24 * time.Hour

// Home screens a user can choose as the `home` preference.
const (
	HomeEndpoints  = "endpoints"
	HomeRequests   = "requests"
	HomeExceptions = "exceptions"
)

// Homes lists the valid `home` preference values.
var Homes = []string{HomeEndpoints, HomeRequests, HomeExceptions}

// Preference keys with a validated value.
const (
	PreferenceHome = "home"
	// PreferenceLastProject is the slug of the project the user last
	// opened; GET /api/v1/users/me/context returns it as
	// last_project_slug. Empty clears it.
	PreferenceLastProject = "last_project_slug"
	// PreferenceSecurityEmails turns the project change emails sent to
	// project admins (internal/controlplane/notify) on or off. A missing
	// key means on; deletion emails ignore it.
	PreferenceSecurityEmails = "security_emails"
	// PreferenceTeamEmails turns the invitation_accepted email (someone the
	// user invited joined an organization) on or off. A missing key means
	// on.
	PreferenceTeamEmails = "team_emails"
	// PreferenceTimeZone is the IANA time zone the dashboard shows times
	// in. Empty clears it, and the dashboard falls back to UTC.
	PreferenceTimeZone = "timezone"
	// PreferenceAppsLayout is how the Apps page lays out a project's apps, one
	// of AppsLayouts; absent means cards.
	PreferenceAppsLayout = "apps_layout"
)

// lastProjectRE is the project slug rule (projects.slug), or empty.
var lastProjectRE = regexp.MustCompile(`^([a-z0-9][a-z0-9-]{0,62})?$`)

var (
	// ErrNotFound means the user does not exist or is already deleted.
	ErrNotFound = errors.New("account: user not found")
	// ErrOwnerTransferRequired means the user is the only owner of at least
	// one organization and must transfer ownership (or delete the
	// organization) before deleting the account.
	ErrOwnerTransferRequired = errors.New("account: sole owner of an organization")
	// ErrInvalidPreference means a preference value is not allowed.
	ErrInvalidPreference = errors.New("account: invalid preference")
)

// OwnershipChecker reports the organizations a user is the only owner of.
// Memberships live in the control plane: *orgs.Ownership satisfies it.
type OwnershipChecker interface {
	SoleOwnedOrgs(ctx context.Context, user uuid.UUID) ([]uuid.UUID, error)
}

// NoMemberships is the OwnershipChecker of a deployment without the control
// plane (the CLI, tests): no user owns an organization, so nothing blocks a
// deletion.
type NoMemberships struct{}

// SoleOwnedOrgs returns no organizations.
func (NoMemberships) SoleOwnedOrgs(context.Context, uuid.UUID) ([]uuid.UUID, error) {
	return nil, nil
}

// TxBeginner starts transactions; *pgxpool.Pool satisfies it.
type TxBeginner interface {
	db.DBTX
	Begin(ctx context.Context) (pgx.Tx, error)
}

// Service reads and changes the signed-in user's account.
type Service struct {
	pool   TxBeginner
	q      *db.Queries
	audit  *audit.Recorder
	owners OwnershipChecker
	jobs   JobInserter
	now    func() time.Time
}

// JobInserter enqueues jobs in a transaction; *jobs.Client satisfies it.
type JobInserter interface {
	InsertTx(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) (*rivertype.JobInsertResult, error)
}

// WithJobs makes Delete email the account_deletion_scheduled confirmation
// through jobs. Without it no email is sent (the CLI, tests).
func (s *Service) WithJobs(jobs JobInserter) *Service {
	s.jobs = jobs
	return s
}

// New returns a Service over pool. owners decides whether a deletion must
// wait for an ownership transfer; nil means NoMemberships.
func New(pool TxBeginner, owners OwnershipChecker) *Service {
	if owners == nil {
		owners = NoMemberships{}
	}
	return &Service{pool: pool, q: db.New(pool), audit: audit.New(pool), owners: owners, now: time.Now}
}

// Patch is a partial update of the account. Nil fields stay unchanged.
type Patch struct {
	Name      *string
	AvatarURL *string
	// Preferences is shallow-merged into the stored preferences.
	Preferences map[string]any
}

// Get returns the active user id.
func (s *Service) Get(ctx context.Context, id uuid.UUID) (db.User, error) {
	u, err := s.q.GetUserByID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return db.User{}, ErrNotFound
	}
	if err != nil {
		return db.User{}, fmt.Errorf("account: get user: %w", err)
	}
	return u, nil
}

// Update applies p to user id and audits user.updated with the names (never
// the values) of the changed fields. An empty patch returns the user as is.
func (s *Service) Update(ctx context.Context, id uuid.UUID, p Patch) (db.User, error) {
	if err := ValidatePreferences(p.Preferences); err != nil {
		return db.User{}, err
	}
	var fields []string
	if p.Name != nil {
		fields = append(fields, "name")
	}
	if p.AvatarURL != nil {
		fields = append(fields, "avatar_url")
	}
	for k := range p.Preferences {
		fields = append(fields, "preferences."+k)
	}
	if len(fields) == 0 {
		return s.Get(ctx, id)
	}
	slices.Sort(fields)

	var user db.User
	err := s.inTx(ctx, func(ctx context.Context, tx pgx.Tx, q *db.Queries) error {
		var err error
		if p.Name != nil || p.AvatarURL != nil {
			user, err = q.UpdateUserProfile(ctx, db.UpdateUserProfileParams{ID: id, Name: p.Name, AvatarUrl: p.AvatarURL})
			if err != nil {
				return notFound(err, "update profile")
			}
		}
		if len(p.Preferences) > 0 {
			patch, err := json.Marshal(p.Preferences)
			if err != nil {
				return fmt.Errorf("account: encode preferences: %w", err)
			}
			user, err = q.UpdateUserPreferences(ctx, db.UpdateUserPreferencesParams{ID: id, Patch: patch})
			if err != nil {
				return notFound(err, "update preferences")
			}
		}
		return s.audit.Record(ctx, audit.Event{
			User:  &id,
			Actor: &id,
			Kind:  audit.UserUpdated,
			Meta:  map[string]any{"fields": fields},
		})
	})
	if err != nil {
		return db.User{}, err
	}
	return user, nil
}

// Deletion is the outcome of Delete.
type Deletion struct {
	// DeleteAfter is when the purge job removes the account for good.
	DeleteAfter time.Time
	// SessionsRevoked counts the sessions ended by the deletion.
	SessionsRevoked int64
}

// Delete soft-deletes user id with a Grace period, revokes all of its
// sessions, audits user.deleted and enqueues the account_deletion_scheduled
// email, in one transaction. The email goes out whatever the user's
// preferences: it is the only notice an owner gets if someone else did it. It refuses with
// ErrOwnerTransferRequired while the user is the only owner of an
// organization.
func (s *Service) Delete(ctx context.Context, id uuid.UUID) (Deletion, error) {
	orgs, err := s.owners.SoleOwnedOrgs(ctx, id)
	if err != nil {
		return Deletion{}, fmt.Errorf("account: check ownership: %w", err)
	}
	if len(orgs) > 0 {
		return Deletion{}, ErrOwnerTransferRequired
	}
	var out Deletion
	err = s.inTx(ctx, func(ctx context.Context, tx pgx.Tx, q *db.Queries) error {
		u, err := q.SoftDeleteUser(ctx, db.SoftDeleteUserParams{ID: id, DeleteAfter: s.now().Add(Grace)})
		if err != nil {
			return notFound(err, "soft delete")
		}
		n, err := q.RevokeAllForUser(ctx, db.RevokeAllForUserParams{UserID: id, Reason: session.ReasonUserDeleted})
		if err != nil {
			return fmt.Errorf("account: revoke sessions: %w", err)
		}
		out = Deletion{DeleteAfter: *u.DeleteAfter, SessionsRevoked: n}
		if err := s.audit.Record(ctx, audit.Event{
			User:  &id,
			Actor: &id,
			Kind:  audit.UserDeleted,
			Meta:  map[string]any{"delete_after": out.DeleteAfter.UTC().Format(time.RFC3339), "sessions_revoked": n},
		}); err != nil {
			return err
		}
		if s.jobs == nil {
			return nil
		}
		data := map[string]any{"email": u.Email, "delete_after": out.DeleteAfter.UTC().Format(time.RFC3339)}
		if _, err := s.jobs.InsertTx(ctx, tx, email.SendArgs{To: u.Email, Template: email.TemplateAccountDeletionScheduled, Data: data}, nil); err != nil {
			return fmt.Errorf("account: enqueue deletion email: %w", err)
		}
		return nil
	})
	if err != nil {
		return Deletion{}, err
	}
	return out, nil
}

// PendingDeletion returns the account of email that is deleted but still
// inside its grace period, or ErrNotFound. Sign-in calls it when no active
// account matches: a hit answers account_deleting with the user's
// DeleteAfter, so the UI can offer a restore. An address that signed up
// again since has an active account, which wins.
func (s *Service) PendingDeletion(ctx context.Context, email string) (db.User, error) {
	u, err := s.q.GetPendingDeletionUserByEmail(ctx, email)
	if err != nil {
		return db.User{}, notFound(err, "pending deletion")
	}
	return u, nil
}

// Restore undoes the deletion of the account of email while it is inside
// its grace period, and audits user.restored. The caller must already have
// proven control of the address (a fresh email code). It returns
// ErrNotFound when there is nothing to restore: no deleted account, the
// grace period has passed, or the address belongs to an active account.
func (s *Service) Restore(ctx context.Context, email string) (db.User, error) {
	var user db.User
	err := s.inTx(ctx, func(ctx context.Context, tx pgx.Tx, q *db.Queries) error {
		pending, err := q.GetPendingDeletionUserByEmail(ctx, email)
		if err != nil {
			return notFound(err, "pending deletion")
		}
		user, err = q.RestoreUser(ctx, pending.ID)
		if isUniqueViolation(err) {
			// The address signed up again concurrently.
			return ErrNotFound
		}
		if err != nil {
			return notFound(err, "restore")
		}
		return s.audit.Record(ctx, audit.Event{
			User:  &user.ID,
			Actor: &user.ID,
			Kind:  audit.UserRestored,
			Meta:  map[string]any{"delete_after": pending.DeleteAfter.UTC().Format(time.RFC3339)},
		})
	})
	if err != nil {
		return db.User{}, err
	}
	return user, nil
}

// AppsLayouts are the allowed values of PreferenceAppsLayout.
var AppsLayouts = []string{"cards", "list"}

// ValidatePreferences checks the known preference keys of a patch: `home`
// must be one of Homes, `last_project_slug` a project slug or empty,
// `security_emails` and `team_emails` booleans and `timezone` an IANA zone name or empty.
// Unknown keys are the caller's schema's concern.
func ValidatePreferences(p map[string]any) error {
	if v, ok := p[PreferenceLastProject]; ok {
		s, isString := v.(string)
		if !isString || !lastProjectRE.MatchString(s) {
			return fmt.Errorf("%w: last_project_slug must be a project slug or empty", ErrInvalidPreference)
		}
	}
	for _, key := range []string{PreferenceSecurityEmails, PreferenceTeamEmails} {
		if v, ok := p[key]; ok {
			if _, isBool := v.(bool); !isBool {
				return fmt.Errorf("%w: %s must be true or false", ErrInvalidPreference, key)
			}
		}
	}
	if v, ok := p[PreferenceTimeZone]; ok {
		tz, isString := v.(string)
		if !isString || !ValidTimeZone(tz) {
			return fmt.Errorf("%w: timezone must be an IANA time zone such as Europe/Berlin, or empty", ErrInvalidPreference)
		}
	}
	if v, ok := p[PreferenceHome]; ok {
		h, isString := v.(string)
		if !isString || !slices.Contains(Homes, h) {
			return fmt.Errorf("%w: home must be one of %v", ErrInvalidPreference, Homes)
		}
	}
	if v, ok := p[PreferenceAppsLayout]; ok {
		l, isString := v.(string)
		if !isString || !slices.Contains(AppsLayouts, l) {
			return fmt.Errorf("%w: apps_layout must be one of %v", ErrInvalidPreference, AppsLayouts)
		}
	}
	return nil
}

// ValidTimeZone reports whether tz is empty or a zone in the IANA database.
// "Local" is refused: it names the server's zone, not one the user picked.
func ValidTimeZone(tz string) bool {
	if tz == "" {
		return true
	}
	if tz == "Local" || len(tz) > 64 {
		return false
	}
	_, err := time.LoadLocation(tz)
	return err == nil
}

// inTx runs fn in a transaction whose audit events commit with it.
func (s *Service) inTx(ctx context.Context, fn func(context.Context, pgx.Tx, *db.Queries) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("account: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(audit.WithTx(ctx, tx), tx, s.q.WithTx(tx)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("account: commit: %w", err)
	}
	return nil
}

func notFound(err error, op string) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return fmt.Errorf("account: %s: %w", op, err)
}

// uniqueViolation is Postgres' SQLSTATE for a unique constraint violation.
const uniqueViolation = "23505"

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == uniqueViolation
}

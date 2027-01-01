// Package orgs creates organizations and answers whether an organization
// slug is free.
//
// Creating an organization writes the organization, its creator's owner
// membership, the org.created outbox row (ADR 0006) and the org.created audit
// event in one transaction, so either all of them exist or none does.
// Organization slugs are globally unique among active organizations; the
// partial unique index organizations_slug_active is the final arbiter, so two
// concurrent creates of one slug end with exactly one winner.
package orgs

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/outbox"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

// SlugPattern is the slug rule of organizations.slug (migration 00001):
// lower-case letters, digits and hyphens, starting with a letter or digit,
// at most 63 characters.
const SlugPattern = `^[a-z0-9][a-z0-9-]{0,62}$`

// MaxSlugLen is the longest slug SlugPattern admits.
const MaxSlugLen = 63

// MaxSuggestions bounds the alternatives offered for a taken slug.
const MaxSuggestions = 3

// RoleOwner is the membership role of an organization's creator.
const RoleOwner = "owner"

var slugRE = regexp.MustCompile(SlugPattern)

// reserved slugs are refused for organizations: product, infrastructure and
// route names that would be confusing or spoofable as an organization, and
// path segments under /api/v1/orgs/ that are not organizations.
var reserved = []string{
	"about", "account", "admin", "api", "apilens", "app", "apps", "assets",
	"auth", "billing", "blog", "cdn", "console", "dashboard", "docs", "email",
	"help", "ingest", "invite", "invitations", "login", "logout", "mail", "me",
	"new", "oauth", "onboarding", "org", "orgs", "organizations", "pricing",
	"privacy", "projects", "root", "security", "settings", "sign-in",
	"sign-up", "signin", "signup", "slug-available", "sso", "static", "status", "support",
	"system", "terms", "users", "www",
}

// Reserved reports whether slug is reserved and can never be used.
func Reserved(slug string) bool { return slices.Contains(reserved, slug) }

// ValidSlug reports whether slug matches SlugPattern.
func ValidSlug(slug string) bool { return slugRE.MatchString(slug) }

// Errors returned by Service.
var (
	// ErrInvalid: the name or slug is unusable.
	ErrInvalid = errors.New("orgs: invalid name or slug")
	// ErrUserGone: the creating user no longer exists.
	ErrUserGone = errors.New("orgs: user not found")
)

// SlugTakenError is returned by Create when the slug is reserved or used by
// another active organization. Suggestions are free alternatives.
type SlugTakenError struct {
	Suggestions []string
}

func (e *SlugTakenError) Error() string { return "orgs: slug taken" }

// Auditor records audit events; *audit.Recorder satisfies it. Record must
// write in the transaction audit.WithTx puts in the context.
type Auditor interface {
	Record(ctx context.Context, e audit.Event) error
}

// Org is a created organization as seen by its creator.
type Org struct {
	ID        uuid.UUID
	Slug      string
	Name      string
	Role      string
	CreatedAt time.Time
}

// Service creates organizations and checks slugs.
type Service struct {
	pool  *pgxpool.Pool
	audit Auditor
	// restoreWindow is how long after a delete its owner can restore an
	// organization (project.deletion_grace: its projects purge after it).
	restoreWindow time.Duration
	// jobs enqueues the emails a change sends (the two-factor rule's);
	// nil sends none.
	jobs Enqueuer
	// resolver looks up the TXT records of domain verifications; nil uses
	// net.DefaultResolver.
	resolver TXTResolver
	now      func() time.Time
}

// DefaultRestoreWindow is the restore window when WithRestoreWindow is not
// called; it matches the default project.deletion_grace.
const DefaultRestoreWindow = 7 * 24 * time.Hour

// New returns a Service over pool.
func New(pool *pgxpool.Pool, auditor Auditor) *Service {
	return &Service{pool: pool, audit: auditor, restoreWindow: DefaultRestoreWindow, now: time.Now}
}

// WithRestoreWindow sets how long after a delete an owner can restore an
// organization: the deletion grace after which its projects are purged.
// 0 turns restoring off.
// WithJobs makes Update email the members a newly required second factor
// affects.
func (s *Service) WithJobs(jobs Enqueuer) *Service {
	s.jobs = jobs
	return s
}

func (s *Service) WithRestoreWindow(d time.Duration) *Service {
	s.restoreWindow = max(0, d)
	return s
}

// Create creates the organization slug named name, owned by owner. name is
// trimmed. A reserved or taken slug returns *SlugTakenError.
func (s *Service) Create(ctx context.Context, owner uuid.UUID, name, slug string) (Org, error) {
	name = strings.TrimSpace(name)
	if name == "" || !ValidSlug(slug) {
		return Org{}, ErrInvalid
	}
	if Reserved(slug) {
		return Org{}, s.taken(ctx, slug)
	}
	org, err := s.create(ctx, owner, name, slug)
	switch {
	case isViolation(err, "23505", "organizations_slug_active"):
		return Org{}, s.taken(ctx, slug)
	case isViolation(err, "23503", ""):
		return Org{}, ErrUserGone
	case err != nil:
		return Org{}, err
	}
	return org, nil
}

func (s *Service) create(ctx context.Context, owner uuid.UUID, name, slug string) (Org, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Org{}, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	o, err := q.CreateOrganization(ctx, db.CreateOrganizationParams{ID: uuid.New(), Slug: slug, Name: name, CreatedBy: &owner})
	if err != nil {
		return Org{}, fmt.Errorf("orgs: create organization: %w", err)
	}
	if _, err := q.CreateMembership(ctx, db.CreateMembershipParams{OrgID: o.ID, UserID: owner, Role: RoleOwner}); err != nil {
		return Org{}, fmt.Errorf("orgs: create owner membership: %w", err)
	}
	if err := outbox.Emit(ctx, tx, outbox.OrgCreated, o.ID, outbox.OrgCreatedPayload{OrgID: o.ID, OwnerUserID: owner}); err != nil {
		return Org{}, err
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:    &owner,
		Actor:   &owner,
		Kind:    audit.OrgCreated,
		Org:     &o.ID,
		Target:  orgTarget(o.ID, o.Name),
		Changes: &audit.Changes{Next: map[string]any{"slug": o.Slug, "name": o.Name}},
		Meta:    map[string]any{"org_id": o.ID.String(), "slug": o.Slug},
	}); err != nil {
		return Org{}, err
	}
	if err := s.welcome(ctx, tx, q, owner, o.Name, o.Slug); err != nil {
		return Org{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Org{}, fmt.Errorf("orgs: commit: %w", err)
	}
	return Org{ID: o.ID, Slug: o.Slug, Name: o.Name, Role: RoleOwner, CreatedAt: o.CreatedAt}, nil
}

// welcome enqueues the welcome email to owner, in tx, the first time they
// create an organization (users.welcome_sent_at). Nothing without jobs
// (WithJobs).
func (s *Service) welcome(ctx context.Context, tx pgx.Tx, q *db.Queries, owner uuid.UUID, org, slug string) error {
	if s.jobs == nil {
		return nil
	}
	u, err := q.ClaimWelcomeEmail(ctx, owner)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("orgs: claim welcome email: %w", err)
	}
	data := map[string]any{"org": org, "org_slug": slug}
	if first, _, _ := strings.Cut(strings.TrimSpace(u.Name), " "); first != "" {
		data["name"] = first
	}
	if _, err := s.jobs.InsertTx(ctx, tx, email.SendArgs{To: u.Email, Template: email.TemplateWelcome, Data: data}, nil); err != nil {
		return fmt.Errorf("orgs: enqueue welcome email: %w", err)
	}
	return nil
}

// taken builds the SlugTakenError for slug.
func (s *Service) taken(ctx context.Context, slug string) error {
	sug, err := s.Suggest(ctx, slug)
	if err != nil {
		return err
	}
	return &SlugTakenError{Suggestions: sug}
}

// Why a slug cannot be used for a new organization (Availability.Reason).
const (
	// SlugInUse: another active organization uses it.
	SlugInUse = "taken"
	// SlugIsReserved: it is a reserved word (Reserved).
	SlugIsReserved = "reserved"
)

// Availability is the answer of Check.
type Availability struct {
	Available bool
	// Reason is SlugInUse or SlugIsReserved when not Available.
	Reason string
	// Suggestions are up to MaxSuggestions free alternatives when not
	// Available, built from the checking user's email domain and name
	// first, then team words and random suffixes.
	Suggestions []string
	// SameDomain: the organization using the slug has a member whose
	// verified email is at the checking user's own (company) domain, so
	// they probably want to be invited rather than start another.
	SameDomain bool
	// YoursDeleted is the checking user's own recently deleted organization
	// that had the slug, which Restore can bring back instead of creating a
	// new one; nil when there is none.
	YoursDeleted *DeletedOrg
}

// DeletedOrg is an organization its owner deleted and can still restore
// until RestoreBefore.
type DeletedOrg struct {
	Name          string
	DeletedAt     time.Time
	RestoreBefore time.Time
}

// Check reports whether slug can be used for a new organization by user:
// reserved or used by another active organization, with up to
// MaxSuggestions free alternatives made for user, and whether colleagues at
// user's email domain already use it. An invalid slug is ErrInvalid.
func (s *Service) Check(ctx context.Context, user uuid.UUID, slug string) (Availability, error) {
	if !ValidSlug(slug) {
		return Availability{}, ErrInvalid
	}
	q := db.New(s.pool)
	out := Availability{Reason: SlugIsReserved}
	domain, first, err := userHints(ctx, q, user)
	if err != nil {
		return Availability{}, err
	}
	if !Reserved(slug) {
		taken, err := q.OrganizationSlugTaken(ctx, slug)
		if err != nil {
			return Availability{}, fmt.Errorf("orgs: check slug: %w", err)
		}
		if !taken {
			out := Availability{Available: true, Suggestions: []string{}}
			out.YoursDeleted, err = s.restorable(ctx, q, user, slug)
			return out, err
		}
		out.Reason = SlugInUse
		if domain != "" {
			if out.SameDomain, err = q.OrganizationHasMemberAtDomain(ctx, db.OrganizationHasMemberAtDomainParams{Slug: slug, Domain: domain}); err != nil {
				return Availability{}, fmt.Errorf("orgs: check slug domain: %w", err)
			}
		}
	}
	if out.Suggestions, err = s.suggestFor(ctx, slug, personalCandidates(slug, domain, first)); err != nil {
		return Availability{}, err
	}
	return out, nil
}

// userHints returns what suggestions can be made of for user: their email's
// domain when it is a company one (not a public mailbox provider), and the
// slug of their first name. Both are "" when unknown.
func userHints(ctx context.Context, q *db.Queries, user uuid.UUID) (domain, first string, err error) {
	if user == uuid.Nil {
		return "", "", nil
	}
	u, err := q.GetInviter(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", fmt.Errorf("orgs: get user: %w", err)
	}
	if at := strings.LastIndexByte(u.Email, '@'); at >= 0 {
		domain = strings.ToLower(strings.TrimSuffix(u.Email[at+1:], "."))
		if identity.IsPublicEmailDomain(domain) {
			domain = ""
		}
	}
	if fields := strings.Fields(u.Name); len(fields) > 0 {
		first = slugWord(fields[0])
	}
	return domain, first, nil
}

// personalCandidates are the suggestions tried before team words: the
// company name of domain (acme for acme.dev) and slug-first (acme-ada).
func personalCandidates(slug, domain, first string) []string {
	var out []string
	if label, _, ok := strings.Cut(domain, "."); ok {
		if c := slugWord(label); c != "" && c != slug {
			out = append(out, c)
		}
	}
	if first != "" && !strings.HasSuffix(slug, "-"+first) {
		out = append(out, stem(slug, len(first))+"-"+first)
	}
	return out
}

// slugWord keeps the lower-case ASCII letters and digits of w ("Zoë" → "zo").
func slugWord(w string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(w) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// suggestFor is Suggest trying first before slug-word and random suffixes.
func (s *Service) suggestFor(ctx context.Context, slug string, first []string) ([]string, error) {
	out, err := suggestSlugs(ctx, slug, first, orgWords, db.New(s.pool).TakenOrganizationSlugs)
	if err != nil {
		return nil, fmt.Errorf("orgs: suggest slugs: %w", err)
	}
	return out, nil
}

// Suggest returns up to MaxSuggestions valid, unreserved slugs derived from
// slug that no active organization uses: slug-hq, slug-team, … first, then
// random suffixes. A suggestion can still be taken by the time it is used;
// Create answers that with fresh suggestions.
func (s *Service) Suggest(ctx context.Context, slug string) ([]string, error) {
	out, err := SuggestSlugs(ctx, slug, orgWords, db.New(s.pool).TakenOrganizationSlugs)
	if err != nil {
		return nil, fmt.Errorf("orgs: suggest slugs: %w", err)
	}
	return out, nil
}

// orgWords and ProjectWords are the endings SuggestSlugs tries, in order, for
// a taken organization and project slug: acme-hq, checkout-api.
var (
	orgWords     = []string{"hq", "team", "labs", "co", "group", "dev"}
	ProjectWords = []string{"api", "service", "app", "core", "backend", "web"}
)

// SuggestSlugs returns up to MaxSuggestions valid, unreserved slugs derived
// from slug that used does not report as taken: slug-word for each of words
// first, then random suffixes. used returns which of the candidates are in
// use. Projects share it with organizations.
func SuggestSlugs(ctx context.Context, slug string, words []string, used func(context.Context, []string) ([]string, error)) ([]string, error) {
	return suggestSlugs(ctx, slug, nil, words, used)
}

// suggestSlugs is SuggestSlugs trying first before the worded candidates.
func suggestSlugs(ctx context.Context, slug string, first, words []string, used func(context.Context, []string) ([]string, error)) ([]string, error) {
	out := []string{}
	for _, candidates := range [][]string{append(slices.Clone(first), worded(slug, words)...), randomized(slug)} {
		taken, err := used(ctx, candidates)
		if err != nil {
			return nil, err
		}
		for _, c := range candidates {
			if len(out) == MaxSuggestions {
				return out, nil
			}
			if !slices.Contains(taken, c) && !slices.Contains(out, c) && ValidSlug(c) && !Reserved(c) {
				out = append(out, c)
			}
		}
	}
	return out, nil
}

// worded returns slug-word for each word slug does not already end with
// (never acme-hq-hq), the base cut so each fits MaxSlugLen.
func worded(slug string, words []string) []string {
	out := make([]string, 0, len(words))
	for _, w := range words {
		if slug == w || strings.HasSuffix(slug, "-"+w) {
			continue
		}
		out = append(out, stem(slug, len(w))+"-"+w)
	}
	return out
}

// randomized returns slugs with random 4-character suffixes.
func randomized(slug string) []string {
	base := stem(slug, 4)
	out := make([]string, 0, MaxSuggestions*2)
	for range MaxSuggestions * 2 {
		out = append(out, base+"-"+randomSuffix(4))
	}
	return out
}

// stem cuts slug so that "-" plus a suffixLen suffix still fits MaxSlugLen,
// dropping trailing hyphens so the result never has "--" before the suffix.
func stem(slug string, suffixLen int) string {
	if limit := MaxSlugLen - 1 - suffixLen; len(slug) > limit {
		slug = slug[:limit]
	}
	return strings.TrimRight(slug, "-")
}

const suffixAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"

func randomSuffix(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	for i := range b {
		b[i] = suffixAlphabet[int(b[i])%len(suffixAlphabet)]
	}
	return string(b)
}

// isViolation reports whether err is the Postgres error code, on constraint
// when it is not empty.
func isViolation(err error, code, constraint string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == code && (constraint == "" || pgErr.ConstraintName == constraint)
}

// ErrNotRestorable: there is no organization the user owned and deleted
// with the slug that can still be restored (never deleted, the window
// passed, or its projects started purging).
var ErrNotRestorable = errors.New("orgs: no organization to restore")

// restorable returns user's own deleted organization slug that can still
// be restored, or nil.
func (s *Service) restorable(ctx context.Context, q *db.Queries, user uuid.UUID, slug string) (*DeletedOrg, error) {
	if s.restoreWindow <= 0 || user == uuid.Nil {
		return nil, nil
	}
	o, err := q.GetRestorableOrganization(ctx, db.GetRestorableOrganizationParams{Slug: slug, UserID: user, DeletedAfter: s.now().Add(-s.restoreWindow)})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("orgs: get restorable organization: %w", err)
	}
	return &DeletedOrg{Name: o.Name, DeletedAt: *o.DeletedAt, RestoreBefore: o.DeletedAt.Add(s.restoreWindow)}, nil
}

// Restore brings back the organization slug that user owned and deleted
// within the restore window, with its members, roles and projects: it clears
// deleted_at, re-emits membership.upserted for every membership (org.deleted
// dropped them from the authorizer) and audits org.restored, in one
// transaction. ErrNotRestorable when there is none; *SlugTakenError when
// another organization took the slug meanwhile.
func (s *Service) Restore(ctx context.Context, user uuid.UUID, slug string) (Org, error) {
	if !ValidSlug(slug) {
		return Org{}, ErrInvalid
	}
	if s.restoreWindow <= 0 {
		return Org{}, ErrNotRestorable
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Org{}, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	o, err := q.GetRestorableOrganization(ctx, db.GetRestorableOrganizationParams{Slug: slug, UserID: user, DeletedAfter: s.now().Add(-s.restoreWindow)})
	if errors.Is(err, pgx.ErrNoRows) {
		return Org{}, ErrNotRestorable
	}
	if err != nil {
		return Org{}, fmt.Errorf("orgs: get restorable organization: %w", err)
	}
	n, err := q.RestoreOrganization(ctx, o.ID)
	if isViolation(err, "23505", "organizations_slug_active") {
		return Org{}, s.taken(ctx, slug)
	}
	if err != nil {
		return Org{}, fmt.Errorf("orgs: restore organization: %w", err)
	}
	if n == 0 {
		return Org{}, ErrNotRestorable
	}
	members, err := q.ListOrgMembershipRoles(ctx, o.ID)
	if err != nil {
		return Org{}, fmt.Errorf("orgs: list memberships: %w", err)
	}
	for _, m := range members {
		if err := outbox.Emit(ctx, tx, outbox.MembershipUpserted, o.ID, outbox.MembershipUpsertedPayload{OrgID: o.ID, UserID: m.UserID, Role: m.Role}); err != nil {
			return Org{}, err
		}
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:   &user,
		Actor:  &user,
		Kind:   audit.OrgRestored,
		Org:    &o.ID,
		Target: orgTarget(o.ID, o.Name),
		Meta:   map[string]any{"org_id": o.ID.String(), "slug": o.Slug, "deleted_at": o.DeletedAt.UTC().Format(time.RFC3339)},
	}); err != nil {
		return Org{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Org{}, fmt.Errorf("orgs: commit: %w", err)
	}
	return Org{ID: o.ID, Slug: o.Slug, Name: o.Name, Role: RoleOwner, CreatedAt: o.CreatedAt}, nil
}

package orgs

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/mail"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/email"
	"github.com/apilens/apilens/internal/identity/audit"
)

// Invitation limits.
const (
	// MaxInvites bounds the addresses invited in one call.
	MaxInvites = 50
	// InvitationTTL is how long an emailed invitation stays usable; a resend
	// starts it again.
	InvitationTTL = 7 * 24 * time.Hour
	// ResendCooldown is the least time between two emails of one invitation.
	ResendCooldown = 5 * time.Minute
	// maxEmailLen matches invitations.email.
	maxEmailLen = 320
	// invitationTokenBytes is the entropy of an invitation token.
	invitationTokenBytes = 32
	// MaxProjectGrants bounds the project roles one invitation carries.
	MaxProjectGrants = 20
)

// ProjectRoles are the project roles an invitation may carry (D1 in #753),
// lowest first.
var ProjectRoles = []string{"viewer", "editor", "admin"}

// InviteRoles are the roles an invitation may grant: owner is only ever
// transferred, never invited.
var InviteRoles = []string{RoleAdmin, RoleMember, RoleViewer}

// Errors returned by InvitationService besides ErrNotFound, ErrForbidden and
// ErrInvalid.
var (
	// ErrInvitationNotFound: the organization has no pending invitation with
	// the id (it was accepted, revoked or never existed).
	ErrInvitationNotFound = errors.New("orgs: invitation not found")
)

// ResendCooldownError is returned by Resend while the invitation was sent
// less than ResendCooldown ago; RetryAfter is the remaining wait.
type ResendCooldownError struct {
	RetryAfter time.Duration
}

func (e *ResendCooldownError) Error() string { return "orgs: invitation resent too recently" }

// Outcomes of one address in an Invite call.
const (
	// InviteSent: a new invitation was created and emailed.
	InviteSent = "invited"
	// InviteReplaced: the address's pending invitation was revoked and a new
	// one created and emailed.
	InviteReplaced = "replaced"
	// InviteAlreadyMember: the address belongs to a member; nothing sent.
	InviteAlreadyMember = "already_member"
	// InviteDuplicate: the address appeared earlier in the same call.
	InviteDuplicate = "duplicate"
	// InviteInvalidEmail: the entry is not an address an invitation can be
	// sent to; nothing sent, the others still go.
	InviteInvalidEmail = "invalid_email"
)

// Enqueuer enqueues background jobs in a transaction; *jobs.Client
// satisfies it.
type Enqueuer interface {
	InsertTx(ctx context.Context, tx pgx.Tx, args river.JobArgs, opts *river.InsertOpts) (*rivertype.JobInsertResult, error)
}

// Invite is one address to invite with the role it would join with.
type Invite struct {
	Email string
	Role  string
}

// ProjectGrant is a project role an invitation carries; the invitee gets it
// when they accept. The caller has checked the inviter's manage_access on
// the project.
type ProjectGrant struct {
	ProjectID uuid.UUID
	Role      string
}

// InvitationProject is a project role an invitation carries, with the
// project's slug and name.
type InvitationProject struct {
	ID   uuid.UUID
	Slug string
	Name string
	Role string
}

// Invitation is a pending invitation to an organization.
type Invitation struct {
	ID           uuid.UUID
	Email        string
	Role         string
	InvitedBy    *uuid.UUID
	InviterEmail string
	InviterName  string
	CreatedAt    time.Time
	ExpiresAt    time.Time
	ResentAt     *time.Time
	// Projects are the project roles the invitation carries, by project
	// name; grants on deleted projects are left out.
	Projects []InvitationProject
}

// InviteResult is the outcome of one address of an Invite call; Invitation
// is set when an email was sent (InviteSent, InviteReplaced).
type InviteResult struct {
	Email      string
	Status     string
	Invitation *Invitation
}

// InvitationService creates, lists, resends and revokes the invitations of
// organizations. Every email is enqueued in the transaction that writes the
// invitation, so it goes out only if the invitation exists.
type InvitationService struct {
	pool  *pgxpool.Pool
	audit Auditor
	jobs  Enqueuer
	now   func() time.Time
	// maxProjectMembers caps the direct grants of a project accepting
	// adds to (access.max_direct_members_per_project); 0: no cap.
	maxProjectMembers int
}

// NewInvitations returns an InvitationService over pool.
func NewInvitations(pool *pgxpool.Pool, auditor Auditor, jobs Enqueuer) *InvitationService {
	return &InvitationService{pool: pool, audit: auditor, jobs: jobs, now: time.Now}
}

// WithMaxProjectMembers caps the people added directly to one project
// (access.max_direct_members_per_project): accepting an invitation skips a
// project role on a project already at the cap, and the invitee still
// joins the organization. 0 disables the cap.
func (s *InvitationService) WithMaxProjectMembers(n int) *InvitationService {
	s.maxProjectMembers = max(0, n)
	return s
}

// NormalizeInviteEmail trims addr and reports whether it is a bare email
// address an invitation can be sent to.
func NormalizeInviteEmail(addr string) (string, bool) {
	addr = strings.TrimSpace(addr)
	if addr == "" || len(addr) > maxEmailLen {
		return "", false
	}
	a, err := mail.ParseAddress(addr)
	if err != nil || a.Address != addr || a.Name != "" {
		return "", false
	}
	// A bare host (karan@acme) is a typo of a company address, never a
	// mailbox an invitation reaches: the domain needs a dot.
	if dom := addr[strings.LastIndexByte(addr, '@')+1:]; !strings.Contains(strings.Trim(dom, "."), ".") {
		return "", false
	}
	return addr, true
}

// Invite invites each address to the organization slug on behalf of user,
// who must be an owner or admin. Addresses of members are skipped
// (InviteAlreadyMember); an address with a pending invitation gets a new one
// in its place (InviteReplaced). Each sent invitation carries grants (the
// caller has checked user's manage_access on each project), is emailed and
// audited as invitation.sent. One result is returned per address, in order.
// More than MaxInvites addresses, more than MaxProjectGrants grants, a
// project named twice, or a role outside InviteRoles or ProjectRoles is
// ErrInvalid; a project that is not an active project of the organization
// is ErrForbidden. Either invites nobody. An entry that is not an email
// address is reported as InviteInvalidEmail and skipped, so one typo does
// not refuse the rest of the list.
func (s *InvitationService) Invite(ctx context.Context, user uuid.UUID, slug string, invites []Invite, grants []ProjectGrant) ([]InviteResult, error) {
	if len(invites) == 0 || len(invites) > MaxInvites || len(grants) > MaxProjectGrants {
		return nil, ErrInvalid
	}
	projectIDs := make([]uuid.UUID, 0, len(grants))
	for _, g := range grants {
		if !slices.Contains(ProjectRoles, g.Role) || slices.Contains(projectIDs, g.ProjectID) {
			return nil, ErrInvalid
		}
		projectIDs = append(projectIDs, g.ProjectID)
	}
	clean := make([]Invite, len(invites))
	for i, in := range invites {
		if !slices.Contains(InviteRoles, in.Role) {
			return nil, ErrInvalid
		}
		addr, ok := NormalizeInviteEmail(in.Email)
		if !ok {
			// Kept as typed and answered on its own (InviteInvalidEmail).
			addr = strings.TrimSpace(in.Email)
		}
		clean[i] = Invite{Email: addr, Role: in.Role}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	org, err := lockMember(ctx, q, user, slug)
	if err != nil {
		return nil, err
	}
	if !CanManage(org.Role) {
		return nil, ErrForbidden
	}
	inviter, err := getMember(ctx, q, org.ID, user)
	if err != nil {
		return nil, err
	}
	projects, err := grantProjects(ctx, q, org.ID, grants)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(clean))
	out := make([]InviteResult, 0, len(clean))
	for _, in := range clean {
		if _, ok := NormalizeInviteEmail(in.Email); !ok {
			out = append(out, InviteResult{Email: in.Email, Status: InviteInvalidEmail})
			continue
		}
		key := strings.ToLower(in.Email)
		if seen[key] {
			out = append(out, InviteResult{Email: in.Email, Status: InviteDuplicate})
			continue
		}
		seen[key] = true
		member, err := q.OrgMemberEmailExists(ctx, db.OrgMemberEmailExistsParams{OrgID: org.ID, Email: in.Email})
		if err != nil {
			return nil, fmt.Errorf("orgs: check member email: %w", err)
		}
		if member {
			out = append(out, InviteResult{Email: in.Email, Status: InviteAlreadyMember})
			continue
		}
		if err := q.DeletePendingInvitationProjectGrantsByEmail(ctx, db.DeletePendingInvitationProjectGrantsByEmailParams{OrgID: org.ID, Email: in.Email}); err != nil {
			return nil, fmt.Errorf("orgs: drop replaced invitation grants: %w", err)
		}
		replaced, err := q.RevokePendingInvitationByEmail(ctx, db.RevokePendingInvitationByEmailParams{OrgID: org.ID, Email: in.Email})
		if err != nil {
			return nil, fmt.Errorf("orgs: revoke pending invitation: %w", err)
		}
		raw, hash, err := newInvitationToken()
		if err != nil {
			return nil, err
		}
		row, err := q.CreateInvitation(ctx, db.CreateInvitationParams{
			ID:        uuid.New(),
			OrgID:     org.ID,
			Email:     in.Email,
			Role:      in.Role,
			TokenHash: hash,
			InvitedBy: &user,
			ExpiresAt: s.now().Add(InvitationTTL),
		})
		if err != nil {
			return nil, fmt.Errorf("orgs: create invitation: %w", err)
		}
		for _, p := range projects {
			if err := q.CreateInvitationProjectGrant(ctx, db.CreateInvitationProjectGrantParams{InvitationID: row.ID, ProjectID: p.ID, Role: p.Role}); err != nil {
				return nil, fmt.Errorf("orgs: create invitation grant: %w", err)
			}
		}
		if err := s.send(ctx, tx, user, org, inviter, row.ID, row.Email, row.Role, raw, row.ExpiresAt, projects, false); err != nil {
			return nil, err
		}
		status := InviteSent
		if replaced > 0 {
			status = InviteReplaced
		}
		inv := invitation(row, inviter)
		inv.Projects = projects
		out = append(out, InviteResult{Email: in.Email, Status: status, Invitation: &inv})
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("orgs: commit: %w", err)
	}
	return out, nil
}

// Pending lists the pending invitations of the organization slug, newest
// first, including expired ones that can still be resent. Owners and admins
// only.
func (s *InvitationService) Pending(ctx context.Context, user uuid.UUID, slug string) ([]Invitation, error) {
	q := db.New(s.pool)
	org, err := q.GetMemberOrganization(ctx, db.GetMemberOrganizationParams{UserID: user, Slug: slug})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("orgs: get: %w", err)
	}
	if !CanManage(org.Role) {
		return nil, ErrForbidden
	}
	rows, err := q.ListPendingInvitationsWithInviter(ctx, org.ID)
	if err != nil {
		return nil, fmt.Errorf("orgs: list invitations: %w", err)
	}
	out := make([]Invitation, 0, len(rows))
	for _, r := range rows {
		out = append(out, Invitation{
			ID:           r.ID,
			Email:        r.Email,
			Role:         r.Role,
			InvitedBy:    r.InvitedBy,
			InviterEmail: deref(r.InviterEmail),
			InviterName:  deref(r.InviterName),
			CreatedAt:    r.CreatedAt,
			ExpiresAt:    r.ExpiresAt,
			ResentAt:     r.ResentAt,
		})
	}
	return out, withProjects(ctx, q, out)
}

// MyInvitation is a pending invitation to the signed-in user's address.
type MyInvitation struct {
	ID          uuid.UUID
	OrgSlug     string
	OrgName     string
	Role        string
	InviterName string
	ExpiresAt   time.Time
}

// Mine lists the pending, unexpired invitations to user's verified email,
// newest first. A user without a verified email has none. Invitations from
// organizations user already belongs to are closed (marked accepted) rather
// than listed: there is nothing left to join.
func (s *InvitationService) Mine(ctx context.Context, user uuid.UUID) ([]MyInvitation, error) {
	q := db.New(s.pool)
	u, err := q.GetUserEmail(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrUserGone
	}
	if err != nil {
		return nil, fmt.Errorf("orgs: get user: %w", err)
	}
	out := []MyInvitation{}
	if u.EmailVerifiedAt == nil {
		return out, nil
	}
	if _, err := q.CloseMemberInvitations(ctx, db.CloseMemberInvitationsParams{UserID: user}); err != nil {
		return nil, fmt.Errorf("orgs: close member invitations: %w", err)
	}
	rows, err := q.ListPendingInvitationsForEmail(ctx, u.Email)
	if err != nil {
		return nil, fmt.Errorf("orgs: list my invitations: %w", err)
	}
	for _, r := range rows {
		inviter := deref(r.InviterName)
		if strings.TrimSpace(inviter) == "" {
			inviter = deref(r.InviterEmail)
		}
		out = append(out, MyInvitation{ID: r.ID, OrgSlug: r.OrgSlug, OrgName: r.OrgName, Role: r.Role, InviterName: inviter, ExpiresAt: r.ExpiresAt})
	}
	return out, nil
}

// ProjectPending lists the pending invitations that carry a role on
// project, newest first, including expired ones that can still be resent.
// The caller has checked manage_access on the project.
func (s *InvitationService) ProjectPending(ctx context.Context, project uuid.UUID) ([]Invitation, error) {
	q := db.New(s.pool)
	rows, err := q.ListProjectPendingInvitations(ctx, project)
	if err != nil {
		return nil, fmt.Errorf("orgs: list project invitations: %w", err)
	}
	out := make([]Invitation, 0, len(rows))
	for _, r := range rows {
		out = append(out, Invitation{
			ID:           r.ID,
			Email:        r.Email,
			Role:         r.Role,
			InvitedBy:    r.InvitedBy,
			InviterEmail: deref(r.InviterEmail),
			InviterName:  deref(r.InviterName),
			CreatedAt:    r.CreatedAt,
			ExpiresAt:    r.ExpiresAt,
			ResentAt:     r.ResentAt,
		})
	}
	return out, withProjects(ctx, q, out)
}

// withProjects fills the Projects of each invitation.
func withProjects(ctx context.Context, q *db.Queries, list []Invitation) error {
	if len(list) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, len(list))
	for i, inv := range list {
		ids[i] = inv.ID
	}
	byInvitation, err := invitationProjects(ctx, q, ids...)
	if err != nil {
		return err
	}
	for i := range list {
		list[i].Projects = byInvitation[list[i].ID]
	}
	return nil
}

// invitationProjects returns the project roles of the invitations ids, by
// invitation; an invitation without one maps to an empty slice.
func invitationProjects(ctx context.Context, q *db.Queries, ids ...uuid.UUID) (map[uuid.UUID][]InvitationProject, error) {
	rows, err := q.ListInvitationProjectGrants(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("orgs: list invitation grants: %w", err)
	}
	out := make(map[uuid.UUID][]InvitationProject, len(ids))
	for _, id := range ids {
		out[id] = []InvitationProject{}
	}
	for _, r := range rows {
		out[r.InvitationID] = append(out[r.InvitationID], InvitationProject{ID: r.ProjectID, Slug: r.ProjectSlug, Name: r.ProjectName, Role: r.Role})
	}
	return out, nil
}

// grantProjects resolves grants to active projects of org, in grant order.
// A project that is not one is ErrForbidden.
func grantProjects(ctx context.Context, q *db.Queries, org uuid.UUID, grants []ProjectGrant) ([]InvitationProject, error) {
	out := make([]InvitationProject, 0, len(grants))
	if len(grants) == 0 {
		return out, nil
	}
	ids := make([]uuid.UUID, len(grants))
	for i, g := range grants {
		ids[i] = g.ProjectID
	}
	rows, err := q.ListOrgActiveProjectsByID(ctx, db.ListOrgActiveProjectsByIDParams{OrgID: org, Ids: ids})
	if err != nil {
		return nil, fmt.Errorf("orgs: get granted projects: %w", err)
	}
	for _, g := range grants {
		i := slices.IndexFunc(rows, func(r db.ListOrgActiveProjectsByIDRow) bool { return r.ID == g.ProjectID })
		if i < 0 {
			return nil, ErrForbidden
		}
		out = append(out, InvitationProject{ID: g.ProjectID, Slug: rows[i].Slug, Name: rows[i].Name, Role: g.Role})
	}
	return out, nil
}

// Resend emails the pending invitation id of the organization slug again on
// behalf of user, who must be an owner or admin, with a new token and a new
// expiry; the previous link stops working. Within ResendCooldown of the last
// email it returns *ResendCooldownError. It audits invitation.sent.
func (s *InvitationService) Resend(ctx context.Context, user uuid.UUID, slug string, id uuid.UUID) (Invitation, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Invitation{}, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	org, err := lockMember(ctx, q, user, slug)
	if err != nil {
		return Invitation{}, err
	}
	if !CanManage(org.Role) {
		return Invitation{}, ErrForbidden
	}
	inviter, err := getMember(ctx, q, org.ID, user)
	if err != nil {
		return Invitation{}, err
	}
	raw, hash, err := newInvitationToken()
	if err != nil {
		return Invitation{}, err
	}
	// Keep the link being replaced so it can say a newer one was sent. If
	// the resend below matches nothing, the transaction is rolled back.
	if err := q.SaveReplacedInvitationToken(ctx, db.SaveReplacedInvitationTokenParams{ID: id, OrgID: org.ID}); err != nil {
		return Invitation{}, fmt.Errorf("orgs: keep replaced invitation token: %w", err)
	}
	now := s.now()
	sentBefore := now.Add(-ResendCooldown)
	row, err := q.ResendInvitation(ctx, db.ResendInvitationParams{
		TokenHash:  hash,
		ExpiresAt:  now.Add(InvitationTTL),
		ID:         id,
		OrgID:      org.ID,
		SentBefore: &sentBefore,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Invitation{}, s.notResent(ctx, q, org.ID, id, now)
	}
	if err != nil {
		return Invitation{}, fmt.Errorf("orgs: resend invitation: %w", err)
	}
	projects, err := invitationProjects(ctx, q, row.ID)
	if err != nil {
		return Invitation{}, err
	}
	if err := s.send(ctx, tx, user, org, inviter, row.ID, row.Email, row.Role, raw, row.ExpiresAt, projects[row.ID], true); err != nil {
		return Invitation{}, err
	}
	inv := invitation(row, inviter)
	inv.Projects = projects[row.ID]
	if row.InvitedBy != nil && *row.InvitedBy != user {
		// Resent by someone other than the original inviter, who stays the
		// invitation's inviter.
		orig, err := q.GetInviter(ctx, *row.InvitedBy)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return Invitation{}, fmt.Errorf("orgs: get inviter: %w", err)
		}
		inv.InviterEmail, inv.InviterName = orig.Email, orig.Name
	}
	if err := tx.Commit(ctx); err != nil {
		return Invitation{}, fmt.Errorf("orgs: commit: %w", err)
	}
	return inv, nil
}

// notResent explains why ResendInvitation matched no row: the invitation is
// not pending, or it is in its cooldown.
func (s *InvitationService) notResent(ctx context.Context, q *db.Queries, org, id uuid.UUID, now time.Time) error {
	inv, err := q.GetInvitation(ctx, db.GetInvitationParams{ID: id, OrgID: org})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrInvitationNotFound
	}
	if err != nil {
		return fmt.Errorf("orgs: get invitation: %w", err)
	}
	if inv.AcceptedAt != nil || inv.RevokedAt != nil {
		return ErrInvitationNotFound
	}
	last := inv.CreatedAt
	if inv.ResentAt != nil {
		last = *inv.ResentAt
	}
	return &ResendCooldownError{RetryAfter: max(time.Second, last.Add(ResendCooldown).Sub(now))}
}

// Revoke revokes the pending invitation id of the organization slug on
// behalf of user, who must be an owner or admin; its link stops working and
// the project roles it carried are dropped. invitation.revoked is recorded
// in the same transaction.
func (s *InvitationService) Revoke(ctx context.Context, user uuid.UUID, slug string, id uuid.UUID) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	org, err := q.GetMemberOrganization(ctx, db.GetMemberOrganizationParams{UserID: user, Slug: slug})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("orgs: get: %w", err)
	}
	if !CanManage(org.Role) {
		return ErrForbidden
	}
	inv, err := q.RevokeInvitation(ctx, db.RevokeInvitationParams{ID: id, OrgID: org.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrInvitationNotFound
	}
	if err != nil {
		return fmt.Errorf("orgs: revoke invitation: %w", err)
	}
	if err := q.DeleteInvitationProjectGrants(ctx, inv.ID); err != nil {
		return fmt.Errorf("orgs: drop invitation grants: %w", err)
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		Actor:   &user,
		Kind:    audit.InvitationRevoked,
		Org:     &org.ID,
		Target:  audit.Target{Type: "invitation", ID: inv.ID.String(), Label: inv.Email},
		Changes: audit.Diff(map[string]any{"status": "pending"}, map[string]any{"status": "revoked"}),
		Meta:    map[string]any{"org_id": org.ID.String(), "slug": org.Slug, "invitation_id": inv.ID.String(), "email": inv.Email, "role": inv.Role},
	}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("orgs: commit: %w", err)
	}
	return nil
}

// send enqueues the invitation email in tx and audits invitation.sent. The
// email names the project when the invitation carries exactly one project
// role.
func (s *InvitationService) send(ctx context.Context, tx pgx.Tx, actor uuid.UUID, org db.LockMemberOrganizationRow, inviter db.GetOrgMemberRow, id uuid.UUID, to, role, token string, expires time.Time, projects []InvitationProject, resent bool) error {
	name := inviter.Name
	if strings.TrimSpace(name) == "" {
		name = inviter.Email
	}
	var project, projectRole string
	if len(projects) == 1 {
		project, projectRole = projects[0].Name, projects[0].Role
	}
	grants := make([]map[string]any, len(projects))
	for i, p := range projects {
		grants[i] = map[string]any{"project_id": p.ID.String(), "slug": p.Slug, "role": p.Role}
	}
	if _, err := s.jobs.InsertTx(ctx, tx, email.SendArgs{
		To:       to,
		Template: email.TemplateInvitation,
		Data: map[string]any{
			"org":        org.Name,
			"inviter":    name,
			"role":       role,
			"token":      token,
			"expires_at": expires.UTC().Format(time.RFC3339),
			// Empty unless the invitation carries exactly one project role.
			"project":      project,
			"project_role": projectRole,
		},
	}, nil); err != nil {
		return fmt.Errorf("orgs: enqueue invitation email: %w", err)
	}
	return s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		Actor:  &actor,
		Kind:   audit.InvitationSent,
		Org:    &org.ID,
		Target: audit.Target{Type: "invitation", ID: id.String(), Label: to},
		Meta: map[string]any{
			"org_id": org.ID.String(), "slug": org.Slug, "invitation_id": id.String(),
			"email": to, "role": role, "resent": resent, "project_grants": grants,
		},
	})
}

// newInvitationToken returns a fresh raw invitation token and its stored
// hash.
func newInvitationToken() (raw, hash string, err error) {
	b := make([]byte, invitationTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", "", fmt.Errorf("orgs: invitation token: %w", err)
	}
	raw = base64.RawURLEncoding.EncodeToString(b)
	return raw, HashInvitationToken(raw), nil
}

// HashInvitationToken is the stored form of an invitation token
// (invitations.token_hash): hex SHA-256.
func HashInvitationToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// invitation converts a row written or resent by inviter.
func invitation(r db.Invitation, inviter db.GetOrgMemberRow) Invitation {
	return Invitation{
		ID:           r.ID,
		Email:        r.Email,
		Role:         r.Role,
		InvitedBy:    r.InvitedBy,
		InviterEmail: inviter.Email,
		InviterName:  inviter.Name,
		CreatedAt:    r.CreatedAt,
		ExpiresAt:    r.ExpiresAt,
		ResentAt:     r.ResentAt,
	}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

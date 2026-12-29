package orgs

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/outbox"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/platform/email"
)

// MaxInvitationTokenLen bounds the invitation tokens looked up; issued ones
// are 43 characters.
const MaxInvitationTokenLen = 128

// invitationTokenLen is the length of every issued token: invitationTokenBytes
// in unpadded base64url.
const invitationTokenLen = 43

// Errors returned by Lookup, Accept and AcceptMine.
var (
	// ErrInvitationTokenInvalid: no invitation has the token (it was never
	// issued).
	ErrInvitationTokenInvalid = errors.New("orgs: invalid invitation token")
	// ErrInvitationMalformed: the token cannot be one APILens issued (cut
	// short, too long or with other characters), so the link was damaged on
	// the way.
	ErrInvitationMalformed = errors.New("orgs: malformed invitation token")
	// ErrInvitationExpired: the invitation exists but has expired. Lookup
	// and Accept return it wrapped in an *InvitationGoneError.
	ErrInvitationExpired = errors.New("orgs: invitation expired")
	// ErrInviteEmailMismatch: the accepting user's email is not the invited
	// address.
	ErrInviteEmailMismatch = errors.New("orgs: invitation email mismatch")
	// ErrInviteEmailUnverified: the accepting user's email is the invited
	// address but is not verified yet; verifying it lets them accept.
	ErrInviteEmailUnverified = errors.New("orgs: invitation email unverified")
	// ErrInvitationNotPending: the user's own invitation was already
	// accepted, was revoked or has expired (AcceptMine).
	ErrInvitationNotPending = errors.New("orgs: invitation not pending")
)

// Why an invitation link no longer works (InvitationGoneError.Reason).
const (
	// GoneAccepted: the invitation was accepted.
	GoneAccepted = "accepted"
	// GoneRevoked: an owner or admin withdrew it.
	GoneRevoked = "revoked"
	// GoneReplaced: a resend rotated the link, or the address was invited
	// again.
	GoneReplaced = "replaced"
	// GoneOrgDeleted: the organization was deleted.
	GoneOrgDeleted = "org_deleted"
	// GoneExpired: the link expired.
	GoneExpired = "expired"
)

// InvitationGoneError is returned by Lookup and Accept for an invitation
// that exists but can no longer be used, saying why and showing what the
// pending invitation showed. errors.Is(err, ErrInvitationExpired) holds for
// GoneExpired.
type InvitationGoneError struct {
	Reason      string
	OrgName     string
	OrgSlug     string
	InviterName string
	EmailMasked string
	// At is when it was accepted, revoked or replaced, the organization
	// deleted, or the link expired.
	At time.Time
	// AcceptedByYou: the viewer accepted it and is still a member
	// (GoneAccepted only); Role is then their role now and Projects the
	// project roles the invitation carried.
	AcceptedByYou bool
	Role          string
	Projects      []InvitationProject
	// ExpiresAt is when the newer invitation expires (GoneReplaced only).
	ExpiresAt *time.Time
	// InviterEmail is where to ask for a new invitation (GoneExpired and
	// GoneReplaced only); "" once the inviter's account is gone.
	InviterEmail string
}

func (e *InvitationGoneError) Error() string { return "orgs: invitation " + e.Reason }

// Is makes an expired invitation match ErrInvitationExpired.
func (e *InvitationGoneError) Is(target error) bool {
	return target == ErrInvitationExpired && e.Reason == GoneExpired
}

// InvitationPreview is what the public invitation page shows before the
// invitee signs in.
type InvitationPreview struct {
	OrgName     string
	OrgSlug     string
	InviterName string
	EmailMasked string
	Role        string
	ExpiresAt   time.Time
	// Projects are the project roles the invitation carries; the public
	// page shows their names only.
	Projects []InvitationProject
	// Email is the invited address and SentAt when the link was last emailed
	// to it. Both are for deciding how the invitee signs in; the public page
	// must never show them.
	Email  string
	SentAt time.Time
	// Viewer says whether the signed-in viewer is the invitee
	// (ViewerInvitee, ViewerUnverified, ViewerOther); "" when signed out.
	Viewer string
}

// Whether the signed-in viewer of an invitation is its invitee
// (InvitationPreview.Viewer), so the page can say so before Accept is clicked.
const (
	// ViewerInvitee: their verified email is the invited address.
	ViewerInvitee = "invitee"
	// ViewerUnverified: their email is the invited address but unverified.
	ViewerUnverified = "unverified"
	// ViewerOther: they are signed in with another address.
	ViewerOther = "other"
)

// AcceptedInvitation is the organization an accepted invitation made the
// user a member of, with their role there. Joined reports whether this call
// added the membership. AlreadyMember reports that the user belonged to the
// organization before accepting, so they kept their role (Org.Role) rather
// than taking InvitedRole; MemberSince is when they joined it. Projects are
// the project roles the invitation carried that this call granted; Skipped
// are the ones it could not grant.
type AcceptedInvitation struct {
	Org           Org
	Joined        bool
	AlreadyMember bool
	InvitedRole   string
	MemberSince   time.Time
	Projects      []InvitationProject
	Skipped       []SkippedProject
}

// SkipMemberLimit: the project already had as many people added directly
// as it may have (SkippedProject.Reason).
const SkipMemberLimit = "member_limit"

// SkippedProject is a project role an invitation carried that accepting did
// not grant, with why; Limit is the project's member limit for
// SkipMemberLimit.
type SkippedProject struct {
	InvitationProject
	Reason string
	Limit  int
}

// MaskEmail hides most of the local part of addr, keeping its first
// character and the domain: "ada@example.com" → "a***@example.com".
func MaskEmail(addr string) string {
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 {
		return "***"
	}
	first := []rune(addr[:at])[0]
	return string(first) + "***" + addr[at:]
}

// WellFormedInvitationToken reports whether token could be one APILens
// issued: 43 characters of unpadded base64url.
func WellFormedInvitationToken(token string) bool {
	if len(token) != invitationTokenLen {
		return false
	}
	for _, c := range token {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// invitationState is the part of an invitation row that says whether it can
// be used and what the page shows about it.
type invitationState struct {
	ID           uuid.UUID
	OrgID        uuid.UUID
	Email        string
	InvitedBy    *uuid.UUID
	CreatedAt    time.Time
	ExpiresAt    time.Time
	AcceptedAt   *time.Time
	RevokedAt    *time.Time
	OrgSlug      string
	OrgName      string
	OrgDeletedAt *time.Time
}

func stateOf(r db.GetInvitationByTokenHashRow) invitationState {
	return invitationState{
		ID: r.ID, OrgID: r.OrgID, Email: r.Email, InvitedBy: r.InvitedBy, CreatedAt: r.CreatedAt,
		ExpiresAt: r.ExpiresAt, AcceptedAt: r.AcceptedAt, RevokedAt: r.RevokedAt,
		OrgSlug: r.OrgSlug, OrgName: r.OrgName, OrgDeletedAt: r.OrgDeletedAt,
	}
}

// Lookup returns the preview of the pending invitation with the raw token.
// viewer is the signed-in user, or uuid.Nil. A token that cannot have been
// issued is ErrInvitationMalformed and an unknown one
// ErrInvitationTokenInvalid. An invitation that can no longer be used is an
// *InvitationGoneError saying why: accepted (AcceptedByYou when viewer
// accepted it and is still a member), revoked, replaced by a newer one,
// organization deleted, or expired.
func (s *InvitationService) Lookup(ctx context.Context, token string, viewer uuid.UUID) (InvitationPreview, error) {
	if !WellFormedInvitationToken(token) {
		return InvitationPreview{}, ErrInvitationMalformed
	}
	q := db.New(s.pool)
	hash := HashInvitationToken(token)
	inv, err := q.GetInvitationByTokenHash(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return InvitationPreview{}, s.replacedOrUnknown(ctx, q, hash, viewer)
	}
	if err != nil {
		return InvitationPreview{}, fmt.Errorf("orgs: get invitation: %w", err)
	}
	if err := s.gone(ctx, q, stateOf(inv), viewer); err != nil {
		return InvitationPreview{}, err
	}
	inviter, _, err := inviterOf(ctx, q, inv.InvitedBy)
	if err != nil {
		return InvitationPreview{}, err
	}
	projects, err := invitationProjects(ctx, q, inv.ID)
	if err != nil {
		return InvitationPreview{}, err
	}
	who, err := viewerOf(ctx, q, viewer, inv.Email)
	if err != nil {
		return InvitationPreview{}, err
	}
	sentAt := inv.CreatedAt
	if inv.ResentAt != nil {
		sentAt = *inv.ResentAt
	}
	return InvitationPreview{
		Email:       inv.Email,
		SentAt:      sentAt,
		Viewer:      who,
		OrgName:     inv.OrgName,
		OrgSlug:     inv.OrgSlug,
		InviterName: inviter,
		EmailMasked: MaskEmail(inv.Email),
		Role:        inv.Role,
		ExpiresAt:   inv.ExpiresAt,
		Projects:    projects[inv.ID],
	}, nil
}

// inviterOf names an invitation's inviter as its email does (their name,
// else their email) and gives their email; both "" once their account is
// gone.
func inviterOf(ctx context.Context, q *db.Queries, id *uuid.UUID) (name, email string, err error) {
	if id == nil {
		return "", "", nil
	}
	u, err := q.GetInviter(ctx, *id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil
	}
	if err != nil {
		return "", "", fmt.Errorf("orgs: get inviter: %w", err)
	}
	if strings.TrimSpace(u.Name) == "" {
		return u.Email, u.Email, nil
	}
	return u.Name, u.Email, nil
}

// viewerOf says whether viewer (uuid.Nil: signed out, "") is the invitee of
// an invitation to invited.
func viewerOf(ctx context.Context, q *db.Queries, viewer uuid.UUID, invited string) (string, error) {
	if viewer == uuid.Nil {
		return "", nil
	}
	u, err := q.GetUserEmail(ctx, viewer)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("orgs: get user: %w", err)
	}
	switch {
	case !strings.EqualFold(u.Email, invited):
		return ViewerOther, nil
	case u.EmailVerifiedAt == nil:
		return ViewerUnverified, nil
	}
	return ViewerInvitee, nil
}

// replacedOrUnknown explains a token no invitation currently has: one a
// resend replaced answers what became of its invitation (GoneReplaced while
// that is still pending); any other is ErrInvitationTokenInvalid.
func (s *InvitationService) replacedOrUnknown(ctx context.Context, q *db.Queries, hash string, viewer uuid.UUID) error {
	r, err := q.GetInvitationByReplacedToken(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrInvitationTokenInvalid
	}
	if err != nil {
		return fmt.Errorf("orgs: get replaced invitation: %w", err)
	}
	st := invitationState{
		ID: r.ID, OrgID: r.OrgID, Email: r.Email, InvitedBy: r.InvitedBy, CreatedAt: r.CreatedAt,
		ExpiresAt: r.ExpiresAt, AcceptedAt: r.AcceptedAt, RevokedAt: r.RevokedAt,
		OrgSlug: r.OrgSlug, OrgName: r.OrgName, OrgDeletedAt: r.OrgDeletedAt,
	}
	if err := s.gone(ctx, q, st, viewer); err != nil {
		var g *InvitationGoneError
		if errors.As(err, &g) && g.Reason == GoneExpired {
			// The newer link expired too: the old one is still best
			// explained as replaced.
			return s.goneError(ctx, q, st, GoneReplaced, r.ReplacedAt, &r.ExpiresAt)
		}
		return err
	}
	return s.goneError(ctx, q, st, GoneReplaced, r.ReplacedAt, &r.ExpiresAt)
}

// gone returns the *InvitationGoneError of an invitation that can no longer
// be used, or nil while it is pending and unexpired.
func (s *InvitationService) gone(ctx context.Context, q *db.Queries, inv invitationState, viewer uuid.UUID) error {
	switch {
	case inv.OrgDeletedAt != nil:
		return s.goneError(ctx, q, inv, GoneOrgDeleted, *inv.OrgDeletedAt, nil)
	case inv.AcceptedAt != nil:
		g, err := s.goneErr(ctx, q, inv, GoneAccepted, *inv.AcceptedAt, nil)
		if err != nil {
			return err
		}
		if err := s.acceptedBy(ctx, q, inv, viewer, g); err != nil {
			return err
		}
		return g
	case inv.RevokedAt != nil:
		newer, err := q.GetNewerInvitation(ctx, db.GetNewerInvitationParams{OrgID: inv.OrgID, Email: inv.Email, CreatedAt: inv.CreatedAt})
		switch {
		case err == nil:
			return s.goneError(ctx, q, inv, GoneReplaced, newer.CreatedAt, &newer.ExpiresAt)
		case !errors.Is(err, pgx.ErrNoRows):
			return fmt.Errorf("orgs: get newer invitation: %w", err)
		}
		return s.goneError(ctx, q, inv, GoneRevoked, *inv.RevokedAt, nil)
	case !inv.ExpiresAt.After(s.now()):
		return s.goneError(ctx, q, inv, GoneExpired, inv.ExpiresAt, nil)
	}
	return nil
}

// acceptedBy marks g AcceptedByYou, with viewer's role now and the project
// roles the invitation carried, when viewer's verified email is the invited
// address and they are still a member.
func (s *InvitationService) acceptedBy(ctx context.Context, q *db.Queries, inv invitationState, viewer uuid.UUID, g *InvitationGoneError) error {
	if viewer == uuid.Nil {
		return nil
	}
	u, err := q.GetUserEmail(ctx, viewer)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("orgs: get user: %w", err)
	}
	if u.EmailVerifiedAt == nil || !strings.EqualFold(u.Email, inv.Email) {
		return nil
	}
	m, err := q.GetMembership(ctx, db.GetMembershipParams{OrgID: inv.OrgID, UserID: viewer})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("orgs: get membership: %w", err)
	}
	projects, err := invitationProjects(ctx, q, inv.ID)
	if err != nil {
		return err
	}
	// Only the roles they hold: one skipped because the project was full is not theirs.
	held := []InvitationProject{}
	for _, p := range projects[inv.ID] {
		pm, err := q.GetProjectMember(ctx, db.GetProjectMemberParams{ProjectID: p.ID, UserID: viewer})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return fmt.Errorf("orgs: get project grant: %w", err)
		}
		p.Role = pm.Role
		held = append(held, p)
	}
	g.AcceptedByYou, g.Role, g.Projects = true, m.Role, held
	return nil
}

// goneError is goneErr as an error.
func (s *InvitationService) goneError(ctx context.Context, q *db.Queries, inv invitationState, reason string, at time.Time, expires *time.Time) error {
	g, err := s.goneErr(ctx, q, inv, reason, at, expires)
	if err != nil {
		return err
	}
	return g
}

// goneErr builds the *InvitationGoneError of inv.
func (s *InvitationService) goneErr(ctx context.Context, q *db.Queries, inv invitationState, reason string, at time.Time, expires *time.Time) (*InvitationGoneError, error) {
	inviter, inviterEmail, err := inviterOf(ctx, q, inv.InvitedBy)
	if err != nil {
		return nil, err
	}
	g := &InvitationGoneError{
		Reason: reason, OrgName: inv.OrgName, OrgSlug: inv.OrgSlug, InviterName: inviter,
		EmailMasked: MaskEmail(inv.Email), At: at, ExpiresAt: expires,
	}
	if reason == GoneExpired || reason == GoneReplaced {
		// The holder of the link is asked to get a new one from them.
		g.InviterEmail = inviterEmail
	}
	return g, nil
}

// Accept accepts the invitation with the raw token on behalf of user, whose
// email must be the invited address (ErrInviteEmailMismatch) and verified
// (ErrInviteEmailUnverified). The invitation is marked accepted and user
// becomes a member with its role; the membership, its membership.upserted
// outbox row and the invitation.accepted audit event are written in one
// transaction, together with a direct project role (project_members row,
// project_member.upserted outbox row, project_member.added audit event) for
// each project role the invitation carries on a still active project. A
// user who already belongs to the organization keeps their role
// (AlreadyMember), and keeps a higher direct project role they already
// have. Accepting an invitation user already accepted changes nothing and
// returns the organization again (Joined false). A malformed token is
// ErrInvitationMalformed and an unknown one ErrInvitationTokenInvalid; an
// invitation that can no longer be used is an *InvitationGoneError.
func (s *InvitationService) Accept(ctx context.Context, user uuid.UUID, token string) (AcceptedInvitation, error) {
	if !WellFormedInvitationToken(token) {
		return AcceptedInvitation{}, ErrInvitationMalformed
	}
	hash := HashInvitationToken(token)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	inv, err := q.GetInvitationByTokenHash(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, s.replacedOrUnknown(ctx, q, hash, user)
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get invitation: %w", err)
	}
	u, err := q.GetUserEmail(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrUserGone
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get user: %w", err)
	}
	if !strings.EqualFold(u.Email, inv.Email) {
		return AcceptedInvitation{}, ErrInviteEmailMismatch
	}
	if u.EmailVerifiedAt == nil {
		return AcceptedInvitation{}, ErrInviteEmailUnverified
	}
	if inv.OrgDeletedAt != nil {
		return AcceptedInvitation{}, s.gone(ctx, q, stateOf(inv), user)
	}
	// Serialize with other membership writes of the organization (domain
	// join, other accepts) so the membership is created at most once.
	o, err := q.LockOrganizationBySlug(ctx, inv.OrgSlug)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrInvitationTokenInvalid
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: lock organization: %w", err)
	}
	org := Org{ID: o.ID, Slug: o.Slug, Name: o.Name, CreatedAt: o.CreatedAt}
	if _, err := q.AcceptInvitation(ctx, inv.ID); errors.Is(err, pgx.ErrNoRows) {
		// Not pending: already accepted (idempotent while still a member),
		// revoked, replaced or expired. The lock makes this read current.
		return s.notAccepted(ctx, q, org, user, hash)
	} else if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: accept invitation: %w", err)
	}
	return s.completeAccept(ctx, tx, q, org, invitationRef{ID: inv.ID, Role: inv.Role, InvitedBy: inv.InvitedBy}, user, u.Email)
}

// invitationRef is the part of an invitation row completeAccept needs.
type invitationRef struct {
	ID        uuid.UUID
	Role      string
	InvitedBy *uuid.UUID
}

// completeAccept finishes accepting inv, already marked accepted in tx:
// membership, project roles, audit event and commit. org is the locked
// organization without the user's role.
func (s *InvitationService) completeAccept(ctx context.Context, tx pgx.Tx, q *db.Queries, org Org, inv invitationRef, user uuid.UUID, userEmail string) (AcceptedInvitation, error) {
	m, err := q.GetMembership(ctx, db.GetMembershipParams{OrgID: org.ID, UserID: user})
	joined := false
	switch {
	case err == nil:
		// Already a member (e.g. joined by email domain): keep their role.
		org.Role = m.Role
	case errors.Is(err, pgx.ErrNoRows):
		m, err = q.CreateMembership(ctx, db.CreateMembershipParams{OrgID: org.ID, UserID: user, Role: inv.Role, InvitedBy: inv.InvitedBy})
		if err != nil {
			return AcceptedInvitation{}, fmt.Errorf("orgs: create membership: %w", err)
		}
		if err := outbox.Emit(ctx, tx, outbox.MembershipUpserted, org.ID, outbox.MembershipUpsertedPayload{OrgID: org.ID, UserID: user, Role: inv.Role}); err != nil {
			return AcceptedInvitation{}, err
		}
		org.Role, joined = inv.Role, true
	default:
		return AcceptedInvitation{}, fmt.Errorf("orgs: get membership: %w", err)
	}
	granted, skipped, err := s.applyProjectGrants(ctx, tx, q, inv.ID, org.ID, user, userEmail, inv.InvitedBy)
	if err != nil {
		return AcceptedInvitation{}, err
	}
	if joined {
		if err := s.tellInviter(ctx, tx, q, org, inv, user, userEmail, granted); err != nil {
			return AcceptedInvitation{}, err
		}
	}
	if err := s.audit.Record(audit.WithTx(ctx, tx), audit.Event{
		User:   &user,
		Actor:  &user,
		Kind:   audit.InvitationAccepted,
		Org:    &org.ID,
		Target: audit.Target{Type: "invitation", ID: inv.ID.String(), Label: userEmail},
		Meta: map[string]any{
			"org_id": org.ID.String(), "slug": org.Slug, "invitation_id": inv.ID.String(),
			"role": org.Role, "invited_role": inv.Role, "joined": joined, "project_grants": len(granted),
			"skipped_projects": len(skipped),
		},
	}); err != nil {
		return AcceptedInvitation{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: commit: %w", err)
	}
	return AcceptedInvitation{
		Org: org, Joined: joined, AlreadyMember: !joined, InvitedRole: inv.Role, MemberSince: m.CreatedAt,
		Projects: granted, Skipped: skipped,
	}, nil
}

// tellInviter enqueues the invitation_accepted email to the inviter of inv,
// whom user just joined org through, in tx. Nothing is sent when the
// inviter is gone, is the user, or turned off the team_emails preference,
// or by a service without jobs.
func (s *InvitationService) tellInviter(ctx context.Context, tx pgx.Tx, q *db.Queries, org Org, inv invitationRef, user uuid.UUID, userEmail string, granted []InvitationProject) error {
	if s.jobs == nil || inv.InvitedBy == nil || *inv.InvitedBy == user {
		return nil
	}
	inviter, err := q.GetInviter(ctx, *inv.InvitedBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("orgs: get inviter: %w", err)
	}
	if !inviter.TeamEmails {
		return nil
	}
	member, _, err := inviterOf(ctx, q, &user)
	if err != nil {
		return err
	}
	if member == "" {
		member = userEmail
	}
	projects := make([]any, len(granted))
	for i, p := range granted {
		projects[i] = map[string]any{"name": p.Name, "role": p.Role}
	}
	if _, err := s.jobs.InsertTx(ctx, tx, email.SendArgs{
		To:       inviter.Email,
		Template: email.TemplateInvitationAccepted,
		Data: map[string]any{
			"org":      org.Name,
			"org_slug": org.Slug,
			"member":   member,
			"email":    userEmail,
			"role":     inv.Role,
			"projects": projects,
			"time":     s.now().UTC().Format(time.RFC3339),
		},
	}, nil); err != nil {
		return fmt.Errorf("orgs: enqueue invitation accepted email: %w", err)
	}
	return nil
}

// applyProjectGrants gives user, now a member of org, the project roles the
// invitation carries, in tx: each upserts project_members (added by the
// inviter), emits project_member.upserted and audits project_member.added
// or project_member.role_changed. A direct role user already has that is
// as high or higher is kept. It returns the roles granted and the ones
// skipped.
func (s *InvitationService) applyProjectGrants(ctx context.Context, tx pgx.Tx, q *db.Queries, invitation, org, user uuid.UUID, userEmail string, inviter *uuid.UUID) (granted []InvitationProject, skipped []SkippedProject, err error) {
	byInvitation, err := invitationProjects(ctx, q, invitation)
	if err != nil {
		return nil, nil, err
	}
	granted, skipped = []InvitationProject{}, []SkippedProject{}
	for _, p := range byInvitation[invitation] {
		prev, err := q.GetProjectMember(ctx, db.GetProjectMemberParams{ProjectID: p.ID, UserID: user})
		existed := err == nil
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, nil, fmt.Errorf("orgs: get project grant: %w", err)
		}
		if existed && slices.Index(ProjectRoles, prev.Role) >= slices.Index(ProjectRoles, p.Role) {
			continue
		}
		if !existed && s.maxProjectMembers > 0 {
			// The same cap granting from the Access page enforces; raising
			// an existing role adds nobody.
			n, err := q.CountProjectMembers(ctx, p.ID)
			if err != nil {
				return nil, nil, fmt.Errorf("orgs: count project members: %w", err)
			}
			if n >= int64(s.maxProjectMembers) {
				skipped = append(skipped, SkippedProject{InvitationProject: p, Reason: SkipMemberLimit, Limit: s.maxProjectMembers})
				continue
			}
		}
		if _, err := q.UpsertProjectMember(ctx, db.UpsertProjectMemberParams{ProjectID: p.ID, UserID: user, Role: p.Role, AddedBy: inviter}); err != nil {
			return nil, nil, fmt.Errorf("orgs: grant project role: %w", err)
		}
		if err := outbox.Emit(ctx, tx, outbox.ProjectMemberUpserted, p.ID,
			outbox.ProjectMemberUpsertedPayload{ProjectID: p.ID, OrgID: org, UserID: user, Role: p.Role}); err != nil {
			return nil, nil, err
		}
		ev := audit.Event{
			User: &user, Actor: &user, Kind: audit.ProjectMemberAdded, Org: &org, Project: &p.ID,
			Target:  audit.Target{Type: "project_member", ID: user.String(), Label: userEmail},
			Changes: &audit.Changes{Next: map[string]any{"role": p.Role}},
			Meta: map[string]any{
				"project_id": p.ID.String(), "slug": p.Slug, "role": p.Role,
				"invitation_id": invitation.String(),
			},
		}
		if existed {
			ev.Kind = audit.ProjectMemberRoleChanged
			ev.Changes.Previous = map[string]any{"role": prev.Role}
			ev.Meta = map[string]any{
				"project_id": p.ID.String(), "slug": p.Slug, "from": prev.Role, "to": p.Role,
				"invitation_id": invitation.String(),
			}
		}
		if err := s.audit.Record(audit.WithTx(ctx, tx), ev); err != nil {
			return nil, nil, err
		}
		granted = append(granted, p)
	}
	return granted, skipped, nil
}

// notAccepted explains why AcceptInvitation matched no row. An accepted
// invitation whose invitee is still a member answers the organization again,
// so accepting twice is harmless; anything else is an *InvitationGoneError.
func (s *InvitationService) notAccepted(ctx context.Context, q *db.Queries, org Org, user uuid.UUID, hash string) (AcceptedInvitation, error) {
	inv, err := q.GetInvitationByTokenHash(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrInvitationTokenInvalid
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get invitation: %w", err)
	}
	if inv.AcceptedAt == nil {
		if err := s.gone(ctx, q, stateOf(inv), user); err != nil {
			return AcceptedInvitation{}, err
		}
		// Pending but AcceptInvitation matched nothing: it expired between
		// the two reads.
		return AcceptedInvitation{}, s.goneError(ctx, q, stateOf(inv), GoneExpired, inv.ExpiresAt, nil)
	}
	m, err := q.GetMembership(ctx, db.GetMembershipParams{OrgID: org.ID, UserID: user})
	if errors.Is(err, pgx.ErrNoRows) {
		// Used by an account that is no longer a member.
		return AcceptedInvitation{}, s.gone(ctx, q, stateOf(inv), user)
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get membership: %w", err)
	}
	org.Role = m.Role
	return AcceptedInvitation{
		Org: org, InvitedRole: inv.Role, MemberSince: m.CreatedAt,
		// A member who joined with this invitation joined in the
		// transaction that accepted it, at the same instant.
		AlreadyMember: m.CreatedAt.Before(*inv.AcceptedAt),
		Projects:      []InvitationProject{}, Skipped: []SkippedProject{},
	}, nil
}

// AcceptMine accepts the invitation id on behalf of user like Accept does
// by token. An invitation to another address, or none, is ErrInvitationNotFound
// so the id confirms nothing; one of user's own that is no longer pending
// (accepted, revoked or expired) is ErrInvitationNotPending.
func (s *InvitationService) AcceptMine(ctx context.Context, user, id uuid.UUID) (AcceptedInvitation, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: begin: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := db.New(tx)
	inv, err := q.GetInvitationByID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrInvitationNotFound
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get invitation: %w", err)
	}
	u, err := q.GetUserEmail(ctx, user)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrUserGone
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: get user: %w", err)
	}
	if u.EmailVerifiedAt == nil || !strings.EqualFold(u.Email, inv.Email) {
		return AcceptedInvitation{}, ErrInvitationNotFound
	}
	o, err := q.LockOrganizationBySlug(ctx, inv.OrgSlug)
	if errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrInvitationNotFound
	}
	if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: lock organization: %w", err)
	}
	if _, err := q.AcceptInvitation(ctx, inv.ID); errors.Is(err, pgx.ErrNoRows) {
		return AcceptedInvitation{}, ErrInvitationNotPending
	} else if err != nil {
		return AcceptedInvitation{}, fmt.Errorf("orgs: accept invitation: %w", err)
	}
	org := Org{ID: o.ID, Slug: o.Slug, Name: o.Name, CreatedAt: o.CreatedAt}
	return s.completeAccept(ctx, tx, q, org, invitationRef{ID: inv.ID, Role: inv.Role, InvitedBy: inv.InvitedBy}, user, u.Email)
}

package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// Paths of the invitation link endpoints. They live under /api/v1/auth, so
// they are served by the role that serves sign-in (identity).
const (
	InvitationLinkPath   = identity.AuthPrefix + "/invitations/{token}"
	AcceptInvitationPath = InvitationLinkPath + "/accept"
)

// InvitationLinkService looks up and accepts invitations by their emailed
// token; *orgs.InvitationService satisfies it.
type InvitationLinkService interface {
	Lookup(ctx context.Context, token string, viewer uuid.UUID) (orgs.InvitationPreview, error)
	Accept(ctx context.Context, user uuid.UUID, token string) (orgs.AcceptedInvitation, error)
}

// maxInvitationLinkLen bounds the token path parameter. It is well above
// orgs.MaxInvitationTokenLen so a mangled link still reaches the service and
// answers invite_malformed rather than a schema error.
const maxInvitationLinkLen = 1024

// InvitationTokenInput names an invitation by its emailed token.
type InvitationTokenInput struct {
	Token string `path:"token" minLength:"1" maxLength:"1024" doc:"The token of the invitation link (/invite/{token})."`
}

// InvitationOrg is the organization an invitation is to.
type InvitationOrg struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// InvitationPreviewProject is a project role an invitation carries, as the
// public invitation page shows it: the project's name only.
type InvitationPreviewProject struct {
	Name string `json:"name" doc:"The project's name."`
	Role string `json:"role" enum:"admin,editor,viewer" doc:"The project role the invitee gets when they accept."`
}

// InvitationPreview is what the invitation page shows before sign-in.
type InvitationPreview struct {
	Org         InvitationOrg              `json:"org"`
	InviterName string                     `json:"inviter_name" doc:"Who sent the invitation (their name, or email when they have none); empty once their account is gone."`
	EmailMasked string                     `json:"email_masked" doc:"The invited address with most of its local part hidden (a***@example.com)."`
	Role        string                     `json:"role" enum:"admin,member,viewer" doc:"The role the invitee joins with."`
	Projects    []InvitationPreviewProject `json:"projects" doc:"The project roles the invitee gets when they accept, by project name; empty when none."`
	ExpiresAt   time.Time                  `json:"expires_at" doc:"When the link stops working."`
	Viewer      string                     `json:"viewer,omitempty" enum:"invitee,unverified,other" doc:"With a session: invitee when its user's verified email is the invited address, unverified when it is but is not verified yet, other for another address. Absent when signed out."`
}

// InvitationPreviewOutput is the response of GET
// /api/v1/auth/invitations/{token}.
type InvitationPreviewOutput struct {
	Body InvitationPreview
}

// AcceptedInvitation is the response body of POST
// /api/v1/auth/invitations/{token}/accept.
type AcceptedInvitation struct {
	Org           Org                       `json:"org" doc:"The organization, with the user's role in it."`
	Joined        bool                      `json:"joined" doc:"Whether this call made the user a member; false when the invitation was already accepted or the user already belonged to the organization."`
	AlreadyMember bool                      `json:"already_member" doc:"The user belonged to the organization before accepting, so they kept their role (org.role) instead of invited_role."`
	InvitedRole   string                    `json:"invited_role" enum:"admin,member,viewer" doc:"The role the invitation would have given."`
	MemberSince   time.Time                 `json:"member_since" doc:"When the user joined the organization."`
	Projects      []AcceptedInvitationGrant `json:"projects" doc:"The project roles this call granted."`
	Skipped       []SkippedInvitationGrant  `json:"skipped_projects" doc:"The project roles the invitation carried that could not be granted; the user still joined the organization."`
}

// AcceptedInvitationGrant is a project role accepting an invitation granted.
type AcceptedInvitationGrant struct {
	Name string `json:"name" doc:"The project's name."`
	Slug string `json:"slug" doc:"The project's slug."`
	Role string `json:"role" enum:"admin,editor,viewer" doc:"The project role."`
}

// SkippedInvitationGrant is a project role accepting an invitation could not
// grant.
type SkippedInvitationGrant struct {
	AcceptedInvitationGrant
	Reason string `json:"reason" enum:"member_limit" doc:"Why: member_limit when the project already has as many people added directly as it may have."`
	Limit  int    `json:"limit,omitempty" doc:"The project's member limit (member_limit only)."`
}

// acceptedInvitation converts the outcome of an accept.
func acceptedInvitation(a orgs.AcceptedInvitation) AcceptedInvitation {
	out := AcceptedInvitation{
		Org: toOrg(a.Org), Joined: a.Joined, AlreadyMember: a.AlreadyMember, InvitedRole: a.InvitedRole,
		MemberSince: a.MemberSince.UTC(), Projects: []AcceptedInvitationGrant{}, Skipped: []SkippedInvitationGrant{},
	}
	for _, p := range a.Projects {
		out.Projects = append(out.Projects, AcceptedInvitationGrant{Name: p.Name, Slug: p.Slug, Role: p.Role})
	}
	for _, p := range a.Skipped {
		out.Skipped = append(out.Skipped, SkippedInvitationGrant{
			AcceptedInvitationGrant: AcceptedInvitationGrant{Name: p.Name, Slug: p.Slug, Role: p.Role},
			Reason:                  p.Reason, Limit: p.Limit,
		})
	}
	return out
}

// AcceptInvitationOutput is the response of POST
// /api/v1/auth/invitations/{token}/accept.
type AcceptInvitationOutput struct {
	Body AcceptedInvitation
}

// InvitationLinks serves the public invitation lookup and the authenticated
// accept.
type InvitationLinks struct {
	svc     InvitationLinkService
	limiter *ratelimit.Limiter
	perIP   ratelimit.Rate
	logger  *slog.Logger
}

// NewInvitationLinks returns the invitation link endpoints over svc. limiter
// enforces perIP (identity.rate_limits.invitation_lookup_per_ip) on the
// public lookup.
func NewInvitationLinks(svc InvitationLinkService, limiter *ratelimit.Limiter, perIP ratelimit.Rate, logger *slog.Logger) *InvitationLinks {
	return &InvitationLinks{svc: svc, limiter: limiter, perIP: perIP, logger: logger}
}

// Register mounts the invitation link operations. Accept declares the
// session scheme, so authn.Middleware must be installed on api before.
func (h *InvitationLinks) Register(api huma.API) {
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-invitation",
		Method:      http.MethodGet,
		Path:        InvitationLinkPath,
		Summary:     "Look up an invitation by its link",
		Description: "Public. The `/invite/{token}` page calls it before asking the invitee to sign in: it shows the organization, the inviter, the invited address (masked), the role, the names of the projects the invitation gives a role on and the expiry. " +
			"A link that cannot be one APILens issued (cut short, too long) answers `invite_malformed`; an unknown token `invalid_token`. " +
			"An invitation that can no longer be used answers why, with `invitation` saying what happened: `invite_accepted` (`accepted_by_you` when the session's user accepted it and is still a member, with their role now), `invite_revoked`, `invite_replaced` (a resend or a new invitation replaced the link), `org_deleted` or `invite_expired`. " +
			"The session is optional and only used to recognise who accepted. Rate-limited per client IP (429 `rate_limited` with Retry-After).",
		Tags:        []string{server.TagAuth},
		Security:    []map[string][]string{{authn.SchemeSession: {}}, {}},
		Middlewares: huma.Middlewares{h.limiter.Limit(api, "invitation_lookup", h.perIP, ratelimit.Key{})},
	}, identity.CodeInvalidRequest, identity.CodeInviteMalformed, identity.CodeInvalidToken, identity.CodeInviteAccepted, identity.CodeInviteRevoked,
		identity.CodeInviteReplaced, identity.CodeOrgDeleted, identity.CodeInviteExpired, identity.CodeRateLimited, identity.CodeInternal), h.lookup)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "accept-invitation",
		Method:      http.MethodPost,
		Path:        AcceptInvitationPath,
		Summary:     "Accept an invitation",
		Description: "Makes the signed-in user a member of the invitation's organization with its role, gives them the project roles the invitation carries (emitting `project_member.upserted`; a higher direct role they already have is kept) and marks the invitation accepted, in one transaction. " +
			"The user's email must be the invited address (403 `invite_email_mismatch`) and verified (403 `invite_email_unverified`). A user who already belongs to the organization keeps their role (`already_member`). " +
			"A project already at its member limit is skipped (`skipped_projects`); the user still joins the organization. " +
			"Accepting an invitation that the user already accepted answers the organization again (`joined` false). " +
			"A malformed link answers `invite_malformed` and an unknown token `invalid_token`; an invitation that can no longer be used answers `invite_accepted`, `invite_revoked`, `invite_replaced`, `org_deleted` or `invite_expired` as the lookup does. Audited as `invitation.accepted`.",
		Tags:     []string{server.TagAuth},
		Security: []map[string][]string{{authn.SchemeSession: {}}},
	}, identity.CodeInvalidRequest, identity.CodeUnauthenticated, identity.CodeInviteMalformed, identity.CodeInvalidToken, identity.CodeSessionExpired,
		identity.CodeInviteEmailMismatch, identity.CodeInviteEmailUnverified, identity.CodeInviteAccepted, identity.CodeInviteRevoked,
		identity.CodeInviteReplaced, identity.CodeOrgDeleted, identity.CodeInviteExpired, identity.CodeInternal), h.accept)
}

// goneCodes maps orgs.InvitationGoneError reasons to their problem codes.
var goneCodes = map[string]identity.ErrCode{
	orgs.GoneAccepted:   identity.CodeInviteAccepted,
	orgs.GoneRevoked:    identity.CodeInviteRevoked,
	orgs.GoneReplaced:   identity.CodeInviteReplaced,
	orgs.GoneOrgDeleted: identity.CodeOrgDeleted,
	orgs.GoneExpired:    identity.CodeInviteExpired,
}

// goneProblem builds the problem saying what happened to an invitation.
func goneProblem(g *orgs.InvitationGoneError) error {
	code, ok := goneCodes[g.Reason]
	if !ok {
		code = identity.CodeInviteExpired
	}
	gone := identity.InvitationGone{
		OrgName: g.OrgName, OrgSlug: g.OrgSlug, InviterName: g.InviterName, EmailMasked: g.EmailMasked,
		At: g.At, AcceptedByYou: g.AcceptedByYou, Role: g.Role, ExpiresAt: g.ExpiresAt, InviterEmail: g.InviterEmail,
	}
	for _, p := range g.Projects {
		gone.Projects = append(gone.Projects, identity.InvitationGoneProject{Name: p.Name, Role: p.Role})
	}
	return identity.ErrInvitationGone(code, gone)
}

// problem maps an error of a lookup or accept to a problem.
func (h *InvitationLinks) problem(ctx context.Context, op string, err error) error {
	var gone *orgs.InvitationGoneError
	switch {
	case errors.As(err, &gone):
		return goneProblem(gone)
	case errors.Is(err, orgs.ErrInvitationMalformed):
		return identity.Err(identity.CodeInviteMalformed)
	case errors.Is(err, orgs.ErrInvitationTokenInvalid):
		return identity.Err(identity.CodeInvalidToken)
	case errors.Is(err, orgs.ErrInvitationExpired):
		return identity.Err(identity.CodeInviteExpired)
	case errors.Is(err, orgs.ErrInviteEmailMismatch):
		return identity.Err(identity.CodeInviteEmailMismatch)
	case errors.Is(err, orgs.ErrInviteEmailUnverified):
		return identity.Err(identity.CodeInviteEmailUnverified)
	case errors.Is(err, orgs.ErrUserGone):
		return identity.Err(identity.CodeSessionExpired)
	default:
		h.logger.ErrorContext(ctx, op, "error", err)
		return identity.Err(identity.CodeInternal)
	}
}

func (h *InvitationLinks) lookup(ctx context.Context, in *InvitationTokenInput) (*InvitationPreviewOutput, error) {
	viewer := uuid.Nil
	if pr, ok := authn.FromContext(ctx); ok && pr.Kind == authn.KindUser {
		viewer = pr.UserID
	}
	p, err := h.svc.Lookup(ctx, in.Token, viewer)
	if err != nil {
		return nil, h.problem(ctx, "look up invitation", err)
	}
	projects := make([]InvitationPreviewProject, 0, len(p.Projects))
	for _, pr := range p.Projects {
		projects = append(projects, InvitationPreviewProject{Name: pr.Name, Role: pr.Role})
	}
	return &InvitationPreviewOutput{Body: InvitationPreview{
		Org:         InvitationOrg{Name: p.OrgName, Slug: p.OrgSlug},
		InviterName: p.InviterName,
		EmailMasked: p.EmailMasked,
		Role:        p.Role,
		Projects:    projects,
		ExpiresAt:   p.ExpiresAt.UTC(),
		Viewer:      p.Viewer,
	}}, nil
}

func (h *InvitationLinks) accept(ctx context.Context, in *InvitationTokenInput) (*AcceptInvitationOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	a, err := h.svc.Accept(ctx, uid, in.Token)
	if err != nil {
		return nil, h.problem(ctx, "accept invitation", err)
	}
	return &AcceptInvitationOutput{Body: acceptedInvitation(a)}, nil
}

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
	JoinInvitationPath   = InvitationLinkPath + "/join"
	VerifyInvitationPath = InvitationLinkPath + "/verify"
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
	SignIn      string                     `json:"sign_in,omitempty" enum:"join,code,existing,restore,sso" doc:"Signed out only: what the invitee has to do. join: just their name (new, and the link was emailed in the last 15 minutes); code: a name and an emailed code (new, older link); existing: an emailed code to their account; restore: the same, and it restores their account, which is scheduled for deletion; sso: their organization's single sign-on at sso_start_url."`
	SSOStartURL string                     `json:"sso_start_url,omitempty" doc:"With sign_in sso: where that single sign-on starts."`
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

	signIn    *identity.InvitedSignIn
	joinPerIP ratelimit.Rate
}

// NewInvitationLinks returns the invitation link endpoints over svc. limiter
// enforces perIP (identity.rate_limits.invitation_lookup_per_ip) on the
// public lookup.
func NewInvitationLinks(svc InvitationLinkService, limiter *ratelimit.Limiter, perIP ratelimit.Rate, logger *slog.Logger) *InvitationLinks {
	return &InvitationLinks{svc: svc, limiter: limiter, perIP: perIP, logger: logger}
}

// WithSignIn lets a signed-out invitee sign in from the invitation itself
// (join and verify). perIP limits joining, which can send an email.
func (h *InvitationLinks) WithSignIn(s *identity.InvitedSignIn, perIP ratelimit.Rate) *InvitationLinks {
	h.signIn, h.joinPerIP = s, perIP
	return h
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

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "join-from-invitation",
		Method:      http.MethodPost,
		Path:        JoinInvitationPath,
		Summary:     "Sign in from an invitation",
		Description: "Public. What the invitation page's button does for a signed-out invitee; the address is always the invited one. " +
			"When it has no account and the link was emailed in the last 15 minutes, opening the link proved the inbox: the account is created with the names given and `session` is answered. " +
			"In every other case a 6-digit code is emailed to the invited address and only `retry_after` is answered; `POST /api/v1/auth/invitations/{token}/verify` takes the code. So the link alone never signs in to an account that already exists. Calling it again resends the code. " +
			"It does not accept the invitation: accept it with the session. " +
			"An address whose organization enforces single sign-on answers 403 `sso_required` with `start_url`. " +
			"A link that no longer works answers as the lookup does. Rate-limited per client IP and per email address.",
		Tags:        []string{server.TagAuth},
		Middlewares: huma.Middlewares{h.limiter.Limit(api, "email_start", h.joinPerIP, ratelimit.Key{})},
	}, append([]identity.ErrCode{identity.CodeSSORequired, identity.CodeAccountExists, identity.CodeResendCooldown}, linkCodes...)...), h.join)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "verify-invitation-code",
		Method:      http.MethodPost,
		Path:        VerifyInvitationPath,
		Summary:     "Sign in from an invitation with the emailed code",
		Description: "Public. Checks the code `POST /api/v1/auth/invitations/{token}/join` emailed to the invited address and signs in as `POST /api/v1/auth/email/verify` does, two-factor authentication included. " +
			"An account scheduled for deletion is restored. It does not accept the invitation: accept it with the session. Rate-limited per email address.",
		Tags: []string{server.TagAuth},
	}, append([]identity.ErrCode{identity.CodeSSORequired, identity.CodeInvalidCode, identity.CodeCodeUsed, identity.CodeCodeExpired, identity.CodeTooManyAttempts}, linkCodes...)...), h.verify)
}

// linkCodes are the problems of joining from a link, whatever the step.
var linkCodes = []identity.ErrCode{
	identity.CodeInvalidRequest, identity.CodeInviteMalformed, identity.CodeInvalidToken, identity.CodeInviteAccepted, identity.CodeInviteRevoked,
	identity.CodeInviteReplaced, identity.CodeOrgDeleted, identity.CodeInviteExpired, identity.CodeRateLimited, identity.CodeInternal,
}

// JoinInvitationInput is the request of POST
// /api/v1/auth/invitations/{token}/join.
type JoinInvitationInput struct {
	InvitationTokenInput
	Body identity.InvitedJoinBody
}

// JoinInvitationOutput is its response.
type JoinInvitationOutput struct {
	Body identity.InvitedJoinResponse
}

// VerifyInvitationInput is the request of POST
// /api/v1/auth/invitations/{token}/verify.
type VerifyInvitationInput struct {
	InvitationTokenInput
	Body struct {
		Code     string `json:"code" minLength:"1" maxLength:"64" doc:"The 6-digit code from the email. Spaces and hyphens are ignored."`
		Remember bool   `json:"remember,omitempty" doc:"Keep the session for identity.refresh_token_ttl (30 days) instead of identity.refresh_token_ttl_short (24 hours)."`
	}
}

// invited returns who the pending invitation with token is for.
func (h *InvitationLinks) invited(ctx context.Context, token string) (identity.Invited, error) {
	p, err := h.svc.Lookup(ctx, token, uuid.Nil)
	if err != nil {
		return identity.Invited{}, h.problem(ctx, "sign in from invitation", err)
	}
	return identity.Invited{Email: p.Email, SentAt: p.SentAt}, nil
}

func (h *InvitationLinks) join(ctx context.Context, in *JoinInvitationInput) (*JoinInvitationOutput, error) {
	inv, err := h.invited(ctx, in.Token)
	if err != nil {
		return nil, err
	}
	out, err := h.signIn.Join(ctx, inv, in.Body)
	if err != nil {
		return nil, err
	}
	return &JoinInvitationOutput{Body: out}, nil
}

func (h *InvitationLinks) verify(ctx context.Context, in *VerifyInvitationInput) (*identity.SignInOutput, error) {
	inv, err := h.invited(ctx, in.Token)
	if err != nil {
		return nil, err
	}
	return h.signIn.Verify(ctx, inv, in.Body.Code, in.Body.Remember)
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
	var step identity.InvitedStep
	if viewer == uuid.Nil && h.signIn != nil {
		if step, err = h.signIn.Step(ctx, identity.Invited{Email: p.Email, SentAt: p.SentAt}); err != nil {
			return nil, err
		}
	}
	return &InvitationPreviewOutput{Body: InvitationPreview{
		SignIn:      step.Kind,
		SSOStartURL: step.SSOStartURL,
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

package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/orgs"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/ratelimit"
	"github.com/apilens/apilens/internal/platform/server"
)

// Paths of the organization endpoints.
const (
	OrgsPath          = server.APIPrefix + "/orgs"
	SlugAvailablePath = OrgsPath + "/slug-available"
	OrgPath           = OrgsPath + "/{slug}"
	// VerifyDomainPath checks one listed domain's DNS TXT record.
	VerifyDomainPath = OrgPath + "/domains/{domain}/verify"
)

// OrgService creates, reads, updates and deletes organizations and checks
// slugs; *orgs.Service satisfies it.
type OrgService interface {
	Create(ctx context.Context, owner uuid.UUID, name, slug string) (orgs.Org, error)
	Check(ctx context.Context, user uuid.UUID, slug string) (orgs.Availability, error)
	Restore(ctx context.Context, user uuid.UUID, slug string) (orgs.Org, error)
	List(ctx context.Context, user uuid.UUID) ([]orgs.Summary, error)
	Get(ctx context.Context, user uuid.UUID, slug string) (orgs.Detail, error)
	Update(ctx context.Context, user uuid.UUID, slug string, u orgs.Update) (orgs.Detail, error)
	Delete(ctx context.Context, user uuid.UUID, slug string) error
	VerifyDomain(ctx context.Context, user uuid.UUID, slug, domain string) (orgs.Detail, error)
}

// Org is an organization as seen by the signed-in user.
type Org struct {
	ID        string    `json:"id" format:"uuid"`
	Slug      string    `json:"slug"`
	Name      string    `json:"name"`
	Role      string    `json:"role" enum:"owner,admin,member,viewer" doc:"The signed-in user's role in the organization."`
	CreatedAt time.Time `json:"created_at"`
}

// OrgSummary is an item of GET /api/v1/orgs.
type OrgSummary struct {
	Org
	ProjectCount int64 `json:"project_count" minimum:"0" doc:"Active projects in the organization."`
	MemberCount  int64 `json:"member_count" minimum:"1" doc:"Members of the organization."`
}

// OrgDomain is a listed email domain and whether the organization proved it
// controls it.
type OrgDomain struct {
	Domain     string     `json:"domain"`
	Verified   bool       `json:"verified" doc:"Whether the organization proved control of the domain with a DNS TXT record. Only a verified domain can be used for SSO or keeps other organizations from listing it."`
	VerifiedAt *time.Time `json:"verified_at,omitempty"`
	TXTRecord  string     `json:"txt_record,omitempty" doc:"The value of the TXT record to add on the domain itself to verify it (apilens-verification=…). Empty only when the domain has no verification yet; verifying starts one."`
}

// OrgDetail is an organization with its settings.
type OrgDetail struct {
	Org
	AllowedDomains   []string    `json:"allowed_domains" doc:"Email domains (lower-case hostnames) the organization has claimed, used by SSO. They do not let anyone join on their own."`
	Domains          []OrgDomain `json:"domains" doc:"allowed_domains in the same order, each with its DNS verification."`
	RequireTwoFactor bool     `json:"require_two_factor" doc:"Whether members must have two-factor authentication (an authenticator app or a passkey). A member without it signs in to a session that can only set it up, and nobody can turn it off or remove their last factor."`
}

// ListOrgsInput is the request of GET /api/v1/orgs.
type ListOrgsInput struct{}

// ListOrgsOutput is the response of GET /api/v1/orgs.
type ListOrgsOutput struct {
	Body []OrgSummary
}

// OrgSlugInput names an organization in the path.
type OrgSlugInput struct {
	Slug string `path:"slug" pattern:"^[a-z0-9][a-z0-9-]{0,62}$" doc:"The organization's slug."`
}

// OrgOutput is the response of GET and PATCH /api/v1/orgs/{slug}.
type OrgOutput struct {
	Body OrgDetail
}

// UpdateOrgInput is the request of PATCH /api/v1/orgs/{slug}. Omitted
// fields are left unchanged.
type UpdateOrgInput struct {
	OrgSlugInput
	Body struct {
		Name             *string   `json:"name,omitempty" minLength:"1" maxLength:"100" doc:"Display name; surrounding spaces are trimmed."`
		Slug             *string   `json:"slug,omitempty" pattern:"^[a-z0-9][a-z0-9-]{0,62}$" doc:"Must equal the current slug: slugs cannot be changed yet (slug_immutable)."`
		AllowedDomains   *[]string `json:"allowed_domains,omitempty" maxItems:"50" doc:"Replaces the claimed email domains, used by SSO: lower-case hostnames, not public email providers (domain_not_allowed). Duplicates are dropped."`
		RequireTwoFactor *bool     `json:"require_two_factor,omitempty" doc:"Require two-factor authentication of every member. Members without it can only set it up after signing in, until they do."`
	}
}

// VerifyDomainInput is the request of POST
// /api/v1/orgs/{slug}/domains/{domain}/verify.
type VerifyDomainInput struct {
	OrgSlugInput
	Domain string `path:"domain" maxLength:"253" doc:"A domain the organization lists (allowed_domains)."`
}

// CreateOrgInput is the request of POST /api/v1/orgs.
type CreateOrgInput struct {
	Body struct {
		Name string `json:"name" minLength:"1" maxLength:"100" doc:"Display name; surrounding spaces are trimmed."`
		Slug string `json:"slug" pattern:"^[a-z0-9][a-z0-9-]{0,62}$" doc:"URL name, globally unique among organizations: lower-case letters, digits and hyphens, starting with a letter or digit, at most 63 characters."`
	}
}

// CreateOrgOutput is the response of POST /api/v1/orgs.
type CreateOrgOutput struct {
	Body Org
}

// SlugAvailableInput is the request of GET /api/v1/orgs/slug-available.
type SlugAvailableInput struct {
	Slug string `query:"slug" required:"true" pattern:"^[a-z0-9][a-z0-9-]{0,62}$" doc:"The slug to check."`
}

// SlugAvailableOutput is the response of GET /api/v1/orgs/slug-available.
type SlugAvailableOutput struct {
	Body struct {
		Available   bool     `json:"available" doc:"Whether a new organization can use the slug."`
		Suggestions []string `json:"suggestions" maxItems:"3" doc:"Up to three free alternatives when the slug is not available, made from the user's company email domain and name first; empty otherwise."`
		Reason      string   `json:"reason,omitempty" enum:"taken,reserved" doc:"Why it is not available: another organization uses it, or it is a reserved word (admin, api, settings, …)."`
		SameDomain  bool     `json:"same_domain,omitempty" doc:"The organization using it has a member at the user's own company email domain: they may want to ask for an invitation instead."`
		// YoursDeleted is set when the slug is free because the user
		// deleted their own organization that had it.
		YoursDeleted *DeletedOrgInfo `json:"yours_deleted,omitempty" doc:"The user's own organization that had this slug and was deleted recently; POST /api/v1/orgs/{slug}/restore brings it back instead of creating a new one."`
	}
}

// DeletedOrgInfo is an organization its owner deleted and can still restore.
type DeletedOrgInfo struct {
	Name          string    `json:"name"`
	DeletedAt     time.Time `json:"deleted_at"`
	RestoreBefore time.Time `json:"restore_before" doc:"After this its projects are purged and it can no longer be restored."`
}

// Orgs serves the organization endpoints.
type Orgs struct {
	svc       OrgService
	guard     *authz.Guard
	limiter   *ratelimit.Limiter
	slugCheck ratelimit.Rate
	logger    *slog.Logger
}

// NewOrgs returns the organization endpoints over svc. guard authorizes the
// operations on one organization; limiter enforces slugCheck per user on the
// slug availability check.
func NewOrgs(svc OrgService, guard *authz.Guard, limiter *ratelimit.Limiter, slugCheck ratelimit.Rate, logger *slog.Logger) *Orgs {
	return &Orgs{svc: svc, guard: guard, limiter: limiter, slugCheck: slugCheck, logger: logger}
}

// Register mounts the organization operations. They declare the session
// scheme, so authn.Middleware must be installed on api before.
func (o *Orgs) Register(api huma.API) {
	security := []map[string][]string{{authn.SchemeSession: {}}}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID:   "create-org",
		Method:        http.MethodPost,
		Path:          OrgsPath,
		DefaultStatus: http.StatusCreated,
		Summary:       "Create an organization",
		Description:   "Creates an organization owned by the signed-in user. Answers `slug_taken` (409) with up to three free `suggestions` when the slug is reserved or used by another organization. Audited as `org.created`.",
		Tags:          []string{server.TagOrganizations},
		Security:      security,
	}, identity.CodeInvalidRequest, identity.CodeSlugTaken, identity.CodeUnauthenticated, identity.CodeSessionExpired, identity.CodeInternal), o.create)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "check-org-slug",
		Method:      http.MethodGet,
		Path:        SlugAvailablePath,
		Summary:     "Check whether an organization slug is free",
		Description: "Answers whether a new organization can use `slug` and, when it cannot, why (`reason`: `taken` or `reserved`) and up to three free alternatives, made from the user's company email domain and first name before team words. `same_domain` says colleagues at the user's company domain already use the address. Rate-limited per user.",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
		Middlewares: huma.Middlewares{o.limiter.Limit(api, "org_slug_check", ratelimit.Rate{}, ratelimit.Key{Rate: o.slugCheck, From: userKey})},
	}, identity.CodeUnauthenticated, identity.CodeRateLimited, identity.CodeInternal), o.slugAvailable)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "restore-org",
		Method:      http.MethodPost,
		Path:        OrgPath + "/restore",
		Summary:     "Restore a deleted organization",
		Description: "Brings back the organization `slug` that the signed-in user owned and deleted, with its members, roles and projects, while its deletion grace lasts (`yours_deleted` of the slug check offers it). " +
			"Answers `not_found` when there is none to restore, and `slug_taken` when another organization took the slug meanwhile. Audited as `org.restored`.",
		Tags:     []string{server.TagOrganizations},
		Security: security,
	}, identity.CodeInvalidRequest, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeSlugTaken, identity.CodeInternal), o.restore)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "list-orgs",
		Method:      http.MethodGet,
		Path:        OrgsPath,
		Summary:     "List my organizations",
		Description: "Lists the active organizations the signed-in user is a member of, with their role and the number of projects and members of each, ordered by name.",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
	}, identity.CodeUnauthenticated, identity.CodeInternal), o.list)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "get-org",
		Method:      http.MethodGet,
		Path:        OrgPath,
		Summary:     "Get an organization",
		Description: "Returns the organization and the signed-in user's role in it. Needs `view`; answers `not_found` (404) when it does not exist or the user cannot view it, so the two cannot be told apart.",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
		Middlewares: huma.Middlewares{o.guard.RequireOrg(api, authz.OrgView)},
	}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), o.get)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "update-org",
		Method:      http.MethodPatch,
		Path:        OrgPath,
		Summary:     "Update an organization",
		Description: "Changes the name, claimed email domains or two-factor requirement of the organization. Needs `manage` (owners and admins; 403 `forbidden` otherwise, 404 `not_found` for an organization the user cannot view). " +
			"A public email domain answers `domain_not_allowed`; a domain added that is not the caller's own email domain answers `domain_not_verified`; a domain another organization verified answers `domain_taken`; removing a domain the SSO connection lists answers `domain_in_use`. " +
			"A newly listed domain starts unverified, with a `txt_record` to add (see verify-org-domain). A slug other than the current one answers `slug_immutable`. Audited as `org.updated`.",
		Tags:        []string{server.TagOrganizations},
		Security:    security,
		Middlewares: huma.Middlewares{o.guard.RequireOrg(api, authz.OrgManage)},
	}, identity.CodeInvalidRequest, identity.CodeDomainNotAllowed, identity.CodeDomainNotVerified, identity.CodeDomainTaken, identity.CodeDomainInUse,
		identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeSlugImmutable, identity.CodeAuthzUnavailable, identity.CodeInternal), o.update)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "verify-org-domain",
		Method:      http.MethodPost,
		Path:        VerifyDomainPath,
		Summary:     "Verify an organization's email domain",
		Description: "Looks up the TXT records of `domain`, which the organization lists, and marks it verified when one equals its `txt_record`. Needs `manage` (owners and admins). " +
			"No matching record answers `domain_txt_not_found`; a domain another organization verified answers `domain_taken`; a domain the organization does not list answers `not_found`. " +
			"Verifying takes the domain off other organizations that only listed it, and off their SSO connections. Rate-limited per user. Audited as `org.domain_verified`.",
		Tags:     []string{server.TagOrganizations},
		Security: security,
		Middlewares: huma.Middlewares{
			o.guard.RequireOrg(api, authz.OrgManage),
			o.limiter.Limit(api, "org_domain_verify", ratelimit.Rate{}, ratelimit.Key{Rate: o.slugCheck, From: userKey}),
		},
	}, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeDomainTXTNotFound, identity.CodeDomainTaken,
		identity.CodeRateLimited, identity.CodeAuthzUnavailable, identity.CodeInternal), o.verifyDomain)

	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID:   "delete-org",
		Method:        http.MethodDelete,
		Path:          OrgPath,
		DefaultStatus: http.StatusNoContent,
		Summary:       "Delete an organization",
		Description:   "Soft-deletes the organization; its members lose access to it and its projects, and its slug becomes free. Owners only (403 `forbidden` otherwise, 404 `not_found` for an organization the user cannot view). Audited as `org.deleted`.",
		Tags:          []string{server.TagOrganizations},
		Security:      security,
		Middlewares:   huma.Middlewares{o.guard.RequireOrg(api, authz.OrgManage)},
	}, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeInternal), o.delete)

}

// userKey keys a per-user rate limit by the signed-in user.
func userKey(ctx huma.Context) string {
	p, ok := authn.FromContext(ctx.Context())
	if !ok || p.Kind != authn.KindUser {
		return ""
	}
	return p.UserID.String()
}

func (o *Orgs) create(ctx context.Context, in *CreateOrgInput) (*CreateOrgOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	org, err := o.svc.Create(ctx, p.UserID, in.Body.Name, in.Body.Slug)
	var taken *orgs.SlugTakenError
	switch {
	case errors.As(err, &taken):
		return nil, identity.ErrSlugTaken(taken.Suggestions)
	case errors.Is(err, orgs.ErrInvalid):
		return nil, identity.Err(identity.CodeInvalidRequest)
	case errors.Is(err, orgs.ErrUserGone):
		return nil, identity.Err(identity.CodeSessionExpired)
	case err != nil:
		o.logger.ErrorContext(ctx, "create organization", "error", err)
		return nil, identity.Err(identity.CodeInternal)
	}
	return &CreateOrgOutput{Body: toOrg(org)}, nil
}

func (o *Orgs) restore(ctx context.Context, in *OrgSlugInput) (*OrgOutputBasic, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	org, err := o.svc.Restore(ctx, uid, in.Slug)
	var taken *orgs.SlugTakenError
	switch {
	case errors.As(err, &taken):
		return nil, identity.ErrSlugTaken(taken.Suggestions)
	case errors.Is(err, orgs.ErrNotRestorable):
		return nil, identity.Err(identity.CodeNotFound)
	case err != nil:
		return nil, o.orgProblem(ctx, "restore organization", err)
	}
	return &OrgOutputBasic{Body: toOrg(org)}, nil
}

// OrgOutputBasic is an organization with the user's role, without settings.
type OrgOutputBasic struct {
	Body Org
}

func toOrg(org orgs.Org) Org {
	return Org{
		ID:        org.ID.String(),
		Slug:      org.Slug,
		Name:      org.Name,
		Role:      org.Role,
		CreatedAt: org.CreatedAt.UTC(),
	}
}

func toDetail(d orgs.Detail) OrgDetail {
	domains := d.AllowedDomains
	if domains == nil {
		domains = []string{}
	}
	list := make([]OrgDomain, 0, len(d.Domains))
	for _, st := range d.Domains {
		od := OrgDomain{Domain: st.Domain, Verified: st.VerifiedAt != nil}
		if st.VerifiedAt != nil {
			at := st.VerifiedAt.UTC()
			od.VerifiedAt = &at
		}
		if st.Token != "" {
			od.TXTRecord = st.TXTRecord()
		}
		list = append(list, od)
	}
	return OrgDetail{Org: toOrg(d.Org), AllowedDomains: domains, Domains: list, RequireTwoFactor: d.RequireTwoFactor}
}

// signedInUser returns the signed-in user, or the unauthenticated problem.
func signedInUser(ctx context.Context) (uuid.UUID, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return uuid.Nil, identity.Err(identity.CodeUnauthenticated)
	}
	return p.UserID, nil
}

// orgProblem maps a read/update/delete error of orgs.Service to a problem.
func (o *Orgs) orgProblem(ctx context.Context, op string, err error) error {
	var notAllowed *orgs.DomainNotAllowedError
	var notVerified *orgs.DomainNotVerifiedError
	var taken *orgs.DomainTakenError
	var inUse *orgs.DomainInUseError
	switch {
	case errors.As(err, &inUse):
		return identity.Err(identity.CodeDomainInUse)
	case errors.Is(err, orgs.ErrDomainTXTNotFound):
		return identity.Err(identity.CodeDomainTXTNotFound)
	case errors.As(err, &notVerified):
		return identity.Err(identity.CodeDomainNotVerified)
	case errors.As(err, &taken):
		return identity.Err(identity.CodeDomainTaken)
	case errors.Is(err, orgs.ErrNotFound):
		return identity.Err(identity.CodeNotFound)
	case errors.Is(err, orgs.ErrForbidden):
		return identity.Err(identity.CodeForbidden)
	case errors.Is(err, orgs.ErrSlugImmutable):
		return identity.Err(identity.CodeSlugImmutable)
	case errors.As(err, &notAllowed):
		return identity.Err(identity.CodeDomainNotAllowed)
	case errors.Is(err, orgs.ErrInvalid):
		return identity.Err(identity.CodeInvalidRequest)
	case errors.Is(err, orgs.ErrUserGone):
		return identity.Err(identity.CodeSessionExpired)
	default:
		o.logger.ErrorContext(ctx, op, "error", err)
		return identity.Err(identity.CodeInternal)
	}
}

func (o *Orgs) list(ctx context.Context, _ *ListOrgsInput) (*ListOrgsOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	list, err := o.svc.List(ctx, uid)
	if err != nil {
		return nil, o.orgProblem(ctx, "list organizations", err)
	}
	out := &ListOrgsOutput{Body: make([]OrgSummary, 0, len(list))}
	for _, s := range list {
		out.Body = append(out.Body, OrgSummary{Org: toOrg(s.Org), ProjectCount: s.ProjectCount, MemberCount: s.MemberCount})
	}
	return out, nil
}

func (o *Orgs) get(ctx context.Context, in *OrgSlugInput) (*OrgOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	d, err := o.svc.Get(ctx, uid, in.Slug)
	if err != nil {
		return nil, o.orgProblem(ctx, "get organization", err)
	}
	return &OrgOutput{Body: toDetail(d)}, nil
}

func (o *Orgs) update(ctx context.Context, in *UpdateOrgInput) (*OrgOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	d, err := o.svc.Update(ctx, uid, in.Slug, orgs.Update{
		Name:             in.Body.Name,
		Slug:             in.Body.Slug,
		AllowedDomains:   in.Body.AllowedDomains,
		RequireTwoFactor: in.Body.RequireTwoFactor,
	})
	if err != nil {
		return nil, o.orgProblem(ctx, "update organization", err)
	}
	return &OrgOutput{Body: toDetail(d)}, nil
}

func (o *Orgs) verifyDomain(ctx context.Context, in *VerifyDomainInput) (*OrgOutput, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	d, err := o.svc.VerifyDomain(ctx, uid, in.Slug, strings.ToLower(in.Domain))
	if err != nil {
		return nil, o.orgProblem(ctx, "verify organization domain", err)
	}
	return &OrgOutput{Body: toDetail(d)}, nil
}

func (o *Orgs) delete(ctx context.Context, in *OrgSlugInput) (*struct{}, error) {
	uid, err := signedInUser(ctx)
	if err != nil {
		return nil, err
	}
	if err := o.svc.Delete(ctx, uid, in.Slug); err != nil {
		return nil, o.orgProblem(ctx, "delete organization", err)
	}
	return nil, nil
}

func (o *Orgs) slugAvailable(ctx context.Context, in *SlugAvailableInput) (*SlugAvailableOutput, error) {
	p, ok := authn.FromContext(ctx)
	if !ok || p.Kind != authn.KindUser {
		return nil, identity.Err(identity.CodeUnauthenticated)
	}
	a, err := o.svc.Check(ctx, p.UserID, in.Slug)
	if err != nil {
		o.logger.ErrorContext(ctx, "check organization slug", "error", err)
		return nil, identity.Err(identity.CodeInternal)
	}
	out := &SlugAvailableOutput{}
	out.Body.Available = a.Available
	out.Body.Suggestions = a.Suggestions
	out.Body.Reason = a.Reason
	out.Body.SameDomain = a.SameDomain
	if d := a.YoursDeleted; d != nil {
		out.Body.YoursDeleted = &DeletedOrgInfo{Name: d.Name, DeletedAt: d.DeletedAt.UTC(), RestoreBefore: d.RestoreBefore.UTC()}
	}
	if out.Body.Suggestions == nil {
		out.Body.Suggestions = []string{}
	}
	return out, nil
}

package query

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/extlinks"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// External links: URLs people paste onto an Incident or an Issue. People with
// respond_incidents add and remove them; anyone who can read the project,
// the read key included, lists them. Adding or removing one on an Incident
// adds a Timeline entry.

// The link operations' paths.
const (
	IncidentLinksPath = IncidentPath + "/links"
	IncidentLinkPath  = IncidentLinksPath + "/{link}"
	IssueLinksPath    = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/issues/{issue}/links"
	IssueLinkPath     = IssueLinksPath + "/{link}"
)

// ExternalLink is a URL pasted onto an Incident or an Issue.
type ExternalLink struct {
	ID                string     `json:"id" format:"uuid"`
	Provider          string     `json:"provider" enum:"github,generic" doc:"github when the URL is a GitHub issue or pull request, otherwise generic."`
	ExternalID        string     `json:"external_id" doc:"owner/repo#number for a GitHub link; empty for a generic one."`
	URL               string     `json:"url"`
	Title             string     `json:"title" doc:"The title the person gave; may be empty."`
	RemoteState       *string    `json:"remote_state" required:"true" nullable:"true" doc:"Empty until automatic sync exists."`
	RemoteStateReason *string    `json:"remote_state_reason" required:"true" nullable:"true" doc:"Empty until automatic sync exists."`
	SyncState         *string    `json:"sync_state" required:"true" nullable:"true" doc:"Empty until automatic sync exists."`
	LastSyncedAt      *time.Time `json:"last_synced_at" required:"true" nullable:"true" doc:"Empty until automatic sync exists."`
	CreatedAt         time.Time  `json:"created_at"`
}

type linksOutput struct {
	Body struct {
		Links []ExternalLink `json:"links" doc:"Oldest first."`
	}
}

type addLinkBody struct {
	URL   string `json:"url" minLength:"1" maxLength:"2048" doc:"An absolute http or https URL."`
	Title string `json:"title,omitempty" maxLength:"200" doc:"Optional title."`
}

type addIncidentLinkInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    addLinkBody
}

type removeIncidentLinkInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Link    string `path:"link" format:"uuid" doc:"Link id."`
}

// IssueLinksInput is exported so Huma reads the fields of types embedding it.
type IssueLinksInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Issue   string `path:"issue" format:"uuid" doc:"Issue id."`
}

type addIssueLinkInput struct {
	IssueLinksInput
	Body addLinkBody
}

type removeIssueLinkInput struct {
	IssueLinksInput
	Link string `path:"link" format:"uuid" doc:"Link id."`
}

func registerExternalLinks(api huma.API, s *Service, guard *authz.Guard) {
	readers := []map[string][]string{{authn.SchemeSession: {}}, {SchemeReadKey: {}}}
	session := []map[string][]string{{authn.SchemeSession: {}}}
	read := huma.Middlewares{guard.RequireProject(api, authz.ProjectView)}
	respond := huma.Middlewares{guard.RequireProject(api, authz.ProjectRespondIncidents)}
	readOp := func(id, path, summary, desc string) huma.Operation {
		return identity.Operation(api, huma.Operation{
			OperationID: id, Method: http.MethodGet, Path: path, Summary: summary, Tags: []string{server.TagProjects},
			Description: desc + " Open to a session that can view the project or to the project's read key.",
			Security:    readers, Middlewares: read,
		}, identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable)
	}
	writeOp := func(id, method, path, summary, desc string) huma.Operation {
		return identity.Operation(api, huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary, Tags: []string{server.TagProjects},
			Description: desc + " Needs a user session with respond_incidents on the project (editors and above); 403 for viewers and 401 for the read key. Answers the target's links.",
			Security:    session, Middlewares: respond,
		}, identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable)
	}
	huma.Register(api, readOp("list-incident-links", IncidentLinksPath, "List an Incident's external links",
		"The URLs people linked to the Incident, oldest first."), s.listIncidentLinks)
	huma.Register(api, writeOp("add-incident-link", http.MethodPost, IncidentLinksPath, "Link a URL to an Incident",
		"Adds a GitHub issue or pull request, or any other http or https URL, with an optional title. A URL that is not an http or https URL answers 422. Adds a Timeline entry."), s.addIncidentLink)
	huma.Register(api, writeOp("remove-incident-link", http.MethodDelete, IncidentLinkPath, "Remove an Incident's external link",
		"Removes one link. A link the Incident does not have answers 404. Adds a Timeline entry."), s.removeIncidentLink)
	huma.Register(api, readOp("list-issue-links", IssueLinksPath, "List an Issue's external links",
		"The URLs people linked to the Issue, oldest first."), s.listIssueLinks)
	huma.Register(api, writeOp("add-issue-link", http.MethodPost, IssueLinksPath, "Link a URL to an Issue",
		"Adds a GitHub issue or pull request, or any other http or https URL, with an optional title. A URL that is not an http or https URL answers 422."), s.addIssueLink)
	huma.Register(api, writeOp("remove-issue-link", http.MethodDelete, IssueLinkPath, "Remove an Issue's external link",
		"Removes one link. A link the Issue does not have answers 404."), s.removeIssueLink)
}

func externalLink(l extlinks.Link) ExternalLink {
	return ExternalLink{
		ID: l.ID.String(), Provider: l.Provider, ExternalID: l.ExternalID, URL: l.URL, Title: l.Title,
		RemoteState: l.RemoteState, RemoteStateReason: l.RemoteStateReason, SyncState: l.SyncState,
		LastSyncedAt: utcPtr(l.LastSyncedAt), CreatedAt: l.CreatedAt,
	}
}

func linksBody(ls []extlinks.Link) linksOutput {
	var out linksOutput
	out.Body.Links = make([]ExternalLink, 0, len(ls))
	for _, l := range ls {
		out.Body.Links = append(out.Body.Links, externalLink(l))
	}
	return out
}

func incidentLinks(ctx context.Context, d db.DBTX, incident uuid.UUID) ([]ExternalLink, error) {
	ls, err := extlinks.List(ctx, d, extlinks.IncidentTarget(incident))
	if err != nil {
		return nil, internalError("list links", err)
	}
	return linksBody(ls).Body.Links, nil
}

// parseNewLink validates a link a person pasted.
func parseNewLink(b addLinkBody) (extlinks.Parsed, string, error) {
	p, err := extlinks.Parse(b.URL)
	if err != nil {
		return p, "", huma.Error422UnprocessableEntity("url must be an absolute http or https URL")
	}
	title := strings.TrimSpace(b.Title)
	if utf8.RuneCountInString(title) > extlinks.MaxTitle {
		return p, "", huma.Error422UnprocessableEntity("title is too long")
	}
	return p, title, nil
}

func linkChange(l extlinks.Link) incidents.LinkChange {
	return incidents.LinkChange{LinkID: l.ID, Provider: l.Provider, URL: l.URL, Title: l.Title}
}

func (s *Service) listIncidentLinks(ctx context.Context, in *incidentRefInput) (*linksOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	inc, err := q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: in.Ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	ls, err := extlinks.List(ctx, s.alerts.pool, extlinks.IncidentTarget(inc.ID))
	if err != nil {
		return nil, internalError("list links", err)
	}
	out := linksBody(ls)
	return &out, nil
}

// changeIncidentLinks runs a link change and its Timeline entry in one
// transaction and answers the Incident's links.
func (s *Service) changeIncidentLinks(ctx context.Context, ref int32,
	change func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error) (*linksOutput, error) {
	detail, err := s.respondToIncidentTx(ctx, ref, change)
	if err != nil {
		return nil, err
	}
	return &linksOutput{Body: struct {
		Links []ExternalLink `json:"links" doc:"Oldest first."`
	}{Links: detail.Body.Links}}, nil
}

func (s *Service) addIncidentLink(ctx context.Context, in *addIncidentLinkInput) (*linksOutput, error) {
	p, title, err := parseNewLink(in.Body)
	if err != nil {
		return nil, err
	}
	return s.changeIncidentLinks(ctx, in.Ref, func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error {
		l, err := extlinks.Add(ctx, tx, inc.ProjectID, extlinks.IncidentTarget(inc.ID), &by.UserID, p, title)
		if err != nil {
			return err
		}
		return incidents.LinkAdded(ctx, q, inc.ID, by, linkChange(l))
	})
}

func (s *Service) removeIncidentLink(ctx context.Context, in *removeIncidentLinkInput) (*linksOutput, error) {
	id, err := uuid.Parse(in.Link)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("link must be a UUID")
	}
	return s.changeIncidentLinks(ctx, in.Ref, func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error {
		l, err := extlinks.Remove(ctx, tx, extlinks.IncidentTarget(inc.ID), id)
		if errors.Is(err, extlinks.ErrNotFound) {
			return huma.Error404NotFound("link not found")
		}
		if err != nil {
			return err
		}
		return incidents.LinkRemoved(ctx, q, inc.ID, by, linkChange(l))
	})
}

// issueOfProject checks that the Issue belongs to the project in scope.
func (s *Service) issueOfProject(ctx context.Context, issue string) (db.DBTX, uuid.UUID, uuid.UUID, error) {
	t, ok := authz.TargetFromContext(ctx)
	if !ok {
		return nil, uuid.Nil, uuid.Nil, identity.Err(identity.CodeUnauthenticated)
	}
	pool, err := s.issuePool()
	if err != nil {
		return nil, uuid.Nil, uuid.Nil, err
	}
	id, err := uuid.Parse(issue)
	if err != nil {
		return nil, uuid.Nil, uuid.Nil, huma.Error422UnprocessableEntity("issue must be a UUID")
	}
	var found bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM issues WHERE id = $1 AND project_id = $2)`, id, t.ProjectID).Scan(&found); err != nil {
		return nil, uuid.Nil, uuid.Nil, internalError("get issue", err)
	}
	if !found {
		return nil, uuid.Nil, uuid.Nil, huma.Error404NotFound("issue not found")
	}
	return pool, t.ProjectID, id, nil
}

func (s *Service) listIssueLinks(ctx context.Context, in *IssueLinksInput) (*linksOutput, error) {
	pool, _, issue, err := s.issueOfProject(ctx, in.Issue)
	if err != nil {
		return nil, err
	}
	ls, err := extlinks.List(ctx, pool, extlinks.IssueTarget(issue))
	if err != nil {
		return nil, internalError("list links", err)
	}
	out := linksBody(ls)
	return &out, nil
}

func (s *Service) addIssueLink(ctx context.Context, in *addIssueLinkInput) (*linksOutput, error) {
	p, title, err := parseNewLink(in.Body)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	pool, project, issue, err := s.issueOfProject(ctx, in.Issue)
	if err != nil {
		return nil, err
	}
	if _, err := extlinks.Add(ctx, pool, project, extlinks.IssueTarget(issue), user, p, title); err != nil {
		return nil, internalError("add link", err)
	}
	return s.listIssueLinks(ctx, &in.IssueLinksInput)
}

func (s *Service) removeIssueLink(ctx context.Context, in *removeIssueLinkInput) (*linksOutput, error) {
	link, err := uuid.Parse(in.Link)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity("link must be a UUID")
	}
	pool, _, issue, err := s.issueOfProject(ctx, in.Issue)
	if err != nil {
		return nil, err
	}
	if _, err := extlinks.Remove(ctx, pool, extlinks.IssueTarget(issue), link); errors.Is(err, extlinks.ErrNotFound) {
		return nil, huma.Error404NotFound("link not found")
	} else if err != nil {
		return nil, internalError("remove link", err)
	}
	return s.listIssueLinks(ctx, &in.IssueLinksInput)
}

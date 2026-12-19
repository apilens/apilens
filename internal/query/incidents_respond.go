package query

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/alerts"
	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// Respond actions (ADR 0012): people with respond_incidents work an
// Incident. Every action answers the updated Incident and adds a Timeline
// entry naming who did it; no operation edits or deletes an entry.

// The respond operations' paths, under IncidentPath.
const (
	IncidentAcknowledgePath     = IncidentPath + "/acknowledge"
	IncidentResolvePath         = IncidentPath + "/resolve"
	IncidentReopenPath          = IncidentPath + "/reopen"
	IncidentResolveOnDeployPath = IncidentPath + "/resolve-on-deploy"
	IncidentQuietPath           = IncidentPath + "/quiet"
	IncidentAssigneePath        = IncidentPath + "/assignee"
	IncidentCommentsPath        = IncidentPath + "/comments"
	IncidentTitlePath           = IncidentPath + "/title"
	IncidentSeverityPath        = IncidentPath + "/severity"
	IncidentCausePath           = IncidentPath + "/cause"
	IncidentAssigneesPath       = IncidentsPath + "/assignees"
)

type assignInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    struct {
		UserID *string `json:"user_id" required:"true" nullable:"true" format:"uuid" doc:"A member of the project, or null to unassign."`
	}
}

type commentInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    struct {
		Body string `json:"body" minLength:"1" maxLength:"4000" doc:"The comment."`
	}
}

type severityInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    struct {
		Severity string `json:"severity" enum:"critical,high,medium,low" doc:"The new Severity."`
	}
}

type titleInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    struct {
		Title string `json:"title" minLength:"1" maxLength:"256" doc:"The new title; no generated title replaces it."`
	}
}

type causeInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Ref     int32  `path:"ref" minimum:"1" doc:"The Incident's number: 42 for INC-42."`
	Body    struct {
		IssueID string `json:"issue_id" format:"uuid" doc:"An Issue of one of the Incident's apps."`
	}
}

// IncidentAssignable is a project member an Incident can be assigned to.
type IncidentAssignable struct {
	UserID string `json:"user_id" format:"uuid"`
	Name   string `json:"name" doc:"The member's name, or their email when they have none."`
}

type assigneesOutput struct {
	Body struct {
		Members []IncidentAssignable `json:"members" doc:"Everyone who can view the project, by email."`
	}
}

// maxAssignees caps the assignee picker; ListProjectAccess pages by email.
const maxAssignees = 500

func registerIncidentResponse(api huma.API, s *Service, guard *authz.Guard) {
	respond := huma.Middlewares{guard.RequireProject(api, authz.ProjectRespondIncidents)}
	session := []map[string][]string{{authn.SchemeSession: {}}}
	codes := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeForbidden, identity.CodeNotFound, identity.CodeAuthzUnavailable}
	needs := " Needs a user session with respond_incidents on the project (editors and above); 403 for viewers and 401 for the read key."
	op := func(id, method, path, summary, desc string) huma.Operation {
		return identity.Operation(api, huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary, Tags: []string{server.TagProjects},
			Description: desc + needs, Security: session, Middlewares: respond,
		}, codes...)
	}
	huma.Register(api, op("acknowledge-incident", http.MethodPost, IncidentAcknowledgePath, "Acknowledge an Incident",
		"Marks an open Incident as seen. An Incident that is not open answers 409; an acknowledged Incident still resolves on its own."), s.acknowledgeIncident)
	huma.Register(api, op("resolve-incident", http.MethodPost, IncidentResolvePath, "Resolve an Incident",
		"Resolves an Incident by hand, even while an Alert still fires: it stays resolved and the Timeline names the Alerts still firing. A resolved Incident answers 409."), s.resolveIncident)
	huma.Register(api, op("reopen-incident", http.MethodPost, IncidentReopenPath, "Reopen an Incident",
		"Reopens a resolved Incident. An Incident that is not resolved answers 409."), s.reopenIncident)
	huma.Register(api, op("resolve-incident-on-deploy", http.MethodPost, IncidentResolveOnDeployPath, "Resolve an Incident when the next deploy lands",
		"Asks an unresolved Incident to resolve itself, within a minute, once the next deploy of one of its apps lands in its environment: a deploy whose time (reported, else first seen) is after this request. The Timeline entry resolved then names the deploy's release and commit and no person, and the Incident reopens as usual if the same cause fires again. Resolving or reopening by hand ends the request. A resolved Incident, or one that already asked, answers 409."), s.requestResolveOnDeploy)
	huma.Register(api, op("cancel-incident-resolve-on-deploy", http.MethodDelete, IncidentResolveOnDeployPath, "Cancel resolving an Incident on a deploy",
		"Withdraws the request to resolve when a deploy lands. A resolved Incident, or one that did not ask, answers 409."), s.cancelResolveOnDeploy)
	huma.Register(api, op("quiet-incident", http.MethodPost, IncidentQuietPath, "Mute an Incident until it gets worse",
		"Holds back the Incident's notifications until its Severity next rises, which ends it and is notified as usual: each notification held back is recorded as not_notified with the reason quiet. It holds while the Incident resolves and reopens on its own (flapping), so neither is notified; a person reopening it ends it. A resolved Incident, or one already quiet, answers 409."), s.quietIncident)
	huma.Register(api, op("unquiet-incident", http.MethodDelete, IncidentQuietPath, "Unmute an Incident",
		"Ends the quiet by hand; the Timeline names who did. A resolved Incident, or one that is not quiet, answers 409."), s.unquietIncident)
	huma.Register(api, op("assign-incident", http.MethodPut, IncidentAssigneePath, "Assign an Incident",
		"Assigns the Incident to one project member, or to nobody with a null user_id. A user who is not a member of the project answers 422."), s.assignIncident)
	huma.Register(api, op("comment-on-incident", http.MethodPost, IncidentCommentsPath, "Comment on an Incident",
		"Adds a comment to the Incident's Timeline. Comments cannot be edited or deleted."), s.commentOnIncident)
	huma.Register(api, op("edit-incident-title", http.MethodPut, IncidentTitlePath, "Edit an Incident's title",
		"Replaces the title; a title a person edited is never replaced by a generated one."), s.editIncidentTitle)
	huma.Register(api, op("set-incident-severity", http.MethodPut, IncidentSeverityPath, "Set an Incident's Severity",
		"Sets the Severity to any value, in any environment. From then on the Severity no longer changes on its own; the Timeline names who set it."), s.setIncidentSeverity)
	huma.Register(api, op("set-incident-cause", http.MethodPut, IncidentCausePath, "Set an Incident's Cause",
		"Makes an Issue of one of the Incident's apps its Cause. From then on no refresh replaces it; the Cause it replaced becomes a Related issue and the Timeline names who chose. An Issue that is not one of the Incident's apps answers 422."), s.setIncidentCause)
	huma.Register(api, op("list-incident-assignees", http.MethodGet, IncidentAssigneesPath, "List who an Incident can be assigned to",
		"The project's members, for the assignee picker."), s.listIncidentAssignees)
}

// actorOf is the signed-in person doing a respond action.
func (s *Service) actorOf(ctx context.Context, q *db.Queries) (incidents.Actor, error) {
	id, err := alertUser(ctx)
	if err != nil {
		return incidents.Actor{}, err
	}
	label, err := q.GetNotifyActor(ctx, *id)
	if err != nil {
		return incidents.Actor{}, internalError("get actor", err)
	}
	return incidents.Actor{UserID: *id, Label: label}, nil
}

// respondToIncident runs act and its Timeline entry in one transaction and
// answers the updated Incident.
func (s *Service) respondToIncident(ctx context.Context, ref int32,
	act func(q *db.Queries, inc db.Incident, by incidents.Actor) error) (*incidentOutput, error) {
	return s.respondToIncidentTx(ctx, ref, func(_ pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error {
		return act(q, inc, by)
	})
}

// respondToIncidentTx is respondToIncident for an action that also needs the
// transaction itself.
func (s *Service) respondToIncidentTx(ctx context.Context, ref int32,
	act func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error) (*incidentOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	by, err := s.actorOf(ctx, q)
	if err != nil {
		return nil, err
	}
	tx, err := s.alerts.pool.Begin(ctx)
	if err != nil {
		return nil, internalError("begin", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tq := q.WithTx(tx)
	inc, err := tq.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: ref})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, huma.Error404NotFound("incident not found")
	}
	if err != nil {
		return nil, internalError("get incident", err)
	}
	if err := act(tx, tq, inc, by); err != nil {
		switch {
		case errors.Is(err, incidents.ErrState):
			return nil, huma.Error409Conflict("the incident's state does not allow this")
		case errors.Is(err, incidents.ErrInvalid):
			return nil, huma.Error422UnprocessableEntity("invalid text")
		case errors.As(err, new(huma.StatusError)):
			return nil, err
		}
		return nil, internalError("respond to incident", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, internalError("commit", err)
	}
	inc, err = q.GetIncidentByRef(ctx, db.GetIncidentByRefParams{ProjectID: project, Ref: ref})
	if err != nil {
		return nil, internalError("get incident", err)
	}
	return incidentDetail(ctx, q, s.alerts.pool, project, inc)
}

func (s *Service) acknowledgeIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.Acknowledge(ctx, q, inc.ID, by)
		return err
	})
}

func (s *Service) resolveIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncidentTx(ctx, in.Ref, func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error {
		resolved, err := incidents.Resolve(ctx, q, inc.ID, by)
		if err != nil {
			return err
		}
		return s.notifyIncident(ctx, tx, alerts.IncidentChange{ID: inc.ID, Kind: alerts.NotifyResolved, At: *resolved.ResolvedAt})
	})
}

func (s *Service) reopenIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncidentTx(ctx, in.Ref, func(tx pgx.Tx, q *db.Queries, inc db.Incident, by incidents.Actor) error {
		if _, err := incidents.Reopen(ctx, q, inc.ID, by); err != nil {
			return err
		}
		return s.notifyIncident(ctx, tx, alerts.IncidentChange{ID: inc.ID, Kind: alerts.NotifyReopened, At: time.Now().UTC()})
	})
}

func (s *Service) requestResolveOnDeploy(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.RequestResolveOnDeploy(ctx, q, inc.ID, by)
		return err
	})
}

func (s *Service) quietIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.Quiet(ctx, q, inc.ID, by)
		return err
	})
}

func (s *Service) unquietIncident(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.Unquiet(ctx, q, inc.ID, by)
		return err
	})
}

func (s *Service) cancelResolveOnDeploy(ctx context.Context, in *incidentRefInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.CancelResolveOnDeploy(ctx, q, inc.ID, by)
		return err
	})
}

// notifyIncident enqueues the notification of a transition made by hand, in
// its transaction.
func (s *Service) notifyIncident(ctx context.Context, tx pgx.Tx, c alerts.IncidentChange) error {
	if s.alerts.jobs == nil {
		return nil
	}
	return alerts.NotifyIncidentChange(ctx, s.alerts.jobs, tx, c)
}

func (s *Service) commentOnIncident(ctx context.Context, in *commentInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		return incidents.Comment(ctx, q, inc.ID, by, in.Body.Body)
	})
}

func (s *Service) editIncidentTitle(ctx context.Context, in *titleInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		_, err := incidents.EditTitle(ctx, q, inc.ID, by, in.Body.Title)
		return err
	})
}

func (s *Service) setIncidentSeverity(ctx context.Context, in *severityInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		return incidents.SetSeverity(ctx, q, inc.ID, by, in.Body.Severity)
	})
}

func (s *Service) assignIncident(ctx context.Context, in *assignInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		var to *incidents.Actor
		if in.Body.UserID != nil {
			id, err := uuid.Parse(*in.Body.UserID)
			if err != nil {
				return huma.Error422UnprocessableEntity("user_id must be a user id")
			}
			rows, err := q.ListProjectAccess(ctx, db.ListProjectAccessParams{ProjectID: inc.ProjectID, UserID: &id, RowLimit: 1})
			if err != nil {
				return err
			}
			if len(rows) == 0 {
				return huma.Error422UnprocessableEntity("user_id must be a member of the project")
			}
			to = &incidents.Actor{UserID: id, Label: memberName(rows[0].Name, rows[0].Email)}
		}
		_, err := incidents.Assign(ctx, q, inc.ID, by, to)
		return err
	})
}

func (s *Service) setIncidentCause(ctx context.Context, in *causeInput) (*incidentOutput, error) {
	return s.respondToIncident(ctx, in.Ref, func(q *db.Queries, inc db.Incident, by incidents.Actor) error {
		id, err := uuid.Parse(in.Body.IssueID)
		if err != nil {
			return huma.Error422UnprocessableEntity("issue_id must be an Issue id")
		}
		issue, err := q.GetIssueForCause(ctx, db.GetIssueForCauseParams{ProjectID: inc.ProjectID, ID: id})
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !slices.Contains(inc.AppIds, issue.AppID) {
			return huma.Error422UnprocessableEntity("issue_id must be an Issue of one of the Incident's apps")
		}
		if err != nil {
			return err
		}
		// An Incident is a failure; a performance Issue (ADR 0018) explains none.
		if issue.Source == issues.SourcePerformance {
			return huma.Error422UnprocessableEntity("issue_id must be an exception or response Issue; a performance Issue cannot be an Incident's Cause")
		}
		_, err = incidents.ChooseCause(ctx, q, inc, by, incidents.ChosenCause{Fingerprint: issue.Fingerprint, Title: issue.Title})
		return err
	})
}

func (s *Service) listIncidentAssignees(ctx context.Context, _ *projectPathInput) (*assigneesOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListProjectAccess(ctx, db.ListProjectAccessParams{ProjectID: project, RowLimit: maxAssignees})
	if err != nil {
		return nil, internalError("list assignees", err)
	}
	out := &assigneesOutput{}
	out.Body.Members = make([]IncidentAssignable, 0, len(rows))
	for _, r := range rows {
		out.Body.Members = append(out.Body.Members, IncidentAssignable{UserID: r.UserID.String(), Name: memberName(r.Name, r.Email)})
	}
	return out, nil
}

// memberName is a member's name, or their email when they have none.
func memberName(name, email string) string {
	if name != "" {
		return name
	}
	return email
}

package incidents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// maxComment is the longest Timeline comment.
const maxComment = 4000

// The Timeline entries people write.
const (
	TimelineAcknowledged TimelineKind = "acknowledged"
	TimelineReopened     TimelineKind = "reopened"
	TimelineAssigned     TimelineKind = "assigned"
	TimelineCommented    TimelineKind = "commented"
	TimelineTitleEdited  TimelineKind = "title_edited"
	TimelineLinkAdded    TimelineKind = "link_added"
	TimelineLinkRemoved  TimelineKind = "link_removed"

	TimelineResolveOnDeploy          TimelineKind = "resolve_on_deploy"
	TimelineResolveOnDeployCancelled TimelineKind = "resolve_on_deploy_cancelled"

	// TimelineQuieted records that a person quieted the Incident's
	// notifications until it gets worse; TimelineQuietEnded that it ended: by
	// a person (naming them) or by a Severity rise (payload severity).
	TimelineQuieted    TimelineKind = "quieted"
	TimelineQuietEnded TimelineKind = "quiet_ended"
)

// ActorUser is a person working an Incident.
const ActorUser ActorKind = "user"

var (
	// ErrState is returned when the Incident is not in a state that allows
	// the action: acknowledging one that is not open, reopening one that is
	// not resolved, resolving one already resolved.
	ErrState = errors.New("incidents: the Incident's state does not allow this")
	// ErrInvalid is returned for a blank or too long comment or title.
	ErrInvalid = errors.New("incidents: invalid text")
)

// Actor is the person doing an action: their id and their name at the time.
type Actor struct {
	UserID uuid.UUID
	Label  string
}

// ResponseStore is the control-plane subset the respond actions use; a
// *db.Queries (or one bound to a transaction) satisfies it. Run the action
// and its Timeline entry in one transaction.
type ResponseStore interface {
	AcknowledgeIncident(ctx context.Context, id uuid.UUID) (db.Incident, error)
	ResolveIncident(ctx context.Context, arg db.ResolveIncidentParams) (db.Incident, error)
	ReopenIncident(ctx context.Context, id uuid.UUID) (db.Incident, error)
	RequestIncidentResolveOnDeploy(ctx context.Context, arg db.RequestIncidentResolveOnDeployParams) (db.Incident, error)
	CancelIncidentResolveOnDeploy(ctx context.Context, id uuid.UUID) (db.Incident, error)
	SetIncidentQuiet(ctx context.Context, arg db.SetIncidentQuietParams) (db.Incident, error)
	SetIncidentAssignee(ctx context.Context, arg db.SetIncidentAssigneeParams) (db.Incident, error)
	SetIncidentTitle(ctx context.Context, arg db.SetIncidentTitleParams) (db.Incident, error)
	SetGeneratedIncidentTitle(ctx context.Context, arg db.SetGeneratedIncidentTitleParams) (db.Incident, error)
	ListIncidentAlerts(ctx context.Context, incidentID *uuid.UUID) ([]db.ListIncidentAlertsRow, error)
	AddIncidentTimelineEntry(ctx context.Context, arg db.AddIncidentTimelineEntryParams) (db.IncidentTimeline, error)
}

func record(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, kind TimelineKind, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	user := by.UserID
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: time.Now().UTC(), Kind: string(kind), ActorKind: string(ActorUser),
		ActorUserID: &user, ActorLabel: by.Label, Payload: raw,
	}); err != nil {
		return fmt.Errorf("incidents: timeline: %w", err)
	}
	return nil
}

// stateError turns the no-row answer of a conditional update into ErrState.
func stateError(err error, what string) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrState
	}
	return fmt.Errorf("incidents: %s: %w", what, err)
}

// Acknowledge marks an open Incident as seen by a person.
func Acknowledge(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.AcknowledgeIncident(ctx, id)
	if err != nil {
		return db.Incident{}, stateError(err, "acknowledge")
	}
	return inc, record(ctx, s, id, by, TimelineAcknowledged, struct{}{})
}

type firingAlert struct {
	AlertID uuid.UUID `json:"alert_id"`
	Name    string    `json:"name"`
}

// firingAlerts lists the Alerts of the Incident that are still triggered.
func firingAlerts(ctx context.Context, s ResponseStore, id uuid.UUID) ([]firingAlert, error) {
	alerts, err := s.ListIncidentAlerts(ctx, &id)
	if err != nil {
		return nil, fmt.Errorf("incidents: list alerts: %w", err)
	}
	firing := []firingAlert{}
	for _, a := range alerts {
		if a.State == "triggered" {
			firing = append(firing, firingAlert{AlertID: a.ID, Name: a.SourceName})
		}
	}
	return firing, nil
}

// Resolve resolves an Incident by hand. Alerts still firing do not stop it:
// the Incident stays resolved and the Timeline entry names them.
func Resolve(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	firing, err := firingAlerts(ctx, s, id)
	if err != nil {
		return db.Incident{}, err
	}
	inc, err := s.ResolveIncident(ctx, db.ResolveIncidentParams{ID: id, ResolvedAt: time.Now().UTC()})
	if err != nil {
		return db.Incident{}, stateError(err, "resolve")
	}
	return inc, record(ctx, s, id, by, TimelineResolved, map[string]any{"firing_alerts": firing})
}

// Deploy is the deploy that resolved an Incident.
type Deploy struct {
	Release string `json:"release"`
	Commit  string `json:"commit"`
}

// ResolveOnDeploy resolves an Incident that asked to resolve when a deploy
// lands, at now. The Timeline entry names the deploy's release and commit and
// no person. It returns ErrState when the Incident was resolved meanwhile.
func ResolveOnDeploy(ctx context.Context, s ResponseStore, id uuid.UUID, d Deploy, now time.Time) (db.Incident, error) {
	firing, err := firingAlerts(ctx, s, id)
	if err != nil {
		return db.Incident{}, err
	}
	inc, err := s.ResolveIncident(ctx, db.ResolveIncidentParams{ID: id, ResolvedAt: now})
	if err != nil {
		return db.Incident{}, stateError(err, "resolve on deploy")
	}
	raw, err := json.Marshal(map[string]any{"release": d.Release, "commit": d.Commit, "firing_alerts": firing})
	if err != nil {
		return db.Incident{}, err
	}
	if _, err := s.AddIncidentTimelineEntry(ctx, db.AddIncidentTimelineEntryParams{
		IncidentID: id, At: now, Kind: string(TimelineResolved), ActorKind: string(ActorSystem), Payload: raw,
	}); err != nil {
		return db.Incident{}, fmt.Errorf("incidents: timeline: %w", err)
	}
	return inc, nil
}

// RequestResolveOnDeploy asks an unresolved Incident to resolve itself when
// the next deploy of its apps lands. It returns ErrState when the Incident
// is resolved or already asked.
func RequestResolveOnDeploy(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.RequestIncidentResolveOnDeploy(ctx, db.RequestIncidentResolveOnDeployParams{ID: id, Since: time.Now().UTC()})
	if err != nil {
		return db.Incident{}, stateError(err, "resolve on deploy")
	}
	return inc, record(ctx, s, id, by, TimelineResolveOnDeploy, struct{}{})
}

// CancelResolveOnDeploy withdraws the request. It returns ErrState when the
// Incident is resolved or nobody asked.
func CancelResolveOnDeploy(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.CancelIncidentResolveOnDeploy(ctx, id)
	if err != nil {
		return db.Incident{}, stateError(err, "cancel resolve on deploy")
	}
	return inc, record(ctx, s, id, by, TimelineResolveOnDeployCancelled, struct{}{})
}

// Reopen reopens a resolved Incident.
func Reopen(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.ReopenIncident(ctx, id)
	if err != nil {
		return db.Incident{}, stateError(err, "reopen")
	}
	return inc, record(ctx, s, id, by, TimelineReopened, struct{}{})
}

// Quiet quiets an unresolved Incident's notifications until its Severity
// rises. It returns ErrState when the Incident is resolved or already quiet.
// It holds while the Incident resolves and reopens on its own (flapping), so
// neither is notified; reopening it by hand ends it.
func Quiet(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.SetIncidentQuiet(ctx, db.SetIncidentQuietParams{ID: id, Quiet: true})
	if err != nil {
		return db.Incident{}, stateError(err, "quiet")
	}
	return inc, record(ctx, s, id, by, TimelineQuieted, struct{}{})
}

// Unquiet ends the quiet by hand. It returns ErrState when the Incident is
// resolved or not quiet.
func Unquiet(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor) (db.Incident, error) {
	inc, err := s.SetIncidentQuiet(ctx, db.SetIncidentQuietParams{ID: id, Quiet: false})
	if err != nil {
		return db.Incident{}, stateError(err, "unquiet")
	}
	return inc, record(ctx, s, id, by, TimelineQuietEnded, struct{}{})
}

type assignedPayload struct {
	Assignee *assignee `json:"assignee"`
}

type assignee struct {
	UserID uuid.UUID `json:"user_id"`
	Label  string    `json:"label"`
}

// Assign assigns the Incident to one person, or to nobody when to is nil.
// The caller has checked that to is a member of the project.
func Assign(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, to *Actor) (db.Incident, error) {
	arg := db.SetIncidentAssigneeParams{ID: id}
	var payload assignedPayload
	if to != nil {
		arg.AssigneeID = &to.UserID
		payload.Assignee = &assignee{UserID: to.UserID, Label: to.Label}
	}
	inc, err := s.SetIncidentAssignee(ctx, arg)
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: assign: %w", err)
	}
	return inc, record(ctx, s, id, by, TimelineAssigned, payload)
}

// Comment adds a person's note to the Timeline.
func Comment(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, body string) error {
	body = strings.TrimSpace(body)
	if body == "" || len([]rune(body)) > maxComment {
		return ErrInvalid
	}
	return record(ctx, s, id, by, TimelineCommented, map[string]string{"body": body})
}

// EditTitle replaces the title with a person's own, which no generated
// title replaces afterwards.
func EditTitle(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, title string) (db.Incident, error) {
	title = strings.TrimSpace(title)
	if title == "" || len([]rune(title)) > maxTitle {
		return db.Incident{}, ErrInvalid
	}
	inc, err := s.SetIncidentTitle(ctx, db.SetIncidentTitleParams{ID: id, Title: title})
	if err != nil {
		return db.Incident{}, fmt.Errorf("incidents: edit title: %w", err)
	}
	return inc, record(ctx, s, id, by, TimelineTitleEdited, map[string]string{"title": title})
}

// LinkChange is an external link added to or removed from an Incident.
type LinkChange struct {
	LinkID   uuid.UUID `json:"link_id"`
	Provider string    `json:"provider"`
	URL      string    `json:"url"`
	Title    string    `json:"title"`
}

// LinkAdded records that a person linked an external URL.
func LinkAdded(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, l LinkChange) error {
	return record(ctx, s, id, by, TimelineLinkAdded, l)
}

// LinkRemoved records that a person removed an external link.
func LinkRemoved(ctx context.Context, s ResponseStore, id uuid.UUID, by Actor, l LinkChange) error {
	return record(ctx, s, id, by, TimelineLinkRemoved, l)
}

// RegenerateTitle replaces a generated title; a title a person edited is
// left alone.
func RegenerateTitle(ctx context.Context, s ResponseStore, id uuid.UUID, title string) error {
	_, err := s.SetGeneratedIncidentTitle(ctx, db.SetGeneratedIncidentTitleParams{ID: id, Title: title})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("incidents: regenerate title: %w", err)
	}
	return nil
}

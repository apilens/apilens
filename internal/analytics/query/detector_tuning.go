package query

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts/detect"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// Detector tuning (Incidents ticket 19): per-app overrides, Exclusions and
// Mutes. Everyone who can view the project reads them in the Detectors
// list; changing any needs manage_alerts.

// The tuning operations' paths.
const (
	DetectorAppPath        = DetectorPath + "/apps/{app}"
	DetectorExclusionsPath = DetectorPath + "/exclusions"
	DetectorExclusionPath  = DetectorsPath + "/exclusions/{id}"
	MutesPath              = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/mutes"
	MutePath               = MutesPath + "/{id}"
)

// maxMute is the longest a Mute may last.
const maxMute = 90 * 24 * time.Hour

// DetectorAppOverride is an app's own setting of a Detector.
type DetectorAppOverride struct {
	AppID       string  `json:"app_id" format:"uuid"`
	App         string  `json:"app" doc:"The app's name."`
	Enabled     *bool   `json:"enabled" required:"true" nullable:"true" doc:"Null follows the project's setting."`
	Sensitivity *string `json:"sensitivity" required:"true" nullable:"true" enum:"low,medium,high" doc:"Null follows the project's setting."`
}

// DetectorExclusion keeps an app, an endpoint or a status code out of one Detector.
type DetectorExclusion struct {
	ID        string    `json:"id" format:"uuid"`
	Detector  string    `json:"detector" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release"`
	Kind      string    `json:"kind" enum:"app,endpoint,status_code"`
	AppID     *string   `json:"app_id" required:"true" nullable:"true" format:"uuid" doc:"The app: the one excluded for kind app, the only one an endpoint or status code is excluded in otherwise. Null for every app."`
	App       *string   `json:"app" required:"true" nullable:"true" doc:"The app's name."`
	Value     string    `json:"value" doc:"The endpoint ('GET /orders/{id}') or the status code; empty for an app."`
	CreatedAt time.Time `json:"created_at"`
}

// Mute silences a Detector or an Alert rule for a while.
type Mute struct {
	ID       string    `json:"id" format:"uuid"`
	Detector *string   `json:"detector" required:"true" nullable:"true" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release" doc:"The muted Detector; null for a rule's Mute."`
	RuleID   *string   `json:"rule_id" required:"true" nullable:"true" format:"uuid" doc:"The muted Alert rule; null for a Detector's Mute."`
	AppID    *string   `json:"app_id" required:"true" nullable:"true" format:"uuid" doc:"Narrows a Detector's Mute to one app."`
	App      *string   `json:"app" required:"true" nullable:"true"`
	Endpoint *string   `json:"endpoint" required:"true" nullable:"true" doc:"Narrows a Detector's Mute to one endpoint."`
	StartsAt time.Time `json:"starts_at"`
	EndsAt   time.Time `json:"ends_at"`
	Active   bool      `json:"active" doc:"Whether the Mute covers the present."`
}

func registerDetectorTuning(api huma.API, s *Service, guard *authz.Guard) {
	guarded := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable, identity.CodeForbidden}
	write := func(id, method, path, summary, description string, status int) huma.Operation {
		return identity.Operation(api, huma.Operation{
			OperationID: id, Method: method, Path: path, Summary: summary, Description: description + " Needs a user session with manage_alerts on the project; 403 for other members.",
			Tags: []string{server.TagProjects}, DefaultStatus: status,
			Security:    []map[string][]string{{authn.SchemeSession: {}}},
			Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectManageAlerts)},
		}, guarded...)
	}
	huma.Register(api, write("update-detector-app", http.MethodPut, DetectorAppPath, "Override a Detector for one app",
		"Sets the app's own on/off and Sensitivity of the Detector; they win over the project's. Null follows the project; both null removes the override.", 0), s.updateDetectorApp)
	huma.Register(api, write("create-detector-exclusion", http.MethodPost, DetectorExclusionsPath, "Exclude an app, endpoint or status code from a Detector",
		"Keeps the app, the endpoint ('METHOD /route') or the status code out of the Detector for good: its counts, including the app-level view, leave them out. Endpoint and status code Exclusions exist for Error burn and Client error burst; answers 409 when the Exclusion exists.", http.StatusCreated), s.createDetectorExclusion)
	huma.Register(api, write("delete-detector-exclusion", http.MethodDelete, DetectorExclusionPath, "Remove an Exclusion", "Lets the app, endpoint or status code count for the Detector again.", http.StatusNoContent), s.deleteDetectorExclusion)
	huma.Register(api, write("create-mute", http.MethodPost, MutesPath, "Mute a Detector or an Alert rule",
		"Silences a Detector (optionally narrowed to an app or an endpoint) or one Alert rule from starts_at (default now) until ends_at, or for duration_minutes. An Incident opened meanwhile is still recorded, labelled muted, with a Timeline entry and no notification.", http.StatusCreated), s.createMute)
	huma.Register(api, write("delete-mute", http.MethodDelete, MutePath, "Lift a Mute", "Ends the Mute now; Incidents it silenced stay muted.", http.StatusNoContent), s.deleteMute)
}

func detectorAppOverride(o db.DetectorAppSetting, app string) DetectorAppOverride {
	return DetectorAppOverride{AppID: o.AppID.String(), App: app, Enabled: o.Enabled, Sensitivity: o.Sensitivity}
}

func (s *Service) detectorApps(ctx context.Context, q *db.Queries, project uuid.UUID) (map[uuid.UUID]string, error) {
	rows, err := q.ListProjectApps(ctx, project)
	if err != nil {
		return nil, internalError("list apps", err)
	}
	out := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		out[r.ID] = r.Name
	}
	return out, nil
}

func appName(apps map[uuid.UUID]string, id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	if name, ok := apps[*id]; ok {
		return &name
	}
	return nil
}

func toDetectorExclusion(r db.DetectorExclusion, apps map[uuid.UUID]string) DetectorExclusion {
	return DetectorExclusion{
		ID: r.ID.String(), Detector: r.Detector, Kind: r.Kind, AppID: uuidPtr(r.AppID), App: appName(apps, r.AppID),
		Value: r.Value, CreatedAt: r.CreatedAt.UTC(),
	}
}

func (s *Service) detectorExclusions(ctx context.Context, q *db.Queries, project uuid.UUID, apps map[uuid.UUID]string) ([]DetectorExclusion, error) {
	rows, err := q.ListDetectorExclusions(ctx, project)
	if err != nil {
		return nil, internalError("list detector exclusions", err)
	}
	out := make([]DetectorExclusion, 0, len(rows))
	for _, r := range rows {
		out = append(out, toDetectorExclusion(r, apps))
	}
	return out, nil
}

func (s *Service) toMute(m db.Mute, apps map[uuid.UUID]string) Mute {
	return Mute{
		ID: m.ID.String(), Detector: m.Detector, RuleID: uuidPtr(m.RuleID), AppID: uuidPtr(m.AppID), App: appName(apps, m.AppID),
		Endpoint: m.Endpoint, StartsAt: m.StartsAt.UTC(), EndsAt: m.EndsAt.UTC(),
		Active: !m.StartsAt.After(s.now()) && m.EndsAt.After(s.now()),
	}
}

func (s *Service) mutes(ctx context.Context, q *db.Queries, project uuid.UUID, apps map[uuid.UUID]string) ([]Mute, error) {
	rows, err := q.ListMutes(ctx, db.ListMutesParams{ProjectID: project, At: s.now()})
	if err != nil {
		return nil, internalError("list mutes", err)
	}
	out := make([]Mute, 0, len(rows))
	for _, r := range rows {
		out = append(out, s.toMute(r, apps))
	}
	return out, nil
}

// ---------------------------------------------------------------- overrides

type updateDetectorAppInput struct {
	Project  string `path:"project" maxLength:"63" doc:"Project slug."`
	Detector string `path:"detector" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release"`
	App      string `path:"app" format:"uuid"`
	Body     struct {
		Enabled     *bool   `json:"enabled" required:"true" nullable:"true"`
		Sensitivity *string `json:"sensitivity" required:"true" nullable:"true" enum:"low,medium,high"`
	}
}

type detectorAppOutput struct{ Body DetectorAppOverride }

func (s *Service) updateDetectorApp(ctx context.Context, in *updateDetectorAppInput) (*detectorAppOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	appID, err := uuid.Parse(in.App)
	if err != nil {
		return nil, huma.Error404NotFound("app not found")
	}
	if err := s.checkRuleApp(ctx, project, appID); err != nil {
		return nil, err
	}
	apps, err := s.detectorApps(ctx, q, project)
	if err != nil {
		return nil, err
	}
	out := &detectorAppOutput{}
	err = audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		prev := map[string]any{"enabled": nil, "sensitivity": nil}
		rows, err := q.ListDetectorAppSettings(ctx, project)
		if err != nil {
			return nil, internalError("list detector app settings", err)
		}
		for _, r := range rows {
			if r.Detector == in.Detector && r.AppID == appID {
				prev = map[string]any{"enabled": r.Enabled, "sensitivity": r.Sensitivity}
			}
		}
		next := map[string]any{"enabled": in.Body.Enabled, "sensitivity": in.Body.Sensitivity}
		if in.Body.Enabled == nil && in.Body.Sensitivity == nil {
			if _, err := q.DeleteDetectorAppSetting(ctx, db.DeleteDetectorAppSettingParams{ProjectID: project, Detector: in.Detector, AppID: appID}); err != nil {
				return nil, internalError("delete detector app setting", err)
			}
			out.Body = DetectorAppOverride{AppID: appID.String(), App: apps[appID]}
		} else {
			row, err := q.UpsertDetectorAppSetting(ctx, db.UpsertDetectorAppSettingParams{
				ProjectID: project, Detector: in.Detector, AppID: appID, Enabled: in.Body.Enabled, Sensitivity: in.Body.Sensitivity, UpdatedBy: user,
			})
			if err != nil {
				return nil, internalError("update detector app setting", err)
			}
			out.Body = detectorAppOverride(row, apps[appID])
		}
		target := detectorTarget(detect.Key(in.Detector))
		target.Label += " (" + apps[appID] + ")"
		return &audit.Event{Kind: audit.DetectorSettingsUpdated, Target: target, Changes: audit.Diff(prev, next)}, nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// ---------------------------------------------------------------- exclusions

type createDetectorExclusionInput struct {
	Project  string `path:"project" maxLength:"63" doc:"Project slug."`
	Detector string `path:"detector" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release"`
	Body     struct {
		Kind  string  `json:"kind" enum:"app,endpoint,status_code"`
		AppID *string `json:"app_id,omitempty" format:"uuid" doc:"Required for kind app; narrows an endpoint or status code to one app."`
		Value string  `json:"value,omitempty" maxLength:"512" doc:"The endpoint ('GET /orders/{id}') or the status code (100 to 599); empty for an app."`
	}
}

type detectorExclusionOutput struct{ Body DetectorExclusion }

type idInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	ID      string `path:"id" format:"uuid"`
}

func exclusionValues(r db.DetectorExclusion) map[string]any {
	return map[string]any{"detector": r.Detector, "kind": r.Kind, "app_id": uuidPtr(r.AppID), "value": r.Value}
}

func (s *Service) createDetectorExclusion(ctx context.Context, in *createDetectorExclusionInput) (*detectorExclusionOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	b := in.Body
	var appID *uuid.UUID
	if b.AppID != nil {
		id, err := uuid.Parse(*b.AppID)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app_id is not an app of the project")
		}
		if err := s.checkRuleApp(ctx, project, id); err != nil {
			return nil, err
		}
		appID = &id
	}
	switch b.Kind {
	case "app":
		if appID == nil || b.Value != "" {
			return nil, huma.Error422UnprocessableEntity("an app Exclusion takes an app_id and no value")
		}
	case "endpoint", "status_code":
		latency := in.Detector == string(detect.LatencyRegression)
		if in.Detector != string(detect.ErrorBurn) && in.Detector != string(detect.ClientErrorBurst) && !(latency && b.Kind == "endpoint") {
			return nil, huma.Error422UnprocessableEntity("only Error burn and Client error burst judge status codes, and only they and Latency regression judge endpoints")
		}
		if b.Kind == "endpoint" {
			method, path, ok := strings.Cut(b.Value, " ")
			if !ok || method == "" || !strings.HasPrefix(path, "/") {
				return nil, huma.Error422UnprocessableEntity("an endpoint is 'METHOD /route', for example 'GET /orders/{id}'")
			}
		} else if code, err := strconv.Atoi(b.Value); err != nil || code < 100 || code > 599 {
			return nil, huma.Error422UnprocessableEntity("a status code is a number from 100 to 599")
		}
	}
	id, err := uuid.NewV7()
	if err != nil {
		return nil, internalError("exclusion id", err)
	}
	apps, err := s.detectorApps(ctx, q, project)
	if err != nil {
		return nil, err
	}
	var row db.DetectorExclusion
	if err := audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		row, err = q.CreateDetectorExclusion(ctx, db.CreateDetectorExclusionParams{
			ID: id, ProjectID: project, Detector: in.Detector, Kind: b.Kind, AppID: appID, Value: b.Value, CreatedBy: user,
		})
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "23505" {
			return nil, huma.Error409Conflict("the Exclusion exists")
		}
		if err != nil {
			return nil, internalError("create detector exclusion", err)
		}
		return &audit.Event{Kind: audit.DetectorExclusionCreated, Target: detectorTarget(detect.Key(row.Detector)), Changes: audit.Diff(nil, exclusionValues(row))}, nil
	}); err != nil {
		return nil, err
	}
	return &detectorExclusionOutput{Body: toDetectorExclusion(row, apps)}, nil
}

func (s *Service) deleteDetectorExclusion(ctx context.Context, in *idInput) (*struct{}, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := alertUser(ctx); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("exclusion not found")
	}
	return nil, audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		row, err := q.DeleteDetectorExclusion(ctx, db.DeleteDetectorExclusionParams{ProjectID: project, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("exclusion not found")
		}
		if err != nil {
			return nil, internalError("delete detector exclusion", err)
		}
		return &audit.Event{Kind: audit.DetectorExclusionDeleted, Target: detectorTarget(detect.Key(row.Detector)), Changes: audit.Diff(exclusionValues(row), nil)}, nil
	})
}

// ---------------------------------------------------------------- mutes

type createMuteInput struct {
	Project string `path:"project" maxLength:"63" doc:"Project slug."`
	Body    struct {
		Detector        *string    `json:"detector,omitempty" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release" doc:"The Detector to mute; give this or rule_id."`
		RuleID          *string    `json:"rule_id,omitempty" format:"uuid" doc:"The Alert rule to mute; give this or detector."`
		AppID           *string    `json:"app_id,omitempty" format:"uuid" doc:"Narrows a Detector's Mute to one app."`
		Endpoint        *string    `json:"endpoint,omitempty" maxLength:"512" doc:"Narrows a Detector's Mute to one endpoint ('GET /orders/{id}')."`
		StartsAt        *time.Time `json:"starts_at,omitempty" doc:"A maintenance window's start; default now."`
		EndsAt          *time.Time `json:"ends_at,omitempty" doc:"When the Mute ends; give this or duration_minutes."`
		DurationMinutes *int       `json:"duration_minutes,omitempty" minimum:"1" maximum:"129600" doc:"How long the Mute lasts from its start."`
	}
}

type muteOutput struct{ Body Mute }

func muteValues(m db.Mute) map[string]any {
	return map[string]any{
		"detector": m.Detector, "rule_id": uuidPtr(m.RuleID), "app_id": uuidPtr(m.AppID), "endpoint": m.Endpoint,
		"starts_at": m.StartsAt.UTC(), "ends_at": m.EndsAt.UTC(),
	}
}

func muteTarget(m db.Mute) audit.Target {
	if m.Detector != nil {
		return detectorTarget(detect.Key(*m.Detector))
	}
	return audit.Target{Type: "alert_rule", ID: uuidString(m.RuleID)}
}

func uuidString(id *uuid.UUID) string {
	if id == nil {
		return ""
	}
	return id.String()
}

func (s *Service) createMute(ctx context.Context, in *createMuteInput) (*muteOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	b := in.Body
	if (b.Detector == nil) == (b.RuleID == nil) {
		return nil, huma.Error422UnprocessableEntity("mute a Detector or an Alert rule: give detector or rule_id, not both")
	}
	params := db.CreateMuteParams{ProjectID: project, Detector: b.Detector, Endpoint: b.Endpoint, CreatedBy: user}
	if b.RuleID != nil {
		if b.AppID != nil || b.Endpoint != nil {
			return nil, huma.Error422UnprocessableEntity("a rule's Mute covers the whole rule: it takes no app_id or endpoint")
		}
		id, err := uuid.Parse(*b.RuleID)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("rule_id is not a rule of the project")
		}
		if _, err := q.GetAlertRule(ctx, db.GetAlertRuleParams{ProjectID: project, ID: id}); errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error422UnprocessableEntity("rule_id is not a rule of the project")
		} else if err != nil {
			return nil, internalError("get alert rule", err)
		}
		params.RuleID = &id
	}
	if b.AppID != nil {
		id, err := uuid.Parse(*b.AppID)
		if err != nil {
			return nil, huma.Error422UnprocessableEntity("app_id is not an app of the project")
		}
		if err := s.checkRuleApp(ctx, project, id); err != nil {
			return nil, err
		}
		params.AppID = &id
	}
	params.StartsAt = s.now().UTC()
	if b.StartsAt != nil {
		params.StartsAt = b.StartsAt.UTC()
	}
	switch {
	case (b.EndsAt == nil) == (b.DurationMinutes == nil):
		return nil, huma.Error422UnprocessableEntity("give ends_at or duration_minutes, not both")
	case b.EndsAt != nil:
		params.EndsAt = b.EndsAt.UTC()
	default:
		params.EndsAt = params.StartsAt.Add(time.Duration(*b.DurationMinutes) * time.Minute)
	}
	if !params.EndsAt.After(params.StartsAt) || params.EndsAt.Sub(params.StartsAt) > maxMute {
		return nil, huma.Error422UnprocessableEntity(fmt.Sprintf("a Mute lasts from a minute to %d days", int(maxMute/(24*time.Hour))))
	}
	if params.ID, err = uuid.NewV7(); err != nil {
		return nil, internalError("mute id", err)
	}
	apps, err := s.detectorApps(ctx, q, project)
	if err != nil {
		return nil, err
	}
	var row db.Mute
	if err := audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		row, err = q.CreateMute(ctx, params)
		if err != nil {
			return nil, internalError("create mute", err)
		}
		return &audit.Event{Kind: audit.MuteCreated, Target: muteTarget(row), Changes: audit.Diff(nil, muteValues(row))}, nil
	}); err != nil {
		return nil, err
	}
	return &muteOutput{Body: s.toMute(row, apps)}, nil
}

func (s *Service) deleteMute(ctx context.Context, in *idInput) (*struct{}, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := alertUser(ctx); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("mute not found")
	}
	return nil, audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		row, err := q.DeleteMute(ctx, db.DeleteMuteParams{ProjectID: project, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, huma.Error404NotFound("mute not found")
		}
		if err != nil {
			return nil, internalError("delete mute", err)
		}
		return &audit.Event{Kind: audit.MuteDeleted, Target: muteTarget(row), Changes: audit.Diff(muteValues(row), nil)}, nil
	})
}

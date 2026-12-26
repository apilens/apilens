package query

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/authz"
	"github.com/apilens/apilens/internal/controlplane/identity"
	"github.com/apilens/apilens/internal/controlplane/identity/audit"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/alerts/detect"
	"github.com/apilens/apilens/internal/platform/authn"
	"github.com/apilens/apilens/internal/platform/server"
)

// Detectors (ADR 0016): the built-in Alert sources. Everyone who can view the
// project reads their settings; changing them needs manage_alerts.

// The Detector operations' paths.
const (
	DetectorsPath = server.APIPrefix + "/projects/{" + authz.ParamProject + "}/detectors"
	DetectorPath  = DetectorsPath + "/{detector}"
)

// DetectorSetting is a Detector and its setting in a project.
type DetectorSetting struct {
	Key            string                `json:"key" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release"`
	Name           string                `json:"name"`
	Description    string                `json:"description"`
	Enabled        bool                  `json:"enabled" doc:"Detectors are on until a project turns them off."`
	Sensitivity    string                `json:"sensitivity" enum:"low,medium,high" doc:"How readily the Detector fires. Medium until changed; only the Detectors judged against a Baseline (has_sensitivity) use it."`
	HasSensitivity bool                  `json:"has_sensitivity" doc:"Whether Sensitivity changes what the Detector does."`
	Apps           []DetectorAppOverride `json:"apps" doc:"Per-app overrides of on/off and Sensitivity; they win over the project's setting."`
}

var detectorDescriptions = map[detect.Key]string{
	detect.ErrorBurn:         "Server failures (5xx) burning through a 99.5% success target, per app, environment and endpoint.",
	detect.ClientErrorBurst:  "A burst of client errors (4xx) well above an endpoint's normal rate, once its app has 24 hours of traffic to learn that rate from.",
	detect.LatencyRegression: "An endpoint's p95 latency holding at 2x its normal for 3 evaluations in a row, once its app has 24 hours of traffic to learn that from.",
	detect.NewIssue:          "A never-seen exception that reaches 5 occurrences or keeps occurring for 2 minutes.",
	detect.IssueEscalation:   "An Issue whose current hour exceeds its hourly limit, recomputed daily from the previous week.",
	detect.TrafficDrop:       "An endpoint or app whose requests fall far below their Baseline while at least 10 were expected, or an app that normally reports and sends nothing for 5 minutes. Held back while APILens's own ingest is degraded.",
	detect.ReleaseCheck:      "A release that, against the previous release of its app over the same number of requests, raised the 5xx rate by 1 point and doubled it, brought a new exception type with 10 or more events, or made an endpoint fail 5 points more.",
}

// DetectorApp is an app of the project.
type DetectorApp struct {
	ID   string `json:"id" format:"uuid"`
	Name string `json:"name"`
}

// LearningApp is an app environment still in its Learning period: the
// Detectors judged against a Baseline wait until it ends.
type LearningApp struct {
	App         string    `json:"app" doc:"The app's name."`
	Environment string    `json:"environment"`
	Until       time.Time `json:"until" doc:"When the Learning period ends."`
}

type detectorsOutput struct {
	Body struct {
		Detectors  []DetectorSetting   `json:"detectors"`
		Apps       []DetectorApp       `json:"apps" doc:"The project's apps: what an override, an Exclusion or a Mute can name."`
		Exclusions []DetectorExclusion `json:"exclusions" doc:"What the Detectors never count: apps, endpoints and status codes."`
		Mutes      []Mute              `json:"mutes" doc:"Mutes that have not ended, active or upcoming."`
		Learning   []LearningApp       `json:"learning" doc:"App environments in their Learning period (their first 24 hours of traffic), when only the fixed-threshold Detectors run."`
	}
}

type updateDetectorInput struct {
	Project  string `path:"project" maxLength:"63" doc:"Project slug."`
	Detector string `path:"detector" enum:"error_burn,client_error_burst,latency_regression,new_issue,issue_escalation,traffic_drop,release"`
	Body     struct {
		Enabled     *bool   `json:"enabled,omitempty" doc:"Omitted keeps the current setting."`
		Sensitivity *string `json:"sensitivity,omitempty" enum:"low,medium,high" doc:"Omitted keeps the current setting."`
	}
}

type detectorOutput struct{ Body DetectorSetting }

func registerDetectors(api huma.API, s *Service, guard *authz.Guard) {
	guarded := []identity.ErrCode{identity.CodeUnauthenticated, identity.CodeNotFound, identity.CodeAuthzUnavailable}
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "list-detectors", Method: http.MethodGet, Path: DetectorsPath, Summary: "List the Detectors of a project",
		Description: "The built-in Detectors with their on/off setting in the project. Open to a session that can view the project or to the project's read key.",
		Tags:        []string{server.TagProjects},
		Security:    []map[string][]string{{authn.SchemeSession: {}}, {SchemeReadKey: {}}},
		Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectView)},
	}, guarded...), s.listDetectors)
	huma.Register(api, identity.Operation(api, huma.Operation{
		OperationID: "update-detector", Method: http.MethodPut, Path: DetectorPath, Summary: "Turn a Detector on or off",
		Description: "Sets whether a Detector is evaluated for the project. Needs a user session with manage_alerts on the project (project admins, organization owners and admins); 403 for other members.",
		Tags:        []string{server.TagProjects},
		Security:    []map[string][]string{{authn.SchemeSession: {}}},
		Middlewares: huma.Middlewares{guard.RequireProject(api, authz.ProjectManageAlerts)},
	}, append([]identity.ErrCode{identity.CodeForbidden}, guarded...)...), s.updateDetector)
	registerDetectorTuning(api, s, guard)
}

func detectorSetting(key detect.Key, enabled bool, sensitivity string) DetectorSetting {
	return DetectorSetting{
		Key: string(key), Name: key.Name(), Description: detectorDescriptions[key], Enabled: enabled,
		Sensitivity: sensitivity, HasSensitivity: key.HasSensitivity(), Apps: []DetectorAppOverride{},
	}
}

func (s *Service) listDetectors(ctx context.Context, _ *projectPathInput) (*detectorsOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListDetectorSettings(ctx, project)
	if err != nil {
		return nil, internalError("list detector settings", err)
	}
	stored := map[string]db.DetectorSetting{}
	for _, r := range rows {
		stored[r.Detector] = r
	}
	apps, err := s.detectorApps(ctx, q, project)
	if err != nil {
		return nil, err
	}
	overrides, err := q.ListDetectorAppSettings(ctx, project)
	if err != nil {
		return nil, internalError("list detector app settings", err)
	}
	out := &detectorsOutput{}
	out.Body.Detectors = []DetectorSetting{}
	for _, key := range detectorKeys {
		row, set := stored[string(key)]
		d := detectorSetting(key, row.Enabled || !set, string(detect.Medium))
		if set {
			d.Sensitivity = row.Sensitivity
		}
		for _, o := range overrides {
			if o.Detector == string(key) {
				if name, ok := apps[o.AppID]; ok {
					d.Apps = append(d.Apps, detectorAppOverride(o, name))
				}
			}
		}
		out.Body.Detectors = append(out.Body.Detectors, d)
	}
	out.Body.Apps = make([]DetectorApp, 0, len(apps))
	for id, name := range apps {
		out.Body.Apps = append(out.Body.Apps, DetectorApp{ID: id.String(), Name: name})
	}
	sort.Slice(out.Body.Apps, func(i, j int) bool { return out.Body.Apps[i].Name < out.Body.Apps[j].Name })
	if out.Body.Exclusions, err = s.detectorExclusions(ctx, q, project, apps); err != nil {
		return nil, err
	}
	if out.Body.Mutes, err = s.mutes(ctx, q, project, apps); err != nil {
		return nil, err
	}
	if out.Body.Learning, err = s.learningApps(ctx, q, project); err != nil {
		return nil, err
	}
	return out, nil
}

var detectorKeys = []detect.Key{detect.ErrorBurn, detect.ClientErrorBurst, detect.LatencyRegression, detect.NewIssue, detect.IssueEscalation, detect.TrafficDrop, detect.ReleaseCheck}

// learningApps lists the project's app environments whose first traffic is
// less than detect.LearningPeriod old. Without ClickHouse none are known.
func (s *Service) learningApps(ctx context.Context, q *db.Queries, project uuid.UUID) ([]LearningApp, error) {
	out := []LearningApp{}
	if s.ch == nil {
		return out, nil
	}
	rows, err := s.ch.Query(ctx, `
SELECT app_id, environment, min(bucket) AS first_seen
FROM api_requests_1h
WHERE project_id = ?
GROUP BY app_id, environment
HAVING first_seen + toIntervalSecond(?) > ?
ORDER BY first_seen, app_id, environment`, project, int64(detect.LearningPeriod/time.Second), s.now().UTC())
	if err != nil {
		return nil, internalError("read learning apps", err)
	}
	defer func() { _ = rows.Close() }()
	type seen struct {
		app, env string
		first    time.Time
	}
	var found []seen
	for rows.Next() {
		var (
			app uuid.UUID
			c   seen
		)
		if err := rows.Scan(&app, &c.env, &c.first); err != nil {
			return nil, internalError("scan learning apps", err)
		}
		c.app = app.String()
		found = append(found, c)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("read learning apps", err)
	}
	if len(found) == 0 {
		return out, nil
	}
	apps, err := q.ListProjectApps(ctx, project)
	if err != nil {
		return nil, internalError("list apps", err)
	}
	names := make(map[string]string, len(apps))
	for _, a := range apps {
		names[a.ID.String()] = a.Name
	}
	for _, c := range found {
		if name, ok := names[c.app]; ok {
			out = append(out, LearningApp{App: name, Environment: c.env, Until: detect.LearningUntil(c.first)})
		}
	}
	return out, nil
}

func detectorTarget(key detect.Key) audit.Target {
	return audit.Target{Type: "detector", ID: string(key), Label: key.Name()}
}

func (s *Service) updateDetector(ctx context.Context, in *updateDetectorInput) (*detectorOutput, error) {
	q, project, err := s.alertScope(ctx)
	if err != nil {
		return nil, err
	}
	user, err := alertUser(ctx)
	if err != nil {
		return nil, err
	}
	var row db.DetectorSetting
	if err := audited(ctx, s, alertTarget(ctx), q, queries, func(q *db.Queries) (*audit.Event, error) {
		cur := db.DetectorSetting{Enabled: true, Sensitivity: string(detect.Medium)}
		stored, err := q.ListDetectorSettings(ctx, project)
		if err != nil {
			return nil, internalError("list detector settings", err)
		}
		for _, r := range stored {
			if r.Detector == in.Detector {
				cur = r
			}
		}
		next := cur
		if in.Body.Enabled != nil {
			next.Enabled = *in.Body.Enabled
		}
		if in.Body.Sensitivity != nil {
			next.Sensitivity = *in.Body.Sensitivity
		}
		row, err = q.UpsertDetectorSetting(ctx, db.UpsertDetectorSettingParams{
			ProjectID: project, Detector: in.Detector, Enabled: next.Enabled, Sensitivity: next.Sensitivity, UpdatedBy: user,
		})
		if err != nil {
			return nil, internalError("update detector setting", err)
		}
		return &audit.Event{
			Kind: audit.DetectorSettingsUpdated, Target: detectorTarget(detect.Key(in.Detector)),
			Changes: audit.Diff(detectorValues(cur.Enabled, cur.Sensitivity), detectorValues(row.Enabled, row.Sensitivity)),
		}, nil
	}); err != nil {
		return nil, err
	}
	return &detectorOutput{Body: detectorSetting(detect.Key(row.Detector), row.Enabled, row.Sensitivity)}, nil
}

func detectorValues(enabled bool, sensitivity string) map[string]any {
	return map[string]any{"enabled": enabled, "sensitivity": sensitivity}
}

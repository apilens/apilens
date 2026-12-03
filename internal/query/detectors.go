package query

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/alerts/detect"
	"github.com/apilens/apilens/internal/authz"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/identity"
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
	Key         string `json:"key" enum:"error_burn,new_issue,issue_escalation"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Enabled     bool   `json:"enabled" doc:"Detectors are on until a project turns them off."`
}

var detectorDescriptions = map[detect.Key]string{
	detect.ErrorBurn:       "Server failures (5xx) burning through a 99.5% success target, per app, environment and endpoint.",
	detect.NewIssue:        "A never-seen exception that reaches 5 occurrences or keeps occurring for 2 minutes.",
	detect.IssueEscalation: "An Issue whose current hour exceeds its hourly limit, recomputed daily from the previous week.",
}

type detectorsOutput struct {
	Body struct {
		Detectors []DetectorSetting `json:"detectors"`
	}
}

type updateDetectorInput struct {
	Project  string `path:"project" maxLength:"63" doc:"Project slug."`
	Detector string `path:"detector" enum:"error_burn,new_issue,issue_escalation"`
	Body     struct {
		Enabled bool `json:"enabled"`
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
}

func detectorSetting(key detect.Key, enabled bool) DetectorSetting {
	return DetectorSetting{Key: string(key), Name: key.Name(), Description: detectorDescriptions[key], Enabled: enabled}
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
	enabled := map[string]bool{}
	for _, r := range rows {
		enabled[r.Detector] = r.Enabled
	}
	out := &detectorsOutput{}
	out.Body.Detectors = []DetectorSetting{}
	for _, key := range []detect.Key{detect.ErrorBurn, detect.NewIssue, detect.IssueEscalation} {
		on, set := enabled[string(key)]
		out.Body.Detectors = append(out.Body.Detectors, detectorSetting(key, on || !set))
	}
	return out, nil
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
	row, err := q.UpsertDetectorSetting(ctx, db.UpsertDetectorSettingParams{
		ProjectID: project, Detector: in.Detector, Enabled: in.Body.Enabled, UpdatedBy: user,
	})
	if err != nil {
		return nil, internalError("update detector setting", err)
	}
	return &detectorOutput{Body: detectorSetting(detect.Key(row.Detector), row.Enabled)}, nil
}

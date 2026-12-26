package query

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/features/releases"
)

// The bad-release check's verdict on a release (ADR 0026): what the minute
// job (internal/features/releases, health.go) last decided in one environment, the
// signals that decided it, the comparison it read and the Incident it
// opened.

type releaseHealthInput struct {
	ProjectInput
	ID          string `path:"id" format:"uuid" doc:"Release id."`
	Environment string `query:"environment" maxLength:"64" doc:"The environment; empty: the one that saw the release last."`
}

// IncidentRef names an Incident.
type IncidentRef struct {
	ID        string `json:"id" format:"uuid"`
	Ref       int32  `json:"ref" doc:"The Incident's number in the project."`
	Reference string `json:"reference" doc:"INC-<ref>."`
}

// ReleaseHealth is the bad-release check's latest verdict on a release in
// one environment.
type ReleaseHealth struct {
	Environment string             `json:"environment" doc:"The environment judged; empty when the release was seen in none."`
	Verdict     string             `json:"verdict" enum:"unknown,healthy,watch,faulty" doc:"faulty: against the previous release over the same number of requests, the 5xx rate rose by at least 1 point and at least doubled, or a new exception type has at least 10 events, or an endpoint that served before fails (5xx) at least 5 points more. watch: p95 rose by at least 50% and 50 ms, without those. unknown: not checked yet, no previous release or too little traffic."`
	CheckedAt   *time.Time         `json:"checked_at" required:"true" nullable:"true" doc:"When the check last ran; null before the first."`
	Previous    *ReleaseRef        `json:"previous" required:"true" doc:"The release compared against: the latest adopted one before it, else the one right before it; null when there is none."`
	Reasons     []releases.Reason  `json:"reasons" doc:"The signals behind a faulty or watch verdict, the 5xx rate first, then new exceptions by events, then endpoints by how much worse."`
	Evidence    *releases.Evidence `json:"evidence" required:"true" doc:"Both sides of the comparison: windows and metrics, new exception types with their counts and the endpoints that got worse (at most 20 each). Null before the first check."`
	Incident    *IncidentRef       `json:"incident" required:"true" doc:"The Incident the check opened or joined when the release turned faulty there."`
}

type releaseHealthOutput struct{ Body ReleaseHealth }

func (s *Service) releaseHealth(ctx context.Context, in *releaseHealthInput) (*releaseHealthOutput, error) {
	rc, q, err := s.loadRelease(ctx, &releaseInput{ProjectInput: in.ProjectInput, ID: in.ID, Environment: in.Environment})
	if err != nil {
		return nil, err
	}
	out := &releaseHealthOutput{}
	b := &out.Body
	b.Verdict, b.Reasons = releases.HealthUnknown, []releases.Reason{}
	if rc.env == nil {
		return out, nil
	}
	b.Environment, b.Verdict, b.CheckedAt = rc.env.Name, rc.env.Health, rc.env.CheckedAt
	if rc.env.IncidentID != nil {
		link, err := linkOf(ctx, q, *rc.env.IncidentID)
		if err != nil {
			return nil, err
		}
		b.Incident = link
	}
	c, err := q.GetLatestReleaseHealthCheck(ctx, db.GetLatestReleaseHealthCheckParams{ReleaseID: rc.row.ID, Environment: rc.env.Name})
	if errors.Is(err, pgx.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return nil, internalError("release health", err)
	}
	if c.PreviousReleaseID != nil && c.PreviousVersion != nil {
		b.Previous = &ReleaseRef{ID: c.PreviousReleaseID.String(), Version: *c.PreviousVersion}
	}
	if err := json.Unmarshal(c.Reasons, &b.Reasons); err != nil {
		return nil, internalError("release health reasons", err)
	}
	var ev releases.Evidence
	if err := json.Unmarshal(c.Evidence, &ev); err != nil {
		return nil, internalError("release health evidence", err)
	}
	b.Evidence = &ev
	return out, nil
}

// linkOf names the Incident id (as a string, from a release environment).
func linkOf(ctx context.Context, q *db.Queries, id string) (*IncidentRef, error) {
	u, err := releaseUUID(id)
	if err != nil {
		return nil, err
	}
	l, err := q.GetIncidentLink(ctx, u)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, internalError("release incident", err)
	}
	return &IncidentRef{ID: l.ID.String(), Ref: l.Ref, Reference: incidents.Reference(l.Ref)}, nil
}

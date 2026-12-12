package incidents

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/apilens/apilens/internal/controlplane/store/db"
)

// The Diagnosis of an Incident (ADR 0018) answers three questions in order,
// each narrowing the next: the Origin, the Suspect deploy and the Code. Every
// answer is always present, as Found, Ruled out or Not known with its reason.

// DiagnosisState is how sure an answer is.
type DiagnosisState string

// The states of an answer.
const (
	DiagnosisFound    DiagnosisState = "found"
	DiagnosisRuledOut DiagnosisState = "ruled_out"
	DiagnosisNotKnown DiagnosisState = "not_known"
)

// SetupLink points a Not known answer at the setup that would answer it.
type SetupLink struct {
	Label string `json:"label"`
	Path  string `json:"path" doc:"A console path, relative to the project."`
}

// DiagnosisAnswer is one answer of the Diagnosis.
type DiagnosisAnswer struct {
	State   DiagnosisState     `json:"state" required:"true" enum:"found,ruled_out,not_known"`
	Reason  string             `json:"reason" required:"true" doc:"Why the answer is what it is, in a sentence."`
	Numbers map[string]float64 `json:"numbers" required:"true" doc:"The numbers behind the answer."`
	Setup   *SetupLink         `json:"setup,omitempty" doc:"The setup that would answer a Not known answer, when there is one."`
}

// Diagnosis is the three answers of an Incident, kept in its Evidence.
type Diagnosis struct {
	Origin        DiagnosisAnswer `json:"origin" required:"true" doc:"Where the failures start."`
	SuspectDeploy DiagnosisAnswer `json:"suspect_deploy" required:"true" doc:"The Deploy of the Origin that changed things."`
	Code          DiagnosisAnswer `json:"code" required:"true" doc:"The code the Origin fails in."`
}

// Lines says the Diagnosis in one line per answer, for the notifications: a
// Found answer as "Label: reason", a Ruled out one as "Label (ruled out):
// reason". A Not known answer has no line.
func (d *Diagnosis) Lines() []string {
	if d == nil {
		return nil
	}
	var lines []string
	for _, r := range []struct {
		label  string
		answer DiagnosisAnswer
	}{{"Likely origin", d.Origin}, {"Suspect deploy", d.SuspectDeploy}, {"Code", d.Code}} {
		switch r.answer.State {
		case DiagnosisFound:
			lines = append(lines, r.label+": "+r.answer.Reason)
		case DiagnosisRuledOut:
			lines = append(lines, r.label+" (ruled out): "+r.answer.Reason)
		}
	}
	return lines
}

func (d *Diagnosis) normalise() {
	for _, a := range []*DiagnosisAnswer{&d.Origin, &d.SuspectDeploy, &d.Code} {
		if a.Numbers == nil {
			a.Numbers = map[string]float64{}
		}
	}
}

// diagnose computes the Diagnosis of an Incident as the scope sees it.
func (c *Capturer) diagnose(ctx context.Context, inc dueEvidence, scope Scope, red redactors) (*Diagnosis, error) {
	failing, err := c.reader.failingRequests(ctx, scope)
	if err != nil {
		return nil, err
	}
	origin := DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no app", Numbers: map[string]float64{}}
	if len(inc.AppIDs) > 0 {
		var name string
		if err := c.pool.QueryRow(ctx, `SELECT name FROM apps WHERE id = $1`, inc.AppIDs[0]).Scan(&name); err != nil {
			return nil, fmt.Errorf("incidents: diagnosis app: %w", err)
		}
		origin = DiagnosisAnswer{State: DiagnosisFound, Reason: "Failures start in " + name, Numbers: map[string]float64{"failing_requests": float64(failing)}}
	}
	code, err := causeCode(ctx, c.pool, inc.ID, red)
	if err != nil {
		return nil, err
	}
	d := &Diagnosis{
		Origin:        origin,
		SuspectDeploy: DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "Deploys are not tracked yet"},
		Code:          code,
	}
	d.normalise()
	return d, nil
}

// causeCode answers the Code row from the Incident's Cause: its title and culprit.
func causeCode(ctx context.Context, q db.DBTX, id uuid.UUID, red redactors) (DiagnosisAnswer, error) {
	var app uuid.UUID
	var title, culprit string
	var share *float64
	err := q.QueryRow(ctx, `SELECT i.app_id, i.title, i.culprit, inc.cause_share
		FROM incidents inc
		JOIN issues i ON i.project_id = inc.project_id AND i.fingerprint = inc.cause_fingerprint AND i.app_id = ANY(inc.app_ids)
		WHERE inc.id = $1
		ORDER BY i.last_seen DESC, i.id LIMIT 1`, id).Scan(&app, &title, &culprit, &share)
	if errors.Is(err, pgx.ErrNoRows) {
		return DiagnosisAnswer{State: DiagnosisNotKnown, Reason: "The Incident has no Cause"}, nil
	}
	if err != nil {
		return DiagnosisAnswer{}, fmt.Errorf("incidents: diagnosis cause: %w", err)
	}
	text := red.forApp(app)
	reason := text.Text(title)
	if culprit != "" {
		reason += " at " + text.Text(culprit)
	}
	ans := DiagnosisAnswer{State: DiagnosisFound, Reason: reason}
	if share != nil {
		ans.Numbers = map[string]float64{"cause_share": *share}
	}
	return ans, nil
}

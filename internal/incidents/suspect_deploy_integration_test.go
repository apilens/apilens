//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
)

// suspectFixture is an Incident that started at f.started and has been
// captured 30 minutes in; the Deploys and traffic of each case are set up
// relative to the start.
type suspectFixture struct {
	*evidenceFixture
}

func newSuspectFixture(t *testing.T) *suspectFixture {
	t.Helper()
	f := &suspectFixture{evidenceFixture: newEvidenceFixture(t)}
	f.clock = f.started.Add(30 * time.Minute)
	return f
}

// deploy records a Deploy of the app, first seen at the given offset from the
// Incident's start, chained to the previous Deploy as the inference job does.
func (f *suspectFixture) deploy(t *testing.T, release string, offset time.Duration) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, previous_id)
		VALUES ($1, $2, 'production', $3, $4, $5, $5, 'inferred',
			(SELECT id FROM deploys WHERE app_id = $2 AND environment = 'production' ORDER BY first_seen DESC, id DESC LIMIT 1))`,
		f.seed.ProjectID, f.seed.AppID, release, "sha-"+release, f.started.Add(offset)); err != nil {
		t.Fatal(err)
	}
}

// traffic is requests to /pay served by a Release, failing of them with a 500,
// spread from the offset over the next minutes, each in its own trace and
// fingerprinted as ingest does.
func (f *suspectFixture) traffic(t *testing.T, release string, offset time.Duration, requests, failing int) {
	t.Helper()
	rows := make([]pipeline.RequestRow, 0, requests)
	for i := range requests {
		status := uint16(200)
		if i < failing {
			status = 500
		}
		r := f.request(f.started.Add(offset+time.Duration(i%20)*time.Second), "POST", "/pay", status, 20, "")
		r.Release, r.Commit = release, "sha-"+release
		r.TraceID, r.SpanID = strings.ReplaceAll(uuid.NewString(), "-", ""), fmt.Sprintf("%016x", i+1)
		rows = append(rows, r)
	}
	ingest.StampResponseFingerprints(rows)
	f.insert(t, rows...)
}

// incident traffic happens in the first minutes of the Incident.
const during = time.Minute

func (f *suspectFixture) diagnosis(t *testing.T) incidents.Diagnosis {
	t.Helper()
	d, _ := f.diagnose(t)
	return d
}

func (f *suspectFixture) diagnose(t *testing.T) (incidents.Diagnosis, uuid.UUID) {
	t.Helper()
	inc := f.openIncident(t, "", 0)
	f.capture(t)
	d := f.evidence(t, inc.ID, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis in the bundle")
	}
	return *d, inc.ID
}

func wantSuspect(t *testing.T, d incidents.Diagnosis, state incidents.DiagnosisState, reason string) {
	t.Helper()
	if d.SuspectDeploy.State != state || !strings.Contains(d.SuspectDeploy.Reason, reason) {
		t.Fatalf("suspect deploy = %+v, want %s mentioning %q", d.SuspectDeploy, state, reason)
	}
}

func candidate(t *testing.T, d incidents.Diagnosis, release string) incidents.DeployCandidate {
	t.Helper()
	for _, c := range d.Deploys {
		if c.Release == release {
			return c
		}
	}
	t.Fatalf("no candidate %s in %+v", release, d.Deploys)
	return incidents.DeployCandidate{}
}

// TestSuspectDeploy: one case per verdict of the rule.
func TestSuspectDeploy(t *testing.T) {
	t.Run("canary found side by side", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 100, 18)
		f.traffic(t, "v4", during, 200, 4)
		d, id := f.diagnose(t)
		wantSuspect(t, d, incidents.DiagnosisFound, "v5")
		c := candidate(t, d, "v5")
		if len(d.Deploys) != 1 || !c.Suspect || c.Basis != "side_by_side" || c.Commit != "sha-v5" || c.Previous != "v4" {
			t.Fatalf("deploys = %+v, want v5 as the Suspect, side by side", d.Deploys)
		}
		n := d.SuspectDeploy.Numbers
		if n["new_rate"] != 0.18 || n["previous_rate"] != 0.02 || n["new_requests"] != 100 || n["previous_requests"] != 200 {
			t.Fatalf("numbers = %v", n)
		}

		f.resolve(t, id)
		f.capture(t)
		frozen := f.evidence(t, id, 0)
		if !frozen.Frozen || len(frozen.Diagnosis.Deploys) != 1 || frozen.Diagnosis.Deploys[0].Numbers["new_rate"] != 0.18 {
			t.Fatalf("frozen Diagnosis = %+v, want the candidate's numbers", frozen.Diagnosis)
		}
	})

	t.Run("same rate is ruled out", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 100, 10)
		f.traffic(t, "v4", during, 200, 20)
		wantSuspect(t, f.diagnosis(t), incidents.DiagnosisRuledOut, "fails at the same rate")
	})

	t.Run("full cutover found by timing only", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v4", -60*time.Minute, 100, 2)
		f.traffic(t, "v5", during, 100, 40)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisFound, "v5")
		if c := candidate(t, d, "v5"); c.Basis != "timing" || c.Numbers["before_rate"] != 0.02 || c.Numbers["new_rate"] != 0.4 {
			t.Fatalf("candidate = %+v, want found by timing", c)
		}
	})

	t.Run("full cutover that ran healthy before the Incident is ruled out", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -40*time.Minute)
		f.traffic(t, "v4", -60*time.Minute, 100, 2)
		f.traffic(t, "v5", -30*time.Minute, 100, 2)
		f.traffic(t, "v5", during, 100, 40)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisRuledOut, "before the Incident started")
		if c := candidate(t, d, "v5"); c.Numbers["healthy_requests"] != 100 || c.Numbers["healthy_rate"] != 0.02 {
			t.Fatalf("candidate = %+v, want the healthy minutes counted", c)
		}
	})

	t.Run("too little traffic is not known", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 20, 10)
		wantSuspect(t, f.diagnosis(t), incidents.DiagnosisNotKnown, "traffic")
	})

	t.Run("side by side with a thin new release is not known", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 30, 3)
		f.traffic(t, "v4", during, 100, 10)
		wantSuspect(t, f.diagnosis(t), incidents.DiagnosisNotKnown, "traffic")
	})

	t.Run("full cutover that already failed before the deploy is ruled out", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v4", -60*time.Minute, 100, 40)
		f.traffic(t, "v5", during, 100, 40)
		wantSuspect(t, f.diagnosis(t), incidents.DiagnosisRuledOut, "already failed")
	})

	t.Run("a candidate not known with no Found is not known", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -20*time.Minute)
		f.deploy(t, "v6", -5*time.Minute)
		f.traffic(t, "v4", during, 100, 10)
		f.traffic(t, "v5", during, 100, 10)
		f.traffic(t, "v6", during, 20, 2)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisNotKnown, "traffic")
		if candidate(t, d, "v6").State != incidents.DiagnosisNotKnown || candidate(t, d, "v5").State != incidents.DiagnosisRuledOut {
			t.Fatalf("candidates = %+v", d.Deploys)
		}
	})

	t.Run("no deploy in the hour names the last one", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.traffic(t, "v4", during, 100, 40)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisRuledOut, "v4")
		if !strings.Contains(d.SuspectDeploy.Reason, "3h") {
			t.Fatalf("reason = %q, want the Deploy's age", d.SuspectDeploy.Reason)
		}
	})

	t.Run("no release is not known", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.traffic(t, "", during, 100, 40)
		wantSuspect(t, f.diagnosis(t), incidents.DiagnosisNotKnown, "doesn't report its Release")
	})

	t.Run("the first found wins and the others are also deployed", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.deploy(t, "v5", -20*time.Minute)
		f.deploy(t, "v6", -5*time.Minute)
		f.traffic(t, "v4", during, 100, 3)
		f.traffic(t, "v5", during, 100, 3)
		f.traffic(t, "v6", during, 100, 30)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisFound, "v6")
		if len(d.Deploys) != 2 || d.Deploys[0].Release != "v6" || !d.Deploys[0].Suspect || d.Deploys[1].Release != "v5" || d.Deploys[1].Suspect {
			t.Fatalf("deploys = %+v, want v6 the Suspect and v5 also deployed, newest first", d.Deploys)
		}
		if d.Deploys[1].Numbers == nil || fmt.Sprint(d.Deploys[1].Numbers["new_requests"]) != "100" {
			t.Fatalf("also deployed = %+v, want its comparison numbers", d.Deploys[1])
		}
	})
}

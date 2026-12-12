//go:build integration

package incidents_test

import (
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/incidents"
)

// rollback records a Rollback Deploy of the release at the offset from the
// Incident's start.
func (f *suspectFixture) rollback(t *testing.T, release string, offset time.Duration) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, rollback, previous_id)
		VALUES ($1, $2, 'production', $3, $4, $5, $5, 'inferred', true,
			(SELECT id FROM deploys WHERE app_id = $2 AND environment = 'production' ORDER BY first_seen DESC, id DESC LIMIT 1))`,
		f.seed.ProjectID, f.seed.AppID, release, "sha-"+release, f.started.Add(offset)); err != nil {
		t.Fatal(err)
	}
}

// TestSuspectDeployRollback: a Rollback after the Incident started shows on
// the Suspect deploy row only when failures stopped after it.
func TestSuspectDeployRollback(t *testing.T) {
	const rolledBackAt = 12 * time.Minute
	setup := func(t *testing.T, v5Failing int) *suspectFixture {
		f := newSuspectFixture(t)
		f.deploy(t, "v4", -3*time.Hour)
		f.traffic(t, "v4", -60*time.Minute, 100, 2)
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 100, v5Failing)
		f.rollback(t, "v4", rolledBackAt)
		return f
	}
	t.Run("failures stopped after the rollback", func(t *testing.T) {
		f := setup(t, 40)
		f.traffic(t, "v4", rolledBackAt+time.Minute, 100, 1)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisFound, "v5")
		wantSuspect(t, d, incidents.DiagnosisFound, "rolled back to v4 at "+f.started.Add(rolledBackAt).UTC().Format("15:04")+", failures stopped")
		if c := candidate(t, d, "v5"); c.RolledBack == nil || c.RolledBack.Release != "v4" {
			t.Fatalf("candidate = %+v, want the rollback to v4", c)
		}
	})

	t.Run("failures continuing after the rollback show no line", func(t *testing.T) {
		f := setup(t, 90)
		f.traffic(t, "v4", rolledBackAt+time.Minute, 100, 40)
		d := f.diagnosis(t)
		wantSuspect(t, d, incidents.DiagnosisFound, "v5")
		if strings.Contains(d.SuspectDeploy.Reason, "rolled back") || candidate(t, d, "v5").RolledBack != nil {
			t.Fatalf("suspect deploy = %+v, want no rollback line", d.SuspectDeploy)
		}
	})

	t.Run("no traffic after the rollback shows no line", func(t *testing.T) {
		f := setup(t, 40)
		d := f.diagnosis(t)
		if strings.Contains(d.SuspectDeploy.Reason, "rolled back") {
			t.Fatalf("suspect deploy = %+v, want no rollback line", d.SuspectDeploy)
		}
	})
}

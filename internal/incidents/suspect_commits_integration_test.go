//go:build integration

package incidents_test

import (
	"encoding/json"
	"strconv"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/suspects"
)

// setSuspects is the answer the Suspect commit job cached for (issue, deploy).
func (f *evidenceFixture) setSuspects(t *testing.T, issue, deploy any, r suspects.Result) {
	t.Helper()
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	f.exec(t, `UPDATE suspect_commits SET result = $3::jsonb, next_attempt_at = NULL WHERE issue_id = $1 AND deploy_id = $2`, issue, deploy, raw)
}

func (f *evidenceFixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, sql, args...); err != nil {
		t.Fatal(err)
	}
}

// TestCodeRowReadsSuspectCommitsFromTheCache: the Code row asks for the Suspect
// commits of its Cause at the Suspect deploy, shows them as pending until the
// job has answered, then as the job cached them; a path mapping gap turns the
// row into the setup gap; resolving freezes what was read.
func TestCodeRowReadsSuspectCommitsFromTheCache(t *testing.T) {
	f := newSuspectFixture(t)
	f.deploy(t, "v4", -3*time.Hour)
	f.deploy(t, "v5", -10*time.Minute)
	f.traffic(t, "v5", during, 100, 18)
	f.traffic(t, "v4", during, 200, 4)
	inc := f.openIncident(t, "", 0)
	issue := f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
	f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")

	code := f.codeRow(t, inc.ID)
	if code.Suspects == nil || code.Suspects.State != suspects.StatePending {
		t.Fatalf("suspects before the job = %+v, want pending", code.Suspects)
	}
	d := f.evidence(t, inc.ID, 0).Diagnosis
	deploy, err := strconv.ParseInt(d.Deploys[0].ID, 16, 64)
	if err != nil || !d.Deploys[0].Suspect {
		t.Fatalf("deploys = %+v", d.Deploys)
	}
	var due bool
	if err := f.pool.QueryRow(f.ctx, `SELECT next_attempt_at IS NOT NULL FROM suspect_commits WHERE issue_id = $1 AND deploy_id = $2`, issue, deploy).Scan(&due); err != nil || !due {
		t.Fatalf("the Suspect deploy's range was not requested: %v", err)
	}

	found := suspects.Result{
		State: suspects.StateFound, Partial: true, Checked: 250, Total: 300, Reason: "Only the latest 250 of 300 commits were checked", Untrusted: true,
		Commits: []suspects.Commit{{SHA: "aaaa0003", Message: "Reject empty tokens", Author: "Ada", Time: f.clock, File: "/app/billing/charge.py", Line: 42, Match: suspects.MatchLine}},
	}
	f.setSuspects(t, issue, deploy, found)
	code = f.codeRow(t, inc.ID)
	if s := code.Suspects; s == nil || s.State != suspects.StateFound || !s.Partial || len(s.Commits) != 1 || s.Commits[0].Match != suspects.MatchLine || s.Commits[0].SHA != "aaaa0003" {
		t.Fatalf("suspects after the job = %+v", code.Suspects)
	}
	if code.State != incidents.DiagnosisFound {
		t.Fatalf("code = %+v, want the frame still Found", code)
	}

	gap := suspects.NotKnown(suspects.ReasonPathMapping)
	gap.Gap, gap.Setup = suspects.GapPathMapping, &suspects.Setup{Label: "Set the path mapping", Path: "/apps"}
	f.setSuspects(t, issue, deploy, gap)
	code = f.codeRow(t, inc.ID)
	if code.State != incidents.DiagnosisNotKnown || code.Reason != suspects.ReasonPathMapping || code.Setup == nil || code.Setup.Path != "/apps" || code.Stack == nil {
		t.Fatalf("code with a wrong path mapping = %+v, want the setup gap with its stack", code)
	}

	f.setSuspects(t, issue, deploy, found)
	f.clock = f.clock.Add(6 * time.Minute)
	f.resolve(t, inc.ID)
	f.capture(t)
	f.setSuspects(t, issue, deploy, suspects.NotKnown("changed after the freeze"))
	if frozen := f.evidence(t, inc.ID, 0); !frozen.Frozen || frozen.Diagnosis.Code.Suspects.State != suspects.StateFound {
		t.Fatalf("frozen suspects = %+v, want what was read at the freeze", frozen.Diagnosis.Code.Suspects)
	}
}

// TestCodeRowSuspectCommitsWithoutASuspectDeploy: with no Suspect deploy the
// Cause's Suspect commits are Not known and say so; a Cause with no in-app
// frame says that.
func TestCodeRowSuspectCommitsWithoutASuspectDeploy(t *testing.T) {
	f := newSuspectFixture(t)
	f.deploy(t, "v5", -3*time.Hour)
	inc := f.openIncident(t, "", 0)
	f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
	f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")
	if s := f.codeRow(t, inc.ID).Suspects; s == nil || s.State != suspects.StateNotKnown || s.Reason != suspects.ReasonNoSuspect {
		t.Fatalf("suspects = %+v, want Not known: no Suspect deploy", s)
	}
}

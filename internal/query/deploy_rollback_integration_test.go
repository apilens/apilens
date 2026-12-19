//go:build integration

package query_test

import (
	"testing"
	"time"
)

func rollbacks(ds []inferredDeploy) []string {
	var out []string
	for _, d := range ds {
		if d.Rollback {
			out = append(out, d.Release)
		}
	}
	return out
}

func TestV4ThenV5ThenV4AgainAfterFifteenMinutesIsARollback(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(90), f.ago(80))
	f.requests(app, "v5", "c5", f.ago(70), f.ago(40))
	f.run()
	if got := rollbacks(f.changes(app)); len(got) != 0 {
		t.Fatalf("rollbacks before v4 returns = %v, want none", got)
	}

	f.advance(30 * time.Minute)
	f.requests(app, "v4", "c4", f.ago(5))
	f.requests(app, "v5", "c5", f.ago(6))
	f.run()

	got := f.changes(app)
	if len(got) != 3 || got[0].Release != "v4" || !got[0].Rollback || got[1].Release != "v5" || got[2].Release != "v4" || got[2].Rollback {
		t.Fatalf("deploys = %+v, want [v4 (rollback), v5, v4]", got)
	}
	if !got[0].DeployedAt.Equal(f.ago(5)) {
		t.Errorf("rollback deployed_at = %v, want its first request %v", got[0].DeployedAt, f.ago(5))
	}
	if got[0].PreviousID != got[1].ID {
		t.Errorf("rollback previous = %q, want v5 %q", got[0].PreviousID, got[1].ID)
	}

	f.advance(time.Minute)
	if again := f.changes(app); len(again) != 3 {
		t.Errorf("deploys after another run = %v, want the same three", releases(again))
	}
}

func TestRollbackIsFoundInOneBackfillRun(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(90), f.ago(80), f.ago(5))
	f.requests(app, "v5", "c5", f.ago(70), f.ago(40))
	f.run()
	got := f.changes(app)
	if r := rollbacks(got); len(r) != 1 || r[0] != "v4" {
		t.Fatalf("rollbacks = %v, want [v4]", r)
	}
	if !got[0].DeployedAt.Equal(f.ago(5)) {
		t.Errorf("rollback deployed_at = %v, want its first request %v", got[0].DeployedAt, f.ago(5))
	}
}

func TestV4InstanceLingeringThroughARollingV5DeployIsNotARollback(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(70), f.ago(62), f.ago(54), f.ago(46), f.ago(38), f.ago(30), f.ago(22), f.ago(15), f.ago(8))
	f.requests(app, "v5", "c5", f.ago(50), f.ago(40), f.ago(30), f.ago(20))
	f.run()

	got := f.changes(app)
	if len(got) != 2 || len(rollbacks(got)) != 0 {
		t.Errorf("deploys = %+v, want [v5 v4] and no rollback", got)
	}
}

func TestAReleaseAbsentForTenMinutesWithoutAReplacementIsNotARollback(t *testing.T) {
	f := newInferenceFixture(t)
	app := f.seed.AppID
	f.requests(app, "v4", "c4", f.ago(60), f.ago(30), f.ago(5))
	f.run()
	if got := f.changes(app); len(got) != 1 {
		t.Errorf("deploys = %v, want only v4", releases(got))
	}
}

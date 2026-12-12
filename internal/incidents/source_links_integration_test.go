//go:build integration

package incidents_test

import (
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/incidents"
)

func (f *evidenceFixture) setRepository(t *testing.T, project, app, from, to string) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `UPDATE projects SET repository_url = NULLIF($1, '') WHERE id = $2`, project, f.seed.ProjectID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, `UPDATE apps SET repository_url = NULLIF($1, ''), path_from = $3, path_to = $4 WHERE id = $2`, app, f.seed.AppID, from, to); err != nil {
		t.Fatal(err)
	}
}

// TestCodeRowLinksFramesAsCaptured: the Cause's in-app frames link to the file
// and line at the commit of the occurrence. The Evidence stores one link
// template for the stack, not a URL per frame, and keeps the repository and
// path mapping it was captured with after the app's settings change.
func TestCodeRowLinksFramesAsCaptured(t *testing.T) {
	f := newEvidenceFixture(t)
	f.setRepository(t, "https://github.com/acme/monorepo", "", "/app/", "services/billing/")
	inc := f.openIncident(t, "", 0)
	f.failingTraffic(t)
	issue := f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
	if _, err := f.pool.Exec(f.ctx, `UPDATE issues SET stack_commit = 'c0ffee' WHERE id = $1`, issue); err != nil {
		t.Fatal(err)
	}
	f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")

	code := f.codeRow(t, inc.ID)
	wantTemplate := "https://github.com/acme/monorepo|c0ffee|/app/|services/billing/"
	if l := code.Stack.Links; l == nil || strings.Join([]string{l.Repository, l.Commit, l.PathFrom, l.PathTo}, "|") != wantTemplate {
		t.Fatalf("links = %+v, want %s", code.Stack.Links, wantTemplate)
	}
	frames := f.evidence(t, inc.ID, 0).Diagnosis.Code.Stack.Stack.Exceptions[0].Frames
	if want := "https://github.com/acme/monorepo/blob/c0ffee/services/billing/billing/charge.py#L42"; frames[0].URL != want {
		t.Fatalf("in-app frame url = %q, want %q", frames[0].URL, want)
	}
	if frames[1].URL != "" {
		t.Fatalf("library frame url = %q, want none", frames[1].URL)
	}
	var stored string
	if err := f.pool.QueryRow(f.ctx, `SELECT bundle::text FROM incident_evidence WHERE incident_id = $1 ORDER BY version DESC LIMIT 1`, inc.ID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stored, "blob/c0ffee") {
		t.Fatalf("the stored Evidence holds a URL per frame: %s", stored)
	}

	// Settings change after the capture: the frozen Evidence keeps its links.
	f.resolve(t, inc.ID)
	f.capture(t)
	f.setRepository(t, "https://github.com/acme/monorepo", "https://gitlab.com/acme/billing", "", "")
	frozen := f.evidence(t, inc.ID, 0)
	if !frozen.Frozen || !strings.HasPrefix(frozen.Diagnosis.Code.Stack.Stack.Exceptions[0].Frames[0].URL, "https://github.com/acme/monorepo/blob/c0ffee/") {
		t.Fatalf("frozen frame url = %q", frozen.Diagnosis.Code.Stack.Stack.Exceptions[0].Frames[0].URL)
	}
}

// TestCodeRowHasNoLinkWithoutCommitOrRepository.
func TestCodeRowHasNoLinkWithoutCommitOrRepository(t *testing.T) {
	for name, tc := range map[string]struct{ repo, commit string }{
		"no repository": {"", "c0ffee"},
		"no commit":     {"https://github.com/acme/shop", ""},
	} {
		t.Run(name, func(t *testing.T) {
			f := newEvidenceFixture(t)
			f.setRepository(t, tc.repo, "", "", "")
			inc := f.openIncident(t, "", 0)
			f.failingTraffic(t)
			issue := f.stackIssue(t, "c0c0c0c0c0c0c0c0", pyCharge)
			if _, err := f.pool.Exec(f.ctx, `UPDATE issues SET stack_commit = $2 WHERE id = $1`, issue, tc.commit); err != nil {
				t.Fatal(err)
			}
			f.setCause(t, inc.ID, "c0c0c0c0c0c0c0c0")
			f.codeRow(t, inc.ID)
			frames := f.evidence(t, inc.ID, 0).Diagnosis.Code.Stack.Stack.Exceptions[0].Frames
			if frames[0].URL != "" {
				t.Fatalf("frame url = %q, want none", frames[0].URL)
			}
		})
	}
}

// TestSuspectDeployLinksToTheComparison: the Suspect deploy links to the
// compare view between the previous Deploy's commit and its own, for GitHub
// and GitLab only; the app's own repository wins over the project's.
func TestSuspectDeployLinksToTheComparison(t *testing.T) {
	for name, tc := range map[string]struct{ project, app, want string }{
		"github, inherited": {"https://github.com/acme/shop", "", "https://github.com/acme/shop/compare/sha-v4...sha-v5"},
		"gitlab, own":       {"https://github.com/acme/shop", "https://gitlab.com/acme/pay", "https://gitlab.com/acme/pay/-/compare/sha-v4...sha-v5"},
		"bitbucket":         {"https://bitbucket.org/acme/shop", "", ""},
		"no repository":     {"", "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			f := newSuspectFixture(t)
			f.setRepository(t, tc.project, tc.app, "", "")
			f.deploy(t, "v4", -3*time.Hour)
			f.deploy(t, "v5", -10*time.Minute)
			f.traffic(t, "v5", during, 100, 18)
			f.traffic(t, "v4", during, 200, 4)
			d := f.diagnosis(t)
			wantSuspect(t, d, incidents.DiagnosisFound, "v5")
			if got := candidate(t, d, "v5").CompareURL; got != tc.want {
				t.Fatalf("compare url = %q, want %q", got, tc.want)
			}
		})
	}

	t.Run("no previous deploy", func(t *testing.T) {
		f := newSuspectFixture(t)
		f.setRepository(t, "https://github.com/acme/shop", "", "", "")
		f.deploy(t, "v5", -10*time.Minute)
		f.traffic(t, "v5", during, 100, 40)
		if got := candidate(t, f.diagnosis(t), "v5").CompareURL; got != "" {
			t.Fatalf("compare url = %q, want none without a previous Deploy", got)
		}
	})
}

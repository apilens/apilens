//go:build integration

package query_test

import (
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestReleaseMarkers checks GET /api/v1/requests/releases: releases first
// seen inside the window (not one first seen before it), under the filters,
// placed at a deploy reported inside the window when there is one.
func TestReleaseMarkers(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	now := time.Now().UTC().Truncate(time.Second)
	type fx struct {
		release, env string
		ago          time.Duration
	}
	fixture := []fx{
		{"v1", "production", 3 * time.Hour}, // first seen before the 1h window
		{"v1", "production", 10 * time.Minute},
		{"v2", "production", 40 * time.Minute},
		{"v2", "production", 5 * time.Minute},
		{"4bf92f3", "staging", 20 * time.Minute},
		{"", "production", 15 * time.Minute},
	}
	var rows []pipeline.RequestRow
	for _, f := range fixture {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: f.env, Timestamp: now.Add(-f.ago),
			Method: "GET", Path: "/r", RawPath: "/r", StatusCode: 200, ResponseTimeMs: 10, Sampled: true, Release: f.release, Commit: "c-" + f.release,
		})
	}
	// Another project's release never shows.
	rows = append(rows, pipeline.RequestRow{ProjectID: theirs.ProjectID, AppID: theirs.AppID, Environment: "production", Timestamp: now.Add(-time.Minute),
		Method: "GET", Path: "/r", RawPath: "/r", StatusCode: 200, Sampled: true, Release: "theirs"})
	ins := pipeline.ClickHouseInserters(conn)
	if err := ins.Requests(ctx, rows); err != nil {
		t.Fatal(err)
	}
	deployedAt := now.Add(-45 * time.Minute)
	if err := ins.Deploys(ctx, []pipeline.DeployRow{
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Release: "v2", DeployedAt: deployedAt},
		// A deploy before the window does not move the marker.
		{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "staging", Release: "4bf92f3", DeployedAt: now.Add(-2 * time.Hour)},
	}); err != nil {
		t.Fatal(err)
	}

	type out struct {
		Releases []struct {
			Release    string     `json:"release"`
			Commit     string     `json:"commit"`
			FirstSeen  time.Time  `json:"first_seen"`
			DeployedAt *time.Time `json:"deployed_at"`
			At         time.Time  `json:"at"`
		} `json:"releases"`
	}
	names := func(o out) []string {
		s := []string{}
		for _, r := range o.Releases {
			s = append(s, r.Release)
		}
		return s
	}

	var all out
	if code := get(mine.ReadKey, "/api/v1/requests/releases?range=1h", &all); code != http.StatusOK {
		t.Fatalf("status %d", code)
	}
	if got, want := names(all), []string{"v2", "4bf92f3"}; !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}
	v2, sha := all.Releases[0], all.Releases[1]
	if !v2.FirstSeen.Equal(now.Add(-40*time.Minute)) || v2.DeployedAt == nil || !v2.DeployedAt.Equal(deployedAt) || !v2.At.Equal(deployedAt) || v2.Commit != "c-v2" {
		t.Errorf("v2: %+v", v2)
	}
	if sha.DeployedAt != nil || !sha.At.Equal(sha.FirstSeen) || !sha.FirstSeen.Equal(now.Add(-20*time.Minute)) {
		t.Errorf("sha: %+v", sha)
	}

	for q, want := range map[string][]string{
		"&env=staging": {"4bf92f3"},
		"&filter=" + url.QueryEscape("env:eq:production"):                         {"v2"},
		"&filter=" + url.QueryEscape("release:neq:v2"):                            {"4bf92f3"},
		"&from=" + url.QueryEscape(now.Add(-30*time.Minute).Format(time.RFC3339)): {"4bf92f3"},
	} {
		var o out
		if code := get(mine.ReadKey, "/api/v1/requests/releases?range=1h"+q, &o); code != http.StatusOK || !slices.Equal(names(o), want) {
			t.Errorf("%s: status %d, got %q, want %q", q, code, names(o), want)
		}
	}
	if code := get(mine.ReadKey, "/api/v1/requests/releases?range=1h&filter=bogus", nil); code != http.StatusUnprocessableEntity {
		t.Errorf("bad filter: status %d", code)
	}
}

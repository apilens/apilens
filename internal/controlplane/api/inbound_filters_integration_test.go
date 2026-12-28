//go:build integration

package api

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/controlplane/inboundfilters"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/testutil"
)

// fakeFilterCounter answers fixed rejected counts for any app it is asked
// about, and remembers the days asked.
type fakeFilterCounter struct {
	by   map[string]int64
	days int
	apps int
}

func (c *fakeFilterCounter) RejectedByReason(_ context.Context, appIDs []uuid.UUID, days []time.Time) (map[string]int64, error) {
	c.days, c.apps = len(days), len(appIDs)
	return c.by, nil
}

func TestInboundFilters(t *testing.T) {
	f := setupProjects(t)
	counter := &fakeFilterCounter{by: map[string]int64{
		inboundfilters.ReasonHealthCheck: 12400, inboundfilters.ReasonBot: 980, inboundfilters.ReasonPath: 30, inboundfilters.ReasonIP: 10, "invalid": 5,
	}}
	svc := inboundfilters.NewService(f.pool).WithCounter(counter, testutil.Logger(t))
	NewInboundFilters(svc, f.projectGuard(t), testutil.Logger(t)).Register(f.api)
	owner := f.user(t, "if-owner@example.com")
	member := f.user(t, "if-member@example.com")
	viewer := f.user(t, "if-viewer@example.com")
	stranger := f.user(t, "if-stranger@example.com")
	f.mustCreate(t, owner, "Acme", "acme")
	f.join(t, "acme", member, "member")
	f.join(t, "acme", viewer, "viewer")
	p := f.mustCreateProject(t, owner, "acme", "Shop", "shop")
	projectID := uuid.MustParse(p.ID)
	path := ProjectsPath + "/shop/inbound-filters"

	// Never saved: the defaults, no updated_at/by, the 7-day counts.
	resp := f.api.Get(path, as(viewer))
	if resp.Code != http.StatusOK {
		t.Fatalf("get: %d %s", resp.Code, resp.Body)
	}
	got := decode[InboundFilters](t, resp)
	if !got.HealthChecks || !got.Bots || got.Localhost || len(got.Paths) != 0 || len(got.IPs) != 0 || got.UpdatedAt != nil || got.UpdatedBy != nil {
		t.Fatalf("initial = %+v", got)
	}
	if fc := got.Filtered; fc == nil || fc.Days != 7 || fc.HealthChecks != 12400 || fc.Bots != 980 || fc.Localhost != 0 || fc.Paths != 30 || fc.IPs != 10 {
		t.Fatalf("filtered = %+v", got.Filtered)
	}
	if counter.days != 7 || counter.apps != 1 {
		t.Errorf("counter asked for %d days of %d apps, want 7 of 1 (the default app)", counter.days, counter.apps)
	}
	if !strings.Contains(resp.Body.String(), `"paths":[]`) || !strings.Contains(resp.Body.String(), `"updated_by":null`) {
		t.Errorf("body = %s", resp.Body)
	}

	// A member saves; entries are trimmed, deduplicated and IPs canonical.
	resp = f.api.Put(path, as(member), map[string]any{
		"health_checks": false, "bots": true, "localhost": true,
		"paths": []string{" /internal/* ", "/internal/*", "/metrics"},
		"ips":   []string{"10.0.0.1/8", "::ffff:203.0.113.9"},
	})
	if resp.Code != http.StatusOK {
		t.Fatalf("put: %d %s", resp.Code, resp.Body)
	}
	got = decode[InboundFilters](t, resp)
	if got.HealthChecks || !got.Bots || !got.Localhost || !slices.Equal(got.Paths, []string{"/internal/*", "/metrics"}) ||
		!slices.Equal(got.IPs, []string{"10.0.0.0/8", "203.0.113.9"}) || got.UpdatedAt == nil || got.UpdatedBy == nil || *got.UpdatedBy != member.String() {
		t.Fatalf("put = %+v", got)
	}
	if again := decode[InboundFilters](t, f.api.Get(path, as(owner))); !slices.Equal(again.Paths, got.Paths) || !again.UpdatedAt.Equal(*got.UpdatedAt) || again.Localhost != true {
		t.Fatalf("get after put = %+v", again)
	}
	if n := f.count(t, `SELECT count(*) FROM inbound_filters WHERE project_id = $1`, projectID); n != 1 {
		t.Fatalf("rows = %d, want 1", n)
	}

	// The edge resolver serves the saved filters.
	m, err := inboundfilters.NewResolver(db.New(f.pool), time.Minute).Matcher(f.ctx, projectID)
	if err != nil {
		t.Fatal(err)
	}
	for req, want := range map[inboundfilters.Request]string{
		{Path: "/health"}:                    "",
		{Path: "/x", IP: "127.0.0.1"}:        inboundfilters.ReasonLocalhost,
		{Path: "/internal/jobs"}:             inboundfilters.ReasonPath,
		{Path: "/x", IP: "10.9.9.9"}:         inboundfilters.ReasonIP,
		{Path: "/x", UserAgent: "bingbot/2"}: inboundfilters.ReasonBot,
	} {
		if got := m.Match(req); got != want {
			t.Errorf("Match(%+v) = %q, want %q", req, got, want)
		}
	}

	// Refusals, each naming the field and index.
	for name, c := range map[string]struct {
		body   map[string]any
		detail string
	}{
		"relative path": {map[string]any{"health_checks": true, "bots": true, "localhost": false, "paths": []string{"/ok", "internal"}}, "paths[1]: must start with /"},
		"bad ip":        {map[string]any{"health_checks": true, "bots": true, "localhost": false, "ips": []string{"10.0.0.300"}}, "ips[0]: not an IP address or CIDR range"},
	} {
		resp := f.api.Put(path, as(owner), c.body)
		expectProblem(t, name, resp, http.StatusBadRequest, "invalid_request")
		if !strings.Contains(resp.Body.String(), c.detail) {
			t.Errorf("%s: body = %s, want detail %q", name, resp.Body, c.detail)
		}
	}
	expectProblem(t, "viewer put", f.api.Put(path, as(viewer), map[string]any{"health_checks": true, "bots": true, "localhost": false}), http.StatusForbidden, "forbidden")
	expectProblem(t, "stranger get", f.api.Get(path, as(stranger)), http.StatusNotFound, "not_found")
	expectProblem(t, "unknown project", f.api.Get(ProjectsPath+"/nope/inbound-filters", as(owner)), http.StatusNotFound, "not_found")
	if resp := f.api.Get(path); resp.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous: %d", resp.Code)
	}

	// Without counters (no Valkey), filtered is null.
	plain, err := inboundfilters.NewService(f.pool).Get(f.ctx, projectID)
	if err != nil || plain.Filtered != nil {
		t.Fatalf("no counter: filtered = %+v, err %v", plain.Filtered, err)
	}
}

//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// TestRumOverview drives the Real users overview (ADR 0019) over:
//
//	one      a production session (weight 1) with one view of /, all five
//	         vitals and one error
//	sampled  a production session kept at a sample rate of 0.5 (weight 2):
//	         two views of /checkout, LCP re-sent with a new value under the
//	         same event id, INP, CLS and two errors
//	staging  a staging session with one view of /
//	old      a view 3 hours ago, outside a 1 hour window
//	theirs   another project's session, with a huge LCP and an error
func TestRumOverview(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	one, sampled, staging, old, other := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	n := 0
	event := func(session uuid.UUID, weight float64, typ string, at time.Time, view uuid.UUID, name string) pipeline.RumEventRow {
		n++
		return pipeline.RumEventRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at, Type: typ,
			EventID: fmt.Sprintf("e%d", n), SessionID: session, ViewID: view, ViewName: name, ViewPath: name, SamplingWeight: weight}
	}
	vital := func(session uuid.UUID, weight float64, at time.Time, view uuid.UUID, name, vital string, value float64) pipeline.RumEventRow {
		e := event(session, weight, "vital", at, view, name)
		e.VitalName, e.VitalValue = vital, value
		return e
	}
	insert := pipeline.ClickHouseInserters(conn).RumEvents

	v1, v2, v3, v4, v5, v6 := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	t1, t2, t3 := now.Add(-10*time.Minute), now.Add(-20*time.Minute), now.Add(-15*time.Minute)
	// The first copy of the LCP of v2: sent again below with the value that counts.
	lcp := vital(sampled, 2, t2.Add(time.Second), v2, "/checkout", "LCP", 9000)
	if err := insert(ctx, []pipeline.RumEventRow{lcp}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	lcp.VitalValue = 6000

	stagingView := event(staging, 1, "view", now.Add(-5*time.Minute), v4, "/")
	stagingView.Environment = "staging"
	theirView := event(other, 1, "view", t1, v6, "/")
	theirVital := vital(other, 1, t1, v6, "/", "LCP", 99999)
	theirError := event(other, 1, "error", t1, v6, "/")
	for _, e := range []*pipeline.RumEventRow{&theirView, &theirVital, &theirError} {
		e.ProjectID, e.AppID = theirs.ProjectID, theirs.AppID
	}
	events := []pipeline.RumEventRow{
		event(one, 1, "view", t1, v1, "/"),
		vital(one, 1, t1, v1, "/", "LCP", 2000),
		vital(one, 1, t1, v1, "/", "INP", 100),
		vital(one, 1, t1, v1, "/", "CLS", 0.05),
		vital(one, 1, t1, v1, "/", "FCP", 1000),
		vital(one, 1, t1, v1, "/", "TTFB", 300),
		event(one, 1, "error", t1, v1, "/"),
		event(sampled, 2, "view", t2, v2, "/checkout"),
		lcp,
		vital(sampled, 2, t2, v2, "/checkout", "INP", 600),
		event(sampled, 2, "error", t2, v2, "/checkout"),
		event(sampled, 2, "view", t3, v3, "/checkout"),
		vital(sampled, 2, t3, v3, "/checkout", "LCP", 5000),
		vital(sampled, 2, t3, v3, "/checkout", "CLS", 0.3),
		event(sampled, 2, "error", t3, v3, "/checkout"),
		// A call is neither a view nor an error.
		event(sampled, 2, "resource", t3, v3, "/checkout"),
		stagingView,
		event(old, 1, "view", now.Add(-3*time.Hour), v5, "/"),
		theirView, theirVital, theirError,
	}
	if err := insert(ctx, events); err != nil {
		t.Fatal(err)
	}

	type vitals struct {
		LCPMs  *float64 `json:"lcp_ms"`
		INPMs  *float64 `json:"inp_ms"`
		CLS    *float64 `json:"cls"`
		FCPMs  *float64 `json:"fcp_ms"`
		TTFBMs *float64 `json:"ttfb_ms"`
	}
	type page struct {
		Page   string `json:"page"`
		Views  uint64 `json:"views"`
		Errors uint64 `json:"errors"`
		Vitals vitals `json:"vitals"`
		Score  *int   `json:"score"`
		Worst  string `json:"worst"`
	}
	type overview struct {
		Range         string    `json:"range"`
		From          time.Time `json:"from"`
		To            time.Time `json:"to"`
		BucketSeconds int64     `json:"bucket_seconds"`
		Summary       struct {
			Sessions  uint64 `json:"sessions"`
			PageViews uint64 `json:"page_views"`
			Errors    uint64 `json:"errors"`
			Vitals    vitals `json:"vitals"`
			Score     *int   `json:"score"`
		} `json:"summary"`
		Points []struct {
			TS       time.Time `json:"ts"`
			Sessions uint64    `json:"sessions"`
		} `json:"points"`
		Pages []page `json:"pages"`
	}
	read := func(key, query string) overview {
		t.Helper()
		var o overview
		if code := get(key, "/api/v1/rum/overview?range=1h"+query, &o); code != http.StatusOK {
			t.Fatalf("%s = %d", query, code)
		}
		return o
	}
	is := func(v *float64, want float64) bool { return v != nil && *v == want }

	all := read(mine.ReadKey, "")
	s := all.Summary
	// Counts are extrapolated by the sampling weight: the sampled session counts twice, its
	// two views four times and its two errors four times.
	if s.Sessions != 4 || s.PageViews != 6 || s.Errors != 5 {
		t.Errorf("summary = %+v", s)
	}
	// p75 over the views (weighted): the re-sent LCP counts with its last value only.
	if v := s.Vitals; !is(v.LCPMs, 6000) || !is(v.INPMs, 600) || !is(v.CLS, 0.3) || !is(v.FCPMs, 1000) || !is(v.TTFBMs, 300) {
		t.Errorf("vitals = lcp %v inp %v cls %v fcp %v ttfb %v", v.LCPMs, v.INPMs, v.CLS, v.FCPMs, v.TTFBMs)
	}
	// LCP, INP and CLS are past their poor thresholds, FCP and TTFB are good.
	if s.Score == nil || *s.Score <= 10 || *s.Score >= 50 {
		t.Errorf("score = %v", s.Score)
	}
	if all.Range != "1h" || all.BucketSeconds != 60 || len(all.Points) != 60 || !all.To.After(now) {
		t.Errorf("window = %s %d s, %d points, to %s", all.Range, all.BucketSeconds, len(all.Points), all.To)
	}
	var sum uint64
	for _, p := range all.Points {
		sum += p.Sessions
	}
	if sum != 4 {
		t.Errorf("sessions over the points = %d, want 4", sum)
	}

	// The worst page first: /checkout's vitals are poor and it has the most views.
	if len(all.Pages) != 2 {
		t.Fatalf("pages = %+v", all.Pages)
	}
	c, home := all.Pages[0], all.Pages[1]
	if c.Page != "/checkout" || c.Views != 4 || c.Errors != 4 || !is(c.Vitals.LCPMs, 6000) || !is(c.Vitals.INPMs, 600) || !is(c.Vitals.CLS, 0.3) ||
		c.Vitals.FCPMs != nil || c.Score == nil || c.Worst == "" {
		t.Errorf("checkout = %+v", c)
	}
	if home.Page != "/" || home.Views != 2 || home.Errors != 1 || !is(home.Vitals.LCPMs, 2000) || home.Score == nil || *home.Score < 90 {
		t.Errorf("home = %+v", home)
	}

	staged := read(mine.ReadKey, "&env=staging")
	if staged.Summary.Sessions != 1 || staged.Summary.PageViews != 1 || staged.Summary.Errors != 0 || staged.Summary.Score != nil ||
		staged.Summary.Vitals.LCPMs != nil || len(staged.Pages) != 1 || staged.Pages[0].Page != "/" || staged.Pages[0].Score != nil {
		t.Errorf("staging = %+v", staged)
	}
	if got := read(mine.ReadKey, "&app="+mine.AppID.String()); got.Summary.Sessions != 4 {
		t.Errorf("my app = %+v", got.Summary)
	}
	// Another project's app matches nothing.
	if got := read(mine.ReadKey, "&app="+theirs.AppID.String()); got.Summary.Sessions != 0 || got.Summary.PageViews != 0 || len(got.Pages) != 0 || got.Summary.Score != nil {
		t.Errorf("their app = %+v", got)
	}
	var day overview
	if code := get(mine.ReadKey, "/api/v1/rum/overview?range=24h", &day); code != http.StatusOK || day.Summary.Sessions != 5 || day.Summary.PageViews != 7 {
		t.Errorf("24h = %d %+v", code, day.Summary)
	}

	// Their project sees its own session only, and never ours.
	mineSeen := read(theirs.ReadKey, "")
	if mineSeen.Summary.Sessions != 1 || mineSeen.Summary.PageViews != 1 || mineSeen.Summary.Errors != 1 || !is(mineSeen.Summary.Vitals.LCPMs, 99999) ||
		len(mineSeen.Pages) != 1 || mineSeen.Pages[0].Views != 1 {
		t.Errorf("theirs = %+v", mineSeen)
	}

	for path, want := range map[string]int{
		"/api/v1/rum/overview?range=nope":     http.StatusUnprocessableEntity,
		"/api/v1/rum/overview?range=1h&app=x": http.StatusUnprocessableEntity,
		"/api/v1/rum/overview?from=x&to=y":    http.StatusUnprocessableEntity,
		"/api/v1/rum/overview?range=1h&env=x": http.StatusOK,
		"/api/v1/rum/overview?range=7d":       http.StatusOK,
	} {
		if code := get(mine.ReadKey, path, nil); code != want {
			t.Errorf("%s = %d, want %d", path, code, want)
		}
	}
	if code := get("", "/api/v1/rum/overview?range=1h", nil); code != http.StatusUnauthorized {
		t.Errorf("no key = %d", code)
	}
}

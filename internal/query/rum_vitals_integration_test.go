//go:build integration

package query_test

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/pipeline"
)

// TestRumVitals drives GET /api/v1/rum/vitals over one hand-computable set
// of browser events (ADR 0019):
//
//	/orders/{id}  5 page views in 2 sessions, LCP 1000..5000 ms (one sent
//	              twice: 9000 first, then 5000), CLS 0.05, 0.05, 0.3, 2 errors
//	/             1 page view in production (LCP 4500, TTFB 100), 1 in staging
//	/sampled      3 page views of one session sampled at 1 in 4
func TestRumVitals(t *testing.T) {
	ctx, conn, mine, theirs, get := endpointRequestsEnv(t)
	at := time.Now().UTC().Add(-20 * time.Minute).Truncate(time.Millisecond)
	n := 0
	event := func(typ, view string, session, viewID uuid.UUID) pipeline.RumEventRow {
		n++
		return pipeline.RumEventRow{ProjectID: mine.ProjectID, AppID: mine.AppID, Environment: "production", Timestamp: at,
			Type: typ, EventID: fmt.Sprintf("e%d", n), SessionID: session, ViewID: viewID, ViewName: view, ViewPath: view, SamplingWeight: 1}
	}
	vital := func(view string, session, viewID uuid.UUID, name string, value float64) pipeline.RumEventRow {
		e := event("vital", view, session, viewID)
		e.EventID, e.VitalName, e.VitalValue = name+"-"+viewID.String(), name, value
		return e
	}
	s1, s2, s3 := uuid.New(), uuid.New(), uuid.New()
	var first, second []pipeline.RumEventRow
	for i := range 5 {
		session, id := s1, uuid.New()
		if i >= 3 {
			session = s2
		}
		first = append(first, event("view", "/orders/{id}", session, id))
		lcp := float64(1000 * (i + 1))
		if i == 4 {
			// The browser reports a vital again when it changes: the later row wins.
			first = append(first, vital("/orders/{id}", session, id, "LCP", 9000))
			second = append(second, vital("/orders/{id}", session, id, "LCP", lcp))
		} else {
			first = append(first, vital("/orders/{id}", session, id, "LCP", lcp))
		}
		if i < 3 {
			first = append(first, vital("/orders/{id}", session, id, "CLS", []float64{0.05, 0.05, 0.3}[i]))
		}
		if i < 2 {
			e := event("error", "/orders/{id}", session, id)
			e.ErrorType, e.Message = "TypeError", "x is undefined"
			first = append(first, e)
		}
	}
	home := uuid.New()
	first = append(first, event("view", "/", s1, home), vital("/", s1, home, "LCP", 4500), vital("/", s1, home, "TTFB", 100))
	staging := event("view", "/", s1, uuid.New())
	staging.Environment = "staging"
	first = append(first, staging)
	for range 3 {
		e := event("view", "/sampled", s3, uuid.New())
		e.SamplingWeight = 4
		first = append(first, e)
	}
	// A vital this build does not know is not listed.
	first = append(first, vital("/", s1, home, "XYZ", 1))
	// Another project's events, heavy enough to show in any number.
	for range 10 {
		id := uuid.New()
		e, v := event("view", "/secret", s3, id), vital("/secret", s3, id, "LCP", 50000)
		e.ProjectID, e.AppID, v.ProjectID, v.AppID = theirs.ProjectID, theirs.AppID, theirs.ProjectID, theirs.AppID
		first = append(first, e, v)
	}
	insert := pipeline.ClickHouseInserters(conn).RumEvents
	if err := insert(ctx, first); err != nil {
		t.Fatal(err)
	}
	// received_at is the insert time, to the millisecond: the second report must be later.
	time.Sleep(50 * time.Millisecond)
	if err := insert(ctx, second); err != nil {
		t.Fatal(err)
	}

	type stat struct {
		P75     float64 `json:"p75"`
		Samples uint64  `json:"samples"`
		Rating  string  `json:"rating"`
	}
	type row struct {
		ViewName string `json:"view_name"`
		Views    uint64 `json:"views"`
		Sessions uint64 `json:"sessions"`
		Errors   uint64 `json:"errors"`
		LCP      *stat  `json:"lcp"`
		INP      *stat  `json:"inp"`
		CLS      *stat  `json:"cls"`
		FCP      *stat  `json:"fcp"`
		TTFB     *stat  `json:"ttfb"`
	}
	type answer struct {
		Views []row `json:"views"`
		More  bool  `json:"more"`
	}
	read := func(key, query string) answer {
		t.Helper()
		var a answer
		if code := get(key, "/api/v1/rum/vitals?range=1h"+query, &a); code != http.StatusOK {
			t.Fatalf("%s = %d", query, code)
		}
		return a
	}
	names := func(a answer) string {
		s := ""
		for _, v := range a.Views {
			s += fmt.Sprintf("%s=%d,", v.ViewName, v.Views)
		}
		return s
	}
	is := func(got *stat, want stat) bool { return got != nil && *got == want }

	all := read(mine.ReadKey, "")
	// Most page views first; /sampled is 3 stored views standing for 12.
	if got := names(all); got != "/sampled=12,/orders/{id}=5,/=2," || all.More {
		t.Fatalf("all = %s more %v", got, all.More)
	}
	orders := all.Views[1]
	if orders.Sessions != 2 || orders.Errors != 2 {
		t.Errorf("orders counts = %+v", orders)
	}
	// 1000..5000: the 75th percentile is the fourth of five; 9000 was replaced.
	if !is(orders.LCP, stat{4000, 5, "needs_improvement"}) {
		t.Errorf("orders LCP = %+v", orders.LCP)
	}
	// 0.05, 0.05, 0.3: halfway between the second and the third.
	if !is(orders.CLS, stat{0.175, 3, "needs_improvement"}) {
		t.Errorf("orders CLS = %+v", orders.CLS)
	}
	if orders.INP != nil || orders.FCP != nil || orders.TTFB != nil {
		t.Errorf("orders has vitals nobody reported: %+v", orders)
	}
	home2 := all.Views[2]
	if !is(home2.LCP, stat{4500, 1, "poor"}) || !is(home2.TTFB, stat{100, 1, "good"}) || home2.Sessions != 1 {
		t.Errorf("home = %+v lcp %+v ttfb %+v", home2, home2.LCP, home2.TTFB)
	}
	if s := all.Views[0]; s.Sessions != 1 || s.LCP != nil {
		t.Errorf("sampled = %+v", s)
	}

	if got := names(read(mine.ReadKey, "&env=production")); got != "/sampled=12,/orders/{id}=5,/=1," {
		t.Errorf("production = %s", got)
	}
	if got := names(read(mine.ReadKey, "&env=staging")); got != "/=1," {
		t.Errorf("staging = %s", got)
	}
	if got := names(read(mine.ReadKey, "&app="+mine.AppID.String())); got != "/sampled=12,/orders/{id}=5,/=2," {
		t.Errorf("my app = %s", got)
	}
	if got := read(mine.ReadKey, "&app="+theirs.AppID.String()); len(got.Views) != 0 {
		t.Errorf("their app = %+v", got)
	}
	if got := read(mine.ReadKey, "&limit=2"); names(got) != "/sampled=12,/orders/{id}=5," || !got.More {
		t.Errorf("limit 2 = %s more %v", names(got), got.More)
	}
	// The other project reads only its own view.
	their := read(theirs.ReadKey, "")
	if names(their) != "/secret=10," || !is(their.Views[0].LCP, stat{50000, 10, "poor"}) {
		t.Errorf("theirs = %+v", their.Views)
	}
	if code := get(mine.ReadKey, "/api/v1/rum/vitals?range=nope", nil); code != http.StatusUnprocessableEntity {
		t.Errorf("bad range = %d", code)
	}
	if code := get(mine.ReadKey, "/api/v1/rum/vitals?range=1h&app=nope", nil); code != http.StatusUnprocessableEntity {
		t.Errorf("bad app = %d", code)
	}
	if code := get("", "/api/v1/rum/vitals?range=1h", nil); code != http.StatusUnauthorized {
		t.Errorf("no key = %d", code)
	}
}

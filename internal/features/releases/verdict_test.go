package releases

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/endpointdiff"
	"github.com/apilens/apilens/internal/controlplane/store/db"
)

func side(requests, server uint64, p95 float64) SideMetrics {
	return SideMetrics{Requests: requests, ServerErrors: server, P95Ms: p95}
}

func endpoint(path string, bReq, bSrv, aReq, aSrv uint64) endpointdiff.Endpoint {
	return endpointdiff.Endpoint{
		Method: "POST", Path: path, Change: endpointdiff.Compared,
		Before: endpointdiff.Stats{Requests: bReq, ServerErrors: bSrv},
		After:  endpointdiff.Stats{Requests: aReq, ServerErrors: aSrv},
	}
}

func TestJudge(t *testing.T) {
	cases := []struct {
		name    string
		c       Comparison
		verdict string
		kinds   []string
	}{
		{"no previous release", Comparison{Current: side(1000, 500, 10)}, HealthUnknown, nil},
		{"too little traffic now", Comparison{HasPrevious: true, Current: side(MinJudgedRequests-1, 40, 10), Previous: side(1000, 0, 10)}, HealthUnknown, nil},
		{"too little traffic before", Comparison{HasPrevious: true, Current: side(1000, 400, 10), Previous: side(MinJudgedRequests-1, 0, 10)}, HealthUnknown, nil},
		{"just enough traffic on both sides", Comparison{HasPrevious: true, Current: side(MinJudgedRequests, 0, 10), Previous: side(MinJudgedRequests, 0, 10)}, HealthHealthy, nil},
		{"flat", Comparison{HasPrevious: true, Current: side(1000, 1, 100), Previous: side(1000, 1, 100)}, HealthHealthy, nil},

		// 5xx: rises by at least 1 point and at least doubles.
		{"5xx 0.1% to 4.2%", Comparison{HasPrevious: true, Current: side(1000, 42, 10), Previous: side(1000, 1, 10)}, HealthFaulty, []string{ReasonServerErrors}},
		{"5xx up exactly 1 point and doubled", Comparison{HasPrevious: true, Current: side(1000, 20, 10), Previous: side(1000, 10, 10)}, HealthFaulty, []string{ReasonServerErrors}},
		{"5xx up 0.9 points", Comparison{HasPrevious: true, Current: side(1000, 9, 10), Previous: side(1000, 0, 10)}, HealthHealthy, nil},
		{"5xx up 1.5 points but not doubled", Comparison{HasPrevious: true, Current: side(1000, 45, 10), Previous: side(1000, 30, 10)}, HealthHealthy, nil},
		{"5xx from none to 1%", Comparison{HasPrevious: true, Current: side(1000, 10, 10), Previous: side(1000, 0, 10)}, HealthFaulty, []string{ReasonServerErrors}},

		// New exception types.
		{"new exception with 10 events", Comparison{HasPrevious: true, Current: side(1000, 0, 10), Previous: side(1000, 0, 10),
			Exceptions: []ExceptionCount{{Fingerprint: "aaaaaaaaaaaaaaaa", Title: "LockTimeoutError", After: NewExceptionMinEvents}}}, HealthFaulty, []string{ReasonNewException}},
		{"new exception with 9 events", Comparison{HasPrevious: true, Current: side(1000, 0, 10), Previous: side(1000, 0, 10),
			Exceptions: []ExceptionCount{{Fingerprint: "aaaaaaaaaaaaaaaa", After: NewExceptionMinEvents - 1}}}, HealthHealthy, nil},
		{"known exception that grew", Comparison{HasPrevious: true, Current: side(1000, 0, 10), Previous: side(1000, 0, 10),
			Exceptions: []ExceptionCount{{Fingerprint: "aaaaaaaaaaaaaaaa", Before: 1, After: 500}}}, HealthHealthy, nil},

		// Endpoints that served before and fail 5 points more.
		{"endpoint fails 6.7 points more", Comparison{HasPrevious: true, Current: side(10000, 70, 10), Previous: side(10000, 2, 10),
			Endpoints: []endpointdiff.Endpoint{endpoint("/checkout/confirm", 1000, 2, 1000, 69)}}, HealthFaulty, []string{ReasonEndpoint}},
		{"endpoint fails exactly 5 points more", Comparison{HasPrevious: true, Current: side(10000, 5, 10), Previous: side(10000, 0, 10),
			Endpoints: []endpointdiff.Endpoint{endpoint("/a", 100, 0, 100, 5)}}, HealthFaulty, []string{ReasonEndpoint}},
		{"endpoint fails 4 points more", Comparison{HasPrevious: true, Current: side(10000, 4, 10), Previous: side(10000, 0, 10),
			Endpoints: []endpointdiff.Endpoint{endpoint("/a", 100, 0, 100, 4)}}, HealthHealthy, nil},
		{"endpoint below its minimum requests", Comparison{HasPrevious: true, Current: side(10000, 20, 10), Previous: side(10000, 0, 10),
			Endpoints: []endpointdiff.Endpoint{endpoint("/a", EndpointMinRequests-1, 0, 100, 20)}}, HealthHealthy, nil},
		{"new endpoint failing is not judged", Comparison{HasPrevious: true, Current: side(10000, 50, 10), Previous: side(10000, 0, 10),
			Endpoints: []endpointdiff.Endpoint{{Method: "GET", Path: "/new", Change: endpointdiff.New, After: endpointdiff.Stats{Requests: 100, ServerErrors: 50}}}}, HealthHealthy, nil},

		// Latency: p95 up 50% and 50 ms, without the faulty signals.
		{"p95 100 to 150 ms", Comparison{HasPrevious: true, Current: side(1000, 0, 150), Previous: side(1000, 0, 100)}, HealthWatch, []string{ReasonLatency}},
		{"p95 100 to 149 ms", Comparison{HasPrevious: true, Current: side(1000, 0, 149), Previous: side(1000, 0, 100)}, HealthHealthy, nil},
		{"p95 doubled but only 40 ms", Comparison{HasPrevious: true, Current: side(1000, 0, 80), Previous: side(1000, 0, 40)}, HealthHealthy, nil},
		{"p95 up 60 ms but only 20%", Comparison{HasPrevious: true, Current: side(1000, 0, 360), Previous: side(1000, 0, 300)}, HealthHealthy, nil},
		{"slower and failing is faulty, not watch", Comparison{HasPrevious: true, Current: side(1000, 50, 400), Previous: side(1000, 0, 100)}, HealthFaulty, []string{ReasonServerErrors}},

		{"every faulty signal, in order", Comparison{HasPrevious: true, Current: side(10000, 300, 10), Previous: side(10000, 0, 10),
			Exceptions: []ExceptionCount{{Fingerprint: "bbbbbbbbbbbbbbbb", After: 12}, {Fingerprint: "aaaaaaaaaaaaaaaa", After: 300}},
			Endpoints:  []endpointdiff.Endpoint{endpoint("/small", 100, 0, 100, 6), endpoint("/big", 100, 0, 100, 90)}},
			HealthFaulty, []string{ReasonServerErrors, ReasonNewException, ReasonNewException, ReasonEndpoint, ReasonEndpoint}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			verdict, reasons := Judge(c.c)
			if verdict != c.verdict {
				t.Fatalf("verdict = %s, want %s (reasons %+v)", verdict, c.verdict, reasons)
			}
			if len(reasons) != len(c.kinds) {
				t.Fatalf("reasons = %+v, want kinds %v", reasons, c.kinds)
			}
			for i, k := range c.kinds {
				if reasons[i].Kind != k {
					t.Errorf("reason %d = %s, want %s", i, reasons[i].Kind, k)
				}
			}
		})
	}
}

func TestJudgeOrdersAndWordsReasons(t *testing.T) {
	_, reasons := Judge(Comparison{HasPrevious: true, Current: side(10000, 420, 10), Previous: side(10000, 10, 10),
		Exceptions: []ExceptionCount{{Fingerprint: "bbbbbbbbbbbbbbbb", Title: "Small", After: 12}, {Fingerprint: "aaaaaaaaaaaaaaaa", Title: "LockTimeoutError", After: 312}},
		Endpoints:  []endpointdiff.Endpoint{endpoint("/small", 100, 0, 100, 6), endpoint("/checkout/confirm", 1000, 2, 1000, 69)}})
	if r := reasons[0]; r.Text != "5xx rate 0.1% → 4.2%" || *r.Before != 0.001 || r.After != 0.042 || r.Unit != "rate" {
		t.Errorf("server errors = %+v", r)
	}
	if r := reasons[1]; r.Title != "LockTimeoutError" || r.After != 312 || r.Before != nil || r.Text != "New error LockTimeoutError" {
		t.Errorf("first new exception = %+v", r)
	}
	if r := reasons[3]; r.Endpoint != "POST /checkout/confirm" || r.Text != "POST /checkout/confirm failures" {
		t.Errorf("worst endpoint = %+v", r)
	}
}

func TestPreviousForHealthPrefersTheAdoptedRelease(t *testing.T) {
	t0 := time.Date(2026, 12, 14, 0, 0, 0, 0, time.UTC)
	adopted := t0
	row := func(v string, at time.Duration, adoptedAt *time.Time) db.ListReleasesForHealthRow {
		return db.ListReleasesForHealthRow{ID: uuid.New(), Version: v, FirstSeen: t0.Add(at), LastSeen: t0.Add(at), AdoptedAt: adoptedAt}
	}
	a, canary, cur := row("1.0.0", 0, &adopted), row("1.1.0-canary", time.Hour, nil), row("1.1.0", 2*time.Hour, nil)
	rows := []db.ListReleasesForHealthRow{cur, canary, a}
	if p, ok := PreviousForHealth(rows, cur.ID, OrderingTime); !ok || p.ID != a.ID {
		t.Errorf("previous = %s, want the adopted 1.0.0", p.Version)
	}
	// Without an adopted release before it, the one right before.
	rows[2].AdoptedAt = nil
	if p, ok := PreviousForHealth(rows, cur.ID, OrderingTime); !ok || p.ID != canary.ID {
		t.Errorf("previous = %s, want 1.1.0-canary", p.Version)
	}
	if _, ok := PreviousForHealth(rows, a.ID, OrderingTime); ok {
		t.Error("the first release has a previous one")
	}
}

func TestMinutesAfter(t *testing.T) {
	seen := time.Date(2026, 12, 14, 3, 0, 0, 0, time.UTC)
	deploy := seen.Add(2 * time.Minute)
	start := seen.Add(12*time.Minute + 30*time.Second)
	if got := MinutesAfter(seen, &deploy, start); got != 10 {
		t.Errorf("after deploy = %d, want 10", got)
	}
	if got := MinutesAfter(seen, nil, start); got != 12 {
		t.Errorf("after first seen = %d, want 12", got)
	}
	if got := MinutesAfter(seen, nil, seen.Add(-time.Minute)); got != 0 {
		t.Errorf("before = %d, want 0", got)
	}
}

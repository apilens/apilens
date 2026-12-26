//go:build integration

package alerts

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// latencyRows are n successful requests to the endpoint inside the minute
// starting at ts, each answered in ms milliseconds.
func (e *detectorEnv) latencyRows(ts time.Time, endpoint string, n int, ms float64) []pipeline.RequestRow {
	method, path, _ := strings.Cut(endpoint, " ")
	rows := make([]pipeline.RequestRow, 0, n)
	for i := 0; i < n; i++ {
		rows = append(rows, pipeline.RequestRow{
			ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: ts.Add(time.Duration(i%50) * time.Second), Method: method, Path: path, RawPath: path,
			StatusCode: 200, ResponseTimeMs: ms, Sampled: true,
		})
	}
	return rows
}

// latency records minutes [from, to) of perMinute requests at ms milliseconds.
func (e *detectorEnv) latency(from, to int, endpoint string, perMinute int, ms float64) {
	e.t.Helper()
	var rows []pipeline.RequestRow
	for m := from; m < to; m++ {
		rows = append(rows, e.latencyRows(e.minute(m), endpoint, perMinute, ms)...)
	}
	e.insert(rows)
}

type alertRow struct {
	state           string
	value, baseline float64
}

func (e *detectorEnv) latencyAlerts() []alertRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT state, value, coalesce(baseline, 0) FROM alert_events WHERE detector = 'latency_regression' ORDER BY started_at`)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	var out []alertRow
	for rows.Next() {
		var a alertRow
		if err := rows.Scan(&a.state, &a.value, &a.baseline); err != nil {
			e.t.Fatal(err)
		}
		out = append(out, a)
	}
	return out
}

// TestLatencyRegressionNeedsThreeEvaluations: with a 120 ms Baseline, a p95
// of 400 ms raises an Alert at the third evaluation that sees it, shown
// against the Baseline; two minutes of it raise nothing.
func TestLatencyRegressionNeedsThreeEvaluations(t *testing.T) {
	t.Parallel()
	seeded := func(t *testing.T) *detectorEnv {
		e := newDetectorEnv(t)
		e.latency(-26*60, 0, "GET /orders", 30, 120)
		return e
	}

	t.Run("3 minutes raise an Alert at the third evaluation", func(t *testing.T) {
		e := seeded(t)
		e.latency(0, 3, "GET /orders", 30, 400)
		for m := 1; m <= 2; m++ {
			e.run(m)
			if n := len(e.latencyAlerts()); n != 0 {
				t.Fatalf("%d Alerts after evaluation %d, want none before the third", n, m)
			}
		}
		e.run(3)
		alerts := e.latencyAlerts()
		if len(alerts) != 1 || alerts[0].state != "triggered" {
			t.Fatalf("alerts = %+v, want one triggered at the third evaluation", alerts)
		}
		if a := alerts[0]; a.value < 380 || a.value > 420 || a.baseline < 110 || a.baseline > 130 {
			t.Errorf("observed p95 %v against Baseline %v, want about 400 against 120", a.value, a.baseline)
		}
		incs := e.incidents()
		if len(incs) != 1 || incs[0].Title != "Latency regression · GET /orders on Storefront · production" {
			t.Fatalf("incidents = %+v, want one Latency regression", incs)
		}
	})

	t.Run("2 minutes raise nothing", func(t *testing.T) {
		e := seeded(t)
		e.latency(0, 2, "GET /orders", 30, 400)
		e.latency(2, 8, "GET /orders", 30, 120)
		for m := 1; m <= 8; m++ {
			e.run(m)
		}
		if n := len(e.latencyAlerts()); n != 0 {
			t.Fatalf("%d Alerts for 2 minutes of high p95", n)
		}
	})

	t.Run("the Alert clears when p95 returns to normal", func(t *testing.T) {
		e := seeded(t)
		e.latency(0, 5, "GET /orders", 30, 400)
		e.latency(5, 8, "GET /orders", 30, 120)
		for m := 1; m <= 8; m++ {
			e.run(m)
		}
		alerts := e.latencyAlerts()
		if len(alerts) != 1 || alerts[0].state != "resolved" {
			t.Fatalf("alerts = %+v, want one resolved", alerts)
		}
	})
}

// TestLatencyRegressionSeasonalBaselineIsTheMedian: with six weeks of the
// same hour at p95 100, 120, 80, 100, 140 and 60 ms (median 100), a p95 of
// 230 ms is twice the Baseline and raises an Alert. A median plus 3 robust
// deviations (189 ms) would have doubled to 378 ms and missed it.
func TestLatencyRegressionSeasonalBaselineIsTheMedian(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.insert(e.latencyRows(e.t0.Add(-22*24*time.Hour), "GET /orders", 1, 100))
	for w, ms := range []float64{100, 120, 80, 100, 140, 60} {
		e.insert(e.latencyRows(e.t0.Add(-time.Duration(w+1)*7*24*time.Hour+5*time.Minute), "GET /orders", 1, ms))
	}
	e.latency(0, 3, "GET /orders", 30, 230)
	for m := 1; m <= 3; m++ {
		e.run(m)
	}
	alerts := e.latencyAlerts()
	if len(alerts) != 1 || alerts[0].state != "triggered" {
		t.Fatalf("alerts = %+v, want one triggered", alerts)
	}
	if b := alerts[0].baseline; b < 95 || b > 105 {
		t.Errorf("Baseline = %v, want the median, about 100", b)
	}
}

// TestLatencyRegressionEndpointMinimum: 5 requests in the window never raise
// an Alert, however slow they are.
func TestLatencyRegressionEndpointMinimum(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.latency(-26*60, 0, "GET /orders", 30, 120)
	e.latency(0, 8, "GET /orders", 5, 900)
	for m := 1; m <= 8; m++ {
		e.run(m)
	}
	if n := len(e.latencyAlerts()); n != 0 {
		t.Fatalf("%d Alerts for 5 requests a minute", n)
	}
}

// TestLatencyRegressionLearningPeriod: an app whose traffic is younger than
// 24 hours raises none.
func TestLatencyRegressionLearningPeriod(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.latency(-6*60, 0, "GET /orders", 30, 120)
	e.latency(0, 8, "GET /orders", 30, 400)
	for m := 1; m <= 8; m++ {
		e.run(m)
	}
	if n := len(e.latencyAlerts()); n != 0 {
		t.Fatalf("%d Alerts in the Learning period", n)
	}
}

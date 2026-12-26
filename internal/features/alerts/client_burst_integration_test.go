//go:build integration

package alerts

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
)

// requestRows are n requests to the endpoint inside the minute starting at
// ts, clientErrors of them answered 429 and serverErrors 500.
func (e *detectorEnv) requestRows(ts time.Time, endpoint string, n, clientErrors, serverErrors int) []pipeline.RequestRow {
	method, path, _ := strings.Cut(endpoint, " ")
	rows := make([]pipeline.RequestRow, 0, n)
	for i := 0; i < n; i++ {
		status := 200
		switch {
		case i < clientErrors:
			status = 429
		case i < clientErrors+serverErrors:
			status = 500
		}
		row := pipeline.RequestRow{
			ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
			Timestamp: ts.Add(time.Duration(i%50) * time.Second), Method: method, Path: path, RawPath: path,
			StatusCode: uint16(status), ResponseTimeMs: 10, Sampled: true,
		}
		if status >= 400 {
			row.Fingerprint, row.FingerprintVersion = fingerprint.Response(row.StatusCode, ""), fingerprint.Version
		}
		rows = append(rows, row)
	}
	return rows
}

func (e *detectorEnv) insert(rows []pipeline.RequestRow) {
	e.t.Helper()
	if err := pipeline.ClickHouseInserters(e.conn).Requests(context.Background(), rows); err != nil {
		e.t.Fatal(err)
	}
}

func (e *detectorEnv) requestsAt(ts time.Time, endpoint string, n, clientErrors, serverErrors int) {
	e.t.Helper()
	e.insert(e.requestRows(ts, endpoint, n, clientErrors, serverErrors))
}

// steady records minutes [from, to) of 50 requests a minute at the given
// number of 429s a minute.
func (e *detectorEnv) steady(from, to int, endpoint string, clientErrorsPerMinute int) {
	e.t.Helper()
	var rows []pipeline.RequestRow
	for m := from; m < to; m++ {
		rows = append(rows, e.requestRows(e.minute(m), endpoint, 50, clientErrorsPerMinute, 0)...)
	}
	e.insert(rows)
}

// TestClientBurstLearningPeriod: an app whose traffic is younger than 24
// hours raises no Client error burst Alert for a 4xx burst, while Error burn
// still works for it.
func TestClientBurstLearningPeriod(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.steady(-360, 0, "GET /orders", 1)
	e.steady(0, 10, "GET /orders", 20)
	e.traffic(0, 10, "GET /checkout", 100, 30)
	for m := 1; m <= 6; m++ {
		e.run(m)
	}
	if n := e.detectorAlerts("client_error_burst"); n != 0 {
		t.Fatalf("%d Client error burst alerts in the Learning period", n)
	}
	if n := e.detectorAlerts("error_burn"); n != 1 {
		t.Fatalf("%d Error burn alerts, want 1 while the app is learning", n)
	}
}

// TestClientBurstAgainstTrailingBaseline: with a 2% 4xx Baseline from the
// trailing 24 hours, a jump to 15% with 40 responses in 5 minutes raises an
// Alert showing the observed rate next to the Baseline; a rise to 3% and 8
// responses at 100% raise nothing.
func TestClientBurstAgainstTrailingBaseline(t *testing.T) {
	t.Parallel()
	seeded := func(t *testing.T) *detectorEnv {
		e := newDetectorEnv(t)
		e.steady(-26*60, 0, "GET /orders", 1) // 2%, 26 hours
		return e
	}

	t.Run("a jump to 15% raises an Alert", func(t *testing.T) {
		e := seeded(t)
		var burst []pipeline.RequestRow
		for m := 0; m < 6; m++ {
			burst = append(burst, e.requestRows(e.minute(m), "GET /orders", 53, 8, 0)...) // 15%, 40 in 5 minutes
		}
		e.insert(burst)
		for m := 1; m <= 6; m++ {
			e.run(m)
		}
		incs := e.incidents()
		if len(incs) != 1 || incs[0].Title != "Client error burst · GET /orders on Storefront · production" {
			t.Fatalf("incidents = %+v, want one Client error burst", incs)
		}
		var observed, baseline float64
		if err := e.pool.QueryRow(context.Background(), `SELECT value, baseline FROM alert_events WHERE detector = 'client_error_burst'`).Scan(&observed, &baseline); err != nil {
			t.Fatal(err)
		}
		// It opens as soon as the burst is significant, while the 5-minute
		// window still holds calm minutes: above 2x the Baseline, below 15%.
		if observed < 0.04 || observed > 0.16 || baseline < 0.019 || baseline > 0.021 {
			t.Errorf("observed %v against Baseline %v, want between 0.04 and 0.16 against 0.02", observed, baseline)
		}
	})

	t.Run("a rise to 3% raises nothing", func(t *testing.T) {
		e := seeded(t)
		var rise []pipeline.RequestRow
		for m := 0; m < 10; m++ {
			rise = append(rise, e.requestRows(e.minute(m), "GET /orders", 200, 6, 0)...)
		}
		e.insert(rise)
		for m := 1; m <= 10; m++ {
			e.run(m)
		}
		if n := e.alertCount(); n != 0 {
			t.Fatalf("%d alerts for a rise from 2%% to 3%%", n)
		}
	})

	t.Run("8 responses at 100% raise nothing", func(t *testing.T) {
		e := newDetectorEnv(t)
		e.steady(-26*60, -10, "GET /orders", 1)
		e.requestsAt(e.minute(1), "GET /orders", 8, 8, 0)
		e.run(6) // the 5 minutes it judges hold only those 8 responses
		// The endpoint did go quiet, which Traffic drop may report; only Client error burst is judged here.
		if n := e.detectorAlerts("client_error_burst"); n != 0 {
			t.Fatalf("%d Client error burst alerts for 8 responses", n)
		}
	})
}

// TestClientBurstSameHourOfWeek: with 4 weeks of history in which Monday at
// 09:00 always has a 4xx peak, that peak raises nothing; the same rate on
// Sunday at 03:00 raises an Alert.
func TestClientBurstSameHourOfWeek(t *testing.T) {
	t.Parallel()
	const week = 7 * 24 * time.Hour
	lastWeekday := func(day time.Weekday, hour int) time.Time {
		d := time.Now().UTC().Add(-time.Hour).Truncate(24 * time.Hour).Add(time.Duration(hour) * time.Hour)
		for d.Weekday() != day || d.After(time.Now().UTC().Add(-time.Hour)) {
			d = d.Add(-24 * time.Hour)
		}
		return d
	}
	run := func(t *testing.T, hour time.Time) *detectorEnv {
		e := newDetectorEnv(t)
		for w := 1; w <= 4; w++ {
			start := hour.Add(-time.Duration(w) * week)
			// Monday 09:00 is busy with 4xx, every other hour is calm.
			rate := 1
			if hour.Weekday() == time.Monday {
				rate = 10
			}
			rows := e.requestRows(start.Add(-3*time.Hour), "GET /orders", 50, 1, 0)
			for m := 0; m < 60; m++ {
				rows = append(rows, e.requestRows(start.Add(time.Duration(m)*time.Minute), "GET /orders", 50, rate, 0)...)
			}
			e.insert(rows)
		}
		e.t0 = hour
		// 20% 4xx in the evaluated 5 minutes.
		for m := 0; m < 6; m++ {
			e.requestsAt(e.minute(m), "GET /orders", 50, 10, 0)
		}
		for m := 1; m <= 6; m++ {
			e.run(m)
		}
		return e
	}

	t.Run("the Monday 09:00 peak raises nothing", func(t *testing.T) {
		e := run(t, lastWeekday(time.Monday, 9))
		if n := e.alertCount(); n != 0 {
			t.Fatalf("%d alerts for a peak that happens every Monday", n)
		}
	})
	t.Run("the same rate on Sunday 03:00 raises an Alert", func(t *testing.T) {
		e := run(t, lastWeekday(time.Sunday, 3))
		if n := e.detectorAlerts("client_error_burst"); n != 1 {
			t.Fatalf("%d Client error burst alerts, want 1", n)
		}
	})
}

// TestClientBurstIgnoresServerCaused4xx: a burst of 412 "Insufficient disk
// space", a suggested server-caused Issue, raises no Client error burst
// Alert, while a burst of 401 "invalid token" on another endpoint still does.
func TestClientBurstIgnoresServerCaused4xx(t *testing.T) {
	t.Parallel()
	e := newDetectorEnv(t)
	e.steady(-26*60, 0, "GET /uploads", 1)
	e.steady(-26*60, 0, "GET /login", 1)
	for m := 0; m < 6; m++ {
		e.clientErrors(m, m+1, "GET /uploads", 53, 8, 412, `{"message":"Insufficient disk space"}`)
		e.clientErrors(m, m+1, "GET /login", 53, 8, 401, `{"message":"invalid token"}`)
	}
	e.upkeepIssues(8)
	for m := 1; m <= 6; m++ {
		e.run(m)
	}
	rows, err := e.pool.Query(context.Background(), `SELECT scope_key FROM detector_state WHERE detector = 'client_error_burst'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var scopes []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			t.Fatal(err)
		}
		scopes = append(scopes, k)
	}
	if len(scopes) != 1 || !strings.Contains(scopes[0], "/login") {
		t.Fatalf("Client error burst states = %v, want only GET /login", scopes)
	}
}

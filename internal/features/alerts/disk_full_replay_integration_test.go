//go:build integration && acceptance

// Run with: task test:acceptance. It replays about 60 hours minute by minute
// and takes over ten minutes, so the integration suite leaves it out.

package alerts

// Disk-full acceptance replay (ticket 25): a synthesized outage shaped like
// the one that started the Incidents work, replayed minute by minute through
// every Detector at its default settings, the Impact, Cause and Evidence
// jobs, and the notification harness.

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

const (
	replayHistoryDays = 22
	replayOutageMins  = 60 * 60 // about 60 hours
	replayAfterMins   = 90
	replayDiskBody    = `{"message":"Insufficient disk space"}`
	replaySecret      = "sk_live_replay_secret_0001"
)

var replayOutageEndpoints = []string{"POST /uploads", "PUT /files/{id}", "POST /documents", "POST /exports"}

// replayRate is the requests a minute an endpoint gets: busier in the day.
func replayRate(at time.Time) int {
	if h := at.Hour(); h >= 8 && h < 20 {
		return 6
	}
	return 2
}

// replayTraffic seeds minutes [from, to) of every endpoint. Outage minutes
// answer 412 on the four endpoints; one request in 100 elsewhere is a 401.
func (e *detectorEnv) replayTraffic(from, to int) {
	e.t.Helper()
	endpoints := append(append([]string{}, replayOutageEndpoints...), "GET /items")
	var rows []pipeline.RequestRow
	var spans []pipeline.SpanRow
	flush := func() {
		ins := pipeline.ClickHouseInserters(e.conn)
		if err := ins.Requests(context.Background(), rows); err != nil {
			e.t.Fatal(err)
		}
		if len(spans) > 0 {
			if err := ins.Spans(context.Background(), spans); err != nil {
				e.t.Fatal(err)
			}
		}
		rows, spans = rows[:0], spans[:0]
	}
	traceSeq := 0
	for m := from; m < to; m++ {
		at := e.minute(m)
		outage := m >= 0 && m < replayOutageMins
		for ei, ep := range endpoints {
			method, path, _ := strings.Cut(ep, " ")
			for i := 0; i < replayRate(at); i++ {
				r := pipeline.RequestRow{
					ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production",
					Timestamp: at.Add(time.Duration(i*9) * time.Second), Method: method, Path: path, RawPath: path,
					StatusCode: 200, ResponseTimeMs: float64(20 + 5*ei), Sampled: true,
				}
				if i%2 == 0 {
					r.ConsumerID, r.ConsumerName = "svc-sync", "Sync service"
				}
				switch {
				case outage && ei < len(replayOutageEndpoints):
					r.StatusCode, r.ResponsePayload = 412, replayDiskBody
					r.RequestHeaders = `{"Authorization":"Bearer ` + replaySecret + `","Accept":"application/json"}`
					r.Fingerprint, r.FingerprintVersion = fingerprint.Response(412, replayDiskBody), fingerprint.Version
				case (m+ei)%100 == 0 && i == 0:
					r.StatusCode, r.ResponsePayload = 401, `{"message":"invalid token"}`
					r.Fingerprint, r.FingerprintVersion = fingerprint.Response(401, r.ResponsePayload), fingerprint.Version
				}
				if r.StatusCode >= 400 {
					traceSeq++
					r.TraceID, r.SpanID = fmt.Sprintf("%032x", traceSeq), fmt.Sprintf("%016x", traceSeq)
					spans = append(spans, pipeline.SpanRow{
						ProjectID: e.seed.ProjectID, AppID: e.seed.AppID, Environment: "production", Timestamp: r.Timestamp,
						TraceID: r.TraceID, SpanID: r.SpanID, Name: ep, Kind: "server", DurationMs: r.ResponseTimeMs, Status: "error",
						Attributes: map[string]string{},
					})
				}
				rows = append(rows, r)
			}
		}
		if len(rows) >= 50000 {
			flush()
		}
	}
	flush()
}

func ptrVal[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func (e *detectorEnv) countWhere(query string, args ...any) int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(context.Background(), query, args...).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

func TestDiskFullAcceptanceReplay(t *testing.T) {
	started := time.Now()
	ctx := context.Background()
	e := newDetectorEnv(t)
	// The outage starts at 10:00 UTC, a busy hour, long enough ago for the
	// whole replay to be in the past.
	t0 := time.Now().UTC().Add(-time.Duration(replayOutageMins+replayAfterMins+60) * time.Minute).Truncate(24 * time.Hour).Add(10 * time.Hour)
	e.t0 = t0

	history := replayHistoryDays * 24 * 60
	e.replayTraffic(-history, replayOutageMins+replayAfterMins)
	t.Logf("seeded in %v", time.Since(started).Round(time.Second))

	var clock time.Time
	pg := e.pool
	reader := incidents.NewReader(e.conn)
	refresher := incidents.NewRefresher(pg, reader, testutil.Logger(t), incidents.RefreshOptions{
		Now: func() time.Time { return clock }, OnSeverityRaised: NotifySeverityRaisedIn(e.jobs),
	})
	capturer := incidents.NewCapturer(pg, reader, testutil.Logger(t), incidents.CaptureOptions{Now: func() time.Time { return clock }})
	upkeep := issues.New(pg, e.conn, testutil.Logger(t), issues.Options{Now: func() time.Time { return clock }})

	var openedAt time.Time
	for m := -30; m <= replayOutageMins+replayAfterMins; m++ {
		clock = e.minute(m)
		if err := e.evaluator.RunDetectors(ctx, clock); err != nil {
			t.Fatalf("minute %d: %v", m, err)
		}
		if _, err := e.evaluator.ResolveQuietIncidents(ctx, clock); err != nil {
			t.Fatalf("minute %d: %v", m, err)
		}
		if err := upkeep.Run(ctx); err != nil {
			t.Fatalf("minute %d upkeep: %v", m, err)
		}
		if err := refresher.Run(ctx); err != nil {
			t.Fatalf("minute %d refresh: %v", m, err)
		}
		if err := capturer.Run(ctx); err != nil {
			t.Fatalf("minute %d capture: %v", m, err)
		}
		e.work()
		if openedAt.IsZero() && len(e.incidents()) > 0 {
			openedAt = clock
		}
	}
	t.Logf("replay runtime (seed and %d stepped minutes): %v", replayOutageMins+replayAfterMins+31, time.Since(started).Round(time.Second))

	incs := e.incidents()
	if len(incs) != 1 {
		var titles []string
		for _, i := range incs {
			titles = append(titles, i.Title)
		}
		t.Fatalf("%d incidents %q, want exactly one", len(incs), titles)
	}
	inc := incs[0]
	if production := e.countWhere(`SELECT count(*) FROM environments WHERE project_id = $1 AND name = $2 AND is_production`, inc.ProjectID, inc.Environment); production != 1 {
		t.Errorf("incident environment %q is not production", inc.Environment)
	}

	// Cause: the 412 Issue, server-caused by the keyword suggestion alone.
	fp := fingerprint.Response(412, replayDiskBody)
	if inc.CauseFingerprint == nil || *inc.CauseFingerprint != fp || inc.CauseEdited {
		t.Errorf("cause = %v edited %v, want the 412 fingerprint chosen by the system", inc.CauseFingerprint, inc.CauseEdited)
	}
	var serverCaused *string
	var status string
	if err := e.pool.QueryRow(ctx, `SELECT server_caused, status FROM issues WHERE project_id = $1 AND fingerprint = $2`, inc.ProjectID, fp).Scan(&serverCaused, &status); err != nil {
		t.Fatal(err)
	}
	if serverCaused == nil || *serverCaused != issues.ServerCausedSuggested {
		t.Errorf("412 issue server_caused = %v, want suggested", serverCaused)
	}

	// Timing.
	if d := inc.StartedAt.Sub(t0); d < 0 || d > 5*time.Minute {
		t.Errorf("opened %v after the outage's first minute, want within 5 minutes", d)
	}
	if inc.State != "resolved" || inc.ResolvedAt == nil {
		t.Fatalf("incident is %s, want auto-resolved", inc.State)
	}
	var lastEnd time.Time
	if err := e.pool.QueryRow(ctx, `SELECT max(ended_at) FROM alert_events WHERE incident_id = $1`, inc.ID).Scan(&lastEnd); err != nil {
		t.Fatal(err)
	}
	if gap := inc.ResolvedAt.Sub(lastEnd); gap > 10*time.Minute {
		t.Errorf("resolved %v after its last Alert cleared, want within 10 clean minutes", gap)
	}
	t.Logf("opened at +%v, resolved %v after recovery", inc.StartedAt.Sub(t0), inc.ResolvedAt.Sub(e.minute(replayOutageMins)))

	// Endpoints and Affected consumers.
	if inc.AffectedConsumers == nil || *inc.AffectedConsumers != 1 || inc.AnonymousShare == nil || *inc.AnonymousShare <= 0 {
		t.Errorf("affected consumers = %v anonymous share = %v, want 1 identified Consumer and Anonymous traffic", ptrVal(inc.AffectedConsumers), ptrVal(inc.AnonymousShare))
	}

	ev, err := incidents.LoadEvidence(ctx, e.pool, inc.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	// The Impact counts the four endpoints, not GET /items, whose trickle of
	// unrelated 401s is no server failure; the Breakdown by endpoint lists them.
	if inc.EndpointCount == nil || *inc.EndpointCount != int32(len(replayOutageEndpoints)) {
		t.Errorf("Impact endpoint count = %v, want %d", ptrVal(inc.EndpointCount), len(replayOutageEndpoints))
	}
	listed := map[string]bool{}
	for _, d := range ev.Breakdowns.Dimensions {
		if d.Dimension == incidents.DimEndpoint {
			for _, v := range d.Values {
				listed[v.Label] = true
			}
		}
	}
	for _, ep := range replayOutageEndpoints {
		if !listed[ep] {
			t.Errorf("endpoint breakdown %v does not list %q", listed, ep)
		}
	}

	// Notifications: one opened, one resolved per channel.
	for i := range e.receivers {
		types := strings.Split(e.webhookTypes(i), ",")
		count := map[string]int{}
		for _, ty := range types {
			count[ty]++
		}
		if count["incident.opened"] != 1 || count["incident.resolved"] != 1 {
			t.Errorf("channel %d got %v, want one opened and one resolved", i, types)
		}
		if types[0] != "incident.opened" || types[len(types)-1] != "incident.resolved" {
			t.Errorf("channel %d order = %v", i, types)
		}
	}
	var raised int
	if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM incident_timeline WHERE incident_id = $1 AND kind = 'severity_changed'`, inc.ID).Scan(&raised); err != nil {
		t.Fatal(err)
	}
	updates := strings.Count(e.webhookTypes(0), "incident.updated")
	if updates > raised || updates > 1+int(inc.ResolvedAt.Sub(inc.StartedAt)/incidents.SeverityNotifyEvery) {
		t.Errorf("%d severity-raised notifications for %d severity changes over %v", updates, raised, inc.ResolvedAt.Sub(inc.StartedAt))
	}

	// Frozen Evidence.
	if !ev.Captured || !ev.Frozen || len(ev.Samples) == 0 {
		t.Fatalf("evidence captured=%v frozen=%v samples=%d, want frozen with samples", ev.Captured, ev.Frozen, len(ev.Samples))
	}
	for _, s := range ev.Samples {
		if len(s.Trace) == 0 {
			t.Errorf("sample %s has no trace", s.Role)
		}
	}
	raw, _ := json.Marshal(ev)
	if strings.Contains(string(raw), replaySecret) {
		t.Error("evidence holds the unredacted Authorization header")
	}
	var points int
	for _, w := range ev.Curve.Windows {
		points += len(w.Points)
	}
	if points == 0 {
		t.Error("evidence has no metric curve")
	}
}

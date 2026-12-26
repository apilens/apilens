//go:build integration

package incidents_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/incidents"
	"github.com/apilens/apilens/internal/features/issues"
	"github.com/apilens/apilens/internal/ingest/fingerprint"
	"github.com/apilens/apilens/internal/ingest/pipeline"
	"github.com/apilens/apilens/internal/testutil"
)

func (f *impactFixture) traffic(t *testing.T, at time.Time, n int, mod func(i int, r *pipeline.RequestRow)) {
	t.Helper()
	rows := make([]pipeline.RequestRow, n)
	for i := range rows {
		rows[i] = f.request(at.Add(time.Duration(i)*time.Second), "GET", "/orders", 200, 20, "")
		mod(i, &rows[i])
	}
	f.insert(t, rows...)
}

func (f *impactFixture) breakdowns(t *testing.T) incidents.Breakdowns {
	t.Helper()
	b, err := incidents.NewReader(f.conn).Breakdowns(f.ctx, f.scope(f.now))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func values(t *testing.T, b incidents.Breakdowns, d incidents.Dimension) []incidents.BreakdownValue {
	t.Helper()
	for _, x := range b.Dimensions {
		if x.Dimension == d {
			return x.Values
		}
	}
	t.Fatalf("no %s dimension in %+v", d, b)
	return nil
}

// TestBreakdownReleaseConcentration: every failure but two comes from a
// release that carries 10% of the traffic, in the Baseline and in the window.
func TestBreakdownReleaseConcentration(t *testing.T) {
	f := newImpactFixture(t)
	release := func(i int) string {
		if i%10 == 0 {
			return "v2"
		}
		return "v1"
	}
	f.traffic(t, f.started.Add(-3*time.Hour), 200, func(i int, r *pipeline.RequestRow) { r.Release = release(i) })
	f.traffic(t, f.started.Add(time.Minute), 100, func(i int, r *pipeline.RequestRow) {
		r.Release = release(i)
		if r.Release == "v2" || i == 1 || i == 2 {
			r.StatusCode = 500
		}
	})

	rel := values(t, f.breakdowns(t), incidents.DimRelease)
	if len(rel) != 2 || rel[0].Value != "v2" {
		t.Fatalf("release breakdown = %+v, want v2 first", rel)
	}
	if !rel[0].Highlighted || rel[1].Highlighted {
		t.Fatalf("highlight = %v/%v, want only v2", rel[0].Highlighted, rel[1].Highlighted)
	}
	if rel[0].Failures != 10 || rel[0].FailureShare < 0.8 || rel[0].TrafficShare < 0.09 || rel[0].TrafficShare > 0.11 {
		t.Fatalf("v2 = %+v, want 10 failures, ~83%% of failures, 10%% of traffic", rel[0])
	}
}

// TestBreakdownEvenSpread: failures spread like the traffic highlight nothing,
// in any dimension.
func TestBreakdownEvenSpread(t *testing.T) {
	f := newImpactFixture(t)
	spread := func(i int, r *pipeline.RequestRow) {
		r.Release = fmt.Sprintf("v%d", i%5)
		r.ConsumerID = fmt.Sprintf("c%d", i%5)
		r.InstanceID = fmt.Sprintf("i%d", i%5)
		r.Path = fmt.Sprintf("/p%d", i%5)
		if i%5 == i/5%5 { // each of the five values fails 4 times in 20
			r.StatusCode = 500
		}
	}
	f.traffic(t, f.started.Add(-3*time.Hour), 100, spread)
	f.traffic(t, f.started.Add(time.Minute), 100, spread)

	b := f.breakdowns(t)
	for _, d := range []incidents.Dimension{incidents.DimRelease, incidents.DimConsumer, incidents.DimInstance, incidents.DimEndpoint} {
		vs := values(t, b, d)
		if len(vs) != 5 {
			t.Fatalf("%s: %d values, want 5", d, len(vs))
		}
		for _, v := range vs {
			if v.Highlighted || v.FailureShare-v.TrafficShare > 0.05 || v.TrafficShare-v.FailureShare > 0.05 {
				t.Fatalf("%s %s: failure share %.2f vs traffic share %.2f, want them close and no highlight", d, v.Value, v.FailureShare, v.TrafficShare)
			}
		}
	}
}

// TestBreakdownThrottledConsumers: a 429 burst from two Consumers puts them
// first in the Consumer Breakdown, names them in the notification line, and
// is cached on the Incident by the refresher.
func TestBreakdownThrottledConsumers(t *testing.T) {
	f := newImpactFixture(t)
	inc := f.openIncident(t, "client_errors", 10)
	consumer := func(i int) string { return fmt.Sprintf("c%d", i%10) }
	f.traffic(t, f.started.Add(-3*time.Hour), 200, func(i int, r *pipeline.RequestRow) { r.ConsumerID, r.ConsumerName = consumer(i), "name-"+consumer(i) })
	f.traffic(t, f.started.Add(time.Minute), 100, func(i int, r *pipeline.RequestRow) {
		r.ConsumerID, r.ConsumerName = consumer(i), "name-"+consumer(i)
		if r.ConsumerID == "c3" || r.ConsumerID == "c7" {
			r.StatusCode = 429
		}
	})

	b := f.breakdowns(t)
	cons := values(t, b, incidents.DimConsumer)
	if len(cons) != 2 || cons[0].Failures != 10 || (cons[0].Value != "c3" && cons[0].Value != "c7") {
		t.Fatalf("consumer breakdown = %+v, want c3 and c7 only", cons)
	}
	if got := b.Throttled(); len(got) != 2 || got[0] == got[1] {
		t.Fatalf("throttled = %v, want the two consumer names", got)
	}
	if st := values(t, b, incidents.DimStatus); st[0].Value != "429" {
		t.Fatalf("status breakdown = %+v, want 429 first", st)
	}

	refresher := incidents.NewRefresher(f.pool, incidents.NewReader(f.conn), testutil.Logger(t), incidents.RefreshOptions{Now: func() time.Time { return f.now }})
	if err := refresher.Run(f.ctx); err != nil {
		t.Fatal(err)
	}
	cached, err := incidents.LoadBreakdowns(f.ctx, f.pool, inc.ID)
	if err != nil || cached == nil {
		t.Fatalf("cached breakdowns = %v, %v", cached, err)
	}
	if got := cached.Throttled(); len(got) != 2 {
		t.Fatalf("cached throttled = %v, want 2 consumers", got)
	}
}

// TestBreakdownMessageServerCaused: a response message Breakdown value carries
// what the console needs to mark it server-caused, and marking it records the
// choice for the Fingerprint.
func TestBreakdownMessageServerCaused(t *testing.T) {
	f := newImpactFixture(t)
	body := `{"message":"Insufficient disk space"}`
	fp := fingerprint.Response(412, body)
	f.traffic(t, f.started.Add(time.Minute), 20, func(i int, r *pipeline.RequestRow) {
		if i < 10 {
			r.StatusCode, r.ResponsePayload, r.Fingerprint, r.FingerprintVersion = 412, body, fp, uint8(fingerprint.Version)
		}
	})

	msgs := values(t, f.breakdowns(t), incidents.DimMessage)
	if len(msgs) != 1 || msgs[0].Label != "Insufficient disk space" || msgs[0].Fingerprint != fp || msgs[0].StatusCode != 412 || msgs[0].AppID != f.seed.AppID {
		t.Fatalf("message breakdown = %+v", msgs)
	}

	user := uuid.New()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO users (id, email) VALUES ($1, 'rev@example.com')`, user); err != nil {
		t.Fatal(err)
	}
	m := msgs[0]
	if _, err := issues.MarkServerCaused(f.ctx, f.pool, f.conn, f.seed.ProjectID, m.AppID, m.Fingerprint, issues.Confirmed, user, f.now); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := f.pool.QueryRow(f.ctx, `SELECT server_caused FROM issues WHERE fingerprint = $1`, fp).Scan(&state); err != nil || state != issues.Confirmed {
		t.Fatalf("server_caused = %q, %v", state, err)
	}
}

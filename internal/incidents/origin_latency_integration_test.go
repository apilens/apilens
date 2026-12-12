//go:build integration

package incidents_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/pipeline"
)

// slowHop is one app's request in a trace that took ms; it calls the next hop
// (or, with no next hop, an outside host) for callMs of that time.
type slowHop struct {
	app    uuid.UUID
	path   string
	ms     float64
	callMs float64
}

// slowCascade records n traces in which each hop calls the next, every
// response a 200 and every outbound call lasting its hop's callMs. A last hop
// with callMs set calls a host outside the project.
func (f *originFixture) slowCascade(t *testing.T, n int, hops ...slowHop) {
	t.Helper()
	var requests []pipeline.RequestRow
	var spans []pipeline.SpanRow
	for range n {
		f.seq++
		trace := fmt.Sprintf("%032x", f.seq)
		at := f.started.Add(time.Minute + time.Duration(f.seq)*time.Second)
		parent := ""
		for i, h := range hops {
			server := fmt.Sprintf("%016x", f.seq*100+i*2)
			outbound := fmt.Sprintf("%016x", f.seq*100+i*2+1)
			r := f.request(at, "POST", h.path, 200, h.ms, "")
			r.AppID, r.TraceID, r.SpanID = h.app, trace, server
			requests = append(requests, r)
			spans = append(spans, pipeline.SpanRow{
				ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: server,
				ParentSpanID: parent, Name: "POST " + h.path, Kind: "server", DurationMs: h.ms, Status: "ok", StatusCode: 200, Attributes: map[string]string{},
			})
			if h.callMs > 0 {
				url := "https://api.stripe.com/v1/charges"
				if i+1 < len(hops) {
					url = "http://svc.internal" + hops[i+1].path
				}
				spans = append(spans, pipeline.SpanRow{
					ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: outbound,
					ParentSpanID: server, Name: "POST", Kind: "http", DurationMs: h.callMs, Status: "ok", StatusCode: 200,
					Attributes: map[string]string{"http.url": url, "http.method": "POST"},
				})
			}
			parent = outbound
		}
	}
	f.insert(t, requests...)
	f.insertSpans(t, spans...)
}

func (f *originFixture) latencyDiagnosis(t *testing.T) incidents.Diagnosis {
	t.Helper()
	inc := f.openIncident(t, "p95", 500)
	f.capture(t)
	d := f.evidence(t, inc.ID, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis in the bundle")
	}
	return *d
}

// TestLatencyOrigin: for a latency Incident failing means slow, and the walk
// follows the call holding most of a request's time.
func TestLatencyOrigin(t *testing.T) {
	t.Run("a slow chain ends where the time is spent at the hop's own work", func(t *testing.T) {
		f := newOriginFixture(t)
		f.slowCascade(t, 6,
			slowHop{f.seed.AppID, "/checkout", 2000, 1950},
			slowHop{f.chatty, "/orders", 1900, 1850},
			slowHop{f.payments, "/charge", 1800, 0})
		d := f.latencyDiagnosis(t)

		o := originOf(t, d)
		if d.Origin.State != incidents.DiagnosisFound || o.AppID != f.payments || o.Share != 1 || o.Traces != 6 {
			t.Fatalf("origin = %+v / %+v, want Payments behind every slow trace", d.Origin, o)
		}
	})

	t.Run("a hop slow in its own code with fast calls is the Origin", func(t *testing.T) {
		f := newOriginFixture(t)
		f.slowCascade(t, 6,
			slowHop{f.seed.AppID, "/checkout", 2000, 1950},
			slowHop{f.chatty, "/orders", 1900, 100},
			slowHop{f.payments, "/charge", 80, 0})
		d := f.latencyDiagnosis(t)

		if o := originOf(t, d); d.Origin.State != incidents.DiagnosisFound || o.AppID != f.chatty || o.Share != 1 {
			t.Fatalf("origin = %+v / %+v, want Chatty", d.Origin, o)
		}
	})

	t.Run("a slow call to a Dependency holding most of the time names the Dependency", func(t *testing.T) {
		f := newOriginFixture(t)
		f.slowCascade(t, 6,
			slowHop{f.seed.AppID, "/checkout", 2000, 1950},
			slowHop{f.chatty, "/orders", 1900, 1700})
		d := f.latencyDiagnosis(t)

		if o := originOf(t, d); d.Origin.State != incidents.DiagnosisFound || !o.Dependency || o.App != "api.stripe.com" {
			t.Fatalf("origin = %+v / %+v, want the Dependency api.stripe.com", d.Origin, o)
		}
	})

	t.Run("slow traces split between two apps are Not known", func(t *testing.T) {
		f := newOriginFixture(t)
		f.slowCascade(t, 5, slowHop{f.seed.AppID, "/checkout", 2000, 1950}, slowHop{f.chatty, "/orders", 1900, 0})
		f.slowCascade(t, 5, slowHop{f.seed.AppID, "/cart", 2000, 1950}, slowHop{f.payments, "/charge", 1900, 0})
		d := f.latencyDiagnosis(t)

		if d.Origin.State != incidents.DiagnosisNotKnown {
			t.Fatalf("origin = %+v, want Not known", d.Origin)
		}
	})
}

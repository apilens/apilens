//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
)

// dependencyCall is one outbound call of Chatty that reaches no app of the
// project: its url, and the status code and span status it recorded.
type dependencyCall struct {
	url        string
	statusCode uint16
	status     string
}

// viaChatty records one trace per call: the gateway answers 503, Chatty
// answers 502 and Chatty's outbound http span is the call.
func (f *originFixture) viaChatty(t *testing.T, calls ...dependencyCall) {
	t.Helper()
	var requests []pipeline.RequestRow
	var spans []pipeline.SpanRow
	for _, c := range calls {
		f.seq++
		trace := fmt.Sprintf("%032x", f.seq)
		at := f.started.Add(time.Minute + time.Duration(f.seq)*time.Second)
		ids := func(i int) string { return fmt.Sprintf("%016x", f.seq*100+i) }
		for i, h := range []hop{{f.seed.AppID, "/checkout", 503, ""}, {f.chatty, "/orders", 502, ""}} {
			parent := ""
			if i == 1 {
				parent = ids(1)
			}
			r := f.request(at, "POST", h.path, h.status, 40, "")
			r.AppID, r.TraceID, r.SpanID = h.app, trace, ids(i*2)
			requests = append(requests, r)
			spans = append(spans, pipeline.SpanRow{
				ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: ids(i * 2),
				ParentSpanID: parent, Name: "POST " + h.path, Kind: "server", DurationMs: 40, Status: "ok", StatusCode: h.status, Attributes: map[string]string{},
			})
			if i == 0 {
				spans = append(spans, pipeline.SpanRow{
					ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: ids(1),
					ParentSpanID: ids(0), Name: "POST /orders", Kind: "http", DurationMs: 30, Status: "error", StatusCode: 502,
					Attributes: map[string]string{"http.url": "http://chatty.internal/orders"},
				})
			}
		}
		spans = append(spans, pipeline.SpanRow{
			ProjectID: f.seed.ProjectID, AppID: f.chatty, Environment: "production", Timestamp: at, TraceID: trace, SpanID: ids(3),
			ParentSpanID: ids(2), Name: "POST", Kind: "http", DurationMs: 30, Status: c.status, StatusCode: c.statusCode,
			Attributes: map[string]string{"http.url": c.url},
		})
	}
	ingest.StampResponseFingerprints(requests)
	f.insert(t, requests...)
	f.insertSpans(t, spans...)
}

func (f *originFixture) diagnoseWithCause(t *testing.T) incidents.Diagnosis {
	t.Helper()
	inc := f.openIncident(t, "", 0)
	f.stackIssue(t, inc.ID, pyCharge)
	f.capture(t)
	d := f.evidence(t, inc.ID, 0).Diagnosis
	if d == nil {
		t.Fatal("no Diagnosis in the bundle")
	}
	return *d
}

func wantDependency(t *testing.T, d incidents.Diagnosis, host string, traces int) {
	t.Helper()
	o := originOf(t, d)
	if d.Origin.State != incidents.DiagnosisFound || !o.Dependency || o.App != host || o.Traces != traces || !strings.Contains(d.Origin.Reason, host) {
		t.Fatalf("origin = %+v / %+v, want the Dependency %s behind %d traces", d.Origin, o, host, traces)
	}
}

func repeat(n int, c dependencyCall) []dependencyCall {
	out := make([]dependencyCall, n)
	for i := range out {
		out[i] = c
	}
	return out
}

// TestDependencyOrigin: a service that reports nothing to APILens can be the
// Origin, named by its host (ADR 0018).
func TestDependencyOrigin(t *testing.T) {
	t.Run("a failing Dependency is the Origin, outside your code and not deployed by you", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t, repeat(6, dependencyCall{"https://api.stripe.com/v1/charges", 503, "error"})...)
		d := f.diagnoseWithCause(t)

		wantDependency(t, d, "api.stripe.com", 6)
		if d.Code.State != incidents.DiagnosisRuledOut || !strings.Contains(d.Code.Reason, "outside your code") || !strings.Contains(d.Code.Reason, "/app/billing/charge.py:42") {
			t.Fatalf("code = %+v, want Ruled out: outside your code, with the call site", d.Code)
		}
		if d.Code.Stack == nil || len(d.Code.Stack.Stack.Exceptions) == 0 {
			t.Fatalf("code stack = %+v, want the call site's stack kept", d.Code.Stack)
		}
		wantSuspect(t, d, incidents.DiagnosisNotKnown, "Dependency doesn't report to APILens")
		if len(d.Deploys) != 0 {
			t.Fatalf("deploys = %+v, want none for a Dependency", d.Deploys)
		}
	})

	t.Run("a 4xx from the Dependency leaves the calling app as the Origin", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t, repeat(6, dependencyCall{"https://api.stripe.com/v1/charges", 400, "error"})...)
		d := f.diagnosis(t)

		if o := originOf(t, d); o.Dependency || o.AppID != f.chatty {
			t.Fatalf("origin = %+v, want Chatty", o)
		}
	})

	t.Run("timeouts and connection errors count as failing", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t, repeat(3, dependencyCall{"https://api.stripe.com/v1/charges", 0, "error"})...)
		d := f.diagnosis(t)

		wantDependency(t, d, "api.stripe.com", 3)
	})

	t.Run("spellings of one host are one Dependency", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t,
			dependencyCall{"https://API.Stripe.com:443/v1/a", 503, "error"},
			dependencyCall{"api.stripe.com", 503, "error"},
			dependencyCall{"http://api.stripe.com:80/v1/b", 503, "error"},
			dependencyCall{"https://api.stripe.com./v1/c", 503, "error"},
		)
		d := f.diagnosis(t)

		wantDependency(t, d, "api.stripe.com", 4)
	})

	t.Run("an app of another project is a Dependency and nothing of it is read", func(t *testing.T) {
		f := newOriginFixture(t)
		f.viaChatty(t, repeat(4, dependencyCall{"https://partner.example.com:8443/pay", 503, "error"})...)
		// the partner reports to APILens in another project: its server span
		// is a child of Chatty's call, and it fails with its own Issue
		other, otherApp := uuid.New(), uuid.New()
		for seq := 1; seq <= f.seq; seq++ {
			trace := fmt.Sprintf("%032x", seq)
			at := f.started.Add(time.Minute + time.Duration(seq)*time.Second)
			r := f.request(at, "POST", "/pay", 500, 20, "")
			r.ProjectID, r.AppID, r.TraceID, r.SpanID = other, otherApp, trace, fmt.Sprintf("%016x", seq*100+9)
			f.insert(t, r)
			f.insertSpans(t, pipeline.SpanRow{
				ProjectID: other, AppID: otherApp, Environment: "production", Timestamp: at, TraceID: trace, SpanID: r.SpanID,
				ParentSpanID: fmt.Sprintf("%016x", seq*100+3), Name: "POST /pay", Kind: "server", DurationMs: 20, Status: "error", StatusCode: 500, Attributes: map[string]string{},
			})
		}
		d := f.diagnosis(t)

		wantDependency(t, d, "partner.example.com:8443", 4)
		if o := originOf(t, d); o.AppID == otherApp {
			t.Fatalf("origin = %+v, want the other project's app to stay a Dependency", o)
		}
	})
}

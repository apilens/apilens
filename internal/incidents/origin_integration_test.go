//go:build integration

package incidents_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/ingest"
	"github.com/apilens/apilens/internal/pipeline"
)

// originFixture is an Incident in the gateway app (the fixture's own app),
// with two more apps in the same project, Chatty and Payments, whose calls are
// recorded as traces.
type originFixture struct {
	*suspectFixture
	chatty, payments uuid.UUID
	seq              int
}

func newOriginFixture(t *testing.T) *originFixture {
	t.Helper()
	f := &originFixture{suspectFixture: newSuspectFixture(t), chatty: uuid.New(), payments: uuid.New()}
	for id, name := range map[uuid.UUID]string{f.chatty: "Chatty", f.payments: "Payments"} {
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, $3, $4)`,
			id, f.seed.ProjectID, strings.ToLower(name), name); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

// hop is one app's request in a trace: it answers with status and body, and
// the next hop is the app it calls.
type hop struct {
	app    uuid.UUID
	path   string
	status uint16
	body   string
}

// cascade records n traces in which each hop calls the next: a server span per
// hop, and an outbound http span in every caller whose status is the callee's.
// Requests are fingerprinted as ingest does.
func (f *originFixture) cascade(t *testing.T, n int, hops ...hop) {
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
			r := f.request(at, "POST", h.path, h.status, 40, "")
			r.AppID, r.TraceID, r.SpanID, r.ResponsePayload = h.app, trace, server, h.body
			requests = append(requests, r)
			spans = append(spans, pipeline.SpanRow{
				ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: server,
				ParentSpanID: parent, Name: "POST " + h.path, Kind: "server", DurationMs: 40, Status: "ok", StatusCode: h.status, Attributes: map[string]string{},
			})
			if i+1 < len(hops) {
				next := hops[i+1]
				status := "ok"
				if next.status >= 500 {
					status = "error"
				}
				spans = append(spans, pipeline.SpanRow{
					ProjectID: f.seed.ProjectID, AppID: h.app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: outbound,
					ParentSpanID: server, Name: "POST " + next.path, Kind: "http", DurationMs: 30, Status: status, StatusCode: next.status,
					Attributes: map[string]string{"http.url": "http://svc.internal" + next.path, "http.method": "POST"},
				})
			}
			parent = outbound
		}
	}
	ingest.StampResponseFingerprints(requests)
	f.insert(t, requests...)
	f.insertSpans(t, spans...)
}

func (f *originFixture) deployOf(t *testing.T, app uuid.UUID, release string, offset time.Duration) {
	t.Helper()
	if _, err := f.pool.Exec(f.ctx, `INSERT INTO deploys (project_id, app_id, environment, release, commit, first_seen, last_seen, source, previous_id)
		VALUES ($1, $2, 'production', $3, $4, $5, $5, 'inferred',
			(SELECT id FROM deploys WHERE app_id = $2 AND environment = 'production' ORDER BY first_seen DESC, id DESC LIMIT 1))`,
		f.seed.ProjectID, app, release, "sha-"+release, f.started.Add(offset)); err != nil {
		t.Fatal(err)
	}
}

// appTraffic is requests of an app's endpoint served by a Release, failing of
// them with a 500.
func (f *originFixture) appTraffic(t *testing.T, app uuid.UUID, path, release string, requests, failing int) {
	t.Helper()
	rows := make([]pipeline.RequestRow, 0, requests)
	for i := range requests {
		status := uint16(200)
		if i < failing {
			status = 500
		}
		r := f.request(f.started.Add(during+time.Duration(i%20)*time.Second), "POST", path, status, 20, "")
		r.AppID, r.Release, r.Commit = app, release, "sha-"+release
		rows = append(rows, r)
	}
	f.insert(t, rows...)
}

func originOf(t *testing.T, d incidents.Diagnosis) *incidents.OriginDetail {
	t.Helper()
	if d.OriginDetail == nil {
		t.Fatalf("no origin detail in %+v", d.Origin)
	}
	return d.OriginDetail
}

// TestOriginAmongApps: the Origin rule over the project's apps.
func TestOriginAmongApps(t *testing.T) {
	t.Run("a chain names the deepest app that fails at its own work", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 8, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 500, ""})
		f.cascade(t, 2, hop{gateway, "/health", 500, ""})
		d := f.diagnosis(t)

		if d.Origin.State != incidents.DiagnosisFound || !strings.Contains(d.Origin.Reason, "Payments") || !strings.Contains(d.Origin.Reason, "80%") {
			t.Fatalf("origin = %+v, want Found in Payments with its share", d.Origin)
		}
		o := originOf(t, d)
		if o.AppID != f.payments || o.App != "Payments" || o.Traces != 8 || o.FailingTraces != 10 || o.Share != 0.8 {
			t.Fatalf("origin detail = %+v, want Payments behind 8 of 10 failing traces", o)
		}
		if len(o.Candidates) != 2 || o.Candidates[0].AppID != f.payments || o.Candidates[1].AppID != gateway || o.Candidates[1].Traces != 2 {
			t.Fatalf("candidates = %+v, want Payments then the gateway", o.Candidates)
		}
		if d.Origin.Numbers["share"] != 0.8 || d.Origin.Numbers["failing_traces"] != 10 {
			t.Fatalf("numbers = %v", d.Origin.Numbers)
		}
	})

	t.Run("the Suspect deploy is the Origin's, not the caller's newer one", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 10, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 500, ""})
		f.deployOf(t, f.payments, "v4", -3*time.Hour)
		f.deployOf(t, f.payments, "v5", -10*time.Minute)
		f.deployOf(t, gateway, "g2", -3*time.Hour)
		f.deployOf(t, gateway, "g3", -2*time.Minute)
		f.appTraffic(t, f.payments, "/charge", "v5", 100, 30)
		f.appTraffic(t, f.payments, "/charge", "v4", 200, 4)
		d := f.diagnosis(t)

		wantSuspect(t, d, incidents.DiagnosisFound, "v5")
		if len(d.Deploys) != 1 || d.Deploys[0].Release != "v5" || !d.Deploys[0].Suspect {
			t.Fatalf("deploys = %+v, want only Payments' v5", d.Deploys)
		}
	})

	t.Run("the code row shows the Origin's top Issue frames", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 6, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 500, `{"message":"card declined"}`})
		f.exceptionsIn(t, f.payments, "/charge", pyCharge, 0)
		// a quieter exception in the same traces must not win
		f.exceptionsIn(t, f.payments, "/charge", pyOther, 2)
		d := f.diagnosis(t)

		if d.Code.State != incidents.DiagnosisFound || !strings.Contains(d.Code.Reason, "/app/billing/charge.py:42") {
			t.Fatalf("code = %+v, want Payments' top in-app frame", d.Code)
		}
		if d.Code.Stack == nil || len(d.Code.Stack.Stack.Exceptions) == 0 || !strings.Contains(d.Code.Stack.Raw, "charge.py") {
			t.Fatalf("stack = %+v, want Payments' stack kept in the Evidence", d.Code.Stack)
		}
		if strings.Contains(d.Code.Stack.Raw, "tok_live_9912") {
			t.Fatalf("raw stack not redacted: %s", d.Code.Stack.Raw)
		}
	})

	t.Run("the Evidence keeps the Incident's Cause stack beside the Origin's", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 6, hop{gateway, "/checkout", 503, `{"message":"checkout failed"}`}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 500, `{"message":"card declined"}`})
		_, origin := f.exceptionsIn(t, f.payments, "/charge", pyCharge, 0)
		cause, causeIssue := f.exceptionsIn(t, gateway, "/checkout", pyOther, 0)
		inc := f.openIncident(t, "", 0)
		f.setCause(t, inc.ID, cause)
		f.capture(t)
		d := f.evidence(t, inc.ID, 0).Diagnosis

		if d.Code.Stack == nil || d.Code.Stack.IssueID != origin {
			t.Fatalf("code stack = %+v, want the Origin's Cause", d.Code.Stack)
		}
		st := d.CauseStack
		if st == nil || st.IssueID != causeIssue || !st.Untrusted || len(st.Stack.Exceptions) == 0 || !strings.Contains(st.Raw, "sweep.py") {
			t.Fatalf("cause stack = %+v, want the Incident's Cause stack, untrusted, with its raw text", st)
		}
	})

	t.Run("failures split evenly between two apps are Not known", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 5, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 500, ""})
		f.cascade(t, 5, hop{gateway, "/cart", 503, ""}, hop{f.payments, "/charge", 500, ""})
		d := f.diagnosis(t)

		if d.Origin.State != incidents.DiagnosisNotKnown || !strings.Contains(d.Origin.Reason, "several places") {
			t.Fatalf("origin = %+v, want Not known: several places", d.Origin)
		}
		o := originOf(t, d)
		if len(o.Candidates) != 2 || o.Candidates[0].Traces != 5 || o.Candidates[1].Traces != 5 {
			t.Fatalf("candidates = %+v, want both apps with 5 traces", o.Candidates)
		}
		for _, name := range []string{"Chatty", "Payments"} {
			if !strings.Contains(d.Origin.Reason, name) {
				t.Fatalf("reason %q should list %s", d.Origin.Reason, name)
			}
		}
		if d.SuspectDeploy.State != incidents.DiagnosisNotKnown || d.Code.State != incidents.DiagnosisNotKnown {
			t.Fatalf("suspect = %+v, code = %+v, want Not known with no Origin", d.SuspectDeploy, d.Code)
		}
	})

	t.Run("an Incident with no failing requests has no Origin yet", func(t *testing.T) {
		f := newOriginFixture(t)
		d := f.diagnosis(t)
		if d.Origin.State != incidents.DiagnosisNotKnown || d.Origin.Reason != "No failing request to follow yet" {
			t.Fatalf("origin = %+v, want Not known until a failing request is walked", d.Origin)
		}
		if lines := d.Lines(); len(lines) != 0 {
			t.Errorf("notification lines = %q, want none before the Origin is known", lines)
		}
		if o := originOf(t, d); o.AppID != f.seed.AppID || o.FailingTraces != 0 {
			t.Fatalf("origin detail = %+v", o)
		}
	})

	t.Run("a server-caused 412 from the callee counts as failing", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		fp := fingerprint.Response(412, "Insufficient disk space")
		if _, err := f.pool.Exec(f.ctx, `INSERT INTO issues (id, project_id, app_id, fingerprint, fingerprint_version, source, title, status_code, server_caused, first_seen, last_seen)
			VALUES ($1, $2, $3, $4, 1, 'response', '412 Insufficient disk space', 412, 'confirmed', $5, $5)`,
			uuid.New(), f.seed.ProjectID, f.payments, fp, f.started); err != nil {
			t.Fatal(err)
		}
		f.cascade(t, 6, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 412, "Insufficient disk space"})
		d := f.diagnosis(t)

		if o := originOf(t, d); d.Origin.State != incidents.DiagnosisFound || o.AppID != f.payments || o.Share != 1 {
			t.Fatalf("origin = %+v / %+v, want Payments for every trace", d.Origin, o)
		}
	})

	t.Run("a 412 that is not server-caused leaves the caller as the Origin", func(t *testing.T) {
		f := newOriginFixture(t)
		gateway := f.seed.AppID
		f.cascade(t, 6, hop{gateway, "/checkout", 503, ""}, hop{f.chatty, "/orders", 502, ""}, hop{f.payments, "/charge", 412, "Insufficient disk space"})
		d := f.diagnosis(t)

		if o := originOf(t, d); o.AppID != f.chatty {
			t.Fatalf("origin = %+v, want Chatty, whose call failed on a client error", o)
		}
	})
}

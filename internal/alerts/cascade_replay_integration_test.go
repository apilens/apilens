//go:build integration && acceptance

// Run with: task test:acceptance:cascade.

package alerts

// Cascade acceptance replay (Incidents v2, ticket 17): a synthesized outage in
// which Chatty fails because Payments does. It replays about forty minutes
// through the real rules, the Impact, Cause, Deploy inference and Evidence
// jobs, and the notification harness, and checks the Diagnosis of both
// Incidents as the product exposes it.

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/riverqueue/river"

	"github.com/apilens/apilens/internal/controlplane/bootstrap"
	"github.com/apilens/apilens/internal/controlplane/store/db"
	"github.com/apilens/apilens/internal/deploys"
	"github.com/apilens/apilens/internal/email"
	"github.com/apilens/apilens/internal/fingerprint"
	"github.com/apilens/apilens/internal/incidents"
	"github.com/apilens/apilens/internal/issues"
	"github.com/apilens/apilens/internal/migrations"
	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/ch"
	"github.com/apilens/apilens/internal/platform/config"
	"github.com/apilens/apilens/internal/platform/jobs"
	"github.com/apilens/apilens/internal/stacktrace"
	"github.com/apilens/apilens/internal/testutil"
)

const (
	cascadeHistory     = 90 // minutes of healthy traffic before payments v5
	cascadeV5Healthy   = 4  // minutes v5 serves before it starts failing
	cascadeFailUntil   = 20 // v5 is fixed from this minute
	cascadeEnd         = 45
	cascadeChattyV2At  = -10
	cascadePaymentsSHA = "5e5e5e5aaaa1"
	cascadeChattyRepo  = "https://github.com/example/chatty"
	cascadePayRepo     = "https://github.com/example/payments"
	cascadeCharge      = "Traceback (most recent call last):\n" +
		"  File \"/usr/lib/python3.12/site-packages/stripe/api.py\", line 9, in post\n    resp = send()\n" +
		"  File \"/app/billing/charge.py\", line 88, in charge\n    gateway.post(amount)\n" +
		"ValueError: card declined"
)

type cascadeIncident struct {
	ID    uuid.UUID
	Ref   int32
	State string
}

func TestCascadeAcceptanceReplay(t *testing.T) {
	ctx := context.Background()
	logger := testutil.Logger(t)
	pool := testutil.MigratedPostgres(t)
	chCfg := testutil.ClickHouse(t)
	if err := migrations.UpClickHouse(ctx, chCfg, logger); err != nil {
		t.Fatal(err)
	}
	conn, err := ch.Connect(ctx, chCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	seed, err := bootstrap.Seed(ctx, pool, bootstrap.Options{OrgSlug: "acme", ProjectSlug: "shop", AppSlug: "chatty", Environment: "production"})
	if err != nil {
		t.Fatal(err)
	}
	chatty, payments := seed.AppID, uuid.New()
	q := db.New(pool)
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE environments SET is_production = true WHERE project_id = $1 AND name = 'production'`, []any{seed.ProjectID}},
		{`INSERT INTO apps (id, project_id, slug, name) VALUES ($1, $2, 'payments', 'Payments')`, []any{payments, seed.ProjectID}},
		{`UPDATE apps SET repository_url = $2 WHERE id = $1`, []any{chatty, cascadeChattyRepo}},
		{`UPDATE apps SET repository_url = $2, path_from = '/app/' WHERE id = $1`, []any{payments, cascadePayRepo}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	t0 := time.Now().UTC().Truncate(time.Hour).Add(-3 * time.Hour)
	minute := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	cascadeTraffic(t, ctx, conn, seed.ProjectID, chatty, payments, minute)

	reg := jobs.NewRegistry()
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[NotifyArgs]) error { return nil }))
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[DeliverArgs]) error { return nil }))
	jobs.Register(reg, river.WorkFunc(func(context.Context, *river.Job[email.SendArgs]) error { return nil }))
	jc, err := jobs.New(pool, config.JobsConfig{}, reg, time.Second, logger, prometheus.NewRegistry())
	if err != nil {
		t.Fatal(err)
	}
	sealer := testSealer(t)
	receiver := newRecorder(t)
	channel := uuid.New()
	sealed, err := SealChannelConfig(sealer, channel, json.RawMessage(`{"url":"`+receiver.URL+`/hook","secret":"whsec_0123456789abcdef"}`))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := q.CreateNotificationChannel(ctx, db.CreateNotificationChannelParams{
		ID: channel, ProjectID: seed.ProjectID, Type: string(ChannelWebhook), Name: "hook", ConfigEnc: sealed,
	}); err != nil {
		t.Fatal(err)
	}

	clock := minute(0)
	now := func() time.Time { return clock }
	reader := incidents.NewReader(conn)
	refresher := incidents.NewRefresher(pool, reader, logger, incidents.RefreshOptions{Now: now})
	capturer := incidents.NewCapturer(pool, reader, logger, incidents.CaptureOptions{Now: now})
	upkeep := issues.New(pool, conn, logger, issues.Options{Now: now})
	inferrer := deploys.New(pool, conn, logger, deploys.Options{Now: now})
	notifier := NewNotifier(pool, jc, NotifierOptions{
		PublicUIURL: "https://app.example.com", Sealer: sealer, Poster: NewPoster(PosterOptions{Client: receiver.Client()}),
		Now: now, Evidence: capturer,
	}, logger, nil)
	evaluator := NewEvaluator(conn, pool, logger, prometheus.NewRegistry()).WithNotifications(jc)

	every := int32(60)
	newRule := func(app uuid.UUID, name string) Rule {
		row, err := q.CreateAlertRule(ctx, db.CreateAlertRuleParams{
			ID: uuid.New(), ProjectID: seed.ProjectID, AppID: app, Environment: "production",
			Name: name, Metric: string(MetricServerErrorRate), Condition: string(ConditionGT),
			Threshold: 0.5, WindowS: 60, EveryS: &every, NotifyAfterS: 120, ResolveAfterS: 120,
			Filters: []byte("{}"), ChannelIds: []uuid.UUID{channel}, Enabled: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		return Rule{
			ID: row.ID, ProjectID: seed.ProjectID, AppID: app, Environment: "production", Metric: MetricServerErrorRate,
			Condition: ConditionGT, Threshold: 0.5, WindowS: 60, NotifyAfterS: 120, ResolveAfterS: 120,
		}
	}
	// Payments is evaluated first: both Incidents open in the same minute.
	rules := []Rule{newRule(payments, "Payments errors"), newRule(chatty, "Chatty errors")}

	work := func() {
		t.Helper()
		for _, kind := range []string{"alerts.notify", "alerts.deliver"} {
			rows, err := pool.Query(ctx, `DELETE FROM river_job WHERE kind = $1 RETURNING args`, kind)
			if err != nil {
				t.Fatal(err)
			}
			var args [][]byte
			for rows.Next() {
				var b []byte
				if err := rows.Scan(&b); err != nil {
					t.Fatal(err)
				}
				args = append(args, b)
			}
			rows.Close()
			for _, b := range args {
				if kind == "alerts.notify" {
					var a NotifyArgs
					if err := json.Unmarshal(b, &a); err != nil {
						t.Fatal(err)
					}
					if _, err := notifier.FanOut(ctx, a); err != nil {
						t.Fatalf("fan out %s: %v", a.Notification, err)
					}
					continue
				}
				var a DeliverArgs
				if err := json.Unmarshal(b, &a); err != nil {
					t.Fatal(err)
				}
				if _, err := notifier.Deliver(ctx, a); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	for m := 0; m <= cascadeEnd; m++ {
		clock = minute(m)
		for _, r := range rules {
			if _, _, err := evaluator.EvaluateAndRecord(ctx, r, clock); err != nil {
				t.Fatalf("minute %d: %v", m, err)
			}
		}
		if _, err := evaluator.ResolveQuietIncidents(ctx, clock); err != nil {
			t.Fatalf("minute %d sweep: %v", m, err)
		}
		for name, run := range map[string]func(context.Context) error{
			"deploys": inferrer.Run, "issues": upkeep.Run, "refresh": refresher.Run, "capture": capturer.Run,
		} {
			if err := run(ctx); err != nil {
				t.Fatalf("minute %d %s: %v", m, name, err)
			}
		}
		work()
	}

	incidentOf := func(app uuid.UUID) cascadeIncident {
		t.Helper()
		var inc cascadeIncident
		if err := pool.QueryRow(ctx, `SELECT id, ref, state FROM incidents WHERE project_id = $1 AND $2 = ANY(app_ids)`, seed.ProjectID, app).
			Scan(&inc.ID, &inc.Ref, &inc.State); err != nil {
			t.Fatalf("incident of %s: %v", app, err)
		}
		return inc
	}
	var total int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM incidents WHERE project_id = $1`, seed.ProjectID).Scan(&total); err != nil || total != 2 {
		t.Fatalf("%d incidents (%v), want exactly Chatty's and Payments'", total, err)
	}
	chattyInc, paymentsInc := incidentOf(chatty), incidentOf(payments)
	for _, inc := range []cascadeIncident{chattyInc, paymentsInc} {
		if inc.State != "resolved" {
			t.Fatalf("incident %s is %s, want resolved after recovery", incidents.Reference(inc.Ref), inc.State)
		}
	}

	paymentsRef := incidents.Reference(paymentsInc.Ref)
	view, err := incidents.LoadEvidence(ctx, pool, chattyInc.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !view.Frozen || view.Diagnosis == nil {
		t.Fatalf("Chatty's evidence frozen = %v, diagnosis = %v, want a frozen Diagnosis", view.Frozen, view.Diagnosis)
	}
	d := view.Diagnosis

	t.Run("Chatty's Origin is Payments, linked to its Incident", func(t *testing.T) {
		if d.Origin.State != incidents.DiagnosisFound || !strings.Contains(d.Origin.Reason, "Payments ("+paymentsRef+")") {
			t.Fatalf("origin = %+v, want Found naming Payments (%s)", d.Origin, paymentsRef)
		}
		if d.OriginDetail == nil || d.OriginDetail.AppID != payments {
			t.Fatalf("origin detail = %+v, want the Payments app", d.OriginDetail)
		}
		links, err := incidents.LoadLinks(ctx, pool, chattyInc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(links) != 1 || links[0].ID != paymentsInc.ID || links[0].Direction != incidents.LinkToOrigin || links[0].Kind != incidents.LinkOrigin {
			t.Fatalf("Chatty's links = %+v, want one origin link to Payments' Incident", links)
		}
		back, err := incidents.LoadLinks(ctx, pool, paymentsInc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if len(back) != 1 || back[0].ID != chattyInc.ID || back[0].Direction != incidents.LinkAffects {
			t.Fatalf("Payments' links = %+v, want Chatty's Incident in its affects", back)
		}
		if len(view.Links) != 1 || view.Links[0].ID != paymentsInc.ID {
			t.Fatalf("frozen Evidence links = %+v, want the link kept", view.Links)
		}
	})

	t.Run("the Suspect deploy is Payments v5, side by side, and not Chatty's v2", func(t *testing.T) {
		if d.SuspectDeploy.State != incidents.DiagnosisFound || !strings.Contains(d.SuspectDeploy.Reason, "v5") {
			t.Fatalf("suspect deploy = %+v, want Found naming v5", d.SuspectDeploy)
		}
		if len(d.Deploys) != 1 || d.Deploys[0].Release != "v5" || !d.Deploys[0].Suspect || d.Deploys[0].Basis != incidents.BasisSideBySide {
			t.Fatalf("candidates = %+v, want only v5, side by side", d.Deploys)
		}
		raw, _ := json.Marshal(d.SuspectDeploy)
		deployed, _ := json.Marshal(d.Deploys)
		for _, banned := range []string{"v2", "abc123"} {
			if strings.Contains(string(raw), banned) || strings.Contains(string(deployed), banned) {
				t.Fatalf("Chatty's own %s is named in the suspect deploy: %s %s", banned, raw, deployed)
			}
		}
	})

	t.Run("the code row is Payments' frame with a link at Payments' commit", func(t *testing.T) {
		if d.Code.State != incidents.DiagnosisFound || !strings.Contains(d.Code.Reason, "charge.py:88") {
			t.Fatalf("code = %+v, want Found at charge.py:88", d.Code)
		}
		if d.Code.Stack == nil || d.Code.Stack.Links == nil {
			t.Fatalf("code stack = %+v, want its link template", d.Code.Stack)
		}
		if l := d.Code.Stack.Links; l.Repository != cascadePayRepo || l.Commit != cascadePaymentsSHA {
			t.Fatalf("links = %+v, want Payments' repository at commit %s", l, cascadePaymentsSHA)
		}
		want := cascadePayRepo + "/blob/" + cascadePaymentsSHA + "/billing/charge.py#L88"
		var got string
		for _, e := range d.Code.Stack.Stack.Exceptions {
			for _, f := range e.Frames {
				if f.InApp && f.URL != "" {
					got = f.URL
				}
			}
		}
		if got != want {
			t.Fatalf("frame url = %q, want %q", got, want)
		}
	})

	t.Run("each Incident gets exactly one opened notification with the Diagnosis lines", func(t *testing.T) {
		type payload struct {
			Type     string `json:"type"`
			Incident struct {
				Reference string               `json:"reference"`
				Diagnosis *incidents.Diagnosis `json:"diagnosis"`
			} `json:"incident"`
		}
		opened, resolved := map[string][]*incidents.Diagnosis{}, map[string][]*incidents.Diagnosis{}
		for _, r := range receiver.requests() {
			var p payload
			if err := json.Unmarshal(r.Body, &p); err != nil {
				t.Fatal(err)
			}
			switch p.Type {
			case "incident.opened":
				opened[p.Incident.Reference] = append(opened[p.Incident.Reference], p.Incident.Diagnosis)
			case "incident.resolved":
				resolved[p.Incident.Reference] = append(resolved[p.Incident.Reference], p.Incident.Diagnosis)
			}
		}
		for _, inc := range []cascadeIncident{chattyInc, paymentsInc} {
			ref := incidents.Reference(inc.Ref)
			if len(opened[ref]) != 1 || len(resolved[ref]) != 1 {
				t.Fatalf("%s got %d opened and %d resolved notifications, want one of each", ref, len(opened[ref]), len(resolved[ref]))
			}
			if opened[ref][0] == nil || len(opened[ref][0].Lines()) == 0 {
				t.Fatalf("%s opened notification carries no Diagnosis lines: %+v", ref, opened[ref][0])
			}
		}
		chattyRef := incidents.Reference(chattyInc.Ref)
		lines := strings.Join(opened[chattyRef][0].Lines(), "\n")
		for _, want := range []string{"Likely origin: ", "Payments (" + paymentsRef + ")", "Suspect deploy: ", "v5", "Code: ", "charge.py:88"} {
			if !strings.Contains(lines, want) {
				t.Fatalf("Chatty's opened lines lack %q:\n%s", want, lines)
			}
		}
		if strings.Contains(lines, "v2") {
			t.Fatalf("Chatty's v2 is named in the opened lines:\n%s", lines)
		}
	})

	t.Run("after recovery the frozen Evidence keeps the Diagnosis and the link", func(t *testing.T) {
		for _, inc := range []cascadeIncident{chattyInc, paymentsInc} {
			v, err := incidents.LoadEvidence(ctx, pool, inc.ID, 0)
			if err != nil || !v.Frozen || v.Diagnosis == nil {
				t.Fatalf("%s evidence: frozen %v, diagnosis %v, err %v", incidents.Reference(inc.Ref), v.Frozen, v.Diagnosis, err)
			}
			if len(v.Links) != 1 {
				t.Fatalf("%s frozen links = %+v, want its link kept", incidents.Reference(inc.Ref), v.Links)
			}
		}
		if len(d.Lines()) < 3 {
			t.Fatalf("frozen Chatty lines = %v, want origin, suspect deploy and code", d.Lines())
		}
	})
}

// cascadeTraffic writes the whole scenario: fifty traces a minute in which
// Chatty calls Payments. Before minute 0 Payments v4 serves them all; from
// minute 0 v5 takes forty of fifty, serves four minutes, then returns 503 until
// minute cascadeFailUntil, while v4 keeps serving the other ten healthy.
// Chatty moves from v1 to v2 (commit abc123) ten minutes before minute 0.
func cascadeTraffic(t *testing.T, ctx context.Context, conn driver.Conn, project, chatty, payments uuid.UUID, minute func(int) time.Time) {
	t.Helper()
	const callsPerMinute, toV5 = 50, 40
	var requests []pipeline.RequestRow
	var spans []pipeline.SpanRow
	var logs []pipeline.LogRow
	seq := 0
	excFingerprint := fingerprint.OfLog("ValueError: card declined", cascadeCharge, "")
	for m := -cascadeHistory; m <= cascadeEnd; m++ {
		for i := 0; i < callsPerMinute; i++ {
			seq++
			at := minute(m).Add(time.Duration(i) * time.Second)
			trace := fmt.Sprintf("%032x", seq)
			chattyRelease, chattyCommit := "v1", "abc000"
			if m >= cascadeChattyV2At {
				chattyRelease, chattyCommit = "v2", "abc123"
			}
			payRelease, payCommit := "v4", "4d4d4d4bbbb2"
			if m >= 0 && i < toV5 {
				payRelease, payCommit = "v5", cascadePaymentsSHA
			}
			failing := payRelease == "v5" && m >= cascadeV5Healthy && m < cascadeFailUntil
			payStatus, chattyStatus, spanStatus := uint16(200), uint16(200), "ok"
			if failing {
				payStatus, chattyStatus, spanStatus = 503, 502, "error"
			}
			server := func(app uuid.UUID, id, parent string, status uint16, name string, spanStatus string) pipeline.SpanRow {
				return pipeline.SpanRow{
					ProjectID: project, AppID: app, Environment: "production", Timestamp: at, TraceID: trace, SpanID: id,
					ParentSpanID: parent, Name: name, Kind: "server", DurationMs: 40, Status: spanStatus, StatusCode: status, Attributes: map[string]string{},
				}
			}
			chattySpan, call, paySpan := fmt.Sprintf("%016x", seq*3), fmt.Sprintf("%016x", seq*3+1), fmt.Sprintf("%016x", seq*3+2)
			requests = append(requests,
				pipeline.RequestRow{
					ProjectID: project, AppID: chatty, Environment: "production", Timestamp: at, Method: "POST", Path: "/orders", RawPath: "/orders",
					StatusCode: chattyStatus, ResponseTimeMs: 40, Sampled: true, Release: chattyRelease, Commit: chattyCommit, TraceID: trace, SpanID: chattySpan,
				},
				pipeline.RequestRow{
					ProjectID: project, AppID: payments, Environment: "production", Timestamp: at, Method: "POST", Path: "/charge", RawPath: "/charge",
					StatusCode: payStatus, ResponseTimeMs: 20, Sampled: true, Release: payRelease, Commit: payCommit, TraceID: trace, SpanID: paySpan,
				})
			spans = append(spans,
				server(chatty, chattySpan, "", chattyStatus, "POST /orders", spanStatus),
				pipeline.SpanRow{
					ProjectID: project, AppID: chatty, Environment: "production", Timestamp: at, TraceID: trace, SpanID: call,
					ParentSpanID: chattySpan, Name: "POST /charge", Kind: "http", DurationMs: 30, Status: spanStatus, StatusCode: payStatus,
					Attributes: map[string]string{"http.url": "http://payments.internal/charge", "http.method": "POST"},
				},
				server(payments, paySpan, call, payStatus, "POST /charge", spanStatus))
			if failing {
				// The failing request carries the exception's Fingerprint, so
				// the exception's Issue is the Cause, as the Incidents v2 suites assume.
				requests[len(requests)-1].Fingerprint, requests[len(requests)-1].FingerprintVersion = excFingerprint, fingerprint.Version
				logs = append(logs, pipeline.LogRow{
					ProjectID: project, AppID: payments, Environment: "production", Timestamp: at, Level: "ERROR",
					Message: "ValueError: card declined", LoggerName: "apilens.exception", EndpointMethod: "POST", EndpointPath: "/charge",
					StatusCode: payStatus, TraceID: trace, SpanID: paySpan, Payload: cascadeCharge, Release: payRelease, Commit: payCommit,
					Fingerprint: excFingerprint, FingerprintVersion: fingerprint.Version,
					Frames: stacktrace.Parse(cascadeCharge).JSON(),
				})
			}
		}
	}
	ins := pipeline.ClickHouseInserters(conn)
	if err := ins.Requests(ctx, requests); err != nil {
		t.Fatal(err)
	}
	if err := ins.Spans(ctx, spans); err != nil {
		t.Fatal(err)
	}
	if err := ins.Logs(ctx, logs); err != nil {
		t.Fatal(err)
	}
}

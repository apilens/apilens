package query

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
)

type traceSummaryOutput struct {
	Body struct {
		TraceID        string        `json:"trace_id" doc:"The trace id asked for."`
		Start          time.Time     `json:"start" doc:"Start of the first stored span; without spans, of the first request, else the time of the first log."`
		DurationMs     float64       `json:"duration_ms" doc:"Duration of the root span when it was stored, else the time from the first stored span's start to the last one's end. Without spans, the first request's response time; 0 for a trace with logs only."`
		Status         string        `json:"status" enum:"ok,error" doc:"error when a stored span failed or, without spans, when a request answered 500 or above; ok otherwise."`
		Spans          uint64        `json:"spans" doc:"Spans stored for the trace; not cut at the limit of the light trace."`
		Errors         uint64        `json:"errors" doc:"Stored spans that failed."`
		Logs           uint64        `json:"logs" doc:"Logs stored for the trace; not cut at the limit of the light trace."`
		Issues         uint64        `json:"issues" doc:"Distinct error groups among the trace's error logs (ERROR and above, by fingerprint), as the Errors page groups them."`
		Release        string        `json:"release" doc:"Release the spans were recorded with (the latest stored), else the first request's; empty when none was sent."`
		Client         string        `json:"client" doc:"User agent of the trace's first API request (the browser, SDK or tool that called); empty without requests."`
		Browser        *traceBrowser `json:"browser" required:"true" doc:"The page view of the browser that made the trace's request, when real user monitoring linked one (a fetch or XHR call carried the trace id); null otherwise."`
		HasRoot        bool          `json:"has_root" doc:"Whether the span without a parent was stored; false for a trace whose start was sampled out or happened in another system."`
		RootName       string        `json:"root_name" doc:"Name of the root span; empty when it was not stored."`
		RootStatusCode uint16        `json:"root_status_code" doc:"HTTP status code of the root span; 0 when it has none or was not stored."`
		Environment    string        `json:"environment" doc:"Environment of the apps that recorded the spans, else of the first request, else of the first log."`
		Services       []string      `json:"services" nullable:"false" doc:"Services that recorded the spans, sorted."`
		DBCalls        uint64        `json:"db_calls" doc:"Database calls among the stored spans."`
		DBMs           float64       `json:"db_ms" doc:"Their summed duration, in milliseconds."`
		HTTPCalls      uint64        `json:"http_calls" doc:"Outbound HTTP calls among the stored spans."`
		HTTPMs         float64       `json:"http_ms" doc:"Their summed duration, in milliseconds."`

		Requests          []traceRequest            `json:"requests" nullable:"false" doc:"API requests of the trace in the project, in the order they started (at most 20). The first is usually the request that started the trace."`
		Attribution       traceAttribution          `json:"attribution" doc:"What the trace is: the trace of an API request, of a background job, or of neither, with the reason when the stored data gives one."`
		PerformanceIssues []TracePerformanceFinding `json:"performance_issues" nullable:"false" doc:"Performance findings in the trace, in span order, each on its offender span and with its Issue (at most 50). Empty until the trace has been scanned, a few minutes after it was stored."`

		RangeLimited bool `json:"range_limited" doc:"True when only rows within a day of start were read, so the trace may have more than is answered here; read it without start for all of it. False without start, and when nothing was found near start and every stored day was read."`
	}
}

// traceBrowser is the page view whose fetch or XHR call started the trace,
// from real user monitoring, with that view's web vitals.
type traceBrowser struct {
	ViewPath       string       `json:"view_path" doc:"Path of the page the call was made from."`
	BrowserName    string       `json:"browser_name" doc:"Browser, e.g. Chrome."`
	BrowserVersion string       `json:"browser_version" doc:"Browser version."`
	OSName         string       `json:"os_name" doc:"Operating system."`
	ViewStart      *time.Time   `json:"view_start" doc:"When the page view began: navigation start for a document load (web vitals are counted from it), the route change otherwise; null when the view's start was not received."`
	Vitals         []traceVital `json:"vitals" nullable:"false" doc:"The view's web vitals, the latest value of each (LCP, INP, CLS, FCP, TTFB)."`
	Call           traceCall    `json:"call" doc:"The fetch or XHR call that started the trace: the trace's root, which the browser recorded (its span is not stored with the server's spans)."`
}

// traceCall is the browser call behind a trace, as real user monitoring recorded it.
type traceCall struct {
	SpanID     string    `json:"span_id" doc:"The call's span id, sent in its traceparent header: the parent of the server's first span."`
	Method     string    `json:"method" doc:"HTTP method."`
	URLHost    string    `json:"url_host" doc:"Host of the called URL."`
	URLPath    string    `json:"url_path" doc:"Path of the called URL, without its query string."`
	StatusCode int       `json:"status_code" doc:"HTTP status; 0 when the call got no response."`
	Start      time.Time `json:"start" doc:"When the page made the call."`
	DurationMs float64   `json:"duration_ms" doc:"How long the page waited for the answer, in milliseconds."`
}

// traceVital is one web vital of a view: milliseconds, or a layout shift score for CLS.
type traceVital struct {
	Name  string  `json:"name" enum:"LCP,INP,CLS,FCP,TTFB" doc:"Which web vital."`
	Value float64 `json:"value" doc:"Milliseconds, or the layout shift score for CLS."`
}

// spanTotals is one trace's stored spans folded to a row.
type spanTotals struct {
	count, errors    uint64
	first, last, end time.Time // first start, last start, last end
	services         []string
	environment      string
	hasRoot          bool
	rootName         string
	rootMs           float64
	rootStatus       uint16
	dbCalls          uint64
	dbMs             float64
	httpCalls        uint64
	httpMs           float64
	release          string
}

// logTotals counts one trace's stored logs and describes the first.
type logTotals struct {
	count       uint64
	issues      uint64
	first       time.Time
	environment string
}

func (s *Service) traceSummary(ctx context.Context, in *TraceReadInput) (*traceSummaryOutput, error) {
	out := &traceSummaryOutput{}
	limited, err := s.readTrace(ctx, *in, "no spans, logs or requests for this trace in the project",
		func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error) {
			var (
				spans    spanTotals
				logs     logTotals
				requests []traceRequest
				findings []TracePerformanceFinding
				client   requestClient
				browser  *traceBrowser
			)
			g, gctx := errgroup.WithContext(ctx)
			g.Go(func() (err error) { spans, err = s.traceSpanTotals(gctx, project, in.TraceID, b); return err })
			g.Go(func() (err error) { logs, err = s.traceLogTotals(gctx, project, in.TraceID, b); return err })
			g.Go(func() (err error) { requests, err = s.traceRequests(gctx, project, in.TraceID, &b); return err })
			g.Go(func() (err error) { client, err = s.traceClient(gctx, project, in.TraceID, b); return err })
			g.Go(func() (err error) { browser, err = s.traceBrowserView(gctx, project, in.TraceID, b); return err })
			g.Go(func() error {
				var err error
				if findings, err = s.tracePerformanceFindings(gctx, project, in.TraceID, &b); err != nil {
					if gctx.Err() != nil {
						return err // another read failed, or the caller left
					}
					// The summary stays whole without its findings, as the whole trace does.
					slog.Warn("performance findings of trace unavailable", "error", err)
					findings = []TracePerformanceFinding{}
				}
				return nil
			})
			if err := g.Wait(); err != nil {
				return false, err
			}
			if spans.count == 0 && logs.count == 0 && len(requests) == 0 {
				return false, nil
			}
			attribution, err := s.attributeTrace(ctx, project, in.TraceID, requests, spans.count > 0, spans.first, &spans.last)
			if err != nil {
				return false, err
			}
			out.Body.TraceID = in.TraceID
			out.describe(spans, logs, requests)
			out.Body.Client, out.Body.Browser = client.userAgent, browser
			if out.Body.Release == "" {
				out.Body.Release = client.release
			}
			out.Body.Attribution, out.Body.PerformanceIssues = attribution, findings
			return true, nil
		})
	if err != nil {
		return nil, err
	}
	out.Body.RangeLimited = limited
	return out, nil
}

// describe fills in what the trace's spans, requests and logs say about it,
// with the meanings the traces list gives them (traceRow).
func (o *traceSummaryOutput) describe(spans spanTotals, logs logTotals, requests []traceRequest) {
	d := &o.Body
	d.Spans, d.Errors, d.Logs, d.Issues, d.Requests = spans.count, spans.errors, logs.count, logs.issues, requests
	d.Release = spans.release
	d.HasRoot, d.RootName, d.RootStatusCode = spans.hasRoot, spans.rootName, spans.rootStatus
	d.DBCalls, d.DBMs, d.HTTPCalls, d.HTTPMs = spans.dbCalls, round2(spans.dbMs), spans.httpCalls, round2(spans.httpMs)
	d.Services = spans.services
	if d.Services == nil {
		d.Services = []string{}
	}
	d.Status = "ok"
	switch {
	case spans.count > 0:
		d.Start, d.Environment = spans.first.UTC(), spans.environment
		if spans.hasRoot {
			d.DurationMs = round2(spans.rootMs)
		} else {
			d.DurationMs = round2(float64(spans.end.Sub(spans.first).Microseconds()) / 1000)
		}
		if spans.errors > 0 {
			d.Status = "error"
		}
	case len(requests) > 0:
		d.Start, d.Environment, d.DurationMs = requests[0].Timestamp.UTC(), requests[0].Environment, round2(requests[0].ResponseTimeMs)
		for _, r := range requests {
			if r.StatusCode >= http.StatusInternalServerError {
				d.Status = "error"
				break
			}
		}
	default:
		d.Start, d.Environment = logs.first.UTC(), logs.environment
	}
}

// traceSpanTotals folds the stored spans of one trace to a row, as the
// api_traces view folds them for the list: a span counts for at most a day,
// and of several roots the greatest values are kept.
func (s *Service) traceSpanTotals(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) (spanTotals, error) {
	var t spanTotals
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return t, internalError("trace span totals", err)
	}
	// The aliases never reuse a column name: one that did would shadow the
	// column inside the other aggregates.
	var hasRoot uint8
	err = s.ch.QueryRow(ctx, `
		SELECT count() AS s_count, countIf(status = 'error') AS s_errors, min(timestamp) AS s_first, max(timestamp) AS s_last,
		       max(addMicroseconds(timestamp, toInt64(least(duration_ms, 86400000) * 1000))) AS s_end,
		       arraySort(groupUniqArrayIf(toString(service_name), service_name != '')) AS s_services,
		       max(toString(environment)) AS s_env,
		       max(toUInt8(parent_span_id = '')) AS s_has_root, max(if(parent_span_id = '', name, '')) AS s_root_name,
		       max(if(parent_span_id = '', duration_ms, 0)) AS s_root_ms, max(if(parent_span_id = '', status_code, 0)) AS s_root_status,
		       countIf(dep_kind = 'db') AS s_db_calls, sumIf(duration_ms, dep_kind = 'db') AS s_db_ms,
		       countIf(dep_kind = 'http') AS s_http_calls, sumIf(duration_ms, dep_kind = 'http') AS s_http_ms,
		       argMaxIf(toString(release), timestamp, release != '') AS s_release
		FROM api_spans WHERE `+where, args...).Scan(&t.count, &t.errors, &t.first, &t.last, &t.end, &t.services, &t.environment,
		&hasRoot, &t.rootName, &t.rootMs, &t.rootStatus, &t.dbCalls, &t.dbMs, &t.httpCalls, &t.httpMs, &t.release)
	if err != nil {
		return t, internalError("trace span totals", err)
	}
	t.hasRoot = hasRoot != 0
	return t, nil
}

func (s *Service) traceLogTotals(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) (logTotals, error) {
	var t logTotals
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return t, internalError("trace log totals", err)
	}
	err = s.ch.QueryRow(ctx, `
		SELECT count() AS l_count, min(timestamp) AS l_first, argMin(toString(environment), timestamp) AS l_env,
		       uniqExactIf(fingerprint, upper(toString(level)) IN ('ERROR', 'CRITICAL', 'FATAL') AND fingerprint != '') AS l_issues
		FROM api_logs WHERE `+where, args...).Scan(&t.count, &t.first, &t.environment, &t.issues)
	return t, wrapErr("trace log totals", err)
}

// requestClient is what the trace's API requests say about who called: the
// first one's user agent, and the release of the first that sent one.
type requestClient struct{ userAgent, release string }

func (s *Service) traceClient(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) (requestClient, error) {
	var c requestClient
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return c, internalError("trace client", err)
	}
	err = s.ch.QueryRow(ctx, `
		SELECT argMin(toString(user_agent), timestamp), argMinIf(toString(release), timestamp, release != '')
		FROM api_requests WHERE `+where, args...).Scan(&c.userAgent, &c.release)
	return c, wrapErr("trace client", err)
}

// traceBrowserView finds the page view whose fetch or XHR call carried the
// trace id (real user monitoring), with the latest value of each of its web
// vitals; nil when no call carried it.
func (s *Service) traceBrowserView(ctx context.Context, project uuid.UUID, traceID string, bounds traceBounds) (*traceBrowser, error) {
	where, args, err := traceWhere(project, traceID, bounds)
	if err != nil {
		return nil, internalError("trace browser view", err)
	}
	var (
		viewID string
		b      traceBrowser
		n      uint64
		status uint16
	)
	err = s.ch.QueryRow(ctx, `
		SELECT count(), argMin(toString(view_id), timestamp), argMin(view_path, timestamp), argMin(toString(browser_name), timestamp),
		       argMin(toString(browser_version), timestamp), argMin(toString(os_name), timestamp),
		       argMin(span_id, timestamp), argMin(toString(method), timestamp), argMin(toString(url_host), timestamp),
		       argMin(url_path, timestamp), argMin(status_code, timestamp), min(timestamp), argMin(duration_ms, timestamp)
		FROM rum_events WHERE `+where+` AND type = 'resource'`, args...).Scan(&n, &viewID, &b.ViewPath, &b.BrowserName, &b.BrowserVersion, &b.OSName,
		&b.Call.SpanID, &b.Call.Method, &b.Call.URLHost, &b.Call.URLPath, &status, &b.Call.Start, &b.Call.DurationMs)
	if err != nil {
		return nil, internalError("trace browser view", err)
	}
	if n == 0 || viewID == "" {
		return nil, nil
	}
	b.Call.StatusCode = int(status)
	b.Call.Start = b.Call.Start.UTC()
	scope, vargs, err := chsql.Scope(traceDataset, traceSource, project, bounds.from, bounds.to)
	if err != nil {
		return nil, internalError("trace browser vitals", err)
	}
	var (
		start time.Time
		seen  uint64
	)
	if err := s.ch.QueryRow(ctx, `
		SELECT count(), min(timestamp) FROM rum_events
		WHERE `+strings.Join(scope, " AND ")+` AND view_id = toUUID(?) AND type = 'view'`, append(vargs, viewID)...).Scan(&seen, &start); err != nil {
		return nil, internalError("trace browser view start", err)
	}
	if seen > 0 {
		at := start.UTC()
		b.ViewStart = &at
	}
	rows, err := s.ch.Query(ctx, `
		SELECT toString(vital_name), argMax(vital_value, timestamp) FROM rum_events
		WHERE `+strings.Join(scope, " AND ")+` AND view_id = toUUID(?) AND type = 'vital' GROUP BY vital_name ORDER BY vital_name`, append(vargs, viewID)...)
	if err != nil {
		return nil, internalError("trace browser vitals", err)
	}
	defer func() { _ = rows.Close() }()
	b.Vitals = []traceVital{}
	for rows.Next() {
		var v traceVital
		if err := rows.Scan(&v.Name, &v.Value); err != nil {
			return nil, internalError("trace browser vitals scan", err)
		}
		b.Vitals = append(b.Vitals, v)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace browser vitals rows", err)
	}
	return &b, nil
}

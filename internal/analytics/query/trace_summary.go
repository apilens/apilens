package query

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

type traceSummaryOutput struct {
	Body struct {
		TraceID        string    `json:"trace_id" doc:"The trace id asked for."`
		Start          time.Time `json:"start" doc:"Start of the first stored span; without spans, of the first request, else the time of the first log."`
		DurationMs     float64   `json:"duration_ms" doc:"Duration of the root span when it was stored, else the time from the first stored span's start to the last one's end. Without spans, the first request's response time; 0 for a trace with logs only."`
		Status         string    `json:"status" enum:"ok,error" doc:"error when a stored span failed or, without spans, when a request answered 500 or above; ok otherwise."`
		Spans          uint64    `json:"spans" doc:"Spans stored for the trace; not cut at the limit of the light trace."`
		Errors         uint64    `json:"errors" doc:"Stored spans that failed."`
		Logs           uint64    `json:"logs" doc:"Logs stored for the trace; not cut at the limit of the light trace."`
		HasRoot        bool      `json:"has_root" doc:"Whether the span without a parent was stored; false for a trace whose start was sampled out or happened in another system."`
		RootName       string    `json:"root_name" doc:"Name of the root span; empty when it was not stored."`
		RootStatusCode uint16    `json:"root_status_code" doc:"HTTP status code of the root span; 0 when it has none or was not stored."`
		Environment    string    `json:"environment" doc:"Environment of the apps that recorded the spans, else of the first request, else of the first log."`
		Services       []string  `json:"services" nullable:"false" doc:"Services that recorded the spans, sorted."`
		DBCalls        uint64    `json:"db_calls" doc:"Database calls among the stored spans."`
		DBMs           float64   `json:"db_ms" doc:"Their summed duration, in milliseconds."`
		HTTPCalls      uint64    `json:"http_calls" doc:"Outbound HTTP calls among the stored spans."`
		HTTPMs         float64   `json:"http_ms" doc:"Their summed duration, in milliseconds."`

		Requests          []traceRequest            `json:"requests" nullable:"false" doc:"API requests of the trace in the project, oldest first (at most 20). The first is usually the request that started the trace."`
		Attribution       traceAttribution          `json:"attribution" doc:"What the trace is: the trace of an API request, of a background job, or of neither, with the reason when the stored data gives one."`
		PerformanceIssues []TracePerformanceFinding `json:"performance_issues" nullable:"false" doc:"Performance findings in the trace, in span order, each on its offender span and with its Issue (at most 50). Empty until the trace has been scanned, a few minutes after it was stored."`

		RangeLimited bool `json:"range_limited" doc:"True when only rows within a day of start were read, so the trace may have more than is answered here; read it without start for all of it. False without start, and when nothing was found near start and every stored day was read."`
	}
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
}

// logTotals counts one trace's stored logs and describes the first.
type logTotals struct {
	count       uint64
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
			)
			g, gctx := errgroup.WithContext(ctx)
			g.Go(func() (err error) { spans, err = s.traceSpanTotals(gctx, project, in.TraceID, b); return err })
			g.Go(func() (err error) { logs, err = s.traceLogTotals(gctx, project, in.TraceID, b); return err })
			g.Go(func() (err error) { requests, err = s.traceRequests(gctx, project, in.TraceID, &b); return err })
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
	d.Spans, d.Errors, d.Logs, d.Requests = spans.count, spans.errors, logs.count, requests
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
		       countIf(dep_kind = 'http') AS s_http_calls, sumIf(duration_ms, dep_kind = 'http') AS s_http_ms
		FROM api_spans WHERE `+where, args...).Scan(&t.count, &t.errors, &t.first, &t.last, &t.end, &t.services, &t.environment,
		&hasRoot, &t.rootName, &t.rootMs, &t.rootStatus, &t.dbCalls, &t.dbMs, &t.httpCalls, &t.httpMs)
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
		SELECT count() AS l_count, min(timestamp) AS l_first, argMin(toString(environment), timestamp) AS l_env
		FROM api_logs WHERE `+where, args...).Scan(&t.count, &t.first, &t.environment)
	return t, wrapErr("trace log totals", err)
}

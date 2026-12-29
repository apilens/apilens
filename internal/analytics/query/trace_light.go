package query

import (
	"context"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

// lightMessageChars is how much of a log's message a light trace carries.
const lightMessageChars = 300

// exceptionEvent is the span event OpenTelemetry records an exception as.
const exceptionEvent = "exception"

// lightSpan is a span as a waterfall draws it.
type lightSpan struct {
	SpanID       string    `json:"span_id" doc:"Span id (16 lowercase hex characters)."`
	ParentSpanID string    `json:"parent_span_id" doc:"Parent span id; empty for a root span."`
	Name         string    `json:"name" doc:"Span name, e.g. GET /orders/{id} or SELECT orders."`
	Kind         string    `json:"kind" doc:"OpenTelemetry span kind: server, client, internal, producer or consumer."`
	ServiceName  string    `json:"service_name" doc:"Service that recorded the span."`
	Start        time.Time `json:"start" doc:"Start time of the span."`
	DurationMs   float64   `json:"duration_ms" doc:"Duration, in milliseconds."`
	Status       string    `json:"status" doc:"Span status: ok, error or unset."`
	StatusCode   uint16    `json:"status_code" doc:"HTTP status code of an HTTP span; 0 otherwise."`
	DepKind      string    `json:"dep_kind" doc:"What the span calls: db, http, cache, queue or other; empty when it is not a dependency call."`
	HasException bool      `json:"has_exception" doc:"Whether an exception is stored for the span. An exception log from an SDK marks the span of the request or job it was raised in; an exception event marks the span that failed."`
}

// lightLog is a log as a waterfall draws it.
type lightLog struct {
	ID               string    `json:"id" doc:"Opaque log id for GET /api/v1/logs/{id}."`
	SpanID           string    `json:"span_id" doc:"Span the log was written in; empty when none."`
	Timestamp        time.Time `json:"timestamp" doc:"When the log was written."`
	Level            string    `json:"level" doc:"Log level, e.g. INFO, WARNING, ERROR."`
	Message          string    `json:"message" doc:"The message, at most its first 300 characters."`
	MessageTruncated bool      `json:"message_truncated" doc:"Whether the message is longer than what is answered here."`
	Exception        bool      `json:"exception" doc:"Whether the log is an exception (an apilens.exception log); its payload has the stack trace."`
}

type lightTraceOutput struct {
	Body struct {
		TraceID        string      `json:"trace_id" doc:"The trace id asked for."`
		Spans          []lightSpan `json:"spans" nullable:"false" doc:"Spans of the trace in the project, oldest first (at most 10000)."`
		Logs           []lightLog  `json:"logs" nullable:"false" doc:"Logs of the trace, oldest first (at most 2000)."`
		SpansTruncated bool        `json:"spans_truncated" doc:"True when the trace has more than 10000 spans and the rest were left out."`
		LogsTruncated  bool        `json:"logs_truncated" doc:"True when the trace has more than 2000 logs and the rest were left out."`
		RangeLimited   bool        `json:"range_limited" doc:"True when only rows within a day of start were read, so the trace may have more than is answered here; read it without start for all of it. False without start, and when nothing was found near start and every stored day was read."`
	}
}

func (s *Service) traceLight(ctx context.Context, in *TraceReadInput) (*lightTraceOutput, error) {
	out := &lightTraceOutput{}
	d := &out.Body
	limited, err := s.readTrace(ctx, *in, "no spans or logs for this trace in the project",
		func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error) {
			g, gctx := errgroup.WithContext(ctx)
			g.Go(func() (err error) {
				d.Spans, d.SpansTruncated, err = s.lightSpans(gctx, project, in.TraceID, b)
				return err
			})
			g.Go(func() (err error) {
				d.Logs, d.LogsTruncated, err = s.lightLogs(gctx, project, in.TraceID, b)
				return err
			})
			if err := g.Wait(); err != nil {
				return false, err
			}
			raised, err := s.raisedSpans(ctx, project, in.TraceID, b, d.Logs, d.LogsTruncated)
			if err != nil {
				return false, err
			}
			for i := range d.Spans {
				d.Spans[i].HasException = d.Spans[i].HasException || raised[d.Spans[i].SpanID]
			}
			return len(d.Spans) > 0 || len(d.Logs) > 0, nil
		})
	if err != nil {
		return nil, err
	}
	d.TraceID, d.RangeLimited = in.TraceID, limited
	return out, nil
}

// lightSpans are the oldest spans of a trace, with only the columns a
// waterfall needs. HasException is set from the span's own events.
func (s *Service) lightSpans(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) ([]lightSpan, bool, error) {
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return nil, false, internalError("light spans", err)
	}
	// One row past the limit tells a full trace from a cut one.
	rows, err := s.ch.Query(ctx, `
		SELECT span_id, parent_span_id, name, kind, service_name, timestamp, duration_ms, status, status_code, dep_kind,
		       has(events.name, '`+exceptionEvent+`') AS s_raised
		FROM api_spans WHERE `+where+` ORDER BY timestamp, span_id LIMIT ?`, append(args, maxTraceSpans+1)...)
	if err != nil {
		return nil, false, internalError("light spans", err)
	}
	defer func() { _ = rows.Close() }()
	out := []lightSpan{}
	for rows.Next() {
		var (
			sp     lightSpan
			raised uint8
		)
		if err := rows.Scan(&sp.SpanID, &sp.ParentSpanID, &sp.Name, &sp.Kind, &sp.ServiceName, &sp.Start, &sp.DurationMs, &sp.Status,
			&sp.StatusCode, &sp.DepKind, &raised); err != nil {
			return nil, false, internalError("light spans scan", err)
		}
		sp.Start, sp.HasException = sp.Start.UTC(), raised != 0
		out = append(out, sp)
	}
	if err := rows.Err(); err != nil {
		return nil, false, internalError("light spans rows", err)
	}
	out, cut := capTrace(out, maxTraceSpans)
	return out, cut, nil
}

// lightLogs are the oldest logs of a trace, with the start of their message.
func (s *Service) lightLogs(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) ([]lightLog, bool, error) {
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return nil, false, internalError("light logs", err)
	}
	// logHash reads the whole message, so no alias here is called message.
	args = append(append([]any{lightMessageChars, lightMessageChars, exceptionLogger}, args...), maxTraceLogs+1)
	rows, err := s.ch.Query(ctx, `
		SELECT timestamp, level, span_id, log_id, `+logHash+` AS l_hash, substringUTF8(message, 1, ?) AS l_text,
		       lengthUTF8(message) > ? AS l_cut, logger_name = ? AS l_exception
		FROM api_logs WHERE `+where+` ORDER BY timestamp, log_id LIMIT ?`, args...)
	if err != nil {
		return nil, false, internalError("light logs", err)
	}
	defer func() { _ = rows.Close() }()
	out := []lightLog{}
	for rows.Next() {
		var (
			l              lightLog
			k              logKey
			cut, exception uint8
		)
		if err := rows.Scan(&l.Timestamp, &l.Level, &l.SpanID, &k.id, &k.hash, &l.Message, &cut, &exception); err != nil {
			return nil, false, internalError("light logs scan", err)
		}
		k.ms = l.Timestamp.UnixMilli()
		l.ID, l.Timestamp, l.MessageTruncated, l.Exception = k.encode(), l.Timestamp.UTC(), cut != 0, exception != 0
		out = append(out, l)
	}
	if err := rows.Err(); err != nil {
		return nil, false, internalError("light logs rows", err)
	}
	out, cut := capTrace(out, maxTraceLogs)
	return out, cut, nil
}

// raisedSpans are the spans an exception log names. The SDKs write an
// exception as a log and add no event to the span, so the span alone does not
// say it. The logs already read say it all unless they were cut: exceptions
// past the limit count too, and only then are the logs read again.
func (s *Service) raisedSpans(ctx context.Context, project uuid.UUID, traceID string, b traceBounds, logs []lightLog, cut bool) (map[string]bool, error) {
	if cut {
		return s.spansWithExceptionLog(ctx, project, traceID, b)
	}
	out := map[string]bool{}
	for _, l := range logs {
		if l.Exception && l.SpanID != "" {
			out[l.SpanID] = true
		}
	}
	return out, nil
}

// spansWithExceptionLog reads the spans that any exception log of the trace
// names.
func (s *Service) spansWithExceptionLog(ctx context.Context, project uuid.UUID, traceID string, b traceBounds) (map[string]bool, error) {
	where, args, err := traceWhere(project, traceID, b)
	if err != nil {
		return nil, internalError("exception logs of trace", err)
	}
	rows, err := s.ch.Query(ctx, `SELECT DISTINCT span_id FROM api_logs WHERE `+where+` AND logger_name = ? AND span_id != ''`,
		append(args, exceptionLogger)...)
	if err != nil {
		return nil, internalError("exception logs of trace", err)
	}
	defer func() { _ = rows.Close() }()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, internalError("exception logs of trace scan", err)
		}
		out[id] = true
	}
	return out, wrapErr("exception logs of trace rows", rows.Err())
}

package query

import (
	"context"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
)

// The shapes of the trace list: for each trace on screen, its spans laid over
// the trace's duration, as a row's mini timeline draws them (coloured by
// service, a hover naming the service, kind and duration). One read answers a
// page of traces.

// Bounds of one read of shapes.
const (
	traceShapesMaxIDs     = 100
	traceShapesSpans      = 200
	traceShapesSpansLimit = 500
)

var traceIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

type traceShapesInput struct {
	RangeInput
	WindowInput
	TraceIDs []string `query:"trace_id,explode" minItems:"1" maxItems:"100" doc:"The traces to draw: W3C trace ids (32 lowercase hex characters), repeated. Traces not stored in the project in the window are left out."`
	MaxSpans int      `query:"max_spans" minimum:"1" maximum:"500" default:"200" doc:"Most spans per trace; a trace with more answers its root and its earliest spans, with truncated set."`
}

type traceShapeSpan struct {
	SpanID     string  `json:"span_id" doc:"Span id (16 lowercase hex characters)."`
	ParentID   string  `json:"parent_id" doc:"Parent span id; empty for a root span."`
	Service    string  `json:"service" doc:"Service that recorded the span."`
	AppID      string  `json:"app_id" doc:"App the span was sent for (an app of the project)."`
	Kind       string  `json:"kind" doc:"OpenTelemetry span kind: server, client, internal, producer or consumer."`
	DepKind    string  `json:"dep_kind" doc:"What the span calls: db, http, cache, queue or other; empty when it is not a dependency call."`
	Name       string  `json:"name" doc:"Span name, e.g. GET /orders/{id} or SELECT orders."`
	StartMs    float64 `json:"start_ms" doc:"When the span started, in milliseconds after the trace's first span."`
	DurationMs float64 `json:"duration_ms" doc:"Duration, in milliseconds."`
	Error      bool    `json:"error" doc:"Whether the span failed (status error)."`
}

type traceShape struct {
	TraceID    string           `json:"trace_id" doc:"The trace id."`
	Start      time.Time        `json:"start" doc:"Start of the trace's first stored span."`
	DurationMs float64          `json:"duration_ms" doc:"From the first span's start to the last span's end, in milliseconds."`
	Spans      []traceShapeSpan `json:"spans" nullable:"false" doc:"Spans, by start."`
	Truncated  bool             `json:"truncated" doc:"True when the trace has more spans than max_spans and the rest were left out."`
}

type traceShapesOutput struct {
	Body struct {
		Traces []traceShape `json:"traces" nullable:"false" doc:"The traces asked for that are stored, in the order asked."`
	}
}

func (s *Service) traceShapes(ctx context.Context, in *traceShapesInput) (*traceShapesOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	ids, err := shapeIDs(in.TraceIDs)
	if err != nil {
		return nil, err
	}
	limit := in.MaxSpans
	if limit <= 0 {
		limit = traceShapesSpans
	}
	limit = min(limit, traceShapesSpansLimit)

	// A trace listed in the window started in it; its later spans may end past
	// it, so the read reaches a day further (trace_id leads the sort key).
	clauses, args, err := chsql.Scope(traceDataset, traceSource, p.ProjectID, w.from, w.to.Add(traceHintMargin))
	if err != nil {
		return nil, internalError("trace shapes", err)
	}
	clauses = append(clauses, "trace_id IN ?")
	args = append(args, ids)
	if in.Env != "" {
		clauses = append(clauses, "environment = ?")
		args = append(args, in.Env)
	}
	// The window functions see every span of a trace, before LIMIT BY keeps
	// the root and the earliest spans (one past the limit tells a cut trace).
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `
		SELECT trace_id, span_id, parent_span_id, service_name, toString(app_id), kind, dep_kind, name, timestamp, duration_ms,
		       status = 'error',
		       min(timestamp) OVER (PARTITION BY trace_id) AS t_start,
		       max(toUnixTimestamp64Micro(timestamp) + toInt64(duration_ms * 1000)) OVER (PARTITION BY trace_id) AS t_end_us
		FROM api_spans WHERE `+strings.Join(clauses, " AND ")+`
		ORDER BY trace_id, parent_span_id != '', timestamp, span_id
		LIMIT ? BY trace_id`, append(args, limit+1)...)
	if err != nil {
		return nil, internalError("trace shapes", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[string]*traceShape{}
	for rows.Next() {
		var (
			traceID   string
			sp        traceShapeSpan
			at, start time.Time
			endUs     int64
			failed    bool
		)
		if err := rows.Scan(&traceID, &sp.SpanID, &sp.ParentID, &sp.Service, &sp.AppID, &sp.Kind, &sp.DepKind, &sp.Name, &at,
			&sp.DurationMs, &failed, &start, &endUs); err != nil {
			return nil, internalError("trace shapes scan", err)
		}
		t := got[traceID]
		if t == nil {
			t = &traceShape{TraceID: traceID, Start: start.UTC(), Spans: []traceShapeSpan{}}
			t.DurationMs = max(0, float64(endUs-start.UnixMicro())/1000)
			got[traceID] = t
		}
		if len(t.Spans) == limit {
			t.Truncated = true
			continue
		}
		sp.Error = failed
		sp.StartMs = float64(at.Sub(start).Microseconds()) / 1000
		t.Spans = append(t.Spans, sp)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace shapes rows", err)
	}
	out := &traceShapesOutput{}
	out.Body.Traces = []traceShape{}
	for _, id := range ids {
		t := got[id]
		if t == nil {
			continue
		}
		// Roots were read first so a cut trace keeps them; drawn by start.
		sort.SliceStable(t.Spans, func(i, j int) bool { return t.Spans[i].StartMs < t.Spans[j].StartMs })
		out.Body.Traces = append(out.Body.Traces, *t)
	}
	return out, nil
}

// shapeIDs checks the trace ids asked for and drops repeats, keeping their order.
func shapeIDs(raw []string) ([]string, error) {
	seen := map[string]bool{}
	ids := make([]string, 0, len(raw))
	for _, id := range raw {
		id = strings.TrimSpace(id)
		if !traceIDPattern.MatchString(id) {
			return nil, huma.Error422UnprocessableEntity("each trace_id must be 32 lowercase hex characters")
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 || len(ids) > traceShapesMaxIDs {
		return nil, huma.Error422UnprocessableEntity("give between 1 and 100 trace ids")
	}
	return ids, nil
}

func registerTraceShapes(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-trace-shapes",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/shapes",
		Summary:     "Trace shapes: the spans of up to 100 traces, for a mini timeline",
		Description: "For the rows of the trace list: each trace's spans with their service, app, kind and timing relative to the " +
			"trace's first span, by start, so a row can draw the trace over its duration. A trace with more than max_spans spans " +
			"answers its root and its earliest spans, with truncated set. Traces not stored in the project are left out." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.traceShapes)
}

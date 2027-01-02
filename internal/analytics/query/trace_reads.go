package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/analytics/query/chsql"
	"github.com/apilens/apilens/internal/analytics/query/schema"
)

// Reading one trace in parts (ADR 0028). GET /api/v1/traces/{trace_id}
// answers a whole trace, every attribute and payload included. The reads
// here answer what a trace page shows at each moment instead: a summary, the
// light spans and logs of the waterfall, one span in full, and the spans that
// match a text.

// traceHintMargin is how far around the start time hint a trace is looked
// for. A trace may begin before the request that links to it.
const traceHintMargin = 24 * time.Hour

// traceEarliest is the oldest hint accepted: ingest stores nothing older.
var traceEarliest = time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)

// TraceReadInput is what every read of one trace takes. Exported so Huma
// reads its fields.
type TraceReadInput struct {
	ProjectInput
	TraceID string `path:"trace_id" pattern:"^[0-9a-f]{32}$" example:"4bf92f3577b34da6a3ce929d0e0e4736" doc:"W3C trace id (32 lowercase hex characters)."`
	Start   string `query:"start" maxLength:"40" example:"2026-12-27T14:58:13Z" doc:"About when the trace started (RFC 3339), to find it faster. Rows from a day before it to a day after it are read, and every stored day when nothing is found there. Leave it out for a trace that may be longer than a day; range_limited says when an answer may lack rows for it. Use Z, or encode the + of a time zone offset as %2B."`
}

// traceBounds is the time range a trace read covers: from inclusive, to
// exclusive.
type traceBounds struct{ from, to time.Time }

// allTime are the bounds of a read without a hint. Retention differs by
// project, so they do not depend on it. Ingest accepts times up to a day
// ahead.
func allTime(now time.Time) traceBounds {
	return traceBounds{from: time.Unix(0, 0).UTC(), to: now.UTC().Add(traceHintMargin)}
}

// bounds are the time range to read first, and whether a hint narrowed it.
func (in TraceReadInput) bounds(now time.Time) (traceBounds, bool, error) {
	if in.Start == "" {
		return allTime(now), false, nil
	}
	at, err := time.Parse(time.RFC3339, in.Start)
	if err != nil {
		return traceBounds{}, false, huma.Error422UnprocessableEntity("start must be an RFC 3339 time")
	}
	if at.Before(traceEarliest) || at.After(now.Add(traceHintMargin)) {
		return traceBounds{}, false, huma.Error422UnprocessableEntity("start must be between the year 2000 and one day from now")
	}
	at = at.UTC()
	return traceBounds{from: at.Add(-traceHintMargin), to: at.Add(traceHintMargin)}, true, nil
}

// clause is the SQL condition of optional bounds; nil adds nothing.
func (b *traceBounds) clause() (string, []any) {
	if b == nil {
		return "", nil
	}
	return " AND timestamp >= ? AND timestamp < ?", []any{b.from, b.to}
}

// traceDataset and traceSource name the tenant and time columns that
// api_spans and api_logs share, for chsql.Scope.
var (
	traceDataset = &schema.Dataset{Name: "traces", Tenant: "project_id"}
	traceSource  = schema.Source{Time: "timestamp"}
)

// traceWhere is the WHERE clause of a read of one trace: the project first,
// then the time range, then the trace.
func traceWhere(project uuid.UUID, traceID string, b traceBounds) (string, []any, error) {
	clauses, args, err := chsql.Scope(traceDataset, traceSource, project, b.from, b.to)
	if err != nil {
		return "", nil, err
	}
	return strings.Join(append(clauses, "trace_id = ?"), " AND "), append(args, traceID), nil
}

// readTrace runs a read of one trace for the caller's project. read reports
// whether it found anything. When a hint was given and nothing was found near
// it, every stored day is read once more, so a wrong hint does not hide a
// trace. limited reports that the answer covers only the time around the hint:
// a trace longer than the margin may have more, and the caller says so. Both
// reads share one deadline.
func (s *Service) readTrace(ctx context.Context, in TraceReadInput, missing string, read func(ctx context.Context, project uuid.UUID, b traceBounds) (bool, error)) (limited bool, err error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return false, err
	}
	now := s.now()
	b, hinted, err := in.bounds(now)
	if err != nil {
		return false, err
	}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	found, err := read(qctx, p.ProjectID, b)
	limited = found && hinted
	if err == nil && !found && hinted {
		found, err = read(qctx, p.ProjectID, allTime(now))
	}
	if err != nil {
		return false, err
	}
	if !found {
		return false, huma.Error404NotFound(missing)
	}
	return limited, nil
}

func registerTraceReads(api huma.API, s *Service) {
	op := func(id, path, summary, description string) huma.Operation {
		return huma.Operation{
			OperationID: id, Method: http.MethodGet, Path: "/api/v1/traces/{trace_id}" + path, Summary: summary,
			Description: description + readAccess, Tags: []string{"Dashboard"}, Security: security,
		}
	}
	huma.Register(api, op("get-trace-summary", "/summary", "What one trace is, in numbers",
		"The start, duration, services, requests, type and performance findings of one trace, with the real number of spans, failures "+
			"and logs stored for it; with start, of those within a day of it. The numbers mean the same as in GET /api/v1/traces. 404 when the project has neither spans, logs "+
			"nor requests for the trace."), s.traceSummary)
	huma.Register(api, op("list-trace-spans", "/spans", "The spans and logs of one trace, without their details",
		"What a waterfall draws: the oldest 10,000 spans and 2,000 logs of one trace, without attributes, events or payloads. Open a "+
			"span with GET /api/v1/traces/{trace_id}/spans/{span_id} and a log with GET /api/v1/logs/{id}. 404 when the project has "+
			"neither spans nor logs for the trace."), s.traceLight)
	huma.Register(api, op("get-trace-span", "/spans/{span_id}", "One span of a trace in full",
		"One span with its attributes, events, links and status message. 404 when the trace has no such span in the project."), s.traceSpan)
	huma.Register(api, op("find-trace-spans", "/search", "The spans of one trace that match a text",
		"Finds the stored spans of one trace by text, in any letter case: in the span name, the attribute names and values, or the type "+
			"and message of the span's exception. Stack traces are not searched. Answers span ids in time order, at most 1,000, and how "+
			"many match in all. 404 when the project has no spans for the trace."), s.traceFind)
}

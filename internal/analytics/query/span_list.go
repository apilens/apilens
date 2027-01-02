package query

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
)

// The span list (the Traces page's Spans view): the stored spans of a window one
// by one, each with the endpoint of the trace it belongs to, and their chart.
// Spans are kept for failed, slow and sampled requests only, so these are the
// spans that can be opened, not a count of the work done.

// SpanFilterInput narrows the stored spans of a window. Exported because Huma
// reads the query parameters of an embedded struct only when it is.
type SpanFilterInput struct {
	App           string   `query:"app" format:"uuid" doc:"Only spans of this app; empty means every app of the project. An app of another project matches nothing."`
	Service       string   `query:"service" maxLength:"256" doc:"Only spans this service recorded."`
	Name          string   `query:"name" maxLength:"256" doc:"Only spans whose name contains this text, any letter case."`
	SpanKind      string   `query:"span_kind" maxLength:"32" doc:"Only spans of exactly this kind, as the SDK reported it (server, client, internal, producer, consumer, db, http, ...)."`
	DepKind       string   `query:"dep_kind" enum:"db,http,cache,queue,other," doc:"Only calls to a dependency of this kind; empty means any span."`
	Status        string   `query:"status" enum:"ok,error," doc:"Only spans that did not fail (ok) or failed (error); empty means both."`
	Method        string   `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only spans of traces of requests with this HTTP method; matched upper case."`
	Path          string   `query:"path" maxLength:"1024" doc:"Only spans of traces of requests to this route template."`
	MinDurationMs float64  `query:"min_duration_ms" minimum:"0" doc:"Only spans at least this long, in milliseconds."`
	MaxDurationMs float64  `query:"max_duration_ms" minimum:"0" doc:"Only spans shorter than this, in milliseconds; 0 means no upper bound."`
	Attr          []string `query:"attr,explode" maxItems:"10" doc:"Repeatable key:op:value conditions on the span's attributes, all met (op eq, neq, contains or exists; exists takes no value), e.g. db.statement:contains:orders or http.status_code:eq:500."`
}

// spanWhere is the WHERE over api_spans for a window and a filter; withStatus
// false leaves the status out, for the chart that counts both.
func spanWhere(project uuid.UUID, env string, w window, f *SpanFilterInput, withStatus bool) (string, []any, error) {
	where, args := tenantFilter(project, env)
	where, args, err := withApp(where, args, f.App)
	if err != nil {
		return "", nil, err
	}
	where += " AND timestamp >= ? AND timestamp < ?"
	args = append(args, w.from, w.to)
	for _, c := range []struct{ col, val string }{
		{"service_name", f.Service}, {"kind", f.SpanKind}, {"dep_kind", f.DepKind},
		{"root_method", strings.ToUpper(f.Method)}, {"root_path", f.Path},
	} {
		if c.val != "" {
			where += " AND " + c.col + " = ?"
			args = append(args, c.val)
		}
	}
	if n := strings.TrimSpace(f.Name); n != "" {
		where += " AND positionCaseInsensitiveUTF8(name, ?) > 0"
		args = append(args, n)
	}
	if withStatus {
		switch f.Status {
		case "ok":
			where += " AND status != 'error'"
		case "error":
			where += " AND status = 'error'"
		}
	}
	conds, err := parseSpanAttrs(f.Attr)
	if err != nil {
		return "", nil, err
	}
	sql, sqlArgs := spanAttrSQL(conds)
	where += sql
	args = append(args, sqlArgs...)
	if f.MaxDurationMs > 0 && f.MaxDurationMs <= f.MinDurationMs {
		return "", nil, huma.Error422UnprocessableEntity("max_duration_ms must be above min_duration_ms")
	}
	if f.MinDurationMs > 0 {
		where += " AND duration_ms >= ?"
		args = append(args, f.MinDurationMs)
	}
	if f.MaxDurationMs > 0 {
		where += " AND duration_ms < ?"
		args = append(args, f.MaxDurationMs)
	}
	return where, args, nil
}

type spanListRow struct {
	SpanID       string    `json:"span_id" doc:"Span id (16 lowercase hex characters)."`
	TraceID      string    `json:"trace_id" doc:"Trace of the span, for GET /api/v1/traces/{trace_id}."`
	ParentSpanID string    `json:"parent_span_id" doc:"Parent span id; empty for a root span."`
	Start        time.Time `json:"start" doc:"When the span started."`
	DurationMs   float64   `json:"duration_ms" doc:"Duration, in milliseconds."`
	Name         string    `json:"name" doc:"Span name, e.g. GET /orders/{id} or SELECT orders."`
	Service      string    `json:"service" doc:"Service that recorded the span."`
	Kind         string    `json:"kind" doc:"Span kind as the SDK reported it."`
	DepKind      string    `json:"dep_kind" doc:"What the span calls: db, http, cache, queue or other; empty when it is not a dependency call."`
	Error        bool      `json:"error" doc:"Whether the span failed (status error)."`
	RootMethod   string    `json:"root_method" doc:"HTTP method of the request the span's trace served; empty when not known."`
	RootPath     string    `json:"root_path" doc:"Route template of that request; empty when not known."`
	Environment  string    `json:"environment" doc:"Environment of the app that recorded the span."`
}

type spanListInput struct {
	RangeInput
	WindowInput
	SpanFilterInput
	Sort   string `query:"sort" enum:"latest,slowest" default:"latest" doc:"Order of the list: latest first, or slowest first."`
	Limit  int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most spans to list."`
	Cursor string `query:"cursor" maxLength:"512" doc:"next_cursor of the previous page, with the same filters and sort; omitted means the first page."`
}

type spanListOutput struct {
	Body struct {
		Range      string        `json:"range" doc:"Time range of the response."`
		From       time.Time     `json:"from" doc:"Start of the window (inclusive)."`
		To         time.Time     `json:"to" doc:"End of the window (exclusive)."`
		Total      uint64        `json:"total" doc:"Stored spans matching the filters in the window, across all pages."`
		Spans      []spanListRow `json:"spans" nullable:"false" doc:"One page of stored spans."`
		NextCursor string        `json:"next_cursor" doc:"Pass as cursor for the next page in the same order; empty on the last page."`
	}
}

// spanCursor is the last span of a page: the sort keys in microseconds and the
// span id that breaks their ties.
type spanCursor struct {
	sort       string
	durationUs int64
	startUs    int64
	spanID     string
}

func (c spanCursor) encode() string {
	return base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, "%s:%d:%d:%s", c.sort, c.durationUs, c.startUs, c.spanID))
}

const (
	spanStartUs    = "toUnixTimestamp64Micro(timestamp)"
	spanDurationUs = "toInt64(round(greatest(least(duration_ms, 1e12), 0) * 1000))"
)

// spanCursorClause continues the list after cursor, for a list in the given sort.
func spanCursorClause(cursor, sort string) (string, []any, error) {
	if cursor == "" {
		return "", nil, nil
	}
	bad := huma.Error422UnprocessableEntity("invalid cursor; pass next_cursor of the previous page")
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", nil, bad
	}
	parts := strings.SplitN(string(raw), ":", 4)
	if len(parts) != 4 || parts[3] == "" {
		return "", nil, bad
	}
	dur, err1 := strconv.ParseInt(parts[1], 10, 64)
	start, err2 := strconv.ParseInt(parts[2], 10, 64)
	if err1 != nil || err2 != nil {
		return "", nil, bad
	}
	if parts[0] != sort {
		return "", nil, huma.Error422UnprocessableEntity("cursor belongs to another sort; start again from the first page")
	}
	after := "(" + spanStartUs + " < ? OR (" + spanStartUs + " = ? AND span_id > ?))"
	args := []any{start, start, parts[3]}
	if sort == "slowest" {
		after = "(" + spanDurationUs + " < ? OR (" + spanDurationUs + " = ? AND " + after + "))"
		args = append([]any{dur, dur}, args...)
	}
	return " AND " + after, args, nil
}

func (s *Service) spanList(ctx context.Context, in *spanListInput) (*spanListOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args, err := spanWhere(p.ProjectID, in.Env, w, &in.SpanFilterInput, true)
	if err != nil {
		return nil, err
	}
	after, afterArgs, err := spanCursorClause(in.Cursor, in.Sort)
	if err != nil {
		return nil, err
	}
	order := "timestamp DESC, span_id"
	if in.Sort == "slowest" {
		order = spanDurationUs + " DESC, timestamp DESC, span_id"
	}

	out := &spanListOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Spans = w.name, w.from, w.to, []spanListRow{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	if err := s.ch.QueryRow(qctx, `SELECT count() FROM api_spans WHERE `+where, args...).Scan(&b.Total); err != nil {
		return nil, internalError("span list count", err)
	}
	// One more than the page says whether another follows.
	rows, err := s.ch.Query(qctx, `
		SELECT span_id, trace_id, parent_span_id, timestamp, duration_ms, name, service_name, kind, dep_kind,
		       status = 'error', root_method, root_path, environment, `+spanDurationUs+`, `+spanStartUs+`
		FROM api_spans WHERE `+where+after+` ORDER BY `+order+` LIMIT ?`, append(append(args, afterArgs...), in.Limit+1)...)
	if err != nil {
		return nil, internalError("span list", err)
	}
	defer func() { _ = rows.Close() }()
	var last spanCursor
	for rows.Next() {
		var (
			r              spanListRow
			durUs, startUs int64
		)
		if err := rows.Scan(&r.SpanID, &r.TraceID, &r.ParentSpanID, &r.Start, &r.DurationMs, &r.Name, &r.Service, &r.Kind, &r.DepKind,
			&r.Error, &r.RootMethod, &r.RootPath, &r.Environment, &durUs, &startUs); err != nil {
			return nil, internalError("span list scan", err)
		}
		if len(b.Spans) == in.Limit {
			b.NextCursor = last.encode()
			break
		}
		r.Start = r.Start.UTC()
		b.Spans = append(b.Spans, r)
		last = spanCursor{sort: in.Sort, durationUs: durUs, startUs: startUs, spanID: r.SpanID}
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("span list rows", err)
	}
	return out, nil
}

type spanTimelineInput struct {
	RangeInput
	WindowInput
	SpanFilterInput
}

type spanTimelineBucket struct {
	TS     time.Time `json:"ts" doc:"Start of the bucket (inclusive)."`
	Spans  uint64    `json:"spans" doc:"Stored spans that started in the bucket."`
	OK     uint64    `json:"ok" doc:"Those that did not fail."`
	Failed uint64    `json:"failed" doc:"Those that failed."`
}

type spanTimelineOutput struct {
	Body struct {
		Range         string               `json:"range" doc:"Time range of the response."`
		From          time.Time            `json:"from" doc:"Start of the window (inclusive)."`
		To            time.Time            `json:"to" doc:"End of the window (exclusive)."`
		BucketSeconds int                  `json:"bucket_seconds" doc:"Width of each bucket, in seconds."`
		Buckets       []spanTimelineBucket `json:"buckets" nullable:"false" doc:"Every bucket of the window, oldest first; a bucket without spans counts zero."`
		Total         uint64               `json:"total" doc:"Stored spans in the window."`
		Failed        uint64               `json:"failed" doc:"Those that failed."`
		P50Ms         float64              `json:"p50_ms" doc:"Median span duration, in milliseconds (0 without spans)."`
		P95Ms         float64              `json:"p95_ms" doc:"95th percentile of span duration, in milliseconds (0 without spans)."`
	}
}

func (s *Service) spanTimeline(ctx context.Context, in *spanTimelineInput) (*spanTimelineOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	// The status is left out so the legend keeps both counts when one is picked.
	where, args, err := spanWhere(p.ProjectID, in.Env, w, &in.SpanFilterInput, false)
	if err != nil {
		return nil, err
	}
	step := timelineStep(w.to.Sub(w.from))
	seconds := int64(step / time.Second)

	out := &spanTimelineOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.BucketSeconds = w.name, w.from, w.to, int(seconds)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	// seconds comes from timelineSteps, never from input. The totals row has ts = 0.
	rows, err := s.ch.Query(qctx, fmt.Sprintf(`
		SELECT if(grouping(ts) = 1, toUInt32(0), ts) AS bts, count(), countIf(failed),
		       quantile(0.5)(duration_ms), quantile(0.95)(duration_ms)
		FROM (SELECT toUInt32(intDiv(toUnixTimestamp(timestamp), %d) * %d) AS ts, status = 'error' AS failed, duration_ms
		      FROM api_spans WHERE %s)
		GROUP BY ROLLUP(ts)`, seconds, seconds, where), args...)
	if err != nil {
		return nil, internalError("span timeline", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[int64]spanTimelineBucket{}
	for rows.Next() {
		var (
			ts        uint32
			n, failed uint64
			p50, p95  float64
		)
		if err := rows.Scan(&ts, &n, &failed, &p50, &p95); err != nil {
			return nil, internalError("span timeline scan", err)
		}
		if ts == 0 {
			b.Total, b.Failed = n, failed
			if n > 0 {
				b.P50Ms, b.P95Ms = p50, p95
			}
			continue
		}
		got[int64(ts)] = spanTimelineBucket{Spans: n, OK: n - failed, Failed: failed}
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("span timeline rows", err)
	}
	b.Buckets = []spanTimelineBucket{}
	for _, t := range timelineBuckets(w.from, w.to, step) {
		v := got[t.Unix()]
		v.TS = t
		b.Buckets = append(b.Buckets, v)
	}
	return out, nil
}

func registerSpanList(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-spans",
		Method:      http.MethodGet,
		Path:        "/api/v1/spans",
		Summary:     "The project's stored spans",
		Description: "The stored spans that started in the window one by one, latest or slowest first, narrowed by app, service, name, " +
			"kind, dependency, status, duration or the endpoint of their trace; each names its trace. Stored spans only: spans are " +
			"kept for failed, slow and sampled requests, so this is not a count of the work done. Pages with next_cursor." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.spanList)
	huma.Register(api, huma.Operation{
		OperationID: "get-span-timeline",
		Method:      http.MethodGet,
		Path:        "/api/v1/spans/timeline",
		Summary:     "Span timeline: stored spans per time bucket, ok and failed",
		Description: "For the chart of the span list: the spans GET /api/v1/spans lists for the same filters (its status aside), counted per " +
			"time bucket, ok and failed, plus the window's totals and its median and 95th percentile duration. Every bucket of the " +
			"window is listed, oldest first. Stored spans only." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.spanTimeline)
}

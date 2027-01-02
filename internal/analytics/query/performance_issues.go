package query

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/features/issues"
)

// Performance Issues (ADR 0018) are found in stored traces by the scan job of
// internal/features/perfissues. Their counts come from the same rollups as the other
// Issues; what is read here is the evidence: the findings themselves.

// maxTracePerformanceFindings bounds the findings answered with one trace.
const maxTracePerformanceFindings = 50

// PerformanceEvidence is one finding of a performance Issue: one stored
// trace in which a detector found the pattern.
type PerformanceEvidence struct {
	Timestamp    time.Time `json:"timestamp" doc:"Start of the offender span."`
	Environment  string    `json:"environment" doc:"Environment name."`
	TraceID      string    `json:"trace_id" doc:"Trace the pattern was found in."`
	SpanID       string    `json:"span_id" doc:"The offender span: the first call of a repeated group, or the slow query."`
	ParentSpanID string    `json:"parent_span_id" doc:"Span that made the calls; empty when the offender is a root span."`
	Calls        uint32    `json:"calls" doc:"Calls in the group; 1 for a slow query."`
	TotalMs      float64   `json:"total_ms" doc:"Time of all the calls together, in milliseconds."`
	MaxMs        float64   `json:"max_ms" doc:"Time of the slowest call, in milliseconds."`
	Subject      string    `json:"subject" doc:"The normalised statement of a query, or the method and URL shape of an outbound call (at most 512 characters)."`
	DepSystem    string    `json:"dep_system" doc:"System of the dependency, e.g. postgresql or http."`
	DepTarget    string    `json:"dep_target" doc:"Target of the dependency: the database name or the host called."`
	RootMethod   string    `json:"root_method" doc:"HTTP method of the request the trace belongs to; empty when unknown."`
	RootPath     string    `json:"root_path" doc:"Route template of that request; empty when unknown."`
	ConsumerID   string    `json:"consumer_id" doc:"Consumer of that request; empty for Anonymous traffic."`
}

// TracePerformanceFinding is one performance finding in a trace.
type TracePerformanceFinding struct {
	Detector     string  `json:"detector" enum:"n_plus_one_query,slow_query,repeated_http_call" doc:"What was found: an N+1 query, a slow query or a repeated outbound call."`
	IssueID      string  `json:"issue_id" doc:"Id of the Issue the finding belongs to; empty until the Issue is created, about a minute after the finding."`
	SpanID       string  `json:"span_id" doc:"The offender span: the first call of a repeated group, or the slow query."`
	ParentSpanID string  `json:"parent_span_id" doc:"Span that made the calls; empty when the offender is a root span."`
	Calls        uint32  `json:"calls" doc:"Calls in the group; 1 for a slow query."`
	TotalMs      float64 `json:"total_ms" doc:"Time of all the calls together, in milliseconds."`
	Subject      string  `json:"subject" doc:"The normalised statement of a query, or the method and URL shape of an outbound call."`
}

// performanceEvidence are the latest findings of a performance Issue in the
// window, newest first. Another kind of Issue has none.
func (s *Service) performanceEvidence(ctx context.Context, project uuid.UUID, w issueWindow, env string, r issueRow) ([]PerformanceEvidence, error) {
	out := []PerformanceEvidence{}
	if r.Source != issues.SourcePerformance {
		return out, nil
	}
	where, args := tenantFilter(project, env)
	// The fingerprint leads the sort key after the project; the app narrows it.
	where += " AND fingerprint = ? AND fingerprint_version = ? AND app_id = ? AND timestamp >= ? AND timestamp < ?"
	args = append(args, r.key.fingerprint, r.key.version, r.key.app, w.from, w.to, issueSamples)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	cur, err := s.ch.Query(qctx, `SELECT timestamp, environment, trace_id, span_id, parent_span_id, calls, total_ms, max_ms, subject,
			dep_system, dep_target, root_method, root_path, consumer_id
		FROM api_perf_issue_events WHERE `+where+` ORDER BY timestamp DESC, trace_id LIMIT ?`, args...)
	if err != nil {
		return nil, internalError("issue evidence", err)
	}
	defer func() { _ = cur.Close() }()
	for cur.Next() {
		var e PerformanceEvidence
		if err := cur.Scan(&e.Timestamp, &e.Environment, &e.TraceID, &e.SpanID, &e.ParentSpanID, &e.Calls, &e.TotalMs, &e.MaxMs, &e.Subject,
			&e.DepSystem, &e.DepTarget, &e.RootMethod, &e.RootPath, &e.ConsumerID); err != nil {
			return nil, internalError("issue evidence", err)
		}
		e.Timestamp = e.Timestamp.UTC()
		out = append(out, e)
	}
	if err := cur.Err(); err != nil {
		return nil, internalError("issue evidence", err)
	}
	return out, nil
}

// tracePerformanceFindings are the performance findings of one trace of a
// project, in span order, each with its Issue when the upkeep has created it,
// within bounds when some are given.
func (s *Service) tracePerformanceFindings(ctx context.Context, project uuid.UUID, traceID string, bounds *traceBounds) ([]TracePerformanceFinding, error) {
	out := []TracePerformanceFinding{}
	within, args := bounds.clause()
	args = append(append([]any{project, traceID}, args...), maxTracePerformanceFindings)
	cur, err := s.ch.Query(ctx, `SELECT detector, span_id, parent_span_id, calls, total_ms, subject, app_id, fingerprint, fingerprint_version
		FROM api_perf_issue_events WHERE project_id = ? AND trace_id = ?`+within+` ORDER BY timestamp, span_id, detector LIMIT ?`, args...)
	if err != nil {
		return nil, internalError("trace performance findings", err)
	}
	var keys []issueKey
	for cur.Next() {
		var f TracePerformanceFinding
		var k issueKey
		if err := cur.Scan(&f.Detector, &f.SpanID, &f.ParentSpanID, &f.Calls, &f.TotalMs, &f.Subject, &k.app, &k.fingerprint, &k.version); err != nil {
			_ = cur.Close()
			return nil, internalError("trace performance findings", err)
		}
		out, keys = append(out, f), append(keys, k)
	}
	_ = cur.Close()
	if err := cur.Err(); err != nil {
		return nil, internalError("trace performance findings", err)
	}
	if len(out) == 0 || s.issues == nil {
		return out, nil
	}
	fps := make([]string, 0, len(keys))
	for _, k := range keys {
		fps = append(fps, k.fingerprint)
	}
	rows, err := s.issues.Query(ctx, `SELECT id, app_id, fingerprint, fingerprint_version FROM issues
		WHERE project_id = $1 AND source = 'performance' AND fingerprint = ANY($2)`, project, fps)
	if err != nil {
		return nil, internalError("trace performance issues", err)
	}
	defer rows.Close()
	ids := map[issueKey]string{}
	for rows.Next() {
		var id uuid.UUID
		var k issueKey
		var version int16
		if err := rows.Scan(&id, &k.app, &k.fingerprint, &version); err != nil {
			return nil, internalError("trace performance issues", err)
		}
		if version < 0 || version > 255 {
			continue
		}
		k.version = uint8(version)
		ids[k] = id.String()
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace performance issues", err)
	}
	for i := range out {
		out[i].IssueID = ids[keys[i]]
	}
	return out, nil
}

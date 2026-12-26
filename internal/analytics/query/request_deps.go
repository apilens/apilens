package query

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// The dependency summary of one request (ADR 0012, plan P8.3). An SDK counts
// every database, HTTP, cache and queue call on the request record, so that
// summary is exact. A request whose SDK sent none (an OpenTelemetry one) may
// have a summary the attribution job derived from the spans stored under it
// (api_request_deps_estimated): a lower bound, because spans are sampled and
// capped. It is read here, for one request at a time, and marked estimated.
// It is never added to an aggregate read: the dependency tables, timeseries
// and alerts count the exact summaries only.

// requestDep is one group of a request's dependency summary.
type requestDep struct {
	Kind      string  `json:"kind" doc:"db, http, cache, queue or other."`
	System    string  `json:"system" doc:"What is called: postgresql, redis, http, ...; other for folded groups."`
	Target    string  `json:"target" doc:"Which one: the database name or the remote host; empty when not known."`
	Operation string  `json:"operation" doc:"The verb: SELECT, INSERT, GET, POST, ...; empty when not known."`
	Calls     uint32  `json:"calls" doc:"Calls the request made to it."`
	Errors    uint32  `json:"errors" doc:"Calls that failed."`
	TotalMs   float64 `json:"total_ms" doc:"Summed duration of the calls, in milliseconds."`
	MaxMs     float64 `json:"max_ms" doc:"The slowest call, in milliseconds."`
}

// requestDeps is the dependency summary of one request: the SDK's exact one,
// or the estimate built from stored spans when the SDK sent none.
type requestDeps struct {
	Estimated bool         `json:"estimated" doc:"False for the summary the SDK counted on the request, which is exact. True when the SDK sent none and the summary was built from the spans stored under the request: a lower bound, because spans are sampled and capped. Estimated summaries are in no aggregate (GET /api/v1/dependencies, its timeseries, alerts)."`
	Truncated bool         `json:"truncated" doc:"Only with estimated: true when the trace had more spans than the estimate read, so calls are missing for that reason too."`
	Spans     uint32       `json:"spans" doc:"Only with estimated: the stored dependency spans the estimate was built from; 0 for an exact summary."`
	Groups    []requestDep `json:"groups" nullable:"false" doc:"The dependencies the request called, most time first (at most 50)."`
}

// depGroups zips the parallel dep_* arrays of a row into groups, most time
// first. Arrays of unequal length (never written, but possible in a damaged
// row) are cut to the shortest.
func depGroups(kinds, systems, targets, operations []string, calls []uint32, totalMs, maxMs []float64, errs []uint32) []requestDep {
	n := min(len(kinds), len(systems), len(targets), len(operations), len(calls), len(totalMs), len(maxMs), len(errs))
	out := make([]requestDep, 0, n)
	for i := range n {
		out = append(out, requestDep{Kind: kinds[i], System: systems[i], Target: targets[i], Operation: operations[i],
			Calls: calls[i], Errors: errs[i], TotalMs: round2(totalMs[i]), MaxMs: round2(maxMs[i])})
	}
	sortDeps(out)
	return out
}

// sortDeps orders groups by time, then calls, then name, so one summary
// always reads the same.
func sortDeps(deps []requestDep) {
	less := func(a, b requestDep) bool {
		if a.TotalMs != b.TotalMs {
			return a.TotalMs > b.TotalMs
		}
		if a.Calls != b.Calls {
			return a.Calls > b.Calls
		}
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		if a.System != b.System {
			return a.System < b.System
		}
		if a.Target != b.Target {
			return a.Target < b.Target
		}
		return a.Operation < b.Operation
	}
	// Insertion sort: a summary has at most 50 groups.
	for i := 1; i < len(deps); i++ {
		for j := i; j > 0 && less(deps[j], deps[j-1]); j-- {
			deps[j], deps[j-1] = deps[j-1], deps[j]
		}
	}
}

// depArrays are the eight dep_* columns of a request row, as scanned.
type depArrays struct {
	kinds, systems, targets, operations []string
	calls, errs                         []uint32
	totalMs, maxMs                      []float64
}

// depColumns is the select list depArrays.dest scans, in order.
const depColumns = `dep_kinds, dep_systems, dep_targets, dep_operations, dep_calls, dep_total_ms, dep_max_ms, dep_errors`

func (d *depArrays) dest() []any {
	return []any{&d.kinds, &d.systems, &d.targets, &d.operations, &d.calls, &d.totalMs, &d.maxMs, &d.errs}
}

// exact is the SDK's summary of the row; nil when it sent none.
func (d *depArrays) exact() *requestDeps {
	if len(d.kinds) == 0 {
		return nil
	}
	return &requestDeps{Groups: depGroups(d.kinds, d.systems, d.targets, d.operations, d.calls, d.totalMs, d.maxMs, d.errs)}
}

// estimatedDeps reads the estimated dependency summaries of the requests of
// one trace of a project recorded from from to to (both inclusive), by the
// span id of the request. The table is keyed by (project, trace, span), so
// this is a point read; the time bounds prune its daily partitions. They are
// bound as milliseconds: a time.Time argument is sent to the second. A row
// without groups (never written by the job) is left out.
func (s *Service) estimatedDeps(ctx context.Context, project uuid.UUID, traceID string, from, to time.Time) (map[string]*requestDeps, error) {
	out := map[string]*requestDeps{}
	if traceID == "" {
		return out, nil
	}
	rows, err := s.ch.Query(ctx, `
		SELECT span_id, `+depColumns+`, spans, truncated
		FROM api_request_deps_estimated FINAL
		WHERE project_id = ? AND trace_id = ? AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC')
		  AND timestamp <= fromUnixTimestamp64Milli(?, 'UTC')
		LIMIT ?`, project, traceID, from.UnixMilli(), to.UnixMilli(), maxTraceRequests)
	if err != nil {
		return nil, internalError("estimated dependencies", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			spanID    string
			d         depArrays
			spans     uint32
			truncated uint8
		)
		if err := rows.Scan(append(append([]any{&spanID}, d.dest()...), &spans, &truncated)...); err != nil {
			return nil, internalError("estimated dependencies scan", err)
		}
		deps := d.exact()
		if deps == nil || spanID == "" {
			continue
		}
		deps.Estimated, deps.Spans, deps.Truncated = true, spans, truncated != 0
		out[spanID] = deps
	}
	return out, wrapErr("estimated dependencies rows", rows.Err())
}

// requestDepsOrEstimate is the summary of one request: the SDK's when the
// row has one, else the estimate stored for it, else nil.
func (s *Service) requestDepsOrEstimate(ctx context.Context, project uuid.UUID, d *depArrays, traceID, spanID string, at time.Time) (*requestDeps, error) {
	if deps := d.exact(); deps != nil {
		return deps, nil
	}
	if traceID == "" || spanID == "" {
		return nil, nil
	}
	est, err := s.estimatedDeps(ctx, project, traceID, at, at)
	if err != nil {
		return nil, err
	}
	return est[spanID], nil
}

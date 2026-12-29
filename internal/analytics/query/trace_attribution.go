package query

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// What a trace is (ADR 0012, plan P8.5): the trace of an API request, of a
// background job, or of neither. Everything here is read from what is stored:
//
//   - the attribution the SDK stamped on the spans (request or job), folded
//     into api_traces;
//   - for spans that arrived without one (OpenTelemetry), their rows in
//     api_span_attribution: still queued (empty), linked to a request, or
//     settled as none by the attribution job;
//   - the request rows that carry the trace id.
//
// A reason is given only when one of those says it. "The linked request was
// sampled out" is not among them: a request record is never sampled, only its
// detail is, and that shows as a request trace with no stored span.

const (
	traceKindRequest      = "request"
	traceKindJob          = "job"
	traceKindUnattributed = "unattributed"

	reasonBackgroundJob  = "background_job"
	reasonNoRequestFound = "no_request_found"
	reasonNotAttributed  = "not_attributed_yet"
)

// unattributedReason is why a trace with no request and no job has neither,
// from its rows in the attribution queue: waiting spans still queued, none
// spans settled without a request.
func unattributedReason(waiting, none uint64) string {
	switch {
	case waiting > 0:
		return reasonNotAttributed
	case none > 0:
		return reasonNoRequestFound
	}
	return ""
}

// kindOf sets what the trace is from the attribution its index row carries.
// A job trace keeps its name in root_path with no method; it is moved to
// job_name so method and path only ever name an endpoint.
func (r *traceRow) kindOf(attribution string) {
	switch attribution {
	case traceKindRequest:
		r.Kind = traceKindRequest
	case traceKindJob:
		r.Kind, r.Reason = traceKindJob, reasonBackgroundJob
		r.JobName, r.Method, r.Path = r.Path, "", ""
	default:
		r.Kind = traceKindUnattributed
	}
}

// traceReasons fills in why the unattributed traces of a list page have no
// request, from the attribution queue. It reads the same hours as the list's
// fold, for the page's trace ids only.
func (s *Service) traceReasons(ctx context.Context, project uuid.UUID, w window, traces []traceRow) error {
	at := map[string]int{}
	var ids []string
	for i, t := range traces {
		if t.Kind == traceKindUnattributed {
			at[t.TraceID] = i
			ids = append(ids, t.TraceID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := s.ch.Query(ctx, `
		SELECT trace_id, countIf(attribution = '') AS q_waiting, countIf(attribution = 'none') AS q_none
		FROM api_span_attribution FINAL
		WHERE project_id = ? AND trace_id IN ? AND timestamp >= ? AND timestamp < ?
		GROUP BY trace_id`, project, ids, w.from.Add(-time.Hour), w.to.Add(time.Hour))
	if err != nil {
		return internalError("trace reasons", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			id            string
			waiting, none uint64
		)
		if err := rows.Scan(&id, &waiting, &none); err != nil {
			return internalError("trace reasons scan", err)
		}
		if i, ok := at[id]; ok {
			traces[i].Reason = unattributedReason(waiting, none)
		}
	}
	return wrapErr("trace reasons rows", rows.Err())
}

// traceAttribution says what one trace is, on the trace read.
type traceAttribution struct {
	Kind             string `json:"kind" enum:"request,job,unattributed" doc:"What the trace is: request when a request of the project carries the trace id or its spans are attributed to one; job when a background job started it; unattributed otherwise."`
	Reason           string `json:"reason" enum:"background_job,no_request_found,not_attributed_yet," doc:"Why the trace has no request, as far as the stored data says: background_job for a job trace; no_request_found when every span that waited for attribution was settled without a request; not_attributed_yet while a span still waits for the attribution job. Empty for a request trace, and for an unattributed one nothing stored explains (for example a trace with logs only)."`
	JobName          string `json:"job_name" doc:"Name of the background job of a job trace; empty otherwise."`
	Method           string `json:"method" doc:"HTTP method of the request the trace is attributed to: the first request of the trace, else what its spans carry; empty when not known."`
	Path             string `json:"path" doc:"Route template of that request; empty when not known."`
	ConsumerID       string `json:"consumer_id" doc:"The consumer that request was for; empty when none was identified."`
	DetailSampledOut bool   `json:"detail_sampled_out" doc:"True when the trace has no stored span and every request of it was sampled out by the SDK: the request was recorded, its detail was not kept. False when spans are stored, and when they are missing for a reason the stored data does not give."`
}

// spanAttribution is what the stored spans of a trace say about it.
type spanAttribution struct {
	attribution            string // the greatest the spans carry: request, job or ""
	method, path, consumer string // of the spans attributed to a request
	jobName                string // root_path of the spans attributed to a job
	waiting, none          uint64 // queue rows still waiting, settled without a request
	linkMethod, linkPath   string // of the queue rows linked to a request
	linkConsumer           string
	linked                 uint64
}

// classifyTrace decides what a trace is from its requests and from what its
// spans say. The first request wins as the endpoint: requests come oldest
// first, and the first is the one that started the trace.
func classifyTrace(requests []traceRequest, hasSpans bool, sa spanAttribution) traceAttribution {
	var a traceAttribution
	switch {
	case len(requests) > 0:
		a.Kind = traceKindRequest
		a.Method, a.Path, a.ConsumerID = requests[0].Method, requests[0].Path, requests[0].ConsumerID
	case sa.attribution == traceKindRequest:
		a.Kind = traceKindRequest
		a.Method, a.Path, a.ConsumerID = sa.method, sa.path, sa.consumer
	case sa.linked > 0:
		a.Kind = traceKindRequest
		a.Method, a.Path, a.ConsumerID = sa.linkMethod, sa.linkPath, sa.linkConsumer
	case sa.attribution == traceKindJob:
		a.Kind, a.Reason, a.JobName = traceKindJob, reasonBackgroundJob, sa.jobName
	default:
		a.Kind, a.Reason = traceKindUnattributed, unattributedReason(sa.waiting, sa.none)
	}
	if !hasSpans && len(requests) > 0 {
		a.DetailSampledOut = true
		for _, r := range requests {
			if r.Sampled {
				a.DetailSampledOut = false
				break
			}
		}
	}
	return a
}

// traceAttribution reads what the stored spans of one trace of a project say
// about it and classifies the trace. spans are the ones the trace read
// answered, oldest first; their starts bound both reads in time (the upper
// bound is dropped when the read was cut). A trace without stored spans has
// no span rows and no queue rows, so nothing is read for it.
func (s *Service) traceAttribution(ctx context.Context, project uuid.UUID, traceID string, requests []traceRequest, spans []spanOut, truncated bool) (traceAttribution, error) {
	if len(spans) == 0 {
		return s.attributeTrace(ctx, project, traceID, requests, false, time.Time{}, nil)
	}
	var last *time.Time
	if !truncated {
		last = &spans[len(spans)-1].Start
	}
	return s.attributeTrace(ctx, project, traceID, requests, true, spans[0].Start, last)
}

// attributeTrace is traceAttribution for a caller that knows only whether the
// trace has stored spans and when the first and the last of them started; a
// nil last leaves the reads open ended.
func (s *Service) attributeTrace(ctx context.Context, project uuid.UUID, traceID string, requests []traceRequest, hasSpans bool, first time.Time, last *time.Time) (traceAttribution, error) {
	var sa spanAttribution
	if !hasSpans {
		return classifyTrace(requests, false, sa), nil
	}
	// Bound as microseconds: a time.Time argument is sent to the second.
	where := "project_id = ? AND trace_id = ? AND timestamp >= fromUnixTimestamp64Micro(?, 'UTC')"
	args := []any{project, traceID, first.UnixMicro()}
	if last != nil {
		where += " AND timestamp <= fromUnixTimestamp64Micro(?, 'UTC')"
		args = append(args, last.UnixMicro())
	}
	// The aliases never reuse a column name: one that did would shadow the
	// column inside the other aggregates.
	if err := s.ch.QueryRow(ctx, `
		SELECT max(toString(attribution)) AS s_attr,
		       maxIf(toString(root_method), attribution = 'request') AS s_method, maxIf(root_path, attribution = 'request') AS s_path,
		       maxIf(consumer_id, attribution = 'request') AS s_consumer, maxIf(root_path, attribution = 'job') AS s_job
		FROM api_spans WHERE `+where, args...).Scan(&sa.attribution, &sa.method, &sa.path, &sa.consumer, &sa.jobName); err != nil {
		return traceAttribution{}, internalError("trace attribution", err)
	}
	if len(requests) == 0 && sa.attribution == "" {
		// Only an unattributed trace needs the queue: what became of its spans.
		if err := s.ch.QueryRow(ctx, `
			SELECT countIf(attribution = '') AS q_waiting, countIf(attribution = 'none') AS q_none,
			       countIf(attribution = 'request') AS q_linked,
			       maxIf(toString(root_method), attribution = 'request') AS q_method, maxIf(root_path, attribution = 'request') AS q_path,
			       maxIf(consumer_id, attribution = 'request') AS q_consumer
			FROM api_span_attribution FINAL WHERE `+where, args...).Scan(&sa.waiting, &sa.none, &sa.linked, &sa.linkMethod, &sa.linkPath,
			&sa.linkConsumer); err != nil {
			return traceAttribution{}, internalError("trace attribution queue", err)
		}
	}
	return classifyTrace(requests, true, sa), nil
}

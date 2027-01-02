package query

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// The chart of the trace list (Explore's status timeline): the stored traces
// of the window counted per time bucket by the minute each one started, split
// into traces with and without a failed span, with the totals and duration
// percentiles the legend shows beside it.

type traceTimelineInput struct {
	RangeInput
	WindowInput
	TraceFilterInput
}

type traceTimelineBucket struct {
	TS     time.Time `json:"ts" doc:"Start of the bucket (inclusive)."`
	Traces uint64    `json:"traces" doc:"Stored traces that started in the bucket."`
	OK     uint64    `json:"ok" doc:"Those without a failed span."`
	Failed uint64    `json:"failed" doc:"Those with at least one failed span."`
}

type traceTimelineOutput struct {
	Body struct {
		Range         string                `json:"range" doc:"Time range of the response."`
		From          time.Time             `json:"from" doc:"Start of the window (inclusive)."`
		To            time.Time             `json:"to" doc:"End of the window (exclusive)."`
		BucketSeconds int                   `json:"bucket_seconds" doc:"Width of each bucket, in seconds."`
		Buckets       []traceTimelineBucket `json:"buckets" nullable:"false" doc:"Every bucket of the window, oldest first; a bucket without traces counts zero."`
		Total         uint64                `json:"total" doc:"Stored traces in the window."`
		Failed        uint64                `json:"failed" doc:"Those with at least one failed span."`
		P50Ms         float64               `json:"p50_ms" doc:"Median trace duration, in milliseconds (0 without traces)."`
		P95Ms         float64               `json:"p95_ms" doc:"95th percentile of trace duration, in milliseconds (0 without traces)."`
	}
}

func (s *Service) traceTimeline(ctx context.Context, in *traceTimelineInput) (*traceTimelineOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	folded, args, err := foldedTraces(p.ProjectID, in.Env, w, &in.TraceFilterInput, true)
	if err != nil {
		return nil, err
	}
	step := timelineStep(w.to.Sub(w.from))
	seconds := int64(step / time.Second)

	out := &traceTimelineOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.BucketSeconds = w.name, w.from, w.to, int(seconds)
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	// seconds comes from timelineSteps, never from input. The bucket rows and
	// the window's totals come from one read: the totals row has ts = 0.
	rows, err := s.ch.Query(qctx, fmt.Sprintf(`
		SELECT if(grouping(ts) = 1, toUInt32(0), ts) AS bts, count(), countIf(t_errors > 0),
		       quantile(0.5)(t_duration), quantile(0.95)(t_duration)
		FROM (SELECT toUInt32(intDiv(toUnixTimestamp(t_start), %d) * %d) AS ts, t_errors, t_duration FROM (%s))
		GROUP BY ROLLUP(ts)`, seconds, seconds, folded), args...)
	if err != nil {
		return nil, internalError("trace timeline", err)
	}
	defer func() { _ = rows.Close() }()
	got := map[int64]traceTimelineBucket{}
	for rows.Next() {
		var (
			ts        uint32
			n, failed uint64
			p50, p95  float64
		)
		if err := rows.Scan(&ts, &n, &failed, &p50, &p95); err != nil {
			return nil, internalError("trace timeline scan", err)
		}
		if ts == 0 {
			b.Total, b.Failed = n, failed
			if n > 0 {
				b.P50Ms, b.P95Ms = p50, p95
			}
			continue
		}
		got[int64(ts)] = traceTimelineBucket{Traces: n, OK: n - failed, Failed: failed}
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace timeline rows", err)
	}
	b.Buckets = []traceTimelineBucket{}
	for _, t := range timelineBuckets(w.from, w.to, step) {
		v := got[t.Unix()]
		v.TS = t
		b.Buckets = append(b.Buckets, v)
	}
	return out, nil
}

func registerTraceTimeline(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-trace-timeline",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/timeline",
		Summary:     "Trace timeline: stored traces per time bucket, ok and failed",
		Description: "For the chart of the trace list: the traces GET /api/v1/traces lists for the same filters, counted per time bucket " +
			"by when each started, with and without a failed span, plus the window's totals and its median and 95th percentile " +
			"duration. Every bucket of the window is listed, oldest first. Stored traces only: spans are sampled." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.traceTimeline)
}

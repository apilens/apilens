package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// Where the time of the stored traces goes, by span name (ADR 0018): the
// operations of the window ranked by the time they are estimated to have
// taken in all. Each stored span is weighed by the number of calls it stands
// for, so a span name that is over-represented among stored spans (the slow
// and failed requests are always kept) does not rank above its real share.
// Estimates, labelled as such (span_estimates.go).

// spanStatsMax bounds the span names listed.
const spanStatsMax = 100

// spanStatRow is one span name of one service.
type spanStatRow struct {
	ServiceName      string  `json:"service_name" doc:"Service that recorded the spans; empty when it sent none."`
	Kind             string  `json:"kind" doc:"Span kind, as the SDK reported it: server, client, internal, db, http, ..."`
	Name             string  `json:"name" doc:"Span name, e.g. SELECT orders or GET api.stripe.com."`
	Samples          uint64  `json:"samples" doc:"Stored spans with this name: what the estimates are computed from."`
	EstimatedCount   float64 `json:"estimated_count" doc:"Estimated number of times the operation ran: the sum of the sampling weights of the stored spans."`
	Margin           float64 `json:"margin" doc:"95% margin of estimated_count: the true number is within estimated_count plus or minus this, 19 times out of 20. 0 when nothing was extrapolated."`
	Reliability      string  `json:"reliability" enum:"exact,high,low" doc:"How far to trust the estimates: exact when every stored span stands for itself (weight 1), low with fewer than 30 samples or a margin above a quarter of estimated_count, high otherwise."`
	EstimatedTotalMs float64 `json:"estimated_total_ms" doc:"Estimated time spent in the operation in all, in milliseconds: the sum of weight times duration."`
	AvgMs            float64 `json:"avg_ms" doc:"Estimated mean duration of one run: estimated_total_ms over estimated_count."`
	P50Ms            float64 `json:"p50_ms" doc:"Estimated median duration of one run, in milliseconds."`
	P95Ms            float64 `json:"p95_ms" doc:"Estimated 95th percentile duration of one run."`
	ErrorRate        float64 `json:"error_rate" doc:"Estimated share of runs that failed (0 to 1): the weight of the failed spans over the weight of all."`
}

type spanStatsInput struct {
	RangeInput
	WindowInput
	App    string `query:"app" format:"uuid" doc:"Only spans of this app; empty means every app of the project. An app of another project matches nothing."`
	Kind   string `query:"kind" maxLength:"32" doc:"Only spans of exactly this kind, as the SDK reported it (server, client, internal, producer, consumer, db, http, ...); empty means any."`
	Q      string `query:"q" maxLength:"256" doc:"Only spans whose name contains this text, in any letter case."`
	Method string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only spans recorded while serving requests with this HTTP method; matched upper case."`
	Path   string `query:"path" maxLength:"1024" doc:"Only spans recorded while serving requests to this route template; empty means every endpoint."`
	Sort   string `query:"sort" enum:"estimated_total_ms,p95_ms,estimated_count" default:"estimated_total_ms" doc:"Order of the list, largest first: by estimated total time, by 95th percentile duration, or by estimated count."`
	Limit  int    `query:"limit" minimum:"1" maximum:"100" default:"100" doc:"Most span names to list."`
}

type spanStatsOutput struct {
	Body struct {
		Range string        `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From  time.Time     `json:"from" doc:"Start of the window (inclusive)."`
		To    time.Time     `json:"to" doc:"End of the window (exclusive)."`
		Spans []spanStatRow `json:"spans" nullable:"false" doc:"Span names of the stored spans that started in the window, one row per service, kind and name, in the order asked for. Estimates: spans are kept for sampled, failed and slow requests only."`
		More  bool          `json:"more" doc:"Whether more span names match than the limit lists; narrow the filters or the window to reach them."`
	}
}

func registerSpanStats(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-trace-span-stats",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/span-stats",
		Summary:     "The span names where time goes, estimated from stored spans",
		Description: "The operations of the window's traces grouped by service, span kind and span name, with how often each is " +
			"estimated to have run, the time it took in all, its mean, median and 95th percentile duration and its failure rate. " +
			"These are estimates from stored spans: spans are kept for sampled, failed and slow requests only, and each is weighed by " +
			"the number of calls it stands for (ADR 0018). Every row says how many spans are behind it (samples), the 95% margin of " +
			"its estimated count and a reliability label. The exact numbers of an endpoint are in the traffic reads, and those of a " +
			"dependency in GET /api/v1/dependencies." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.spanStats)
}

func (s *Service) spanStats(ctx context.Context, in *spanStatsInput) (*spanStatsOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	// The window bounds the read, as in the span search.
	where += " AND timestamp >= ? AND timestamp < ?"
	args = append(args, w.from, w.to)
	if q := strings.TrimSpace(in.Q); q != "" {
		where += " AND name ILIKE ?"
		args = append(args, likeContains(q))
	}
	for _, f := range []struct{ col, val string }{
		{"kind", in.Kind}, {"root_method", strings.ToUpper(in.Method)}, {"root_path", in.Path},
	} {
		if f.val != "" {
			where += " AND " + f.col + " = ?"
			args = append(args, f.val)
		}
	}
	const group = "service_name, kind, name"
	order := "est_ms DESC, est_count DESC"
	switch in.Sort {
	case "p95_ms":
		order = "est_q[2] DESC, est_ms DESC"
	case "estimated_count":
		order = "est_count DESC, est_ms DESC"
	}
	limit := in.Limit
	if limit < 1 || limit > spanStatsMax {
		limit = spanStatsMax
	}

	out := &spanStatsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Spans = w.name, w.from, w.to, []spanStatRow{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	// One more than the limit says whether more match.
	rows, err := s.ch.Query(qctx,
		spanEstimateSelect(group, spanQuantiles+` AS est_q, sum(sampling_weight * duration_ms) AS est_ms, `+
			`sumIf(sampling_weight, status = 'error') AS est_errors`, where)+
			` ORDER BY `+order+`, `+group+` LIMIT ?`, append(args, limit+1)...)
	if err != nil {
		return nil, internalError("span stats", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			r          spanStatRow
			est        spanEstimateScan
			q          []float32
			ms, failed float64
		)
		if err := rows.Scan(append(append([]any{&r.ServiceName, &r.Kind, &r.Name}, est.dest()...), &q, &ms, &failed)...); err != nil {
			return nil, internalError("span stats scan", err)
		}
		if len(b.Spans) == limit {
			b.More = true
			break
		}
		e := est.estimate()
		r.Samples, r.EstimatedCount, r.Margin, r.Reliability = e.Samples, round2(e.Estimate), round2(e.Margin), e.Reliability
		r.EstimatedTotalMs, r.P50Ms, r.P95Ms = round2(ms), round2(quantile(q, 0)), round2(quantile(q, 1))
		if e.Estimate > 0 {
			r.AvgMs, r.ErrorRate = round2(ms/e.Estimate), round4(failed/e.Estimate)
		}
		b.Spans = append(b.Spans, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("span stats rows", err)
	}
	return out, nil
}

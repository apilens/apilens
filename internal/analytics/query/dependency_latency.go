package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"
)

// The duration of one call to a dependency (ADR 0018). A request's
// dependency summary holds the calls, the total and the slowest call of a
// group, not each call, so the rollups behind GET /api/v1/dependencies cannot
// say what the median or the 95th percentile call takes. The stored spans
// can: each is one call, weighed by the number of calls it stands for. The
// answer is an estimate and is labelled as one (span_estimates.go).

// dependencyLatencyRow is the per-call latency of one dependency.
type dependencyLatencyRow struct {
	Kind           string  `json:"kind" doc:"db, http, cache, queue or other."`
	System         string  `json:"system" doc:"What is called: postgresql, redis, http, ..."`
	Target         string  `json:"target" doc:"Which one: the database name or the remote host; empty when not known."`
	Operation      string  `json:"operation" doc:"The verb: SELECT, INSERT, GET, POST, ...; empty when not known."`
	Samples        uint64  `json:"samples" doc:"Stored spans of calls to the dependency: what the estimates are computed from."`
	EstimatedCalls float64 `json:"estimated_calls" doc:"Estimated calls: the sum of the sampling weights of the stored spans. An estimate; the exact count is calls in GET /api/v1/dependencies."`
	Margin         float64 `json:"margin" doc:"95% margin of estimated_calls: the true number is within estimated_calls plus or minus this, 19 times out of 20. 0 when nothing was extrapolated."`
	Reliability    string  `json:"reliability" enum:"exact,high,low" doc:"How far to trust the estimates: exact when every stored span stands for itself (weight 1), low with fewer than 30 samples or a margin above a quarter of estimated_calls, high otherwise."`
	P50Ms          float64 `json:"p50_ms" doc:"Estimated median duration of one call, in milliseconds."`
	P95Ms          float64 `json:"p95_ms" doc:"Estimated 95th percentile duration of one call."`
	P99Ms          float64 `json:"p99_ms" doc:"Estimated 99th percentile duration of one call."`
}

type dependencyLatencyInput struct {
	RangeInput
	WindowInput
	App    string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
	Method string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only calls made while serving requests with this HTTP method; matched upper case."`
	Path   string `query:"path" maxLength:"1024" doc:"Only calls made while serving requests to this route template; empty means every endpoint."`
	Kind   string `query:"kind" enum:"db,http,cache,queue,other," doc:"Only dependencies of this kind; empty means all."`
}

type dependencyLatencyOutput struct {
	Body struct {
		Range        string                 `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From         time.Time              `json:"from" doc:"Start of the window (inclusive)."`
		To           time.Time              `json:"to" doc:"End of the window (exclusive)."`
		Dependencies []dependencyLatencyRow `json:"dependencies" nullable:"false" doc:"Per-call latency of the dependencies with stored spans (at most 200), by estimated total time. Keyed by kind, system, target and operation, like the rows of GET /api/v1/dependencies; a dependency without a stored span in the window is not listed."`
		More         int                    `json:"more" doc:"Dependencies beyond the 200 listed."`
	}
}

func registerDependencyLatency(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dependency-latency",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/latency",
		Summary:     "Per-call latency of each dependency, estimated from stored spans",
		Description: "The median, 95th and 99th percentile duration of one call to each database, HTTP service, cache and queue, for the " +
			"whole project or one endpoint. These are estimates from stored spans: spans are kept for sampled, failed and slow requests " +
			"only, and each is weighed by the number of calls it stands for (ADR 0018). Every row says how many spans are behind it " +
			"(samples), the 95% margin of its estimated call count and a reliability label. The exact calls and time of a dependency " +
			"come from GET /api/v1/dependencies, which counts every request." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyLatency)
}

func (s *Service) dependencyLatency(ctx context.Context, in *dependencyLatencyInput) (*dependencyLatencyOutput, error) {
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
	where += " AND timestamp >= ? AND timestamp < ? AND dep_kind != ''"
	args = append(args, w.from, w.to)
	for _, f := range []struct{ col, val string }{
		{"root_method", strings.ToUpper(in.Method)}, {"root_path", in.Path}, {"dep_kind", in.Kind},
	} {
		if f.val != "" {
			where += " AND " + f.col + " = ?"
			args = append(args, f.val)
		}
	}

	out := &dependencyLatencyOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Dependencies = w.name, w.from, w.to, []dependencyLatencyRow{}
	const group = "dep_kind, dep_system, dep_target, dep_operation"
	var groups uint64
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		err := s.ch.QueryRow(gctx, `SELECT uniqExact(`+group+`) FROM api_spans WHERE `+where, args...).Scan(&groups)
		return wrapErr("dependency latency count", err)
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx,
			spanEstimateSelect(group, spanQuantiles+` AS est_q, sum(sampling_weight * duration_ms) AS est_ms`, where)+
				` ORDER BY est_ms DESC, est_count DESC, `+group+` LIMIT ?`,
			append(append([]any{}, args...), dependenciesMax)...)
		if err != nil {
			return internalError("dependency latency", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				d   dependencyLatencyRow
				est spanEstimateScan
				q   []float32
				ms  float64
			)
			if err := rows.Scan(append(append([]any{&d.Kind, &d.System, &d.Target, &d.Operation}, est.dest()...), &q, &ms)...); err != nil {
				return internalError("dependency latency scan", err)
			}
			e := est.estimate()
			d.Samples, d.EstimatedCalls, d.Margin, d.Reliability = e.Samples, round2(e.Estimate), round2(e.Margin), e.Reliability
			d.P50Ms, d.P95Ms, d.P99Ms = round2(quantile(q, 0)), round2(quantile(q, 1)), round2(quantile(q, 2))
			b.Dependencies = append(b.Dependencies, d)
		}
		return wrapErr("dependency latency rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	b.More = max(int(groups)-len(b.Dependencies), 0)
	return out, nil
}

package query

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// The HTTP status of the stored calls to an outbound dependency (ADR 0012,
// P6.3). A request's dependency summary counts calls and failures but not the
// status the remote answered with; only the span of a call carries it
// (api_spans.status_code, from the SDK's HTTP client instrumentation or
// OpenTelemetry's http.response.status_code). Spans are kept for sampled,
// failed and slow requests only, so the split is an estimate (ADR 0018):
// each stored call counts as the number of calls it stands for, its sampling
// weight, and the answer says how many spans are behind it and how far to
// trust it (span_estimates.go). The exact call and failure counts are in the
// dependency reads (GET /api/v1/dependencies and /dependencies/timeseries).

// dependencyStatusTop caps the status codes listed.
const dependencyStatusTop = 10

type dependencyStatusInput struct {
	RangeInput
	WindowInput
	App       string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
	Method    string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only calls made while serving requests with this HTTP method; matched upper case."`
	Path      string `query:"path" maxLength:"1024" doc:"Only calls made while serving requests to this route template."`
	System    string `query:"system" maxLength:"64" doc:"System of the dependency, as GET /api/v1/dependencies names it; empty means every system."`
	Target    string `query:"target" maxLength:"255" doc:"Its target, the remote host; without has_target, empty means every target."`
	HasTarget bool   `query:"has_target" doc:"Match target exactly, so an empty target means calls without one."`
	Operation string `query:"operation" maxLength:"32" doc:"Its operation, the HTTP method of the call; empty means every operation."`
}

// dependencyStatusCode is one status code of the calls.
type dependencyStatusCode struct {
	StatusCode uint16 `json:"status_code" doc:"HTTP status the remote answered with."`
	Calls      uint64 `json:"calls" doc:"Estimated calls answered with it: the stored calls, each counted as the number of calls it stands for."`
}

type dependencyStatusOutput struct {
	Body struct {
		Range          string                 `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From           time.Time              `json:"from" doc:"Start of the window (inclusive)."`
		To             time.Time              `json:"to" doc:"End of the window (exclusive)."`
		StoredCalls    uint64                 `json:"stored_calls" doc:"Stored outbound HTTP calls in scope: the spans this read counts. Not the number of calls made, since spans are kept for sampled, failed and slow requests only."`
		Samples        uint64                 `json:"samples" doc:"Stored spans behind the estimates; the same number as stored_calls, under the name every estimate over stored spans uses."`
		EstimatedCalls uint64                 `json:"estimated_calls" doc:"Estimated outbound HTTP calls in scope: the stored calls, each counted as the number of calls it stands for (its sampling weight). estimated_calls = success + redirects + client_errors + server_errors + no_status. An estimate; the exact count is calls in GET /api/v1/dependencies."`
		Margin         float64                `json:"margin" doc:"95% margin of estimated_calls: the true number is within estimated_calls plus or minus this, 19 times out of 20. 0 when nothing was extrapolated."`
		Reliability    string                 `json:"reliability" enum:"exact,high,low" doc:"How far to trust the estimates: exact when every stored call stands for itself (weight 1), so the numbers are counts of stored calls; low with fewer than 30 samples or a margin above a quarter of estimated_calls; high otherwise."`
		Success        uint64                 `json:"success" doc:"Estimated calls answered 2xx."`
		Redirects      uint64                 `json:"redirects" doc:"Estimated calls answered 3xx."`
		ClientErrors   uint64                 `json:"client_errors" doc:"Estimated calls answered 4xx."`
		ServerErrors   uint64                 `json:"server_errors" doc:"Estimated calls answered 5xx."`
		NoStatus       uint64                 `json:"no_status" doc:"Estimated calls without a status from 200 to 599: no response arrived (a refused connection, a timeout) or the SDK did not report one."`
		Failed         uint64                 `json:"failed" doc:"Estimated calls whose span status is error, whatever their HTTP status."`
		Codes          []dependencyStatusCode `json:"codes" nullable:"false" doc:"The most frequent status codes (at most 10), most estimated calls first."`
	}
}

func registerDependencyStatus(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dependency-status-codes",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/status-codes",
		Summary:     "HTTP status of the calls to an outbound dependency, estimated from stored spans",
		Description: "For the outbound HTTP dependencies system, target and operation name: their calls split by the status class " +
			"the remote answered with (2xx, 3xx, 4xx, 5xx, none), and the most frequent status codes. These are estimates from stored " +
			"spans (dep_kind http): spans are kept for sampled, failed and slow requests only, and each is counted as the number of " +
			"calls it stands for (ADR 0018). The answer says how many spans are behind it (samples), the 95% margin of the estimated " +
			"call count and a reliability label. The exact call and failure counts are in GET /api/v1/dependencies." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.dependencyStatus)
}

func (s *Service) dependencyStatus(ctx context.Context, in *dependencyStatusInput) (*dependencyStatusOutput, error) {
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
	where += " AND timestamp >= ? AND timestamp < ? AND dep_kind = 'http'"
	args = append(args, w.from, w.to)
	for _, f := range []struct{ col, val string }{
		{"root_method", strings.ToUpper(in.Method)}, {"root_path", in.Path}, {"dep_system", in.System},
		{"dep_operation", strings.ToUpper(in.Operation)},
	} {
		if f.val != "" {
			where += " AND " + f.col + " = ?"
			args = append(args, f.val)
		}
	}
	if in.Target != "" || in.HasTarget {
		where += " AND dep_target = ?"
		args = append(args, in.Target)
	}
	out := &dependencyStatusOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Codes = w.name, w.from, w.to, []dependencyStatusCode{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	var (
		est                                                          spanEstimateScan
		success, redirects, clientErrors, serverErrors, none, failed float64
	)
	if err := s.ch.QueryRow(qctx, spanEstimateSelect("", `
		sumIf(sampling_weight, status_code BETWEEN 200 AND 299), sumIf(sampling_weight, status_code BETWEEN 300 AND 399),
		sumIf(sampling_weight, status_code BETWEEN 400 AND 499), sumIf(sampling_weight, status_code BETWEEN 500 AND 599),
		sumIf(sampling_weight, status_code NOT BETWEEN 200 AND 599), sumIf(sampling_weight, status = 'error')`, where), args...).
		Scan(append(est.dest(), &success, &redirects, &clientErrors, &serverErrors, &none, &failed)...); err != nil {
		return nil, internalError("dependency status", err)
	}
	e := est.estimate()
	b.StoredCalls, b.Samples, b.Margin, b.Reliability = e.Samples, e.Samples, round2(e.Margin), e.Reliability
	b.Success, b.Redirects, b.ClientErrors, b.ServerErrors = roundCount(success), roundCount(redirects), roundCount(clientErrors), roundCount(serverErrors)
	b.NoStatus, b.Failed = roundCount(none), roundCount(failed)
	// The classes are rounded one by one, so their sum is the total they add up to.
	b.EstimatedCalls = b.Success + b.Redirects + b.ClientErrors + b.ServerErrors + b.NoStatus
	if b.EstimatedCalls == b.NoStatus {
		return out, nil // nothing stored, or nothing with a status
	}
	rows, err := s.ch.Query(qctx, `
		SELECT status_code, sum(sampling_weight) AS c FROM api_spans WHERE `+where+` AND status_code BETWEEN 200 AND 599
		GROUP BY status_code ORDER BY c DESC, status_code LIMIT ?`, append(args, dependencyStatusTop)...)
	if err != nil {
		return nil, internalError("dependency status codes", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			c     dependencyStatusCode
			calls float64
		)
		if err := rows.Scan(&c.StatusCode, &calls); err != nil {
			return nil, internalError("dependency status codes scan", err)
		}
		c.Calls = roundCount(calls)
		b.Codes = append(b.Codes, c)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("dependency status codes rows", err)
	}
	return out, nil
}

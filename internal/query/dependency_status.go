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
// failed and slow requests only, so this is a split of the stored calls and
// never a rate of every call: the exact failure rate is in the dependency
// reads (GET /api/v1/dependencies and /dependencies/timeseries).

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

// dependencyStatusCode is one status code of the stored calls.
type dependencyStatusCode struct {
	StatusCode uint16 `json:"status_code" doc:"HTTP status the remote answered with."`
	Calls      uint64 `json:"calls" doc:"Stored calls answered with it."`
}

type dependencyStatusOutput struct {
	Body struct {
		Range        string                 `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (the smallest that covers a custom window)."`
		From         time.Time              `json:"from" doc:"Start of the window (inclusive)."`
		To           time.Time              `json:"to" doc:"End of the window (exclusive)."`
		StoredCalls  uint64                 `json:"stored_calls" doc:"Stored outbound HTTP calls in scope: the spans this read counts. Not the number of calls made, since spans are kept for sampled, failed and slow requests only."`
		Success      uint64                 `json:"success" doc:"Stored calls answered 2xx."`
		Redirects    uint64                 `json:"redirects" doc:"Stored calls answered 3xx."`
		ClientErrors uint64                 `json:"client_errors" doc:"Stored calls answered 4xx."`
		ServerErrors uint64                 `json:"server_errors" doc:"Stored calls answered 5xx."`
		NoStatus     uint64                 `json:"no_status" doc:"Stored calls without a status from 200 to 599: no response arrived (a refused connection, a timeout) or the SDK did not report one. stored_calls = success + redirects + client_errors + server_errors + no_status."`
		Failed       uint64                 `json:"failed" doc:"Stored calls whose span status is error, whatever their HTTP status."`
		Codes        []dependencyStatusCode `json:"codes" nullable:"false" doc:"The most frequent status codes of the stored calls (at most 10), most calls first."`
	}
}

func registerDependencyStatus(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dependency-status-codes",
		Method:      http.MethodGet,
		Path:        "/api/v1/dependencies/status-codes",
		Summary:     "HTTP status of the stored calls to an outbound dependency",
		Description: "For the outbound HTTP dependencies system, target and operation name: their stored calls split by the status class " +
			"the remote answered with (2xx, 3xx, 4xx, 5xx, none), and the most frequent status codes. Read from stored spans " +
			"(dep_kind http), which are kept for sampled, failed and slow requests only: a split of what is stored, not a rate of " +
			"every call. The exact call and failure counts are in GET /api/v1/dependencies." + readAccess,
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
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	if err := s.ch.QueryRow(qctx, `
		SELECT count(), countIf(status_code BETWEEN 200 AND 299), countIf(status_code BETWEEN 300 AND 399),
		       countIf(status_code BETWEEN 400 AND 499), countIf(status_code BETWEEN 500 AND 599),
		       countIf(status_code NOT BETWEEN 200 AND 599), countIf(status = 'error')
		FROM api_spans WHERE `+where, args...).
		Scan(&b.StoredCalls, &b.Success, &b.Redirects, &b.ClientErrors, &b.ServerErrors, &b.NoStatus, &b.Failed); err != nil {
		return nil, internalError("dependency status", err)
	}
	if b.StoredCalls == b.NoStatus {
		return out, nil // nothing stored, or nothing with a status
	}
	rows, err := s.ch.Query(qctx, `
		SELECT status_code, count() AS c FROM api_spans WHERE `+where+` AND status_code BETWEEN 200 AND 599
		GROUP BY status_code ORDER BY c DESC, status_code LIMIT ?`, append(args, dependencyStatusTop)...)
	if err != nil {
		return nil, internalError("dependency status codes", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var c dependencyStatusCode
		if err := rows.Scan(&c.StatusCode, &c.Calls); err != nil {
			return nil, internalError("dependency status codes scan", err)
		}
		b.Codes = append(b.Codes, c)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("dependency status codes rows", err)
	}
	return out, nil
}

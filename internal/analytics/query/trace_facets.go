package query

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
)

// The facet panel of the trace list (the left column Explore has): for one
// field, its values among the stored traces of the window and how many traces
// each has. The field's own filter is left out, so the other values of a
// ticked field stay listed with their counts, as in Explore.

// traceFacetMax bounds the values one facet returns.
const traceFacetMax = 50

type traceFacetInput struct {
	RangeInput
	WindowInput
	TraceFilterInput
	Field  string `query:"field" required:"true" enum:"status,kind,app,endpoint" doc:"The facet: status (ok or error), kind (request, job, unattributed), app (an app id), or endpoint ('METHOD /route', which the method and path filters take together)."`
	Search string `query:"q" maxLength:"256" doc:"Only values that contain this text, ignoring case (for endpoint)."`
	Limit  int    `query:"limit" minimum:"1" maximum:"50" default:"10" doc:"Most values to return, the most traces first."`
}

type traceFacetValue struct {
	Value  string `json:"value" doc:"The value, as the filter of the same name takes it."`
	Traces uint64 `json:"traces" doc:"Stored traces with this value."`
}

type traceFacetOutput struct {
	Body struct {
		Range   string            `json:"range" doc:"Time range of the response."`
		From    time.Time         `json:"from" doc:"Start of the window (inclusive)."`
		To      time.Time         `json:"to" doc:"End of the window (exclusive)."`
		Field   string            `json:"field" doc:"The facet."`
		Values  []traceFacetValue `json:"values" nullable:"false" doc:"Its values, the most traces first."`
		HasMore bool              `json:"has_more" doc:"More values exist past limit."`
	}
}

// traceFacetExpr is the value of each facet in the folded traces; constants of
// this file, never input.
var traceFacetExpr = map[string]string{
	"status":   "if(t_errors > 0, 'error', 'ok')",
	"kind":     "if(t_attribution = '', 'unattributed', t_attribution)",
	"app":      "toString(arrayJoin(t_apps))",
	"endpoint": "if(t_path = '', '', concat(t_method, ' ', t_path))",
}

func (s *Service) traceFacet(ctx context.Context, in *traceFacetInput) (*traceFacetOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	w, err := resolveTrafficWindow(in.Range, in.From, in.To, s.now())
	if err != nil {
		return nil, err
	}
	expr, ok := traceFacetExpr[in.Field]
	if !ok {
		return nil, huma.Error422UnprocessableEntity("unknown facet field")
	}
	// The field's own filter is left out, so its other values keep their counts.
	f := in.TraceFilterInput
	switch in.Field {
	case "status":
		f.Status = ""
	case "kind":
		f.Kind = ""
	case "app":
		f.App = ""
	case "endpoint":
		f.Method, f.Path = "", ""
	}
	folded, args, err := foldedTraces(p.ProjectID, in.Env, w, &f, true)
	if err != nil {
		return nil, err
	}
	where := "v != ''"
	if in.Search != "" {
		where += " AND positionCaseInsensitiveUTF8(v, ?) > 0"
		args = append(args, in.Search)
	}
	limit := min(max(in.Limit, 1), traceFacetMax)
	args = append(args, limit+1)

	out := &traceFacetOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Field, b.Values = w.name, w.from, w.to, in.Field, []traceFacetValue{}
	qctx, cancel := s.queryCtx(ctx)
	defer cancel()
	rows, err := s.ch.Query(qctx, `SELECT `+expr+` AS v, count() AS n FROM (`+folded+`) WHERE `+where+` GROUP BY v ORDER BY n DESC, v LIMIT ?`, args...)
	if err != nil {
		return nil, internalError("trace facet", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var v traceFacetValue
		if err := rows.Scan(&v.Value, &v.Traces); err != nil {
			return nil, internalError("trace facet scan", err)
		}
		if len(b.Values) == limit {
			b.HasMore = true
			break
		}
		b.Values = append(b.Values, v)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("trace facet rows", err)
	}
	return out, nil
}

func registerTraceFacets(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-trace-facet",
		Method:      http.MethodGet,
		Path:        "/api/v1/traces/facets",
		Summary:     "Values of one trace field, with counts",
		Description: "For the facet panel of the trace list: the values of one field (status, kind, app or endpoint) among the " +
			"traces GET /api/v1/traces lists for the same filters, the most traces first. The field's own filter is not applied, so " +
			"every value of it stays listed. Stored traces only: spans are sampled." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.traceFacet)
}

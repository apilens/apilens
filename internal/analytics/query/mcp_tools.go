package query

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/apilens/apilens/internal/analytics/query/engine"
	"github.com/apilens/apilens/internal/analytics/query/exec"
	"github.com/apilens/apilens/internal/analytics/query/frame"
	"github.com/apilens/apilens/internal/analytics/query/mcp"
	"github.com/apilens/apilens/internal/analytics/query/spec"
	"github.com/apilens/apilens/internal/platform/buildinfo"
)

// The MCP endpoint (ADR 0027): AI agents query apiLens through the same
// engine and the same query document as the dashboard and the query API, so
// what an agent ran is something a person can open and check. The project is
// the caller's read key's (or the session's ?project=), never a tool
// argument; the tools are read-only and run under the ai workload's limits.

// MCPPath is the MCP endpoint.
const MCPPath = "/api/v1/mcp"

// aiRowCap bounds the rows one tool call returns.
const aiRowCap = 200

type mcpInput struct {
	ProjectInput
	RawBody []byte
}

type mcpOutput struct {
	Status      int
	ContentType string `header:"Content-Type"`
	Body        json.RawMessage
}

func registerMCP(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "mcp", Method: http.MethodPost, Path: MCPPath, Summary: "MCP server: query apiLens from an AI agent",
		Description: "A Model Context Protocol endpoint (streamable HTTP, JSON responses, no sessions). Point an MCP client at this URL " +
			"with Authorization: Bearer <read_key>. Tools: list_datasets, describe_fields, get_field_values, run_query and " +
			"validate_query, all read-only, all scoped to the key's project. run_query takes the same query document as " +
			"POST /api/v1/query and answers its frame as structured content." + readAccess,
		Tags: []string{"Dashboard"}, Security: security,
	}, s.mcp)
}

func (s *Service) mcp(ctx context.Context, in *mcpInput) (*mcpOutput, error) {
	if _, err := principalFrom(ctx); err != nil {
		return nil, err
	}
	status, body := s.mcpServer().Handle(ctx, in.RawBody)
	out := &mcpOutput{Status: status}
	if body != nil {
		out.ContentType, out.Body = "application/json", body
	}
	return out, nil
}

// mcpServer is the MCP server of the query engine.
func (s *Service) mcpServer() *mcp.Server {
	return &mcp.Server{
		Name: "apilens", Title: "apiLens", Version: buildinfo.Version,
		Instructions: "apiLens monitors HTTP APIs. Datasets: requests (every API request), logs (application logs), spans (trace spans) " +
			"and rum (browser events). Start with describe_fields for the dataset to learn its fields and measures, then run_query. " +
			"On requests, errors are 5xx (error_rate); 4xx are client errors. Every dataset takes attributes as attr.<key>. Spans and rum " +
			"are sampled: their counts are weighted estimates. Prefer request_type scalar or timeseries over raw rows for questions about " +
			"totals and trends. Every result says which table it read and whether it was cut.",
		Tools:     s.mcpTools(),
		Resources: []mcp.Resource{{URI: "apilens://guide/query", Name: "query-guide", Title: "How to write an apiLens query", Description: "The query document, the filter syntaxes and worked examples.", MimeType: "text/markdown", Text: func(context.Context) (string, error) { return queryGuide, nil }}},
	}
}

func object(props map[string]any, required ...string) map[string]any {
	m := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
	if len(required) > 0 {
		m["required"] = required
	}
	return m
}

// schemaOf is the JSON Schema of t, with its nested types under $defs.
func schemaOf(t reflect.Type, name string) (map[string]any, map[string]any) {
	r := huma.NewMapRegistry("#/$defs/", huma.DefaultSchemaNamer)
	ref := r.Schema(t, true, name)
	defs := map[string]any{}
	for k, v := range r.Map() {
		b, _ := json.Marshal(v)
		var m map[string]any
		_ = json.Unmarshal(b, &m)
		delete(m, "$schema")
		if props, ok := m["properties"].(map[string]any); ok {
			delete(props, "$schema")
		}
		defs[k] = m
	}
	b, _ := json.Marshal(ref)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	return m, defs
}

func (s *Service) mcpTools() []mcp.Tool {
	queryRef, queryDefs := schemaOf(reflect.TypeFor[spec.Query](), "Query")
	frameRef, frameDefs := schemaOf(reflect.TypeFor[frame.Frame](), "Frame")
	format := map[string]any{"type": "string", "enum": []string{"concise", "detailed"}, "description": "concise (default): a short text summary; detailed: every returned row as text too."}
	runInput := object(map[string]any{"query": queryRef, "response_format": format}, "query")
	runInput["$defs"] = queryDefs
	validateInput := object(map[string]any{"query": queryRef, "estimate": map[string]any{"type": "boolean", "description": "Also estimate the rows ClickHouse would read."}}, "query")
	validateInput["$defs"] = queryDefs
	runOutput := map[string]any{"type": "object", "properties": map[string]any{"frame": frameRef, "ui_url": map[string]any{"type": "string"}}, "required": []string{"frame"}, "$defs": frameDefs}

	return []mcp.Tool{
		{
			Name: "list_datasets", Title: "List datasets", ReadOnly: true,
			Description: "Lists the datasets a query can read (requests: every API request; logs: application logs; spans: trace spans; " +
				"rum: browser events), with their measures.",
			InputSchema: object(map[string]any{}),
			Handler: func(ctx context.Context, _ json.RawMessage) mcp.Result {
				ds := DescribeDatasets(s.queryEngine().Registry())
				return mcp.Result{Text: jsonText(ds), Structured: map[string]any{"datasets": ds}}
			},
		},
		{
			Name: "describe_fields", Title: "Describe a dataset's fields", ReadOnly: true,
			Description: "Lists a dataset's fields (key, type, unit, operators, description), its named measures, and the dynamic " +
				"fields seen in this project's data: request body/response/query fields and attributes (attr.<key>). Call it before writing filters.",
			InputSchema: object(map[string]any{
				"dataset": map[string]any{"type": "string", "description": "Dataset name; requests when omitted."},
				"search":  map[string]any{"type": "string", "description": "Only fields whose key, label or synonyms contain this text."},
			}),
			Handler: s.toolDescribeFields,
		},
		{
			Name: "get_field_values", Title: "Get a field's values", ReadOnly: true,
			Description: "Lists the values of one field with their counts, most first: what a filter on the field can name " +
				"(status codes, endpoints, consumers, environments, log levels, span names, a body field such as body.customer.id, or an attribute such as attr.tenant).",
			InputSchema: object(map[string]any{
				"dataset": map[string]any{"type": "string", "description": "Dataset name; requests when omitted."},
				"field":   map[string]any{"type": "string", "description": "The field, e.g. path, status, consumer, env, body.customer.id, attr.tenant."},
				"range":   map[string]any{"type": "string", "enum": []string{"15m", "1h", "6h", "24h", "7d", "30d"}, "description": "Window ending now; 24h when omitted."},
				"filters": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "field:op:value conditions to count under."},
				"search":  map[string]any{"type": "string", "description": "Only values containing this text."},
				"limit":   map[string]any{"type": "integer", "minimum": 1, "maximum": 100},
			}, "field"),
			Handler: s.toolFieldValues,
		},
		{
			Name: "run_query", Title: "Run a query", ReadOnly: true,
			Description: "Runs one query and returns a frame: typed columns plus how it was read. request_type: raw (rows, newest " +
				"first), timeseries (measures per bucket), scalar (measures over the window, per group with group_by), facet (values " +
				"of one field with counts). filters: [\"status:eq:5xx\", \"latency:gt:500\"] (gt and lt mean at least and at most); " +
				"where: an expression with AND, OR, NOT, parentheses, = != > >= < <= CONTAINS IN BETWEEN EXISTS. Measures of requests " +
				"include requests, error_rate (5xx share), client_error_rate, p50/p95/p99_latency_ms, avg_latency_ms, consumers; logs: " +
				"logs, errors, error_rate; spans: spans (weighted), stored_spans, error_rate, p95_duration_ms; rum: events, views, errors, " +
				"sessions. Attributes are attr.<key> on every dataset. Read apilens://guide/query for examples.",
			InputSchema:  runInput,
			OutputSchema: runOutput,
			Handler:      s.toolRunQuery,
		},
		{
			Name: "validate_query", Title: "Check a query", ReadOnly: true,
			Description: "Checks a query without running it and says what it would read: the table and why, the window, the " +
				"filter as one expression and the columns. Use it to fix a query cheaply.",
			InputSchema: validateInput,
			Handler:     s.toolValidateQuery,
		},
	}
}

func jsonText(v any) string {
	b, _ := json.MarshalIndent(v, "", "  ")
	return string(b)
}

func toolError(err error) mcp.Result {
	msg := err.Error()
	if !engine.IsInput(err) {
		msg = "the query failed on the server: " + msg
	}
	return mcp.Result{Text: msg + "\nCheck the field and measure names with describe_fields, or the query with validate_query.", IsError: true}
}

func (s *Service) toolDescribeFields(ctx context.Context, args json.RawMessage) mcp.Result {
	var a struct {
		Dataset string `json:"dataset"`
		Search  string `json:"search"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return mcp.Result{Text: "arguments must be {dataset?, search?}", IsError: true}
	}
	if a.Dataset == "" {
		a.Dataset = "requests"
	}
	p, err := principalFrom(ctx)
	if err != nil {
		return toolError(err)
	}
	d, ok := s.queryEngine().Registry().Get(a.Dataset)
	if !ok {
		return mcp.Result{Text: fmt.Sprintf("unknown dataset %q; call list_datasets", a.Dataset), IsError: true}
	}
	fields, err := DescribeFields(ctx, d, p.ProjectID, a.Search, true, 50)
	if err != nil {
		return toolError(err)
	}
	out := map[string]any{"dataset": d.Name, "implicit_search_field": d.Implicit, "fields": fields, "measures": DescribeMeasures(d)}
	var b strings.Builder
	fmt.Fprintf(&b, "Dataset %s: %s\n\nFields (key · type · operators):\n", d.Name, d.Description)
	for _, f := range fields {
		unit := ""
		if f.Unit != "" {
			unit = " (" + f.Unit + ")"
		}
		fmt.Fprintf(&b, "- %s · %s%s · %s", f.Key, f.Type, unit, strings.Join(f.Ops, ", "))
		if f.Description != "" {
			fmt.Fprintf(&b, " — %s", f.Description)
		}
		b.WriteString("\n")
	}
	b.WriteString("\nMeasures:\n")
	for _, m := range DescribeMeasures(d) {
		fmt.Fprintf(&b, "- %s — %s\n", m.Key, m.Description)
	}
	return mcp.Result{Text: b.String(), Structured: out}
}

func (s *Service) toolFieldValues(ctx context.Context, args json.RawMessage) mcp.Result {
	var a struct {
		Dataset string   `json:"dataset"`
		Field   string   `json:"field"`
		Range   string   `json:"range"`
		Filters []string `json:"filters"`
		Search  string   `json:"search"`
		Limit   int      `json:"limit"`
	}
	if err := json.Unmarshal(args, &a); err != nil || a.Field == "" {
		return mcp.Result{Text: "arguments must be {field, dataset?, range?, filters?, search?, limit?}", IsError: true}
	}
	if a.Dataset == "" {
		a.Dataset = "requests"
	}
	q := spec.Query{Dataset: a.Dataset, RequestType: spec.Facet, Time: spec.Time{Range: a.Range}, Filters: a.Filters, GroupBy: []string{a.Field}, Search: a.Search, Limit: min(max(a.Limit, 1), 100)}
	if a.Limit == 0 {
		q.Limit = 20
	}
	return s.runTool(ctx, q, "concise")
}

func (s *Service) toolRunQuery(ctx context.Context, args json.RawMessage) mcp.Result {
	var a struct {
		Query          json.RawMessage `json:"query"`
		ResponseFormat string          `json:"response_format"`
	}
	if err := json.Unmarshal(args, &a); err != nil || len(a.Query) == 0 {
		return mcp.Result{Text: "arguments must be {query, response_format?}; query is the query document", IsError: true}
	}
	q, err := spec.Decode(a.Query)
	if err != nil {
		return toolError(err)
	}
	if q.Limit == 0 && (q.RequestType == spec.Raw || q.RequestType == "") {
		q.Limit = 20
	}
	q.Limit = min(q.Limit, aiRowCap)
	return s.runTool(ctx, q, a.ResponseFormat)
}

func (s *Service) toolValidateQuery(ctx context.Context, args json.RawMessage) mcp.Result {
	var a struct {
		Query    json.RawMessage `json:"query"`
		Estimate bool            `json:"estimate"`
	}
	if err := json.Unmarshal(args, &a); err != nil || len(a.Query) == 0 {
		return mcp.Result{Text: "arguments must be {query, estimate?}", IsError: true}
	}
	q, err := spec.Decode(a.Query)
	if err != nil {
		return toolError(err)
	}
	req, err := s.engineRequest(ctx, "mcp", exec.AI, q)
	if err != nil {
		return toolError(err)
	}
	v, err := s.queryEngine().Validate(ctx, req, a.Estimate)
	if err != nil {
		return toolError(err)
	}
	return mcp.Result{Text: "The query is valid.\n" + jsonText(v), Structured: v}
}

func (s *Service) runTool(ctx context.Context, q spec.Query, format string) mcp.Result {
	req, err := s.engineRequest(ctx, "mcp", exec.AI, q)
	if err != nil {
		return toolError(err)
	}
	f, err := s.queryEngine().Run(ctx, req)
	if err != nil {
		return toolError(err)
	}
	structured := map[string]any{"frame": f}
	ui := s.exploreURL(ctx, q)
	if ui != "" {
		structured["ui_url"] = ui
	}
	return mcp.Result{Text: summarize(f, format == "detailed", ui), Structured: structured}
}

// exploreURL is the dashboard page showing q's rows, when Explore can show
// them: a raw requests query whose filter is legacy conditions only.
func (s *Service) exploreURL(ctx context.Context, q spec.Query) string {
	if (q.Dataset != "" && q.Dataset != "requests") || q.Where != "" || s.catalog == nil || (q.RequestType != "" && q.RequestType != spec.Raw) {
		return ""
	}
	p, err := principalFrom(ctx)
	if err != nil {
		return ""
	}
	proj, err := s.catalog.GetProjectWithOrg(ctx, p.ProjectID)
	if err != nil {
		return ""
	}
	v := url.Values{}
	switch {
	case q.Time.From != "":
		v.Set("from", q.Time.From)
		if q.Time.To != "" {
			v.Set("to", q.Time.To)
		}
	case q.Time.Range != "" && q.Time.Range != "24h":
		v.Set("range", q.Time.Range)
	}
	for _, c := range q.Filters {
		v.Add("filter", c)
	}
	u := "/project/" + url.PathEscape(proj.Slug) + "/explore"
	if enc := v.Encode(); enc != "" {
		u += "?" + enc
	}
	return u
}

// summarize writes a frame as short text for a model: what was read, then
// the rows (the first 20 when concise), then what was left out.
func summarize(f *frame.Frame, detailed bool, ui string) string {
	var b strings.Builder
	m := f.Meta
	fmt.Fprintf(&b, "%s over %s, %s to %s (%s). %d rows.\n", m.RequestType, m.Source, m.From.Format(time.RFC3339), m.To.Format(time.RFC3339), m.Reason, m.Rows)
	names := make([]string, len(f.Fields))
	for i, fl := range f.Fields {
		names[i] = fl.Name
		if fl.Unit != "" {
			names[i] += " (" + fl.Unit + ")"
		}
	}
	b.WriteString(strings.Join(names, " | ") + "\n")
	limit := m.Rows
	if !detailed {
		limit = min(limit, 20)
	}
	for j := range limit {
		cells := make([]string, len(f.Fields))
		for i := range f.Fields {
			cells[i] = cell(f.Values[i][j])
		}
		b.WriteString(strings.Join(cells, " | ") + "\n")
	}
	if limit < m.Rows {
		fmt.Fprintf(&b, "… %d more rows in structured content (response_format detailed lists them all).\n", m.Rows-limit)
	}
	if m.Truncated {
		switch m.RequestType {
		case spec.Raw:
			b.WriteString("More rows exist: page with cursor = meta.next_cursor, or narrow the filter.\n")
		case spec.Facet:
			b.WriteString("More values exist: raise limit, page with offset, or narrow with search.\n")
		default:
			b.WriteString("More groups exist: raise limit or narrow the filter.\n")
		}
	}
	for _, w := range m.Warnings {
		b.WriteString("Note: " + w + "\n")
	}
	if ui != "" {
		b.WriteString("Open in apiLens: " + ui + "\n")
	}
	return b.String()
}

func cell(v any) string {
	switch x := v.(type) {
	case nil:
		return "—"
	case time.Time:
		return x.Format(time.RFC3339)
	case float64:
		return fmt.Sprintf("%.4g", x)
	}
	return fmt.Sprint(v)
}

// queryGuide is the apilens://guide/query resource.
const queryGuide = "# apiLens query guide\n\n" +
	"A query is one JSON document:\n\n" +
	"```json\n{\"dataset\": \"requests\", \"request_type\": \"scalar\", \"time\": {\"range\": \"24h\"},\n" +
	" \"filters\": [\"status:eq:5xx\"], \"aggregations\": [{\"measure\": \"requests\"}], \"group_by\": [\"path\"], \"limit\": 10}\n```\n\n" +
	"## request_type\n\n" +
	"- `raw`: rows newest first. `select` names fields; `limit` rows; page with `cursor` = the last frame's `meta.next_cursor`.\n" +
	"- `timeseries`: `aggregations` per time bucket (`step` 1m..1d, or picked automatically), optionally per `group_by` (top `limit` series).\n" +
	"- `scalar`: `aggregations` over the whole window; with `group_by`, one row per group, ordered by `order` (default: first aggregation, largest first).\n" +
	"- `facet`: the values of the one `group_by` field with their request counts (`search`, `limit`, `offset`).\n\n" +
	"## time\n\n`{\"range\": \"15m|1h|6h|24h|7d|30d\"}` or `{\"from\": \"2026-12-26T10:00:00Z\", \"to\": \"...\"}`. At most 31 days. " +
	"Queries that need raw rows (raw, facet, consumers, a status or consumer filter) span at most 7 days.\n\n" +
	"## filters (the Explore URL syntax)\n\n`field:op:value`. Ops: eq, neq, contains, ncontains, gt (at least), lt (at most), between (a-b). " +
	"Values of one field's eq are alternatives (OR); everything else is AND.\n\n" +
	"- `status:eq:5xx`, `status:eq:404`, `status:eq:500-503`\n- `level:eq:error` (success < 400, warning 4xx, error 5xx)\n" +
	"- `path:eq:/orders/{id}` (a route template), `path:contains:checkout`\n- `latency:gt:1000` (ms, at least)\n" +
	"- `consumer:eq:acme`, `env:eq:production`, `method:eq:POST`\n- `body.customer.id:eq:42`, `response.items[].sku:eq:A-1`, `query.page:gt:2`\n\n" +
	"## where (expressions)\n\n`status = \"5xx\" OR latency >= 1000`; `path CONTAINS \"/checkout\" AND NOT consumer IN (\"bot\", \"test\")`; " +
	"`latency BETWEEN 100 AND 500`; `body.coupon EXISTS`. `>` and `<` are strict. A bare word searches the path.\n\n" +
	"## measures (requests)\n\nrequests, client_errors (4xx), server_errors (5xx), error_rate (5xx share, 0-1), client_error_rate, " +
	"p50_latency_ms, p75_latency_ms, p90_latency_ms, p95_latency_ms, p99_latency_ms, avg_latency_ms, max_latency_ms, time_spent_ms, " +
	"request_bytes, response_bytes, consumers (unique, raw rows only).\n\n" +
	"## other datasets\n\n" +
	"- `logs`: every application log. Fields level (TRACE..CRITICAL), severity (1-24; `severity >= 13` is warning and up), message, " +
	"template, logger, path, status, consumer, trace_id, log_id. Measures logs, errors (ERROR and CRITICAL), warnings, error_rate, traces.\n" +
	"- `spans`: every stored span. Fields name, kind, service, duration (ms), status (ok, error), status_code, root, root_path, " +
	"dep_kind, dep_system, dep_target, trace_id. Spans are sampled: spans, errors, avg_duration_ms, time_spent_ms and the p50/p95/p99 " +
	"duration are estimates weighted by sampling_weight; stored_spans and traces count what is stored.\n" +
	"- `rum`: every browser event. Fields type (view, vital, resource, error), page, session, vital, vital_value, url_path, status, " +
	"duration, error_type, message, browser, os, device. Measures events, views, errors, resources, failed_calls, sessions (weighted).\n\n" +
	"## attributes\n\nEvery dataset takes its attributes as `attr.<key>`: `attr.tenant:eq:acme`, `attr.cart.items > 2`, " +
	"`attr.region EXISTS`; select, group and facet by them too. Text operators read the text value, > < and BETWEEN the numeric one " +
	"(attributes sent as numbers).\n\n" +
	"## examples\n\n" +
	"Slowest endpoints today: `{\"dataset\":\"requests\",\"request_type\":\"scalar\",\"aggregations\":[{\"measure\":\"p95_latency_ms\"},{\"measure\":\"requests\"}],\"group_by\":[\"method\",\"path\"],\"limit\":10}`\n\n" +
	"Error rate per hour this week: `{\"dataset\":\"requests\",\"request_type\":\"timeseries\",\"time\":{\"range\":\"7d\"},\"step\":\"1h\",\"aggregations\":[{\"measure\":\"error_rate\"}]}`\n\n" +
	"Latest failing requests of one consumer: `{\"dataset\":\"requests\",\"request_type\":\"raw\",\"filters\":[\"consumer:eq:acme\",\"status:eq:5xx\"],\"limit\":20}`\n\n" +
	"Which status codes: `{\"dataset\":\"requests\",\"request_type\":\"facet\",\"group_by\":[\"status\"]}`\n\n" +
	"Error logs per tenant: `{\"dataset\":\"logs\",\"request_type\":\"scalar\",\"where\":\"severity >= 17\",\"group_by\":[\"attr.tenant\"]}`\n\n" +
	"Slowest database calls: `{\"dataset\":\"spans\",\"request_type\":\"scalar\",\"filters\":[\"dep_kind:eq:db\"],\"aggregations\":[{\"measure\":\"p95_duration_ms\"},{\"measure\":\"spans\"}],\"group_by\":[\"dep_target\"]}`\n\n" +
	"Browser errors per page: `{\"dataset\":\"rum\",\"request_type\":\"scalar\",\"filters\":[\"type:eq:error\"],\"aggregations\":[{\"measure\":\"errors\"}],\"group_by\":[\"page\"]}`\n"

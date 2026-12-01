package query

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

// The AI view's calls and models (ADR 0011, P5.3-P5.5): the window's LLM
// calls one by one, one call with the request that made it, and each model
// with its spend, latency and the endpoints that use it.

// aiCallID is the identity of one api_llm_calls row (it has no id column): the
// app, the start in Unix milliseconds, the provider's response id, the span
// and the attempt. Encoded as an opaque id, as request ids are.
type aiCallID struct {
	app        uuid.UUID
	ms         int64
	responseID string
	spanID     string
	attempt    uint16
}

func (id aiCallID) encode() string {
	return base64.RawURLEncoding.EncodeToString([]byte(strings.Join([]string{
		id.app.String(), strconv.FormatInt(id.ms, 10), strconv.FormatUint(uint64(id.attempt), 10), id.spanID, id.responseID,
	}, "\n")))
}

func decodeAICallID(s string) (aiCallID, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return aiCallID{}, err
	}
	parts := strings.SplitN(string(raw), "\n", 5)
	if len(parts) != 5 {
		return aiCallID{}, errors.New("malformed call id")
	}
	app, err := uuid.Parse(parts[0])
	if err != nil {
		return aiCallID{}, err
	}
	ms, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return aiCallID{}, err
	}
	attempt, err := strconv.ParseUint(parts[2], 10, 16)
	if err != nil {
		return aiCallID{}, err
	}
	return aiCallID{app: app, ms: ms, attempt: uint16(attempt), spanID: parts[3], responseID: parts[4]}, nil
}

// aiCallRow is one call in the calls list: the call as request detail shows
// it, what made it and who for.
type aiCallRow struct {
	ID string `json:"id" doc:"Opaque call id, for GET /api/v1/ai/calls/{id}."`
	llmCallOut
	Environment  string `json:"environment" doc:"Environment of the app that made the call."`
	TraceID      string `json:"trace_id" doc:"Trace of the work that made the call; empty when none."`
	Method       string `json:"method" doc:"HTTP method of the endpoint whose request made the call; empty outside a request."`
	Path         string `json:"path" doc:"Route template of that endpoint; empty outside a request."`
	ConsumerID   string `json:"consumer_id" doc:"The consumer the request was for; empty when none was identified."`
	ConsumerName string `json:"consumer_name" doc:"Its display name when the SDK reported one."`
	JobName      string `json:"job_name" doc:"The background job that made the call (attribution job); empty otherwise."`
}

// aiCallRowColumns follow llmCallColumns in a calls read, in aiCallRow's order.
const aiCallRowColumns = `environment, trace_id, method, path, consumer_id, consumer_name, job_name`

type aiCallsInput struct {
	RangeInput
	WindowInput
	App         string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
	Method      string `query:"method" maxLength:"16" pattern:"^[A-Za-z]*$" doc:"Only calls made while serving requests with this HTTP method; matched upper case."`
	Path        string `query:"path" maxLength:"1024" doc:"Only calls made while serving requests to this route template."`
	Consumer    string `query:"consumer" maxLength:"256" doc:"Only calls made for this consumer id."`
	Provider    string `query:"provider" maxLength:"64" doc:"Only calls to this provider (openai, anthropic, ...)."`
	Model       string `query:"model" maxLength:"256" doc:"Only calls answered by this model (as the overview and models list name it)."`
	Status      string `query:"status" enum:"ok,error," doc:"Only calls that succeeded (ok) or failed (error); empty means both."`
	Attribution string `query:"attribution" enum:"request,job,propagated,none," doc:"Only calls with this attribution; empty means all."`
	Estimated   bool   `query:"estimated" doc:"Only calls whose tokens were estimated (the provider reported no usage)."`
	Limit       int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most calls to list."`
	Offset      int    `query:"offset" minimum:"0" maximum:"10000" default:"0" doc:"Calls to skip, for paging."`
}

type aiCallsOutput struct {
	Body struct {
		Range string      `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From  time.Time   `json:"from" doc:"Start of the window (inclusive)."`
		To    time.Time   `json:"to" doc:"End of the window (exclusive)."`
		Total uint64      `json:"total" doc:"Calls matching the filters in the window, across all pages."`
		Calls []aiCallRow `json:"calls" nullable:"false" doc:"One page of calls, latest first, priced as request detail prices them."`
	}
}

type aiCallInput struct {
	ProjectInput
	ID string `path:"id" maxLength:"1024" doc:"Call id from the id field of a calls list row."`
}

type aiCallOutput struct {
	Body struct {
		Call aiCallRow `json:"call" doc:"The call."`
		// RequestID opens the request that made the call (AI → API).
		RequestID string `json:"request_id" doc:"Id of the request whose serving made the call, for GET /api/v1/requests/{id}; empty when it was made outside a request or that request is not kept."`
	}
}

type aiModelEndpoint struct {
	Method string `json:"method" doc:"HTTP method of the endpoint."`
	Path   string `json:"path" doc:"Route template of the endpoint."`
	AISpend
}

type aiModelRow struct {
	Provider string `json:"provider" doc:"Provider as captured."`
	Model    string `json:"model" doc:"Model as the provider answered (or as requested when it did not say)."`
	AISpend
	Errors        uint64            `json:"errors" doc:"Calls that failed."`
	DurationP50Ms *float64          `json:"duration_p50_ms" doc:"Median call duration; null without calls."`
	DurationP95Ms *float64          `json:"duration_p95_ms" doc:"95th percentile call duration; null without calls."`
	TTFTP95Ms     *float64          `json:"ttft_p95_ms" doc:"95th percentile time to first token of its streamed calls; null without any."`
	Endpoints     []aiModelEndpoint `json:"endpoints" nullable:"false" doc:"Endpoints whose requests called the model, by cost, then calls (at most 5)."`
	Unlinked      AISpend           `json:"unlinked" doc:"Its calls made outside a request (background jobs, work handed off without its route)."`
}

type aiModelsInput struct {
	RangeInput
	WindowInput
	App string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
}

type aiModelsOutput struct {
	Body struct {
		Range  string       `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From   time.Time    `json:"from" doc:"Start of the window (inclusive)."`
		To     time.Time    `json:"to" doc:"End of the window (exclusive)."`
		Models []aiModelRow `json:"models" nullable:"false" doc:"Every model called in the window (at most 100), by cost, then calls; a model with no known price sorts after every priced one."`
	}
}

// aiModelsMax bounds the models list; aiModelEndpoints how many endpoints each lists.
const (
	aiModelsMax      = 100
	aiModelEndpoints = 5
)

func registerAICalls(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-ai-calls",
		Method:      "GET",
		Path:        "/api/v1/ai/calls",
		Summary:     "The project's LLM calls",
		Description: "The LLM calls of the window one by one, latest first (ADR 0011), narrowed by endpoint, consumer, provider, model, " +
			"outcome, attribution or estimated usage, each priced as request detail prices it." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.aiCalls)
	huma.Register(api, huma.Operation{
		OperationID: "get-ai-call",
		Method:      "GET",
		Path:        "/api/v1/ai/calls/{id}",
		Summary:     "One LLM call",
		Description: "One LLM call by the id the calls list gives it, with the id of the request whose serving made it." + readAccess,
		Tags:        []string{"Dashboard"},
		Security:    security,
	}, s.aiCall)
	huma.Register(api, huma.Operation{
		OperationID: "list-ai-models",
		Method:      "GET",
		Path:        "/api/v1/ai/models",
		Summary:     "The models the project calls",
		Description: "Each model called in the window with its cost, tokens, failures and latency, and the endpoints that call it most." + readAccess,
		Tags:        []string{"Dashboard"},
		Security:    security,
	}, s.aiModels)
}

func (s *Service) aiCalls(ctx context.Context, in *aiCallsInput) (*aiCallsOutput, error) {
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
	where += " AND timestamp >= ? AND timestamp < ?"
	args = append(args, w.from, w.to)
	for _, f := range []struct {
		col, val string
	}{
		{"method", strings.ToUpper(in.Method)}, {"path", in.Path}, {"consumer_id", in.Consumer}, {"provider", in.Provider},
		{"model", in.Model}, {"status", in.Status}, {"attribution", in.Attribution},
	} {
		if f.val != "" {
			where += " AND " + f.col + " = ?"
			args = append(args, f.val)
		}
	}
	if in.Estimated {
		where += " AND usage_estimated = 1"
	}
	limit := in.Limit
	if limit <= 0 {
		limit = 50
	}
	out := &aiCallsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Calls = w.name, w.from, w.to, []aiCallRow{}

	qctx, cancel := queryCtx(ctx)
	defer cancel()
	if err := s.ch.QueryRow(qctx, `SELECT count() FROM api_llm_calls WHERE `+where, args...).Scan(&b.Total); err != nil {
		return nil, internalError("ai calls total", err)
	}
	if b.Total == 0 {
		return out, nil
	}
	rows, err := s.ch.Query(qctx, `SELECT `+llmCallColumns+`, `+aiCallRowColumns+` FROM api_llm_calls WHERE `+where+`
		ORDER BY timestamp DESC, response_id, span_id, attempt LIMIT ? OFFSET ?`, append(args, limit, in.Offset)...)
	if err != nil {
		return nil, internalError("ai calls", err)
	}
	defer func() { _ = rows.Close() }()
	cat := priceCatalog()
	for rows.Next() {
		var r aiCallRow
		c, err := scanLlmCall(rows, cat, &r.Environment, &r.TraceID, &r.Method, &r.Path, &r.ConsumerID, &r.ConsumerName, &r.JobName)
		if err != nil {
			return nil, internalError("ai calls scan", err)
		}
		r.llmCallOut = c
		r.ID = callIDOf(c)
		b.Calls = append(b.Calls, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("ai calls rows", err)
	}
	return out, nil
}

// callIDOf is the opaque id of a scanned call.
func callIDOf(c llmCallOut) string {
	app, _ := uuid.Parse(c.AppID)
	return aiCallID{app: app, ms: c.Timestamp.UnixMilli(), responseID: c.ResponseID, spanID: c.SpanID, attempt: c.Attempt}.encode()
}

func (s *Service) aiCall(ctx context.Context, in *aiCallInput) (*aiCallOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	id, err := decodeAICallID(in.ID)
	if err != nil {
		return nil, huma.Error404NotFound("call not found")
	}
	at := time.UnixMilli(id.ms).UTC()
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	// The app and the hour lead the sort key, so the read finds the row's granules directly.
	rows, err := s.ch.Query(qctx, `SELECT `+llmCallColumns+`, `+aiCallRowColumns+` FROM api_llm_calls
		WHERE project_id = ? AND app_id = ? AND toStartOfHour(timestamp) = toStartOfHour(?) AND timestamp = ?
		  AND response_id = ? AND span_id = ? AND attempt = ? LIMIT 1`,
		p.ProjectID, id.app, at, at, id.responseID, id.spanID, id.attempt)
	if err != nil {
		return nil, internalError("ai call", err)
	}
	defer func() { _ = rows.Close() }()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return nil, internalError("ai call rows", err)
		}
		return nil, huma.Error404NotFound("call not found")
	}
	out := &aiCallOutput{}
	r := &out.Body.Call
	c, err := scanLlmCall(rows, priceCatalog(), &r.Environment, &r.TraceID, &r.Method, &r.Path, &r.ConsumerID, &r.ConsumerName, &r.JobName)
	if err != nil {
		return nil, internalError("ai call scan", err)
	}
	r.llmCallOut, r.ID = c, in.ID
	if r.TraceID != "" && r.Path != "" {
		if out.Body.RequestID, err = s.callRequest(qctx, p.ProjectID, *r); err != nil {
			return nil, internalError("ai call request", err)
		}
	}
	return out, nil
}

// callRequest is the id of the request whose serving made the call: same app,
// trace, method and route, started before the call (at most an hour before,
// for calls made after the response) and not after it. Empty when none is kept.
func (s *Service) callRequest(ctx context.Context, project uuid.UUID, c aiCallRow) (string, error) {
	app, err := uuid.Parse(c.AppID)
	if err != nil {
		return "", nil
	}
	var (
		ts            time.Time
		trace, spanID string
	)
	err = s.ch.QueryRow(ctx, `SELECT timestamp, trace_id, span_id FROM api_requests
		WHERE project_id = ? AND app_id = ? AND trace_id = ? AND method = ? AND path = ? AND timestamp >= ? AND timestamp <= ?
		ORDER BY timestamp DESC LIMIT 1`,
		project, app, c.TraceID, c.Method, c.Path, c.Timestamp.Add(-afterResponseWindow-llmClockSlack), c.Timestamp.Add(llmClockSlack)).Scan(&ts, &trace, &spanID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return requestID{ms: ts.UnixMilli(), traceID: trace, spanID: spanID}.encode(), nil
}

func (s *Service) aiModels(ctx context.Context, in *aiModelsInput) (*aiModelsOutput, error) {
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
	out := &aiModelsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Models = w.name, w.from, w.to, []aiModelRow{}
	rollup := strings.Replace(w.table, "api_requests", "api_llm", 1)
	where += " AND bucket >= ? AND bucket < ?"
	args = append(args, w.from, w.to)

	qctx, cancel := queryCtx(ctx)
	defer cancel()
	type latency struct{ dur, ttft []float64 }
	lat := map[string]latency{}
	models := map[string]*aiModelRow{}
	endpoints := map[string]map[string]*aiModelEndpoint{}
	var g errgroup.Group
	g.Go(func() error {
		rows, err := s.ch.Query(qctx, `SELECT provider, model, quantilesTDigestMerge(0.5, 0.95, 0.99)(duration),
			quantilesTDigestIfMerge(0.5, 0.95, 0.99)(ttft) FROM `+rollup+` WHERE `+where+` GROUP BY provider, model`, args...)
		if err != nil {
			return internalError("ai models latency", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				provider, model string
				l               latency
			)
			if err := rows.Scan(&provider, &model, &l.dur, &l.ttft); err != nil {
				return internalError("ai models latency scan", err)
			}
			lat[provider+"\x00"+model] = l
		}
		return wrapErr("ai models latency rows", rows.Err())
	})
	g.Go(func() error {
		return wrapErr("ai models", s.llmSpendBy(qctx, rollup, false, []string{"provider", "model", "method", "path"}, where, args, func(d []string, sp AISpend, failed uint64) {
			k := d[0] + "\x00" + d[1]
			m := models[k]
			if m == nil {
				m = &aiModelRow{Provider: d[0], Model: d[1], Endpoints: []aiModelEndpoint{}}
				models[k] = m
				endpoints[k] = map[string]*aiModelEndpoint{}
			}
			m.add(sp)
			m.Errors += failed
			if d[3] == "" {
				m.Unlinked.add(sp)
				return
			}
			ek := d[2] + " " + d[3]
			e := endpoints[k][ek]
			if e == nil {
				e = &aiModelEndpoint{Method: d[2], Path: d[3]}
				endpoints[k][ek] = e
			}
			e.add(sp)
		}))
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	for k, m := range models {
		l := lat[k]
		m.DurationP50Ms, m.DurationP95Ms, m.TTFTP95Ms = quantileAt(l.dur, 0, true), quantileAt(l.dur, 1, true), quantileAt(l.ttft, 1, false)
		eps := make([]aiModelEndpoint, 0, len(endpoints[k]))
		for _, e := range endpoints[k] {
			eps = append(eps, *e)
		}
		m.Endpoints = topBySpend(eps, aiModelEndpoints, func(e aiModelEndpoint) AISpend { return e.AISpend }, func(e aiModelEndpoint) string { return e.Path + " " + e.Method })
		b.Models = append(b.Models, *m)
	}
	b.Models = topBySpend(b.Models, aiModelsMax, func(m aiModelRow) AISpend { return m.AISpend }, func(m aiModelRow) string { return m.Provider + "/" + m.Model })
	return out, nil
}

// topBySpend orders rows by cost, then calls, then name, and keeps the first n.
// A row whose calls all lack a price has no known cost and so sorts after every priced one.
func topBySpend[T any](rows []T, n int, spend func(T) AISpend, name func(T) string) []T {
	sort.Slice(rows, func(i, j int) bool {
		a, b := spend(rows[i]), spend(rows[j])
		if a.CostNUSD != b.CostNUSD {
			return a.CostNUSD > b.CostNUSD
		}
		if a.Calls != b.Calls {
			return a.Calls > b.Calls
		}
		return name(rows[i]) < name(rows[j])
	})
	return rows[:min(len(rows), n)]
}

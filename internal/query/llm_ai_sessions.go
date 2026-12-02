package query

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"
)

// AI sessions (ADR 0011, P5.6): agent work as a thread. A session is a
// conversation (the calls the SDK tagged with one conversation id) or, when
// none was set, one agent run (the calls of one trace that looped: two model
// calls or more, or any tool call). Each trace of a session is a turn; each
// model call of a turn is a step, with the tools it asked for and the spans
// the app recorded before the next step (the tools' work), and its prompt and
// reply when an SDK captured them (P8.6). A conversation's turns are its
// requests, each linked by request_id (P8.7: the Conversations view).

// sessionKeyExpr is a call's session: its conversation, else its trace.
const sessionKeyExpr = `if(conversation_id != '', concat('c:', conversation_id), concat('t:', trace_id))`

// sessionColumns are what the sessions list and its pricing read of a call.
const sessionColumns = `app_id, timestamp, attempt, trace_id, span_id, request_model, response_id, conversation_id,
	tool_calls, status, agent_name, consumer_id, consumer_name, provider, model, operation, pricing_tier, service_tier,
	unit_kind, input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, output_tokens,
	reasoning_tokens, audio_in_tokens, audio_out_tokens, image_in_tokens, units, provider_cost_nusd, error_type`

// A turn is flagged as a possible loop when one tool is asked for in this many
// model steps in a row, or when it takes this many model steps.
const (
	loopSameToolSteps = 3
	loopTurnSteps     = 15
	// sessionMaxCalls bounds the calls a session's thread reads; sessionSpansPerTrace the
	// spans of each turn's trace, and sessionRequestsPerTrace its requests.
	sessionMaxCalls         = 2000
	sessionSpansPerTrace    = 2000
	sessionRequestsPerTrace = 20
)

type aiSessionRow struct {
	Key            string    `json:"key" doc:"Opaque session key, for GET /api/v1/ai/sessions/{key}: c:<conversation id> or t:<trace id>."`
	Kind           string    `json:"kind" enum:"conversation,run" doc:"conversation: calls the SDK tagged with one conversation id; run: one trace's agent loop with no conversation id."`
	ConversationID string    `json:"conversation_id" doc:"The conversation id; empty for a run."`
	Agent          string    `json:"agent" doc:"Agent name the SDK reported; empty when none."`
	ConsumerID     string    `json:"consumer_id" doc:"The consumer the session's requests were for; empty when none was identified."`
	ConsumerName   string    `json:"consumer_name" doc:"Its display name when the SDK reported one."`
	Turns          uint64    `json:"turns" doc:"Traces (one per request or job run) in the session."`
	ToolCalls      uint64    `json:"tool_calls" doc:"Tool calls the models asked for."`
	Tools          []string  `json:"tools" nullable:"false" doc:"Tools the models asked for (at most 10)."`
	Errors         uint64    `json:"errors" doc:"Model calls that failed."`
	First          time.Time `json:"first" doc:"First model call in the window."`
	Last           time.Time `json:"last" doc:"Last model call in the window."`
	AISpend
}

type aiSessionsInput struct {
	RangeInput
	WindowInput
	App      string `query:"app" format:"uuid" doc:"Only calls of this app; empty means every app of the project. An app of another project matches nothing."`
	Agent    string `query:"agent" maxLength:"256" doc:"Only sessions with calls by this agent."`
	Tool     string `query:"tool" maxLength:"256" doc:"Only sessions in which a model asked for this tool."`
	Consumer string `query:"consumer" maxLength:"256" doc:"Only sessions for this consumer id."`
	Limit    int    `query:"limit" minimum:"1" maximum:"200" default:"50" doc:"Most sessions to list."`
	Offset   int    `query:"offset" minimum:"0" maximum:"10000" default:"0" doc:"Sessions to skip, for paging."`
}

type aiSessionsOutput struct {
	Body struct {
		PricingDegraded bool           `json:"pricing_degraded" doc:"Some of the project's AI price overrides could not be read, so some costs may be at list price; try again shortly."`
		Range           string         `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From            time.Time      `json:"from" doc:"Start of the window (inclusive)."`
		To              time.Time      `json:"to" doc:"End of the window (exclusive)."`
		Total           uint64         `json:"total" doc:"Sessions matching the filters in the window, across all pages."`
		Sessions        []aiSessionRow `json:"sessions" nullable:"false" doc:"One page of sessions, latest activity first."`
	}
}

type aiSessionInput struct {
	ProjectInput
	Key string `path:"key" maxLength:"1100" doc:"Session key from the key field of a sessions list row."`
	Env string `query:"env" maxLength:"64" doc:"Only calls of this environment (as the list was narrowed); empty means all. A conversation id reused across environments is then one session per environment."`
	App string `query:"app" format:"uuid" doc:"Only calls of this app (as the list was narrowed); empty means every app."`
}

// aiToolUse is a tool asked for, and how many times.
type aiToolUse struct {
	Name  string `json:"name" doc:"Tool name, as the model asked for it."`
	Calls uint64 `json:"calls" doc:"Times the model asked for it."`
}

// aiToolWork is the spans the app recorded between a model step and the
// next: the work its tools did.
type aiToolWork struct {
	Spans      int      `json:"spans" doc:"Spans that started between the step's end and the next step's start (not other model calls)."`
	DurationMs float64  `json:"duration_ms" doc:"Time those spans covered, overlaps counted once."`
	Errors     int      `json:"errors" doc:"Those spans that failed."`
	Names      []string `json:"names" nullable:"false" doc:"Their names, most time first (at most 5)."`
}

type aiSessionStep struct {
	Call    aiCallRow     `json:"call" doc:"The model call."`
	Tools   []aiToolUse   `json:"tools" nullable:"false" doc:"Tools it asked for, repeats grouped, in first-asked order."`
	Work    aiToolWork    `json:"work" doc:"What ran before the next step (or the turn's end)."`
	Content LLMContentOut `json:"content" doc:"The step's prompt and reply when an SDK captured them; hidden without ai.content.read; omitted past 4 MB of content in the thread (read the call); unavailable when it could not be read."`
}

type aiSessionTurn struct {
	TraceID    string          `json:"trace_id" doc:"The turn's trace."`
	Method     string          `json:"method" doc:"HTTP method of the request that ran the turn; empty outside a request."`
	Path       string          `json:"path" doc:"Its route template; empty outside a request."`
	JobName    string          `json:"job_name" doc:"The background job that ran the turn; empty otherwise."`
	RequestID  string          `json:"request_id" doc:"Id of the request that ran the turn, for GET /api/v1/requests/{id}; empty when none is kept."`
	Start      time.Time       `json:"start" doc:"First model call of the turn."`
	DurationMs float64         `json:"duration_ms" doc:"From the first model call's start to the last one's end."`
	ModelMs    float64         `json:"model_ms" doc:"Time inside model calls, overlaps counted once."`
	Loop       bool            `json:"loop" doc:"Possibly looping: one tool asked for in 3 model steps in a row, or 15 model steps or more."`
	LoopTool   string          `json:"loop_tool" doc:"The tool asked for in the longest run of consecutive steps (3 or more); empty when the flag is for the step count."`
	LoopRun    int             `json:"loop_run" doc:"How many steps in a row loop_tool was asked for in."`
	Steps      []aiSessionStep `json:"steps" nullable:"false" doc:"Model calls in start order."`
	AISpend
}

type aiSessionOutput struct {
	Body struct {
		PricingDegraded bool            `json:"pricing_degraded" doc:"Some of the project's AI price overrides could not be read, so some costs may be at list price; try again shortly."`
		Session         aiSessionRow    `json:"session" doc:"The session, as the sessions list shows it (not narrowed to a window)."`
		Turns           []aiSessionTurn `json:"turns" nullable:"false" doc:"Turns in start order."`
		ToolUse         []aiToolUse     `json:"tool_use" nullable:"false" doc:"Every tool asked for in the session, most first."`
		Truncated       bool            `json:"truncated" doc:"True when the session has more than 2000 model calls; the newest 2000 are shown."`
		SpansCut        bool            `json:"spans_cut" doc:"True when a turn's trace has more than 2000 spans; its earliest 2000 count as tool work."`
	}
}

func registerAISessions(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "list-ai-sessions",
		Method:      "GET",
		Path:        "/api/v1/ai/sessions",
		Summary:     "The project's AI sessions",
		Description: "Conversations (calls tagged with one conversation id) and agent runs (one trace's model calls that looped or called " +
			"tools) in the window, latest activity first, with their turns, tools, failures and cost (ADR 0011)." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.aiSessions)
	huma.Register(api, huma.Operation{
		OperationID: "get-ai-session",
		Method:      "GET",
		Path:        "/api/v1/ai/sessions/{key}",
		Summary:     "One AI session as a thread",
		Description: "A session's turns, each with its model steps, the tools each step asked for and the spans the app recorded between " +
			"steps, the request that ran each turn, a flag on turns that may be looping, and each step's prompt and reply when captured " +
			"(hidden without ai.content.read)." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.aiSession)
}

func (s *Service) aiSessions(ctx context.Context, in *aiSessionsInput) (*aiSessionsOutput, error) {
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
	where += " AND timestamp >= ? AND timestamp < ? AND (conversation_id != '' OR trace_id != '')"
	args = append(args, w.from, w.to)
	having := "(startsWith(session_key, 'c:') OR n_calls >= 2 OR n_tool_calls > 0)"
	var havingArgs []any
	for _, f := range []struct{ expr, val string }{
		{"countIf(agent_name = ?) > 0", in.Agent}, {"countIf(has(tool_calls, ?)) > 0", in.Tool}, {"countIf(consumer_id = ?) > 0", in.Consumer},
	} {
		if f.val != "" {
			having += " AND " + f.expr
			havingArgs = append(havingArgs, f.val)
		}
	}
	// One copy of a call stored twice (LIMIT 1 BY), only the columns the list and its pricing
	// read, grouped by session. Aliases never reuse a column's name: ClickHouse would read the
	// alias in its place.
	deduped := `(SELECT ` + sessionColumns + ` FROM api_llm_calls WHERE ` + where + ` LIMIT 1 BY ` + aiCallKey + `)`
	grouped := `SELECT ` + sessionKeyExpr + ` AS session_key, count() AS n_calls,
		uniqExactIf(trace_id, trace_id != '') + countIf(trace_id = '') AS n_turns,
		sum(length(tool_calls)) AS n_tool_calls, countIf(status = 'error') AS n_errors, min(timestamp) AS first_at, max(timestamp) AS last_at,
		anyIf(conversation_id, conversation_id != '') AS conv, anyIf(agent_name, agent_name != '') AS agent,
		anyIf(consumer_id, consumer_id != '') AS consumer, anyIf(consumer_name, consumer_name != '') AS consumer_label,
		groupUniqArrayArray(10)(tool_calls) AS tools
		FROM ` + deduped + `
		GROUP BY session_key HAVING ` + having
	gargs := append(append([]any{}, args...), havingArgs...)

	out := &aiSessionsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Sessions = w.name, w.from, w.to, []aiSessionRow{}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	pr, err := s.llmPricer(qctx, p.ProjectID)
	if err != nil {
		return nil, internalError("ai pricing", err)
	}
	out.Body.PricingDegraded = pr.Degraded
	g, gctx := errgroup.WithContext(qctx)
	g.Go(func() error {
		return wrapErr("ai sessions total", s.ch.QueryRow(gctx, `SELECT count() FROM (`+grouped+`)`, gargs...).Scan(&b.Total))
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, grouped+` ORDER BY last_at DESC, session_key LIMIT ? OFFSET ?`, append(gargs, in.Limit, in.Offset)...)
		if err != nil {
			return internalError("ai sessions", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				r     aiSessionRow
				calls uint64
			)
			if err := rows.Scan(&r.Key, &calls, &r.Turns, &r.ToolCalls, &r.Errors, &r.First, &r.Last, &r.ConversationID, &r.Agent,
				&r.ConsumerID, &r.ConsumerName, &r.Tools); err != nil {
				return internalError("ai sessions scan", err)
			}
			r.Kind = sessionKind(r.Key)
			r.First, r.Last = r.First.UTC(), r.Last.UTC()
			if r.Tools == nil {
				r.Tools = []string{}
			}
			sort.Strings(r.Tools)
			b.Sessions = append(b.Sessions, r)
		}
		return wrapErr("ai sessions rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	if len(b.Sessions) == 0 {
		return out, nil
	}
	// The listed sessions' spend, priced per price group as everywhere else.
	keys := make([]string, len(b.Sessions))
	for i, r := range b.Sessions {
		keys[i] = r.Key
	}
	spend := map[string]AISpend{}
	// Priced from the same de-duplicated rows, so a call stored twice is charged once.
	if err := s.llmSpendBy(qctx, pr, deduped, true, []string{sessionKeyExpr}, sessionKeyExpr+" IN ?",
		append(append([]any{}, args...), keys), func(d []string, sp AISpend, _ uint64) {
			cur := spend[d[0]]
			cur.add(sp)
			spend[d[0]] = cur
		}); err != nil {
		return nil, internalError("ai sessions spend", err)
	}
	for i := range b.Sessions {
		b.Sessions[i].AISpend = spend[b.Sessions[i].Key]
	}
	return out, nil
}

func sessionKind(key string) string {
	if strings.HasPrefix(key, "c:") {
		return "conversation"
	}
	return "run"
}

type sessionSpan struct {
	traceID, spanID, name, kind string
	start                       time.Time
	durationMs                  float64
	failed                      bool
}

func (s *Service) aiSession(ctx context.Context, in *aiSessionInput) (*aiSessionOutput, error) {
	p, err := principalFrom(ctx)
	if err != nil {
		return nil, err
	}
	col, id, ok := strings.Cut(in.Key, ":")
	if !ok || id == "" || (col != "c" && col != "t") {
		return nil, huma.Error404NotFound("session not found")
	}
	where, args := tenantFilter(p.ProjectID, in.Env)
	if where, args, err = withApp(where, args, in.App); err != nil {
		return nil, err
	}
	if col == "t" {
		where += " AND conversation_id = '' AND trace_id = ?"
	} else {
		where += " AND conversation_id = ?"
	}
	args = append(args, id)
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	pr, err := s.llmPricer(qctx, p.ProjectID)
	if err != nil {
		return nil, internalError("ai pricing", err)
	}
	// The newest calls when there are more than the thread shows: the list opens by latest activity.
	rows, err := s.ch.Query(qctx, `SELECT * FROM (SELECT `+llmCallColumns+`, `+aiCallRowColumns+` FROM api_llm_calls
		WHERE `+where+` ORDER BY timestamp DESC, attempt DESC LIMIT 1 BY `+aiCallKey+` LIMIT ?) ORDER BY timestamp, attempt`,
		append(args, sessionMaxCalls+1)...)
	if err != nil {
		return nil, internalError("ai session", err)
	}
	defer func() { _ = rows.Close() }()
	var calls []aiCallRow
	for rows.Next() {
		var r aiCallRow
		c, err := scanLlmCall(rows, pr, &r.Environment, &r.TraceID, &r.Method, &r.Path, &r.ConsumerID, &r.ConsumerName, &r.JobName)
		if err != nil {
			return nil, internalError("ai session scan", err)
		}
		r.LLMCallOut, r.ID = c, callIDOf(c, r.TraceID)
		calls = append(calls, r)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("ai session rows", err)
	}
	if len(calls) == 0 {
		return nil, huma.Error404NotFound("session not found")
	}
	out := &aiSessionOutput{}
	out.Body.PricingDegraded = pr.Degraded
	b := &out.Body
	if len(calls) > sessionMaxCalls {
		// The oldest one is the extra row read to tell there are more.
		calls, b.Truncated = calls[len(calls)-sessionMaxCalls:], true
	}
	traces := []string{}
	seen := map[string]bool{}
	for _, c := range calls {
		if c.TraceID != "" && !seen[c.TraceID] {
			seen[c.TraceID] = true
			traces = append(traces, c.TraceID)
		}
	}
	spans, requests, err := s.sessionTraces(qctx, p.ProjectID, traces)
	if err != nil {
		return nil, err
	}
	for _, sp := range spans {
		if len(sp) >= sessionSpansPerTrace {
			b.SpansCut = true
		}
	}
	b.Turns, b.ToolUse = buildTurns(calls, spans, requests)
	// The steps' content: the session's content rows over its calls' span of time.
	cwhere := "conversation_id = ?"
	if col == "t" {
		cwhere = "conversation_id = '' AND trace_id = ?"
	}
	cwhere += " AND timestamp >= fromUnixTimestamp64Milli(?, 'UTC') AND timestamp <= fromUnixTimestamp64Milli(?, 'UTC')"
	s.sessionContent(qctx, p.ProjectID, cwhere, []any{id, calls[0].Timestamp.UnixMilli(), calls[len(calls)-1].Timestamp.UnixMilli()}, b.Turns)

	sum := &b.Session
	sum.Key, sum.Kind, sum.Tools = in.Key, sessionKind(in.Key), []string{}
	if col == "c" {
		sum.ConversationID = id
	}
	for _, c := range calls {
		sum.add(spendOf(c.LLMCallOut))
		sum.ToolCalls += uint64(len(c.ToolCalls))
		if c.Status == "error" {
			sum.Errors++
		}
		if sum.Agent == "" {
			sum.Agent = c.AgentName
		}
		if sum.ConsumerID == "" && c.ConsumerID != "" {
			sum.ConsumerID, sum.ConsumerName = c.ConsumerID, c.ConsumerName
		}
	}
	sum.First, sum.Last, sum.Turns = calls[0].Timestamp, calls[len(calls)-1].Timestamp, uint64(len(b.Turns))
	for _, t := range b.ToolUse {
		if len(sum.Tools) < 10 {
			sum.Tools = append(sum.Tools, t.Name)
		}
	}
	return out, nil
}

// spendOf is one call's spend.
func spendOf(c LLMCallOut) AISpend {
	sp := AISpend{Calls: 1, InputTokens: c.Usage.in(), OutputTokens: c.Usage.out()}
	if c.CostNUSD == nil {
		sp.UnpricedCalls = 1
	} else {
		sp.CostNUSD = *c.CostNUSD
	}
	return sp
}

// sessionRequest is a request of a session's traces, to link a turn to and to end its last step's work.
type sessionRequest struct {
	method, path, id string
	start            time.Time
	responseTimeMs   float64
	spanID           string
}

// sessionTraces reads the spans and requests of a session's traces (the
// spans sort by trace, so the read finds them directly).
func (s *Service) sessionTraces(ctx context.Context, project uuid.UUID, traces []string) (map[string][]sessionSpan, map[string][]sessionRequest, error) {
	spans, requests := map[string][]sessionSpan{}, map[string][]sessionRequest{}
	if len(traces) == 0 {
		return spans, requests, nil
	}
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		// Capped per trace, so a busy turn cannot take another turn's spans.
		rows, err := s.ch.Query(gctx, `SELECT trace_id, span_id, name, kind, timestamp, duration_ms, status FROM api_spans
			WHERE project_id = ? AND trace_id IN ? ORDER BY trace_id, timestamp LIMIT ? BY trace_id`, project, traces, sessionSpansPerTrace)
		if err != nil {
			return internalError("ai session spans", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				sp     sessionSpan
				status string
			)
			if err := rows.Scan(&sp.traceID, &sp.spanID, &sp.name, &sp.kind, &sp.start, &sp.durationMs, &status); err != nil {
				return internalError("ai session spans scan", err)
			}
			sp.failed = status == "error"
			spans[sp.traceID] = append(spans[sp.traceID], sp)
		}
		return wrapErr("ai session spans rows", rows.Err())
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `SELECT trace_id, span_id, method, path, timestamp, response_time_ms FROM api_requests
			WHERE project_id = ? AND trace_id IN ? ORDER BY timestamp LIMIT ? BY trace_id`, project, traces, sessionRequestsPerTrace)
		if err != nil {
			return internalError("ai session requests", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var (
				trace string
				r     sessionRequest
			)
			if err := rows.Scan(&trace, &r.spanID, &r.method, &r.path, &r.start, &r.responseTimeMs); err != nil {
				return internalError("ai session requests scan", err)
			}
			r.id = requestID{ms: r.start.UnixMilli(), traceID: trace, spanID: r.spanID}.encode()
			requests[trace] = append(requests[trace], r)
		}
		return wrapErr("ai session requests rows", rows.Err())
	})
	return spans, requests, g.Wait()
}

// buildTurns lays a session's calls (start order) out as turns of steps: one
// turn per trace (a call with no trace is a turn of its own), each model call
// a step with its tools grouped and the spans recorded before the next step.
func buildTurns(calls []aiCallRow, spans map[string][]sessionSpan, requests map[string][]sessionRequest) ([]aiSessionTurn, []aiToolUse) {
	byTurn := map[string][]aiCallRow{}
	order := []string{}
	for _, c := range calls {
		k := c.TraceID
		if k == "" {
			k = "call:" + c.ID
		}
		if _, ok := byTurn[k]; !ok {
			order = append(order, k)
		}
		byTurn[k] = append(byTurn[k], c)
	}
	toolTotals := map[string]uint64{}
	turns := make([]aiSessionTurn, 0, len(order))
	for _, k := range order {
		steps := byTurn[k]
		first := steps[0]
		t := aiSessionTurn{TraceID: first.TraceID, Method: first.Method, Path: first.Path, JobName: first.JobName, Start: first.Timestamp,
			Steps: make([]aiSessionStep, 0, len(steps))}
		// The request that ran the turn: its route, started before the first step (the latest such).
		var req *sessionRequest
		for i, r := range requests[first.TraceID] {
			if r.method == first.Method && r.path == first.Path && !r.start.After(first.Timestamp.Add(llmClockSlack)) {
				req = &requests[first.TraceID][i]
			}
		}
		if req != nil && first.Path != "" {
			t.RequestID = req.id
		}
		modelSpans := map[string]bool{}
		ivs := make([][2]float64, 0, len(steps))
		end := first.Timestamp
		for _, c := range steps {
			if c.SpanID != "" {
				modelSpans[c.SpanID] = true
			}
			s := float64(c.Timestamp.UnixMicro()) / 1000
			ivs = append(ivs, [2]float64{s, s + c.DurationMs})
			if e := callEnd(c); e.After(end) {
				end = e
			}
		}
		t.ModelMs = unionMs(ivs)
		t.DurationMs = float64(end.Sub(first.Timestamp).Microseconds()) / 1000
		// The turn ends with its request, or without one (a job, handed-off work) with the trace's last span.
		turnEnd := end
		if req != nil {
			if e := req.start.Add(time.Duration(req.responseTimeMs * float64(time.Millisecond))); e.After(turnEnd) {
				turnEnd = e
			}
		} else {
			for _, sp := range spans[first.TraceID] {
				if e := sp.start.Add(time.Duration(sp.durationMs * float64(time.Millisecond))); e.After(turnEnd) {
					turnEnd = e
				}
			}
		}
		// How many steps in a row each tool was asked for in.
		runs := map[string]int{}
		for i, c := range steps {
			step := aiSessionStep{Call: c, Tools: groupTools(c.ToolCalls)}
			next := turnEnd
			if i+1 < len(steps) {
				next = steps[i+1].Timestamp
			}
			step.Work = toolWork(spans[c.TraceID], callEnd(c), next, modelSpans, req)
			for _, u := range step.Tools {
				toolTotals[u.Name] += u.Calls
			}
			stepRuns := map[string]int{}
			for _, u := range step.Tools {
				stepRuns[u.Name] = runs[u.Name] + 1
				if stepRuns[u.Name] >= loopSameToolSteps && stepRuns[u.Name] > t.LoopRun {
					t.Loop, t.LoopTool, t.LoopRun = true, u.Name, stepRuns[u.Name]
				}
			}
			runs = stepRuns
			t.add(spendOf(c.LLMCallOut))
			t.Steps = append(t.Steps, step)
		}
		if len(steps) >= loopTurnSteps {
			t.Loop = true
		}
		turns = append(turns, t)
	}
	tools := make([]aiToolUse, 0, len(toolTotals))
	for n, c := range toolTotals {
		tools = append(tools, aiToolUse{Name: n, Calls: c})
	}
	sort.Slice(tools, func(i, j int) bool {
		if tools[i].Calls != tools[j].Calls {
			return tools[i].Calls > tools[j].Calls
		}
		return tools[i].Name < tools[j].Name
	})
	return turns, tools
}

func callEnd(c aiCallRow) time.Time {
	return c.Timestamp.Add(time.Duration(c.DurationMs * float64(time.Millisecond)))
}

// groupTools groups a step's tool calls by name, in first-asked order.
func groupTools(names []string) []aiToolUse {
	out := []aiToolUse{}
	at := map[string]int{}
	for _, n := range names {
		if i, ok := at[n]; ok {
			out[i].Calls++
			continue
		}
		at[n] = len(out)
		out = append(out, aiToolUse{Name: n, Calls: 1})
	}
	return out
}

// toolWork is the spans of a trace that started in [from, to): not a model
// call's own span, nor the request's server span.
func toolWork(spans []sessionSpan, from, to time.Time, modelSpans map[string]bool, req *sessionRequest) aiToolWork {
	w := aiToolWork{Names: []string{}}
	type named struct {
		name string
		ms   float64
	}
	var picked []named
	ivs := [][2]float64{}
	for _, sp := range spans {
		// Not the model calls' own spans, the request's, or any server span (a service handling a
		// request, not a tool doing work).
		if sp.start.Before(from) || !sp.start.Before(to) || modelSpans[sp.spanID] || (req != nil && sp.spanID == req.spanID) || sp.kind == "server" {
			continue
		}
		w.Spans++
		if sp.failed {
			w.Errors++
		}
		s := float64(sp.start.UnixMicro()) / 1000
		ivs = append(ivs, [2]float64{s, s + sp.durationMs})
		picked = append(picked, named{sp.name, sp.durationMs})
	}
	w.DurationMs = unionMs(ivs)
	sort.SliceStable(picked, func(i, j int) bool { return picked[i].ms > picked[j].ms })
	seen := map[string]bool{}
	for _, p := range picked {
		if len(w.Names) == 5 {
			break
		}
		if !seen[p.name] {
			seen[p.name] = true
			w.Names = append(w.Names, p.name)
		}
	}
	return w
}

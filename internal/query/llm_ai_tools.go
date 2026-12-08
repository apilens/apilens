package query

import (
	"context"
	"math"
	"sort"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"
)

// AI tools and agents (ADR 0011, plan P7.7): what each agent and each tool
// did in the window. Agent and tool spans come from frameworks (OTLP or an
// SDK's OTel bridge); ingest tags them apilens.ai.kind = agent | tool with
// apilens.ai.agent and apilens.ai.tool (internal/ingest/genai.go). An
// agent's model calls and spend are its LLM calls' (agent_name), priced as
// everywhere else.
//
// Runs, tool calls and tool durations are read from stored spans, so each
// span counts as the number of calls it stands for (its sampling weight,
// ADR 0018): they are estimates wherever spans are sampled. Model calls and
// spend are not: they come from the LLM calls.

// aiToolsAgentsMax bounds each list.
const aiToolsAgentsMax = 200

// AIAgentRow is one agent.
type AIAgentRow struct {
	Name        string `json:"name" doc:"Agent name, from the framework's agent span or the SDK."`
	Runs        uint64 `json:"runs" doc:"Agent runs: its agent spans, each counted as the runs it stands for where spans are sampled (an estimate then), or the traces with its model calls when the framework sent no agent span."`
	FailedRuns  uint64 `json:"failed_runs" doc:"Agent spans that ended in error, counted the same way."`
	ToolCalls   uint64 `json:"tool_calls" doc:"Tool spans run under the agent, counted the same way."`
	FailedCalls uint64 `json:"failed_calls" doc:"Its model calls that failed."`
	AISpend
}

// AIToolRow is one tool.
type AIToolRow struct {
	Name     string   `json:"name" doc:"Tool name, from the framework's tool span."`
	Calls    uint64   `json:"calls" doc:"Times the tool ran: its tool spans, each counted as the runs it stands for where spans are sampled (an estimate then)."`
	Failures uint64   `json:"failures" doc:"Tool spans that ended in error, counted the same way."`
	P50Ms    *float64 `json:"p50_ms" doc:"Median duration of a run, in ms, weighted the same way; null without durations."`
	P95Ms    *float64 `json:"p95_ms" doc:"95th percentile duration of a run, in ms, weighted the same way; null without durations."`
	Agents   []string `json:"agents" nullable:"false" doc:"Agents that ran the tool (at most 5)."`
	// AskedCalls is what the Sessions tool filter matches (tools the models
	// asked for by name), so a tool links to its sessions only when non-zero.
	AskedCalls uint64 `json:"asked_calls" doc:"Model calls in the window that asked for a tool of this name; the Sessions list's tool filter matches these."`
}

type aiToolsAgentsInput struct {
	RangeInput
	WindowInput
	App string `query:"app" format:"uuid" doc:"Only this app's spans and calls; empty means every app of the project. An app of another project matches nothing."`
}

type aiToolsAgentsOutput struct {
	Body struct {
		PricingDegraded bool         `json:"pricing_degraded" doc:"Some of the project's AI price overrides could not be read, so some spend may be at list price; try again shortly."`
		Range           string       `json:"range" doc:"Time range of the response: 1h, 6h, 24h or 7d (custom for from/to)."`
		From            time.Time    `json:"from" doc:"Start of the window (inclusive)."`
		To              time.Time    `json:"to" doc:"End of the window (exclusive)."`
		Agents          []AIAgentRow `json:"agents" nullable:"false" doc:"Agents, most spend first (at most 200)."`
		Tools           []AIToolRow  `json:"tools" nullable:"false" doc:"Tools, most runs first (at most 200)."`
	}
}

func registerAIToolsAgents(api huma.API, s *Service) {
	huma.Register(api, huma.Operation{
		OperationID: "get-ai-tools-agents",
		Method:      "GET",
		Path:        "/api/v1/ai/tools-agents",
		Summary:     "The project's AI agents and tools",
		Description: "Per agent: runs, model calls, tool calls, spend and failures; per tool: runs, failures and p50/p95 duration, " +
			"from the agent and tool spans frameworks send and the LLM calls of each agent (ADR 0011). Runs, tool calls and durations " +
			"are read from stored spans, each weighed by the number of calls it stands for (ADR 0018), so they are estimates where " +
			"spans are sampled; model calls and spend are not." + readAccess,
		Tags:     []string{"Dashboard"},
		Security: security,
	}, s.aiToolsAgents)
}

func (s *Service) aiToolsAgents(ctx context.Context, in *aiToolsAgentsInput) (*aiToolsAgentsOutput, error) {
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

	out := &aiToolsAgentsOutput{}
	b := &out.Body
	b.Range, b.From, b.To, b.Agents, b.Tools = w.name, w.from, w.to, []AIAgentRow{}, []AIToolRow{}
	qctx, cancel := queryCtx(ctx)
	defer cancel()
	pr, err := s.llmPricer(qctx, p.ProjectID)
	if err != nil {
		return nil, internalError("ai pricing", err)
	}
	out.Body.PricingDegraded = pr.Degraded

	agents := map[string]*AIAgentRow{}
	agent := func(name string) *AIAgentRow {
		a, ok := agents[name]
		if !ok {
			a = &AIAgentRow{Name: name}
			agents[name] = a
		}
		return a
	}
	traces := map[string]uint64{} // agent -> traces with its model calls
	tools := map[string]*AIToolRow{}
	type agentSpans struct {
		kind, agent  string
		runs, failed uint64
	}
	var byAgent []agentSpans
	spend, fails := map[string]AISpend{}, map[string]uint64{}
	g, gctx := errgroup.WithContext(qctx)
	// Agent runs, and the tool runs under each agent.
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `SELECT attributes['apilens.ai.kind'] AS ai_kind, attributes['apilens.ai.agent'] AS ai_agent,
			toUInt64(round(sum(sampling_weight))) AS n_runs, toUInt64(round(sumIf(sampling_weight, status = 'error'))) AS n_failed
			FROM api_spans WHERE `+where+` AND attributes['apilens.ai.kind'] IN ('agent', 'tool')
			GROUP BY ai_kind, ai_agent HAVING ai_agent != ''`, args...)
		if err != nil {
			return internalError("ai agent spans", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var r agentSpans
			if err := rows.Scan(&r.kind, &r.agent, &r.runs, &r.failed); err != nil {
				return internalError("ai agent spans scan", err)
			}
			byAgent = append(byAgent, r)
		}
		return wrapErr("ai agent spans rows", rows.Err())
	})
	// Tools: runs, failures and duration percentiles over their spans.
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `SELECT attributes['apilens.ai.tool'] AS ai_tool, toUInt64(round(sum(sampling_weight))) AS n_runs,
			toUInt64(round(sumIf(sampling_weight, status = 'error'))) AS n_failed,
			`+spanQuantiles+` AS q,
			groupUniqArrayIf(5)(attributes['apilens.ai.agent'], attributes['apilens.ai.agent'] != '') AS by_agents
			FROM api_spans WHERE `+where+` AND attributes['apilens.ai.kind'] = 'tool'
			GROUP BY ai_tool HAVING ai_tool != '' ORDER BY n_runs DESC, ai_tool LIMIT ?`,
			append(append([]any{}, args...), aiToolsAgentsMax)...)
		if err != nil {
			return internalError("ai tool spans", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			t := &AIToolRow{}
			var q []float32
			if err := rows.Scan(&t.Name, &t.Calls, &t.Failures, &q, &t.Agents); err != nil {
				return internalError("ai tool spans scan", err)
			}
			if len(q) >= 2 && !math.IsNaN(float64(q[0])) && !math.IsNaN(float64(q[1])) {
				p50, p95 := math.Round(float64(q[0])*10)/10, math.Round(float64(q[1])*10)/10
				t.P50Ms, t.P95Ms = &p50, &p95
			}
			if t.Agents == nil {
				t.Agents = []string{}
			}
			sort.Strings(t.Agents)
			tools[t.Name] = t
		}
		return wrapErr("ai tool spans rows", rows.Err())
	})
	// The agents' model calls: one copy of a call stored twice, priced per
	// price group like the sessions list.
	deduped := `(SELECT ` + sessionColumns + ` FROM api_llm_calls WHERE ` + where + ` AND agent_name != '' LIMIT 1 BY ` + aiCallKey + `)`
	g.Go(func() error {
		return wrapErr("ai agents spend", s.llmSpendBy(gctx, pr, deduped, true, []string{"agent_name"}, "1", args,
			func(d []string, sp AISpend, failed uint64) {
				cur := spend[d[0]]
				cur.add(sp)
				spend[d[0]] = cur
				fails[d[0]] += failed
			}))
	})
	g.Go(func() error {
		rows, err := s.ch.Query(gctx, `SELECT agent_name, uniqExact(trace_id) FROM `+deduped+` GROUP BY agent_name`, args...)
		if err != nil {
			return internalError("ai agents traces", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var name string
			var n uint64
			if err := rows.Scan(&name, &n); err != nil {
				return internalError("ai agents traces scan", err)
			}
			traces[name] = n
		}
		return wrapErr("ai agents traces rows", rows.Err())
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	// How often the models asked for each tool by name (the Sessions filter).
	if len(tools) > 0 {
		names := make([]string, 0, len(tools))
		for n := range tools {
			names = append(names, n)
		}
		rows, err := s.ch.Query(qctx, `SELECT tool, count() FROM (SELECT tool_calls FROM api_llm_calls WHERE `+where+
			` AND hasAny(tool_calls, ?) LIMIT 1 BY `+aiCallKey+`) ARRAY JOIN tool_calls AS tool WHERE tool IN ? GROUP BY tool`,
			append(append(append([]any{}, args...), names), names)...)
		if err != nil {
			return nil, internalError("ai tools asked", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var name string
			var n uint64
			if err := rows.Scan(&name, &n); err != nil {
				return nil, internalError("ai tools asked scan", err)
			}
			if t, ok := tools[name]; ok {
				t.AskedCalls = n
			}
		}
		if err := rows.Err(); err != nil {
			return nil, internalError("ai tools asked rows", err)
		}
	}

	for _, r := range byAgent {
		a := agent(r.agent)
		if r.kind == "agent" {
			a.Runs += r.runs
			a.FailedRuns += r.failed
		} else {
			a.ToolCalls += r.runs
		}
	}
	for name, sp := range spend {
		a := agent(name)
		a.AISpend = sp
		a.FailedCalls = fails[name]
	}
	for name, a := range agents {
		if a.Runs == 0 {
			a.Runs = traces[name]
		}
		b.Agents = append(b.Agents, *a)
	}
	sort.Slice(b.Agents, func(i, j int) bool {
		x, y := b.Agents[i], b.Agents[j]
		if x.CostNUSD != y.CostNUSD {
			return x.CostNUSD > y.CostNUSD
		}
		if x.Calls != y.Calls {
			return x.Calls > y.Calls
		}
		if x.Runs != y.Runs {
			return x.Runs > y.Runs
		}
		return x.Name < y.Name
	})
	for _, t := range tools {
		b.Tools = append(b.Tools, *t)
	}
	sort.Slice(b.Tools, func(i, j int) bool {
		if b.Tools[i].Calls != b.Tools[j].Calls {
			return b.Tools[i].Calls > b.Tools[j].Calls
		}
		return b.Tools[i].Name < b.Tools[j].Name
	})
	b.Agents = b.Agents[:min(len(b.Agents), aiToolsAgentsMax)]
	b.Tools = b.Tools[:min(len(b.Tools), aiToolsAgentsMax)]
	return out, nil
}

package query

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
)

// LLM calls of a request (ADR 0011): the calls its trace made, each priced
// from the embedded catalog, and what they add up to. Cost is computed here,
// at read time, so a price added or corrected later reprices history.

// maxRequestLlmCalls bounds the calls one request detail returns (the SDKs
// keep at most 500 per request, plus one overflow row per model).
const maxRequestLlmCalls = 600

type llmCallOut struct {
	Timestamp      time.Time `json:"timestamp" doc:"When the call started."`
	AppID          string    `json:"app_id" format:"uuid" doc:"The app that made the call."`
	SpanID         string    `json:"span_id" doc:"The outbound HTTP span of the call in the trace; empty when none was recorded."`
	ResponseID     string    `json:"response_id" doc:"The provider's response id (chatcmpl-..., msg_...); empty when none."`
	Attribution    string    `json:"attribution" enum:"request,job,propagated,none" doc:"What the call is attributed to."`
	Provider       string    `json:"provider" doc:"Provider the call went to: openai, anthropic, gemini, bedrock, azure, ..."`
	RequestModel   string    `json:"request_model" doc:"Model the call asked for (an Azure deployment name for Azure)."`
	ResponseModel  string    `json:"response_model" doc:"Model that answered, as the provider reported it; empty when it did not."`
	Operation      string    `json:"operation" doc:"chat, responses, embeddings, image_generation, ..."`
	ServiceTier    string    `json:"service_tier" doc:"batch, flex or priority; empty for the standard tier."`
	PricingTier    string    `json:"pricing_tier" doc:"Context-length price tier, e.g. above_200k; empty for the base price."`
	Usage          llmUsage  `json:"usage" doc:"Tokens by bucket; the buckets never overlap."`
	Units          float64   `json:"units" doc:"Non-token billing units (images, searches, seconds); 0 when none."`
	UnitKind       string    `json:"unit_kind" doc:"What units count: image, web_search_call, second, ...; empty when units is 0."`
	CostNUSD       *uint64   `json:"cost_nusd" doc:"Cost in nano-USD (1e-9 USD); null when the price is unknown."`
	CostSource     string    `json:"cost_source" enum:"provider,catalog,approximate,unpriced" doc:"provider: what a gateway reported; catalog: the model's list price; approximate: the list price of the same model at its first-party provider; unpriced: no price known."`
	Status         string    `json:"status" enum:"ok,error" doc:"Whether the call failed."`
	ErrorType      string    `json:"error_type" doc:"The provider's error code (rate_limit_error, ...); empty on success."`
	FinishReason   string    `json:"finish_reason" doc:"Why generation stopped (stop, end_turn, tool_calls, aborted, not_consumed, overflow, ...)."`
	Attempt        uint16    `json:"attempt" doc:"Which HTTP attempt this was (1 for the first; retries count up)."`
	Streaming      bool      `json:"streaming" doc:"The response was streamed."`
	UsageEstimated bool      `json:"usage_estimated" doc:"The provider reported no usage; the tokens are estimated from the text."`
	AfterResponse  bool      `json:"after_response" doc:"Made after the request's response was sent (a background task): in its cost, not its latency."`
	DurationMs     float64   `json:"duration_ms" doc:"Call duration, in milliseconds."`
	TTFTMs         *float64  `json:"ttft_ms" doc:"Time to first token of a streamed call, in milliseconds; null when not streamed."`
	ToolCalls      []string  `json:"tool_calls" nullable:"false" doc:"Names of the tools the model called."`
	AgentName      string    `json:"agent_name" doc:"Agent that made the call; empty when not set."`
	ConversationID string    `json:"conversation_id" doc:"Conversation the call belongs to; empty when not set."`
}

type llmUsage struct {
	Input        uint64 `json:"input" doc:"Uncached input tokens."`
	CacheRead    uint64 `json:"cache_read" doc:"Input tokens read from the prompt cache."`
	CacheWrite5m uint64 `json:"cache_write_5m" doc:"Input tokens written to a 5-minute cache."`
	CacheWrite1h uint64 `json:"cache_write_1h" doc:"Input tokens written to a 1-hour cache."`
	Output       uint64 `json:"output" doc:"Output tokens, excluding reasoning."`
	Reasoning    uint64 `json:"reasoning" doc:"Reasoning (thinking) tokens."`
	AudioIn      uint64 `json:"audio_in" doc:"Audio input tokens."`
	AudioOut     uint64 `json:"audio_out" doc:"Audio output tokens."`
	ImageIn      uint64 `json:"image_in" doc:"Image input tokens."`
}

func (u llmUsage) in() uint64 {
	return u.Input + u.CacheRead + u.CacheWrite5m + u.CacheWrite1h + u.AudioIn + u.ImageIn
}
func (u llmUsage) out() uint64 { return u.Output + u.Reasoning + u.AudioOut }

type llmCallsSummary struct {
	Calls         int     `json:"calls" doc:"LLM calls in the request's trace."`
	Errors        int     `json:"errors" doc:"Calls that failed."`
	InputTokens   uint64  `json:"input_tokens" doc:"Input tokens of every bucket (uncached, cache reads and writes, audio, image)."`
	OutputTokens  uint64  `json:"output_tokens" doc:"Output tokens of every bucket (output, reasoning, audio)."`
	CostNUSD      uint64  `json:"cost_nusd" doc:"Cost of the priced calls, in nano-USD."`
	UnpricedCalls int     `json:"unpriced_calls" doc:"Calls whose price is unknown (not in cost_nusd)."`
	Estimated     int     `json:"estimated_calls" doc:"Calls whose tokens are estimated."`
	AITimeMs      float64 `json:"ai_time_ms" doc:"Time the request spent in LLM calls: the union of their intervals (parallel calls count once), without calls made after the response."`
	AIShare       float64 `json:"ai_share" doc:"ai_time_ms as a share of the request's response time, from 0 to 1."`
}

// requestLlmCalls reads the LLM calls of a trace around a request, priced.
func (s *Service) requestLlmCalls(ctx context.Context, project uuid.UUID, traceID string, at time.Time) ([]llmCallOut, error) {
	calls := []llmCallOut{}
	rows, err := s.ch.Query(ctx, `
		SELECT timestamp, app_id, span_id, response_id, attribution, provider, request_model, response_model,
		       operation, service_tier, pricing_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens,
		       cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens, audio_out_tokens,
		       image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt,
		       streaming, usage_estimated, after_response, duration_ms, ttft_ms, tool_calls, agent_name, conversation_id
		FROM api_llm_calls
		WHERE project_id = ? AND trace_id = ?
		  AND timestamp BETWEEN ? - INTERVAL 1 DAY AND ? + INTERVAL 1 DAY
		ORDER BY timestamp LIMIT ?`, project, traceID, at, at, maxRequestLlmCalls)
	if err != nil {
		return nil, internalError("llm calls", err)
	}
	defer func() { _ = rows.Close() }()
	cat, _ := llmprice.Default()
	for rows.Next() {
		var (
			c                               llmCallOut
			app                             uuid.UUID
			streaming, estimated, afterResp uint8
			providerCost                    *uint64
		)
		if err := rows.Scan(&c.Timestamp, &app, &c.SpanID, &c.ResponseID, &c.Attribution, &c.Provider, &c.RequestModel,
			&c.ResponseModel, &c.Operation, &c.ServiceTier, &c.PricingTier, &c.Usage.Input, &c.Usage.CacheRead,
			&c.Usage.CacheWrite5m, &c.Usage.CacheWrite1h, &c.Usage.Output, &c.Usage.Reasoning, &c.Usage.AudioIn,
			&c.Usage.AudioOut, &c.Usage.ImageIn, &c.Units, &c.UnitKind, &providerCost, &c.Status, &c.ErrorType,
			&c.FinishReason, &c.Attempt, &streaming, &estimated, &afterResp, &c.DurationMs, &c.TTFTMs, &c.ToolCalls,
			&c.AgentName, &c.ConversationID); err != nil {
			return nil, internalError("llm calls", err)
		}
		c.AppID = app.String()
		c.Timestamp = c.Timestamp.In(time.UTC)
		c.Streaming, c.UsageEstimated, c.AfterResponse = streaming != 0, estimated != 0, afterResp != 0
		if c.ToolCalls == nil {
			c.ToolCalls = []string{}
		}
		c.CostNUSD, c.CostSource = priceCall(cat, c, providerCost)
		calls = append(calls, c)
	}
	if err := rows.Err(); err != nil {
		return nil, internalError("llm calls", err)
	}
	return calls, nil
}

// priceCall is a call's cost: what a gateway reported, else the catalog's
// price for its model, else unknown (nil, never 0).
func priceCall(cat *llmprice.Catalog, c llmCallOut, providerCost *uint64) (*uint64, string) {
	if providerCost != nil {
		v := *providerCost
		return &v, "provider"
	}
	if cat == nil {
		return nil, "unpriced"
	}
	model := c.ResponseModel
	if model == "" {
		model = c.RequestModel
	}
	match, ok := cat.Lookup(c.Provider, model, c.Operation)
	if !ok && c.ResponseModel != "" && c.RequestModel != "" {
		// A dated snapshot the catalog lacks may still be priced by its alias.
		match, ok = cat.Lookup(c.Provider, c.RequestModel, c.Operation)
	}
	if !ok {
		return nil, "unpriced"
	}
	u := c.Usage
	nusd, priced := match.Model.Cost(llmprice.Usage{
		Input: u.Input, CacheRead: u.CacheRead, CacheWrite5m: u.CacheWrite5m, CacheWrite1h: u.CacheWrite1h,
		Output: u.Output, Reasoning: u.Reasoning, AudioIn: u.AudioIn, AudioOut: u.AudioOut, ImageIn: u.ImageIn,
		Units: c.Units, UnitKind: c.UnitKind,
	}, c.PricingTier, c.ServiceTier)
	if !priced {
		return nil, "unpriced"
	}
	if !match.Exact {
		return &nusd, "approximate"
	}
	return &nusd, "catalog"
}

// summarizeLlmCalls adds the calls up; responseTimeMs is the request's
// latency, the denominator of the AI share.
func summarizeLlmCalls(calls []llmCallOut, responseTimeMs float64) llmCallsSummary {
	sum := llmCallsSummary{Calls: len(calls)}
	type span struct{ from, to float64 }
	var spans []span
	for _, c := range calls {
		if c.Status == "error" {
			sum.Errors++
		}
		if c.UsageEstimated {
			sum.Estimated++
		}
		sum.InputTokens += c.Usage.in()
		sum.OutputTokens += c.Usage.out()
		if c.CostNUSD == nil {
			sum.UnpricedCalls++
		} else {
			sum.CostNUSD += *c.CostNUSD
		}
		if !c.AfterResponse && c.DurationMs > 0 {
			from := float64(c.Timestamp.UnixNano()) / 1e6
			spans = append(spans, span{from, from + c.DurationMs})
		}
	}
	sum.AITimeMs = unionMs(spans, func(s span) (float64, float64) { return s.from, s.to })
	if responseTimeMs > 0 {
		sum.AIShare = min(sum.AITimeMs/responseTimeMs, 1)
	}
	return sum
}

// unionMs is the length covered by intervals, overlaps counted once.
func unionMs[T any](items []T, bounds func(T) (float64, float64)) float64 {
	type iv struct{ from, to float64 }
	ivs := make([]iv, 0, len(items))
	for _, it := range items {
		f, t := bounds(it)
		if t > f {
			ivs = append(ivs, iv{f, t})
		}
	}
	sort.Slice(ivs, func(i, j int) bool { return ivs[i].from < ivs[j].from })
	total, curFrom, curTo := 0.0, 0.0, 0.0
	for i, v := range ivs {
		switch {
		case i == 0:
			curFrom, curTo = v.from, v.to
		case v.from <= curTo:
			curTo = max(curTo, v.to)
		default:
			total += curTo - curFrom
			curFrom, curTo = v.from, v.to
		}
	}
	if len(ivs) > 0 {
		total += curTo - curFrom
	}
	return total
}

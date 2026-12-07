package query

import (
	"cmp"
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	"github.com/apilens/apilens/internal/llmprice"
)

// LLM calls of a request (ADR 0011): the calls it made, each priced
// from the embedded catalog, and what they add up to. Cost is computed here,
// at read time, so a price added or corrected later reprices history.

// maxRequestLlmCalls bounds the calls one request detail returns (the SDKs
// keep at most 500 per request, plus one overflow row per model).
const maxRequestLlmCalls = 600

type LLMCallOut struct {
	Timestamp       time.Time `json:"timestamp" doc:"When the call started."`
	AppID           string    `json:"app_id" format:"uuid" doc:"The app that made the call."`
	SpanID          string    `json:"span_id" doc:"The outbound HTTP span of the call in the trace; empty when none was recorded."`
	ResponseID      string    `json:"response_id" doc:"The provider's response id (chatcmpl-..., msg_...); empty when none."`
	Attribution     string    `json:"attribution" enum:"request,job,propagated,none" doc:"What the call is attributed to."`
	Provider        string    `json:"provider" doc:"Provider the call went to: openai, anthropic, gemini, bedrock, azure, ..."`
	RequestModel    string    `json:"request_model" doc:"Model the call asked for (an Azure deployment name for Azure)."`
	ResponseModel   string    `json:"response_model" doc:"Model that answered, as the provider reported it; empty when it did not."`
	Operation       string    `json:"operation" doc:"chat, responses, embeddings, image_generation, ..."`
	ServiceTier     string    `json:"service_tier" doc:"batch, flex or priority; empty for the standard tier."`
	PricingTier     string    `json:"pricing_tier" doc:"Context-length price tier, e.g. above_200k; empty for the base price."`
	Usage           llmUsage  `json:"usage" doc:"Tokens by bucket; the buckets never overlap."`
	Units           float64   `json:"units" doc:"Non-token billing units (images, searches, seconds); 0 when none."`
	UnitKind        string    `json:"unit_kind" doc:"What units count: image, web_search_call, second, ...; empty when units is 0."`
	CostNUSD        *uint64   `json:"cost_nusd" doc:"Cost in nano-USD (1e-9 USD); null when the price is unknown."`
	CostSource      string    `json:"cost_source" enum:"provider,catalog,approximate,override,failed,unpriced" doc:"provider: what a gateway reported; catalog: the model's list price; approximate: the list price of the same model at its first-party provider; override: the project's own price or discount (AI pricing settings); failed: a failed call that reported no usage, which costs nothing; unpriced: no price known."`
	CostApproximate bool      `json:"cost_approximate" doc:"The cost rests on the list price of the same model at its first-party provider: always for cost_source approximate, and for an override whose discount or empty buckets used such a price."`
	UnpricedReason  string    `json:"unpriced_reason" enum:"unknown_model,no_rate,no_usage," doc:"Why cost_nusd is null: unknown_model (no list price and no override), no_rate (a bucket in use has no rate, named by missing_bucket) or no_usage (a successful call that reported no usage); empty when priced."`
	MissingBucket   string    `json:"missing_bucket" doc:"When unpriced_reason is no_rate: the bucket in use with no rate (input, output, cache_read, ..., or unit:<kind>), or tier:<pricing tier>/<service tier> when the model has no price sheet for the call's tier; empty otherwise."`
	Status          string    `json:"status" enum:"ok,error" doc:"Whether the call failed."`
	ErrorType       string    `json:"error_type" doc:"The provider's error code (rate_limit_error, ...); empty on success."`
	FinishReason    string    `json:"finish_reason" doc:"Why generation stopped (stop, end_turn, tool_calls, aborted, not_consumed, overflow, ...)."`
	Attempt         uint16    `json:"attempt" doc:"Which HTTP attempt this was (1 for the first; retries count up)."`
	Streaming       bool      `json:"streaming" doc:"The response was streamed."`
	UsageEstimated  bool      `json:"usage_estimated" doc:"The provider reported no usage; the tokens are estimated from the text."`
	AfterResponse   bool      `json:"after_response" doc:"Made after the request's response was sent (a background task): in its cost, not its latency."`
	DurationMs      float64   `json:"duration_ms" doc:"Call duration, in milliseconds."`
	TTFTMs          *float64  `json:"ttft_ms" doc:"Time to first token of a streamed call, in milliseconds; null when not streamed."`
	ToolCalls       []string  `json:"tool_calls" nullable:"false" doc:"Names of the tools the model called."`
	AgentName       string    `json:"agent_name" doc:"Agent that made the call; empty when not set."`
	ConversationID  string    `json:"conversation_id" doc:"Conversation the call belongs to; empty when not set."`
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
	Calls         int     `json:"calls" doc:"LLM calls the request made (its own: same app and endpoint, during it or after its response)."`
	Errors        int     `json:"errors" doc:"Calls that failed."`
	InputTokens   uint64  `json:"input_tokens" doc:"Input tokens of every bucket (uncached, cache reads and writes, audio, image)."`
	OutputTokens  uint64  `json:"output_tokens" doc:"Output tokens of every bucket (output, reasoning, audio)."`
	CostNUSD      uint64  `json:"cost_nusd" doc:"Cost of the priced calls, in nano-USD."`
	UnpricedCalls int     `json:"unpriced_calls" doc:"Calls whose price is unknown (not in cost_nusd)."`
	Estimated     int     `json:"estimated_calls" doc:"Calls whose tokens are estimated."`
	AITimeMs      float64 `json:"ai_time_ms" doc:"Time the request spent in LLM calls: the union of their intervals (parallel calls count once), without calls made after the response."`
	AIShare       float64 `json:"ai_share" doc:"ai_time_ms as a share of the request's response time, from 0 to 1."`
}

// llmScope is the request whose LLM calls are read: a trace may hold calls
// of other services, of retries that reused the traceparent, or of queued
// tasks that carried the trace on purpose; only the calls this request made
// count toward its cost and its time.
type llmScope struct {
	TraceID        string
	AppID          uuid.UUID
	Method, Path   string
	At             time.Time
	ResponseTimeMs float64
}

// llmClockSlack absorbs the skew between the request's timestamp and its
// calls' (both from the SDK's clock, rounded differently).
const llmClockSlack = 2 * time.Second

// afterResponseWindow bounds how long after a request a call it made after
// the response (a background task) is still looked for.
const afterResponseWindow = time.Hour

// requestLlmCalls reads the LLM calls a request made, priced, oldest first,
// each provider response once (a call reported twice is stored twice across
// ingest replicas). truncated is true when there were more than the limit;
// degraded is whether the pricer that priced them could not read every
// price override.
func (s *Service) requestLlmCalls(ctx context.Context, project uuid.UUID, sc llmScope) (calls []LLMCallOut, truncated, degraded bool, err error) {
	calls = []LLMCallOut{}
	pr, err := s.llmPricer(ctx, project)
	if err != nil {
		return nil, false, false, err
	}
	end := sc.At.Add(time.Duration(sc.ResponseTimeMs*float64(time.Millisecond)) + llmClockSlack)
	rows, err := s.ch.Query(ctx, `
		SELECT `+llmCallColumns+`
		FROM api_llm_calls
		WHERE project_id = ? AND app_id = ? AND trace_id = ? AND attribution = 'request' AND method = ? AND path = ?
		  AND timestamp >= ? AND (timestamp <= ? OR (after_response = 1 AND timestamp <= ?))
		ORDER BY timestamp LIMIT ?`,
		project, sc.AppID, sc.TraceID, sc.Method, sc.Path, sc.At.Add(-llmClockSlack), end, end.Add(afterResponseWindow),
		maxRequestLlmCalls+1)
	if err != nil {
		return nil, false, false, err
	}
	defer func() { _ = rows.Close() }()
	seen := map[string]bool{}
	for rows.Next() {
		c, err := scanLlmCall(rows, pr)
		if err != nil {
			return nil, false, false, err
		}
		if c.ResponseID != "" {
			if seen[c.ResponseID] {
				continue
			}
			seen[c.ResponseID] = true
		}
		calls = append(calls, c)
	}
	if err := rows.Err(); err != nil {
		return nil, false, false, err
	}
	if len(calls) > maxRequestLlmCalls {
		return calls[:maxRequestLlmCalls], true, pr.Degraded, nil
	}
	return calls, false, pr.Degraded, nil
}

// traceLlmCalls reads every LLM call of a trace in the project, whatever made
// it (a request, a job, another service of the trace), priced, oldest first,
// each provider response once. The trace page shows them next to the spans:
// LLM calls are never sampled, so they are there even when the spans are not.
func (s *Service) traceLlmCalls(ctx context.Context, project uuid.UUID, traceID string) (calls []LLMCallOut, truncated, degraded bool, err error) {
	calls = []LLMCallOut{}
	pr, err := s.llmPricer(ctx, project)
	if err != nil {
		return nil, false, false, err
	}
	rows, err := s.ch.Query(ctx, `
		SELECT `+llmCallColumns+`
		FROM api_llm_calls
		WHERE project_id = ? AND trace_id = ?
		ORDER BY timestamp LIMIT ?`,
		project, traceID, maxRequestLlmCalls+1)
	if err != nil {
		return nil, false, false, err
	}
	defer func() { _ = rows.Close() }()
	seen := map[string]bool{}
	for rows.Next() {
		c, err := scanLlmCall(rows, pr)
		if err != nil {
			return nil, false, false, err
		}
		if c.ResponseID != "" {
			if seen[c.ResponseID] {
				continue
			}
			seen[c.ResponseID] = true
		}
		calls = append(calls, c)
	}
	if err := rows.Err(); err != nil {
		return nil, false, false, err
	}
	if len(calls) > maxRequestLlmCalls {
		return calls[:maxRequestLlmCalls], true, pr.Degraded, nil
	}
	return calls, false, pr.Degraded, nil
}

// llmCallColumns are the columns scanLlmCall reads, in its order; a read
// may select more after them and pass their destinations as extra.
const llmCallColumns = `timestamp, app_id, span_id, response_id, attribution, provider, request_model, response_model,
	operation, service_tier, pricing_tier, input_tokens, cache_read_tokens, cache_write_5m_tokens,
	cache_write_1h_tokens, output_tokens, reasoning_tokens, audio_in_tokens, audio_out_tokens,
	image_in_tokens, units, unit_kind, provider_cost_nusd, status, error_type, finish_reason, attempt,
	streaming, usage_estimated, after_response, duration_ms, ttft_ms, tool_calls, agent_name, conversation_id`

// scanLlmCall reads one row of llmCallColumns (then extra) and prices it.
func scanLlmCall(rows driver.Rows, pr *llmprice.Pricer, extra ...any) (LLMCallOut, error) {
	var (
		c                               LLMCallOut
		app                             uuid.UUID
		streaming, estimated, afterResp uint8
		providerCost                    *uint64
	)
	if err := rows.Scan(append([]any{&c.Timestamp, &app, &c.SpanID, &c.ResponseID, &c.Attribution, &c.Provider, &c.RequestModel,
		&c.ResponseModel, &c.Operation, &c.ServiceTier, &c.PricingTier, &c.Usage.Input, &c.Usage.CacheRead,
		&c.Usage.CacheWrite5m, &c.Usage.CacheWrite1h, &c.Usage.Output, &c.Usage.Reasoning, &c.Usage.AudioIn,
		&c.Usage.AudioOut, &c.Usage.ImageIn, &c.Units, &c.UnitKind, &providerCost, &c.Status, &c.ErrorType,
		&c.FinishReason, &c.Attempt, &streaming, &estimated, &afterResp, &c.DurationMs, &c.TTFTMs, &c.ToolCalls,
		&c.AgentName, &c.ConversationID}, extra...)...); err != nil {
		return c, err
	}
	c.AppID = app.String()
	c.Timestamp = c.Timestamp.In(time.UTC)
	c.Streaming, c.UsageEstimated, c.AfterResponse = streaming != 0, estimated != 0, afterResp != 0
	if c.ToolCalls == nil {
		c.ToolCalls = []string{}
	}
	applyPrice(&c, pr, providerCost)
	return c, nil
}

var catalogOnce sync.Once

// priceCatalog is the embedded price catalog, or nil (logged once) when it
// does not parse; every call then reads as unpriced.
func priceCatalog() *llmprice.Catalog {
	cat, err := llmprice.Default()
	if err != nil {
		catalogOnce.Do(func() {
			slog.Error("llm price catalog unavailable; LLM calls read as unpriced", "error", err)
		})
		return nil
	}
	return cat
}

// applyPrice prices a call: what a gateway reported, else the project's
// override in effect at the call's time, else the catalog's price for its
// model, else unknown (nil, never 0), with why. Every read that prices calls
// goes through here or llmPriceGroup.spend, so every surface agrees.
func applyPrice(c *LLMCallOut, pr *llmprice.Pricer, providerCost *uint64) {
	c.CostNUSD, c.CostApproximate, c.UnpricedReason, c.MissingBucket = nil, false, "", ""
	if providerCost != nil {
		v := *providerCost
		c.CostNUSD, c.CostSource = &v, "provider"
		return
	}
	u := c.Usage
	q := pr.Quote(llmprice.Call{
		Provider: c.Provider, RequestModel: c.RequestModel, ResponseModel: c.ResponseModel, Operation: c.Operation,
		PricingTier: c.PricingTier, ServiceTier: c.ServiceTier, At: c.Timestamp,
		Failed: c.Status == "error" && llmprice.ProviderAnswered(c.ErrorType),
		Usage: llmprice.Usage{
			Input: u.Input, CacheRead: u.CacheRead, CacheWrite5m: u.CacheWrite5m, CacheWrite1h: u.CacheWrite1h,
			Output: u.Output, Reasoning: u.Reasoning, AudioIn: u.AudioIn, AudioOut: u.AudioOut, ImageIn: u.ImageIn,
			Units: c.Units, UnitKind: c.UnitKind,
		},
	})
	c.CostSource = string(q.Source)
	if !q.OK {
		c.UnpricedReason, c.MissingBucket = string(q.Reason), q.Missing
		return
	}
	nusd := q.NUSD
	c.CostNUSD, c.CostApproximate = &nusd, q.Approximate
}

// priceCall is applyPrice's cost and source.
func priceCall(pr *llmprice.Pricer, c LLMCallOut, providerCost *uint64) (*uint64, string) {
	applyPrice(&c, pr, providerCost)
	return c.CostNUSD, c.CostSource
}

// summarizeLlmCalls adds the calls up. AI time is the union of the calls'
// intervals clipped to the request's own [at, at+responseTimeMs]: parallel
// calls count once, after-response calls and overflow rows (sums of many
// calls, not one interval) not at all.
func summarizeLlmCalls(calls []LLMCallOut, at time.Time, responseTimeMs float64) llmCallsSummary {
	sum := llmCallsSummary{Calls: len(calls)}
	reqFrom := float64(at.UnixNano()) / 1e6
	reqTo := reqFrom + responseTimeMs
	var spans [][2]float64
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
		if !c.AfterResponse && c.FinishReason != "overflow" && c.DurationMs > 0 {
			from := float64(c.Timestamp.UnixNano()) / 1e6
			spans = append(spans, [2]float64{max(from, reqFrom), min(from+c.DurationMs, reqTo)})
		}
	}
	sum.AITimeMs = unionMs(spans)
	if responseTimeMs > 0 {
		sum.AIShare = min(sum.AITimeMs/responseTimeMs, 1)
	}
	return sum
}

// unionMs is the length covered by intervals, overlaps counted once.
func unionMs(ivs [][2]float64) float64 {
	ivs = slices.DeleteFunc(slices.Clone(ivs), func(v [2]float64) bool { return v[1] <= v[0] })
	slices.SortFunc(ivs, func(a, b [2]float64) int { return cmp.Compare(a[0], b[0]) })
	total, curFrom, curTo := 0.0, 0.0, 0.0
	for i, v := range ivs {
		switch {
		case i == 0:
			curFrom, curTo = v[0], v[1]
		case v[0] <= curTo:
			curTo = max(curTo, v[1])
		default:
			total += curTo - curFrom
			curFrom, curTo = v[0], v[1]
		}
	}
	if len(ivs) > 0 {
		total += curTo - curFrom
	}
	return total
}

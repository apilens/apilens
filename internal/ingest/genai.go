package ingest

import (
	"context"
	"encoding/json"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"

	"github.com/apilens/apilens/internal/llmprice"
	"github.com/apilens/apilens/internal/pipeline"
)

// GenAI spans (ADR 0011, plan P7.1/P7.2, spec D2 and D7). Frameworks report
// their model calls as spans: the OpenTelemetry GenAI conventions (gen_ai.*:
// Pydantic AI, Spring AI, LangChain4j, Mastra, Vercel AI SDK v7),
// OpenInference (llm.*, openinference.span.kind: LangChain, LlamaIndex,
// OpenAI Agents), OpenLLMetry (traceloop.*, legacy gen_ai.usage.prompt_tokens:
// CrewAI, LangChain) and the Vercel AI SDK's own ai.* keys. Before the span's
// attributes are flattened (and capped), each span is classified:
//
//   - a generation is one model call and becomes an LLM call row (capture
//     layer "otel"), waiting in api_llm_calls_pending until the reconcile job
//     links it to its request (D8);
//   - an agent or tool span is structure: it never carries tokens, even when
//     the framework rolled its children's usage up onto it (A17), but its
//     name is kept, on the stored span as apilens.ai.* attributes and as the
//     agent_name of the generations under it;
//   - chain, workflow and retriever spans are structure only.
//
// Token buckets never overlap (D5). Every convention reports input and output
// as totals that include their details, so cache reads and writes and audio
// are taken out of input, reasoning and audio out of output.

type genaiRole uint8

const (
	genaiNone genaiRole = iota
	genaiGeneration
	genaiAgent
	genaiTool
	genaiStructure
)

// Attributes the normaliser adds to stored spans, read by the reconcile job
// and the Tools & agents view.
const (
	attrAIKind  = "apilens.ai.kind" // generation, agent or tool
	attrAIAgent = "apilens.ai.agent"
	attrAITool  = "apilens.ai.tool"
)

// genaiSpan is what the normaliser reads of one span.
type genaiSpan struct {
	traceID, spanID, parentID, name, scope string
	start                                  time.Time
	durationMs                             float64
	failed                                 bool
	attrs                                  map[string]string
}

// genaiPrefixes are the attribute prefixes of the conventions; a span with
// none of them is not looked at.
var genaiPrefixes = []string{"gen_ai.", "llm.", "ai.", "openinference.", "traceloop.", "spring.ai."}

func genaiKey(key string) bool {
	for _, p := range genaiPrefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

// genaiOTLPAttrs is every attribute of an OTLP span as text (arrays as JSON),
// uncapped, or nil when the span has no GenAI attribute.
func genaiOTLPAttrs(kvs []*commonpb.KeyValue) map[string]string {
	found := false
	for _, kv := range kvs {
		if genaiKey(kv.GetKey()) {
			found = true
			break
		}
	}
	if !found {
		return nil
	}
	out := make(map[string]string, len(kvs))
	for _, kv := range kvs {
		if isPayloadAttribute(kv.GetKey()) {
			continue
		}
		v := kv.GetValue()
		if arr := v.GetArrayValue(); arr != nil {
			vals := make([]string, 0, len(arr.GetValues()))
			for _, e := range arr.GetValues() {
				vals = append(vals, anyString(e))
			}
			b, _ := json.Marshal(vals)
			out[kv.GetKey()] = string(b)
			continue
		}
		out[kv.GetKey()] = anyString(v)
	}
	return out
}

// genaiJSONAttrs is genaiOTLPAttrs for a /v1/traces span record.
func genaiJSONAttrs(in map[string]json.RawMessage) map[string]string {
	found := false
	for k := range in {
		if genaiKey(k) {
			found = true
			break
		}
	}
	if !found {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, raw := range in {
		if t := firstNonSpace(raw); t == '{' || t == '[' {
			out[k] = string(raw)
			continue
		}
		out[k] = rawToString(raw)
	}
	return out
}

func (sp genaiSpan) get(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(sp.attrs[k]); v != "" {
			return v
		}
	}
	return ""
}

// tokens reads the first of keys holding a count; ok is false when none does.
func (sp genaiSpan) tokens(keys ...string) (int64, bool) {
	for _, k := range keys {
		v := strings.TrimSpace(sp.attrs[k])
		if v == "" {
			continue
		}
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || math.IsNaN(f) || f < 0 {
			continue
		}
		return int64(math.Min(f, maxLlmTokens)), true
	}
	return 0, false
}

var (
	genaiOps = map[string]string{
		"chat": "chat", "text_completion": "text_completion", "generate_content": "generate_content",
		"embeddings": "embeddings", "responses": "responses",
	}
	vercelGenerations = map[string]string{
		"ai.generateText.doGenerate": "chat", "ai.streamText.doStream": "chat",
		"ai.generateObject.doGenerate": "chat", "ai.streamObject.doStream": "chat",
		"ai.embed.doEmbed": "embeddings", "ai.embedMany.doEmbed": "embeddings",
	}
	vercelStructure = map[string]bool{
		"ai.generateText": true, "ai.streamText": true, "ai.generateObject": true, "ai.streamObject": true,
		"ai.embed": true, "ai.embedMany": true,
	}
	inputKeys = []string{"gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.usage.prompt_tokens",
		"llm.token_count.prompt", "ai.usage.inputTokens", "ai.usage.promptTokens"}
	outputKeys = []string{"gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.usage.completion_tokens",
		"llm.token_count.completion", "ai.usage.outputTokens", "ai.usage.completionTokens"}
	cacheReadKeys = []string{"gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens",
		"llm.token_count.prompt_details.cache_read", "ai.usage.cachedInputTokens"}
	cacheWriteKeys = []string{"gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_creation_input_tokens",
		"llm.token_count.prompt_details.cache_write"}
	reasoningKeys = []string{"gen_ai.usage.reasoning.output_tokens", "gen_ai.usage.reasoning_tokens",
		"llm.usage.reasoning_tokens", "llm.token_count.completion_details.reasoning", "ai.usage.reasoningTokens"}
	audioInKeys  = []string{"llm.token_count.prompt_details.audio"}
	audioOutKeys = []string{"llm.token_count.completion_details.audio"}
)

// role classifies a span and, for a generation, names its operation.
func (sp genaiSpan) role() (genaiRole, string) {
	if sp.attrs == nil {
		return genaiNone, ""
	}
	op := strings.ToLower(sp.get("gen_ai.operation.name"))
	switch op {
	case "invoke_agent", "create_agent":
		return genaiAgent, ""
	case "execute_tool":
		return genaiTool, ""
	case "completion":
		// The pre-1.27 semconv name some instrumentations (Quarkus
		// LangChain4j) still send for chat models.
		return genaiGeneration, "chat"
	default:
		if o, ok := genaiOps[op]; ok {
			return genaiGeneration, o
		}
	}
	switch strings.ToUpper(sp.get("openinference.span.kind")) {
	case "LLM":
		return genaiGeneration, "chat"
	case "EMBEDDING":
		return genaiGeneration, "embeddings"
	case "AGENT":
		return genaiAgent, ""
	case "TOOL":
		return genaiTool, ""
	case "CHAIN", "RETRIEVER", "RERANKER", "GUARDRAIL", "EVALUATOR":
		return genaiStructure, ""
	}
	switch strings.ToLower(sp.get("traceloop.span.kind")) {
	case "agent":
		return genaiAgent, ""
	case "tool":
		return genaiTool, ""
	case "workflow", "task":
		return genaiStructure, ""
	}
	switch strings.ToLower(sp.get("spring.ai.kind")) {
	case "tool_call":
		return genaiTool, ""
	case "chat_client", "advisor":
		return genaiStructure, ""
	}
	if opID := sp.get("ai.operationId"); opID != "" {
		if o, ok := vercelGenerations[opID]; ok {
			return genaiGeneration, o
		}
		if opID == "ai.toolCall" {
			return genaiTool, ""
		}
		if vercelStructure[opID] {
			return genaiStructure, ""
		}
	}
	if op != "" {
		// "framework" (Spring AI's ChatClient) or an operation that is not a
		// model call: structure, whatever usage it carries.
		return genaiStructure, ""
	}
	switch strings.ToLower(sp.get("llm.request.type")) {
	case "chat":
		return genaiGeneration, "chat"
	case "completion":
		return genaiGeneration, "text_completion"
	case "embedding", "embeddings":
		return genaiGeneration, "embeddings"
	}
	// Unnamed operation: a provider, a model and usage still make a call.
	if sp.get("gen_ai.provider.name", "gen_ai.system") != "" && sp.get("gen_ai.request.model", "gen_ai.response.model") != "" {
		if _, ok := sp.tokens(inputKeys...); ok {
			return genaiGeneration, "chat"
		}
		if _, ok := sp.tokens(outputKeys...); ok {
			return genaiGeneration, "chat"
		}
	}
	return genaiNone, ""
}

func (sp genaiSpan) agentName() string {
	if n := sp.get("gen_ai.agent.name", "agent.name", "crewai.agent.role", "traceloop.entity.name"); n != "" {
		return llmLabel(n)
	}
	return llmLabel(strings.TrimPrefix(sp.name, "invoke_agent "))
}

func (sp genaiSpan) toolName() string {
	if n := sp.get("gen_ai.tool.name", "tool.name", "ai.toolCall.name", "spring.ai.tool.definition.name", "traceloop.entity.name"); n != "" {
		return llmLabel(n)
	}
	return llmLabel(strings.TrimPrefix(sp.name, "execute_tool "))
}

// genaiProviders maps convention provider names to the catalog's.
var genaiProviders = map[string]string{
	"aws.bedrock": "bedrock", "amazon-bedrock": "bedrock", "amazon_bedrock": "bedrock",
	"azure.ai.openai": "azure", "az.ai.openai": "azure", "azure.ai.inference": "azure", "azure-openai": "azure",
	"gcp.gemini": "gemini", "gcp.gen_ai": "gemini", "google": "gemini", "google.generative-ai": "gemini", "google_genai": "gemini",
	"gcp.vertex_ai": "vertex_ai", "google.vertex": "vertex_ai", "vertexai": "vertex_ai",
	"mistral_ai": "mistral", "mistralai": "mistral", "x_ai": "xai",
}

func (sp genaiSpan) provider() string {
	p := strings.ToLower(sp.get("gen_ai.provider.name", "gen_ai.system", "llm.provider", "llm.system", "ai.model.provider"))
	if mapped, ok := genaiProviders[p]; ok {
		return mapped
	}
	// Vercel names the provider API: "openai.chat", "anthropic.messages".
	p, _, _ = strings.Cut(p, ".")
	if mapped, ok := genaiProviders[p]; ok {
		return mapped
	}
	if p == "" {
		return modelProvider(sp.get("gen_ai.request.model", "gen_ai.response.model", "llm.model_name", "embedding.model_name", "ai.model.id"))
	}
	return llmLabel(p)
}

// modelProviders guess the provider from a first-party model name when a
// span names none (OpenInference embedding spans carry only the model).
var modelProviders = []struct{ prefix, provider string }{
	{"gpt-", "openai"}, {"o1", "openai"}, {"o3", "openai"}, {"o4", "openai"}, {"text-embedding-3", "openai"},
	{"text-embedding-ada", "openai"}, {"chatgpt-", "openai"}, {"claude-", "anthropic"}, {"gemini-", "gemini"},
	{"mistral-", "mistral"}, {"codestral", "mistral"}, {"command-", "cohere"},
}

func modelProvider(model string) string {
	m := strings.ToLower(model)
	for _, mp := range modelProviders {
		if strings.HasPrefix(m, mp.prefix) {
			return mp.provider
		}
	}
	return "unknown"
}

// finishReason is the first of gen_ai.response.finish_reasons (an array, or
// text) or Vercel's finish reason.
func (sp genaiSpan) finishReason() string {
	v := sp.get("gen_ai.response.finish_reasons", "ai.response.finishReason", "llm.response.finish_reason")
	if strings.HasPrefix(v, "[") {
		var arr []string
		if json.Unmarshal([]byte(v), &arr) == nil && len(arr) > 0 {
			return arr[0]
		}
		return ""
	}
	return v
}

// toolCalls are the tools the model asked for: OpenInference output message
// tool calls, or Vercel's response tool calls.
func (sp genaiSpan) toolCalls() []string {
	var out []string
	add := func(n string) {
		if n = llmLabel(n); n != "" && len(out) < maxLlmToolCalls {
			out = append(out, n)
		}
	}
	if v := sp.attrs["ai.response.toolCalls"]; v != "" {
		var calls []struct {
			ToolName string `json:"toolName"`
		}
		if json.Unmarshal([]byte(v), &calls) == nil {
			for _, c := range calls {
				add(c.ToolName)
			}
		}
	}
	// llm.output_messages.<i>.message.tool_calls.<j>.tool_call.function.name, in order.
	type indexed struct {
		i, j int
		name string
	}
	var oi []indexed
	for k, v := range sp.attrs {
		rest, ok := strings.CutPrefix(k, "llm.output_messages.")
		if !ok || !strings.HasSuffix(rest, ".tool_call.function.name") {
			continue
		}
		parts := strings.Split(rest, ".")
		if len(parts) < 4 {
			continue
		}
		i, err1 := strconv.Atoi(parts[0])
		j, err2 := strconv.Atoi(parts[3])
		if err1 != nil || err2 != nil {
			continue
		}
		oi = append(oi, indexed{i, j, v})
	}
	for a := 1; a < len(oi); a++ { // insertion sort: a handful of entries
		for b := a; b > 0 && (oi[b].i < oi[b-1].i || (oi[b].i == oi[b-1].i && oi[b].j < oi[b-1].j)); b-- {
			oi[b], oi[b-1] = oi[b-1], oi[b]
		}
	}
	for _, e := range oi {
		add(e.name)
	}
	return out
}

func truthy(v string) bool {
	b, err := strconv.ParseBool(strings.TrimSpace(v))
	return err == nil && b
}

// genaiCall maps a generation span to an LLM call row (op from role).
// Project, app, environment, release and pricing tier are set by the caller.
func genaiCall(sp genaiSpan, op string) pipeline.LlmCallRow {
	in, _ := sp.tokens(inputKeys...)
	out, _ := sp.tokens(outputKeys...)
	cacheRead, _ := sp.tokens(cacheReadKeys...)
	cacheWrite, _ := sp.tokens(cacheWriteKeys...)
	reasoning, _ := sp.tokens(reasoningKeys...)
	audioIn, _ := sp.tokens(audioInKeys...)
	audioOut, _ := sp.tokens(audioOutKeys...)
	row := pipeline.LlmCallRow{
		Timestamp:       sp.start,
		TraceID:         sp.traceID,
		SpanID:          sp.spanID,
		ResponseID:      llmLabel(sp.get("gen_ai.response.id", "ai.response.id")),
		Attribution:     "none",
		Provider:        sp.provider(),
		RequestModel:    llmLabel(sp.get("gen_ai.request.model", "llm.request.model", "ai.model.id", "llm.model_name", "embedding.model_name")),
		ResponseModel:   llmLabel(sp.get("gen_ai.response.model", "ai.response.model", "llm.response.model", "llm.model_name")),
		Operation:       op,
		ServiceTier:     llmprice.ServiceTier(sp.get("gen_ai.openai.response.service_tier", "gen_ai.openai.request.service_tier")),
		InputTokens:     uint64(max(0, in-cacheRead-cacheWrite-audioIn)), // #nosec G115 -- clamped non-negative
		CacheRead:       uint64(cacheRead),                               // #nosec G115
		CacheWrite5m:    uint64(cacheWrite),                              // #nosec G115
		OutputTokens:    uint64(max(0, out-reasoning-audioOut)),          // #nosec G115
		ReasoningTokens: uint64(reasoning),                               // #nosec G115
		AudioIn:         uint64(audioIn),                                 // #nosec G115
		AudioOut:        uint64(audioOut),                                // #nosec G115
		Status:          "ok",
		FinishReason:    strings.ToLower(llmLabel(sp.finishReason())),
		Attempt:         1,
		Streaming: strings.HasSuffix(sp.get("ai.operationId"), "doStream") || truthy(sp.get("llm.is_streaming")) ||
			truthy(sp.get("gen_ai.request.stream")),
		DurationMs:     min(nonNegative(sp.durationMs), maxLlmDurationMs),
		AgentName:      llmLabel(sp.get("gen_ai.agent.name")),
		ConversationID: short(sp.get("gen_ai.conversation.id", "session.id")),
		ToolCalls:      sp.toolCalls(),
		CaptureLayer:   "otel",
		SDKName:        llmLabel(sp.scope),
	}
	if sp.failed {
		row.Status = "error"
		row.ErrorType = llmLabel(sp.get("error.type"))
		if row.ErrorType == "" {
			row.ErrorType = "error"
		}
	}
	if v := sp.get("ai.response.msToFirstChunk"); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f >= 0 && !math.IsNaN(f) {
			row.TTFTMs = &f
		}
	}
	return row
}

// genaiResult is what the normaliser found in one export.
type genaiResult struct {
	calls []pipeline.LlmCallRow     // generations, in span order
	idx   []int                     // the span index of each call
	tags  map[int]map[string]string // span index -> apilens.ai.* attributes to add
}

// genaiNormalise classifies the GenAI spans of one export. spans holds every
// span of the export (attrs nil for spans with no GenAI attribute), so
// agent names are found through spans of other kinds in between. A
// generation under an agent whose span is in another export gets no agent
// name here; the reconcile job looks it up among the stored spans.
func genaiNormalise(spans []genaiSpan) genaiResult {
	res := genaiResult{tags: map[int]map[string]string{}}
	parent := make(map[string]string, len(spans))
	agents := map[string]string{} // span id -> agent name
	roles := make([]genaiRole, len(spans))
	ops := make([]string, len(spans))
	for i, sp := range spans {
		parent[sp.traceID+sp.spanID] = sp.parentID
		roles[i], ops[i] = sp.role()
		if roles[i] == genaiAgent {
			agents[sp.traceID+sp.spanID] = sp.agentName()
		}
	}
	// nearestAgent walks up from a span's parent (bounded against cycles).
	nearestAgent := func(sp genaiSpan) string {
		id := sp.parentID
		for range 256 {
			if id == "" {
				return ""
			}
			if name, ok := agents[sp.traceID+id]; ok {
				return name
			}
			next, ok := parent[sp.traceID+id]
			if !ok {
				return ""
			}
			id = next
		}
		return ""
	}
	for i, sp := range spans {
		switch roles[i] {
		case genaiGeneration:
			call := genaiCall(sp, ops[i])
			if call.AgentName == "" {
				call.AgentName = nearestAgent(sp)
			}
			res.calls = append(res.calls, call)
			res.idx = append(res.idx, i)
			res.tags[i] = genaiTags("generation", call.AgentName, "")
		case genaiAgent:
			res.tags[i] = genaiTags("agent", sp.agentName(), "")
		case genaiTool:
			res.tags[i] = genaiTags("tool", nearestAgent(sp), sp.toolName())
		}
	}
	return res
}

func genaiTags(kind, agent, tool string) map[string]string {
	m := map[string]string{attrAIKind: kind}
	if agent != "" {
		m[attrAIAgent] = agent
	}
	if tool != "" {
		m[attrAITool] = tool
	}
	return m
}

// tagSpan adds the normaliser's attributes to a stored span, past the
// attribute cap: they are few and the views read them.
func tagSpan(row *pipeline.SpanRow, tags map[string]string) {
	if len(tags) == 0 {
		return
	}
	if row.Attributes == nil {
		row.Attributes = make(map[string]string, len(tags))
	}
	for k, v := range tags {
		row.Attributes[k] = v
	}
}

// genaiPending runs the normaliser over one export's accepted spans (rows
// and spans share indexes): it tags the GenAI spans in place and returns the
// calls to hold for the reconcile job. A call whose response id this process
// already stored from the SDK is dropped (A16, D7).
func (e *Edge) genaiPending(_ context.Context, project uuid.UUID, rows []pipeline.SpanRow, spans []genaiSpan, now time.Time) []pipeline.LlmPendingRow {
	found := false
	for _, sp := range spans {
		if sp.attrs != nil {
			found = true
			break
		}
	}
	if !found {
		return nil
	}
	res := genaiNormalise(spans)
	for i, tags := range res.tags {
		tagSpan(&rows[i], tags)
	}
	cat := e.llmCatalog()
	out := make([]pipeline.LlmPendingRow, 0, len(res.calls))
	for n, call := range res.calls {
		if e.llmSeen.seen(project, call.ResponseID, now) {
			e.llmDuplicates.Inc()
			continue
		}
		span := rows[res.idx[n]]
		call.ProjectID, call.AppID, call.Environment, call.Release = project, span.AppID, span.Environment, span.Release
		if cat != nil {
			model := call.ResponseModel
			if model == "" {
				model = call.RequestModel
			}
			call.PricingTier = cat.PricingTier(call.Provider, model, call.Operation,
				call.InputTokens+call.CacheRead+call.CacheWrite5m+call.CacheWrite1h)
		}
		out = append(out, pipeline.LlmPendingRow{LlmCallRow: call, ParentSpanID: spans[res.idx[n]].parentID, ReceivedAt: now})
	}
	return out
}

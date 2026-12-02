package ingest

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	promtestutil "github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/apilens/apilens/internal/pipeline"
	"github.com/apilens/apilens/internal/platform/config"
)

// A recorded framework export (testdata/genai/*.json): the spans one
// framework emits for one agent run, with the attributes its docs and
// instrumentation set, and the calls and span tags they must produce.
type genaiFixture struct {
	Framework string `json:"framework"`
	Scope     string `json:"scope"`
	Spans     []struct {
		ID         string         `json:"id"`
		Parent     string         `json:"parent"`
		Name       string         `json:"name"`
		Kind       string         `json:"kind"`
		StartMs    int64          `json:"start_ms"`
		DurationMs int64          `json:"duration_ms"`
		Error      bool           `json:"error"`
		Attributes map[string]any `json:"attributes"`
	} `json:"spans"`
	Calls []genaiWant                  `json:"calls"`
	Tags  map[string]map[string]string `json:"tags"`
}

type genaiWant struct {
	Span          string   `json:"span"`
	Provider      string   `json:"provider"`
	RequestModel  string   `json:"request_model"`
	ResponseModel string   `json:"response_model"`
	Operation     string   `json:"operation"`
	ResponseID    string   `json:"response_id"`
	Input         uint64   `json:"input"`
	CacheRead     uint64   `json:"cache_read"`
	CacheWrite    uint64   `json:"cache_write"`
	Output        uint64   `json:"output"`
	Reasoning     uint64   `json:"reasoning"`
	Agent         string   `json:"agent"`
	Conversation  string   `json:"conversation"`
	FinishReason  string   `json:"finish_reason"`
	ToolCalls     []string `json:"tool_calls"`
	Streaming     bool     `json:"streaming"`
	TTFTMs        *float64 `json:"ttft_ms"`
	Status        string   `json:"status"`
	ErrorType     string   `json:"error_type"`
}

const fixtureTrace = "4bf92f3577b34da6a3ce929d0e0e4736"

func otlpValue(t *testing.T, v any) *commonpb.AnyValue {
	t.Helper()
	switch x := v.(type) {
	case string:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: x}}
	case bool:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_BoolValue{BoolValue: x}}
	case float64:
		if x == float64(int64(x)) {
			return &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(x)}}
		}
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: x}}
	case []any:
		arr := &commonpb.ArrayValue{}
		for _, e := range x {
			arr.Values = append(arr.Values, otlpValue(t, e))
		}
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_ArrayValue{ArrayValue: arr}}
	}
	t.Fatalf("unsupported attribute value %T", v)
	return nil
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	if s == "" {
		return nil
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

var otlpKinds = map[string]tracepb.Span_SpanKind{
	"internal": tracepb.Span_SPAN_KIND_INTERNAL, "client": tracepb.Span_SPAN_KIND_CLIENT, "server": tracepb.Span_SPAN_KIND_SERVER,
}

// fixtureExport builds the OTLP export of a fixture, in the order the
// framework's batch processor would send it (children end first).
func fixtureExport(t *testing.T, f genaiFixture) *coltrace.ExportTraceServiceRequest {
	t.Helper()
	base := fixedNow.Add(-time.Minute)
	var spans []*tracepb.Span
	for _, s := range f.Spans {
		start := uint64(base.Add(time.Duration(s.StartMs) * time.Millisecond).UnixNano()) // #nosec G115 -- test clock
		sp := &tracepb.Span{
			TraceId: mustHex(t, fixtureTrace), SpanId: mustHex(t, s.ID), ParentSpanId: mustHex(t, s.Parent),
			Name: s.Name, Kind: otlpKinds[s.Kind], StartTimeUnixNano: start,
			EndTimeUnixNano: start + uint64(s.DurationMs)*uint64(time.Millisecond), // #nosec G115
		}
		if s.Error {
			sp.Status = &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR}
		}
		keys := make([]string, 0, len(s.Attributes))
		for k := range s.Attributes {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			sp.Attributes = append(sp.Attributes, &commonpb.KeyValue{Key: k, Value: otlpValue(t, s.Attributes[k])})
		}
		spans = append(spans, sp)
	}
	slices.Reverse(spans)
	return &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource:   resource("storefront"),
		ScopeSpans: []*tracepb.ScopeSpans{{Scope: &commonpb.InstrumentationScope{Name: f.Scope}, Spans: spans}},
	}}}
}

func checkCall(t *testing.T, label string, got pipeline.LlmPendingRow, w genaiWant) {
	t.Helper()
	status := w.Status
	if status == "" {
		status = "ok"
	}
	want := fmt.Sprintf("provider=%s req=%s resp=%s op=%s id=%s in=%d cr=%d cw=%d out=%d rs=%d agent=%s conv=%s finish=%s tools=%v stream=%v status=%s err=%s",
		w.Provider, w.RequestModel, w.ResponseModel, w.Operation, w.ResponseID, w.Input, w.CacheRead, w.CacheWrite, w.Output,
		w.Reasoning, w.Agent, w.Conversation, w.FinishReason, w.ToolCalls, w.Streaming, status, w.ErrorType)
	tools := got.ToolCalls
	if len(tools) == 0 {
		tools = nil
	}
	have := fmt.Sprintf("provider=%s req=%s resp=%s op=%s id=%s in=%d cr=%d cw=%d out=%d rs=%d agent=%s conv=%s finish=%s tools=%v stream=%v status=%s err=%s",
		got.Provider, got.RequestModel, got.ResponseModel, got.Operation, got.ResponseID, got.InputTokens, got.CacheRead,
		got.CacheWrite5m, got.OutputTokens, got.ReasoningTokens, got.AgentName, got.ConversationID, got.FinishReason, tools,
		got.Streaming, got.Status, got.ErrorType)
	if have != want {
		t.Errorf("%s:\n got  %s\n want %s", label, have, want)
	}
	if (w.TTFTMs == nil) != (got.TTFTMs == nil) || (w.TTFTMs != nil && *w.TTFTMs != *got.TTFTMs) {
		t.Errorf("%s: ttft = %v, want %v", label, got.TTFTMs, w.TTFTMs)
	}
	if got.CaptureLayer != "otel" || got.Attribution != "none" || got.Attempt != 1 || got.ProjectID != testProject || got.AppID != testApp ||
		got.Environment != "staging" || got.Release != "1.4.0" || got.TraceID != fixtureTrace || got.ReceivedAt != fixedNow {
		t.Errorf("%s: row identity %+v", label, got)
	}
}

// TestGenAIFrameworkFixtures runs each framework's recorded export through
// the OTLP receiver (P7.6): the generations become pending calls with
// non-overlapping buckets, agent and chain spans with rolled-up usage do not,
// and the stored spans carry the agent and tool names.
func TestGenAIFrameworkFixtures(t *testing.T) {
	files, err := filepath.Glob("testdata/genai/*.json")
	if err != nil || len(files) < 9 {
		t.Fatalf("fixtures = %v (%v), want one per framework", files, err)
	}
	for _, file := range files {
		t.Run(strings.TrimSuffix(filepath.Base(file), ".json"), func(t *testing.T) {
			raw, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var f genaiFixture
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatal(err)
			}
			sink := &fakeSink{}
			h := newEdge(t, fakeVerifier{}, sink)
			if rec := otlpPost(t, h, "/otlp/v1/traces", fixtureExport(t, f)); rec.Code != 200 {
				t.Fatalf("code = %d: %s", rec.Code, rec.Body)
			}
			if len(sink.spans) != len(f.Spans) {
				t.Fatalf("spans = %d, want %d (spans are still stored)", len(sink.spans), len(f.Spans))
			}
			bySpan := map[string]pipeline.LlmPendingRow{}
			for _, c := range sink.pending {
				bySpan[c.SpanID] = c
			}
			if len(sink.pending) != len(f.Calls) || len(bySpan) != len(f.Calls) {
				t.Fatalf("%s: %d calls, want %d: %+v", f.Framework, len(sink.pending), len(f.Calls), sink.pending)
			}
			for _, w := range f.Calls {
				got, ok := bySpan[w.Span]
				if !ok {
					t.Errorf("no call for span %s", w.Span)
					continue
				}
				checkCall(t, w.Span, got, w)
				parent := ""
				for _, s := range f.Spans {
					if s.ID == w.Span {
						parent = s.Parent
					}
				}
				if got.ParentSpanID != parent {
					t.Errorf("%s: parent = %q, want %q", w.Span, got.ParentSpanID, parent)
				}
			}
			for _, sp := range sink.spans {
				tags := map[string]string{}
				for k, v := range sp.Attributes {
					if strings.HasPrefix(k, "apilens.ai.") {
						tags[k] = v
					}
				}
				want := f.Tags[sp.SpanID]
				if len(want) == 0 && len(tags) == 0 {
					continue
				}
				if fmt.Sprint(tags) != fmt.Sprint(want) {
					t.Errorf("span %s (%s) tags = %v, want %v", sp.SpanID, sp.Name, tags, want)
				}
			}
			if len(sink.llmCalls) != 0 {
				t.Errorf("framework calls must wait in pending, got %d direct rows", len(sink.llmCalls))
			}
		})
	}
}

func genaiOf(attrs map[string]string) genaiSpan {
	return genaiSpan{traceID: fixtureTrace, spanID: "0000000000000001", start: fixedNow, durationMs: 120, attrs: attrs}
}

// TestGenAIConventions maps one generation per convention and key
// generation, the buckets taken apart so they never overlap.
func TestGenAIConventions(t *testing.T) {
	for _, tc := range []struct {
		name  string
		attrs map[string]string
		want  genaiWant
	}{
		{"otel semconv current with cache and reasoning", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "o3",
			"gen_ai.response.model": "o3-2025-04-16", "gen_ai.response.id": "chatcmpl-1", "gen_ai.usage.input_tokens": "5000",
			"gen_ai.usage.cache_read.input_tokens": "4096", "gen_ai.usage.output_tokens": "900", "gen_ai.usage.reasoning.output_tokens": "640",
			"gen_ai.response.finish_reasons": `["stop"]`, "gen_ai.conversation.id": "c-1", "gen_ai.openai.response.service_tier": "flex",
		}, genaiWant{Provider: "openai", RequestModel: "o3", ResponseModel: "o3-2025-04-16", Operation: "chat", ResponseID: "chatcmpl-1",
			Input: 904, CacheRead: 4096, Output: 260, Reasoning: 640, Conversation: "c-1", FinishReason: "stop"}},
		{"otel semconv anthropic cache writes", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.request.model": "claude-sonnet-4-5",
			"gen_ai.usage.input_tokens": "12000", "gen_ai.usage.cache_creation.input_tokens": "10000", "gen_ai.usage.cache_read.input_tokens": "1500",
			"gen_ai.usage.output_tokens": "300",
		}, genaiWant{Provider: "anthropic", RequestModel: "claude-sonnet-4-5", Operation: "chat", Input: 500, CacheWrite: 10000, CacheRead: 1500, Output: 300}},
		{"otel semconv embeddings on bedrock", map[string]string{
			"gen_ai.operation.name": "embeddings", "gen_ai.provider.name": "aws.bedrock", "gen_ai.request.model": "amazon.titan-embed-text-v2:0",
			"gen_ai.usage.input_tokens": "42",
		}, genaiWant{Provider: "bedrock", RequestModel: "amazon.titan-embed-text-v2:0", Operation: "embeddings", Input: 42}},
		{"otel semconv generate_content gemini", map[string]string{
			"gen_ai.operation.name": "generate_content", "gen_ai.provider.name": "gcp.gemini", "gen_ai.request.model": "gemini-2.5-pro",
			"gen_ai.usage.input_tokens": "800", "gen_ai.usage.output_tokens": "1200", "gen_ai.usage.reasoning_tokens": "700",
		}, genaiWant{Provider: "gemini", RequestModel: "gemini-2.5-pro", Operation: "generate_content", Input: 800, Output: 500, Reasoning: 700}},
		{"openinference llm with audio and reasoning details", map[string]string{
			"openinference.span.kind": "LLM", "llm.provider": "openai", "llm.model_name": "gpt-4o-audio-preview",
			"llm.token_count.prompt": "300", "llm.token_count.prompt_details.audio": "200", "llm.token_count.completion": "150",
			"llm.token_count.completion_details.audio": "100", "llm.token_count.completion_details.reasoning": "0",
		}, genaiWant{Provider: "openai", RequestModel: "gpt-4o-audio-preview", ResponseModel: "gpt-4o-audio-preview", Operation: "chat", Input: 100, Output: 50}},
		{"openllmetry legacy keys", map[string]string{
			"llm.request.type": "chat", "gen_ai.system": "Anthropic", "gen_ai.request.model": "claude-3-5-haiku-latest",
			"gen_ai.usage.prompt_tokens": "2400", "gen_ai.usage.cache_read_input_tokens": "2000", "gen_ai.usage.cache_creation_input_tokens": "100",
			"gen_ai.usage.completion_tokens": "90", "llm.usage.total_tokens": "2490", "llm.is_streaming": "true",
		}, genaiWant{Provider: "anthropic", RequestModel: "claude-3-5-haiku-latest", Operation: "chat", Input: 300, CacheRead: 2000, CacheWrite: 100, Output: 90, Streaming: true}},
		{"openllmetry legacy completion and llm.usage", map[string]string{
			"llm.request.type": "completion", "gen_ai.system": "OpenAI", "gen_ai.request.model": "gpt-3.5-turbo-instruct",
			"llm.usage.prompt_tokens": "20", "llm.usage.completion_tokens": "7",
		}, genaiWant{Provider: "openai", RequestModel: "gpt-3.5-turbo-instruct", Operation: "text_completion", Input: 20, Output: 7}},
		{"vercel v4 usage keys", map[string]string{
			"ai.operationId": "ai.generateObject.doGenerate", "ai.model.provider": "google.generative-ai", "ai.model.id": "gemini-2.0-flash",
			"ai.usage.promptTokens": "77", "ai.usage.completionTokens": "12",
		}, genaiWant{Provider: "gemini", RequestModel: "gemini-2.0-flash", Operation: "chat", Input: 77, Output: 12}},
		{"vercel embedMany", map[string]string{
			"ai.operationId": "ai.embedMany.doEmbed", "ai.model.provider": "openai.embedding", "ai.model.id": "text-embedding-3-large",
			"ai.usage.tokens": "64",
		}, genaiWant{Provider: "openai", RequestModel: "text-embedding-3-large", Operation: "embeddings", Input: 64}},
		// AI SDK v5 anthropic provider: inputTokens = usage.input_tokens, which excludes cache
		// reads and writes (vercel/ai release-v5.0, packages/anthropic/src/anthropic-messages-language-model.ts).
		{"vercel anthropic input excludes cache", map[string]string{
			"ai.operationId": "ai.generateText.doGenerate", "ai.model.provider": "anthropic.messages", "ai.model.id": "claude-sonnet-4-5",
			"gen_ai.usage.input_tokens": "120", "ai.usage.inputTokens": "120", "ai.usage.cachedInputTokens": "4000", "ai.usage.outputTokens": "80",
		}, genaiWant{Provider: "anthropic", RequestModel: "claude-sonnet-4-5", Operation: "chat", Input: 120, CacheRead: 4000, Output: 80}},
		// AI SDK v5 google provider: inputTokens = promptTokenCount (includes cachedContentTokenCount),
		// outputTokens = candidatesTokenCount (excludes thoughtsTokenCount): Gemini UsageMetadata docs,
		// https://ai.google.dev/api/generate-content#UsageMetadata, and packages/google in vercel/ai.
		{"vercel gemini output excludes thoughts", map[string]string{
			"ai.operationId": "ai.generateText.doGenerate", "ai.model.provider": "google.generative-ai", "ai.model.id": "gemini-2.5-flash",
			"ai.usage.inputTokens": "3000", "ai.usage.cachedInputTokens": "2048", "ai.usage.outputTokens": "200", "ai.usage.reasoningTokens": "900",
		}, genaiWant{Provider: "gemini", RequestModel: "gemini-2.5-flash", Operation: "chat", Input: 952, CacheRead: 2048, Output: 200, Reasoning: 900}},
		// OpenLLMetry's Gemini instrumentation reports completion_tokens = candidatesTokenCount.
		{"openllmetry gemini legacy keys keep output", map[string]string{
			"llm.request.type": "chat", "gen_ai.system": "Google", "gen_ai.request.model": "gemini-2.5-pro",
			"gen_ai.usage.prompt_tokens": "500", "gen_ai.usage.completion_tokens": "60", "gen_ai.usage.reasoning_tokens": "300",
		}, genaiWant{Provider: "gemini", RequestModel: "gemini-2.5-pro", Operation: "chat", Input: 500, Output: 60, Reasoning: 300}},
		{"azure provider and failed call", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "azure.ai.openai", "gen_ai.request.model": "my-gpt4o-deployment",
			"gen_ai.response.model": "gpt-4o-2024-11-20", "error.type": "429",
		}, genaiWant{Provider: "azure", RequestModel: "my-gpt4o-deployment", ResponseModel: "gpt-4o-2024-11-20", Operation: "chat", Status: "error", ErrorType: "429"}},
		{"unnamed operation with usage", map[string]string{
			"gen_ai.system": "openai", "gen_ai.request.model": "gpt-4o", "gen_ai.response.id": "chatcmpl-LL", "gen_ai.usage.prompt_tokens": "10",
			"gen_ai.usage.completion_tokens": "3",
		}, genaiWant{Provider: "openai", RequestModel: "gpt-4o", Operation: "chat", ResponseID: "chatcmpl-LL", Input: 10, Output: 3}},
		{"broken counters are ignored, not negative", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4o",
			"gen_ai.usage.input_tokens": "-5", "gen_ai.usage.output_tokens": "NaN", "gen_ai.usage.cache_read.input_tokens": "50",
		}, genaiWant{Provider: "openai", RequestModel: "gpt-4o", Operation: "chat", CacheRead: 50}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sp := genaiOf(tc.attrs)
			if tc.want.Status == "error" {
				sp.failed = true
			}
			role, op := sp.role()
			if role != genaiGeneration {
				t.Fatalf("role = %v, want generation", role)
			}
			row := genaiCall(sp, op)
			checkCall(t, tc.name, pipeline.LlmPendingRow{LlmCallRow: withIdentity(row), ReceivedAt: fixedNow}, tc.want)
		})
	}
}

// withIdentity sets what the receiver would, so checkCall can compare
// the mapped fields alone.
func withIdentity(row pipeline.LlmCallRow) pipeline.LlmCallRow {
	row.ProjectID, row.AppID, row.Environment, row.Release = testProject, testApp, "staging", "1.4.0"
	return row
}

func TestGenAIRoles(t *testing.T) {
	for _, tc := range []struct {
		attrs map[string]string
		want  genaiRole
	}{
		{map[string]string{"gen_ai.operation.name": "invoke_agent", "gen_ai.usage.input_tokens": "999"}, genaiAgent},
		{map[string]string{"gen_ai.operation.name": "execute_tool"}, genaiTool},
		{map[string]string{"gen_ai.operation.name": "framework", "spring.ai.kind": "chat_client", "gen_ai.usage.input_tokens": "9"}, genaiStructure},
		{map[string]string{"gen_ai.operation.name": "framework", "spring.ai.kind": "tool_call"}, genaiTool},
		{map[string]string{"openinference.span.kind": "CHAIN", "llm.token_count.prompt": "500"}, genaiStructure},
		{map[string]string{"openinference.span.kind": "RETRIEVER"}, genaiStructure},
		{map[string]string{"traceloop.span.kind": "workflow", "gen_ai.usage.prompt_tokens": "9"}, genaiStructure},
		{map[string]string{"ai.operationId": "ai.streamText", "ai.usage.inputTokens": "9"}, genaiStructure},
		{map[string]string{"ai.operationId": "ai.toolCall"}, genaiTool},
		{map[string]string{"ai.telemetry.functionId": "x"}, genaiNone},
		{map[string]string{"gen_ai.system": "openai"}, genaiNone}, // no model, no usage
		{nil, genaiNone},
	} {
		if got, _ := genaiOf(tc.attrs).role(); got != tc.want {
			t.Errorf("%v: role = %v, want %v", tc.attrs, got, tc.want)
		}
	}
}

// TestGenAILeafOnlyTree is a LangGraph-style run (P7.2, A17): the agent and
// its graph nodes carry their children's usage rolled up. Only the two leaf
// model calls count, so the tokens add up to the run's once, not three times.
func TestGenAILeafOnlyTree(t *testing.T) {
	span := func(id, parent, name string, attrs map[string]string) genaiSpan {
		return genaiSpan{traceID: fixtureTrace, spanID: id, parentID: parent, name: name, start: fixedNow, durationMs: 10, attrs: attrs}
	}
	spans := []genaiSpan{
		span("0000000000000001", "", "POST /research", nil), // the request's server span
		span("0000000000000002", "0000000000000001", "invoke_agent supervisor", map[string]string{
			"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "supervisor",
			"gen_ai.usage.input_tokens": "3200", "gen_ai.usage.output_tokens": "300"}),
		span("0000000000000003", "0000000000000002", "agent", map[string]string{
			"openinference.span.kind": "CHAIN", "llm.token_count.prompt": "1500", "llm.token_count.completion": "60"}),
		span("0000000000000004", "0000000000000003", "chat gpt-4o-mini", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4o-mini",
			"gen_ai.usage.input_tokens": "1500", "gen_ai.usage.output_tokens": "60"}),
		span("0000000000000005", "0000000000000002", "tools", map[string]string{"openinference.span.kind": "CHAIN"}),
		span("0000000000000006", "0000000000000005", "HTTP GET", nil), // a plain span between tool and agent
		span("0000000000000007", "0000000000000006", "execute_tool search", map[string]string{
			"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search"}),
		span("0000000000000008", "0000000000000002", "agent", map[string]string{
			"openinference.span.kind": "CHAIN", "llm.token_count.prompt": "1700", "llm.token_count.completion": "240"}),
		span("0000000000000009", "0000000000000008", "chat gpt-4o-mini", map[string]string{
			"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4o-mini",
			"gen_ai.usage.input_tokens": "1700", "gen_ai.usage.output_tokens": "240"}),
	}
	res := genaiNormalise(spans)
	var in, out uint64
	for _, c := range res.calls {
		in, out = in+c.InputTokens, out+c.OutputTokens
		if c.AgentName != "supervisor" {
			t.Errorf("call %s agent = %q, want supervisor", c.SpanID, c.AgentName)
		}
	}
	if len(res.calls) != 2 || in != 3200 || out != 300 {
		t.Fatalf("calls = %d, tokens %d/%d; want 2 leaf calls with 3200/300", len(res.calls), in, out)
	}
	if got := res.tags[6]; got[attrAIKind] != "tool" || got[attrAITool] != "search" || got[attrAIAgent] != "supervisor" {
		t.Errorf("tool tags = %v", got)
	}
	if got := res.tags[1]; got[attrAIKind] != "agent" || got[attrAIAgent] != "supervisor" {
		t.Errorf("agent tags = %v", got)
	}
	if _, ok := res.tags[2]; ok {
		t.Errorf("a chain span is not tagged: %v", res.tags[2])
	}
}

// TestGenAIJSONTraces: an SDK's OTel bridge sends spans to /v1/traces;
// their generations are held for reconcile the same way.
func TestGenAIJSONTraces(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := `{"spans":[{"project_slug":"shop","app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","environment":"prod",
	  "trace_id":"` + fixtureTrace + `","span_id":"00f067aa0ba902b7","parent_span_id":"00f067aa0ba902b6","name":"chat gpt-4o",
	  "kind":"client","duration_ms":800,"status":"ok","attributes":{"gen_ai.operation.name":"chat","gen_ai.system":"openai",
	  "gen_ai.request.model":"gpt-4o","gen_ai.usage.input_tokens":"120","gen_ai.usage.output_tokens":30,
	  "gen_ai.response.finish_reasons":"[\"stop\"]"}}]}`
	if rec := post(t, h, "/v1/traces", body, nil); rec.Code != 202 && rec.Code != 200 {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body)
	}
	if len(sink.pending) != 1 {
		t.Fatalf("pending = %+v", sink.pending)
	}
	c := sink.pending[0]
	if c.InputTokens != 120 || c.OutputTokens != 30 || c.FinishReason != "stop" || c.ParentSpanID != "00f067aa0ba902b6" || c.Environment != "prod" {
		t.Fatalf("call = %+v", c)
	}
	if sink.spans[0].Attributes[attrAIKind] != "generation" {
		t.Fatalf("span tags = %v", sink.spans[0].Attributes)
	}
}

// TestGenAIDedupeAgainstSDK (A16, review rounds 2-3): ingest remembers each
// call by (trace, response id) and (trace, span), from either path, so the
// SDK's report and a framework span of one call are stored once whichever
// lands first (also an SDK flush minutes after its span), while a provider
// id reused on another trace (Ollama, vLLM: "chatcmpl-1" every time) is a
// different call and is stored.
func TestGenAIDedupeAgainstSDK(t *testing.T) {
	sink := &fakeSink{}
	e, h := testEdge(t, sink)
	const other = "5bf92f3577b34da6a3ce929d0e0e4736"
	sdk := func(trace, resp string) string {
		return `{"llm_calls":[{"project_slug":"shop","app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","provider":"openai",
		  "trace_id":"` + trace + `","request_model":"gpt-4o","response_id":"` + resp + `","usage":{"input":100,"output":20},
		  "method":"POST","path":"/chat"}]}`
	}
	if rec := post(t, h, "/v1/llm-calls", sdk(fixtureTrace, "chatcmpl-DUP"), nil); rec.Code >= 300 {
		t.Fatalf("sdk = %d: %s", rec.Code, rec.Body)
	}
	span := func(trace, id, respID string) *tracepb.Span {
		sp := chatSpan(t, id, fixedNow.Add(-time.Minute), str("gen_ai.response.id", respID))
		sp.TraceId = mustHex(t, trace)
		return sp
	}
	if rec := otlpPost(t, h, "/otlp/v1/traces", export(span(fixtureTrace, "1000000000000001", "chatcmpl-DUP"),
		span(fixtureTrace, "1000000000000002", "chatcmpl-NEW"))); rec.Code != 200 {
		t.Fatalf("otlp = %d", rec.Code)
	}
	if len(sink.llmCalls) != 1 || len(sink.pending) != 1 || sink.pending[0].ResponseID != "chatcmpl-NEW" {
		t.Fatalf("direct = %d, pending = %+v", len(sink.llmCalls), sink.pending)
	}
	// The SDK flushes the span-only call five minutes later: already held, not stored again (its
	// content, had it any, would be stored under the held call's identity).
	e.now = func() time.Time { return fixedNow.Add(5 * time.Minute) }
	if rec := post(t, h, "/v1/llm-calls", sdk(fixtureTrace, "chatcmpl-NEW"), nil); rec.Code >= 300 {
		t.Fatalf("late sdk = %d", rec.Code)
	}
	if len(sink.llmCalls) != 1 {
		t.Fatalf("direct = %d, want 1: the span already holds this call", len(sink.llmCalls))
	}
	// A provider id reused on another trace is another call, on both paths.
	if rec := post(t, h, "/v1/llm-calls", sdk(other, "chatcmpl-DUP"), nil); rec.Code >= 300 {
		t.Fatalf("reused sdk = %d", rec.Code)
	}
	if rec := otlpPost(t, h, "/otlp/v1/traces", export(span(other, "1000000000000003", "chatcmpl-NEW"))); rec.Code != 200 {
		t.Fatalf("reused otlp = %d", rec.Code)
	}
	if len(sink.llmCalls) != 2 || len(sink.pending) != 2 {
		t.Fatalf("direct = %d, pending = %d; want 2 and 2 (a reused id on another trace is a new call)", len(sink.llmCalls), len(sink.pending))
	}
}

// testEdge is newEdge with the Edge itself, for its metrics.
func testEdge(t *testing.T, sink *fakeSink) (*Edge, http.Handler) {
	t.Helper()
	cfg := config.IngestConfig{MaxBodyBytes: 1 << 20, MaxRecordsPerRequest: 1000}
	e := New(fakeVerifier{}, fakeApps{}, sink, cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	e.now = func() time.Time { return fixedNow }
	mux := http.NewServeMux()
	e.Register(mux)
	return e, mux
}

func chatSpan(t *testing.T, id string, start time.Time, extra ...*commonpb.KeyValue) *tracepb.Span {
	t.Helper()
	ns := uint64(start.UnixNano()) // #nosec G115 -- test clock
	return &tracepb.Span{TraceId: mustHex(t, fixtureTrace), SpanId: mustHex(t, id), Name: "chat gpt-4o",
		StartTimeUnixNano: ns, EndTimeUnixNano: ns + 1e6, Attributes: append([]*commonpb.KeyValue{
			str("gen_ai.operation.name", "chat"), str("gen_ai.system", "openai"), str("gen_ai.request.model", "gpt-4o"),
			num("gen_ai.usage.input_tokens", 10), num("gen_ai.usage.output_tokens", 2)}, extra...)}
}

func export(spans ...*tracepb.Span) *coltrace.ExportTraceServiceRequest {
	return &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{Resource: resource("storefront"),
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: spans}}}}}
}

// TestGenAIOldSpansNotHeld: the SDK path refuses calls older than 7 days
// (they would land in old partitions and rollups); a framework span that
// old is still stored as a span but never becomes a call.
func TestGenAIOldSpansNotHeld(t *testing.T) {
	sink := &fakeSink{}
	e, h := testEdge(t, sink)
	req := export(chatSpan(t, "2000000000000001", fixedNow.AddDate(-3, 0, 0)), chatSpan(t, "2000000000000002", fixedNow.Add(-8*24*time.Hour)),
		chatSpan(t, "2000000000000003", fixedNow.Add(-time.Hour)))
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != 200 {
		t.Fatalf("code = %d", rec.Code)
	}
	if len(sink.spans) != 3 || len(sink.pending) != 1 || sink.pending[0].SpanID != "2000000000000003" {
		t.Fatalf("spans = %d, pending = %+v", len(sink.spans), sink.pending)
	}
	if got := promtestutil.ToFloat64(e.llmOtelDropped); got != 2 {
		t.Fatalf("dropped = %v, want 2", got)
	}
}

// TestGenAICaps: a framework's time to first token is capped like its
// duration, and only the attributes the mapper reads are copied, each cut.
func TestGenAICaps(t *testing.T) {
	sink := &fakeSink{}
	_, h := testEdge(t, sink)
	big := strings.Repeat("x", 100_000)
	req := export(chatSpan(t, "3000000000000001", fixedNow.Add(-time.Minute), str("ai.response.msToFirstChunk", "1e12"),
		str("llm.input_messages.0.message.content", big), str("gen_ai.response.id", big)))
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != 200 {
		t.Fatalf("code = %d", rec.Code)
	}
	c := sink.pending[0]
	if c.TTFTMs == nil || *c.TTFTMs != maxLlmDurationMs {
		t.Fatalf("ttft = %v, want capped at %v", c.TTFTMs, maxLlmDurationMs)
	}
	attrs := genaiOTLPAttrs(req.ResourceSpans[0].ScopeSpans[0].Spans[0].GetAttributes())
	if _, ok := attrs["llm.input_messages.0.message.content"]; ok {
		t.Fatal("prompt content copied")
	}
	if len(attrs["gen_ai.response.id"]) > maxGenaiValueChars {
		t.Fatalf("value not cut: %d", len(attrs["gen_ai.response.id"]))
	}
}

// TestGenAIPendingFailureStoresNothing: when the pending calls cannot be
// stored, the export fails before its spans are, on both receivers, so a
// retry stores every span once and the counts stay consistent.
func TestGenAIPendingFailureStoresNothing(t *testing.T) {
	sink := &fakeSink{errs: map[string]error{"pending": errors.New("down")}}
	_, h := testEdge(t, sink)
	if rec := otlpPost(t, h, "/otlp/v1/traces", export(chatSpan(t, "4000000000000001", fixedNow.Add(-time.Minute)))); rec.Code < 500 {
		t.Fatalf("otlp code = %d, want a retryable failure", rec.Code)
	}
	body := `{"spans":[{"project_slug":"shop","app_id":"storefront","timestamp":"2026-10-22T11:59:00Z","trace_id":"` + fixtureTrace +
		`","span_id":"00f067aa0ba902b7","name":"chat","kind":"client","duration_ms":8,"status":"ok","attributes":{"gen_ai.operation.name":"chat",
		"gen_ai.system":"openai","gen_ai.request.model":"gpt-4o","gen_ai.usage.input_tokens":1}}]}`
	if rec := post(t, h, "/v1/traces", body, nil); rec.Code < 500 {
		t.Fatalf("json code = %d, want a retryable failure", rec.Code)
	}
	if len(sink.spans) != 0 || len(sink.pending) != 0 {
		t.Fatalf("stored spans = %d, pending = %d; want nothing", len(sink.spans), len(sink.pending))
	}
	// A span export without GenAI spans never touches the pending sink.
	plain := &tracepb.Span{TraceId: mustHex(t, fixtureTrace), SpanId: mustHex(t, "4000000000000002"), Name: "SELECT",
		StartTimeUnixNano: uint64(fixedNow.Add(-time.Minute).UnixNano()), EndTimeUnixNano: uint64(fixedNow.UnixNano())} // #nosec G115
	if rec := otlpPost(t, h, "/otlp/v1/traces", export(plain)); rec.Code != 200 || len(sink.spans) != 1 {
		t.Fatalf("plain export = %d, spans %d", rec.Code, len(sink.spans))
	}
}

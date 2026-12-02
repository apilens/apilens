package ingest

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	collogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/apilens/apilens/internal/pipeline"
)

// Prompt and completion keys of the GenAI conventions (current, OpenLLMetry
// legacy, OpenInference, Vercel AI SDK) never reach span attributes or span
// events: content goes only through the content channel, under its own
// switches, retention and permission.
var contentKeys = []string{
	"gen_ai.prompt.0.content", "gen_ai.prompt.0.role", "gen_ai.completion.0.content", "gen_ai.prompt",
	"gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions",
	"gen_ai.tool.call.arguments", "gen_ai.tool.call.result",
	"llm.input_messages.0.message.content", "llm.output_messages.0.message.content", "input.value", "output.value",
	"ai.prompt", "ai.prompt.messages", "ai.response.text", "ai.response.toolCalls", "traceloop.entity.input",
}

// Kept: what describes the call without its text.
var keptKeys = []string{"gen_ai.request.model", "gen_ai.usage.input_tokens", "gen_ai.prompt_tokens", "llm.token_count.prompt", "http.route"}

func TestOTLPSpansDropLlmContent(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	var attrs []*commonpb.KeyValue
	for _, k := range contentKeys {
		attrs = append(attrs, str(k, "secret prompt text"))
	}
	for _, k := range keptKeys {
		attrs = append(attrs, str(k, "7"))
	}
	attrs = append(attrs, str("gen_ai.operation.name", "chat"), str("gen_ai.provider.name", "openai"))
	span := &tracepb.Span{
		TraceId: traceID, SpanId: spanID, Name: "chat gpt-4o", Kind: tracepb.Span_SPAN_KIND_CLIENT,
		StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 25_000_000, Attributes: attrs,
		Events: []*tracepb.Span_Event{
			{Name: "gen_ai.user.message", TimeUnixNano: startNs, Attributes: []*commonpb.KeyValue{str("content", "secret prompt text")}},
			{Name: "gen_ai.choice", TimeUnixNano: startNs, Attributes: []*commonpb.KeyValue{str("message", "secret completion")}},
			{Name: "gen_ai.content.prompt", TimeUnixNano: startNs, Attributes: []*commonpb.KeyValue{str("gen_ai.prompt", "secret prompt text")}},
			{Name: "retry", TimeUnixNano: startNs, Attributes: []*commonpb.KeyValue{str("attempt", "2"), str("gen_ai.completion.0.content", "secret completion")}},
		},
	}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
		{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
	}}
	if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != http.StatusOK || len(sink.spans) != 1 {
		t.Fatalf("code = %d, spans = %d", rec.Code, len(sink.spans))
	}
	// The span is a generation (gen_ai.operation.name chat): its events go
	// entirely, the retry event too (the allowlist of classified spans).
	checkNoContent(t, sink.spans[0].Attributes, sink.spans[0].Events, false)
	// The GenAI normaliser (genai.go) holds the generation span as a call to
	// link: tokens and model only, never its prompt or completion.
	if len(sink.pending) != 1 {
		t.Fatalf("pending calls = %d, want the generation span's", len(sink.pending))
	}
	if b, _ := json.Marshal(sink.pending); strings.Contains(string(b), "secret") {
		t.Errorf("a pending call carries content: %s", b)
	}
}

func TestSDKSpansDropLlmContent(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	attrs := ""
	for _, k := range append(append([]string{}, contentKeys...), keptKeys...) {
		attrs += `"` + k + `":"secret prompt text",`
	}
	body := `{"spans":[{"app_id":"storefront","timestamp":"2026-10-22T11:00:00Z","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736",
		"span_id":"00f067aa0ba902b7","name":"chat","attributes":{` + attrs[:len(attrs)-1] + `},
		"events":[{"name":"gen_ai.assistant.message","attributes":{"content":"secret completion"}},
		          {"name":"retry","attributes":{"attempt":"2","gen_ai.output.messages":"secret completion"}}]}]}`
	if rec := post(t, h, "/v1/traces", body, nil); rec.Code != http.StatusOK || len(sink.spans) != 1 {
		t.Fatalf("code = %d %s, spans = %d", rec.Code, rec.Body, len(sink.spans))
	}
	checkNoContent(t, sink.spans[0].Attributes, sink.spans[0].Events, true)
}

// checkNoContent checks the content keys went and keptKeys stayed; retry
// says whether the non-content retry event is kept (unclassified spans) or
// dropped with every other event (classified GenAI spans).
func checkNoContent(t *testing.T, attrs map[string]string, events []pipeline.SpanEventRow, retry bool) {
	t.Helper()
	for _, k := range contentKeys {
		if _, ok := attrs[k]; ok {
			t.Errorf("span attribute %s kept", k)
		}
	}
	for _, k := range keptKeys {
		if _, ok := attrs[k]; !ok {
			t.Errorf("span attribute %s dropped", k)
		}
	}
	if !retry {
		if len(events) != 0 {
			t.Fatalf("events = %+v, want none on a GenAI span", events)
		}
		return
	}
	if len(events) != 1 || events[0].Name != "retry" || events[0].Attributes["attempt"] != "2" {
		t.Fatalf("events = %+v", events)
	}
	if _, ok := events[0].Attributes["gen_ai.completion.0.content"]; ok {
		t.Error("event attribute gen_ai.completion.0.content kept")
	}
	if _, ok := events[0].Attributes["gen_ai.output.messages"]; ok {
		t.Error("event attribute gen_ai.output.messages kept")
	}
}

// GenAI content events sent as OTLP log records (event.name gen_ai.*.message,
// gen_ai.choice) are not stored as logs; content keys of other logs are dropped.
func TestOTLPLogsDropLlmContent(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := func(s string) *commonpb.AnyValue {
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: s}}
	}
	req := &collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{
		Resource: resource("storefront"),
		ScopeLogs: []*logspb.ScopeLogs{{LogRecords: []*logspb.LogRecord{
			{TimeUnixNano: startNs, EventName: "gen_ai.user.message", Body: body("secret prompt text")},
			{TimeUnixNano: startNs, Body: body("secret completion"), Attributes: []*commonpb.KeyValue{str("event.name", "gen_ai.choice")}},
			{TimeUnixNano: startNs, Body: body("call done"), Attributes: []*commonpb.KeyValue{str("gen_ai.input.messages", "secret"), str("gen_ai.request.model", "gpt-4o")}},
		}}},
	}}}
	if rec := otlpPost(t, h, "/otlp/v1/logs", req); rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if len(sink.logs) != 1 || sink.logs[0].Message != "call done" {
		t.Fatalf("logs = %+v", sink.logs)
	}
	if _, ok := sink.logs[0].Attributes["gen_ai.input.messages"]; ok || sink.logs[0].Attributes["gen_ai.request.model"] != "gpt-4o" {
		t.Errorf("log attributes = %v", sink.logs[0].Attributes)
	}
}

// genaiSpanCase is one span sent through both receivers.
type genaiSpanCase struct {
	name     string
	classify map[string]string // what makes the span a GenAI span (kept)
	kept     []string          // non-content keys that must stay
	dropped  []string          // keys that must go
}

// attrs is the case's attributes: classify, kept and dropped keys.
func (c genaiSpanCase) attrs() map[string]string {
	m := map[string]string{}
	for k, v := range c.classify {
		m[k] = v
	}
	for _, k := range c.kept {
		m[k] = "7"
	}
	for _, k := range c.dropped {
		m[k] = "secret prompt text"
	}
	return m
}

// sendSpan sends one span with attrs and events through the OTLP receiver
// (otlp true) or the SDK one and returns the stored span.
func sendSpan(t *testing.T, otlp bool, attrs map[string]string, events map[string]map[string]string) pipeline.SpanRow {
	t.Helper()
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	if otlp {
		var kvs []*commonpb.KeyValue
		for k, v := range attrs {
			kvs = append(kvs, str(k, v))
		}
		var evs []*tracepb.Span_Event
		for name, ea := range events {
			ev := &tracepb.Span_Event{Name: name, TimeUnixNano: startNs}
			for k, v := range ea {
				ev.Attributes = append(ev.Attributes, str(k, v))
			}
			evs = append(evs, ev)
		}
		span := &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "op", Kind: tracepb.Span_SPAN_KIND_INTERNAL,
			StartTimeUnixNano: startNs, EndTimeUnixNano: startNs + 25_000_000, Attributes: kvs, Events: evs}
		req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{
			{Resource: resource("storefront"), ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{span}}}},
		}}
		if rec := otlpPost(t, h, "/otlp/v1/traces", req); rec.Code != http.StatusOK || len(sink.spans) != 1 {
			t.Fatalf("otlp: code = %d, spans = %d", rec.Code, len(sink.spans))
		}
		return sink.spans[0]
	}
	type ev struct {
		Name       string            `json:"name"`
		Attributes map[string]string `json:"attributes"`
	}
	var evs []ev
	for name, ea := range events {
		evs = append(evs, ev{name, ea})
	}
	b, err := json.Marshal(map[string]any{"spans": []map[string]any{{
		"app_id": "storefront", "timestamp": "2026-10-22T11:00:00Z", "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
		"span_id": "00f067aa0ba902b7", "name": "op", "attributes": attrs, "events": evs,
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if rec := post(t, h, "/v1/traces", string(b), nil); rec.Code != http.StatusOK || len(sink.spans) != 1 {
		t.Fatalf("sdk: code = %d %s, spans = %d", rec.Code, rec.Body, len(sink.spans))
	}
	return sink.spans[0]
}

// receivers runs f for the OTLP and the SDK span receivers.
func receivers(t *testing.T, f func(t *testing.T, otlp bool)) {
	t.Run("otlp", func(t *testing.T) { f(t, true) })
	t.Run("sdk", func(t *testing.T) { f(t, false) })
}

// A span any GenAI convention classifies (LLM, agent, chain/workflow, tool,
// retriever, reranker, embedding) keeps only the allowlist: model, provider,
// kind, usage, ids, names, finish reasons, error type, timings, streaming,
// service tier, the normaliser's tags and infrastructure keys. Anything else
// goes, whatever its name, so an unknown or renamed content key never stays.
// Its events go too, except exceptions, which keep exception.type only.
func TestGenaiSpansKeepOnlyAllowlist(t *testing.T) {
	infra := []string{"http.route", "server.address", "url.path", "service.name", "code.function", "thread.id", "db.system", "rpc.method", "net.peer.name"}
	cases := []genaiSpanCase{
		{name: "otel gen_ai chat", classify: map[string]string{"gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai"},
			kept: []string{"gen_ai.request.model", "gen_ai.response.model", "gen_ai.response.id", "gen_ai.usage.input_tokens",
				"gen_ai.usage.output_tokens", "gen_ai.usage.cache_read.input_tokens", "gen_ai.response.finish_reasons",
				"gen_ai.conversation.id", "gen_ai.openai.response.service_tier", "gen_ai.request.stream", "error.type"},
			dropped: []string{"app.user_question", "gen_ai.request.stop_sequences", "gen_ai.agent.description", "logfire.msg"}},
		{name: "otel gen_ai tool (Pydantic AI v3, Mastra)", classify: map[string]string{"gen_ai.operation.name": "execute_tool"},
			kept:    []string{"gen_ai.tool.name", "gen_ai.tool.call.id", "gen_ai.agent.name"},
			dropped: []string{"gen_ai.tool.description", "tool.parameters", "pydantic_ai.tool.retry.cause"}},
		{name: "otel gen_ai agent", classify: map[string]string{"gen_ai.operation.name": "invoke_agent"},
			kept: []string{"gen_ai.agent.name", "gen_ai.agent.id"}, dropped: []string{"agent_input", "gen_ai.workflow.input"}},
		{name: "openinference LLM", classify: map[string]string{"openinference.span.kind": "LLM"},
			kept:    []string{"llm.model_name", "llm.provider", "llm.system", "llm.token_count.prompt", "llm.token_count.completion", "session.id"},
			dropped: []string{"llm.invocation_parameters", "metadata", "tag.tags"}},
		{name: "openinference retriever", classify: map[string]string{"openinference.span.kind": "RETRIEVER"},
			dropped: []string{"retrieval.query", "input.mime_type.note", "document.text"}},
		{name: "openinference reranker", classify: map[string]string{"openinference.span.kind": "RERANKER"},
			kept: []string{"reranker.model_name", "reranker.top_k"}, dropped: []string{"reranker.instruction"}},
		{name: "openinference embedding", classify: map[string]string{"openinference.span.kind": "EMBEDDING"},
			kept: []string{"embedding.model_name"}, dropped: []string{"embedding.invocation_parameters"}},
		{name: "openinference tool", classify: map[string]string{"openinference.span.kind": "TOOL"},
			kept: []string{"tool.name", "tool.id"}, dropped: []string{"tool.description", "tool.json_schema"}},
		{name: "openllmetry workflow", classify: map[string]string{"traceloop.span.kind": "workflow"},
			kept:    []string{"traceloop.entity.name", "traceloop.workflow.name"},
			dropped: []string{"traceloop.association.properties.question", "traceloop.prompt.template_variables.q"}},
		{name: "vercel tool call", classify: map[string]string{"ai.operationId": "ai.toolCall"},
			kept: []string{"ai.toolCall.name", "ai.toolCall.id"}, dropped: []string{"ai.toolCall.input", "ai.toolCall.output"}},
		{name: "vercel generation", classify: map[string]string{"ai.operationId": "ai.generateText.doGenerate"},
			kept:    []string{"ai.model.id", "ai.model.provider", "ai.usage.promptTokens", "ai.response.finishReason", "ai.response.msToFirstChunk"},
			dropped: []string{"ai.response.reasoningText", "ai.settings.runtimeContext.user", "ai.request.headers.authorization"}},
		{name: "spring ai tool", classify: map[string]string{"spring.ai.kind": "tool_call"},
			kept:    []string{"spring.ai.tool.definition.name", "spring.ai.tool.call.id"},
			dropped: []string{"spring.ai.tool.definition.description", "spring.ai.tool.definition.schema"}},
		{name: "spring ai chat client", classify: map[string]string{"spring.ai.kind": "chat_client"},
			kept: []string{"spring.ai.chat.client.conversation.id"}, dropped: []string{"spring.ai.chat.client.structured.output.schema"}},
		{name: "langfuse generation", classify: map[string]string{"langfuse.observation.type": "generation"},
			kept:    []string{"langfuse.observation.model.name", "langfuse.observation.usage_details"},
			dropped: []string{"langfuse.observation.metadata.question", "langfuse.observation.model.parameters", "langfuse.observation.status_message"}},
		{name: "langfuse tool", classify: map[string]string{"langfuse.observation.type": "tool"}, dropped: []string{"langfuse.trace.metadata.q"}},
		{name: "mlflow llm", classify: map[string]string{"mlflow.spanType": `"CHAT_MODEL"`},
			kept: []string{"mlflow.llm.model", "mlflow.llm.provider"}, dropped: []string{"mlflow.spanDescription", "mlflow.chat.tools.0"}},
		{name: "mlflow retriever", classify: map[string]string{"mlflow.spanType": "RETRIEVER"}, dropped: []string{"mlflow.spanFunctionName.args"}},
		{name: "mastra workflow step", classify: map[string]string{"mastra.span.type": "workflow_step"},
			kept: []string{"mastra.workflow_step.step_id"}, dropped: []string{"mastra.workflow_step.entry_description", "mastra.metadata.userId"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			receivers(t, func(t *testing.T, otlp bool) {
				attrs := c.attrs()
				for _, k := range infra {
					attrs[k] = "7"
				}
				events := map[string]map[string]string{
					"exception": {"exception.type": "ValueError", "exception.message": "secret prompt text", "exception.stacktrace": "secret prompt text"},
					"retry":     {"attempt": "2"},
					"log":       {"message": "secret prompt text"},
				}
				row := sendSpan(t, otlp, attrs, events)
				for k := range c.classify {
					if _, ok := row.Attributes[k]; !ok {
						t.Errorf("kind attribute %s dropped", k)
					}
				}
				for _, k := range append(append([]string{}, c.kept...), infra...) {
					if _, ok := row.Attributes[k]; !ok {
						t.Errorf("attribute %s dropped", k)
					}
				}
				for k, v := range row.Attributes {
					if strings.Contains(v, "secret") {
						t.Errorf("attribute %s = %q kept", k, v)
					}
				}
				if len(row.Events) != 1 || row.Events[0].Name != "exception" ||
					len(row.Events[0].Attributes) != 1 || row.Events[0].Attributes["exception.type"] != "ValueError" {
					t.Errorf("events = %+v, want the exception with its type only", row.Events)
				}
			})
		})
	}
}

// A span no convention classifies keeps its attributes and events, but the
// content keys of every framework go, compared without case or surrounding
// space. Each family cites the source or document that names its keys; a
// name that could not be verified says so.
func TestContentBlocklistOnEverySpan(t *testing.T) {
	blocked := []struct {
		keys   []string
		source string
	}{
		// OTel GenAI registry, current and deprecated:
		// https://github.com/open-telemetry/semantic-conventions/tree/main/model/gen-ai
		// (gen_ai.input.messages, gen_ai.output.messages, gen_ai.system_instructions,
		// gen_ai.tool.call.arguments/result, gen_ai.tool.definitions,
		// gen_ai.retrieval.documents, gen_ai.retrieval.query.text,
		// gen_ai.evaluation.explanation; deprecated gen_ai.prompt, gen_ai.completion).
		{[]string{"gen_ai.prompt", "gen_ai.completion", "gen_ai.input.messages", "gen_ai.output.messages",
			"gen_ai.system_instructions", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "gen_ai.tool.definitions",
			"gen_ai.retrieval.documents", "gen_ai.retrieval.query.text", "gen_ai.evaluation.explanation"}, "otel semconv gen-ai registry"},
		// OpenLLMetry legacy indexed prompts: github.com/traceloop/openllmetry
		// packages/opentelemetry-semantic-conventions-ai (LLM_PROMPTS
		// "gen_ai.prompt", LLM_COMPLETIONS "gen_ai.completion",
		// TRACELOOP_ENTITY_INPUT/OUTPUT "traceloop.entity.input/output").
		{[]string{"gen_ai.prompt.0.content", "gen_ai.completion.0.content", "traceloop.entity.input", "traceloop.entity.output"}, "openllmetry semconv-ai"},
		// Pydantic AI, github.com/pydantic/pydantic-ai pydantic_ai_slim:
		// _instrumentation.py InstrumentationConfig.for_version(2)
		// (tool_arguments, tool_response), capabilities/instrumentation.py
		// (final_result, pydantic_ai.all_messages), _instrumentation.py
		// (model_request_parameters: tool definitions), models/decision.py
		// (pydantic_ai.decision.questions/answers/state/route_question),
		// _instrumentation.py (pydantic_ai.tool.deferral.metadata).
		// all_messages_events is the v1 (pydantic-ai < 1.0) agent run name, no
		// longer in main: unverified, blocked by request. The v1 "events"
		// attribute is not blocked on every span (too generic); the allowlist
		// drops it from GenAI spans.
		{[]string{"final_result", "all_messages_events", "tool_arguments", "tool_response", "model_request_parameters",
			"pydantic_ai.all_messages", "pydantic_ai.decision.questions", "pydantic_ai.decision.answers",
			"pydantic_ai.decision.state", "pydantic_ai.decision.route_question", "pydantic_ai.tool.deferral.metadata"}, "pydantic-ai"},
		// Langfuse: github.com/langfuse/langfuse-python langfuse/_client/attributes.py
		// (langfuse.observation.input/output) and
		// https://langfuse.com/integrations/native/opentelemetry (property
		// mapping: langfuse.trace.input/output, deprecated trace I/O).
		{[]string{"langfuse.observation.input", "langfuse.observation.output", "langfuse.trace.input", "langfuse.trace.output"}, "langfuse"},
		// MLflow: github.com/mlflow/mlflow mlflow/tracing/constant.py
		// (SpanAttributeKey INPUTS/OUTPUTS mlflow.spanInputs/spanOutputs,
		// CHAT_TOOLS mlflow.chat.tools; TraceMetadataKey mlflow.traceInputs/traceOutputs).
		{[]string{"mlflow.spanInputs", "mlflow.spanOutputs", "mlflow.traceInputs", "mlflow.traceOutputs", "mlflow.chat.tools"}, "mlflow"},
		// Vercel AI SDK: https://ai-sdk.dev/docs/ai-sdk-core/telemetry (legacy
		// ai.* spans: ai.prompt, ai.prompt.messages, ai.prompt.tools,
		// ai.response.text/object/toolCalls, ai.toolCall.args/result,
		// ai.value(s), ai.embedding(s), ai.schema.*, ai.request.text).
		// ai.response.reasoning and ai.result.text/object/toolCalls (pre-v4
		// names) are no longer documented: unverified, blocked by request.
		{[]string{"ai.prompt", "ai.prompt.messages", "ai.prompt.tools", "ai.response.text", "ai.response.object",
			"ai.response.toolCalls", "ai.response.reasoning", "ai.toolCall.args", "ai.toolCall.result", "ai.value", "ai.values",
			"ai.embedding", "ai.embeddings", "ai.schema", "ai.schema.description", "ai.request.text",
			"ai.result.text", "ai.result.object", "ai.result.toolCalls"}, "vercel ai sdk"},
		// OpenInference: github.com/Arize-ai/openinference
		// python/openinference-semantic-conventions/src/openinference/semconv/trace/__init__.py
		// (SpanAttributes, MessageAttributes, DocumentAttributes,
		// RerankerAttributes, EmbeddingAttributes).
		{[]string{"input.value", "output.value", "llm.input_messages.0.message.content", "llm.output_messages.0.message.content",
			"llm.output_messages.0.message.tool_calls.0.tool_call.function.name", "llm.prompts.0.prompt.text", "llm.choices.0.completion.text",
			"llm.prompt_template.template", "llm.prompt_template.variables", "llm.function_call", "llm.tools.0.tool.json_schema",
			"retrieval.documents.0.document.content", "reranker.query", "reranker.input_documents.0.document.content",
			"reranker.output_documents.0.document.content", "embedding.embeddings.0.embedding.text", "embedding.text",
			"input.documents", "output.documents"}, "openinference semconv"},
		// Spring AI: github.com/spring-projects/spring-ai
		// ToolCallingObservationDocumentation (spring.ai.tool.call.arguments/result),
		// VectorStoreObservationDocumentation (db.vector.query.content,
		// db.vector.query.response.documents).
		{[]string{"spring.ai.tool.call.arguments", "spring.ai.tool.call.result", "db.vector.query.content", "db.vector.query.response.documents"}, "spring-ai"},
		// Mastra: github.com/mastra-ai/mastra
		// observability/otel-exporter/src/gen-ai-semantics.ts
		// (mastra.<span type>.input/output, mastra.input/output), and the 0.x
		// decorator (@mastra/core@0.10.0 telemetry/telemetry.decorators.ts:
		// `${spanName}.argument.${index}`, `${spanName}.result`, spanName
		// "<class prefix>.<method>"; prefix "agent" verified in agent/index.ts,
		// "llm" assumed).
		{[]string{"mastra.workflow_step.input", "mastra.agent_run.output", "mastra.input", "mastra.output",
			"agent.generate.argument.0", "agent.stream.argument.1", "agent.generate.result", "llm.__text.result"}, "mastra"},
		// Case and space variants.
		{[]string{" GEN_AI.PROMPT ", "Input.Value", "LLM.Input_Messages.0.message.content", " ai.Response.Text"}, "variants"},
	}
	// Near misses that are not content.
	kept := []string{"gen_ai.prompt_tokens", "gen_ai.prompt.name", "input.mime_type", "output.mime_type", "gen_ai.request.model",
		"mastra.workflow_conditional_eval.result", "db.result", "llm.token_count.prompt", "http.route", "agent.name"}
	receivers(t, func(t *testing.T, otlp bool) {
		for _, b := range blocked {
			attrs := map[string]string{}
			for _, k := range b.keys {
				attrs[k] = "secret prompt text"
			}
			for _, k := range kept {
				attrs[k] = "7"
			}
			row := sendSpan(t, otlp, attrs, map[string]map[string]string{"retry": {"attempt": "2", "Input.Value": "secret"}})
			for k, v := range row.Attributes {
				if strings.Contains(v, "secret") {
					t.Errorf("%s: attribute %q kept", b.source, k)
				}
			}
			for _, k := range kept {
				if _, ok := row.Attributes[k]; !ok {
					t.Errorf("%s: attribute %s dropped", b.source, k)
				}
			}
			if len(row.Events) != 1 || row.Events[0].Attributes["attempt"] != "2" || len(row.Events[0].Attributes) != 1 {
				t.Errorf("%s: events = %+v", b.source, row.Events)
			}
		}
	})
}

// Event names compare without case or surrounding space.
func TestContentEventNameVariants(t *testing.T) {
	receivers(t, func(t *testing.T, otlp bool) {
		row := sendSpan(t, otlp, map[string]string{"http.route": "/x"}, map[string]map[string]string{
			" GEN_AI.User.Message ": {"content": "secret"}, "Gen_AI.Choice": {"message": "secret"}, "retry": {"attempt": "2"},
		})
		if len(row.Events) != 1 || row.Events[0].Name != "retry" {
			t.Errorf("events = %+v", row.Events)
		}
	})
}

// Log records of GenAI instrumentation scopes (prompt and completion events
// by design) are dropped whole; other bodies have emails and keys redacted.
func TestOTLPLogsGenaiScopesAndSecrets(t *testing.T) {
	sink := &fakeSink{}
	h := newEdge(t, fakeVerifier{}, sink)
	body := func(s string) *commonpb.AnyValue {
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: s}}
	}
	rec := func(msg string) []*logspb.LogRecord {
		return []*logspb.LogRecord{{TimeUnixNano: startNs, Body: body(msg), Attributes: []*commonpb.KeyValue{str("note", msg)}}}
	}
	scope := func(name string, recs []*logspb.LogRecord) *logspb.ScopeLogs {
		return &logspb.ScopeLogs{Scope: &commonpb.InstrumentationScope{Name: name}, LogRecords: recs}
	}
	// Scope names are the instrumentations' logger names, the module's
	// __name__: opentelemetry-python-contrib instrumentation-genai
	// (openai_v2, vertexai, openai_agents) and botocore's extensions
	// (opentelemetry.instrumentation.botocore.<service>, registry.py
	// get_instrumentation_name), OpenLLMetry packages
	// (opentelemetry.instrumentation.<provider>[.v1]), OpenInference
	// (openinference.instrumentation.<framework>), Pydantic AI
	// ("pydantic-ai") and Langfuse ("langfuse-sdk", constants.py).
	genai := []string{
		"opentelemetry.instrumentation.openai_v2", "opentelemetry.instrumentation.openai.v1",
		"opentelemetry.instrumentation.openai_agents", "opentelemetry.instrumentation.anthropic",
		"opentelemetry.instrumentation.google_genai", "opentelemetry.instrumentation.google_generativeai",
		"opentelemetry.instrumentation.vertexai", "opentelemetry.instrumentation.botocore.bedrock-runtime",
		"opentelemetry.instrumentation.bedrock", "opentelemetry.instrumentation.langchain",
		"opentelemetry.instrumentation.llamaindex", "openinference.instrumentation.langchain",
		" OpenInference.Instrumentation.OpenAI ", "pydantic-ai", "langfuse-sdk",
	}
	var scopes []*logspb.ScopeLogs
	for _, s := range genai {
		scopes = append(scopes, scope(s, rec("secret prompt text")))
	}
	scopes = append(scopes,
		scope("opentelemetry.instrumentation.botocore", rec("s3 put done")),
		scope("opentelemetry.instrumentation.openaiish", rec("not genai")),
		scope("app", rec("signup alice@example.com with key sk-abcdefghijklmnop1234 ok")))
	req := &collogs.ExportLogsServiceRequest{ResourceLogs: []*logspb.ResourceLogs{{Resource: resource("storefront"), ScopeLogs: scopes}}}
	if rec := otlpPost(t, h, "/otlp/v1/logs", req); rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	got := map[string]string{}
	for _, l := range sink.logs {
		got[l.LoggerName] = l.Message
	}
	if len(sink.logs) != 3 {
		t.Fatalf("logs = %v, want the botocore, openaiish and app records only", got)
	}
	if got["opentelemetry.instrumentation.botocore"] != "s3 put done" || got["opentelemetry.instrumentation.openaiish"] != "not genai" {
		t.Errorf("logs = %v", got)
	}
	if m := got["app"]; strings.Contains(m, "alice@") || strings.Contains(m, "sk-abc") || !strings.Contains(m, "[redacted]") {
		t.Errorf("app body = %q, want emails and keys redacted", m)
	}
}

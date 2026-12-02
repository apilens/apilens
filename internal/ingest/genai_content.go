package ingest

import (
	"encoding/json"
	"strconv"
	"strings"

	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"

	"github.com/apilens/apilens/internal/pipeline"
)

// Prompt and completion text never reaches spans or logs (plan P8, spec D9):
// content is stored only through the content channel (POST /v1/llm-calls
// `content`), under the project and org switches, its own retention and the
// ai.content.read permission. Spans and logs are kept for the span retention
// and readable by every viewer and read key, so the receivers keep GenAI
// content out whatever the switches say, in three layers:
//
//  1. Allowlist (structural). A span the GenAI normaliser classifies
//     (genai.go: a generation, agent, tool or structure span of any
//     convention it knows), or a Langfuse, MLflow or Mastra span, keeps only
//     the attributes that describe the call without its text (genaiAllowed):
//     model, provider, kind, usage, ids, names, finish reasons, error type,
//     timings, streaming, service tier, the normaliser's apilens.ai.* tags
//     and infrastructure keys. Its events go, except exceptions, which keep
//     exception.type only. A content key a framework adds or renames
//     tomorrow is dropped from those spans without a change here.
//  2. Blocklist, on every span, span event and OTLP log record: the content
//     keys of the conventions (isLlmContentKey), compared without case or
//     surrounding space, and the GenAI message and choice events.
//  3. Logs: records of GenAI instrumentation scopes are dropped whole (they
//     emit prompt and completion events by design; their usage is on the
//     spans); every other OTLP log body has emails and API keys redacted.
//
// The normaliser reads the span's raw attributes before any of this, so it
// composes: it copies only the keys it maps, and these filters run on what
// is stored.

// llmContentKeyPrefixes name content attributes: a key equal to one, or
// under it ("gen_ai.prompt.0.content"). Lower case; compared to the key
// lowered and trimmed. Sources are cited in genai_content_test.go
// (TestContentBlocklistOnEverySpan).
var llmContentKeyPrefixes = []string{
	// OTel GenAI semantic conventions (current and deprecated) and
	// OpenLLMetry's legacy indexed gen_ai.prompt.N / gen_ai.completion.N.
	"gen_ai.prompt", "gen_ai.completion", "gen_ai.input.messages", "gen_ai.output.messages",
	"gen_ai.system_instructions", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result",
	"gen_ai.tool.definitions", "gen_ai.content", "gen_ai.retrieval.documents", "gen_ai.retrieval.query.text",
	"gen_ai.evaluation.explanation",
	// OpenInference.
	"llm.input_messages", "llm.output_messages", "llm.prompts", "llm.choices", "llm.prompt_template.template",
	"llm.prompt_template.variables", "llm.function_call", "llm.tools", "input.value", "output.value",
	"input.documents", "output.documents", "retrieval.documents", "reranker.query", "reranker.input_documents",
	"reranker.output_documents", "embedding.embeddings", "embedding.text",
	// Vercel AI SDK (ai.result.* are the pre-v4 names).
	"ai.prompt", "ai.response.text", "ai.response.object", "ai.response.toolcalls", "ai.response.reasoning",
	"ai.toolcall.args", "ai.toolcall.result", "ai.result.text", "ai.result.object", "ai.result.toolcalls",
	"ai.value", "ai.values", "ai.embedding", "ai.embeddings", "ai.schema", "ai.request.text",
	// Traceloop (OpenLLMetry) workflow I/O.
	"traceloop.entity.input", "traceloop.entity.output",
	// Pydantic AI.
	"pydantic_ai.all_messages", "pydantic_ai.decision.questions", "pydantic_ai.decision.answers",
	"pydantic_ai.decision.state", "pydantic_ai.decision.route_question", "pydantic_ai.decision.route_questions",
	"pydantic_ai.tool.deferral.metadata",
	// Langfuse.
	"langfuse.observation.input", "langfuse.observation.output", "langfuse.trace.input", "langfuse.trace.output",
	// MLflow.
	"mlflow.spaninputs", "mlflow.spanoutputs", "mlflow.traceinputs", "mlflow.traceoutputs", "mlflow.chat.tools",
	// Spring AI (tool calls, vector store queries).
	"spring.ai.tool.call.arguments", "spring.ai.tool.call.result", "db.vector.query.content",
	"db.vector.query.response.documents",
	// Mastra (otel-exporter).
	"mastra.input", "mastra.output",
}

// llmContentKeys are plain content keys Pydantic AI sets (instrumentation
// version 2, and all_messages_events of version 1).
var llmContentKeys = map[string]bool{
	"final_result": true, "all_messages_events": true, "tool_arguments": true, "tool_response": true,
	"model_request_parameters": true,
}

// llmContentKeyExceptions are keys under a content prefix that are names,
// not content.
var llmContentKeyExceptions = map[string]bool{"gen_ai.prompt.name": true}

// mastraLegacyScopes are the class prefixes of Mastra's 0.x telemetry
// decorator, whose spans carry <prefix>.<method>.result ("agent" verified in
// @mastra/core@0.10.0 agent/index.ts, "llm" assumed for MastraLLM).
var mastraLegacyScopes = map[string]bool{"agent": true, "llm": true}

// normKey is a key as the lists compare it.
func normKey(key string) string { return strings.ToLower(strings.TrimSpace(key)) }

// isLlmContentKey reports whether an attribute key carries prompt or
// completion content, whatever its case and surrounding space.
func isLlmContentKey(key string) bool {
	k := normKey(key)
	if llmContentKeyExceptions[k] {
		return false
	}
	if llmContentKeys[k] {
		return true
	}
	for _, p := range llmContentKeyPrefixes {
		if k == p || (strings.HasPrefix(k, p) && k[len(p)] == '.') {
			return true
		}
	}
	return isMastraContentKey(k)
}

// isMastraContentKey matches Mastra's span I/O: mastra.<span type>.input and
// .output (otel-exporter), and the 0.x decorator's <prefix>.<method>.argument.<n>
// and <prefix>.<method>.result.
func isMastraContentKey(k string) bool {
	parts := strings.Split(k, ".")
	if len(parts) == 3 && parts[0] == "mastra" && (parts[2] == "input" || parts[2] == "output") {
		return true
	}
	for i := 1; i+1 < len(parts); i++ {
		if parts[i] == "argument" {
			if _, err := strconv.Atoi(parts[i+1]); err == nil {
				return true
			}
		}
	}
	return len(parts) == 3 && parts[2] == "result" && mastraLegacyScopes[parts[0]]
}

// isLlmContentEvent reports whether a span event or an event log record
// carries a message or a choice (gen_ai.user.message, gen_ai.choice, ...).
func isLlmContentEvent(name string) bool {
	name = normKey(name)
	if !strings.HasPrefix(name, "gen_ai.") {
		return false
	}
	switch name {
	case "gen_ai.choice", "gen_ai.content.prompt", "gen_ai.content.completion", "gen_ai.client.inference.operation.details":
		return true
	}
	return strings.HasSuffix(name, ".message")
}

// isLlmContentLog reports whether an OTLP log record is a GenAI content event
// (the conventions emit messages and choices as event log records).
func isLlmContentLog(lr *logspb.LogRecord) bool {
	if isLlmContentEvent(lr.GetEventName()) {
		return true
	}
	for _, kv := range lr.GetAttributes() {
		if normKey(kv.GetKey()) == "event.name" && isLlmContentEvent(kv.GetValue().GetStringValue()) {
			return true
		}
	}
	return false
}

// genaiLogScopes are the instrumentation scopes (logger names, the module's
// __name__) of GenAI instrumentations: their log records are prompt and
// completion events. Matched on the scope lowered and trimmed, equal or
// followed by '.', '_' or '-' (openai_v2, openai.v1, botocore.bedrock-runtime).
var genaiLogScopes = []string{
	// opentelemetry-python-contrib instrumentation-genai and OpenLLMetry.
	"opentelemetry.instrumentation.openai", "opentelemetry.instrumentation.anthropic",
	"opentelemetry.instrumentation.google_genai", "opentelemetry.instrumentation.google_generativeai",
	"opentelemetry.instrumentation.vertexai", "opentelemetry.instrumentation.bedrock",
	"opentelemetry.instrumentation.botocore.bedrock", "opentelemetry.instrumentation.langchain",
	"opentelemetry.instrumentation.llamaindex", "opentelemetry.instrumentation.cohere",
	"opentelemetry.instrumentation.groq", "opentelemetry.instrumentation.mistralai",
	"opentelemetry.instrumentation.ollama", "opentelemetry.instrumentation.together",
	"opentelemetry.instrumentation.alephalpha", "opentelemetry.instrumentation.replicate",
	"opentelemetry.instrumentation.watsonx", "opentelemetry.instrumentation.writer",
	"opentelemetry.instrumentation.sagemaker", "opentelemetry.instrumentation.transformers",
	"opentelemetry.instrumentation.crewai", "opentelemetry.instrumentation.haystack",
	"opentelemetry.instrumentation.agno", "opentelemetry.instrumentation.litellm",
	"opentelemetry.instrumentation.voyageai", "opentelemetry.instrumentation.mcp",
	// OpenInference, Pydantic AI, Langfuse.
	"openinference.instrumentation", "pydantic-ai", "langfuse-sdk",
}

// isGenaiLogScope reports whether an instrumentation scope is a GenAI one.
func isGenaiLogScope(scope string) bool {
	s := normKey(scope)
	for _, p := range genaiLogScopes {
		if s == p {
			return true
		}
		if strings.HasPrefix(s, p) {
			switch s[len(p)] {
			case '.', '_', '-':
				return true
			}
		}
	}
	return false
}

// dropGenaiLog reports whether an OTLP log record is kept out of the logs: a
// GenAI content event, or any record of a GenAI instrumentation scope.
// Records are dropped whole rather than kept empty: the body and attributes
// of these records are the content, and the call itself is on its span.
func dropGenaiLog(scope string, lr *logspb.LogRecord) bool {
	return isGenaiLogScope(scope) || isLlmContentLog(lr)
}

// redactLogBody replaces the emails and API keys of a log body with
// [redacted] (llm_content.go's pattern, before the body is capped so a cut
// cannot hide a key) and reports whether it did.
func redactLogBody(row *pipeline.LogRow) bool {
	m := redactSecrets(row.Message)
	if m == row.Message {
		return false
	}
	row.Message = m
	return true
}

// withoutLlmContent is in without its content keys (a copy only when one is there).
func withoutLlmContent(in map[string]json.RawMessage) map[string]json.RawMessage {
	for k := range in {
		if isLlmContentKey(k) {
			out := make(map[string]json.RawMessage, len(in))
			for k, v := range in {
				if !isLlmContentKey(k) {
					out[k] = v
				}
			}
			return out
		}
	}
	return in
}

// genaiAllowedKeys are the attributes a classified GenAI span keeps (lower
// case), besides genaiAllowedPrefixes and token counts.
var genaiAllowedKeys = func() map[string]bool {
	m := map[string]bool{}
	for _, k := range []string{
		// OTel GenAI (Pydantic AI, Spring AI, Mastra, Vercel v7, LangChain4j...).
		"gen_ai.operation.name", "gen_ai.provider.name", "gen_ai.system", "gen_ai.request.model", "gen_ai.response.model",
		"gen_ai.response.id", "gen_ai.response.finish_reasons", "gen_ai.conversation.id", "gen_ai.agent.name",
		"gen_ai.agent.id", "gen_ai.agent.version", "gen_ai.agent.call.id", "gen_ai.tool.name", "gen_ai.tool.call.id",
		"gen_ai.tool.type", "gen_ai.output.type", "gen_ai.request.stream", "gen_ai.request.max_tokens",
		"gen_ai.request.temperature", "gen_ai.request.top_p", "gen_ai.request.top_k", "gen_ai.request.seed",
		"gen_ai.request.frequency_penalty", "gen_ai.request.presence_penalty", "gen_ai.request.choice.count",
		"gen_ai.openai.request.service_tier", "gen_ai.openai.response.service_tier",
		"gen_ai.openai.response.system_fingerprint", "gen_ai.response.time_to_first_chunk",
		"gen_ai.client.operation.time_to_first_chunk", "gen_ai.workflow.name", "gen_ai.data_source.id",
		"gen_ai.embeddings.dimension.count", "gen_ai.prompt.name", "gen_ai.token.type",
		"error.type", "exception.type", "db.system", "db.system.name", "otel.status_code", "operation.name",
		"session.id", "agent_name", "model_name",
		// OpenInference.
		"openinference.span.kind", "llm.model_name", "llm.provider", "llm.system", "llm.request.model_name",
		"llm.response.model_name", "llm.finish_reason", "embedding.model_name", "reranker.model_name", "reranker.top_k",
		"tool.name", "tool.id", "agent.name", "graph.node.id", "graph.node.name", "graph.node.parent_id",
		// OpenLLMetry.
		"traceloop.span.kind", "traceloop.entity.name", "traceloop.workflow.name", "llm.request.type",
		"llm.request.model", "llm.response.model", "llm.response.finish_reason", "llm.is_streaming", "crewai.agent.role",
		// Spring AI.
		"spring.ai.kind", "spring.ai.tool.definition.name", "spring.ai.tool.call.id", "spring.ai.tool.type",
		"spring.ai.chat.client.conversation.id", "spring.ai.chat.client.tool.names", "spring.ai.model.request.tool.names",
		"spring.ai.chat.client.stream",
		// Vercel AI SDK.
		"ai.operationid", "ai.model.id", "ai.model.provider", "ai.response.model", "ai.response.id",
		"ai.response.finishreason", "ai.response.mstofirstchunk", "ai.response.mstofinish",
		"ai.response.avgcompletiontokenspersecond", "ai.response.avgoutputtokenspersecond", "ai.response.timestamp",
		"ai.toolcall.name", "ai.toolcall.id", "ai.telemetry.functionid", "ai.settings.maxretries",
		"ai.settings.maxoutputtokens",
		// Langfuse.
		"langfuse.observation.type", "langfuse.observation.model.name", "langfuse.observation.level",
		"langfuse.observation.usage_details", "langfuse.observation.cost_details",
		"langfuse.observation.completion_start_time", "langfuse.observation.prompt.name",
		"langfuse.observation.prompt.version", "langfuse.trace.name", "langfuse.environment", "langfuse.release",
		"langfuse.version",
		// MLflow.
		"mlflow.spantype", "mlflow.llm.model", "mlflow.llm.provider", "mlflow.chat.tokenusage", "mlflow.llm.cost",
		"mlflow.traceRequestId",
		// Mastra.
		"mastra.span.type", "mastra.traceid", "mastra.spanid",
	} {
		m[strings.ToLower(k)] = true
	}
	return m
}()

// genaiAllowedPrefixes are usage and infrastructure families a classified
// span keeps, and the normaliser's own tags.
var genaiAllowedPrefixes = []string{
	"apilens.", "gen_ai.usage.", "gen_ai.aggregated_usage.", "llm.token_count.", "llm.usage.", "llm.cost.", "ai.usage.",
	"http.", "url.", "server.", "net.", "network.", "rpc.", "service.", "code.", "thread.",
}

// mastraAllowedFields are the last segment of Mastra's mastra.<span type>.*
// attributes that are counts, ids and states, not content.
var mastraAllowedFields = map[string]bool{
	"step_id": true, "step_index": true, "status": true, "iteration": true, "total_iterations": true, "loop_type": true,
	"max_steps": true, "is_continued": true, "branch_count": true, "concurrency": true, "duration_ms": true,
	"sleep_type": true, "timeout_ms": true, "wait_duration_ms": true, "input_count": true, "dimensions": true,
	"mode": true, "server_name": true, "server_version": true, "client_name": true, "client_version": true,
	"condition_count": true, "condition_index": true, "event_received": true, "entry_id": true,
}

// genaiAllowed reports whether a classified span keeps the attribute.
func genaiAllowed(key, value string) bool {
	k := normKey(key)
	if isLlmContentKey(k) {
		return false
	}
	if genaiAllowedKeys[k] {
		return true
	}
	for _, p := range genaiAllowedPrefixes {
		if strings.HasPrefix(k, p) {
			return true
		}
	}
	if rest, ok := strings.CutPrefix(k, "mastra."); ok {
		if parts := strings.Split(rest, "."); len(parts) == 2 && mastraAllowedFields[parts[1]] {
			return true
		}
	}
	// Token counts under other names (gen_ai.usage.prompt_tokens' legacy
	// siblings): kept when the value is a number.
	if strings.HasSuffix(k, "tokens") {
		_, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
		return err == nil
	}
	return false
}

// genaiKindKeys are span kinds of conventions the normaliser does not
// classify (Langfuse, MLflow, Mastra): a span with one is a GenAI span too.
var genaiKindKeys = map[string]map[string]bool{
	// langfuse-python langfuse/_client/constants.py ObservationType* ("span"
	// and "event" are generic and not classified; their I/O keys are
	// blocklisted).
	"langfuse.observation.type": {"generation": true, "embedding": true, "agent": true, "tool": true, "chain": true,
		"retriever": true, "evaluator": true, "guardrail": true},
	// mlflow/entities/span.py SpanType (all but UNKNOWN).
	"mlflow.spantype": {"llm": true, "chat_model": true, "agent": true, "tool": true, "chain": true, "retriever": true,
		"reranker": true, "embedding": true, "parser": true, "memory": true, "workflow": true, "task": true,
		"guardrail": true, "evaluator": true},
	// mastra.span.type: any value (it is set on every Mastra AI span).
	"mastra.span.type": nil,
}

// genaiKindSpan reports whether stored attributes carry a GenAI span kind of
// a convention the normaliser does not read.
func genaiKindSpan(attrs map[string]string) bool {
	for k, v := range attrs {
		kinds, ok := genaiKindKeys[normKey(k)]
		if !ok {
			continue
		}
		v = strings.ToLower(strings.Trim(strings.TrimSpace(v), `"`)) // MLflow stores JSON strings
		if v != "" && (kinds == nil || kinds[v]) {
			return true
		}
	}
	return false
}

// restrictGenaiSpans applies the allowlist to the stored spans the normaliser
// classified (roles, index for index with rows; nil when it found no GenAI
// attribute) and to Langfuse, MLflow and Mastra spans (their kind read from
// the raw attributes, before the cap), and reports which it restricted.
func restrictGenaiSpans(rows []pipeline.SpanRow, roles []genaiRole, spans []genaiSpan) []bool {
	classified := make([]bool, len(rows))
	for i := range rows {
		if (i < len(roles) && roles[i] != genaiNone) || (i < len(spans) && spans[i].kind) || genaiKindSpan(rows[i].Attributes) {
			restrictGenaiSpan(&rows[i])
			classified[i] = true
		}
	}
	return classified
}

// genaiKindOTLP reports whether raw OTLP attributes carry a Langfuse, MLflow
// or Mastra kind key, read before any cap.
func genaiKindOTLP(kvs []*commonpb.KeyValue) bool {
	m := map[string]string{}
	for _, kv := range kvs {
		if _, ok := genaiKindKeys[normKey(kv.GetKey())]; ok {
			m[kv.GetKey()] = anyString(kv.GetValue())
		}
	}
	return len(m) > 0 && genaiKindSpan(m)
}

// genaiKindJSON is genaiKindOTLP for the SDK receiver's raw attributes.
func genaiKindJSON(in map[string]json.RawMessage) bool {
	m := map[string]string{}
	for k, raw := range in {
		if _, ok := genaiKindKeys[normKey(k)]; ok {
			m[k] = rawToString(raw)
		}
	}
	return len(m) > 0 && genaiKindSpan(m)
}

// redactExceptionLog redacts emails and keys in a derived exception log's
// message and stack trace (every span), and on a classified GenAI span keeps
// only the exception type: frameworks put prompts and replies in exception
// messages and stack traces.
func redactExceptionLog(l *pipeline.LogRow, classified bool) {
	if classified {
		typ := strings.TrimSpace(l.Attributes["exception.type"])
		l.Message, l.Payload = typ, ""
		if typ == "" {
			l.Message = "exception"
		}
		l.Attributes = nil
		if typ != "" {
			l.Attributes = map[string]string{"exception.type": typ}
		}
		return
	}
	l.Message, l.Payload = redactSecrets(l.Message), redactSecrets(l.Payload)
	for k, v := range l.Attributes {
		l.Attributes[k] = redactSecrets(v)
	}
}

// restrictGenaiSpan keeps the allowed attributes of a GenAI span and its
// exception events, each with exception.type only; its status message goes
// too (frameworks set it to the exception text), its status stays.
func restrictGenaiSpan(row *pipeline.SpanRow) {
	row.StatusMessage = ""
	for k, v := range row.Attributes {
		if !genaiAllowed(k, v) {
			delete(row.Attributes, k)
		}
	}
	events := row.Events[:0]
	for _, ev := range row.Events {
		if normKey(ev.Name) != "exception" {
			continue
		}
		var attrs map[string]string
		if t, ok := ev.Attributes["exception.type"]; ok {
			attrs = map[string]string{"exception.type": t}
		}
		ev.Attributes = attrs
		events = append(events, ev)
	}
	if len(events) == 0 {
		events = nil
	}
	row.Events = events
}

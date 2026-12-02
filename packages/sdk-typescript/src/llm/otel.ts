/**
 * OpenTelemetry bridge for LLM calls (ADR 0011, plan P7.5).
 *
 * Frameworks such as the Vercel AI SDK, Mastra, LangChain.js and the OpenAI
 * Agents SDK describe their model calls as OpenTelemetry spans (`gen_ai.*`,
 * OpenInference `llm.*`, Vercel `ai.*`). Add `ApiLensGenAiSpanProcessor` to
 * the app's tracer provider and every *generation* span becomes an LLM call
 * record held on the request it ran in, so it is stamped with the request's
 * endpoint and consumer in-process, like the calls read on `fetch`: no extra
 * OTLP export, no reconcile.
 *
 * ```ts
 * const provider = new NodeTracerProvider({
 *   spanProcessors: [new ApiLensGenAiSpanProcessor()],
 * });
 * ```
 *
 * Agent, chain, workflow and tool spans are structure, not calls: only leaf
 * generation spans carry tokens, so usage rolled up onto an agent span is
 * never counted twice. Agent names are kept on the calls under them. A call
 * the client patch or `fetch` hook also captured is sent once, in either
 * order and even after the request was recorded (see `dispatch`). The mapping is the one ingest applies to
 * OTLP spans (`internal/ingest/genai.go`).
 *
 * `@opentelemetry/*` is not a dependency: the processor is typed
 * structurally, so it plugs into any 1.x or 2.x SDK.
 */

import type { ApiLensLlmCallRecord } from "../types.js";
import { captureOrigin, dispatch } from "./context.js";

/** `[seconds, nanoseconds]`, as OpenTelemetry keeps times. */
type HrTime = [number, number];

type AttributeValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean | null | undefined>;

/** The part of an OpenTelemetry `ReadableSpan` the bridge reads. */
export type GenAiReadableSpan = {
  name?: string;
  attributes?: Record<string, AttributeValue | undefined>;
  startTime?: HrTime;
  duration?: HrTime;
  status?: { code?: number; message?: string };
  spanContext?: () => { traceId?: string; spanId?: string };
  /** SDK 1.x. */
  parentSpanId?: string;
  /** SDK 2.x. */
  parentSpanContext?: { spanId?: string };
};

const STATUS_ERROR = 2;
/** Agent span ids remembered for their children (bounded). */
const MAX_AGENT_SPANS = 1000;

const GENERATION_OPS: Record<string, string> = {
  chat: "chat",
  text_completion: "text_completion",
  generate_content: "generate_content",
  embeddings: "embeddings",
  responses: "responses",
};

const VERCEL_GENERATIONS: Record<string, string> = {
  "ai.generateText.doGenerate": "chat",
  "ai.streamText.doStream": "chat",
  "ai.generateObject.doGenerate": "chat",
  "ai.streamObject.doStream": "chat",
  "ai.embed.doEmbed": "embeddings",
  "ai.embedMany.doEmbed": "embeddings",
};

const VERCEL_STRUCTURE = new Set([
  "ai.generateText",
  "ai.streamText",
  "ai.generateObject",
  "ai.streamObject",
  "ai.embed",
  "ai.embedMany",
]);

const OPENINFERENCE_STRUCTURE = new Set([
  "CHAIN",
  "RETRIEVER",
  "RERANKER",
  "GUARDRAIL",
  "EVALUATOR",
]);

const PROVIDERS: Record<string, string> = {
  "aws.bedrock": "bedrock",
  "amazon-bedrock": "bedrock",
  "azure.ai.openai": "azure",
  "az.ai.openai": "azure",
  "azure.ai.inference": "azure",
  "azure-openai": "azure",
  "gcp.gemini": "gemini",
  "gcp.gen_ai": "gemini",
  google: "gemini",
  "google.generative-ai": "gemini",
  "gcp.vertex_ai": "vertex_ai",
  "google.vertex": "vertex_ai",
  mistral_ai: "mistral",
  x_ai: "xai",
};

const TOKENS = {
  in: [
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.prompt_tokens",
    "llm.usage.prompt_tokens",
    "llm.token_count.prompt",
    "ai.usage.inputTokens",
    "ai.usage.promptTokens",
  ],
  out: [
    "gen_ai.usage.output_tokens",
    "gen_ai.usage.completion_tokens",
    "llm.usage.completion_tokens",
    "llm.token_count.completion",
    "ai.usage.outputTokens",
    "ai.usage.completionTokens",
  ],
  cacheRead: [
    "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.cache_read_input_tokens",
    "llm.token_count.prompt_details.cache_read",
    "ai.usage.cachedInputTokens",
  ],
  cacheWrite: [
    "gen_ai.usage.cache_creation.input_tokens",
    "gen_ai.usage.cache_creation_input_tokens",
    "llm.token_count.prompt_details.cache_write",
  ],
  reasoning: [
    "gen_ai.usage.reasoning.output_tokens",
    "gen_ai.usage.reasoning_tokens",
    "llm.usage.reasoning_tokens",
    "llm.token_count.completion_details.reasoning",
    "ai.usage.reasoningTokens",
  ],
  audioIn: ["llm.token_count.prompt_details.audio"],
  audioOut: ["llm.token_count.completion_details.audio"],
} as const;

type Attrs = Record<string, AttributeValue | undefined>;

export type GenAiRole = "generation" | "agent" | "tool" | "structure" | "none";

function text(v: AttributeValue | undefined): string {
  if (v === undefined || v === null) {
    return "";
  }
  if (Array.isArray(v)) {
    return JSON.stringify(v);
  }
  return String(v).trim();
}

function first(a: Attrs, keys: readonly string[]): string {
  for (const k of keys) {
    const v = text(a[k]);
    if (v) {
      return v;
    }
  }
  return "";
}

function count(a: Attrs, keys: readonly string[]): number | undefined {
  for (const k of keys) {
    const v = a[k];
    if (v === undefined || v === null || v === "") {
      continue;
    }
    const n = Math.trunc(Number(v));
    if (Number.isFinite(n)) {
      return Math.max(n, 0);
    }
  }
  return undefined;
}

function truthy(v: AttributeValue | undefined): boolean {
  return v === true || String(v).toLowerCase() === "true";
}

/** The role of a span and, for a generation, its operation. */
export function genAiRole(a: Attrs): { role: GenAiRole; operation: string } {
  const op = text(a["gen_ai.operation.name"]).toLowerCase();
  const oi = text(a["openinference.span.kind"]).toUpperCase();
  const tl = text(a["traceloop.span.kind"]).toLowerCase();
  const vercel = text(a["ai.operationId"]);
  const spring = text(a["spring.ai.kind"]).toLowerCase();
  if (op === "invoke_agent" || op === "create_agent" || oi === "AGENT" || tl === "agent") {
    return { role: "agent", operation: "" };
  }
  if (
    op === "execute_tool" ||
    oi === "TOOL" ||
    tl === "tool" ||
    vercel === "ai.toolCall" ||
    spring === "tool_call"
  ) {
    return { role: "tool", operation: "" };
  }
  if (
    OPENINFERENCE_STRUCTURE.has(oi) ||
    tl === "workflow" ||
    tl === "task" ||
    VERCEL_STRUCTURE.has(vercel) ||
    op === "framework" ||
    spring === "chat_client" ||
    spring === "advisor"
  ) {
    return { role: "structure", operation: "" };
  }
  if (GENERATION_OPS[op]) {
    return { role: "generation", operation: GENERATION_OPS[op] };
  }
  if (oi === "LLM") {
    return { role: "generation", operation: "chat" };
  }
  if (oi === "EMBEDDING") {
    return { role: "generation", operation: "embeddings" };
  }
  if (VERCEL_GENERATIONS[vercel]) {
    return { role: "generation", operation: VERCEL_GENERATIONS[vercel] };
  }
  const reqType = text(a["llm.request.type"]).toLowerCase();
  if (reqType === "chat") {
    return { role: "generation", operation: "chat" };
  }
  if (reqType === "completion") {
    return { role: "generation", operation: "text_completion" };
  }
  if (reqType === "embedding") {
    return { role: "generation", operation: "embeddings" };
  }
  if (
    !op &&
    first(a, ["gen_ai.system", "gen_ai.provider.name"]) &&
    first(a, ["gen_ai.request.model", "gen_ai.response.model"]) &&
    (count(a, TOKENS.in) !== undefined || count(a, TOKENS.out) !== undefined)
  ) {
    return { role: "generation", operation: "chat" };
  }
  return { role: "none", operation: "" };
}

export function genAiProvider(a: Attrs): string {
  let p = first(a, [
    "gen_ai.provider.name",
    "gen_ai.system",
    "llm.provider",
    "llm.system",
  ]).toLowerCase();
  if (!p) {
    p = text(a["ai.model.provider"]).toLowerCase();
  }
  if (PROVIDERS[p]) {
    return PROVIDERS[p];
  }
  // Vercel names the provider API: "openai.chat", "anthropic.messages".
  p = p.split(".")[0] ?? "";
  return PROVIDERS[p] ?? (p || "unknown");
}

function agentName(a: Attrs, spanName: string): string {
  return (
    first(a, ["gen_ai.agent.name", "agent.name", "traceloop.entity.name"]) ||
    spanName.replace(/^invoke_agent\s+/, "").trim()
  );
}

function finishReason(a: Attrs): string {
  const raw = a["gen_ai.response.finish_reasons"];
  if (Array.isArray(raw)) {
    return text(raw[0] ?? undefined);
  }
  const s = text(raw);
  if (s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return String(parsed[0] ?? "");
      }
    } catch {
      // Not JSON: taken as is.
    }
  }
  return s || text(a["ai.response.finishReason"]);
}

const OI_TOOL_CALL =
  /^llm\.output_messages\.\d+\.message\.tool_calls\.\d+\.tool_call\.function\.name$/;

function toolCalls(a: Attrs): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(a)) {
    if (OI_TOOL_CALL.test(k) && text(v)) {
      out.push(text(v));
    }
  }
  const vercel = text(a["ai.response.toolCalls"]);
  if (vercel) {
    try {
      const parsed = JSON.parse(vercel);
      if (Array.isArray(parsed)) {
        for (const c of parsed) {
          if (c && typeof c.toolName === "string" && c.toolName) {
            out.push(c.toolName);
          }
        }
      }
    } catch {
      // Not JSON: no tool names.
    }
  }
  return out.slice(0, 32);
}

function hrMs(t: HrTime | undefined): number {
  if (!Array.isArray(t)) {
    return 0;
  }
  return (Number(t[0]) || 0) * 1000 + (Number(t[1]) || 0) / 1e6;
}

const LEGACY_OUTPUT_KEYS = new Set([
  "gen_ai.usage.completion_tokens",
  "llm.usage.completion_tokens",
]);

/**
 * Whether a span's input total includes its cache reads and writes and its
 * output total its reasoning tokens, so the buckets are taken apart without
 * overlap (the same rules as ingest, `internal/ingest/genai.go`):
 * - Vercel AI SDK spans (`ai.operationId`; their gen_ai.usage.* mirror
 *   ai.usage.*): the anthropic provider's inputTokens is Anthropic's
 *   input_tokens, which excludes cache reads and writes; the google provider's
 *   inputTokens is promptTokenCount (includes cachedContentTokenCount) and its
 *   outputTokens is candidatesTokenCount (excludes thoughtsTokenCount). Others
 *   (OpenAI) include both.
 * - OTel GenAI semconv totals include their details, for every provider.
 * - Legacy completion keys (gen_ai.usage.completion_tokens, llm.usage.*) of
 *   gemini/vertex_ai are candidates only, without thoughts.
 */
function totalsInclude(
  a: Attrs,
  provider: string,
  vercelOp: string,
): { cacheInInput: boolean; reasoningInOutput: boolean } {
  const gemini = provider === "gemini" || provider === "vertex_ai";
  if (vercelOp) {
    return { cacheInInput: provider !== "anthropic", reasoningInOutput: !gemini };
  }
  const outKey = TOKENS.out.find((k) => count(a, [k]) !== undefined) ?? "";
  return { cacheInInput: true, reasoningInOutput: !(gemini && LEGACY_OUTPUT_KEYS.has(outKey)) };
}

/**
 * The LLM call a generation span describes, before attribution; undefined
 * for any other span.
 */
export function genAiCallRecord(span: GenAiReadableSpan): ApiLensLlmCallRecord | undefined {
  const a: Attrs = span.attributes ?? {};
  const { role, operation } = genAiRole(a);
  if (role !== "generation") {
    return undefined;
  }
  const vercelOp = text(a["ai.operationId"]);
  const provider = genAiProvider(a);
  let inTotal = count(a, TOKENS.in) ?? 0;
  if (
    operation === "embeddings" &&
    VERCEL_GENERATIONS[vercelOp] &&
    count(a, TOKENS.in) === undefined
  ) {
    // Vercel embed/embedMany report their usage as ai.usage.tokens.
    inTotal = count(a, ["ai.usage.tokens"]) ?? 0;
  }
  const outTotal = count(a, TOKENS.out) ?? 0;
  const cacheRead = count(a, TOKENS.cacheRead) ?? 0;
  const cacheWrite = count(a, TOKENS.cacheWrite) ?? 0;
  const reasoning = count(a, TOKENS.reasoning) ?? 0;
  const audioIn = count(a, TOKENS.audioIn) ?? 0;
  const audioOut = count(a, TOKENS.audioOut) ?? 0;
  const { cacheInInput, reasoningInOutput } = totalsInclude(a, provider, vercelOp);
  const ctx = span.spanContext?.() ?? {};
  const failed = span.status?.code === STATUS_ERROR;
  const ttft = Number(a["ai.response.msToFirstChunk"]);
  const streaming =
    vercelOp.endsWith("doStream") ||
    truthy(a["llm.is_streaming"]) ||
    truthy(a["gen_ai.request.stream"]);
  return {
    timestamp: new Date(hrMs(span.startTime)).toISOString(),
    environment: "",
    project_slug: "",
    app_id: "",
    trace_id: ctx.traceId ?? "",
    span_id: ctx.spanId ?? "",
    response_id: first(a, ["gen_ai.response.id", "ai.response.id"]).slice(0, 128),
    attribution: "",
    method: "",
    path: "",
    consumer_id: "",
    consumer_name: "",
    consumer_group: "",
    job_name: "",
    provider,
    request_model: first(a, [
      "gen_ai.request.model",
      "llm.request.model",
      "ai.model.id",
      "llm.model_name",
    ]),
    response_model: first(a, [
      "gen_ai.response.model",
      "ai.response.model",
      "llm.response.model",
      "llm.model_name",
    ]),
    operation,
    service_tier: "",
    usage: {
      input: Math.max(inTotal - (cacheInInput ? cacheRead + cacheWrite : 0) - audioIn, 0),
      cache_read: cacheRead,
      cache_write_5m: cacheWrite,
      cache_write_1h: 0,
      output: Math.max(outTotal - (reasoningInOutput ? reasoning : 0) - audioOut, 0),
      reasoning,
      audio_in: audioIn,
      audio_out: audioOut,
      image_in: 0,
    },
    units: 0,
    unit_kind: "",
    provider_cost_usd: null,
    status: failed ? "error" : "ok",
    error_type: failed ? text(a["error.type"]) || "error" : "",
    finish_reason: finishReason(a).slice(0, 128),
    attempt: 1,
    streaming,
    usage_estimated: false,
    after_response: false,
    duration_ms: Math.max(hrMs(span.duration), 0),
    ttft_ms: streaming && Number.isFinite(ttft) && ttft >= 0 ? ttft : null,
    agent_name: text(a["gen_ai.agent.name"]).slice(0, 128),
    conversation_id: first(a, ["gen_ai.conversation.id", "session.id"]).slice(0, 256),
    tool_calls: toolCalls(a),
    capture_layer: "otel",
    sdk: "",
    release: "",
    commit: "",
  };
}

/**
 * An OpenTelemetry `SpanProcessor` that turns GenAI generation spans into
 * API Lens LLM call records (see the module comment). It never throws: a
 * span it cannot read is left alone.
 */
export class ApiLensGenAiSpanProcessor {
  /** Agent span id -> agent name, for the spans under it. */
  private readonly agents = new Map<string, string>();
  /** Span id -> parent span id of the spans seen, to find the nearest agent. */
  private readonly parents = new Map<string, string>();

  /** Agent spans usually carry their name from the start: remembered before their children end. */
  onStart(span: GenAiReadableSpan, _parentContext?: unknown): void {
    try {
      this.track(span);
    } catch {
      // Telemetry must never break the app.
    }
  }

  onEnd(span: GenAiReadableSpan): void {
    try {
      this.handle(span);
    } catch {
      // Telemetry must never break the app.
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.agents.clear();
    this.parents.clear();
    return Promise.resolve();
  }

  /** Remembers the span's parent and, for an agent span, its name; returns its role and parent. */
  private track(span: GenAiReadableSpan): { role: GenAiRole; parent: string } {
    const a: Attrs = span.attributes ?? {};
    const spanId = span.spanContext?.()?.spanId ?? "";
    const parent = span.parentSpanContext?.spanId ?? span.parentSpanId ?? "";
    const { role } = genAiRole(a);
    if (spanId) {
      this.remember(this.parents, spanId, parent);
      if (role === "agent") {
        this.remember(this.agents, spanId, agentName(a, span.name ?? ""));
      }
    }
    return { role, parent };
  }

  private handle(span: GenAiReadableSpan): void {
    const { role, parent } = this.track(span);
    if (role !== "generation") {
      return;
    }
    const record = genAiCallRecord(span);
    if (!record) {
      return;
    }
    if (!record.agent_name) {
      record.agent_name = this.nearestAgent(parent);
    }
    // `dispatch` drops it when the client patch or `fetch` hook saw the same call.
    dispatch(record, captureOrigin());
  }

  /** Children end before their parents, so an agent ancestor is usually not seen yet. */
  private nearestAgent(parent: string): string {
    let id = parent;
    for (let hops = 0; id && hops < 64; hops++) {
      const name = this.agents.get(id);
      if (name) {
        return name;
      }
      id = this.parents.get(id) ?? "";
    }
    return "";
  }

  private remember(map: Map<string, string>, key: string, value: string): void {
    if (map.size >= MAX_AGENT_SPANS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        map.delete(oldest);
      }
    }
    map.set(key, value);
  }
}

/**
 * Which outbound calls are LLM calls, and how to read their usage. Port of
 * the Python SDK's `apilens.client.llm._providers`.
 *
 * Each provider API has a parser turning a response (a JSON body, or the
 * events of a stream) into a `Usage` with non-overlapping token buckets (ADR
 * 0011): `input` excludes cache reads and writes, `output` excludes
 * reasoning. Providers disagree on totals: OpenAI's `prompt_tokens` includes
 * cached tokens, Anthropic's `input_tokens` does not, Gemini counts thinking
 * tokens apart from candidates. The golden table in `test/fixtures/llm` pins
 * these rules for every SDK.
 */

/** Tool names kept per call (ingest keeps 32). */
export const MAX_TOOL_CALLS = 32;

// Host -> provider. A host not listed is not an LLM call unless the app adds
// it with `llmHosts` (a gateway, a self-hosted model server).
const HOSTS: Readonly<Record<string, string>> = {
  "api.openai.com": "openai",
  "api.anthropic.com": "anthropic",
  "generativelanguage.googleapis.com": "gemini",
  "aiplatform.googleapis.com": "vertex_ai",
  "api.mistral.ai": "mistral",
  "openrouter.ai": "openrouter",
  "api.groq.com": "groq",
  "api.together.xyz": "together_ai",
  "api.together.ai": "together_ai",
  "api.deepseek.com": "deepseek",
  "api.x.ai": "xai",
  "api.fireworks.ai": "fireworks_ai",
  "api.cohere.com": "cohere",
  "api.cohere.ai": "cohere",
  "api.perplexity.ai": "perplexity",
  "api.cerebras.ai": "cerebras",
  "api.deepinfra.com": "deepinfra",
};
const HOST_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  [".openai.azure.com", "azure"],
  [".services.ai.azure.com", "azure"],
  ["-aiplatform.googleapis.com", "vertex_ai"],
];
// Bedrock's runtime endpoint (the AWS SDK sends through node:http; see http.ts).
const BEDROCK_HOST_RE = /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/;

// API shapes, by path.
export const OPENAI_CHAT = "openai_chat";
export const OPENAI_COMPLETIONS = "openai_completions";
export const OPENAI_RESPONSES = "openai_responses";
export const OPENAI_EMBEDDINGS = "openai_embeddings";
export const OPENAI_IMAGES = "openai_images";
export const ANTHROPIC_MESSAGES = "anthropic_messages";
export const GEMINI = "gemini";
export const GEMINI_EMBED = "gemini_embed";
export const OLLAMA = "ollama";
export const COHERE_CHAT = "cohere_chat";
export const BEDROCK_CONVERSE = "bedrock_converse";
export const BEDROCK_INVOKE = "bedrock_invoke";

const OPERATIONS: Readonly<Record<string, string>> = {
  [OPENAI_CHAT]: "chat",
  [OPENAI_COMPLETIONS]: "text_completion",
  [OPENAI_RESPONSES]: "responses",
  [OPENAI_EMBEDDINGS]: "embeddings",
  [OPENAI_IMAGES]: "image_generation",
  [ANTHROPIC_MESSAGES]: "chat",
  [GEMINI]: "generate_content",
  [GEMINI_EMBED]: "embeddings",
  [OLLAMA]: "chat",
  [COHERE_CHAT]: "chat",
  [BEDROCK_CONVERSE]: "chat",
  [BEDROCK_INVOKE]: "chat",
};

const FULL_PARSE_BYTES = 1024 * 1024;
const MODEL_RE = /"model"\s*:\s*"([^"]{1,200})"/;
const STREAM_RE = /"stream"\s*:\s*true/;
// What an error type may look like (a code, not a message that could quote the request).
const ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const GEMINI_MODEL_RE = /\/models\/([^/:]+):(\w+)/;
const AZURE_DEPLOYMENT_RE = /\/deployments\/([^/]+)\//;
const BEDROCK_PATH_RE =
  /\/model\/([^/]+)\/(converse-stream|converse|invoke-with-response-stream|invoke)$/;

/** An outbound call recognised as an LLM call. */
export type Target = {
  provider: string;
  api: string;
  operation: string;
  /** Model named by the URL (Gemini, Vertex, Bedrock, an Azure deployment); the body may name it too. */
  urlModel: string;
  streamingUrl: boolean;
};

/** The LLM target of `host` (with its port, if any) + `path`, or undefined when it is not one. */
export function matchTarget(
  host: string,
  path: string,
  extraHosts?: Readonly<Record<string, string>>,
): Target | undefined {
  const lower = String(host || "").toLowerCase();
  const bare = lower.split(":", 1)[0];
  let provider = "";
  if (extraHosts) {
    provider = extraHosts[lower] || extraHosts[bare] || "";
  }
  if (!provider) {
    provider = Object.hasOwn(HOSTS, bare) ? HOSTS[bare] : "";
  }
  if (!provider) {
    for (const [suffix, name] of HOST_SUFFIXES) {
      if (bare.endsWith(suffix)) {
        provider = name;
        break;
      }
    }
  }
  if (!provider && BEDROCK_HOST_RE.test(bare)) {
    provider = "bedrock";
  }
  if (!provider && (bare === "localhost" || bare === "127.0.0.1") && lower.endsWith(":11434")) {
    provider = "ollama";
  }
  if (!provider) {
    return undefined;
  }
  const api = provider === "bedrock" ? bedrockApi(path) : apiForPath(path);
  if (!api) {
    return undefined;
  }
  const target: Target = {
    provider,
    api,
    operation: OPERATIONS[api],
    urlModel: "",
    streamingUrl: false,
  };
  const p = String(path || "");
  if (api === GEMINI || api === GEMINI_EMBED || api === ANTHROPIC_MESSAGES) {
    // Vertex serves Claude as .../models/claude-x:streamRawPredict.
    const m = GEMINI_MODEL_RE.exec(p);
    if (m) {
      target.urlModel = m[1];
      target.streamingUrl = m[2].startsWith("stream");
    }
  } else if (api === BEDROCK_CONVERSE || api === BEDROCK_INVOKE) {
    const m = BEDROCK_PATH_RE.exec(p.split("?", 1)[0]);
    if (m) {
      target.urlModel = safeDecode(m[1]);
      target.streamingUrl = m[2].endsWith("stream");
    }
  }
  const deployment = AZURE_DEPLOYMENT_RE.exec(p);
  if (deployment) {
    target.urlModel = deployment[1];
  }
  return target;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function apiForPath(path: string): string {
  const p = String(path || "")
    .split("?", 1)[0]
    .replace(/\/+$/, "");
  const lower = p.toLowerCase();
  if (p.endsWith("/chat/completions")) {
    return OPENAI_CHAT;
  }
  if (p.endsWith("/completions")) {
    return OPENAI_COMPLETIONS;
  }
  if (p.endsWith("/responses")) {
    return OPENAI_RESPONSES;
  }
  if (p.endsWith("/embeddings")) {
    return OPENAI_EMBEDDINGS;
  }
  if (p.endsWith("/images/generations")) {
    return OPENAI_IMAGES;
  }
  if (
    p.endsWith("/messages") ||
    lower.includes(":rawpredict") ||
    lower.includes(":streamrawpredict")
  ) {
    return ANTHROPIC_MESSAGES;
  }
  if (p.includes(":generateContent") || p.includes(":streamGenerateContent")) {
    return GEMINI;
  }
  if (p.includes(":embedContent") || p.includes(":batchEmbedContents")) {
    return GEMINI_EMBED;
  }
  if (p.endsWith("/api/chat") || p.endsWith("/api/generate")) {
    return OLLAMA;
  }
  if (p.endsWith("/v2/chat")) {
    return COHERE_CHAT;
  }
  return "";
}

function bedrockApi(path: string): string {
  const m = BEDROCK_PATH_RE.exec(String(path || "").split("?", 1)[0]);
  if (!m) {
    return "";
  }
  return m[2].startsWith("converse") ? BEDROCK_CONVERSE : BEDROCK_INVOKE;
}

export type RequestInfo = {
  model: string;
  stream: boolean;
  serviceTier: string;
  includeUsage: boolean;
  /**
   * The request body's size, standing in for the prompt's when a stream
   * reports no usage (re-encoding a multi-MB prompt to count it is not worth it).
   */
  promptChars: number;
};

const decoder = new TextDecoder();

/** What the request body says: model, stream, service tier. */
export function parseRequest(target: Target, body: Uint8Array | string | undefined): RequestInfo {
  const info: RequestInfo = {
    model: target.urlModel,
    stream: target.streamingUrl,
    serviceTier: "",
    includeUsage: false,
    promptChars: 0,
  };
  if (body === undefined || body.length === 0) {
    return info;
  }
  info.promptChars = body.length;
  if (body.length > FULL_PARSE_BYTES) {
    // A large (multimodal) body is not parsed: model and stream flag are
    // read from its head, where SDKs put them, without decoding the rest.
    const head =
      typeof body === "string" ? body.slice(0, 8192) : decoder.decode(body.subarray(0, 8192));
    const m = MODEL_RE.exec(head);
    if (m && !info.model) {
      info.model = m[1];
    }
    info.stream = info.stream || STREAM_RE.test(head);
    return info;
  }
  let data: unknown;
  try {
    data = JSON.parse(typeof body === "string" ? body : decoder.decode(body));
  } catch {
    return info;
  }
  if (!isObject(data)) {
    return info;
  }
  if (typeof data.model === "string" && data.model) {
    info.model = data.model;
  }
  if (data.stream === true) {
    info.stream = true;
  }
  if (typeof data.service_tier === "string") {
    info.serviceTier = data.service_tier;
  }
  if (isObject(data.stream_options) && data.stream_options.include_usage === true) {
    info.includeUsage = true;
  }
  return info;
}

/** What a response said about one call. */
export class Usage {
  responseModel = "";
  responseId = "";
  input = 0;
  cacheRead = 0;
  cacheWrite5m = 0;
  cacheWrite1h = 0;
  output = 0;
  reasoning = 0;
  audioIn = 0;
  audioOut = 0;
  imageIn = 0;
  units = 0;
  unitKind = "";
  finishReason = "";
  serviceTier = "";
  providerCostUsd: number | null = null;
  toolCalls: string[] = [];
  errorType = "";
  /**
   * False when the response carried no usage (an aborted stream, a provider
   * that omits it): the buckets are then an estimate or zero.
   */
  hasUsage = false;
  /** Text produced, counted when a stream reports no usage. */
  outputChars = 0;
}

type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function int(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value || 0);
  return Number.isFinite(n) ? Math.max(Math.trunc(n), 0) : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function obj(value: unknown): Json {
  return isObject(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function has(data: Json, key: string): boolean {
  return Object.hasOwn(data, key);
}

/**
 * `value` when it looks like an error code (letters, digits, `_.:-`, at most
 * 64 characters), else "". Every error type the SDK sends goes through it:
 * a free-form message may quote the request.
 */
export function errorCode(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return ERROR_CODE_RE.test(text) ? text : "";
}

/**
 * An AWS error type as a code: `com.amazon.coral.validate#ValidationException`
 * (a body's `__type`) and `ValidationException:http://internal...` (the
 * `x-amzn-errortype` header) are both `ValidationException`.
 */
export function awsErrorCode(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const name = value.slice(value.lastIndexOf("#") + 1).split(":", 1)[0];
  return errorCode(name);
}

export function addTool(u: Usage, name: unknown): void {
  if (
    typeof name === "string" &&
    name &&
    !u.toolCalls.includes(name) &&
    u.toolCalls.length < MAX_TOOL_CALLS
  ) {
    u.toolCalls.push(name);
  }
}

// ── OpenAI and OpenAI-compatible (Azure, Groq, Mistral, OpenRouter, ...) ──

/**
 * `prompt_tokens` includes cached and audio input; `completion_tokens`
 * includes reasoning and audio output.
 */
export function openaiChatUsage(u: Usage, usage: Json): void {
  if (Object.keys(usage).length === 0) {
    return;
  }
  u.hasUsage = true;
  const prompt = int(usage.prompt_tokens || usage.input_tokens);
  const completion = int(usage.completion_tokens || usage.output_tokens);
  const pd = obj(usage.prompt_tokens_details || usage.input_tokens_details);
  const cd = obj(usage.completion_tokens_details || usage.output_tokens_details);
  u.cacheRead = Math.min(int(pd.cached_tokens), prompt);
  u.audioIn = Math.min(int(pd.audio_tokens), prompt - u.cacheRead);
  u.input = prompt - u.cacheRead - u.audioIn;
  u.reasoning = Math.min(int(cd.reasoning_tokens), completion);
  u.audioOut = Math.min(int(cd.audio_tokens), completion - u.reasoning);
  u.output = completion - u.reasoning - u.audioOut;
  // OpenRouter reports what it charged.
  const cost = usage.cost;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
    u.providerCostUsd = cost;
  }
}

function openaiCommon(u: Usage, data: Json): void {
  u.responseId = str(data.id) || u.responseId;
  u.responseModel = str(data.model) || u.responseModel;
  u.serviceTier = str(data.service_tier) || u.serviceTier;
}

export function parseOpenaiChat(u: Usage, data: Json): void {
  openaiCommon(u, data);
  for (const raw of list(data.choices)) {
    const choice = obj(raw);
    u.finishReason = str(choice.finish_reason) || u.finishReason;
    const message = obj(choice.message || choice.delta);
    const content = Object.keys(message).length > 0 ? message.content : choice.text;
    if (typeof content === "string") {
      u.outputChars += content.length;
    }
    for (const call of list(message.tool_calls)) {
      addTool(u, obj(obj(call).function).name);
    }
  }
  openaiChatUsage(u, obj(data.usage));
}

export function parseOpenaiResponses(u: Usage, data: Json): void {
  openaiCommon(u, data);
  const status = str(data.status);
  if (status) {
    u.finishReason = status;
  }
  let searches = 0;
  for (const raw of list(data.output)) {
    const item = obj(raw);
    const kind = str(item.type);
    if (kind === "function_call") {
      addTool(u, item.name);
    } else if (kind === "web_search_call") {
      searches += 1;
    }
  }
  if (searches) {
    u.units = searches;
    u.unitKind = "web_search_call";
  }
  openaiChatUsage(u, obj(data.usage));
}

export function parseOpenaiEmbeddings(u: Usage, data: Json): void {
  openaiCommon(u, data);
  const usage = obj(data.usage);
  if (Object.keys(usage).length > 0) {
    u.hasUsage = true;
    u.input = int(usage.prompt_tokens || usage.total_tokens);
  }
}

export function parseOpenaiImages(u: Usage, data: Json): void {
  const images = list(data.data).length;
  const usage = obj(data.usage);
  if (Object.keys(usage).length > 0) {
    // gpt-image models bill tokens.
    openaiChatUsage(u, usage);
    const details = obj(usage.input_tokens_details);
    u.imageIn = Math.min(int(details.image_tokens), u.input);
    u.input -= u.imageIn;
  } else if (images) {
    u.hasUsage = true;
    u.units = images;
    u.unitKind = "image";
  }
}

// ── Anthropic (direct, Bedrock and Vertex share the shape) ─────────────────

/** `input_tokens` already excludes cache reads and writes. */
export function anthropicUsage(u: Usage, usage: Json): void {
  if (Object.keys(usage).length === 0) {
    return;
  }
  u.hasUsage = true;
  if (has(usage, "input_tokens")) {
    u.input = int(usage.input_tokens);
  }
  if (has(usage, "cache_read_input_tokens")) {
    u.cacheRead = int(usage.cache_read_input_tokens);
  }
  const creation = obj(usage.cache_creation);
  if (Object.keys(creation).length > 0) {
    u.cacheWrite5m = int(creation.ephemeral_5m_input_tokens);
    u.cacheWrite1h = int(creation.ephemeral_1h_input_tokens);
  } else if (has(usage, "cache_creation_input_tokens")) {
    u.cacheWrite5m = int(usage.cache_creation_input_tokens);
  }
  if (has(usage, "output_tokens")) {
    u.output = int(usage.output_tokens);
  }
  const searches = int(obj(usage.server_tool_use).web_search_requests);
  if (searches) {
    u.units = searches;
    u.unitKind = "web_search_call";
  }
  u.serviceTier = str(usage.service_tier) || u.serviceTier;
}

export function parseAnthropicMessage(u: Usage, data: Json): void {
  u.responseId = str(data.id) || u.responseId;
  u.responseModel = str(data.model) || u.responseModel;
  u.finishReason = str(data.stop_reason) || u.finishReason;
  for (const raw of list(data.content)) {
    const block = obj(raw);
    if (block.type === "tool_use" || block.type === "server_tool_use") {
      addTool(u, block.name);
    }
    if (typeof block.text === "string") {
      u.outputChars += block.text.length;
    }
  }
  anthropicUsage(u, obj(data.usage));
}

/** One stream event; true when it carried generated output. */
export function feedAnthropicEvent(u: Usage, event: Json): boolean {
  const kind = event.type;
  if (kind === "message_start") {
    parseAnthropicMessage(u, obj(event.message));
  } else if (kind === "message_delta") {
    u.finishReason = str(obj(event.delta).stop_reason) || u.finishReason;
    anthropicUsage(u, obj(event.usage));
  } else if (kind === "content_block_start") {
    const block = obj(event.content_block);
    if (block.type === "tool_use" || block.type === "server_tool_use") {
      addTool(u, block.name);
    }
  } else if (kind === "content_block_delta") {
    const delta = obj(event.delta);
    for (const key of ["text", "thinking", "partial_json"]) {
      const text = delta[key];
      if (typeof text === "string") {
        u.outputChars += text.length;
      }
    }
    return true;
  } else if (kind === "error") {
    u.errorType = errorCode(obj(event.error).type) || "stream_error";
  }
  return false;
}

// ── Gemini (AI Studio and Vertex) ──────────────────────────────────────────

/** `promptTokenCount` includes cached content; thinking tokens are reported apart from candidates. */
export function geminiUsage(u: Usage, usage: Json): void {
  if (Object.keys(usage).length === 0) {
    return;
  }
  u.hasUsage = true;
  const prompt = int(usage.promptTokenCount) + int(usage.toolUsePromptTokenCount);
  u.cacheRead = Math.min(int(usage.cachedContentTokenCount), prompt);
  u.input = prompt - u.cacheRead;
  u.output = int(usage.candidatesTokenCount);
  u.reasoning = int(usage.thoughtsTokenCount);
}

/** One response or stream chunk (usage is cumulative); true when it carried generated output. */
export function parseGemini(u: Usage, data: Json): boolean {
  u.responseId = str(data.responseId) || u.responseId;
  u.responseModel = str(data.modelVersion) || u.responseModel;
  let produced = false;
  for (const raw of list(data.candidates)) {
    const cand = obj(raw);
    u.finishReason = str(cand.finishReason) || u.finishReason;
    for (const rawPart of list(obj(cand.content).parts)) {
      const part = obj(rawPart);
      const call = obj(part.functionCall);
      if (Object.keys(call).length > 0) {
        addTool(u, call.name);
        produced = true;
      }
      if (typeof part.text === "string" && part.text) {
        u.outputChars += part.text.length;
        produced = true;
      }
    }
  }
  geminiUsage(u, obj(data.usageMetadata));
  return produced;
}

// ── Bedrock ────────────────────────────────────────────────────────────────

/** Bedrock's `inputTokens` excludes cache reads and writes. */
export function converseUsage(u: Usage, usage: unknown): void {
  if (!isObject(usage) || Object.keys(usage).length === 0) {
    return;
  }
  u.hasUsage = true;
  u.input = int(usage.inputTokens);
  u.output = int(usage.outputTokens);
  u.cacheRead = int(usage.cacheReadInputTokens);
  u.cacheWrite5m = int(usage.cacheWriteInputTokens);
}

/** A `Converse` response body. */
export function parseBedrockConverse(u: Usage, data: Json): void {
  converseUsage(u, data.usage);
  u.finishReason = str(data.stopReason) || u.finishReason;
  for (const block of list(obj(obj(data.output).message).content)) {
    addTool(u, obj(obj(block).toolUse).name);
  }
}

/**
 * One `ConverseStream` event, as `{eventType: payload}`; true when it
 * carried generated output.
 */
export function feedBedrockConverseEvent(u: Usage, event: Json): boolean {
  const start = obj(obj(event.contentBlockStart).start);
  addTool(u, obj(start.toolUse).name);
  // Generated text, counted so a stream cut before its metadata is estimated.
  const delta = obj(obj(event.contentBlockDelta).delta);
  for (const text of [delta.text, obj(delta.reasoningContent).text, obj(delta.toolUse).input]) {
    if (typeof text === "string") {
      u.outputChars += text.length;
    }
  }
  if (isObject(event.messageStop)) {
    u.finishReason = str(event.messageStop.stopReason) || u.finishReason;
  }
  if (isObject(event.metadata)) {
    converseUsage(u, event.metadata.usage);
  }
  return isObject(event.contentBlockDelta);
}

/**
 * One decoded `InvokeModelWithResponseStream` chunk (any model family): the
 * last one carries `amazon-bedrock-invocationMetrics`.
 */
export function feedBedrockInvokeChunk(u: Usage, data: Json): void {
  const metrics = data["amazon-bedrock-invocationMetrics"];
  if (isObject(metrics)) {
    u.hasUsage = true;
    u.input = int(metrics.inputTokenCount);
    u.output = int(metrics.outputTokenCount);
  }
  for (const text of [obj(data.delta).text, data.completion, data.generation, data.outputText]) {
    if (typeof text === "string") {
      u.outputChars += text.length;
    }
  }
  const reason = data.stop_reason || obj(data.delta).stop_reason || data.stopReason;
  if (typeof reason === "string" && reason) {
    u.finishReason = reason;
  }
}

// ── Others ─────────────────────────────────────────────────────────────────

export function parseOllama(u: Usage, data: Json): boolean {
  u.responseModel = str(data.model) || u.responseModel;
  const message = obj(data.message);
  const text = Object.keys(message).length > 0 ? message.content : data.response;
  const produced = typeof text === "string" && text.length > 0;
  if (produced) {
    u.outputChars += (text as string).length;
  }
  for (const call of list(message.tool_calls)) {
    addTool(u, obj(obj(call).function).name);
  }
  if (data.done) {
    u.finishReason = str(data.done_reason) || "stop";
    if (has(data, "prompt_eval_count") || has(data, "eval_count")) {
      u.hasUsage = true;
      u.input = int(data.prompt_eval_count);
      u.output = int(data.eval_count);
    }
  }
  return produced;
}

export function parseCohereChat(u: Usage, data: Json): void {
  u.responseId = str(data.id) || u.responseId;
  u.finishReason = str(data.finish_reason) || u.finishReason;
  for (const call of list(obj(data.message).tool_calls)) {
    addTool(u, obj(obj(call).function).name);
  }
  const billed = obj(obj(data.usage).billed_units);
  if (Object.keys(billed).length > 0) {
    u.hasUsage = true;
    u.input = int(billed.input_tokens);
    u.output = int(billed.output_tokens);
  }
}

/** Usage of a complete (non-streamed) response body, applied to `u` (a new one by default). */
export function parseBody(api: string, data: unknown, u: Usage = new Usage()): Usage {
  if (Array.isArray(data)) {
    // Gemini's non-SSE stream is a JSON array.
    for (const chunk of data) {
      if (isObject(chunk)) {
        parseOne(u, api, chunk);
      }
    }
    return u;
  }
  if (isObject(data)) {
    parseOne(u, api, data);
  }
  return u;
}

/** Apply one body or chunk; true when it carried generated output. */
function parseOne(u: Usage, api: string, data: Json): boolean {
  switch (api) {
    case OPENAI_CHAT:
    case OPENAI_COMPLETIONS: {
      const before = u.outputChars;
      parseOpenaiChat(u, data);
      return u.outputChars > before || u.toolCalls.length > 0;
    }
    case OPENAI_RESPONSES:
      parseOpenaiResponses(u, data);
      return false;
    case OPENAI_EMBEDDINGS:
      parseOpenaiEmbeddings(u, data);
      return false;
    case OPENAI_IMAGES:
      parseOpenaiImages(u, data);
      return false;
    case ANTHROPIC_MESSAGES:
      parseAnthropicMessage(u, data);
      return false;
    case GEMINI:
      return parseGemini(u, data);
    case GEMINI_EMBED:
      // The embedding APIs return no token counts; the call is recorded unpriced.
      u.hasUsage = false;
      return false;
    case OLLAMA:
      return parseOllama(u, data);
    case COHERE_CHAT:
      parseCohereChat(u, data);
      return false;
    case BEDROCK_CONVERSE:
      parseBedrockConverse(u, data);
      return false;
    case BEDROCK_INVOKE:
      // Claude on Bedrock answers in the Messages shape; other families are
      // read from the token-count headers (see call.ts).
      if (data.type === "message") {
        parseAnthropicMessage(u, data);
      } else {
        feedBedrockInvokeChunk(u, data);
      }
      return false;
    default:
      return false;
  }
}

/**
 * Apply one streamed event (SSE `data` or an NDJSON line); true when it
 * carried generated output (time to first token).
 */
export function feedEvent(u: Usage, api: string, eventName: string, data: unknown): boolean {
  if (!isObject(data)) {
    return false;
  }
  if (api === ANTHROPIC_MESSAGES) {
    return feedAnthropicEvent(u, data);
  }
  if (api === OPENAI_RESPONSES) {
    const kind = str(data.type) || eventName;
    if (
      kind === "response.completed" ||
      kind === "response.incomplete" ||
      kind === "response.failed" ||
      kind === "response.created"
    ) {
      parseOpenaiResponses(u, obj(data.response));
    } else if (kind === "response.output_text.delta") {
      if (typeof data.delta === "string") {
        u.outputChars += data.delta.length;
      }
      return true;
    } else if (kind === "response.output_item.added") {
      const item = obj(data.item);
      if (item.type === "function_call") {
        addTool(u, item.name);
        return true;
      }
    } else if (kind === "error") {
      u.errorType = errorCode(data.code) || "stream_error";
    }
    return false;
  }
  if (has(data, "error") && (api === OPENAI_CHAT || api === OPENAI_COMPLETIONS) && !data.choices) {
    u.errorType = errorCode(obj(data.error).type) || "stream_error";
    return false;
  }
  return parseOne(u, api, data);
}

/** The provider's error type from an error response, else one by status. */
export function errorType(status: number, body: Uint8Array | undefined): string {
  if (body && body.length > 0) {
    let data: unknown;
    try {
      data = JSON.parse(decoder.decode(body.subarray(0, 64 * 1024)));
    } catch {
      data = undefined;
    }
    if (Array.isArray(data) && data.length > 0) {
      data = data[0];
    }
    const err = isObject(data) ? data.error : undefined;
    if (isObject(err)) {
      const name = errorCode(str(err.type) || str(err.code) || str(err.status));
      if (name) {
        return name;
      }
    }
    // AWS (Bedrock): {"__type": "com.amazon.coral.validate#ValidationException"}.
    const aws = isObject(data) ? awsErrorCode(data.__type) : "";
    if (aws) {
      return aws;
    }
    // A free-form error message may quote the request: never sent.
  }
  if (status === 429) {
    return "rate_limit_error";
  }
  if (status >= 500) {
    return "server_error";
  }
  return `http_${status}`;
}

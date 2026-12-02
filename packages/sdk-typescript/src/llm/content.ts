/**
 * Opt-in capture of an LLM call's prompt messages and reply (P8.2, spec D9,
 * A21). Off unless the client's `captureLlmContent` is on; only chat-like
 * operations carry it (OpenAI chat and Responses, Anthropic messages, Gemini
 * generateContent, Bedrock Converse, Ollama `/api/chat`).
 *
 * Each provider's request and reply are normalised to
 * `{role, text, name?, tool_call_id?, tool_calls?, truncated?}` messages, then
 * in this order:
 * 1. base64 media become `[<kind> <KB> KB sha256:<h12>]` markers as they are
 *    read (base64 never leaves the process), remote media `[image]`/`[file]`;
 * 2. JSON tool arguments and tool results get the body-field rules
 *    (`Redactor.redactBody`, built-ins + `redactBodyFields`);
 * 3. emails and API keys in every text and argument become `[redacted]`;
 * 4. each string is capped at 64 KB and the whole call at 256 KB (UTF-8),
 *    the reply first.
 *
 * The shared golden cases (`content_cases` in test/fixtures/llm/cases.json)
 * pin the output for every SDK. Nothing here ever logs: a prompt or reply
 * must not reach any log line. Every entry point swallows its own errors,
 * which cost the record its `content` only (spec A19).
 * @internal
 */

import { builtin } from "../runtime.js";
import { Redactor } from "../sanitize.js";
import type { ApiLensLlmContent, ApiLensLlmMessage, ApiLensLlmToolCall } from "../types.js";
import { currentRecorder, currentScope } from "./context.js";
import {
  ANTHROPIC_MESSAGES,
  BEDROCK_CONVERSE,
  GEMINI,
  isObject,
  OLLAMA,
  OPENAI_CHAT,
  OPENAI_RESPONSES,
  type Target,
} from "./providers.js";

/** Cap of one `text` or `arguments`, in UTF-8 bytes. */
export const MAX_CONTENT_STRING_BYTES = 65_536;
/** Cap of every `text` and `arguments` of one call together, after the per-string cap. */
export const MAX_CONTENT_CALL_BYTES = 262_144;
/** Appended to a cut string (not counted in the caps). */
export const TRUNCATED_MARKER = "…[truncated]";
/**
 * Largest request body read for its messages; a bigger one (many large
 * images) is sent without `content`.
 */
export const MAX_CONTENT_REQUEST_BYTES = 16 * 1024 * 1024;

/**
 * Emails and API keys (OpenAI / Stripe style, AWS access keys, Google API
 * keys, GitHub and Slack tokens, JWTs). The same pattern in every SDK and the
 * server (contract v3 B2). It runs on the escape view (see `escapeView`).
 */
export const SECRET_PATTERN =
  "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\\bAKIA[0-9A-Z]{16}\\b|\\bAIza[0-9A-Za-z_-]{35}|\\bgh[pousr]_[A-Za-z0-9]{20,}|\\bxox[abprs]-[A-Za-z0-9-]{10,}|\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}";
const REDACTED = "[redacted]";

const CONTENT_APIS: ReadonlySet<string> = new Set([
  OPENAI_CHAT,
  OPENAI_RESPONSES,
  ANTHROPIC_MESSAGES,
  GEMINI,
  BEDROCK_CONVERSE,
  OLLAMA,
]);

type Json = Record<string, unknown>;
type Role = ApiLensLlmMessage["role"];

/** A message while it is read: tool calls always present, cleaned up at the end. */
type Msg = {
  role: Role;
  text: string;
  name: string;
  toolCallId: string;
  toolCalls: ApiLensLlmToolCall[];
};

const decoder = new TextDecoder();

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function obj(value: unknown): Json {
  return isObject(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function msg(role: Role, text = ""): Msg {
  return { role, text, name: "", toolCallId: "", toolCalls: [] };
}

/** Compact JSON of `value` (keys in received order, non-ASCII kept). */
function compact(value: unknown): string {
  const out = JSON.stringify(value === undefined ? {} : value);
  return out === undefined ? "" : out;
}

/** Arguments as given: a string as is, anything else as compact JSON. */
function argString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  return compact(value);
}

function mapRole(role: string): Role {
  switch (role) {
    case "system":
    case "developer":
      return "system";
    case "assistant":
    case "model":
      return "assistant";
    case "tool":
    case "function":
      return "tool";
    default:
      return "user";
  }
}

// ── media markers ──────────────────────────────────────────────────

/** `[<kind> <KB> KB sha256:<first 12 hex>]` for a base64 payload. */
export function mediaMarker(kind: "image" | "audio" | "file", base64: string): string {
  const kb = Math.max(1, Math.floor((Math.floor((base64.length * 3) / 4) + 1023) / 1024));
  return `[${kind} ${kb} KB sha256:${sha256Hex(base64).slice(0, 12)}]`;
}

/** A data URL's payload as a marker; a remote URL as `[<kind>]` (it may hold a signed token). */
function urlMarker(kind: "image" | "audio" | "file", url: string): string {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    return mediaMarker(kind, comma === -1 ? "" : url.slice(comma + 1));
  }
  return `[${kind}]`;
}

function mimeKind(mime: string): "image" | "audio" | "file" {
  const lower = mime.toLowerCase();
  if (lower.startsWith("image/")) {
    return "image";
  }
  if (lower.startsWith("audio/")) {
    return "audio";
  }
  return "file";
}

type NodeCrypto = {
  createHash(name: string): { update(data: string, enc: string): { digest(enc: string): string } };
};

/**
 * SHA-256 hex of an ASCII (base64) string. Synchronous everywhere: Node's
 * `crypto` where the runtime has it, else a plain implementation (an edge
 * runtime's Web Crypto `digest` is async only).
 */
export function sha256Hex(text: string): string {
  const node = builtin<NodeCrypto>("crypto");
  if (node && typeof node.createHash === "function") {
    try {
      return node.createHash("sha256").update(text, "utf8").digest("hex");
    } catch {
      // Fall through to the plain implementation.
    }
  }
  return sha256Plain(new TextEncoder().encode(text));
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of `data`, as lower-case hex (FIPS 180-4). */
export function sha256Plain(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLength = data.length * 8;
  const padded = new Uint8Array((((data.length + 9 + 63) >> 6) << 6) >>> 0);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bitLength >>> 0);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(off + i * 4);
    }
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15];
      const b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  let out = "";
  for (const word of h) {
    out += word.toString(16).padStart(8, "0");
  }
  return out;
}

// ── OpenAI chat (and Ollama /api/chat) ─────────────────────────────

/** The text of an OpenAI-style `content`: a string, or parts joined with "\n". */
function openaiParts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  const parts: string[] = [];
  for (const part of list(content)) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!isObject(part)) {
      continue;
    }
    const type = str(part.type);
    if (type === "text" || type === "input_text" || type === "output_text") {
      parts.push(str(part.text));
    } else if (type === "image_url" || type === "input_image") {
      const image = part.image_url;
      const url = typeof image === "string" ? image : str(obj(image).url);
      parts.push(url ? urlMarker("image", url) : "[image]");
    } else if (type === "input_audio") {
      const audio = obj(part.input_audio);
      parts.push(mediaMarker("audio", str(audio.data)));
    } else if (type === "file" || type === "input_file") {
      const file = type === "file" ? obj(part.file) : part;
      const data = str(file.file_data);
      parts.push(data ? urlMarker("file", data) : "[file]");
    }
    // Other part types (refusal, ...) are skipped.
  }
  return parts.join("\n");
}

function openaiToolCalls(value: unknown): ApiLensLlmToolCall[] {
  const out: ApiLensLlmToolCall[] = [];
  for (const call of list(value)) {
    if (!isObject(call)) {
      continue;
    }
    const fn = obj(call.function);
    out.push({ id: str(call.id), name: str(fn.name), arguments: argString(fn.arguments) });
  }
  return out;
}

function openaiChatMessages(data: Json, ollama: boolean): Msg[] | undefined {
  if (!Array.isArray(data.messages)) {
    // Ollama /api/generate (a bare prompt): no chat content.
    return undefined;
  }
  const out: Msg[] = [];
  for (const raw of data.messages) {
    if (!isObject(raw)) {
      continue;
    }
    const m = msg(mapRole(str(raw.role)), openaiParts(raw.content));
    if (ollama) {
      const images = list(raw.images)
        .filter((image): image is string => typeof image === "string")
        .map((image) => mediaMarker("image", image));
      if (images.length > 0) {
        m.text = [...(m.text ? [m.text] : []), ...images].join("\n");
      }
    }
    m.name = str(raw.name);
    if (m.role === "tool") {
      m.toolCallId = str(raw.tool_call_id);
    }
    m.toolCalls = openaiToolCalls(raw.tool_calls);
    out.push(m);
  }
  return out;
}

function openaiChatReply(data: Json): Msg | null {
  const choices = list(data.choices);
  const choice = obj(choices.find((c) => isObject(c) && c.index === 0) ?? choices[0]);
  if (!isObject(choice.message)) {
    return null;
  }
  const message = choice.message;
  const m = msg("assistant", openaiParts(message.content));
  m.toolCalls = openaiToolCalls(message.tool_calls);
  return m;
}

function ollamaReply(data: Json): Msg | null {
  if (!isObject(data.message)) {
    return null;
  }
  const m = msg("assistant", str(data.message.content));
  m.toolCalls = openaiToolCalls(data.message.tool_calls);
  return m;
}

// ── OpenAI Responses ────────────────────────────────────────────────

function responsesMessages(data: Json): Msg[] {
  const out: Msg[] = [];
  const instructions = str(data.instructions);
  if (instructions) {
    out.push(msg("system", instructions));
  }
  if (typeof data.input === "string") {
    out.push(msg("user", data.input));
    return out;
  }
  for (const item of list(data.input)) {
    if (!isObject(item)) {
      continue;
    }
    const type = str(item.type);
    if (type === "function_call") {
      const m = msg("assistant");
      m.toolCalls.push({
        id: str(item.call_id),
        name: str(item.name),
        arguments: argString(item.arguments),
      });
      out.push(m);
    } else if (type === "function_call_output") {
      const output = item.output;
      const m = msg("tool", typeof output === "string" ? output : openaiParts(output));
      m.toolCallId = str(item.call_id);
      out.push(m);
    } else if ((type === "message" || type === "") && typeof item.role === "string") {
      out.push(msg(mapRole(item.role), openaiParts(item.content)));
    }
    // Reasoning items and others are skipped.
  }
  return out;
}

function responsesReply(data: Json): Msg | null {
  const texts: string[] = [];
  const m = msg("assistant");
  let found = false;
  for (const item of list(data.output)) {
    if (!isObject(item)) {
      continue;
    }
    if (item.type === "message") {
      found = true;
      for (const part of list(item.content)) {
        if (isObject(part) && part.type === "output_text") {
          texts.push(str(part.text));
        }
      }
    } else if (item.type === "function_call") {
      found = true;
      m.toolCalls.push({
        id: str(item.call_id),
        name: str(item.name),
        arguments: argString(item.arguments),
      });
    }
  }
  if (!found) {
    return null;
  }
  m.text = texts.join("\n");
  return m;
}

// ── block-based messages (Anthropic, Bedrock Converse, Gemini) ─────

/**
 * One provider message read block by block: tool results become their own
 * `tool` messages, emitted first, then the message itself when it has text,
 * media or tool calls (or produced no tool message).
 */
class BlockMessage {
  readonly parts: string[] = [];
  readonly tools: Msg[] = [];
  readonly toolCalls: ApiLensLlmToolCall[] = [];

  constructor(readonly role: Role) {}

  emit(out: Msg[]): void {
    out.push(...this.tools);
    if (this.parts.length > 0 || this.toolCalls.length > 0 || this.tools.length === 0) {
      const m = msg(this.role, this.parts.join("\n"));
      m.toolCalls = this.toolCalls;
      out.push(m);
    }
  }
}

function anthropicSourceMarker(block: Json, kind: "image" | "file"): string {
  const source = obj(block.source);
  if (source.type === "base64") {
    return mediaMarker(kind, str(source.data));
  }
  return `[${kind}]`;
}

/** Text of a tool result's content: a string, or text / image blocks. */
function anthropicResultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  const parts: string[] = [];
  for (const block of list(content)) {
    if (!isObject(block)) {
      continue;
    }
    if (block.type === "text") {
      parts.push(str(block.text));
    } else if (block.type === "image") {
      parts.push(anthropicSourceMarker(block, "image"));
    } else if (block.type === "document") {
      parts.push(anthropicSourceMarker(block, "file"));
    }
  }
  return parts.join("\n");
}

function anthropicBlocks(role: Role, content: unknown): BlockMessage {
  const m = new BlockMessage(role);
  if (typeof content === "string") {
    m.parts.push(content);
    return m;
  }
  for (const block of list(content)) {
    if (!isObject(block)) {
      continue;
    }
    switch (block.type) {
      case "text":
        m.parts.push(str(block.text));
        break;
      case "image":
        m.parts.push(anthropicSourceMarker(block, "image"));
        break;
      case "document":
        m.parts.push(anthropicSourceMarker(block, "file"));
        break;
      case "tool_use":
        m.toolCalls.push({
          id: str(block.id),
          name: str(block.name),
          arguments: compact(block.input),
        });
        break;
      case "tool_result": {
        const tool = msg("tool", anthropicResultText(block.content));
        tool.toolCallId = str(block.tool_use_id);
        m.tools.push(tool);
        break;
      }
      default:
        // thinking, redacted_thinking and unknown blocks are skipped.
        break;
    }
  }
  return m;
}

/** A system prompt given as a string or as text blocks. */
function systemText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return list(value)
    .filter(isObject)
    .filter((block) => typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function anthropicMessages(data: Json): Msg[] {
  const out: Msg[] = [];
  const system = systemText(data.system);
  if (system) {
    out.push(msg("system", system));
  }
  for (const raw of list(data.messages)) {
    if (isObject(raw)) {
      anthropicBlocks(mapRole(str(raw.role)), raw.content).emit(out);
    }
  }
  return out;
}

function anthropicReply(data: Json): Msg | null {
  if (!Array.isArray(data.content)) {
    return null;
  }
  const blocks = anthropicBlocks("assistant", data.content);
  const m = msg("assistant", blocks.parts.join("\n"));
  m.toolCalls = blocks.toolCalls;
  return m;
}

function geminiParts(role: Role, parts: unknown): BlockMessage {
  const m = new BlockMessage(role);
  for (const part of list(parts)) {
    if (!isObject(part) || part.thought === true) {
      continue;
    }
    const inline = part.inlineData ?? part.inline_data;
    const call = part.functionCall ?? part.function_call;
    const response = part.functionResponse ?? part.function_response;
    if (typeof part.text === "string") {
      m.parts.push(part.text);
    } else if (isObject(inline)) {
      m.parts.push(
        mediaMarker(mimeKind(str(inline.mimeType ?? inline.mime_type)), str(inline.data)),
      );
    } else if (isObject(part.fileData ?? part.file_data)) {
      m.parts.push("[file]");
    } else if (isObject(call)) {
      m.toolCalls.push({ name: str(call.name), arguments: compact(call.args ?? {}) });
    } else if (isObject(response)) {
      const tool = msg("tool", compact(response.response ?? {}));
      tool.name = str(response.name);
      m.tools.push(tool);
    }
  }
  return m;
}

function geminiMessages(data: Json): Msg[] {
  const out: Msg[] = [];
  const instruction = obj(data.systemInstruction ?? data.system_instruction);
  const system = systemText(instruction.parts);
  if (system) {
    out.push(msg("system", system));
  }
  for (const raw of list(data.contents)) {
    if (isObject(raw)) {
      const role = str(raw.role) === "model" ? "assistant" : "user";
      geminiParts(role, raw.parts).emit(out);
    }
  }
  return out;
}

function geminiReply(data: Json): Msg | null {
  const candidate = list(data.candidates)[0];
  if (!isObject(candidate)) {
    return null;
  }
  const blocks = geminiParts("assistant", obj(candidate.content).parts);
  const m = msg("assistant", blocks.parts.join("\n"));
  m.toolCalls = blocks.toolCalls;
  return m;
}

function bedrockSource(block: Json, kind: "image" | "file"): string {
  const bytes = obj(block.source).bytes;
  return typeof bytes === "string" ? mediaMarker(kind, bytes) : `[${kind}]`;
}

function bedrockBlocks(role: Role, content: unknown): BlockMessage {
  const m = new BlockMessage(role);
  for (const block of list(content)) {
    if (!isObject(block)) {
      continue;
    }
    if (typeof block.text === "string") {
      m.parts.push(block.text);
    } else if (isObject(block.image)) {
      m.parts.push(bedrockSource(block.image, "image"));
    } else if (isObject(block.document)) {
      m.parts.push(bedrockSource(block.document, "file"));
    } else if (isObject(block.toolUse)) {
      const use = block.toolUse;
      m.toolCalls.push({
        id: str(use.toolUseId),
        name: str(use.name),
        arguments: compact(use.input ?? {}),
      });
    } else if (isObject(block.toolResult)) {
      const result = block.toolResult;
      const parts: string[] = [];
      for (const item of list(result.content)) {
        if (!isObject(item)) {
          continue;
        }
        if (typeof item.text === "string") {
          parts.push(item.text);
        } else if (item.json !== undefined) {
          parts.push(compact(item.json));
        } else if (isObject(item.image)) {
          parts.push(bedrockSource(item.image, "image"));
        } else if (isObject(item.document)) {
          parts.push(bedrockSource(item.document, "file"));
        }
      }
      const tool = msg("tool", parts.join("\n"));
      tool.toolCallId = str(result.toolUseId);
      m.tools.push(tool);
    }
    // reasoningContent, video and others are skipped.
  }
  return m;
}

function bedrockMessages(data: Json): Msg[] {
  const out: Msg[] = [];
  const system = systemText(data.system);
  if (system) {
    out.push(msg("system", system));
  }
  for (const raw of list(data.messages)) {
    if (isObject(raw)) {
      bedrockBlocks(mapRole(str(raw.role)), raw.content).emit(out);
    }
  }
  return out;
}

function bedrockReply(data: Json): Msg | null {
  const message = obj(data.output).message;
  if (!isObject(message)) {
    return null;
  }
  const blocks = bedrockBlocks("assistant", message.content);
  const m = msg("assistant", blocks.parts.join("\n"));
  m.toolCalls = blocks.toolCalls;
  return m;
}

/** The request's messages, or undefined when it carries no chat content. */
export function requestMessages(api: string, data: unknown): Msg[] | undefined {
  if (!isObject(data)) {
    return undefined;
  }
  switch (api) {
    case OPENAI_CHAT:
      return openaiChatMessages(data, false);
    case OLLAMA:
      return openaiChatMessages(data, true);
    case OPENAI_RESPONSES:
      return responsesMessages(data);
    case ANTHROPIC_MESSAGES:
      return anthropicMessages(data);
    case GEMINI:
      return geminiMessages(data);
    case BEDROCK_CONVERSE:
      return bedrockMessages(data);
    default:
      return undefined;
  }
}

/** The reply of a whole (non-streamed) response body. */
export function bodyReply(api: string, data: unknown): Msg | null {
  if (Array.isArray(data)) {
    // Gemini's non-SSE stream: a JSON array of chunks.
    const builder = new ReplyBuilder(api);
    for (const chunk of data) {
      builder.feed("", chunk);
    }
    return builder.build();
  }
  if (!isObject(data)) {
    return null;
  }
  switch (api) {
    case OPENAI_CHAT:
      return openaiChatReply(data);
    case OLLAMA:
      return ollamaReply(data);
    case OPENAI_RESPONSES:
      return responsesReply(data);
    case ANTHROPIC_MESSAGES:
      return anthropicReply(data);
    case GEMINI:
      return geminiReply(data);
    case BEDROCK_CONVERSE:
      return bedrockReply(data);
    default:
      return null;
  }
}

// ── streams ─────────────────────────────────────────────────────────

type StreamBlock = {
  text: string;
  tool?: { id: string; name: string; args: string; input: unknown };
};

/** JSON streamed in pieces, as compact JSON (as a whole response gives it), else as received. */
function compactStreamed(args: string, input: unknown): string {
  if (!args) {
    return compact(input ?? {});
  }
  try {
    return compact(JSON.parse(args));
  } catch {
    return args;
  }
}

/**
 * The reply of a streamed response, accumulated event by event: OpenAI
 * chat deltas (tool calls by `index`), Ollama and Gemini chunks, Anthropic
 * and Bedrock Converse content blocks, and the Responses API's final
 * `response.completed` (else its text deltas).
 */
export class ReplyBuilder {
  private seen = false;
  private text = "";
  private readonly tools = new Map<number, ApiLensLlmToolCall>();
  private readonly toolList: ApiLensLlmToolCall[] = [];
  private readonly blocks = new Map<number, StreamBlock>();
  private final: Msg | null | undefined;

  constructor(private readonly api: string) {}

  feed(eventName: string, data: unknown): void {
    if (!isObject(data)) {
      return;
    }
    switch (this.api) {
      case OPENAI_CHAT:
        this.openaiChat(data);
        break;
      case OLLAMA:
        if (isObject(data.message)) {
          this.seen = true;
          this.text += str(data.message.content);
          this.toolList.push(...openaiToolCalls(data.message.tool_calls));
        }
        break;
      case GEMINI: {
        const candidate = list(data.candidates)[0];
        if (isObject(candidate)) {
          this.seen = true;
          const blocks = geminiParts("assistant", obj(candidate.content).parts);
          // Chunks are pieces of one text.
          this.text += blocks.parts.join("");
          this.toolList.push(...blocks.toolCalls);
        }
        break;
      }
      case ANTHROPIC_MESSAGES:
        this.anthropic(data);
        break;
      case BEDROCK_CONVERSE:
        this.bedrock(data);
        break;
      case OPENAI_RESPONSES:
        this.responses(eventName, data);
        break;
      default:
        break;
    }
  }

  private openaiChat(data: Json): void {
    for (const choice of list(data.choices)) {
      if (!isObject(choice) || (choice.index !== undefined && choice.index !== 0)) {
        continue;
      }
      this.seen = true;
      const delta = obj(choice.delta);
      this.text += str(delta.content);
      for (const call of list(delta.tool_calls)) {
        if (!isObject(call)) {
          continue;
        }
        const index = typeof call.index === "number" ? call.index : 0;
        const fn = obj(call.function);
        let entry = this.tools.get(index);
        if (!entry) {
          entry = { id: "", name: "", arguments: "" };
          this.tools.set(index, entry);
        }
        entry.id = entry.id || str(call.id);
        entry.name = entry.name || str(fn.name);
        entry.arguments += str(fn.arguments);
      }
    }
  }

  private block(index: unknown): StreamBlock {
    const key = typeof index === "number" ? index : 0;
    let block = this.blocks.get(key);
    if (!block) {
      block = { text: "" };
      this.blocks.set(key, block);
    }
    return block;
  }

  private anthropic(data: Json): void {
    switch (data.type) {
      case "message_start":
        this.seen = true;
        break;
      case "content_block_start": {
        this.seen = true;
        const start = obj(data.content_block);
        const block = this.block(data.index);
        if (start.type === "text") {
          block.text = str(start.text);
        } else if (start.type === "tool_use") {
          block.tool = { id: str(start.id), name: str(start.name), args: "", input: start.input };
        } else {
          // thinking and other blocks: left out of the reply.
          this.blocks.delete(typeof data.index === "number" ? data.index : 0);
        }
        break;
      }
      case "content_block_delta": {
        const delta = obj(data.delta);
        const key = typeof data.index === "number" ? data.index : 0;
        const block = this.blocks.get(key);
        if (!block) {
          break;
        }
        if (delta.type === "text_delta") {
          block.text += str(delta.text);
        } else if (delta.type === "input_json_delta" && block.tool) {
          block.tool.args += str(delta.partial_json);
        }
        break;
      }
      default:
        break;
    }
  }

  private bedrock(data: Json): void {
    if (isObject(data.messageStart)) {
      this.seen = true;
    }
    if (isObject(data.contentBlockStart)) {
      this.seen = true;
      const start = data.contentBlockStart;
      const use = obj(obj(start.start).toolUse);
      const block = this.block(start.contentBlockIndex);
      if (typeof use.name === "string") {
        block.tool = { id: str(use.toolUseId), name: use.name, args: "", input: {} };
      }
    }
    if (isObject(data.contentBlockDelta)) {
      this.seen = true;
      const event = data.contentBlockDelta;
      const delta = obj(event.delta);
      const block = this.block(event.contentBlockIndex);
      if (typeof delta.text === "string") {
        block.text += delta.text;
      } else if (isObject(delta.toolUse) && block.tool) {
        block.tool.args += str(delta.toolUse.input);
      }
    }
  }

  private responses(eventName: string, data: Json): void {
    const kind = str(data.type) || eventName;
    if (kind === "response.completed" || kind === "response.incomplete") {
      this.seen = true;
      this.final = responsesReply(obj(data.response));
    } else if (kind === "response.output_text.delta") {
      this.seen = true;
      this.text += str(data.delta);
    } else if (kind === "response.output_item.done") {
      const item = obj(data.item);
      if (item.type === "function_call") {
        this.seen = true;
        this.toolList.push({
          id: str(item.call_id),
          name: str(item.name),
          arguments: argString(item.arguments),
        });
      }
    }
  }

  build(): Msg | null {
    if (this.final !== undefined) {
      return this.final;
    }
    if (!this.seen) {
      return null;
    }
    const m = msg("assistant", this.text);
    if (this.blocks.size > 0) {
      const texts: string[] = [];
      for (const key of [...this.blocks.keys()].sort((a, b) => a - b)) {
        const block = this.blocks.get(key) as StreamBlock;
        if (block.tool) {
          m.toolCalls.push({
            id: block.tool.id,
            name: block.tool.name,
            arguments: compactStreamed(block.tool.args, block.tool.input),
          });
        } else {
          texts.push(block.text);
        }
      }
      m.text = texts.join("\n");
    }
    for (const key of [...this.tools.keys()].sort((a, b) => a - b)) {
      m.toolCalls.push(this.tools.get(key) as ApiLensLlmToolCall);
    }
    m.toolCalls.push(...this.toolList);
    return m;
  }
}

// ── redaction and caps ──────────────────────────────────────────────

// The key alternatives but the JWT one, tried at one position (sticky).
// Each fails within a few dozen characters.
const KEY_RE =
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}/y;
// Where one of them can start (its first character).
const KEY_START = /[sprAgx]/;

function isLocal(c: number): boolean {
  // [A-Za-z0-9._%+-]
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2e ||
    c === 0x5f ||
    c === 0x25 ||
    c === 0x2b ||
    c === 0x2d
  );
}

function isDomain(c: number): boolean {
  // [A-Za-z0-9.-]
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2e ||
    c === 0x2d
  );
}

function isToken(c: number): boolean {
  // [A-Za-z0-9_-]
  return (
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x5f ||
    c === 0x2d
  );
}

/** `\b`'s word characters: `[A-Za-z0-9_]`. */
function isWord(c: number): boolean {
  return isToken(c) && c !== 0x2d;
}

/** End of the run of `[A-Za-z0-9_-]` from `start`, remembered per run (one per JWT segment). */
class TokenRuns {
  private from = -1;
  private end = -1;

  endOf(text: string, start: number): number {
    if (this.from !== -1 && start >= this.from && start <= this.end) {
      return this.end;
    }
    let end = start;
    while (end < text.length && isToken(text.charCodeAt(end))) {
      end += 1;
    }
    this.from = start;
    this.end = end;
    return end;
  }
}

/**
 * End of `\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}` at
 * `at`, or -1. The segment class has no dot, so each segment is its whole
 * run: backtracking cannot find another match. The runs are remembered so
 * many `eyJ` in one run cost one scan of it.
 */
function jwtEnd(text: string, at: number, runs: TokenRuns[]): number {
  if (!text.startsWith("eyJ", at) || (at > 0 && isWord(text.charCodeAt(at - 1)))) {
    return -1;
  }
  let start = at + 3;
  for (let segment = 0; segment < 3; segment += 1) {
    const end = runs[segment].endOf(text, start);
    if (end - start < 8) {
      return -1;
    }
    if (segment === 2) {
      return end;
    }
    if (text.charCodeAt(end) !== 0x2e) {
      return -1;
    }
    start = end + 1;
  }
  return -1;
}

function isLetter(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
}

/**
 * End of `[A-Za-z0-9.-]+\.[A-Za-z]{2,}` matched at `start` (as a
 * backtracking engine finds it: the last dot that works), or -1.
 */
function domainEnd(text: string, start: number): number {
  let run = start;
  while (run < text.length && isDomain(text.charCodeAt(run))) {
    run += 1;
  }
  for (let dot = run - 1; dot > start; dot -= 1) {
    if (
      text.charCodeAt(dot) === 0x2e &&
      isLetter(text.charCodeAt(dot + 1)) &&
      isLetter(text.charCodeAt(dot + 2))
    ) {
      let end = dot + 3;
      while (end < text.length && isLetter(text.charCodeAt(end))) {
        end += 1;
      }
      return end;
    }
  }
  return -1;
}

// A JSON escape: a backslash and one of n r t b f, or u + 4 hex digits.
const ESCAPE_RE = /\\(?:[nrtbf]|u[0-9A-Fa-f]{4})/g;

/**
 * `text` with each JSON escape (`\n`, `\u000a`, ...) replaced by as many
 * spaces (contract v3 B1): same length, so a match's span in the view is its
 * span in the text, and an escape is a word boundary (`done\nsk-...`).
 */
export function escapeView(text: string): string {
  return text.includes("\\") ? text.replace(ESCAPE_RE, (m) => " ".repeat(m.length)) : text;
}

/**
 * Emails and API keys in `text` as `[redacted]`, matched on its escape view
 * (`escapeView`) and replaced in the text: exactly the regex
 * `new RegExp(SECRET_PATTERN, "g")` run on the view, in linear time. The regex itself backtracks quadratically on a long run of
 * email-local characters with no `@` (a hex blob, a long token), which on a
 * multi-MB tool result would stall the app's event loop.
 *
 * Why it is the same: every alternative matches only characters of
 * `[A-Za-z0-9._%+-]` (the email local part's class, `L`). An email starting
 * anywhere in a run of `L` takes the whole rest of the run (`@` is not in
 * `L`), so it matches iff the run is followed by `@` and a domain, and then
 * from the first position the scan reaches in the run. Where it does not,
 * the other alternatives are tried position by position, as the regex does
 * (the JWT one by its runs, see `jwtEnd`).
 */
export function redactSecrets(original: string): string {
  if (!original) {
    return original;
  }
  // Matched on the view, cut from the original (same length).
  const text = escapeView(original);
  const runs = [new TokenRuns(), new TokenRuns(), new TokenRuns()];
  let out = "";
  let last = 0;
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    if (!isLocal(text.charCodeAt(pos))) {
      pos += 1;
      continue;
    }
    let runEnd = pos;
    while (runEnd < n && isLocal(text.charCodeAt(runEnd))) {
      runEnd += 1;
    }
    const emailEnd = text.charCodeAt(runEnd) === 0x40 ? domainEnd(text, runEnd + 1) : -1;
    if (emailEnd !== -1) {
      out += original.slice(last, pos) + REDACTED;
      last = pos = emailEnd;
      continue;
    }
    while (pos < runEnd) {
      let end = -1;
      if (KEY_START.test(text[pos])) {
        KEY_RE.lastIndex = pos;
        const m = KEY_RE.exec(text);
        end = m && m[0].length > 0 ? pos + m[0].length : -1;
      } else if (text.charCodeAt(pos) === 0x65) {
        end = jwtEnd(text, pos, runs);
      }
      if (end !== -1) {
        out += original.slice(last, pos) + REDACTED;
        last = pos = end;
        continue;
      }
      pos += 1;
    }
  }
  return last === 0 ? original : out + original.slice(last);
}

/** UTF-8 length of `text` (a lone surrogate counts 3, as U+FFFD). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      n += 1;
    } else if (c < 0x800) {
      n += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        n += 4;
        i += 1;
      } else {
        n += 3;
      }
    } else {
      n += 3;
    }
  }
  return n;
}

/** The longest prefix of `text` whose UTF-8 is at most `limit` bytes (never splits a code point). */
export function utf8Prefix(text: string, limit: number): string {
  let n = 0;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    let bytes = 3;
    let units = 1;
    if (c < 0x80) {
      bytes = 1;
    } else if (c < 0x800) {
      bytes = 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes = 4;
        units = 2;
      }
    }
    if (n + bytes > limit) {
      break;
    }
    n += bytes;
    i += units;
  }
  return text.slice(0, i);
}

/** Caps strings, reply first, against one call's byte budget. */
class Capper {
  private budget = MAX_CONTENT_CALL_BYTES;
  truncated = false;

  /** `[kept text, whether it was cut]`. */
  cut(text: string): [string, boolean] {
    const limit = Math.min(MAX_CONTENT_STRING_BYTES, this.budget);
    const size = utf8Length(text);
    if (size <= limit) {
      this.budget -= size;
      return [text, false];
    }
    const kept = utf8Prefix(text, limit);
    this.budget -= utf8Length(kept);
    this.truncated = true;
    return [kept + TRUNCATED_MARKER, true];
  }
}

let builtIn: Redactor | undefined;

/** JSON decoded inside string values down to this depth (contract v3 B3). */
const MAX_NESTED_JSON = 3;

/** Deep equality of parsed JSON values (whether a walk changed anything). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => sameJson(value, b[i]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) {
    return false;
  }
  return keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
}

/**
 * A parsed JSON value, redacted (contract v3 B3): every object key gets the
 * secret scan; with `fields` (tool arguments and results), a member whose
 * ORIGINAL key matches the body-field patterns and whose value is not null
 * or a boolean has its value (containers included) masked whole; every
 * string value goes through `jsonText` at the same depth.
 */
function walkJson(node: unknown, fields: RegExp | undefined, depth: number): unknown {
  if (typeof node === "string") {
    return jsonText(node, fields, depth);
  }
  if (Array.isArray(node)) {
    return node.map((value) => walkJson(value, fields, depth));
  }
  if (node !== null && typeof node === "object") {
    // Null prototype: a "__proto__" key from the payload stays a plain key.
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(node)) {
      const name = redactSecrets(key);
      if (fields && value !== null && typeof value !== "boolean" && fields.test(key)) {
        out[name] = REDACTED;
      } else {
        out[name] = walkJson(value, fields, depth);
      }
    }
    return out;
  }
  return node;
}

/**
 * A decoded string value at `depth`: JSON inside it (an object or array) is
 * walked one level deeper while `depth < MAX_NESTED_JSON`, and put back
 * compactly only when something changed (else kept byte for byte); anything
 * else, or deeper, gets the escape-aware secret scan.
 */
function jsonText(text: string, fields: RegExp | undefined, depth: number): string {
  if (depth < MAX_NESTED_JSON) {
    const trimmed = text.trim();
    const first = trimmed.charAt(0);
    if (first === "{" || first === "[") {
      let inner: unknown;
      let parsed = true;
      try {
        inner = JSON.parse(trimmed);
      } catch {
        parsed = false;
      }
      if (parsed) {
        const walked = walkJson(inner, fields, depth + 1);
        return sameJson(walked, inner) ? text : JSON.stringify(walked);
      }
    }
  }
  return redactSecrets(text);
}

/**
 * One text or arguments, redacted (contract v2 A1, v3 B3). A text that,
 * trimmed, parses as a JSON object, array or string is walked at depth 1 and
 * re-serialised compactly only when something changed (else kept byte for
 * byte); anything else gets the escape-aware scan of its raw text, so no
 * text is left unscanned.
 */
function redactText(text: string, fields: RegExp | undefined): string {
  const trimmed = text.trim();
  const first = trimmed.charAt(0);
  if (first === "{" || first === "[" || first === '"') {
    let data: unknown;
    let parsed = true;
    try {
      data = JSON.parse(trimmed);
    } catch {
      parsed = false;
    }
    if (parsed) {
      const walked =
        typeof data === "string" ? jsonText(data, fields, 1) : walkJson(data, fields, 1);
      return sameJson(walked, data) ? text : JSON.stringify(walked);
    }
  }
  return redactSecrets(text);
}

/** Body-field rules (tool arguments and tool results only) and the secret pattern. */
function redactMessage(m: Msg, given: Redactor | undefined): void {
  builtIn ??= new Redactor();
  const fields = (given ?? builtIn).bodyFields;
  for (const call of m.toolCalls) {
    call.arguments = redactText(call.arguments, fields);
  }
  m.text = redactText(m.text, m.role === "tool" ? fields : undefined);
}

function finishMessage(m: Msg, capper: Capper): ApiLensLlmMessage {
  const [text, textCut] = capper.cut(m.text);
  const out: ApiLensLlmMessage = { role: m.role, text };
  let cut = textCut;
  if (m.name) {
    out.name = m.name;
  }
  if (m.toolCallId) {
    out.tool_call_id = m.toolCallId;
  }
  if (m.toolCalls.length > 0) {
    out.tool_calls = m.toolCalls.map((call) => {
      const [args, argsCut] = capper.cut(call.arguments);
      cut = cut || argsCut;
      const tool: ApiLensLlmToolCall = { name: call.name, arguments: args };
      if (call.id) {
        return { id: call.id, ...tool };
      }
      return tool;
    });
  }
  if (cut) {
    out.truncated = true;
  }
  return out;
}

/**
 * The wire `content`: redacted, then capped. The budget goes to the reply,
 * then the system prompt (the first message, when it is one), then the
 * other messages from the newest to the oldest, so the oldest turns are cut
 * first (amendment A2); the output keeps the messages in order.
 */
export function buildContent(
  messages: Msg[],
  reply: Msg | null,
  redactor: Redactor | undefined,
): ApiLensLlmContent {
  for (const m of messages) {
    redactMessage(m, redactor);
  }
  if (reply) {
    redactMessage(reply, redactor);
  }
  const capper = new Capper();
  const replyOut = reply ? finishMessage(reply, capper) : null;
  const out: ApiLensLlmMessage[] = new Array(messages.length);
  let oldest = 0;
  if (messages.length > 0 && messages[0].role === "system") {
    out[0] = finishMessage(messages[0], capper);
    oldest = 1;
  }
  for (let i = messages.length - 1; i >= oldest; i -= 1) {
    out[i] = finishMessage(messages[i], capper);
  }
  return { messages: out, reply: replyOut, truncated: capper.truncated };
}

/** UTF-8 bytes of a content's texts and arguments (what the caps count). */
export function contentBytes(content: ApiLensLlmContent): number {
  let total = 0;
  for (const m of content.reply ? [...content.messages, content.reply] : content.messages) {
    total += utf8Length(m.text);
    for (const call of m.tool_calls ?? []) {
      total += utf8Length(call.arguments);
    }
  }
  return total;
}

// ── one call's capture ──────────────────────────────────────────────

/**
 * The content of one LLM call: the request body (parsed into messages, and
 * its raw bytes let go, once the response arrives) and the streamed reply.
 * A failure at any step turns it off for the call: the record goes without
 * `content`.
 */
export class ContentCapture {
  private request?: Uint8Array | string;
  private messages?: Msg[];
  private readonly reply: ReplyBuilder;
  private broken = false;

  constructor(
    readonly api: string,
    private readonly redactor: Redactor | undefined,
  ) {
    this.reply = new ReplyBuilder(api);
  }

  /** The request body as sent (a body over `MAX_CONTENT_REQUEST_BYTES` turns content off). */
  setRequest(body: Uint8Array | string | undefined): void {
    if (body === undefined || body.length > MAX_CONTENT_REQUEST_BYTES) {
      this.broken = true;
      return;
    }
    this.request = body;
  }

  /** Whether the raw request bytes are still held (until `prepare`). */
  get holdsRawRequest(): boolean {
    return this.request !== undefined;
  }

  /**
   * Parse the request into its messages (media become markers) and let the
   * raw bytes go. Called when the response arrives, after the request went
   * out, so the app's call is not delayed; `build` calls it if needed.
   */
  prepare(): void {
    if (this.broken || this.request === undefined) {
      return;
    }
    const raw = this.request;
    this.request = undefined;
    try {
      const data: unknown = JSON.parse(typeof raw === "string" ? raw : decoder.decode(raw));
      this.messages = requestMessages(this.api, data);
      if (!this.messages) {
        this.broken = true;
      }
    } catch {
      this.broken = true;
    }
  }

  /** One streamed event (an SSE `data`, an NDJSON line, a Bedrock event). */
  feed(eventName: string, data: unknown): void {
    if (this.broken) {
      return;
    }
    try {
      this.reply.feed(eventName, data);
    } catch {
      this.broken = true;
    }
  }

  /**
   * The content, or undefined when there is none (no readable request, a
   * failure). `failed`: the call failed, so there is no reply. `body`: the
   * parsed whole response body, when it was not streamed.
   */
  build(failed: boolean, body: unknown): ApiLensLlmContent | undefined {
    this.prepare();
    const messages = this.messages;
    this.messages = undefined;
    if (this.broken || !messages) {
      return undefined;
    }
    try {
      let reply: Msg | null = null;
      if (!failed) {
        reply = body !== undefined ? bodyReply(this.api, body) : this.reply.build();
      }
      return buildContent(messages, reply, this.redactor);
    } catch {
      return undefined;
    }
  }
}

/**
 * A content capture for a call to `target`, when the recorder the call
 * goes to has `captureLlmContent` on and the operation is chat-like. None
 * for a call started in a request already sampled out (amendment A4): no
 * body copy, no stream accumulation. An error that later keeps the request
 * does not bring that content back.
 */
export function contentFor(target: Target): ContentCapture | undefined {
  try {
    if (!CONTENT_APIS.has(target.api) || currentScope().request?.sampled === false) {
      return undefined;
    }
    const recorder = currentRecorder();
    if (!recorder?.captureContent) {
      return undefined;
    }
    return new ContentCapture(target.api, recorder.contentRedactor);
  } catch {
    return undefined;
  }
}

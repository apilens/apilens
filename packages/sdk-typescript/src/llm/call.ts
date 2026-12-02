/**
 * One LLM call from request to finished record. Port of the Python SDK's
 * `apilens.client.llm._call`.
 *
 * An `LlmCall` is created when an outbound request is recognised as an LLM
 * call, fed the response (a whole body, or stream chunks as the app reads
 * them) and finished exactly once: at the end of the body, when the app
 * cancels or abandons a stream, or when the request fails. Every method
 * swallows its own errors: a parser bug must cost a record, never the app's
 * call (spec A19).
 */

import type { ApiLensLlmCallRecord } from "../types.js";
import type { ContentCapture } from "./content.js";
import { captureOrigin, dispatch, type Origin } from "./context.js";
import { EventStreamReader } from "./eventstream.js";
import {
  awsErrorCode,
  BEDROCK_CONVERSE,
  BEDROCK_INVOKE,
  errorCode,
  errorType,
  feedBedrockConverseEvent,
  feedBedrockInvokeChunk,
  feedEvent,
  isObject,
  OPENAI_IMAGES,
  parseBody,
  type RequestInfo,
  type Target,
  Usage,
} from "./providers.js";

/** Largest body read for usage; a bigger one is recorded without it. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/**
 * Characters per token when a stream reports no usage (a rough, documented
 * estimate; such records are flagged `usage_estimated`).
 */
export const CHARS_PER_TOKEN = 4;

type Mode = "json" | "sse" | "ndjson" | "eventstream";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const NEWLINE = 0x0a;

/** A response header by lower-case name ("" when absent). */
export type HeaderLookup = (name: string) => string | null | undefined;

export type LlmCallOptions = {
  traceId?: string;
  /** The span id of the call's outbound HTTP span, read when the call finishes. */
  spanId?: () => string;
  attempt?: number;
  /** The prompt and reply, with `captureLlmContent` on (see content.ts). */
  content?: ContentCapture;
};

export class LlmCall {
  readonly target: Target;
  readonly request: RequestInfo;
  readonly attempt: number;
  readonly origin: Origin;
  statusCode = 0;
  usage = new Usage();
  ttftMs: number | null = null;
  streaming: boolean;

  private readonly traceId: string;
  private readonly spanId?: () => string;
  readonly content?: ContentCapture;
  private readonly started = performance.now();
  private readonly startedWall = new Date();
  private mode: Mode = "json";
  private buf: Uint8Array[] = [];
  private size = 0;
  private tooBig = false;
  private done = false;
  private sseEvent = "";
  private sseData: string[] = [];
  // The partial line so far, as pieces: joined once its newline arrives, so
  // a long line split over many chunks is not re-copied per chunk.
  private line: Uint8Array[] = [];
  private lineSize = 0;
  private events?: EventStreamReader;
  private costHeader: number | null = null;
  // Bedrock: the request id is the response id; InvokeModel reports tokens in headers.
  private headerResponseId = "";
  private headerUsage?: { input: number; output: number };
  private headerErrorType = "";
  // The stream said it was done ([DONE], a finish reason): a cancel after
  // that is the client library finishing up, not an abort.
  private sawEnd = false;

  constructor(target: Target, request: RequestInfo, options: LlmCallOptions = {}) {
    this.target = target;
    this.request = request;
    this.traceId = options.traceId || "";
    this.spanId = options.spanId;
    this.content = options.content;
    this.attempt = Math.max(Math.trunc(Number(options.attempt) || 1), 1);
    this.streaming = request.stream;
    // What made the call, captured now: the call may finish after its
    // request (a stream read later, or dropped unread).
    this.origin = captureOrigin();
  }

  get finished(): boolean {
    return this.done;
  }

  // ── response headers ──────────────────────────────────────────────

  onResponse(statusCode: number, header: HeaderLookup): void {
    try {
      // The request went out: parse its messages now and let its bytes go.
      this.content?.prepare();
    } catch {
      // Costs the record its content only.
    }
    try {
      this.statusCode = Math.trunc(Number(statusCode) || 0);
      const ctype = String(header("content-type") || "").toLowerCase();
      if (ctype.includes("text/event-stream")) {
        this.mode = "sse";
      } else if (ctype.includes("application/x-ndjson") || ctype.includes("application/jsonl")) {
        this.mode = "ndjson";
      } else if (ctype.includes("application/vnd.amazon.eventstream")) {
        this.mode = "eventstream";
        this.events = new EventStreamReader();
      }
      if (this.mode !== "json") {
        this.streaming = true;
      }
      const cost = header("x-litellm-response-cost");
      if (cost) {
        const value = Number(cost);
        if (Number.isFinite(value) && value >= 0) {
          this.costHeader = value;
        }
      }
      if (this.target.api === BEDROCK_CONVERSE || this.target.api === BEDROCK_INVOKE) {
        this.headerResponseId = String(header("x-amzn-requestid") || "");
        this.headerErrorType = awsErrorCode(header("x-amzn-errortype"));
        const input = header("x-amzn-bedrock-input-token-count");
        if (input) {
          this.headerUsage = {
            input: Math.max(Math.trunc(Number(input) || 0), 0),
            output: Math.max(
              Math.trunc(Number(header("x-amzn-bedrock-output-token-count")) || 0),
              0,
            ),
          };
        }
      }
    } catch {
      // A header we cannot read costs the record that detail only.
    }
  }

  /** Whether the response is a stream (SSE, NDJSON or an AWS event stream). */
  get streamed(): boolean {
    return this.mode !== "json";
  }

  // ── body ──────────────────────────────────────────────────────────

  /** A chunk of the response body, as the app reads it. */
  feed(chunk: Uint8Array | string): void {
    if (this.done || !chunk || chunk.length === 0) {
      return;
    }
    try {
      const bytes = typeof chunk === "string" ? textEncoder.encode(chunk) : chunk;
      if (this.ttftMs === null && this.mode === "json" && this.streaming) {
        this.markOutput();
      }
      if (this.mode === "json" || this.statusCode >= 400) {
        if (this.size + bytes.length > MAX_BODY_BYTES) {
          this.tooBig = true;
          this.buf = [];
          return;
        }
        this.buf.push(bytes);
        this.size += bytes.length;
        return;
      }
      if (this.mode === "eventstream") {
        this.feedEventStream(bytes);
        return;
      }
      this.feedLines(bytes);
    } catch {
      // A parser bug costs the record its usage, never the app's call.
    }
  }

  private feedLines(chunk: Uint8Array): void {
    let rest = chunk;
    while (rest.length > 0) {
      const nl = rest.indexOf(NEWLINE);
      if (nl === -1) {
        if (this.lineSize + rest.length <= MAX_BODY_BYTES) {
          this.line.push(rest);
          this.lineSize += rest.length;
        }
        return;
      }
      const head = rest.subarray(0, nl);
      const raw = this.line.length > 0 ? concat([...this.line, head]) : head;
      this.line = [];
      this.lineSize = 0;
      rest = rest.subarray(nl + 1);
      let text = textDecoder.decode(raw);
      if (text.endsWith("\r")) {
        text = text.slice(0, -1);
      }
      this.lineDone(text);
    }
  }

  private lineDone(line: string): void {
    if (this.mode === "ndjson") {
      if (line.trim()) {
        this.event("", line);
      }
      return;
    }
    if (!line) {
      if (this.sseData.length > 0) {
        this.event(this.sseEvent, this.sseData.join("\n"));
      }
      this.sseEvent = "";
      this.sseData = [];
    } else if (line.startsWith("data:")) {
      this.sseData.push(line.slice(5).replace(/^ +/, ""));
    } else if (line.startsWith("event:")) {
      this.sseEvent = line.slice(6).trim();
    }
  }

  private event(name: string, text: string): void {
    if (text.trim() === "[DONE]") {
      this.sawEnd = true;
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    if (feedEvent(this.usage, this.target.api, name, data)) {
      this.markOutput();
    }
    this.content?.feed(name, data);
  }

  private feedEventStream(bytes: Uint8Array): void {
    for (const message of this.events?.push(bytes) ?? []) {
      const kind = message.headers[":message-type"] || "event";
      if (kind === "exception" || kind === "error") {
        this.usage.errorType =
          errorCode(message.headers[":exception-type"]) ||
          errorCode(message.headers[":error-code"]) ||
          "stream_error";
        continue;
      }
      const eventType = message.headers[":event-type"] || "";
      let payload: unknown;
      try {
        payload = JSON.parse(textDecoder.decode(message.payload));
      } catch {
        continue;
      }
      if (!isObject(payload)) {
        continue;
      }
      if (this.target.api === BEDROCK_CONVERSE) {
        if (feedBedrockConverseEvent(this.usage, { [eventType]: payload })) {
          this.markOutput();
        }
        this.content?.feed(eventType, { [eventType]: payload });
        continue;
      }
      // InvokeModelWithResponseStream: {"bytes": base64 of the model's own chunk}.
      if (typeof payload.bytes === "string") {
        this.markOutput();
        try {
          const chunk: unknown = JSON.parse(textDecoder.decode(base64Bytes(payload.bytes)));
          if (isObject(chunk)) {
            feedBedrockInvokeChunk(this.usage, chunk);
          }
        } catch {
          // Not JSON: no usage from this chunk.
        }
      }
    }
  }

  markOutput(): void {
    if (this.ttftMs === null) {
      this.ttftMs = Math.max(performance.now() - this.started, 0);
    }
  }

  // ── finishing ─────────────────────────────────────────────────────

  /** Build the record and route it; idempotent. */
  finish({
    error,
    reason = "",
    errorType: failure,
    unread = false,
  }: {
    error?: unknown;
    reason?: string;
    /** A failure without an exception of the app's (a copy of the body failed to read). */
    errorType?: string;
    /** The body was not read (a stalled or oversized copy): usage is estimated. */
    unread?: boolean;
  } = {}): void {
    if (this.done) {
      return;
    }
    this.done = true;
    if (reason === "aborted" && (this.sawEnd || (this.usage.finishReason && this.usage.hasUsage))) {
      reason = "";
    }
    let record: ApiLensLlmCallRecord;
    try {
      record = this.record(error, reason, failure, unread);
    } catch {
      return;
    }
    try {
      dispatch(record, this.origin);
    } catch {
      // Telemetry must never break the app.
    }
  }

  private record(
    error: unknown,
    reason: string,
    failure: string | undefined,
    unread: boolean,
  ): ApiLensLlmCallRecord {
    const body = this.buf.length > 0 ? concat(this.buf) : undefined;
    // Read once: the chunks are not kept past the record.
    this.buf = [];
    if (
      (this.mode === "sse" || this.mode === "ndjson") &&
      (this.line.length > 0 || this.sseData.length > 0)
    ) {
      // A last NDJSON line or SSE event without its trailing newline.
      this.feedLines(textEncoder.encode("\n\n"));
    }
    let u = this.usage;
    // The whole response body, parsed (undefined for a stream).
    let parsed: unknown;
    if (this.statusCode >= 400) {
      u.errorType = u.errorType || this.headerErrorType || errorType(this.statusCode, body);
    } else if (body && !this.tooBig) {
      try {
        parsed = JSON.parse(textDecoder.decode(body));
        u = this.usage = parseBody(this.target.api, parsed);
      } catch {
        // Not JSON: recorded without usage.
      }
    }
    if (!u.hasUsage && this.headerUsage) {
      u.hasUsage = true;
      u.input = this.headerUsage.input;
      u.output = this.headerUsage.output;
    }
    const elapsed = Math.max(performance.now() - this.started, 0);
    let spanId = "";
    try {
      spanId = this.spanId?.() || "";
    } catch {
      spanId = "";
    }
    const record: ApiLensLlmCallRecord = {
      timestamp: this.startedWall.toISOString(),
      environment: "",
      project_slug: "",
      app_id: "",
      trace_id: this.traceId,
      span_id: spanId,
      response_id: u.responseId || this.headerResponseId,
      attribution: "",
      method: "",
      path: "",
      consumer_id: "",
      consumer_name: "",
      consumer_group: "",
      job_name: "",
      provider: this.target.provider,
      request_model: this.request.model || defaultModel(this.target, u),
      response_model: u.responseModel,
      operation: this.target.operation,
      service_tier: u.serviceTier || this.request.serviceTier,
      usage: {
        input: u.input,
        cache_read: u.cacheRead,
        cache_write_5m: u.cacheWrite5m,
        cache_write_1h: u.cacheWrite1h,
        output: u.output,
        reasoning: u.reasoning,
        audio_in: u.audioIn,
        audio_out: u.audioOut,
        image_in: u.imageIn,
      },
      units: u.units,
      unit_kind: u.unitKind,
      provider_cost_usd: u.providerCostUsd ?? this.costHeader,
      status: "ok",
      error_type: "",
      finish_reason: (reason || u.finishReason || "").slice(0, 128),
      attempt: this.attempt,
      streaming: this.streaming,
      usage_estimated: false,
      after_response: false,
      duration_ms: elapsed,
      ttft_ms: this.streaming ? this.ttftMs : null,
      agent_name: "",
      conversation_id: "",
      tool_calls: [...u.toolCalls],
      capture_layer: "http",
      sdk: "",
      release: "",
      commit: "",
    };
    if (error !== undefined && error !== null) {
      record.status = "error";
      record.error_type = errorName(error);
    } else if (this.statusCode >= 400 || u.errorType) {
      record.status = "error";
      record.error_type = u.errorType;
    } else if (failure) {
      record.status = "error";
      record.error_type = errorCode(failure) || "stream_error";
    }
    if ((this.streaming || unread) && !u.hasUsage && this.statusCode < 400) {
      // The stream ended without a usage report (no include_usage, or it was
      // cut off), or the body was not read: estimate from the text so cost
      // is not silently 0.
      record.usage_estimated = true;
      record.usage.output = Math.max(
        record.usage.output,
        Math.ceil(u.outputChars / CHARS_PER_TOKEN),
      );
      if (!record.usage.input) {
        record.usage.input = Math.ceil(this.request.promptChars / CHARS_PER_TOKEN);
      }
    }
    if (this.content) {
      // A failure here costs the record its content only (spec A19).
      try {
        const failed = record.status === "error" || this.tooBig || unread;
        const content = this.content.build(failed, this.mode === "json" ? parsed : undefined);
        if (content) {
          record.content = content;
        }
      } catch {
        // Sent without content.
      }
    }
    return record;
  }
}

/** The error's class name (never its message, which may quote the request). */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name || error.constructor?.name : "";
  return errorCode(name) || "Error";
}

/** Whether `error` is the app cancelling the call (an `AbortSignal`). */
export function isAbort(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "AbortError" || (error as { code?: unknown } | null)?.code === "ABORT_ERR";
}

/**
 * A model for a call that named none (ingest needs one): OpenAI's images API
 * defaults to dall-e-2; anything else, whose response named no model either,
 * is recorded as unknown (and stays unpriced).
 */
function defaultModel(target: Target, usage: Usage): string {
  if (usage.responseModel) {
    return "";
  }
  if (target.api === OPENAI_IMAGES) {
    return "dall-e-2";
  }
  return "unknown";
}

export function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) {
    return parts[0];
  }
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function base64Bytes(text: string): Uint8Array {
  const g = globalThis as {
    Buffer?: { from(s: string, e: string): Uint8Array };
    atob?: (s: string) => string;
  };
  if (g.Buffer) {
    return g.Buffer.from(text, "base64");
  }
  const binary = g.atob ? g.atob(text) : "";
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

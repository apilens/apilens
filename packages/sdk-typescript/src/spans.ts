/**
 * Span and error-log capture: what happened inside a request. Port of the
 * Python SDK's `apilens.client.spans`.
 *
 * Spans are automatic; there is no manual span API. The middleware records a
 * root `server` span per request, and outbound calls made with `http` /
 * `https` (`request`, `get`) or `fetch` / undici while handling it become
 * child `http` spans, with `traceparent` propagated downstream. `fetch` and
 * undici are observed through their `diagnostics_channel` events; `http` /
 * `https` are wrapped once per process.
 *
 * When a request fails (the handler threw, or a 5xx response) the
 * middleware also emits one log correlated to the trace, with the stack when
 * there was an error: ERROR for a 5xx, WARN for a thrown error the app
 * answered below 500. That is the only thing sent to `/v1/logs`; it is not a
 * general logging API. A failed request is never sampled out.
 *
 * `captureSpans: false` (or `APILENS_CAPTURE_SPANS=false`, which wins over
 * code) turns off trace ids, spans and propagation, never the error log (it
 * is then sent without a trace id).
 */

import type * as diagnosticsChannel from "node:diagnostics_channel";
import type * as http from "node:http";
import type * as https from "node:https";
import type * as nodeModule from "node:module";

import type { ApiLensClient } from "./client.js";
import { builtin, processEnv } from "./runtime.js";
import { buildTracestate } from "./sampling.js";
import {
  currentTraceContext,
  formatTraceparent,
  generateSpanId,
  type ChildSpan,
  type SpanSink,
  type TraceContext,
} from "./trace.js";
import { MAX_DB_STATEMENT_CHARS } from "./db.js";
import { DepSummary, type DependencyCall } from "./deps.js";
import { matchTarget } from "./llm/providers.js";
import { llmSettings } from "./llm/settings.js";
import { exceptionContent, MAX_EXCEPTION_PAYLOAD_CHARS, truncateHeadTail } from "./exception.js";
import type { ApiLensDependency, ApiLensLogRecord, ApiLensSpanRecord } from "./types.js";

export const ENV_CAPTURE_SPANS = "APILENS_CAPTURE_SPANS";

const MAX_ATTRIBUTES = 32;
const MAX_ATTRIBUTE_VALUE_CHARS = 512;
const MAX_NAME_CHARS = 256;
const MAX_URL_CHARS = 512;
const MAX_LOG_MESSAGE_CHARS = 4000;
/**
 * Child spans kept per request (D8). Spans past it are dropped and counted
 * as `span_cap` drops when the request is sent.
 */
export const MAX_SPANS_PER_REQUEST = 2000;
/** @deprecated Use `MAX_SPANS_PER_REQUEST`. */
export const MAX_PENDING_SPANS = MAX_SPANS_PER_REQUEST;
/** Attributes allowed past `MAX_ATTRIBUTE_VALUE_CHARS`. */
const LONG_ATTRIBUTE_CHARS: Readonly<Record<string, number>> = { "db.statement": MAX_DB_STATEMENT_CHARS };

/**
 * Process-wide kill switch: false when `APILENS_CAPTURE_SPANS` is set to
 * `0`/`false`/`no`/`off`. It only turns spans off; `captureSpans: true` in
 * code never overrides it.
 */
export function envSpansEnabled(): boolean {
  const raw = processEnv()[ENV_CAPTURE_SPANS];
  if (raw === undefined) {
    return true;
  }
  return !["0", "false", "no", "off", "disabled"].includes(raw.trim().toLowerCase());
}

/**
 * String-valued attributes, at most 32, values cut to 512 characters
 * (`db.statement`: 2 KiB).
 */
export function cleanAttributes(attributes: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attributes) {
    return out;
  }
  for (const [key, value] of Object.entries(attributes)) {
    if (Object.keys(out).length >= MAX_ATTRIBUTES) {
      break;
    }
    const name = String(key || "").trim();
    if (!name || (typeof value === "object" && value !== null)) {
      continue;
    }
    out[name] = String(value ?? "").slice(0, LONG_ATTRIBUTE_CHARS[name] ?? MAX_ATTRIBUTE_VALUE_CHARS);
  }
  return out;
}

/** URL without query string or userinfo: span names must not leak secrets. */
export function stripUrl(url: string): string {
  let text = String(url || "");
  const cut = text.search(/[?#]/);
  if (cut !== -1) {
    text = text.slice(0, cut);
  }
  const scheme = text.indexOf("://");
  if (scheme !== -1) {
    const rest = text.slice(scheme + 3);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const at = authority.lastIndexOf("@");
    if (at !== -1) {
      text = text.slice(0, scheme + 3) + rest.slice(at + 1);
    }
  }
  return text.slice(0, MAX_URL_CHARS);
}

/** The request a span belongs to: its endpoint and consumer, known when it ends. */
export type SpanStamp = {
  rootMethod: string;
  /** Route template (`/orders/{id}`). */
  rootPath: string;
  consumerId: string;
  consumerGroup: string;
  /**
   * The probability that the request's detail was stored (ADR 0018), sent as
   * `sample_rate` when it is not 1.
   */
  sampleRate?: number;
};

/** `sample_rate` for the wire: only a rate in (0, 1), since absent means 1. */
function wireSampleRate(rate: number | undefined): { sample_rate?: number } {
  return typeof rate === "number" && rate > 0 && rate < 1 ? { sample_rate: rate } : {};
}

/** Where one middleware's spans and error logs go. */
export class SpanRecorder {
  constructor(
    readonly client: ApiLensClient,
    readonly appId: string,
    readonly environment: string,
    readonly serviceName: string,
  ) {}

  /**
   * Queue one finished span of `ctx`'s trace. `stamp` is the request it was
   * emitted in (attribution `request`).
   */
  span(
    ctx: TraceContext,
    span: {
      spanId: string;
      parentSpanId: string;
      name: string;
      kind: string;
      startedAt: Date;
      durationMs: number;
      status: "ok" | "error";
      statusCode: number;
      attributes?: Record<string, unknown>;
    },
    stamp?: SpanStamp,
  ): void {
    const record: ApiLensSpanRecord = {
      timestamp: span.startedAt.toISOString(),
      environment: this.environment,
      project_slug: this.client.config.projectSlug,
      app_id: this.appId,
      trace_id: ctx.traceId,
      span_id: span.spanId,
      parent_span_id: span.parentSpanId,
      name: String(span.name || "").slice(0, MAX_NAME_CHARS),
      kind: String(span.kind || "internal").toLowerCase().slice(0, 16),
      service_name: this.serviceName,
      duration_ms: Math.max(Number(span.durationMs) || 0, 0),
      status: span.status === "error" ? "error" : "ok",
      status_code: Math.max(Math.trunc(Number(span.statusCode) || 0), 0),
      attributes: cleanAttributes(span.attributes),
      release: "",
      commit: "",
      ...(stamp
        ? {
            attribution: "request" as const,
            root_method: String(stamp.rootMethod || "").toUpperCase(),
            root_path: stamp.rootPath || "",
            consumer_id: stamp.consumerId || "",
            consumer_group: stamp.consumerGroup || "",
            ...wireSampleRate(stamp.sampleRate),
          }
        : {}),
    };
    this.client.captureSpan(record);
  }

  /**
   * Queue one error log (ERROR unless `level` says otherwise), correlated to
   * `ctx`'s request span when there is a trace (spans on).
   */
  errorLog(
    ctx: TraceContext | undefined,
    log: {
      level?: "ERROR" | "WARN";
      message: string;
      payload: string;
      loggerName: string;
      /** `exception.type`, `exception.message`, `exception.chain_depth` for a thrown error. */
      attributes?: Record<string, string>;
      method: string;
      path: string;
      statusCode: number;
      consumerId: string;
      consumerName: string;
      consumerGroup: string;
    },
  ): void {
    const record: ApiLensLogRecord = {
      timestamp: new Date().toISOString(),
      environment: this.environment,
      project_slug: this.client.config.projectSlug,
      app_id: this.appId,
      level: log.level || "ERROR",
      message: String(log.message || "").slice(0, MAX_LOG_MESSAGE_CHARS),
      logger_name: log.loggerName || "apilens",
      endpoint_method: String(log.method || "").toUpperCase(),
      endpoint_path: log.path || "",
      status_code: Math.max(Math.trunc(Number(log.statusCode) || 0), 0),
      consumer_id: log.consumerId || "",
      consumer_name: log.consumerName || "",
      consumer_group: log.consumerGroup || "",
      trace_id: ctx?.traceId || "",
      span_id: ctx?.spanId || "",
      payload: truncateHeadTail(String(log.payload || ""), MAX_EXCEPTION_PAYLOAD_CHARS),
      ...(log.attributes ? { attributes: cleanAttributes(log.attributes) } : {}),
      release: "",
      commit: "",
    };
    this.client.captureLog(record);
  }
}

/**
 * The child spans of one request. They are held until the request finishes,
 * then sent only when the request was sampled in (its root span is sent
 * too); spans of work that outlives the response follow the same decision.
 * At most `MAX_SPANS_PER_REQUEST` are kept; the rest of a sent request are
 * counted as `span_cap` drops (spans of a sampled-out request are not drops).
 *
 * It also counts the request's dependency summary (`deps.ts`): every call,
 * whatever happens to its span, until the request is recorded.
 */
export class RequestSpans implements SpanSink {
  private pending: ChildSpan[] = [];
  private decided = false;
  private keep = false;
  private ctx?: TraceContext;
  /** Child spans seen so far, kept or not. */
  private seen = 0;
  /** Spans past the cap while the request was undecided. */
  private overflow = 0;
  /** The request's endpoint and consumer, put on every span it sends. */
  private stamp?: SpanStamp;
  private deps?: DepSummary;

  constructor(
    private readonly recorder: SpanRecorder,
    private readonly maxSpans: number = MAX_SPANS_PER_REQUEST,
    private readonly countDependencies: boolean = true,
  ) {}

  bind(ctx: TraceContext): void {
    this.ctx = ctx;
  }

  childSpan(span: ChildSpan): void {
    if (this.decided && !this.keep) {
      return;
    }
    this.seen += 1;
    if (this.seen > this.maxSpans) {
      if (this.decided) {
        this.countCapDrops(1);
      } else {
        this.overflow += 1;
      }
      return;
    }
    if (!this.decided) {
      this.pending.push(span);
      return;
    }
    this.emit(span);
  }

  /** Count one finished call (not after the request was recorded). */
  dependency(call: DependencyCall): void {
    if (!this.countDependencies || this.decided) {
      return;
    }
    this.deps ??= new DepSummary();
    this.deps.add(call);
  }

  /** The dependency groups counted so far, as sent in `deps` (undefined when none). */
  dependencies(): ApiLensDependency[] | undefined {
    const wire = this.deps?.toWire();
    return wire && wire.length > 0 ? wire : undefined;
  }

  /**
   * The request finished: send (`keep`) or discard its child spans. `stamp`
   * goes on each of them, the ones that finish later too.
   */
  finish(keep: boolean, stamp?: SpanStamp): void {
    this.decided = true;
    this.keep = keep;
    this.stamp = stamp;
    const pending = this.pending;
    const overflow = this.overflow;
    this.pending = [];
    this.overflow = 0;
    if (keep) {
      for (const span of pending) {
        this.emit(span);
      }
      this.countCapDrops(overflow);
    }
  }

  private countCapDrops(count: number): void {
    if (count <= 0) {
      return;
    }
    try {
      this.recorder.client.reportDrop("spans", "span_cap", count);
    } catch {
      // Never break the request over drop bookkeeping.
    }
  }

  private emit(span: ChildSpan): void {
    if (!this.ctx) {
      return;
    }
    this.recorder.span(this.ctx, { ...span, parentSpanId: this.ctx.spanId }, this.stamp);
  }
}

// ── Outbound HTTP auto-instrumentation ──────────────────────────────────────

/** An outbound call in flight: finished once with its status. */
type OutboundCall = {
  ctx: TraceContext;
  spanId: string;
  method: string;
  url: string;
  startedAt: Date;
  t0: number;
  done: boolean;
};

function beginCall(ctx: TraceContext, method: string, url: string): OutboundCall {
  return {
    ctx,
    spanId: generateSpanId(),
    method: String(method || "GET").toUpperCase(),
    url: stripUrl(url),
    startedAt: new Date(),
    t0: performance.now(),
    done: false,
  };
}

/** Whether `url` is a call to an LLM provider: those have their own records. */
function isLlmCall(url: string): boolean {
  if (!llmSettings.enabled) {
    return false;
  }
  const rest = url.slice(url.indexOf("://") + 3);
  const slash = rest.indexOf("/");
  const host = slash === -1 ? rest : rest.slice(0, slash);
  return matchTarget(host, slash === -1 ? "/" : rest.slice(slash), llmSettings.hosts) !== undefined;
}

function finishCall(call: OutboundCall, statusCode: number, error: boolean): void {
  if (call.done) {
    return;
  }
  call.done = true;
  try {
    const durationMs = Math.max(performance.now() - call.t0, 0);
    const failed = error || statusCode >= 500;
    // Counted before sampling decides whether the span below is kept.
    if (call.ctx.sink?.dependency && !isLlmCall(call.url)) {
      call.ctx.sink.dependency({
        kind: "http",
        target: call.url,
        operation: call.method,
        durationMs,
        error: failed,
      });
    }
    call.ctx.sink?.childSpan({
      spanId: call.spanId,
      name: `${call.method} ${call.url}`,
      kind: "http",
      startedAt: call.startedAt,
      durationMs,
      status: failed ? "error" : "ok",
      statusCode,
      attributes: {
        "http.method": call.method,
        "http.url": call.url,
        ...(statusCode ? { "http.status_code": String(statusCode) } : {}),
      },
    });
  } catch {
    // Never break the caller's request over span bookkeeping.
  }
}

type RequestFn = (...args: unknown[]) => http.ClientRequest;

const WRAPPED = Symbol.for("apilens.wrapped");

function traceClientRequest(req: http.ClientRequest, ctx: TraceContext): void {
  const host = String(req.getHeader("host") || req.host || "");
  const protocol = String(req.protocol || "http:");
  const call = beginCall(ctx, req.method, `${protocol}//${host}${req.path || "/"}`);
  if (!req.headersSent && req.getHeader("traceparent") === undefined) {
    req.setHeader("traceparent", formatTraceparent(ctx.traceId, call.spanId, ctx.sampled !== false));
    if (ctx.sampleRate !== undefined) {
      // The trace's rate, so the callee keeps or drops the same traces.
      const existing = req.getHeader("tracestate");
      req.setHeader(
        "tracestate",
        buildTracestate(ctx.sampleRate, typeof existing === "number" ? String(existing) : existing),
      );
    }
  }
  // Wrapping emit instead of adding listeners keeps Node's semantics: an
  // unhandled 'error' still throws, an unread response is still dumped.
  const emit = req.emit;
  req.emit = function patchedEmit(this: http.ClientRequest, event: string | symbol, ...args: unknown[]): boolean {
    if (event === "response") {
      finishCall(call, Number((args[0] as http.IncomingMessage | undefined)?.statusCode) || 0, false);
    } else if (event === "error" || event === "close") {
      finishCall(call, 0, true);
    }
    return emit.call(this, event, ...args);
  } as typeof req.emit;
}

function wrapRequest(original: RequestFn): RequestFn {
  const wrapped = function apilensRequest(this: unknown, ...args: unknown[]): http.ClientRequest {
    const ctx = currentTraceContext();
    const req = original.apply(this, args);
    if (ctx?.sink) {
      try {
        traceClientRequest(req, ctx);
      } catch {
        // Instrumentation must never fail the call.
      }
    }
    return req;
  };
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  return wrapped;
}

function patchModule(mod: typeof http | typeof https): void {
  const current = mod.request as unknown as RequestFn & { [WRAPPED]?: boolean };
  if (current[WRAPPED]) {
    return;
  }
  const request = wrapRequest(current);
  // Same as Node's own `get`: request + end, through the wrapped request.
  const get = function apilensGet(this: unknown, ...args: unknown[]): http.ClientRequest {
    const req = request.apply(this, args);
    req.end();
    return req;
  };
  Object.defineProperty(get, WRAPPED, { value: true });
  (mod as { request: unknown }).request = request;
  (mod as { get: unknown }).get = get;
}

type UndiciRequest = {
  method?: string;
  origin?: string | URL;
  path?: string;
  headers?: string | string[];
  addHeader?: (name: string, value: string) => unknown;
};

const undiciCalls = new WeakMap<object, OutboundCall>();

function hasHeader(headers: string | string[] | undefined, name: string): boolean {
  if (Array.isArray(headers)) {
    return headers.some((value, i) => i % 2 === 0 && String(value).toLowerCase() === name);
  }
  if (typeof headers === "string") {
    return headers.toLowerCase().split("\r\n").some((line) => line.startsWith(`${name}:`));
  }
  return false;
}

/**
 * Put `tracestate: apilens=r:<rate>` on an undici request, in front of the
 * members of a `tracestate` the caller already set (its own `apilens`
 * member replaced).
 */
function setUndiciTracestate(request: UndiciRequest, rate: number): void {
  const headers = request.headers;
  if (Array.isArray(headers)) {
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === "tracestate") {
        headers[i + 1] = buildTracestate(rate, String(headers[i + 1]));
        return;
      }
    }
  } else if (typeof headers === "string" && hasHeader(headers, "tracestate")) {
    const lines = headers.split("\r\n");
    const at = lines.findIndex((line) => line.toLowerCase().startsWith("tracestate:"));
    lines[at] = `tracestate: ${buildTracestate(rate, lines[at].slice("tracestate:".length))}`;
    request.headers = lines.join("\r\n");
    return;
  }
  request.addHeader?.("tracestate", buildTracestate(rate));
}

function onUndiciCreate(message: unknown): void {
  const request = (message as { request?: UndiciRequest } | undefined)?.request;
  const ctx = currentTraceContext();
  if (!request || !ctx?.sink) {
    return;
  }
  try {
    const call = beginCall(ctx, request.method || "GET", `${String(request.origin || "")}${request.path || "/"}`);
    if (typeof request.addHeader === "function" && !hasHeader(request.headers, "traceparent")) {
      request.addHeader("traceparent", formatTraceparent(ctx.traceId, call.spanId, ctx.sampled !== false));
      if (ctx.sampleRate !== undefined) {
        setUndiciTracestate(request, ctx.sampleRate);
      }
    }
    undiciCalls.set(request as object, call);
  } catch {
    // Instrumentation must never fail the call.
  }
}

function onUndiciHeaders(message: unknown): void {
  const { request, response } = (message || {}) as { request?: object; response?: { statusCode?: number } };
  const call = request ? undiciCalls.get(request) : undefined;
  if (call) {
    undiciCalls.delete(request as object);
    finishCall(call, Number(response?.statusCode) || 0, false);
  }
}

function onUndiciError(message: unknown): void {
  const request = (message as { request?: object } | undefined)?.request;
  const call = request ? undiciCalls.get(request) : undefined;
  if (call) {
    undiciCalls.delete(request as object);
    finishCall(call, 0, true);
  }
}

function subscribe(name: string, handler: (message: unknown) => void): void {
  const channels = builtin<typeof diagnosticsChannel>("diagnostics_channel");
  if (!channels) {
    throw new Error("diagnostics_channel unavailable");
  }
  channels.channel(name).subscribe(handler);
}

let outboundInstrumented = false;

/**
 * Trace outbound HTTP made while handling a request: `http`/`https`
 * `request`/`get` and `fetch`/undici. Idempotent; never throws. Calls made
 * outside a request (or by the SDK itself) are untouched.
 */
export function instrumentOutboundHttp(): void {
  if (outboundInstrumented) {
    return;
  }
  outboundInstrumented = true;
  try {
    // Node only: on an edge runtime without `node:http` there is nothing to patch.
    const httpModule = builtin<typeof http>("http");
    const httpsModule = builtin<typeof https>("https");
    if (httpModule && httpsModule) {
      patchModule(httpModule);
      patchModule(httpsModule);
      // ESM named imports (`import { request } from "node:http"`) see the patch too.
      builtin<typeof nodeModule>("module")?.syncBuiltinESMExports?.();
    }
  } catch {
    // Leave http untraced rather than fail.
  }
  try {
    subscribe("undici:request:create", onUndiciCreate);
    subscribe("undici:request:headers", onUndiciHeaders);
    subscribe("undici:request:error", onUndiciError);
  } catch {
    // diagnostics_channel unavailable: fetch stays untraced.
  }
}

/**
 * Error log message, payload and attributes for a failed request: the full
 * exception (causes and AggregateError members included) for a thrown value.
 */
export function errorLogContent(
  error: unknown,
  statusCode: number,
  method: string,
  path: string,
): { message: string; payload: string; loggerName: string; attributes?: Record<string, string> } {
  if (error !== undefined && error !== null) {
    return { ...exceptionContent(error), loggerName: "apilens.exception" };
  }
  return { message: `HTTP ${statusCode} on ${method} ${path}`, payload: "", loggerName: "apilens.http" };
}

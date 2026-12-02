/**
 * LLM capture on Node's `http` / `https` `request` and `get`: the AWS SDK's
 * Bedrock runtime client (through Smithy's `NodeHttpHandler`), the OpenAI and
 * Anthropic SDK majors built on `node-fetch`, `axios`, `got` and other
 * clients that do not use the global `fetch`.
 *
 * Only a request to an LLM host is observed, and only by wrapping methods of
 * that one request: its body is copied as it is written (`write` / `end`),
 * and its response body as Node's HTTP parser hands it to the response
 * stream (`push`), whatever way the app reads it. No listener is added, so a
 * response is never switched into flowing mode or read on the app's behalf.
 * A compressed body is inflated on a copy. Every other request is returned
 * untouched.
 */

import type * as http from "node:http";
import type * as https from "node:https";
import type * as nodeModule from "node:module";
import type * as zlib from "node:zlib";

import { builtin } from "../runtime.js";
import { currentTraceContext, parseTraceparent } from "../trace.js";
import { concat, isAbort, LlmCall } from "./call.js";
import { contentFor, MAX_CONTENT_REQUEST_BYTES } from "./content.js";
import { currentScope } from "./context.js";
import { matchTarget, parseRequest, type Target } from "./providers.js";
import { llmRegistry } from "./registry.js";
import { llmSettings } from "./settings.js";

type RequestFn = (...args: unknown[]) => http.ClientRequest;

// Marks a wrapper, for every bundled copy of the SDK: `http` is patched once
// per process (see registry.ts), so a call is read once.
const WRAPPED = Symbol.for("apilens.llm.http");
// Request bytes kept for reading the model and stream flag (parseRequest
// reads only the head of a larger body).
const KEEP_REQUEST_BYTES = 1024 * 1024 + 1;

function header(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  return Array.isArray(value) ? value.map(String).join(", ") : String(value);
}

/**
 * Copies what the app writes as the request body, until the response
 * arrives and `take()` hands it over (and drops it).
 */
export class BodyCopy {
  private parts: Uint8Array[] = [];
  private kept = 0;
  size = 0;

  /** `keep`: bytes copied (the rest only counted). */
  constructor(private readonly keep = KEEP_REQUEST_BYTES) {}

  add(chunk: unknown, encoding: unknown): void {
    let bytes: Uint8Array | undefined;
    if (typeof chunk === "string") {
      bytes = Buffer.from(
        chunk,
        typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8",
      );
    } else if (chunk instanceof Uint8Array) {
      bytes = chunk;
    }
    if (!bytes) {
      return;
    }
    this.size += bytes.length;
    if (this.kept < this.keep) {
      this.parts.push(Uint8Array.prototype.slice.call(bytes));
      this.kept += bytes.length;
    }
  }

  /** The bytes copied so far, once: later writes are only counted. */
  take(): Uint8Array | undefined {
    const parts = this.parts;
    this.parts = [];
    this.kept = Number.POSITIVE_INFINITY;
    return parts.length > 0 ? concat(parts) : undefined;
  }
}

type Sink = { write(chunk: Uint8Array): void; end(): void; abort(): void };

/** Where response bytes go: straight to the call, or through an inflater. */
function bodySink(call: LlmCall, encoding: string): Sink {
  const enc = encoding.trim().toLowerCase();
  if (!enc || enc === "identity") {
    return { write: (chunk) => call.feed(chunk), end: () => call.finish(), abort: () => undefined };
  }
  const z = builtin<typeof zlib>("zlib");
  let inflater: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined;
  if (z && (enc === "gzip" || enc === "x-gzip")) {
    inflater = z.createGunzip();
  } else if (z && enc === "deflate") {
    inflater = z.createInflate();
  } else if (z && enc === "br") {
    inflater = z.createBrotliDecompress();
  }
  if (!inflater) {
    // An encoding we cannot read: the call is recorded without its usage.
    return { write: () => undefined, end: () => call.finish(), abort: () => undefined };
  }
  const stream = inflater;
  stream.on("data", (chunk: Uint8Array) => call.feed(chunk));
  stream.on("end", () => call.finish());
  stream.on("error", () => call.finish());
  return {
    write: (chunk) => {
      stream.write(chunk);
    },
    end: () => {
      stream.end();
    },
    abort: () => {
      stream.destroy();
    },
  };
}

function observeResponse(call: LlmCall, res: http.IncomingMessage): void {
  call.onResponse(res.statusCode || 0, (name) => header(res.headers[name]));
  const sink = bodySink(call, header(res.headers["content-encoding"]));
  let complete = false;
  const push = res.push;
  res.push = function apilensPush(
    this: http.IncomingMessage,
    chunk: unknown,
    encoding?: BufferEncoding,
  ): boolean {
    try {
      if (chunk === null) {
        complete = true;
        sink.end();
      } else if (chunk instanceof Uint8Array) {
        sink.write(chunk);
      } else if (typeof chunk === "string") {
        sink.write(Buffer.from(chunk, encoding));
      }
    } catch {
      // Never break the response over usage parsing.
    }
    return push.call(this, chunk, encoding);
  } as typeof res.push;
  const emit = res.emit;
  res.emit = function apilensEmit(
    this: http.IncomingMessage,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    if (!complete && (event === "aborted" || event === "close" || event === "error")) {
      try {
        sink.abort();
        const error = event === "error" ? args[0] : undefined;
        call.finish(error !== undefined && !isAbort(error) ? { error } : { reason: "aborted" });
      } catch {
        // Never break the response over bookkeeping.
      }
    }
    return emit.call(this, event, ...args);
  } as typeof res.emit;
}

/** Observe `req` when it goes to an LLM host; anything else is left alone. */
function observeRequest(req: http.ClientRequest): void {
  const host = String(req.getHeader("host") || req.host || "");
  const target: Target | undefined = matchTarget(host, String(req.path || "/"), llmSettings.hosts);
  if (!target || currentScope().capturing) {
    return;
  }
  const traceId = currentTraceContext()?.traceId || "";
  const retries = Number.parseInt(header(req.getHeader("x-stainless-retry-count")) || "0", 10);
  const content = contentFor(target);
  const call = new LlmCall(target, parseRequest(target, undefined), {
    content,
    traceId,
    // The outbound span's id, from the traceparent the span patch sets.
    spanId: () => {
      const parsed = parseTraceparent(header(req.getHeader("traceparent")));
      return parsed && parsed.traceId === traceId ? parsed.parentSpanId : "";
    },
    attempt: (Number.isFinite(retries) ? retries : 0) + 1,
  });

  // With content capture on, the whole prompt is copied (up to a cap).
  const body = new BodyCopy(content ? MAX_CONTENT_REQUEST_BYTES + 1 : undefined);
  const write = req.write;
  req.write = function apilensWrite(
    this: http.ClientRequest,
    chunk: unknown,
    ...rest: unknown[]
  ): boolean {
    try {
      body.add(chunk, rest[0]);
    } catch {
      // Never break the request over a copy.
    }
    return (write as (...a: unknown[]) => boolean).call(this, chunk, ...rest);
  } as typeof req.write;
  const end = req.end;
  req.end = function apilensEnd(this: http.ClientRequest, ...args: unknown[]): http.ClientRequest {
    try {
      if (typeof args[0] !== "function") {
        body.add(args[0], args[1]);
      }
    } catch {
      // Never break the request over a copy.
    }
    return (end as (...a: unknown[]) => http.ClientRequest).apply(this, args);
  } as typeof req.end;

  let responded = false;
  const emit = req.emit;
  req.emit = function apilensEmit(
    this: http.ClientRequest,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    try {
      if (event === "response" && !responded) {
        responded = true;
        // What the request body said: model, stream, service tier.
        const sent = body.take();
        const info = parseRequest(target, sent);
        info.promptChars = body.size;
        content?.setRequest(body.size > MAX_CONTENT_REQUEST_BYTES ? undefined : sent);
        Object.assign(call.request, info);
        call.streaming = call.streaming || info.stream;
        observeResponse(call, args[0] as http.IncomingMessage);
      } else if (!responded && (event === "error" || event === "close")) {
        if (content && !call.finished) {
          // No answer: the record still carries what was asked.
          const sent = body.take();
          content.setRequest(body.size > MAX_CONTENT_REQUEST_BYTES ? undefined : sent);
        }
        const error = event === "error" ? args[0] : undefined;
        call.finish(error !== undefined && !isAbort(error) ? { error } : { reason: "aborted" });
      }
    } catch {
      call.finish();
    }
    return emit.call(this, event, ...args);
  } as typeof req.emit;
}

function wrapRequest(original: RequestFn): RequestFn {
  const wrapped = function apilensLlmRequest(
    this: unknown,
    ...args: unknown[]
  ): http.ClientRequest {
    const req = original.apply(this, args);
    if (llmSettings.enabled) {
      try {
        observeRequest(req);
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
  const get = function apilensLlmGet(this: unknown, ...args: unknown[]): http.ClientRequest {
    const req = request.apply(this, args);
    req.end();
    return req;
  };
  Object.defineProperty(get, WRAPPED, { value: true });
  (mod as { request: unknown }).request = request;
  (mod as { get: unknown }).get = get;
}

/**
 * Read LLM calls made with `http`/`https` `request`/`get`. Idempotent; never
 * throws; a no-op on a runtime without `node:http`.
 */
export function instrumentHttpLlm(): void {
  const registry = llmRegistry();
  if (registry.httpInstalled || registry.incompatible) {
    return;
  }
  registry.httpInstalled = true;
  try {
    const httpModule = builtin<typeof http>("http");
    const httpsModule = builtin<typeof https>("https");
    if (httpModule && httpsModule) {
      patchModule(httpModule);
      patchModule(httpsModule);
      // ESM named imports (`import { request } from "node:https"`) see the patch too.
      builtin<typeof nodeModule>("module")?.syncBuiltinESMExports?.();
    }
  } catch {
    // Leave http unread rather than fail.
  }
}

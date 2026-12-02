/**
 * LLM capture on the global `fetch` (Node's undici, Bun, Deno, edge
 * runtimes). The OpenAI, Anthropic and Google GenAI SDKs (current majors),
 * the Vercel AI SDK and most frameworks send through it.
 *
 * The hook is installed when the SDK is imported, before the app constructs
 * its provider clients: the OpenAI and Anthropic SDKs keep the `fetch` they
 * find at construction. Until `instrumentLlmCalls` runs (the middlewares do)
 * it passes every call straight through, and afterwards a call to a host that
 * is not an LLM provider costs one URL parse: it is never buffered or changed.
 *
 * An LLM response reaches the app as it would without the SDK:
 * - a whole (JSON) body is read from `response.clone()`, so the app's
 *   `Response` is the original one;
 * - a stream (SSE, NDJSON, AWS event stream) is handed over in a `Response`
 *   whose body passes each chunk through, byte for byte, as the app reads it
 *   (no read-ahead). A cancel reaches the network as before and is recorded
 *   as `aborted`; a stream dropped unread is recorded as `not_consumed` once
 *   it is garbage-collected.
 */

import { currentTraceContext } from "../trace.js";
import { isAbort, LlmCall, MAX_BODY_BYTES } from "./call.js";
import { currentRecorder, currentScope, runWithScope } from "./context.js";
import { matchTarget, OPENAI_CHAT, parseRequest } from "./providers.js";
import { llmRegistry } from "./registry.js";
import { envLlmEnabled, llmSettings } from "./settings.js";

type FetchFn = (...args: unknown[]) => Promise<Response>;

// Marks a wrapper, for every bundled copy of the SDK: `fetch` is wrapped
// once per process (see registry.ts), so a call is read once.
const WRAPPED = Symbol.for("apilens.llm.fetch");

const notConsumed =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<LlmCall>((call) => {
        try {
          call.finish({ reason: "not_consumed" });
        } catch {
          // Telemetry must never break the app.
        }
      })
    : undefined;

/**
 * Wrap the global `fetch` once per process, whichever bundled copy of the SDK
 * asks first (a no-op on a runtime without one). The SDK does this when it is
 * imported, skipped when `APILENS_CAPTURE_LLM_CALLS=false` (`checkEnv`);
 * `instrumentLlmCalls` installs it whenever the client's `captureLlmCalls`
 * is on. Never throws.
 */
export function installFetchHook(checkEnv = true): void {
  const registry = llmRegistry();
  if (registry.fetchInstalled || (checkEnv && !envLlmEnabled())) {
    return;
  }
  try {
    const g = globalThis as { fetch?: unknown };
    const original = g.fetch as (FetchFn & { [WRAPPED]?: boolean }) | undefined;
    if (typeof original !== "function") {
      return;
    }
    registry.fetchInstalled = true;
    if (!original[WRAPPED]) {
      g.fetch = wrapFetch(original);
    }
  } catch {
    // Leave fetch alone rather than fail.
  }
}

/** `original` with LLM calls read; every other call passes straight through. */
export function wrapFetch(original: FetchFn): typeof fetch {
  const wrapped = function apilensFetch(this: unknown, ...args: unknown[]): Promise<Response> {
    if (!llmSettings.enabled) {
      return original.apply(this, args);
    }
    let begun: { call: LlmCall; args: unknown[] } | undefined;
    try {
      begun = beginFetch(args[0], args[1]);
    } catch {
      begun = undefined;
    }
    if (!begun) {
      return original.apply(this, args);
    }
    return sendCall(this, original, begun.args, begun.call);
  };
  // The original's own properties (name, length, Next.js `__nextPatched` /
  // `_nextOriginalFetch`, Bun `fetch.preconnect`) stay on the wrapper.
  for (const key of Reflect.ownKeys(original)) {
    if (key === "prototype") {
      continue;
    }
    try {
      const descriptor = Object.getOwnPropertyDescriptor(original, key);
      if (descriptor) {
        Object.defineProperty(wrapped, key, descriptor);
      }
    } catch {
      // A non-configurable property of the wrapper itself: keep ours.
    }
  }
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  return wrapped as unknown as typeof fetch;
}

type HeadersLike =
  | Headers
  | Array<[string, string]>
  | Record<string, string | readonly string[]>
  | undefined;

function headerValue(headers: unknown, name: string): string {
  if (!headers) {
    return "";
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) || "";
  }
  if (Array.isArray(headers)) {
    const hit = headers.find(
      (pair) => Array.isArray(pair) && String(pair[0]).toLowerCase() === name,
    );
    return hit ? String(hit[1]) : "";
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === name) {
        return String(value ?? "");
      }
    }
  }
  return "";
}

function withoutContentLength(headers: HeadersLike): HeadersLike {
  if (!headers) {
    return headers;
  }
  if (typeof (headers as Headers).get === "function") {
    const copy = new Headers(headers as Headers);
    copy.delete("content-length");
    return copy;
  }
  if (Array.isArray(headers)) {
    return headers.filter((pair) => String(pair[0]).toLowerCase() !== "content-length");
  }
  const copy: Record<string, string | readonly string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "content-length") {
      copy[key] = value;
    }
  }
  return copy;
}

function bodyBytes(body: unknown): Uint8Array | string | undefined {
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  // A stream, Blob or FormData is not read: the model comes from the response.
  return undefined;
}

/** The call for a `fetch(input, init)` to an LLM host, else undefined. */
function beginFetch(input: unknown, init: unknown): { call: LlmCall; args: unknown[] } | undefined {
  const request =
    typeof input === "object" && input !== null && !(input instanceof URL)
      ? (input as { url?: string; headers?: unknown })
      : undefined;
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : request?.url;
  if (!href) {
    return undefined;
  }
  const url = new URL(String(href));
  const target = matchTarget(url.host, url.pathname, llmSettings.hosts);
  if (!target || currentScope().capturing) {
    return undefined;
  }
  const options = (typeof init === "object" && init !== null ? init : undefined) as
    | (RequestInit & { headers?: HeadersLike })
    | undefined;
  const body = bodyBytes(options?.body);
  const info = parseRequest(target, body);
  const headers = options?.headers ?? request?.headers;
  const retries = Number.parseInt(headerValue(headers, "x-stainless-retry-count") || "0", 10);
  let args: unknown[] = init === undefined ? [input] : [input, init];
  if (
    currentRecorder()?.injectStreamUsage &&
    options &&
    typeof body === "string" &&
    target.api === OPENAI_CHAT &&
    info.stream &&
    !info.includeUsage
  ) {
    // Ask an OpenAI-compatible stream for its usage chunk (opt-in, spec A1:
    // the extra chunk has no `choices`, which breaks code indexing `choices[0]`).
    const data = JSON.parse(body) as Record<string, unknown>;
    const opts =
      typeof data.stream_options === "object" && data.stream_options !== null
        ? data.stream_options
        : {};
    data.stream_options = { ...opts, include_usage: true };
    args = [
      input,
      { ...options, body: JSON.stringify(data), headers: withoutContentLength(options.headers) },
    ];
    info.includeUsage = true;
  }
  const call = new LlmCall(target, info, {
    traceId: currentTraceContext()?.traceId || "",
    attempt: (Number.isFinite(retries) ? retries : 0) + 1,
  });
  return { call, args };
}

async function sendCall(
  self: unknown,
  original: FetchFn,
  args: unknown[],
  call: LlmCall,
): Promise<Response> {
  let response: Response;
  try {
    // Marked, so an `http`-based fetch polyfill underneath is not read twice.
    response = await runWithScope({ ...currentScope(), capturing: true }, () =>
      original.apply(self, args),
    );
  } catch (error) {
    call.finish(isAbort(error) ? { reason: "aborted" } : { error });
    throw error;
  }
  try {
    return observe(call, response);
  } catch {
    call.finish();
    return response;
  }
}

function hasReader(body: unknown): boolean {
  return typeof (body as { getReader?: unknown } | null)?.getReader === "function";
}

function observe(call: LlmCall, response: Response): Response {
  call.onResponse(response.status, (name) => response.headers.get(name));
  if (!response.body) {
    call.finish();
    return response;
  }
  if (call.streamed && response.status < 400 && hasReader(response.body)) {
    return passThrough(call, response);
  }
  let copy: Response;
  try {
    copy = response.clone();
  } catch {
    call.finish();
    return response;
  }
  void readCopy(call, copy);
  return response;
}

/** Read a whole body from a clone of the app's response. */
async function readCopy(call: LlmCall, copy: Response): Promise<void> {
  try {
    if (hasReader(copy.body)) {
      const reader = (copy.body as ReadableStream<Uint8Array>).getReader();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.length;
        call.feed(value);
        if (size > MAX_BODY_BYTES) {
          // Too big to read for usage: stop buffering the copy.
          void reader.cancel().catch(() => undefined);
          break;
        }
      }
    } else {
      // A fetch polyfill (node-fetch) whose body is a Node stream.
      call.feed(new Uint8Array(await copy.arrayBuffer()));
    }
    call.finish();
  } catch (error) {
    // Our own read of the copy failed: the app's response is untouched, so
    // the call is not marked failed for it.
    call.finish(isAbort(error) ? { reason: "aborted" } : {});
  }
}

type PassController = ReadableStreamDefaultController<Uint8Array> | ReadableByteStreamController;

/**
 * The app's stream, read through: each chunk is fed to the call as the app
 * pulls it. A byte stream where the runtime has them, so a BYOB reader
 * works as it did on the original body.
 */
function passThrough(call: LlmCall, response: Response): Response {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const source = (bytes: boolean) => ({
    async pull(controller: PassController) {
      for (;;) {
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch (error) {
          call.finish(isAbort(error) ? { reason: "aborted" } : { error });
          throw error;
        }
        if (result.done) {
          call.finish();
          controller.close();
          try {
            // A pending BYOB read is answered by the close.
            (controller as ReadableByteStreamController).byobRequest?.respond(0);
          } catch {
            // No BYOB read pending.
          }
          return;
        }
        call.feed(result.value);
        if (!bytes) {
          (controller as ReadableStreamDefaultController<Uint8Array>).enqueue(result.value);
          return;
        }
        // A byte stream transfers what it is given: hand over a copy, as the
        // source's chunk may share its buffer with others.
        if (result.value.byteLength > 0) {
          controller.enqueue(result.value.slice());
          return;
        }
      }
    },
    cancel(reason: unknown) {
      call.finish({ reason: "aborted" });
      return reader.cancel(reason);
    },
  });
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = new ReadableStream({ type: "bytes", ...source(true) } as UnderlyingByteSource, {
      highWaterMark: 0,
    }) as ReadableStream<Uint8Array>;
  } catch {
    stream = new ReadableStream<Uint8Array>(source(false) as UnderlyingDefaultSource<Uint8Array>, {
      highWaterMark: 0,
    });
  }
  let out: Response;
  try {
    out = new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch {
    // Cannot rebuild it (a status a Response cannot be made with): hand the
    // original over unread by us, recorded without its usage.
    reader.releaseLock();
    call.finish();
    return response;
  }
  for (const key of ["url", "redirected", "type"] as const) {
    try {
      Object.defineProperty(out, key, {
        value: response[key],
        configurable: true,
        enumerable: true,
      });
    } catch {
      // Keep the rebuilt value.
    }
  }
  notConsumed?.register(stream, call);
  return out;
}

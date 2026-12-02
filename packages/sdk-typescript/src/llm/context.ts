/**
 * Attribution of LLM calls: which request, endpoint, consumer or job made
 * them. Port of the Python SDK's `apilens.client.llm._context`.
 *
 * A call made during a request is held on the request until the middleware
 * records the request (`stampRequest`): only then are the endpoint template
 * and the consumer known, so a `setConsumer()` after the LLM call still
 * counts (spec B2). A call that finishes after that is stamped straight away
 * and flagged `after_response` (work after the response, spec B6). Outside a
 * request a call belongs to the current `job()` (spec B1), else to nothing.
 *
 * Attribution is captured when the call starts (an `Origin`), from the
 * `AsyncLocalStorage` the request runs in, so a stream read later still
 * belongs to what made it. A request keeps at most
 * `MAX_LLM_CALLS_PER_REQUEST` calls; the rest are summed into one overflow
 * row per price key so no tokens are lost (spec D1).
 */

import type { ApiLensClient } from "../client.js";
import type { Redactor } from "../sanitize.js";
import { currentTraceContext } from "../trace.js";
import type { ApiLensLlmCallRecord, ApiLensLlmUsage } from "../types.js";
import { contentBytes } from "./content.js";
import { llmRegistry, llmStore, type Recorder } from "./registry.js";

export type { Recorder } from "./registry.js";

export const MAX_LLM_CALLS_PER_REQUEST = 500;
/**
 * Content (texts and arguments, UTF-8) one request holds while it waits to
 * be recorded; later calls go without theirs (P8.2 amendment A4).
 */
export const MAX_HELD_CONTENT_BYTES = 1024 * 1024;
/**
 * A request still not recorded this long after its first LLM call (the
 * client went away and the framework never finished it) sends its held
 * calls unattributed rather than keeping them.
 */
export const UNRECORDED_REQUEST_MS = 30 * 60_000;

const TOKEN_FIELDS: ReadonlyArray<keyof ApiLensLlmUsage> = [
  "input",
  "cache_read",
  "cache_write_5m",
  "cache_write_1h",
  "output",
  "reasoning",
  "audio_in",
  "audio_out",
  "image_in",
];

/**
 * Where calls outside a request go: `client`, as `appId` in `environment`
 * (the last client instrumented). A request's calls go to the client of the
 * middleware that captured it (`beginRequestScope`). Returns the recorder.
 */
export function setRecorder(
  client: ApiLensClient,
  appId: string,
  environment: string,
  injectStreamUsage = false,
  content: { capture?: boolean; redactor?: Redactor } = {},
): Recorder {
  const rec: Recorder = {
    client,
    appId,
    environment,
    injectStreamUsage,
    captureContent: content.capture === true,
    contentRedactor: content.redactor,
  };
  llmRegistry().recorder = rec;
  return rec;
}

/** The recorder of the current request, else the process-wide one. */
export function currentRecorder(): Recorder | undefined {
  return llmStore().getStore()?.request?.recorder ?? llmRegistry().recorder;
}

export function clearRecorder(): void {
  llmRegistry().recorder = undefined;
}

/** Called when `client` shuts down: calls outside a request stop going to it. */
export function releaseRecorder(client: ApiLensClient): void {
  const registry = llmRegistry();
  if (registry.recorder?.client === client) {
    registry.recorder = undefined;
  }
}

function outsideRecorder(): Recorder | undefined {
  return llmRegistry().recorder;
}

/** What a request is stamped with once it is recorded. */
export type Stamp = {
  attribution: "request" | "none";
  method: string;
  path: string;
  appId: string;
  environment: string;
  consumerId: string;
  consumerName: string;
  consumerGroup: string;
  /**
   * Whether the request was sampled in: its calls keep their `content`
   * (P8.2, spec D3) only then. The call record itself is never sampled.
   */
  sampled: boolean;
};

/** The LLM calls of one request, held until the request is recorded. */
export class RequestLlm {
  held: Array<[ApiLensLlmCallRecord, Origin]> = [];
  count = 0;
  /** Price key -> (summed overflow record, origin of its first call); past the cap only. */
  overflow?: Map<string, [ApiLensLlmCallRecord, Origin]>;
  /** Overflow keys whose folded calls mixed a gateway cost with none. */
  costMixed?: Set<string>;
  /** Set once the request is recorded: what later calls are stamped with. */
  stamp?: Stamp;
  /** Started with the first held call; see `UNRECORDED_REQUEST_MS`. */
  timer?: ReturnType<typeof setTimeout>;
  /**
   * The request-time sample decision, used when the request is never
   * recorded; the final one comes with the stamp.
   */
  sampled = true;
  /** Content bytes of the held calls; see `MAX_HELD_CONTENT_BYTES`. */
  heldContentBytes = 0;

  constructor(
    readonly traceId: string,
    /** The client of the middleware that captured the request. */
    readonly recorder?: Recorder,
  ) {}
}

/** The attribution context code runs in. */
export type LlmScope = {
  request?: RequestLlm;
  job: string;
  conversation: string;
  agent: string;
  /** Inside a call already read on `fetch`: the `http` layer leaves it alone. */
  capturing?: boolean;
};

// Outside any request or job. Never written: a conversation or agent set
// there would leak into every request that follows.
const ROOT_SCOPE: Readonly<LlmScope> = Object.freeze({ job: "", conversation: "", agent: "" });

export function currentScope(): Readonly<LlmScope> {
  return llmStore().getStore() ?? ROOT_SCOPE;
}

export function runWithScope<T>(scope: LlmScope, fn: () => T): T {
  return llmStore().run(scope, fn);
}

/**
 * The scope a request runs in (see `RequestCapture`): fresh, so nothing of
 * another request or job carries over; its calls go to `recorder`.
 */
export function beginRequestScope(traceId: string, recorder?: Recorder): LlmScope {
  return {
    request: new RequestLlm(traceId, recorder),
    job: "",
    conversation: "",
    agent: "",
    capturing: false,
  };
}

function startUnrecordedTimer(request: RequestLlm): void {
  try {
    const timer = setTimeout(() => {
      try {
        flushUnstamped(request);
      } catch {
        // Telemetry must never break the app.
      }
    }, UNRECORDED_REQUEST_MS);
    (timer as { unref?: () => void }).unref?.();
    request.timer = timer;
  } catch {
    // No timers here: the calls wait for the request.
  }
}

function settle(request: RequestLlm): Array<[ApiLensLlmCallRecord, Origin]> {
  if (request.timer !== undefined) {
    clearTimeout(request.timer);
    request.timer = undefined;
  }
  const out = [...request.held, ...(request.overflow?.values() ?? [])];
  request.held = [];
  request.overflow = undefined;
  return out;
}

function clean(value: unknown, max: number): string {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

/**
 * Attribute the LLM calls made inside `fn` (and everything it awaits) to a
 * background job; returns what `fn` returns.
 *
 * ```ts
 * await job("nightly_digest", () => summariseEverything());
 * ```
 *
 * The job shows as "Background · nightly_digest" next to the endpoints.
 * Inside a request the request still wins: its endpoint is what made the call.
 */
export function job<T>(name: string, fn: () => T): T {
  return runWithScope({ ...currentScope(), job: clean(name, 256) }, fn);
}

/**
 * Group the LLM calls of the current request or job (a chat session, an
 * agent run) into one conversation, across requests. Applies to calls
 * started after it. Outside a request or `job()` it does nothing: wrap
 * worker code in `job()` first.
 */
export function setConversation(conversationId: string): void {
  const scope = llmStore().getStore();
  if (scope) {
    scope.conversation = clean(conversationId, 256);
  }
}

/** Name the agent making the LLM calls of the current request or job (a no-op outside one). */
export function setAgent(name: string): void {
  const scope = llmStore().getStore();
  if (scope) {
    scope.agent = clean(name, 128);
  }
}

/**
 * Where a call started: its request and attribution context, captured when
 * the call begins so a call finished elsewhere (a stream read later, or
 * dropped unread) is still attributed to what made it.
 */
export type Origin = {
  request?: RequestLlm;
  traceId: string;
  job: string;
  conversation: string;
  agent: string;
};

export function captureOrigin(): Origin {
  const scope = currentScope();
  return {
    request: scope.request,
    traceId: currentTraceContext()?.traceId || scope.request?.traceId || "",
    job: scope.job,
    conversation: scope.conversation,
    agent: scope.agent,
  };
}

/*
 * Cross-layer dedupe (D7, A16). One call can be seen twice in-process: by
 * the client patch or the `fetch` hook (layer "client"/"http") and by a
 * framework's OpenTelemetry span (layer "otel", `otel.ts`). Every dispatched
 * call is remembered for `RECENT_TTL_MS` under its trace ids, so the record
 * outlives the request stamp: a stream read after the response, a call
 * outside any request and both orders are all covered.
 *
 * Twins match on the provider response id, or, when either lacks one, on the
 * same model started within `SAME_CALL_MS`. Only calls of opposite layers
 * match: two OTel spans (or two client records) are never merged, so
 * parallel calls of one model stay apart.
 *
 * Whichever of the two arrives second is dropped, with one exception: when
 * the span ended first and its record is still held on an unstamped request,
 * the client record replaces it (it carries the provider's own usage and the
 * in-process timing). A span already sent cannot be taken back, so then the
 * client record is the one dropped: either way the call is sent once.
 *
 * Twins pair one to one: a remembered call matched once is `paired` and never
 * matches again, and among unpaired candidates the closest start wins. So N
 * parallel calls of one model (an `embedMany` fan-out) and their N spans make
 * N calls, and a client call whose span is missing is never dropped.
 */
const RECENT_TTL_MS = 2 * 60_000;
const RECENT_MAX_TRACES = 2000;
const RECENT_MAX_PER_TRACE = 64;
const SAME_CALL_MS = 50;

type RecentCall = {
  otel: boolean;
  /** Matched to its twin of the other layer already. */
  paired?: boolean;
  record: ApiLensLlmCallRecord;
  request?: RequestLlm;
  start: number;
};

/** @internal The recent calls of one trace. */
export type RecentCalls = { expires: number; calls: RecentCall[] };

function recentStore(): Map<string, RecentCalls> {
  const registry = llmRegistry();
  registry.recent ??= new Map();
  return registry.recent;
}

/** @internal Forget every remembered call (tests). */
export function clearRecentLlmCalls(): void {
  llmRegistry().recent?.clear();
}

function traceKeys(record: ApiLensLlmCallRecord, origin: Origin): string[] {
  const keys = new Set<string>();
  for (const k of [record.trace_id, origin.traceId, origin.request?.traceId]) {
    if (k) {
      keys.add(k);
    }
  }
  return [...keys];
}

function sameCall(a: ApiLensLlmCallRecord, aStart: number, b: RecentCall): boolean {
  if (a.response_id && b.record.response_id) {
    return a.response_id === b.record.response_id;
  }
  if (!Number.isFinite(aStart) || Math.abs(aStart - b.start) > SAME_CALL_MS) {
    return false;
  }
  const models = new Set([a.request_model, a.response_model].filter(Boolean));
  return models.has(b.record.request_model) || models.has(b.record.response_model);
}

function findTwin(
  keys: string[],
  record: ApiLensLlmCallRecord,
  start: number,
  otel: boolean,
  now: number,
): RecentCall | undefined {
  const store = recentStore();
  for (const key of keys) {
    const entry = store.get(key);
    if (!entry) {
      continue;
    }
    if (entry.expires < now) {
      store.delete(key);
      continue;
    }
    let best: RecentCall | undefined;
    for (const c of entry.calls) {
      if (c.paired || c.otel === otel || !sameCall(record, start, c)) {
        continue;
      }
      if (record.response_id && c.record.response_id) {
        return c; // an exact id match beats any time match
      }
      if (!best || Math.abs(c.start - start) < Math.abs(best.start - start)) {
        best = c;
      }
    }
    if (best) {
      return best;
    }
  }
  return undefined;
}

function remember(keys: string[], call: RecentCall, now: number): void {
  const store = recentStore();
  for (const key of keys) {
    let entry = store.get(key);
    if (!entry || entry.expires < now) {
      store.delete(key);
      while (store.size >= RECENT_MAX_TRACES) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        store.delete(oldest);
      }
      entry = { expires: 0, calls: [] };
      store.set(key, entry);
    }
    entry.expires = now + RECENT_TTL_MS;
    if (entry.calls.length >= RECENT_MAX_PER_TRACE) {
      entry.calls.shift();
    }
    entry.calls.push(call);
  }
}

/** Takes a held OTel record off its unstamped request; false when it was already sent. */
function unhold(twin: RecentCall): boolean {
  const request = twin.request;
  if (!request || request.stamp) {
    return false;
  }
  const i = request.held.findIndex(([r]) => r === twin.record);
  if (i < 0) {
    return false;
  }
  request.held.splice(i, 1);
  request.count -= 1;
  return true;
}

/**
 * The cross-layer dedupe (see above): false when `record` is a twin already
 * dispatched and must not be sent.
 */
function firstOfTwins(record: ApiLensLlmCallRecord, origin: Origin): boolean {
  const otel = record.capture_layer === "otel";
  const keys = traceKeys(record, origin);
  if (keys.length === 0) {
    return true;
  }
  const now = Date.now();
  const start = Date.parse(record.timestamp);
  const twin = findTwin(keys, record, start, otel, now);
  if (twin) {
    twin.paired = true;
    if (otel || !unhold(twin)) {
      return false;
    }
  }
  // A client record that replaced its held span is already paired.
  remember(keys, { otel, record, request: origin.request, start, paired: Boolean(twin) }, now);
  return true;
}

/** Route one finished call: hold it for its request, or send it. */
export function dispatch(record: ApiLensLlmCallRecord, origin: Origin): void {
  const rec = origin.request?.recorder ?? outsideRecorder();
  if (!rec) {
    return;
  }
  try {
    if (!firstOfTwins(record, origin)) {
      return;
    }
  } catch {
    // The dedupe is best effort: the call still goes out.
  }
  record.conversation_id = record.conversation_id || origin.conversation;
  record.agent_name = record.agent_name || origin.agent;
  const request = origin.request;
  if (request) {
    record.trace_id = record.trace_id || origin.traceId;
    const stamp = request.stamp;
    if (!stamp) {
      request.count += 1;
      if (request.count > MAX_LLM_CALLS_PER_REQUEST) {
        addOverflow(request, record, origin);
      } else {
        boundHeldContent(request, record, rec.client);
        request.held.push([record, origin]);
        if (request.count === 1) {
          startUnrecordedTimer(request);
        }
      }
      return;
    }
    followSample(record, stamp.sampled);
    if (stamp.attribution === "request") {
      // Finished after the response went out: part of the request's cost,
      // not of its latency.
      applyStamp(record, stamp);
      record.after_response = true;
      send(rec.client, record);
      return;
    }
  }
  // Outside a request, or its request was never recorded.
  attributeOutside(record, origin);
  send(rec.client, record, rec.appId, rec.environment);
}

/**
 * A request waiting for its stamp holds at most `MAX_HELD_CONTENT_BYTES` of
 * content; a call past it is held without its content (the record still
 * goes), counted as an `llm_content_overflow` drop.
 */
function boundHeldContent(
  request: RequestLlm,
  record: ApiLensLlmCallRecord,
  client: ApiLensClient,
): void {
  if (record.content === undefined) {
    return;
  }
  const size = contentBytes(record.content);
  if (request.heldContentBytes + size <= MAX_HELD_CONTENT_BYTES) {
    request.heldContentBytes += size;
    return;
  }
  delete record.content;
  try {
    client.reportDrop("llm_calls", "llm_content_overflow", 1);
  } catch {
    // Telemetry must never break the app.
  }
}

/** Content goes only with a request sampled in (spec D3); the record always goes. */
function followSample(record: ApiLensLlmCallRecord, sampled: boolean): void {
  if (!sampled && record.content !== undefined) {
    delete record.content;
  }
}

function attributeOutside(record: ApiLensLlmCallRecord, origin: Origin): void {
  record.trace_id = record.trace_id || origin.traceId;
  if (origin.job) {
    record.attribution = "job";
    record.job_name = origin.job;
  } else {
    record.attribution = "none";
  }
}

function addOverflow(request: RequestLlm, record: ApiLensLlmCallRecord, origin: Origin): void {
  // Keyed by everything a row's price depends on, unit kind included, so a
  // summed row never carries units of two kinds (or units without a kind).
  const key = [
    record.provider,
    record.response_model || record.request_model,
    record.operation,
    record.service_tier,
    record.unit_kind,
  ].join("\0");
  request.overflow ??= new Map();
  request.costMixed ??= new Set();
  const entry = request.overflow.get(key);
  if (!entry) {
    // A row summing many calls carries none of their content.
    delete record.content;
    record.response_id = "";
    record.finish_reason = "overflow";
    record.tool_calls = [];
    record.ttft_ms = null;
    request.overflow.set(key, [record, origin]);
    return;
  }
  const agg = entry[0];
  for (const name of TOKEN_FIELDS) {
    agg.usage[name] += record.usage[name];
  }
  agg.units += record.units;
  // A gateway cost holds only while every folded call reported one: a row
  // mixing priced and unreported calls would otherwise claim the partial
  // sum as the whole cost. Unknown, it is priced from the tokens instead.
  if (
    request.costMixed.has(key) ||
    (agg.provider_cost_usd === null) !== (record.provider_cost_usd === null)
  ) {
    request.costMixed.add(key);
    agg.provider_cost_usd = null;
  } else if (record.provider_cost_usd !== null) {
    agg.provider_cost_usd = (agg.provider_cost_usd ?? 0) + record.provider_cost_usd;
  }
  agg.duration_ms += record.duration_ms;
  agg.usage_estimated = agg.usage_estimated || record.usage_estimated;
  if (record.status === "error") {
    agg.status = "error";
  }
}

/**
 * The request was recorded: send its held calls with its endpoint and
 * consumer, and stamp the calls still to come. Called once per request by
 * `RequestCapture.finish`.
 */
export function stampRequest(
  request: RequestLlm,
  stamp: Omit<Stamp, "attribution" | "sampled"> & { sampled?: boolean },
): void {
  const rec = request.recorder ?? outsideRecorder();
  if (request.stamp || !rec) {
    return;
  }
  const full: Stamp = {
    ...stamp,
    attribution: "request",
    method: String(stamp.method || "").toUpperCase(),
    sampled: stamp.sampled !== false,
  };
  request.stamp = full;
  for (const [record] of settle(request)) {
    followSample(record, full.sampled);
    applyStamp(record, full);
    send(rec.client, record);
  }
}

function applyStamp(record: ApiLensLlmCallRecord, stamp: Stamp): void {
  record.attribution = stamp.attribution;
  record.method = stamp.method;
  record.path = stamp.path;
  record.consumer_id = stamp.consumerId;
  record.consumer_name = stamp.consumerName;
  record.consumer_group = stamp.consumerGroup;
  record.app_id = record.app_id || stamp.appId;
  record.environment = record.environment || stamp.environment;
}

/**
 * Calls of a request that was never recorded go out unattributed rather
 * than being lost; later calls of it too.
 */
export function flushUnstamped(request: RequestLlm): void {
  const rec = request.recorder ?? outsideRecorder();
  if (request.stamp || !rec) {
    return;
  }
  request.stamp = {
    attribution: "none",
    method: "",
    path: "",
    appId: "",
    environment: "",
    consumerId: "",
    consumerName: "",
    consumerGroup: "",
    sampled: request.sampled,
  };
  for (const [record, origin] of settle(request)) {
    followSample(record, request.sampled);
    attributeOutside(record, origin);
    send(rec.client, record, rec.appId, rec.environment);
  }
}

function send(
  client: ApiLensClient,
  record: ApiLensLlmCallRecord,
  appId = "",
  environment = "",
): void {
  try {
    if (!record.app_id) {
      record.app_id = appId;
    }
    if (!record.environment) {
      record.environment = environment || client.config.environment;
    }
    if (!record.project_slug) {
      record.project_slug = client.config.projectSlug;
    }
    client.captureLlmCall(record);
  } catch {
    // Telemetry must never break the app.
  }
}

/**
 * Remote capture policy: the `policy` object of the `POST /v1/heartbeat`
 * response (contract: apps/docs/content/(docs)/(api)/ingest/heartbeat.mdx).
 *
 * The policy only ever NARROWS what the SDK captures. A local setting that
 * captures less (headers off, a lower sample rate, a smaller payload cap)
 * always wins; a remote value that would capture more is ignored. A policy
 * field that is missing or malformed narrows nothing.
 */

import type { ResourcesPolicy } from "./resources/sampler.js";
import { COLLECTOR_NAMES } from "./resources/types.js";
import { traceSampled } from "./sampling.js";
import type { ApiLensRecord } from "./types.js";

export type { ResourcesPolicy } from "./resources/sampler.js";

export type RemotePolicy = {
  /** False: stop sending records (heartbeats continue). */
  enabled: boolean;
  /** Fraction of requests that keep their detail, in [0, 1]. */
  sampleRate: number;
  captureHeaders: boolean;
  captureRequestBody: boolean;
  captureResponseBody: boolean;
  /** Cap on each captured body in bytes; null: no cap beyond the SDK's own. */
  maxPayloadBytes: number | null;
  /** False: a slow request sampled out no longer keeps its spans (ADR 0018). */
  keepSlowTraces: boolean;
  /**
   * Requests at or under this many milliseconds are never slow; it can only
   * raise the SDK's 1 s floor. null: the SDK's floor.
   */
  slowTraceMs: number | null;
  /**
   * Runtime resources sampling (M7); undefined when the response has none,
   * and then only the local config applies.
   */
  resources?: ResourcesPolicy;
};

/** The policy of an app without a saved one: capture everything. */
export const CAPTURE_EVERYTHING: Readonly<RemotePolicy> = Object.freeze({
  enabled: true,
  sampleRate: 1,
  captureHeaders: true,
  captureRequestBody: true,
  captureResponseBody: true,
  maxPayloadBytes: null,
  keepSlowTraces: true,
  slowTraceMs: null,
});

export const MIN_SLOW_TRACE_MS = 1000;
export const MAX_SLOW_TRACE_MS = 600_000;
const TRACE_ID_RE = /^[0-9a-f]{32}$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `false` only for an explicit boolean false; anything else narrows nothing. */
function flag(value: unknown): boolean {
  return value !== false;
}

/**
 * `policy.resources` of a heartbeat response: `{enabled, min_interval_s,
 * disabled_collectors}`. Undefined when missing or malformed (narrows
 * nothing). Unknown collector names are ignored.
 */
export function parseResourcesPolicy(raw: unknown): ResourcesPolicy | undefined {
  if (!isObject(raw)) {
    return undefined;
  }
  const minIntervalS = typeof raw.min_interval_s === "number" && Number.isFinite(raw.min_interval_s)
    ? Math.min(Math.max(raw.min_interval_s, 0), 3600)
    : 0;
  const known = new Set<string>(COLLECTOR_NAMES);
  const disabledCollectors = Array.isArray(raw.disabled_collectors)
    ? [...new Set(raw.disabled_collectors.filter((n): n is string => typeof n === "string" && known.has(n)))]
    : [];
  return { enabled: flag(raw.enabled), minIntervalS, disabledCollectors };
}

/**
 * The policy in a heartbeat response body, or undefined when the body has
 * none (the caller then keeps its previous policy).
 */
export function parseRemotePolicy(body: unknown): RemotePolicy | undefined {
  if (!isObject(body) || !isObject(body.policy)) {
    return undefined;
  }
  const raw = body.policy;

  let sampleRate = 1;
  if (typeof raw.sample_rate === "number" && Number.isFinite(raw.sample_rate)) {
    sampleRate = Math.min(Math.max(raw.sample_rate, 0), 1);
  }

  let maxPayloadBytes: number | null = null;
  if (
    typeof raw.max_payload_bytes === "number"
    && Number.isFinite(raw.max_payload_bytes)
    && raw.max_payload_bytes >= 0
  ) {
    maxPayloadBytes = Math.floor(raw.max_payload_bytes);
  }

  // Out of range is malformed: it narrows nothing.
  let slowTraceMs: number | null = null;
  if (
    typeof raw.slow_trace_ms === "number"
    && Number.isFinite(raw.slow_trace_ms)
    && raw.slow_trace_ms >= MIN_SLOW_TRACE_MS
    && raw.slow_trace_ms <= MAX_SLOW_TRACE_MS
  ) {
    slowTraceMs = Math.floor(raw.slow_trace_ms);
  }

  return {
    enabled: flag(raw.enabled),
    sampleRate,
    captureHeaders: flag(raw.capture_headers),
    captureRequestBody: flag(raw.capture_request_body),
    captureResponseBody: flag(raw.capture_response_body),
    maxPayloadBytes,
    keepSlowTraces: flag(raw.keep_slow_traces),
    slowTraceMs,
    resources: parseResourcesPolicy(raw.resources),
  };
}

/** The smaller of the local payload cap and the policy's (null: local only). */
export function narrowPayloadBytes(local: number, policy: RemotePolicy | null | undefined): number {
  const remote = policy?.maxPayloadBytes;
  return remote === null || remote === undefined ? local : Math.min(local, remote);
}

/** Cut `value` to at most `maxBytes` UTF-8 bytes without splitting a character. */
function truncateToBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) {
    return value;
  }
  const cut = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  // A split multi-byte character decodes to U+FFFD; drop it.
  return cut.endsWith("�") ? cut.slice(0, -1) : cut;
}

/**
 * Apply `policy` to `record` in place. Returns false when the record must not
 * be sent at all (capture disabled remotely).
 *
 * Narrow-only: fields are only ever removed or shortened, `sampled` only ever
 * goes from true to false, never the reverse. A request sampled out by the
 * remote rate keeps its base record (it still counts in metrics), exactly
 * like local sampling. A failed request (`keep`: the handler threw or it
 * answered 5xx) is never sampled out by the remote rate, and neither is a
 * record whose sampling decision already included it (the middleware decides
 * once, when the request arrives).
 *
 * The rate is decided from the record's trace id (ADR 0018), so it agrees
 * with every other decision made for that trace; `random` is used only for a
 * record without one.
 */
export function applyRemotePolicy(
  record: ApiLensRecord,
  policy: RemotePolicy,
  random: () => number = Math.random,
  keep = false,
): boolean {
  if (!policy.enabled) {
    return false;
  }

  if (!keep && record.sampled && policy.sampleRate < 1) {
    const traceId = record.trace_id;
    const kept = typeof traceId === "string" && TRACE_ID_RE.test(traceId)
      ? traceSampled(traceId, policy.sampleRate)
      : random() < policy.sampleRate;
    if (!kept) {
      record.sampled = false;
    }
  }
  if (!record.sampled) {
    record.request_payload = "";
    record.response_payload = "";
    record.request_headers = "";
    record.response_headers = "";
    return true;
  }

  if (!policy.captureHeaders) {
    record.request_headers = "";
    record.response_headers = "";
  }
  if (!policy.captureRequestBody) {
    record.request_payload = "";
  }
  if (!policy.captureResponseBody) {
    record.response_payload = "";
  }
  if (policy.maxPayloadBytes !== null) {
    record.request_payload = truncateToBytes(record.request_payload, policy.maxPayloadBytes);
    record.response_payload = truncateToBytes(record.response_payload, policy.maxPayloadBytes);
  }
  return true;
}

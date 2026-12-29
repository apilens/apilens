// Project settings → Capture (#598): an app's remote capture policy (`GET|PUT
// /apps/{id}/capture-policy`) and what its SDKs reported running with (`GET /apps/{id}/metadata`).
// The form's checks, the narrower-of-the-two rule the page shows per environment, and the
// sentences shown for the server's error codes. The server stays the authority; these checks only
// spare a round trip. Pure; safe in Client Components and Server Actions alike.
import type { CapturePolicy, CaptureResourcesPolicy, PutCapturePolicyRequest } from "./identity";
import { formatPercent } from "./format";
import { projectHref } from "./routes";

/** The section of project settings that edits capture policies. */
export const CAPTURE_SECTION = "capture";

/** `/project/<project>/settings/capture`, on `app` when given. */
export function capturePath(project: string, app?: string): string {
  const base = projectHref(project, "settings", CAPTURE_SECTION);
  return app ? `${base}?app=${encodeURIComponent(app)}` : base;
}

/** The body cap of an app whose policy sets none, when the API does not say (`default_max_payload_bytes`). */
export const DEFAULT_PAYLOAD_BYTES = 65_536;
/** The largest cap a policy may set, when the API does not say (`max_payload_bytes_limit`, operator-set). */
export const FALLBACK_PAYLOAD_LIMIT = 1_048_576;

/** The server's default body cap and the largest one it accepts, read from a loaded policy. */
export function payloadBounds(p: Pick<CapturePolicy, "default_max_payload_bytes" | "max_payload_bytes_limit"> | null | undefined): { fallback: number; limit: number } {
  const fallback = p?.default_max_payload_bytes && p.default_max_payload_bytes > 0 ? p.default_max_payload_bytes : DEFAULT_PAYLOAD_BYTES;
  const limit = p?.max_payload_bytes_limit && p.max_payload_bytes_limit > 0 ? p.max_payload_bytes_limit : FALLBACK_PAYLOAD_LIMIT;
  return { fallback, limit };
}

const PRESETS = [16_384, 65_536, 262_144, 1_048_576];

/**
 * The request body sizes the form offers (the familiar Never / Small / Medium / Always of SDK
 * request-body settings): Small 1 KB, Medium 10 KB, Always up to the install's limit.
 */
export type BodySize = "never" | "small" | "medium" | "always" | "custom";
export const BODY_SMALL = 1024;
export const BODY_MEDIUM = 10_240;

/** Which body size a draft is: never when request bodies are off, else by its cap (empty = the default `fallback`). */
export function bodySizeOf(d: Pick<PolicyDraft, "capture_request_body" | "cap">, fallback: number, limit: number): BodySize {
  if (!d.capture_request_body) return "never";
  const bytes = d.cap.trim() === "" ? fallback : Number(d.cap.trim());
  if (bytes === BODY_SMALL) return "small";
  if (bytes === BODY_MEDIUM) return "medium";
  if (bytes === limit) return "always";
  return "custom";
}

/** The draft patch for a picked size: never turns request bodies off and keeps the cap; the others set both. */
export function bodySizePatch(size: Exclude<BodySize, "custom">, limit: number): Partial<PolicyDraft> {
  if (size === "never") return { capture_request_body: false };
  const bytes = size === "small" ? BODY_SMALL : size === "medium" ? BODY_MEDIUM : limit;
  return { capture_request_body: true, cap: String(bytes) };
}

/** The cap presets the form offers: 16 KiB, 64 KiB, 256 KiB and 1 MiB up to `limit`, plus `limit` itself when larger. */
export function capPresets(limit: number): number[] {
  const out = PRESETS.filter((b) => b <= limit);
  return limit > PRESETS[PRESETS.length - 1] ? [...out, limit] : out;
}

/** `64 KiB`, `1 MiB`, `1,000 bytes`: the short form of a cap. */
export function formatSize(bytes: number): string {
  if (bytes >= 1_048_576 && bytes % 1_048_576 === 0) return `${bytes / 1_048_576} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes.toLocaleString("en-US")} bytes`;
}

/** Environments whose SDK reported a body cap below `cap` (null: the default `fallback`). */
export function sdkCapsBelow(reports: readonly { environment: string; config?: Record<string, unknown> | null }[], cap: number | null, fallback: number): { environment: string; sdkCap: number }[] {
  const wanted = cap ?? fallback;
  const out: { environment: string; sdkCap: number }[] = [];
  for (const r of reports) {
    const raw = num(r.config ?? {}, "max_payload_bytes");
    if (raw !== null && raw > 0 && Math.floor(raw) < wanted) out.push({ environment: r.environment, sdkCap: Math.floor(raw) });
  }
  return out;
}

/** How long until SDKs apply a saved policy: the edge's app cache TTL (`ingest.app_cache_ttl`). */
export const APPLIES_WITHIN = "60 s";

/** What an app captures when its policy was never saved. */
export const DEFAULT_POLICY: PutCapturePolicyRequest = {
  enabled: true,
  sample_rate: 1,
  capture_headers: true,
  capture_request_body: true,
  capture_response_body: true,
  max_payload_bytes: null,
  keep_slow_traces: true,
  slow_trace_ms: null,
};

/** The smallest and largest `slow_trace_ms` a policy may set: the SDKs' 1 s floor to 10 minutes. */
export const SLOW_TRACE_MIN_MS = 1000;
export const SLOW_TRACE_MAX_MS = 600_000;

/** Runtime resources of a never-saved policy: sampled every 15 s, nothing switched off. */
export const DEFAULT_RESOURCES: CaptureResourcesPolicy = { enabled: true, min_interval_s: 15, disabled_collectors: [] };

/** The form's values as typed: the sample rate in percent and the cap in bytes, both as text. */
export interface PolicyDraft {
  enabled: boolean;
  /** Percent, 0 to 100, at most 2 decimals; e.g. "25". */
  percent: string;
  capture_headers: boolean;
  capture_request_body: boolean;
  capture_response_body: boolean;
  /** Bytes; empty for no cap. */
  cap: string;
  keep_slow_traces: boolean;
  /** Milliseconds; empty for the SDK's own threshold (1 s by default). */
  slowMs: string;
}

/** The draft a saved policy starts the form from. */
export function draftOf(p: PutCapturePolicyRequest): PolicyDraft {
  return {
    enabled: p.enabled,
    percent: percentText(p.sample_rate),
    capture_headers: p.capture_headers,
    capture_request_body: p.capture_request_body,
    capture_response_body: p.capture_response_body,
    cap: p.max_payload_bytes === null ? "" : String(p.max_payload_bytes),
    keep_slow_traces: p.keep_slow_traces ?? true,
    slowMs: p.slow_trace_ms == null ? "" : String(p.slow_trace_ms),
  };
}

/** `0.25` → `"25"`, `0.125` → `"12.5"`. */
export function percentText(rate: number): string {
  return String(Math.round(rate * 10_000) / 100);
}

const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;
const BYTES = /^\d{1,10}$/;

/** Largest value the column holds (Postgres integer). */
const INT32_MAX = 2_147_483_647;

export type FieldErrors = Partial<Record<"percent" | "cap" | "slowMs", string>>;

function slowTraceMsOk(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isInteger(ms) && ms >= SLOW_TRACE_MIN_MS && ms <= SLOW_TRACE_MAX_MS;
}

/** The policy as the API wants it, or why each field cannot be saved. `limit` is the largest cap the server accepts. */
export function checkDraft(d: PolicyDraft, limit: number = FALLBACK_PAYLOAD_LIMIT): { ok: true; policy: PutCapturePolicyRequest } | { ok: false; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const percent = d.percent.trim();
  let rate = 0;
  if (!PERCENT.test(percent) || Number(percent) > 100) errors.percent = "Enter a percentage from 0 to 100, with at most 2 decimals.";
  else rate = Math.round(Number(percent) * 100) / 10_000;
  const capText = d.cap.trim();
  let cap: number | null = null;
  if (capText) {
    cap = BYTES.test(capText) ? Number(capText) : Number.NaN;
    if (!Number.isInteger(cap) || cap < 1 || cap > limit) errors.cap = `Enter a size from 1 to ${limit.toLocaleString("en-US")} bytes (${formatSize(limit)}), or leave it empty for the default.`;
  }
  // The threshold is saved with the switch off too, so it is checked either way.
  const slowText = d.slowMs.trim();
  let slowMs: number | null = null;
  if (slowText) {
    slowMs = BYTES.test(slowText) ? Number(slowText) : Number.NaN;
    if (!slowTraceMsOk(slowMs)) errors.slowMs = `Enter a duration from ${SLOW_TRACE_MIN_MS} to ${SLOW_TRACE_MAX_MS} ms, or leave it empty for the SDK default of 1 s.`;
  }
  if (errors.percent || errors.cap || errors.slowMs) return { ok: false, errors };
  return {
    ok: true,
    policy: {
      enabled: d.enabled,
      sample_rate: rate,
      capture_headers: d.capture_headers,
      capture_request_body: d.capture_request_body,
      capture_response_body: d.capture_response_body,
      max_payload_bytes: cap,
      keep_slow_traces: d.keep_slow_traces,
      slow_trace_ms: slowMs,
    },
  };
}

/** Checks a policy a Server Action received, field by field, against the API's rules. */
export function checkPolicy(value: unknown): { ok: true; policy: PutCapturePolicyRequest } | { ok: false; error: string } {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const flags = ["enabled", "capture_headers", "capture_request_body", "capture_response_body"] as const;
  if (flags.some((f) => typeof v[f] !== "boolean")) return { ok: false, error: captureError("invalid_request") };
  const rate = v.sample_rate;
  if (typeof rate !== "number" || !(rate >= 0 && rate <= 1) || Math.round(rate * 10_000) / 10_000 !== rate) return { ok: false, error: captureError("invalid_request") };
  // The upper bound is the operator's (ingest.max_payload_bytes_limit): the API checks it.
  const cap = v.max_payload_bytes ?? null;
  if (cap !== null && (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > INT32_MAX)) return { ok: false, error: captureError("invalid_request") };
  // Slow traces: a caller that names neither field sends neither, and the API keeps what is stored.
  const keep = v.keep_slow_traces;
  const slowMs = v.slow_trace_ms ?? null;
  if ((keep !== undefined && typeof keep !== "boolean") || (slowMs !== null && !slowTraceMsOk(slowMs))) return { ok: false, error: captureError("invalid_request") };
  const slow = keep === undefined && slowMs === null ? {} : { ...(keep === undefined ? {} : { keep_slow_traces: keep }), slow_trace_ms: slowMs };
  return {
    ok: true,
    policy: {
      enabled: v.enabled as boolean,
      sample_rate: rate,
      capture_headers: v.capture_headers as boolean,
      capture_request_body: v.capture_request_body as boolean,
      capture_response_body: v.capture_response_body as boolean,
      max_payload_bytes: cap as number | null,
      ...slow,
    },
  };
}

/** The saveable part of a policy read from the API. */
export function policyValues(p: CapturePolicy): PutCapturePolicyRequest {
  return {
    enabled: p.enabled,
    sample_rate: p.sample_rate,
    capture_headers: p.capture_headers,
    capture_request_body: p.capture_request_body,
    capture_response_body: p.capture_response_body,
    max_payload_bytes: p.max_payload_bytes,
    // An older server does not send these: it keeps slow traces at the SDK's own threshold.
    keep_slow_traces: p.keep_slow_traces ?? true,
    slow_trace_ms: p.slow_trace_ms ?? null,
  };
}

/** Whether two policies save the same thing. */
export function samePolicy(a: PutCapturePolicyRequest, b: PutCapturePolicyRequest): boolean {
  return (
    a.enabled === b.enabled &&
    a.sample_rate === b.sample_rate &&
    a.capture_headers === b.capture_headers &&
    a.capture_request_body === b.capture_request_body &&
    a.capture_response_body === b.capture_response_body &&
    a.max_payload_bytes === b.max_payload_bytes &&
    (a.keep_slow_traces ?? true) === (b.keep_slow_traces ?? true) &&
    (a.slow_trace_ms ?? null) === (b.slow_trace_ms ?? null)
  );
}

/** `65,536 bytes (64 KiB)`; `Default (64 KiB)` for null, the server's default `fallback`. */
export function formatCap(bytes: number | null, fallback: number = DEFAULT_PAYLOAD_BYTES): string {
  if (bytes === null) return `Default (${formatSize(fallback)})`;
  const exact = `${bytes.toLocaleString("en-US")} bytes`;
  if (bytes >= 1024 && bytes % 1024 === 0) {
    const kib = bytes / 1024;
    return `${exact} (${kib % 1024 === 0 ? `${kib / 1024} MiB` : `${kib} KiB`})`;
  }
  return exact;
}

/** One setting compared: the remote policy, what the SDK reported, and what applies. */
export interface EffectiveRow {
  label: string;
  policy: string;
  /** Null when the SDK did not report this setting. */
  sdk: string | null;
  effective: string;
  /** The SDK's own config is what narrows this setting. */
  narrowedBySdk: boolean;
}

const yesNo = (on: boolean) => (on ? "On" : "Off");

function flag(config: Record<string, unknown>, key: string): boolean | null {
  const v = config[key];
  return typeof v === "boolean" ? v : null;
}

function num(config: Record<string, unknown>, key: string): number | null {
  const v = config[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

/**
 * Each setting of `policy` next to the SDK's reported `config` and the narrower of the two, which
 * is what the SDK applies: a flag is on only when both are on, the sample rate is the lower one,
 * the body cap the smaller one. A setting the SDK did not report follows the policy. A policy
 * without a cap means the server default `fallback`, which ingest enforces whatever the SDK sends.
 */
export function effectiveRows(policy: PutCapturePolicyRequest, config: Record<string, unknown>, fallback: number = DEFAULT_PAYLOAD_BYTES): EffectiveRow[] {
  const flagRow = (label: string, on: boolean, key: string): EffectiveRow => {
    const sdk = flag(config, key);
    return { label, policy: yesNo(on), sdk: sdk === null ? null : yesNo(sdk), effective: yesNo(on && sdk !== false), narrowedBySdk: on && sdk === false };
  };
  const rawRate = num(config, "sample_rate");
  const sdkRate = rawRate !== null && rawRate >= 0 && rawRate <= 1 ? rawRate : null;
  const rate = sdkRate === null ? policy.sample_rate : Math.min(policy.sample_rate, sdkRate);
  const rawCap = num(config, "max_payload_bytes");
  const sdkCap = rawCap !== null && rawCap > 0 ? Math.floor(rawCap) : null;
  const policyCap = policy.max_payload_bytes ?? fallback;
  const cap = sdkCap === null ? policyCap : Math.min(policyCap, sdkCap);
  return [
    flagRow("Capture", policy.enabled, "enabled"),
    { label: "Sample rate", policy: formatPercent(policy.sample_rate), sdk: sdkRate === null ? null : formatPercent(sdkRate), effective: formatPercent(rate), narrowedBySdk: sdkRate !== null && sdkRate < policy.sample_rate },
    flagRow("Headers", policy.capture_headers, "capture_headers"),
    flagRow("Request bodies", policy.capture_request_body, "capture_request_body"),
    flagRow("Response bodies", policy.capture_response_body, "capture_response_body"),
    { label: "Body size cap", policy: formatCap(policy.max_payload_bytes, fallback), sdk: sdkCap === null ? null : formatCap(sdkCap), effective: formatCap(cap), narrowedBySdk: sdkCap !== null && sdkCap < policyCap },
  ];
}

/** `fastapi 0.115 · Python 3.12.4 · SDK 0.6.0`, skipping what was not reported. */
export function runtimeLine(r: { framework: string; framework_version: string; runtime_version: string; sdk_version: string }): string {
  const framework = [r.framework, r.framework_version].filter(Boolean).join(" ");
  return [framework, r.runtime_version, r.sdk_version ? `SDK ${r.sdk_version}` : ""].filter(Boolean).join(" · ");
}

/** App ids are UUIDs (`format: uuid`). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAppId(id: unknown): id is string {
  return typeof id === "string" && UUID.test(id);
}

/** The sentence the capture page shows for an API error `code`. */
export function captureError(code: string): string {
  switch (code) {
    case "invalid_request":
    case "validation_failed":
    case "bad_request":
      return "Some values weren’t accepted. Check the sample rate, the body size cap and the slow threshold, and try again.";
    case "forbidden":
      return "Only project admins can change the capture policy.";
    case "not_found":
      return "This app no longer exists, or you’re no longer a member of its project.";
    case "authz_unavailable":
    case "network_error":
    case "timeout":
    case "unavailable":
      return "We couldn’t reach APILens. Check your connection and try again.";
    default:
      return "Something went wrong. Try again in a moment.";
  }
}

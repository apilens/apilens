// Explore's request panel and power features (#1053): which section a request opens on (the
// failure first, #988), the error summary, the Timeline rail of spans and logs, row navigation and
// multi-select, the CSV/JSON export of loaded rows, and the time windows the field menus offer.
// Pure helpers, unit-tested in explore-detail.test.ts.
import { isoSecond } from "./explore-timeline";
import { reasonPhrase, statusText } from "./http-status";
import type { LlmCall, RequestDetail, RequestRow, TraceLog, TraceSpan } from "./identity";

/** The Overview section a request opens on: the failure first (#988), else the summary. */
export type LeadSection = "validation" | "exception" | "response" | "summary";

/**
 * Validation when the app reported validation errors, else the Exception when one was captured,
 * else the Response body for a status of 400 or more with a body, else the summary.
 */
export function leadSection(r: Pick<RequestDetail, "status_code" | "validation_errors" | "response_body">, hasException: boolean): LeadSection {
  if ((r.validation_errors ?? []).length) return "validation";
  if (hasException) return "exception";
  if (r.status_code >= 400 && r.response_body.trim()) return "response";
  return "summary";
}

/** The most of a response body the error summary shows before "Show more". */
export const SUMMARY_BODY_CHARS = 300;

/**
 * The Error block on top of Overview for a status of 400 or more: the reason phrase, the first
 * validation message or the exception's type and message, and the start of the response body.
 * Null below 400.
 */
export function errorSummary(
  r: Pick<RequestDetail, "status_code" | "validation_errors" | "response_body">,
  exc: { type?: string; message?: string } | null,
): { title: string; detail: string; body: string; more: boolean } | null {
  if (r.status_code < 400) return null;
  const first = (r.validation_errors ?? [])[0];
  const detail = first ? `${first.loc}: ${first.msg}` : exc ? [exc.type, exc.message].filter(Boolean).join(": ") : "";
  const body = r.response_body.trim();
  return { title: statusText(r.status_code), detail, body: body.slice(0, SUMMARY_BODY_CHARS), more: body.length > SUMMARY_BODY_CHARS };
}

/** The query string of a raw URL as name/value pairs, decoded. */
export function queryPairs(rawPath: string): [string, string][] {
  const i = rawPath.indexOf("?");
  if (i < 0) return [];
  return [...new URLSearchParams(rawPath.slice(i + 1)).entries()];
}

/**
 * One step of the Timeline rail: a span or a log of the request's trace, or an LLM call whose
 * span was not recorded (spans sampled out; LLM calls never are). A span that was an LLM call
 * carries the call (`llm`).
 */
export type Step =
  | { kind: "span"; at: string; offset: number; depth: number; span: TraceSpan; failed: boolean; llm?: LlmCall; ai?: AiSpanRole }
  | { kind: "log"; at: string; offset: number; depth: number; log: TraceLog; level: "error" | "warn" | "plain" }
  | { kind: "llm"; at: string; offset: number; depth: number; llm: LlmCall; failed: boolean };

/** The head of the LLM calls an agent tree gathered by agent name: the steps after it, one deeper, are its calls. */
export type AgentStep = { kind: "agent"; at: string; offset: number; depth: number; agent: string; calls: number; durationMs: number; failed: boolean };

/** A step of the trace page's rail, where the agent tree may add its groups. */
export type TreeStep = Step | AgentStep;

/** What a span is in an agent run, from the attributes ingest tags it with (`apilens.ai.kind`, `.agent`, `.tool`). */
export interface AiSpanRole {
  role: "agent" | "tool";
  /** The agent's or the tool's name; "" when the span does not say. */
  name: string;
}

/** The agent or tool a span is, or undefined for any other span (a model call's span rides its LLM call instead). */
export function aiSpanRole(span: Pick<TraceSpan, "attributes">): AiSpanRole | undefined {
  const a = span.attributes ?? {};
  const kind = a["apilens.ai.kind"];
  if (kind === "agent") return { role: "agent", name: a["apilens.ai.agent"] ?? "" };
  if (kind === "tool") return { role: "tool", name: a["apilens.ai.tool"] ?? "" };
  return undefined;
}

/** How timelineSteps arranges the LLM calls. */
export interface TimelineOptions {
  /**
   * The trace page's agent tree. Agent and tool spans are marked (`ai`), so the span tree reads
   * agent, tool, model call wherever the spans were stored: that nesting is the spans' own parent
   * links. LLM calls without a stored span have no parent on record (an LLM call row stores its
   * agent's name, not a parent call), so those that name an agent are gathered under one `agent`
   * step per name, in time order.
   */
  agentTree?: boolean;
}

/**
 * The spans, logs and LLM calls of a request on one rail as a tree: each span under its parent and
 * each log under the span it was written in (`depth` says how deep), siblings by time, a span
 * before an LLM call before a log at the same time. Spans whose parent is not in the trace, and
 * logs outside any span, are roots. An LLM call rides on its HTTP span (`llm`); a call whose span
 * was not recorded (spans sampled out) is a root step of its own. Every step has its offset (ms)
 * from the request.
 */
export function timelineSteps(spans: readonly TraceSpan[], logs: readonly TraceLog[], requestAt: string, llmCalls?: readonly LlmCall[]): Step[];
export function timelineSteps(spans: readonly TraceSpan[], logs: readonly TraceLog[], requestAt: string, llmCalls: readonly LlmCall[], opts: TimelineOptions): TreeStep[];
export function timelineSteps(spans: readonly TraceSpan[], logs: readonly TraceLog[], requestAt: string, llmCalls: readonly LlmCall[] = [], opts: TimelineOptions = {}): TreeStep[] {
  const t0 = Date.parse(requestAt);
  const off = (at: string) => (Number.isNaN(t0) ? 0 : Date.parse(at) - t0);
  const level = (l: string): "error" | "warn" | "plain" => {
    const v = l.toLowerCase();
    if (v === "error" || v === "fatal" || v === "critical") return "error";
    if (v === "warn" || v === "warning") return "warn";
    return "plain";
  };
  type Bare<S> = S extends TreeStep ? Omit<S, "depth"> : never;
  type Node = Bare<TreeStep> & { key: string; parent: string };
  const ids = new Set(spans.map((s) => s.span_id).filter(Boolean));
  // A span carries the first call made on it; any other call on the same span (a retry over one
  // connection, a duplicate report) shows on its own rather than disappearing.
  const callBySpan = new Map<string, LlmCall>();
  const onTheirOwn: LlmCall[] = [];
  for (const c of llmCalls) {
    if (c.span_id && ids.has(c.span_id) && !callBySpan.has(c.span_id)) callBySpan.set(c.span_id, c);
    else onTheirOwn.push(c);
  }
  const nodes: Node[] = [
    ...spans.map((s) => {
      const llm = callBySpan.get(s.span_id);
      const ai = opts.agentTree ? aiSpanRole(s) : undefined;
      return { ...(ai ? { ai } : {}), kind: "span" as const, at: s.start, offset: off(s.start), span: s, failed: s.status.toLowerCase() === "error" || s.status_code >= 500 || llm?.status === "error", key: s.span_id, parent: ids.has(s.parent_span_id) && s.parent_span_id !== s.span_id ? s.parent_span_id : "", ...(llm ? { llm } : {}) };
    }),
    ...logs.map((l) => ({ kind: "log" as const, at: l.timestamp, offset: off(l.timestamp), log: l, level: level(l.level), key: "", parent: ids.has(l.span_id) ? l.span_id : "" })),
    ...onTheirOwn.map((c) => ({ kind: "llm" as const, at: c.timestamp, offset: off(c.timestamp), llm: c, failed: c.status === "error", key: "", parent: opts.agentTree && c.agent_name ? agentKey(c.agent_name) : "" })),
  ];
  if (opts.agentTree) {
    // One group per agent name over the calls that have no span to hang from: it starts with
    // its first call and lasts until its last one ends.
    const groups = new Map<string, LlmCall[]>();
    for (const c of onTheirOwn) if (c.agent_name) groups.set(c.agent_name, [...(groups.get(c.agent_name) ?? []), c]);
    for (const [agent, calls] of groups) {
      const start = calls.reduce((a, b) => (off(b.timestamp) < off(a.timestamp) ? b : a));
      const end = Math.max(...calls.map((c) => off(c.timestamp) + c.duration_ms));
      nodes.push({ kind: "agent", at: start.timestamp, offset: off(start.timestamp), agent, calls: calls.length, durationMs: Math.max(0, end - off(start.timestamp)), failed: calls.some((c) => c.status === "error"), key: agentKey(agent), parent: "" });
    }
  }
  const rank = { span: 0, agent: 1, llm: 2, log: 3 } as const;
  const byTime = (a: Node, b: Node) => a.offset - b.offset || rank[a.kind] - rank[b.kind];
  const children = new Map<string, Node[]>();
  for (const n of nodes) children.set(n.parent, [...(children.get(n.parent) ?? []), n]);
  const out: TreeStep[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    for (const n of (children.get(parent) ?? []).sort(byTime)) {
      const { key, parent: _p, ...step } = n;
      out.push({ ...step, depth } as TreeStep);
      if ((n.kind === "span" || n.kind === "agent") && key && !seen.has(key)) {
        seen.add(key);
        walk(key, depth + 1);
      }
    }
  };
  walk("", 0);
  return out;
}

/** A group's key among the span ids: no span id holds a space. */
const agentKey = (agent: string) => `agent ${agent}`;

/** The note under an agent tree that gathered LLM calls by agent name. */
export const AGENT_GROUP_NOTE =
  "AI calls whose spans were not stored are grouped by the agent they name, in time order. Their place under a tool or another call is not on record, so the grouping is by name only.";

/**
 * Where the Timeline's offsets count from: the start of the request's own span, else the earliest
 * span, else the request's timestamp. SDKs stamp a request when it finishes, so counting from its
 * timestamp would put every span before zero.
 */
export function timelineOrigin(spans: readonly TraceSpan[], requestSpanId: string, requestAt: string): string {
  const own = requestSpanId ? spans.find((s) => s.span_id === requestSpanId) : undefined;
  if (own) return own.start;
  const starts = spans.filter((s) => !Number.isNaN(Date.parse(s.start)));
  if (!starts.length) return requestAt;
  return starts.reduce((a, b) => (Date.parse(b.start) < Date.parse(a.start) ? b : a)).start;
}

/** How many Timeline steps show before "Show N more". */
export const TIMELINE_FIRST = 50;

/** An offset in words: `0 ms`, `+5.2 ms`, `+120 ms`, `+1.4 s`, `−0.8 ms`. */
export function offsetText(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const a = Math.abs(ms);
  if (a < 0.05) return "0 ms";
  const sign = ms < 0 ? "−" : "+";
  if (a < 10) return `${sign}${a.toFixed(1)} ms`;
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  return `${sign}${(a / 1000).toFixed(a < 10_000 ? 2 : 1)} s`;
}

/** The id `delta` rows from `id` in the loaded rows (clamped), or null when `id` is not among them. */
export function neighborId(rows: readonly Pick<RequestRow, "id">[], id: string, delta: number): string | null {
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0) return null;
  const j = Math.max(0, Math.min(rows.length - 1, i + delta));
  return rows[j].id ?? null;
}

/** The keys from `a` to `b` (either order) in `keys`: a Shift-click or Shift+arrow selection. */
export function rangeKeys(keys: readonly string[], a: string, b: string): string[] {
  const i = keys.indexOf(a);
  const j = keys.indexOf(b);
  if (i < 0 || j < 0) return j >= 0 ? [b] : [];
  return keys.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** A window of `minutes` either side of an instant: "Show it in the list" opens around the request. */
export function windowAround(at: string, minutes: number): { from: string; to: string } | null {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  return { from: isoSecond(t - minutes * 60_000), to: isoSecond(t + minutes * 60_000) };
}

/** The minute or hour holding an instant (Same minute / Same hour in a time's menu), UTC-aligned. */
export function sameWindow(at: string, unit: "minute" | "hour"): { from: string; to: string } | null {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return null;
  const size = unit === "minute" ? 60_000 : 3_600_000;
  const start = Math.floor(t / size) * size;
  return { from: isoSecond(start), to: isoSecond(start + size) };
}

/** The columns of an export, in order. */
export const EXPORT_COLUMNS = [
  "timestamp",
  "method",
  "path",
  "raw_path",
  "status_code",
  "response_time_ms",
  "request_size",
  "response_size",
  "environment",
  "app_id",
  "consumer_id",
  "consumer_name",
  "consumer_group",
  "ip_address",
  "trace_id",
  "id",
] as const satisfies readonly (keyof RequestRow)[];

/** A CSV field, quoted when it holds a comma, quote or line break, and guarded against spreadsheet formulas. */
function csvField(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Rows as CSV (RFC 4180, CRLF), a header line first. */
export function toCsv(rows: readonly RequestRow[]): string {
  const lines = [EXPORT_COLUMNS.join(",")];
  for (const r of rows) lines.push(EXPORT_COLUMNS.map((c) => csvField(r[c])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** Rows as pretty JSON, only the exported columns. */
export function toJson(rows: readonly RequestRow[]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(EXPORT_COLUMNS.map((c) => [c, r[c] ?? null]))),
    null,
    2,
  );
}

/** An export's file name: `apilens-shop-requests-1h-20261105T101500Z.csv`. */
export function exportFileName(project: string, range: string, now: number, ext: "csv" | "json"): string {
  const stamp = new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z").replaceAll(/[-:]/g, "");
  const safe = (s: string) => s.replaceAll(/[^A-Za-z0-9_.-]+/g, "-").replaceAll(/^-+|-+$/g, "");
  return `apilens-${safe(project)}-requests-${safe(range)}-${stamp}.${ext}`;
}

/** The row limits the export dialog offers. */
export const EXPORT_LIMITS = [100, 500, 1000, 10_000] as const;

/** A status code with its reason, for the panel's badge. */
export const badgeText = (code: number) => (reasonPhrase(code) ? statusText(code) : String(code));

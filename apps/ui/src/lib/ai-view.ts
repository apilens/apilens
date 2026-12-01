// The AI view (ADR 0011): what the project's LLM calls cost in a range, and the models, endpoints
// and users that spent it (Overview), the calls one by one (Calls) and each model (Models). Pure
// helpers (URL state, copy), unit-tested in ai-view.test.ts.
import { parseConsumersQuery } from "./consumers";
import type { AiCall, AiCallRow, AiOverview, QueryRange } from "./identity";
import { projectHref } from "./routes";
import { envParam } from "./scope-defaults";

export type AiTab = "overview" | "calls" | "models";
export type AiStatus = "" | "ok" | "error";
export type AiAttribution = "" | "request" | "job" | "propagated" | "none";

/**
 * The page's state, all of it in the URL: `?range=&from=&to=&env=&app=` (read as the Consumers
 * page reads them), `tab`, the Calls tab's filters (`method`, `path`, `consumer`, `provider`,
 * `model`, `status`, `attribution`, `estimated`) and the open call (`call`).
 */
export interface AiQuery {
  range: QueryRange;
  from: string;
  to: string;
  env: string;
  app: string;
  tab: AiTab;
  method: string;
  path: string;
  consumer: string;
  provider: string;
  model: string;
  status: AiStatus;
  attribution: AiAttribution;
  estimated: boolean;
  /** The call whose drawer is open (its opaque id), or "". */
  call: string;
}

type SearchParams = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const text = (v: string | string[] | undefined, max = 256) => {
  const t = (first(v) ?? "").trim();
  return t.length <= max ? t : "";
};

export function parseAiQuery(params: SearchParams): AiQuery {
  const { range, from, to, env, app, method, path } = parseConsumersQuery(params);
  const tab = first(params.tab);
  const status = first(params.status);
  const attribution = first(params.attribution);
  return {
    range,
    from,
    to,
    env,
    app,
    tab: tab === "calls" || tab === "models" ? tab : "overview",
    method,
    path,
    consumer: text(params.consumer),
    provider: text(params.provider, 64),
    model: text(params.model),
    status: status === "ok" || status === "error" ? status : "",
    attribution: attribution === "request" || attribution === "job" || attribution === "propagated" || attribution === "none" ? attribution : "",
    estimated: first(params.estimated) === "true",
    call: text(params.call, 1024),
  };
}

/** The furthest offset `GET /ai/calls` pages to: older calls are reached by narrowing the filters. */
export const MAX_CALL_OFFSET = 10_000;

/** The Calls tab's filters as `GET /ai/calls` takes them (empty ones left out). */
export function callsParams(q: AiQuery): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const k of CALL_FILTERS) {
    const v = q[k];
    if (v === true || (typeof v === "string" && v)) out[k] = v;
  }
  return out;
}

/** How many calls the pager offers: all of them, up to the page that starts at MAX_CALL_OFFSET. */
export const pageableCalls = (total: number, per: number) => Math.min(total, MAX_CALL_OFFSET + per);

/** The open call's drawer from its read: the call, gone (404) or unreadable (null); none when no call is open. */
export type CallDrawer = { kind: "ok"; detail: AiCall } | { kind: "missing" } | { kind: "error" };
export function drawerOf(open: string, read: AiCall | null | 404): CallDrawer | null {
  if (!open) return null;
  if (read === 404) return { kind: "missing" };
  return read === null ? { kind: "error" } : { kind: "ok", detail: read };
}

/** The Calls tab's filters: what `GET /ai/calls` narrows by. */
export const CALL_FILTERS = ["method", "path", "consumer", "provider", "model", "status", "attribution", "estimated"] as const;

/**
 * The page URL for `q`, leaving defaults out (a range always goes in; an env given is written, "" as
 * `all`, as on Traffic). Paging is never carried: every link built here starts again at page 1.
 */
export function aiHref(project: string, q: Partial<AiQuery>): string {
  const p = new URLSearchParams();
  if (q.range) p.set("range", q.range);
  if (q.from && q.to) {
    p.set("from", q.from);
    p.set("to", q.to);
  }
  if (q.env !== undefined) p.set("env", envParam(q.env));
  if (q.app) p.set("app", q.app);
  if (q.tab && q.tab !== "overview") p.set("tab", q.tab);
  for (const k of CALL_FILTERS) {
    const v = q[k];
    if (v === true) p.set(k, "true");
    else if (typeof v === "string" && v) p.set(k, v);
  }
  if (q.call) p.set("call", q.call);
  const s = p.toString();
  return `${projectHref(project, "ai")}${s ? `?${s}` : ""}`;
}

/** The Calls tab under the page's scope, narrowed by `filters` (the others cleared). */
export function callsHref(project: string, q: AiQuery, filters: Partial<Pick<AiQuery, (typeof CALL_FILTERS)[number]>>): string {
  return aiHref(project, { range: q.range, from: q.from, to: q.to, env: q.env, app: q.app, tab: "calls", ...filters });
}

/** The Calls tab's active filters as removable chips: what each says, and the page without it. */
export function filterChips(project: string, q: AiQuery): { key: string; label: string; href: string }[] {
  const chip = (key: (typeof CALL_FILTERS)[number], label: string) => ({ key, label, href: aiHref(project, { ...q, [key]: key === "estimated" ? false : "", call: "" }) });
  const out: { key: string; label: string; href: string }[] = [];
  if (q.method) out.push(chip("method", `Method ${q.method}`));
  if (q.path) out.push(chip("path", `Endpoint ${q.path}`));
  if (q.consumer) out.push(chip("consumer", `User ${q.consumer}`));
  if (q.provider) out.push(chip("provider", `Provider ${q.provider}`));
  if (q.model) out.push(chip("model", `Model ${q.model}`));
  if (q.status) out.push(chip("status", q.status === "error" ? "Failed" : "Succeeded"));
  if (q.attribution) out.push(chip("attribution", ATTRIBUTION_LABEL[q.attribution]));
  if (q.estimated) out.push(chip("estimated", ESTIMATED_LABEL));
  return out;
}

/** The estimated-usage filter, the same in the sidebar and on its chip. */
export const ESTIMATED_LABEL = "Estimated tokens";

export const ATTRIBUTION_LABEL: Record<Exclude<AiAttribution, "">, string> = {
  request: "In a request",
  job: "Background job",
  propagated: "Handed-off work",
  none: "Not linked",
};

/** What made a call, in a few words: `POST /summarize`, `job nightly`, or what its attribution says. */
export function madeBy(c: Pick<AiCallRow, "method" | "path" | "job_name" | "attribution">): string {
  if (c.path) return `${c.method.toUpperCase()} ${c.path}`;
  if (c.job_name) return `job ${c.job_name}`;
  return c.attribution === "propagated" ? "handed-off work" : c.attribution === "job" ? "a background job" : "not linked to a request";
}

/**
 * Why a call has no request to open, for its drawer; empty when it was made serving one. A call
 * made in a request whose record is not kept (sampled out, past retention) says that instead.
 */
export function unlinkedNote(c: Pick<AiCallRow, "path" | "attribution" | "job_name">, requestFound: boolean): string {
  if (c.path) return requestFound ? "" : "The request that made this call is not kept (it was sampled out or is past retention).";
  if (c.attribution === "job") return `Made by ${c.job_name ? `the background job ${c.job_name}` : "a background job"}, not while serving a request.`;
  if (c.attribution === "propagated") return "Made by work handed off from a request (a thread or task) whose route was not carried with it.";
  return "Made outside any request the SDK could link it to.";
}

/**
 * What the cost leaves out, in a sentence: `4 calls to models without a known price are not in
 * any cost: acme-llm (3), nobody-model (1).` `calls` is every unpriced call (totals.unpriced_calls);
 * the list names at most five models, and "and others" when more calls than those listed. Empty
 * when every call was priced.
 */
export function unpricedNote(unpriced: AiOverview["unpriced"], calls: number): string {
  if (calls === 0) return "";
  const shown = unpriced.slice(0, 5);
  const listed = shown.map((u) => `${u.model} (${u.calls})`);
  const more = shown.reduce((n, u) => n + u.calls, 0) < calls ? (listed.length ? ", and others" : "") : "";
  return `${calls} ${calls === 1 ? "call" : "calls"} to models without a known price ${calls === 1 ? "is" : "are"} not in any cost: ${listed.join(", ") || "models not listed"}${more}.`;
}

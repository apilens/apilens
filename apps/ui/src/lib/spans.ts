// The Spans view of the Traces page: stored spans one by one (`GET /spans`) and their chart
// (`GET /spans/timeline`), over the same URL state as the trace list (lib/traces.ts).
import { type SummaryPart, errorShare } from "./explore-timeline";
import type { RequestTimeline, SpanFilterParams, SpanListRow, SpanTimeline } from "./identity";
import { traceHref } from "./routes";
import { PAGE_SIZE, type TracesQuery, durationLabel, scopeParams, tracesSearch } from "./traces";

/** The spans the page reads: every filter of the URL a span can answer (a trace's type and consumer aside). */
export function spanFilterParams(q: TracesQuery): SpanFilterParams {
  return {
    ...scopeParams(q),
    ...(q.service ? { service: q.service } : {}),
    ...(q.spanName ? { name: q.spanName } : {}),
    ...(q.spanKind ? { span_kind: q.spanKind } : {}),
    ...(q.dep ? { dep_kind: q.dep } : {}),
    ...(q.outcome ? { status: q.outcome } : {}),
    ...(q.method && q.path ? { method: q.method, path: q.path } : {}),
    ...(q.minMs ? { min_duration_ms: q.minMs } : {}),
    ...(q.maxMs ? { max_duration_ms: q.maxMs } : {}),
    ...(q.attrs?.length ? { attr: q.attrs } : {}),
  };
}

/** `GET /spans`: one page of the list. */
export function spanListParams(q: TracesQuery, cursor = ""): SpanFilterParams & { sort: "latest" | "slowest"; limit: number; cursor?: string } {
  return { ...spanFilterParams(q), sort: q.sort, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) };
}

/** `GET /spans/timeline`: every filter of the list but its status, so the legend keeps both counts. */
export function spanTimelineParams(q: TracesQuery): SpanFilterParams {
  const { status: _status, ...rest } = spanFilterParams(q);
  return rest;
}

/** A route handler of the Spans view (`part`: "" for the list, "timeline"), `cursor` for a next page. */
export function spansApi(project: string, q: TracesQuery, part: "" | "timeline" = "", cursor = ""): string {
  const more = cursor ? `&${new URLSearchParams({ cursor })}` : "";
  return `/api/projects/${encodeURIComponent(project)}/spans${part ? `/${part}` : ""}${tracesSearch(q)}${more}`;
}

/** A span's row opens its trace at the span; the start time makes the read fast. */
export function spanRowHref(project: string, r: Pick<SpanListRow, "trace_id" | "span_id" | "start">): string {
  return traceHref(project, r.trace_id, { start: r.start, span: r.span_id });
}

/** The span timeline in the request timeline's shape, so Explore's StatusChart draws it: OK as success, failed as error. */
export function spanChart(t: SpanTimeline): RequestTimeline {
  return {
    from: t.from,
    to: t.to,
    bucket_seconds: t.bucket_seconds,
    buckets: (t.buckets ?? []).map((b) => ({ ts: b.ts, requests: b.spans, successful: b.ok, client_errors: 0, server_errors: b.failed })),
  };
}

/** The chart's totals line: `1,204 spans · 2.1% failed · 87 ms p95`. */
export function spanSummary(t: SpanTimeline): SummaryPart[] {
  const parts: SummaryPart[] = [{ n: t.total.toLocaleString("en-US"), word: t.total === 1 ? "span" : "spans" }];
  if (t.total > 0) {
    parts.push({ n: errorShare(t.failed / t.total), word: "failed" });
    parts.push({ n: t.p95_ms < 1 ? "<1 ms" : durationLabel(t.p95_ms >= 1000 ? Math.round(t.p95_ms / 10) * 10 : Math.round(t.p95_ms)), word: "p95" });
  }
  return parts;
}

/** The list's footer: `Showing 50 of 1,204 stored spans`. */
export function spanFooter(shown: number, total: number): string {
  return `Showing ${shown.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} stored ${total === 1 ? "span" : "spans"}`;
}

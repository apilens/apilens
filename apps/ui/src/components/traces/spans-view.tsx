"use client";

import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import type { LightSpan, SpanList, SpanListRow, SpanTimeline } from "@/lib/identity";
import { spanTitle } from "@/lib/span-title";
import { spanChart, spanFooter, spanRowHref, spanSummary, spansApi } from "@/lib/spans";
import { zoneLabel } from "@/lib/time-zone";
import { useTimeZone } from "@/lib/time-zone-context";
import { type TracesQuery, askRoute, tracesHref } from "@/lib/traces";
import type { SpanListAnswer, SpanTimelineAnswer } from "@/lib/traces-read";
import { formatLatency } from "@/lib/traffic";
import { StatusChart } from "../explore/status-chart";
import { TimeHover } from "../explore/time-hover";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { SpanIcon } from "../trace/span-icon";
import { Column, RowLink, TableFrame, serviceColour } from "./trace-table";

type Read<T> = { key: string; state: "loading" | "failed" } | { key: string; state: "ok"; data: T };

/** The chart while its first read is on its way: no bars yet, so the plot keeps its height. */
const EMPTY_TIMELINE = { from: "", to: "", bucket_seconds: 60, buckets: [] };

/**
 * The Traces page's Spans view: the stored spans of the page's filters one by one, newest or
 * slowest first, with Explore's chart over them. A row opens its trace at the span (in the drawer;
 * Cmd/Ctrl-click opens the trace's page). A new `refresh` reads the view again, with its rows on
 * screen until the answer is there, and `onRead` follows when that is done; `onLinks` tells the page
 * the rows on screen, which the drawer's previous / next walk.
 */
export function SpansView({
  project,
  query: q,
  refresh,
  onRead,
  openId,
  onOpen,
  onLinks,
  go,
}: {
  project: string;
  query: TracesQuery;
  refresh: number;
  onRead: () => void;
  openId: string | null;
  onOpen: (href: string, e: MouseEvent<HTMLAnchorElement>) => void;
  onLinks: (links: string[]) => void;
  go: (next: TracesQuery) => void;
}) {
  const tz = useTimeZone();
  const [again, setAgain] = useState(0);
  const key = tracesHref(project, q);
  const [list, setList] = useState<Read<SpanList>>({ key: "", state: "loading" });
  const [chart, setChart] = useState<Read<SpanTimeline>>({ key: "", state: "loading" });
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  /** Stops the reads of the view, its next page among them, once newer ones take their place. */
  const stop = useRef(new AbortController());
  /** The list's first page is being read. */
  const reading = useRef(false);

  useEffect(() => {
    const ctl = new AbortController();
    stop.current = ctl;
    reading.current = true;
    setMore("idle");
    // Read again, a view keeps what it shows; only an error makes way at once.
    setList((l) => (l.key === key && l.state === "ok" ? l : { key, state: "loading" }));
    setChart((c) => (c.key === key && c.state === "ok" ? c : { key, state: "loading" }));
    const listRead = askRoute<SpanListAnswer>(spansApi(project, q), ctl.signal).then((a) => {
      if (a === undefined) return;
      reading.current = false;
      setList(a ? { key, state: "ok", data: a } : { key, state: "failed" });
    });
    const chartRead = askRoute<SpanTimelineAnswer>(spansApi(project, q, "timeline"), ctl.signal).then((a) => {
      if (a !== undefined) setChart(a ? { key, state: "ok", data: a.timeline } : { key, state: "failed" });
    });
    Promise.all([listRead, chartRead]).then(() => {
      if (!ctl.signal.aborted) onRead();
    });
    return () => ctl.abort();
    // `key` names the filters, and `q` is read through it; `refresh` and `again` ask for the same view once more.
    // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
  }, [key, project, refresh, again, onRead]);

  const rows = list.key === key && list.state === "ok" ? list.data.spans : null;
  useEffect(() => {
    onLinks((rows ?? []).map((r) => spanRowHref(project, r)));
  }, [rows, project, onLinks]);

  const loadMore = useCallback(async () => {
    // A refresh is about to replace the list, and this page would not follow the new one.
    if (list.state !== "ok" || !list.data.next_cursor || more === "loading" || reading.current) return;
    setMore("loading");
    const a = await askRoute<SpanListAnswer>(spansApi(project, q, "", list.data.next_cursor), stop.current.signal);
    if (a === undefined) return;
    setMore(a ? "idle" : "failed");
    if (!a) return;
    setList((p) => {
      if (p.key !== key || p.state !== "ok") return p;
      const seen = new Set(p.data.spans.map((r) => r.span_id));
      return { ...p, data: { ...p.data, spans: [...p.data.spans, ...a.spans.filter((r) => !seen.has(r.span_id))], total: a.total, next_cursor: a.next_cursor } };
    });
  }, [list, more, project, q, key]);

  const bars = chart.key === key ? chart : { key, state: "loading" as const };
  const failedAll = list.state === "failed" && bars.state === "failed";
  if (list.key === key && list.state === "ok" && list.data.spans.length === 0) {
    return (
      <StateBox
        icon={<Icon name="explore" />}
        title="No stored spans match"
        text="Spans are kept for failed, slow and sampled requests. Try a longer time range, or fewer filters."
        action={
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => go({ ...q, range: "7d", from: "", to: "" })}>
            Show the last 7 days
          </button>
        }
      />
    );
  }
  return (
    <>
      {failedAll ? null : (
        <StatusChart
          kind="spans"
          timeline={bars.state === "ok" ? spanChart(bars.data) : bars.state === "failed" ? null : EMPTY_TIMELINE}
          shown={new Set(q.outcome === "ok" ? ["2xx"] : q.outcome === "error" ? ["5xx"] : ["2xx", "5xx"]) as ReadonlySet<"2xx" | "5xx">}
          onRange={(from, to) => go({ ...q, from, to })}
          levels={{
            success: { count: bars.state === "ok" ? bars.data.total - bars.data.failed : null, state: q.outcome === "ok" ? "on" : "off" },
            error: { count: bars.state === "ok" ? bars.data.failed : null, state: q.outcome === "error" ? "on" : "off" },
          }}
          onLevel={(l) => {
            const pick = l === "success" ? "ok" : "error";
            go({ ...q, outcome: q.outcome === pick ? "" : pick });
          }}
          summary={bars.state === "ok" ? spanSummary(bars.data) : null}
        />
      )}
      {list.key === key && list.state === "failed" ? (
        <StateBox
          tone="error"
          icon={<Icon name="explore" />}
          title="Couldn’t load spans"
          text="Your filters are kept. Try again, or choose a shorter time range."
          action={
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => setAgain((n) => n + 1)}>
              Try again
            </button>
          }
        />
      ) : (
        <>
          <TableFrame
            label="Stored spans"
            kind="spans"
            columns={7}
            onEnd={more === "idle" && list.state === "ok" && list.data.next_cursor ? loadMore : undefined}
            head={
              <>
                <Column name="Status class" dot />
                <Column name={`Time (${zoneLabel(tz)})`} sorted={q.sort === "latest"} onSort={() => go({ ...q, sort: "latest" })} />
                <Column name="ID" />
                <Column name="Span" />
                <Column name="Service" />
                <Column name="Trace" />
                <Column name="Duration" num sorted={q.sort === "slowest"} onSort={() => go({ ...q, sort: "slowest" })} />
              </>
            }
            rows={rows?.map((r) => <SpanRow key={r.span_id} project={project} row={r} tz={tz} open={openId === r.trace_id} onOpen={onOpen} />) ?? null}
          />
          <footer className="exl-foot trx-foot">
            <p role="status">{list.key !== key || list.state !== "ok" ? "Loading spans…" : spanFooter(list.data.spans.length, list.data.total)}</p>
            {more === "loading" ? (
              <span className="exl-more" role="status">
                <span className="ex-tbtn__spin">
                  <Icon name="loader" />
                </span>
                Loading more…
              </span>
            ) : more === "failed" ? (
              <button type="button" className="exf-link exl-more" onClick={loadMore}>
                Couldn’t load more. Try again
              </button>
            ) : null}
          </footer>
        </>
      )}
    </>
  );
}

/** One stored span: when, its trace, what it is (icon and short name, the whole on hover), whose, the endpoint of its trace, how long. */
function SpanRow({ project, row: r, tz, open, onOpen }: { project: string; row: SpanListRow; tz: string; open: boolean; onOpen: (href: string, e: MouseEvent<HTMLAnchorElement>) => void }) {
  const href = spanRowHref(project, r);
  const at = Date.parse(r.start);
  return (
    <tr aria-selected={open || undefined}>
      <td className="trx-dotcell">
        <span className={`exl-dot${r.error ? " exl-dot--5xx" : ""}`} />
      </td>
      <td className="trx-time">{Number.isNaN(at) ? <span className="trx-none">–</span> : <TimeHover at={at} tz={tz} iso={r.start} href={href} onOpen={(e) => onOpen(href, e)} />}</td>
      <td className="trx-id" title={r.trace_id}>
        {r.trace_id.slice(0, 8)}
      </td>
      <td>
        <span className="trx-span">
          <SpanIcon span={{ kind: r.kind, dep_kind: r.dep_kind as LightSpan["dep_kind"] }} />
          <RowLink href={href} mono title={r.name} onOpen={(e) => onOpen(href, e)}>
            {spanTitle(r.name).title}
          </RowLink>
        </span>
      </td>
      <td>
        {r.service ? (
          <span className="trx-svc">
            <span className="trx-svc__dot" style={{ background: serviceColour(r.service) }} aria-hidden="true" />
            <span className="trx-svc__name">{r.service}</span>
          </span>
        ) : (
          <span className="trx-none">–</span>
        )}
      </td>
      <td className="trx-endpoint" title={r.root_path ? `${r.root_method} ${r.root_path}` : undefined}>
        {r.root_path ? (
          <>
            <span className="trx-method">{r.root_method}</span> {r.root_path}
          </>
        ) : (
          <span className="trx-none">–</span>
        )}
      </td>
      <td className={`trx-num${r.error ? " is-error" : ""}`}>{formatLatency(r.duration_ms)}</td>
    </tr>
  );
}

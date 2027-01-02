"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { type DependenciesQuery, type DetailPart, callDuration, count, detailApi, shareText, timeSpent } from "@/lib/dependencies";
import type { AppCallsAnswer, DependencyOverview, EndpointsAnswer, OverviewAnswer } from "@/lib/dependencies-read";
import type { DependencyLatencyRow, DependencyStatusCodes, NamedApp } from "@/lib/identity";
import { useTimeZone } from "@/lib/time-zone-context";
import { askRoute } from "@/lib/traces";
import { DEPENDENCIES_REFRESH_EVENT } from "./facets";

type Read<T> = { state: "loading" } | { state: "failed" } | { state: "ok"; data: T };

/**
 * One tab's read of the open dependency, again with each refresh of the page. What it showed stays
 * while the next read of the same state runs.
 */
function useDetail<A extends { ok: true }>(project: string, q: DependenciesQuery, part: DetailPart): { read: Read<A>; retry: () => void } {
  const url = detailApi(project, q, part);
  const [read, setRead] = useState<{ url: string; read: Read<A> }>({ url: "", read: { state: "loading" } });
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const onRefresh = () => setAgain((n) => n + 1);
    window.addEventListener(DEPENDENCIES_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(DEPENDENCIES_REFRESH_EVENT, onRefresh);
  }, []);
  useEffect(() => {
    const stop = new AbortController();
    setRead((r) => (r.url === url && r.read.state === "ok" ? r : { url, read: { state: "loading" } }));
    askRoute<A>(url, stop.signal).then((a) => {
      if (a !== undefined) setRead({ url, read: a ? { state: "ok", data: a } : { state: "failed" } });
    });
    return () => stop.abort();
  }, [url, again]);
  const retry = useCallback(() => setAgain((n) => n + 1), []);
  return { read: read.url === url ? read.read : { state: "loading" }, retry };
}

function Problem({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="dpx-problem" role="alert">
      <p>Couldn’t load {what}.</p>
      <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

function Loading({ what }: { what: string }) {
  return (
    <div role="status" className="dpx-loading">
      <p className="ps-sr">Loading {what}…</p>
      <span className="trx-bone trx-bone--0" aria-hidden="true" />
      <span className="trx-bone trx-bone--2" aria-hidden="true" />
      <span className="trx-bone trx-bone--1" aria-hidden="true" />
    </div>
  );
}

// Overview ----------------------------------------------------------------------------------------

/** Calls over time, percentiles per call and, for HTTP, status codes. */
export function OverviewTab({ project, query: q }: { project: string; query: DependenciesQuery }) {
  const { read, retry } = useDetail<OverviewAnswer>(project, q, "overview");
  if (read.state === "failed") return <Problem what="the overview" onRetry={retry} />;
  if (read.state === "loading") return <Loading what="the overview" />;
  return <Overview data={read.data} />;
}

function Overview({ data }: { data: DependencyOverview }) {
  const tz = useTimeZone();
  const { points, totals } = data.timeseries;
  const top = Math.max(1, ...points.map((p) => p.calls));
  const long = Date.parse(data.timeseries.to) - Date.parse(data.timeseries.from) > 36 * 3600_000;
  const when = (ts: string) =>
    new Date(ts).toLocaleString("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(long ? { month: "short", day: "numeric" } : {}) });
  return (
    <>
      <section className="dpx-part" aria-labelledby="dpx-over-calls">
        <h3 id="dpx-over-calls">Calls over time</h3>
        {totals.calls === 0 ? (
          <p className="dpx-none">No call in this time range.</p>
        ) : (
          <>
            <div className="dpx-bars" role="img" aria-label={`${count(totals.calls)} calls, ${count(totals.errors)} failed, over ${points.length} intervals`}>
              {points.map((p) => (
                <span key={p.ts} className="dpx-bar" title={`${when(p.ts)} · ${count(p.calls)} calls${p.errors ? ` · ${count(p.errors)} failed` : ""}`}>
                  <span className="dpx-bar__ok" style={{ height: `${((p.calls - p.errors) / top) * 100}%` }} />
                  <span className="dpx-bar__bad" style={{ height: `${(p.errors / top) * 100}%` }} />
                </span>
              ))}
            </div>
            <div className="dpx-bars__axis" aria-hidden="true">
              <span>{points[0] ? when(points[0].ts) : ""}</span>
              <span>{points.at(-1) ? when(points.at(-1)!.ts) : ""}</span>
            </div>
            <p className="dpx-note">
              {count(totals.calls)} calls · {count(totals.errors)} failed · {timeSpent(totals.total_ms)} in all
            </p>
          </>
        )}
      </section>
      <Latency latency={data.latency} />
      {data.status === null ? null : <StatusCodes status={data.status} />}
    </>
  );
}

function Latency({ latency: l }: { latency: DependencyLatencyRow | null | "failed" }) {
  const est = l && l !== "failed" && l.reliability !== "exact" ? "~" : "";
  return (
    <section className="dpx-part" aria-labelledby="dpx-over-latency">
      <h3 id="dpx-over-latency">Per call</h3>
      {l === "failed" ? (
        <p className="dpx-none">Couldn’t load the estimates.</p>
      ) : l === null ? (
        <p className="dpx-none">No stored call in this time range, so there is no estimate.</p>
      ) : (
        <>
          <dl className="dpx-pcts">
            {(
              [
                ["p50", l.p50_ms],
                ["p95", l.p95_ms],
                ["p99", l.p99_ms],
              ] as const
            ).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className={l.reliability === "low" ? "is-quiet" : undefined}>
                  {est}
                  {callDuration(v)}
                </dd>
              </div>
            ))}
          </dl>
          <p className="dpx-note">
            {l.reliability === "exact" ? "From" : "Estimated from"} {count(l.samples)} stored {l.samples === 1 ? "call" : "calls"}
            {l.reliability === "low" ? ", too few to trust" : ""}.
          </p>
        </>
      )}
    </section>
  );
}

const CLASSES: readonly { key: keyof Pick<DependencyStatusCodes, "success" | "redirects" | "client_errors" | "server_errors" | "no_status">; label: string; bad?: boolean }[] = [
  { key: "success", label: "2xx" },
  { key: "redirects", label: "3xx" },
  { key: "client_errors", label: "4xx", bad: true },
  { key: "server_errors", label: "5xx", bad: true },
  { key: "no_status", label: "No status", bad: true },
];

function StatusCodes({ status: s }: { status: DependencyStatusCodes | "failed" }) {
  return (
    <section className="dpx-part" aria-labelledby="dpx-over-status">
      <h3 id="dpx-over-status">Status codes</h3>
      {s === "failed" ? (
        <p className="dpx-none">Couldn’t load the status codes.</p>
      ) : s.estimated_calls === 0 ? (
        <p className="dpx-none">No stored call in this time range.</p>
      ) : (
        <>
          <ul className="dpx-codes" aria-label="Status codes">
            {CLASSES.filter((c) => s[c.key] > 0).map((c) => (
              <li key={c.key}>
                <span className="dpx-codes__label">{c.label}</span>
                <span className="dpx-share__bar" aria-hidden="true">
                  <span className={`dpx-share__fill${c.bad ? " is-bad" : ""}`} style={{ width: `${(s[c.key] / s.estimated_calls) * 100}%` }} />
                </span>
                <span className="dpx-codes__n">
                  {s.reliability === "exact" ? "" : "~"}
                  {count(Math.round(s[c.key]))}
                </span>
              </li>
            ))}
          </ul>
          {s.codes.length ? (
            <p className="dpx-note">
              {s.codes
                .slice(0, 6)
                .map((c) => `${c.status_code} × ${count(Math.round(c.calls))}`)
                .join(" · ")}
            </p>
          ) : null}
          <p className="dpx-note">
            {s.reliability === "exact" ? "From" : "Estimated from"} {count(s.samples)} stored {s.samples === 1 ? "call" : "calls"}.
          </p>
        </>
      )}
    </section>
  );
}

// Endpoints and apps ------------------------------------------------------------------------------

type Go = { href: (next: DependenciesQuery) => string; onGo: (next: DependenciesQuery) => void };

/** A link to the page in another state: a plain click changes the state here, as the page's own links do. */
function StateLink({ to, href, onGo, title, children }: Go & { to: DependenciesQuery; title: string; children: string }) {
  return (
    <Link
      className="dpx-mini__name"
      href={href(to)}
      prefetch={false}
      scroll={false}
      title={title}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onGo(to);
      }}
    >
      {children}
    </Link>
  );
}

/** The endpoints that call the dependency; each narrows the page to it. */
export function EndpointsTab({ project, query: q, href, onGo }: { project: string; query: DependenciesQuery } & Go) {
  const { read, retry } = useDetail<EndpointsAnswer>(project, q, "endpoints");
  if (read.state === "failed") return <Problem what="the endpoints" onRetry={retry} />;
  if (read.state === "loading") return <Loading what="the endpoints" />;
  const { endpoints, more } = read.data;
  if (endpoints.length === 0) return <p className="dpx-none">No endpoint called it in this time range.</p>;
  return (
    <>
      <table className="dpx-mini" aria-label="Endpoints that call it">
        <thead>
          <tr>
            <th scope="col">Endpoint</th>
            <th scope="col" className="trx-num">Calls</th>
            <th scope="col" className="trx-num">Failed</th>
            <th scope="col" className="trx-num">Per request</th>
            <th scope="col" className="trx-num" title="Its time in the endpoint's response time">Of its time</th>
          </tr>
        </thead>
        <tbody>
          {endpoints.map((e) => {
            const name = `${e.method} ${e.path}`;
            return (
              <tr key={name}>
                <td>
                  <StateLink to={{ ...q, method: e.method, path: e.path }} href={href} onGo={onGo} title={`Show only ${name}`}>
                    {name}
                  </StateLink>
                </td>
                <td className="trx-num">{count(e.calls)}</td>
                <td className={`trx-num${e.errors ? " is-failed" : " is-quiet"}`}>{e.errors ? count(e.errors) : "–"}</td>
                <td className="trx-num">{e.calls_per_request.toFixed(1)}</td>
                <td className="trx-num">{shareText(e.share_of_request_ms)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {more ? <p className="dpx-note">And {count(more)} more endpoints with less of its time.</p> : null}
    </>
  );
}

/** The apps that call the dependency; each narrows the page to it. */
export function AppsTab({ project, query: q, href, onGo, apps: named }: { project: string; query: DependenciesQuery; apps: readonly NamedApp[] } & Go) {
  const { read, retry } = useDetail<AppCallsAnswer>(project, q, "apps");
  if (read.state === "failed") return <Problem what="the apps" onRetry={retry} />;
  if (read.state === "loading") return <Loading what="the apps" />;
  const { apps, more } = read.data;
  if (apps.length === 0) return <p className="dpx-none">No app called it in this time range.</p>;
  const nameOf = (id: string, name: string) => name || named.find((a) => a.id === id)?.name || id;
  return (
    <>
      <table className="dpx-mini" aria-label="Apps that call it">
        <thead>
          <tr>
            <th scope="col">App</th>
            <th scope="col" className="trx-num">Calls</th>
            <th scope="col" className="trx-num">Failed</th>
            <th scope="col" className="trx-num">Total time</th>
          </tr>
        </thead>
        <tbody>
          {apps.map((a) => (
            <tr key={a.app_id}>
              <td>
                <StateLink to={{ ...q, app: a.app_id }} href={href} onGo={onGo} title={`Show only ${nameOf(a.app_id, a.name)}`}>
                  {nameOf(a.app_id, a.name)}
                </StateLink>
              </td>
              <td className="trx-num">{count(a.calls)}</td>
              <td className={`trx-num${a.errors ? " is-failed" : " is-quiet"}`}>{a.errors ? count(a.errors) : "–"}</td>
              <td className="trx-num">{timeSpent(a.total_ms)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {more ? <p className="dpx-note">Only the 10 busiest apps are read; {count(more)} more are not.</p> : null}
    </>
  );
}

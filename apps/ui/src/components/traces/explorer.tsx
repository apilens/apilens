"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { paramsRecord } from "@/lib/explore-query";
import type { NamedApp, TraceHistogram } from "@/lib/identity";
import { sdkSetupPath } from "@/lib/landing";
import { envParam, envToRestore, hasEnv, hrefWithEnv, rememberEnv, rememberedEnv } from "@/lib/scope-defaults";
import { MAX_SEARCH, type TracesQuery, askRoute, clearFilters, hasFilters, listFooter, parseTracesQuery, searchFooter, tracesApi, tracesHref } from "@/lib/traces";
import type { HistogramAnswer, SpanSearchAnswer, TraceListAnswer, TraceListPage } from "@/lib/traces-read";
import { appName } from "@/lib/traffic";
import { FilterIcon } from "../explore/filter-icons";
import { Icon } from "../icons";
import { Notice } from "../notice";
import { StateBox } from "../states";
import { ScopePick } from "../traffic/scope-select";
import { DurationChart } from "./duration-chart";
import { TraceFilters } from "./filters";
import { TracesHead } from "./loading";
import { SpanTable } from "./span-table";
import { TraceTable } from "./trace-table";
import "../explore/explore.css";
import "../explore/explore-filter.css";
import "./traces.css";

type Search = Pick<SpanSearchAnswer, "traces" | "more">;

/** What the server read for one view: null for a read that failed, undefined for one the view does not need. */
export interface TracesFirst {
  /** The view, as `tracesHref` names it. */
  key: string;
  /** This answer; the router can show one again long after it was read. */
  id: string;
  list?: TraceListPage | null;
  chart?: TraceHistogram | null;
  search?: Search | null;
}

/** One read of the page, for the view `key`. */
type Part<T> = { key: string } & ({ state: "loading" | "failed" } | { state: "ok"; data: T });
type Slot = "list" | "chart" | "search" | "more";

const part = <T,>(key: string, data: T | null | undefined): Part<T> => (data === undefined ? { key, state: "loading" } : data === null ? { key, state: "failed" } : { key, state: "ok", data });

/** The server's answers this tab has had. Back from a trace mounts the page anew with the answer it first had. */
const shown = new Set<string>();

const NOT_STORED = "Fast, successful requests are only sampled, so theirs may not be stored.";
const TRY_SHORTER = "Your filters are kept. Try again, or choose a shorter time range.";

/**
 * The trace explorer: stored traces by filter, duration or span name. The URL is the state, changed
 * with `pushState`, so every view has a link and Back returns to the last one. Each view is read
 * once: by the server on arrival, then here, each part on its own. An answer belongs to one view,
 * and one for an earlier view is never shown.
 */
export function TracesExplorer({
  project,
  first,
  defaultEnvironment,
  knownEnvironments,
  environments,
  apps,
}: {
  project: string;
  first: TracesFirst;
  /** What a URL without `env` reads; the server used the same. */
  defaultEnvironment: string;
  /** Every environment of the project, to tell whether a remembered one still exists. */
  knownEnvironments: readonly string[];
  /** The ones the select lists. */
  environments: readonly string[];
  /** Null when they could not be read. */
  apps: NamedApp[] | null;
}) {
  const params = useSearchParams();
  const q = useMemo(() => parseTracesQuery(paramsRecord(new URLSearchParams(params)), defaultEnvironment), [params, defaultEnvironment]);
  // Always names the environment, so two URLs for one view are one key.
  const key = tracesHref(project, q);

  const [list, setList] = useState(() => part(first.key, shown.has(first.id) ? undefined : first.list));
  const [chart, setChart] = useState(() => part(first.key, shown.has(first.id) ? undefined : first.chart));
  const [search, setSearch] = useState(() => part(first.key, shown.has(first.id) ? undefined : first.search));
  const [more, setMore] = useState<"idle" | "loading" | "failed">("idle");
  const [refreshing, setRefreshing] = useState(false);

  /** Counts the refreshes, and the views that end one, so only the latest stops the spinner. */
  const refreshes = useRef(0);
  const running = useRef(new Map<Slot, AbortController>());
  /** The view the page holds or is reading, whether this browser read it, and the server's last new answer. */
  const held = useRef<string | null>(null);
  const own = useRef(false);
  const taken = useRef<TracesFirst | null>(null);

  const cancel = useCallback(() => {
    for (const c of running.current.values()) c.abort();
    running.current.clear();
  }, []);

  const ask = useCallback(<A extends { ok: true }>(slot: Slot, url: string) => {
    running.current.get(slot)?.abort();
    const stop = new AbortController();
    running.current.set(slot, stop);
    return askRoute<A>(url, stop.signal);
  }, []);

  const readList = useCallback(async () => {
    const a = await ask<TraceListAnswer>("list", tracesApi(project, q));
    if (a !== undefined) setList(part<TraceListPage>(key, a));
  }, [ask, project, q, key]);
  const readChart = useCallback(async () => {
    const a = await ask<HistogramAnswer>("chart", tracesApi(project, q, "histogram"));
    if (a !== undefined) setChart(part(key, a && a.histogram));
  }, [ask, project, q, key]);
  const readSearch = useCallback(async () => {
    const a = await ask<SpanSearchAnswer>("search", tracesApi(project, q, "spans"));
    if (a !== undefined) setSearch(part<Search>(key, a));
  }, [ask, project, q, key]);
  const readView = useCallback(() => Promise.all(q.q ? [readSearch()] : [readList(), readChart()]), [q.q, readSearch, readList, readChart]);

  // A URL without an environment gets one: the last this person picked here, else the default. It
  // replaces the entry, so Back never lands on a URL that reads another environment. Nothing is
  // remembered, because nobody picked it. (EnvMemory cannot do this: it misses `pushState`.)
  useEffect(() => {
    if (hasEnv(paramsRecord(new URLSearchParams(params)))) return;
    const env = envToRestore(rememberedEnv(project), defaultEnvironment, knownEnvironments) ?? envParam(defaultEnvironment);
    window.history.replaceState(null, "", hrefWithEnv(`${window.location.pathname}${window.location.search}`, env));
  }, [params, project, defaultEnvironment, knownEnvironments]);

  useEffect(() => {
    // An answer counts only when it arrives, used or not: later it would be an old one. (React's
    // development check mounts twice, and may use its own again.)
    const arrived = taken.current === first ? held.current === null : !shown.has(first.id);
    if (arrived) taken.current = first;
    shown.add(first.id);
    const answered = arrived && first.key === key;
    // The view is already here, or being read here: then the server's answer comes too late.
    if (held.current === key && (!answered || own.current)) return;
    cancel();
    setMore("idle");
    refreshes.current++;
    setRefreshing(false);
    held.current = key;
    own.current = !answered;
    if (answered) {
      setList(part(key, first.list));
      setChart(part(key, first.chart));
      setSearch(part(key, first.search));
    } else {
      // A part may still hold this view from before; it is read again, so its old rows go.
      setList({ key, state: "loading" });
      setChart({ key, state: "loading" });
      setSearch({ key, state: "loading" });
      readView();
    }
  }, [key, first, cancel, readView]);

  useEffect(
    () => () => {
      cancel();
      held.current = null;
    },
    [cancel],
  );

  const go = (next: TracesQuery) => {
    const href = tracesHref(project, next);
    // Without `window.history.state`: its Next.js mark would keep `useSearchParams` from updating.
    if (href !== key) window.history.pushState(null, "", href);
  };

  const refresh = async () => {
    cancel();
    own.current = true;
    setMore("idle");
    setRefreshing(true);
    const again = <T,>(p: Part<T>): Part<T> => (p.state === "failed" ? { key, state: "loading" } : p);
    setList(again);
    setChart(again);
    setSearch(again);
    const mine = ++refreshes.current;
    await readView();
    if (refreshes.current === mine) setRefreshing(false);
  };

  const at = <T,>(p: Part<T>): Part<T> => (p.key === key ? p : { key, state: "loading" });
  const rows = at(list);
  const bars = at(chart);
  const found = at(search);

  const loadMore = async () => {
    // A refresh is about to replace the list, and this page would not follow the new one.
    if (rows.state !== "ok" || more === "loading" || refreshing) return;
    setMore("loading");
    const a = await ask<TraceListAnswer>("more", tracesApi(project, q, "", rows.data.next_cursor));
    if (a === undefined) return;
    setMore(a ? "idle" : "failed");
    if (!a) return;
    setList((p) => {
      if (p.key !== key || p.state !== "ok") return p;
      const seen = new Set(p.data.traces.map((r) => r.trace_id));
      return { ...p, data: { ...p.data, traces: [...p.data.traces, ...a.traces.filter((r) => !seen.has(r.trace_id))], total: a.total, next_cursor: a.next_cursor } };
    });
  };

  const filtered = hasFilters(q);
  const empty = !q.q && rows.state === "ok" && rows.data.traces.length === 0;
  const neverStored = empty && !filtered && !rows.data.stored;

  const head = (
    <TracesHead>
      {apps || q.app ? (
        <ScopePick
          field="app"
          picked={q.app}
          values={apps && apps.map((a) => ({ value: a.id }))}
          label={(v) => appName(apps, v)}
          href={(app) => tracesHref(project, { ...q, app })}
          unread="Couldn’t load the apps."
          onPick={(app) => go({ ...q, app })}
        />
      ) : null}
      <ScopePick
        field="env"
        picked={q.env}
        values={environments.map((value) => ({ value }))}
        label={(v) => v}
        href={(env) => tracesHref(project, { ...q, env })}
        unread=""
        onPick={(env) => {
          rememberEnv(project, envParam(env));
          go({ ...q, env });
        }}
      />
      <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" aria-busy={refreshing || undefined} onClick={refresh}>
        <span className={refreshing ? "ex-tbtn__spin" : "trx-ic"}>
          <Icon name={refreshing ? "loader" : "refresh"} />
        </span>
        Refresh
      </button>
    </TracesHead>
  );

  if (neverStored) {
    return (
      <div className="trx">
        {head}
        <StateBox
          marks
          icon={<Icon name="now" />}
          title="No traces yet"
          text="Traces appear once your app sends spans. Update the API Lens SDK to start."
          action={
            <Link className="ah-btn ah-btn--primary" href={sdkSetupPath(project)}>
              Set up tracing
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="trx">
      {head}
      <div className="trx-tools" role="group" aria-label="Filters">
        <TraceFilters project={project} query={q} onChange={go} />
        <SpanSearchField value={q.q} onSearch={(text) => go({ ...q, q: text })} />
      </div>
      {q.q ? (
        <>
          <Notice className="trx-notice">
            <p>Endpoint, consumer, type and trace duration filters don’t apply while you search spans. They come back when you clear the search.</p>
          </Notice>
          {found.state === "failed" ? (
            <Failure
              title="Couldn’t search spans"
              onRetry={() => {
                setSearch({ key, state: "loading" });
                readSearch();
              }}
            />
          ) : found.state === "ok" && found.data.traces.length === 0 ? (
            <NoMatch title="No stored spans match" action="Clear search" onAction={() => go({ ...q, q: "" })} />
          ) : (
            <>
              <SpanTable project={project} rows={found.state === "ok" ? found.data.traces : null} />
              <footer className="trx-foot">
                <p role="status">{found.state === "ok" ? searchFooter(found.data.traces.length, found.data.more) : "Searching spans…"}</p>
              </footer>
            </>
          )}
        </>
      ) : empty ? (
        filtered ? (
          <NoMatch title="No stored traces match" action="Clear filters" onAction={() => go(clearFilters(q))} />
        ) : (
          <NoMatch title="No stored traces match" action="Show the last 7 days" onAction={() => go({ ...q, range: "7d", from: "", to: "", env: "" })} />
        )
      ) : (
        <>
          {rows.state === "failed" && bars.state === "failed" ? null : (
            <DurationChart
              query={q}
              histogram={bars.state === "ok" ? bars.data : null}
              failed={bars.state === "failed"}
              matching={rows.state === "ok" ? rows.data.total : null}
              onChange={go}
              onRetry={() => {
                setChart({ key, state: "loading" });
                readChart();
              }}
            />
          )}
          {rows.state === "failed" ? (
            <Failure
              title="Couldn’t load traces"
              onRetry={() => {
                setList({ key, state: "loading" });
                readList();
                // With both gone there is one button for them.
                if (bars.state === "failed") {
                  setChart({ key, state: "loading" });
                  readChart();
                }
              }}
            />
          ) : (
            <>
              <TraceTable project={project} rows={rows.state === "ok" ? rows.data.traces : null} sort={q.sort} onSort={(sort) => go({ ...q, sort })} />
              <footer className="trx-foot">
                <p role="status">{rows.state !== "ok" ? "Loading traces…" : more === "failed" ? "Couldn’t load more." : listFooter(rows.data.traces.length, rows.data.total)}</p>
                {rows.state === "ok" && rows.data.next_cursor ? (
                  <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" aria-disabled={more === "loading" || refreshing || undefined} onClick={loadMore}>
                    {more === "failed" ? "Try again" : more === "loading" ? "Loading…" : "Load more"}
                  </button>
                ) : null}
              </footer>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** "Find spans by name": sent on Enter, since each search reads many spans; an empty one ends the search. */
function SpanSearchField({ value, onSearch }: { value: string; onSearch: (text: string) => void }) {
  const [text, setText] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setText(value), [value]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSearch(text.trim());
  };
  return (
    <form className="ah-search trx-search" role="search" onSubmit={submit}>
      <Icon name="explore" />
      <input ref={input} type="text" aria-label="Find spans by name" placeholder="Find spans by name" value={text} maxLength={MAX_SEARCH} spellCheck={false} autoComplete="off" enterKeyHint="search" onChange={(e) => setText(e.target.value)} />
      {text || value ? (
        <button
          type="button"
          className="trx-search__x"
          aria-label="Clear search"
          onClick={() => {
            setText("");
            onSearch("");
            input.current?.focus();
          }}
        >
          <Icon name="x" />
        </button>
      ) : null}
    </form>
  );
}

function NoMatch({ title, action, onAction }: { title: string; action: string; onAction: () => void }) {
  return (
    <StateBox
      icon={<Icon name="explore" />}
      title={title}
      text={NOT_STORED}
      action={
        <button type="button" className="ah-btn ah-btn--secondary" onClick={onAction}>
          {action}
        </button>
      }
    />
  );
}

function Failure({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <StateBox
      tone="error"
      icon={<FilterIcon name="triangleAlert" />}
      title={title}
      text={TRY_SHORTER}
      action={
        <button type="button" className="ah-btn ah-btn--secondary" onClick={onRetry}>
          Try again
        </button>
      }
    />
  );
}

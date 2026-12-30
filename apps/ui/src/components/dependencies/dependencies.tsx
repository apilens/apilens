"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type DependenciesQuery,
  type DependencyId,
  type ExampleCall,
  callsKey,
  clearFilters,
  closeDrawer,
  dependenciesApi,
  dependenciesHref,
  dependencyKey,
  footerText,
  hasFilters,
  isGrouped,
  noMatch,
  parseDependenciesQuery,
  scopeKey,
  viewKey,
} from "@/lib/dependencies";
import type { CallsAnswer, DependenciesAnswer, DependenciesPage } from "@/lib/dependencies-read";
import { asExploreQuery, paramsRecord, pickedScope } from "@/lib/explore-query";
import type { NamedApp } from "@/lib/identity";
import { sdkSetupPath } from "@/lib/landing";
import { envParam, envToRestore, hasEnv, hrefWithEnv, rememberEnv, rememberedEnv } from "@/lib/scope-defaults";
import { askRoute } from "@/lib/traces";
import { TRAFFIC_RANGES, appName } from "@/lib/traffic";
import { FilterIcon } from "../explore/filter-icons";
import { PageFilters } from "../explore/page-filters";
import { TimeRangeFilter } from "../explore/time-range";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { StateBox } from "../states";
import { ScopePick } from "../traffic/scope-select";
import { DependencyTable } from "./dependency-table";
import { ExampleCalls } from "./example-calls";
import { DependencyFilters } from "./filters";
import { TimeSummary } from "./time-summary";
import "../explore/explore.css";
import "../explore/explore-filter.css";
import "../traces/traces.css";
import "./dependencies.css";

const ABOUT = "What your requests call and wait for. Counted on every request, not sampled.";

/**
 * A read the server began and streams when it is done: null when it failed, undefined when the
 * session could not make it, so the browser reads it instead.
 */
type Streamed<T> = Promise<T | null | undefined>;

/** What the server reads for one state; a read it does not need is left out. */
export interface DependenciesFirst {
  /** The state, as `dependenciesHref` names it. */
  key: string;
  /** This answer; the router can show one again long after it was read. */
  id: string;
  /** Without a kind it is the summary too. */
  table: Streamed<DependenciesPage>;
  summary?: Streamed<DependenciesPage>;
  calls?: Streamed<ExampleCall[]>;
}

/** One part of the page, for the state its `key` names. */
type Part<T> = { key: string } & ({ state: "loading" | "failed" } | { state: "ok"; data: T });
type Slot = "table" | "summary" | "calls";

const part = <T,>(key: string, data: T | null): Part<T> => (data === null ? { key, state: "failed" } : { key, state: "ok", data });
const loading = (key: string) => ({ key, state: "loading" }) as const;

/** The server's answers this tab has had. Back from a trace mounts the page anew with the answer it first had. */
const shown = new Set<string>();

/** At this width or less the drawer can also lie over the page filters, whose names may be long. */
const DRAWER_OVER_LEFT = "(max-width: 1240px)";

function useDrawerOverLeft(): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const m = window.matchMedia(DRAWER_OVER_LEFT);
    const read = () => setOver(m.matches);
    read();
    m.addEventListener("change", read);
    return () => m.removeEventListener("change", read);
  }, []);
  return over;
}

/** What a streamed read of the page's own names gave: undefined until it arrives, null when it failed. */
function useStreamed<T>(read: Promise<T | null>): T | null | undefined {
  const [value, setValue] = useState<T | null>();
  useEffect(() => {
    let live = true;
    read.then(
      (v) => live && setValue(v),
      () => live && setValue(null),
    );
    return () => {
      live = false;
    };
  }, [read]);
  return value;
}

/**
 * Where the request time goes, by dependency, with stored example calls of one in a drawer. As in
 * the trace explorer, the URL is the state, changed with `pushState`, and an answer for an earlier
 * state is never shown. The page has three parts, each read again only when what it shows changes:
 * the summary (every kind), the table (one kind or all) and the example calls. A table of every kind
 * is the summary too, so that is read on its own only while a kind is set.
 */
export function DependenciesView({
  project,
  first,
  defaultEnvironment,
  knownEnvironments,
  environments: environmentsRead,
  apps: appsRead,
}: {
  project: string;
  first: DependenciesFirst;
  /** What a URL without `env` reads; the server used the same. */
  defaultEnvironment: string;
  /** Every environment of the project, to tell whether a remembered one still exists. */
  knownEnvironments: readonly string[];
  /** The ones the select lists; null when they could not be read, and then it lists every one. */
  environments: Promise<string[] | null>;
  /** Null when they could not be read. */
  apps: Promise<NamedApp[] | null>;
}) {
  const environments = useStreamed(environmentsRead) ?? knownEnvironments;
  const apps = useStreamed(appsRead);
  const params = useSearchParams();
  const q = useMemo(() => parseDependenciesQuery(paramsRecord(new URLSearchParams(params)), defaultEnvironment), [params, defaultEnvironment]);
  // Each names the environment, so two URLs for one state are one key.
  const href = dependenciesHref(project, q);
  const scope = scopeKey(project, q);
  const view = viewKey(project, q);
  const calls = q.open && !isGrouped(q.open) ? callsKey(project, q) : "";

  const [summaryPart, setSummaryPart] = useState<Part<DependenciesPage>>(loading(scope));
  const [tablePart, setTablePart] = useState<Part<DependenciesPage>>(loading(view));
  const [callsPart, setCallsPart] = useState<Part<ExampleCall[]>>(loading(calls));
  const [refreshing, setRefreshing] = useState(false);
  const overLeft = useDrawerOverLeft() && q.open !== null;

  const root = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  /** The dependency a person just opened, by its key, until the drawer has taken the focus. */
  const focusOn = useRef<string | null>(null);

  /** Counts the refreshes, and the tables that end one, so only the latest stops the spinner. */
  const refreshes = useRef(0);
  const running = useRef(new Map<Slot, AbortController>());
  /** What the page holds or is reading of the table and the calls, and whether this browser read it. */
  const held = useRef<Record<"table" | "calls", { key: string; own: boolean }> | null>(null);
  /** The summary as last set, for reads that end between two renders. */
  const summary = useRef(summaryPart);
  const taken = useRef<DependenciesFirst | null>(null);

  const showSummary = useCallback((p: Part<DependenciesPage>) => {
    summary.current = p;
    setSummaryPart(p);
  }, []);

  const cancel = useCallback((slot: Slot) => {
    running.current.get(slot)?.abort();
    running.current.delete(slot);
  }, []);

  /**
   * One read in place of the slot's earlier one: the server's when it has one, else the route
   * handler's. Its answer is shown only while nothing took its place.
   */
  const read = useCallback(
    async <T,>(slot: Slot, streamed: Streamed<T> | undefined, ask: (signal: AbortSignal) => Promise<T | null | undefined>, show: (data: T | null) => void) => {
      cancel(slot);
      const stop = new AbortController();
      running.current.set(slot, stop);
      let data: T | null | undefined;
      try {
        data = await streamed;
      } catch {
        data = null;
      }
      if (data === undefined && !stop.signal.aborted) data = await ask(stop.signal);
      if (stop.signal.aborted) return;
      running.current.delete(slot);
      if (data !== undefined) show(data);
    },
    [cancel],
  );

  const readSummary = useCallback(
    (streamed?: Streamed<DependenciesPage>) =>
      read("summary", streamed, (signal) => askRoute<DependenciesAnswer>(dependenciesApi(project, q, "summary"), signal), (page) => showSummary(part(scope, page))),
    [read, showSummary, project, q, scope],
  );
  const readTable = useCallback(
    (streamed?: Streamed<DependenciesPage>) =>
      read("table", streamed, (signal) => askRoute<DependenciesAnswer>(dependenciesApi(project, q), signal), (page) => {
        setTablePart(part(view, page));
        if (q.dep) return;
        // A summary from before outlives a failure.
        if (page || summary.current.state === "loading") showSummary(part(scope, page));
      }),
    [read, showSummary, project, q, view, scope],
  );
  const readCalls = useCallback(
    (streamed?: Streamed<ExampleCall[]>) =>
      read("calls", streamed, async (signal) => {
        const a = await askRoute<CallsAnswer>(dependenciesApi(project, q, "calls"), signal);
        return a && a.calls;
      }, (list) => setCallsPart(part(calls, list))),
    [read, project, q, calls],
  );

  // A URL without an environment gets one: the last this person picked here, else the default. It
  // replaces the entry, so Back never lands on a URL that reads another environment. Nothing is
  // remembered, because nobody picked it. (EnvMemory cannot do this: it misses `pushState`.)
  useEffect(() => {
    if (hasEnv(paramsRecord(new URLSearchParams(params)))) return;
    const env = envToRestore(rememberedEnv(project), defaultEnvironment, knownEnvironments) ?? envParam(defaultEnvironment);
    // After this commit's effects: on a full load the router starts to follow the history in one of
    // them, and Back would skip an entry replaced before that.
    const timer = window.setTimeout(() => window.history.replaceState(null, "", hrefWithEnv(`${window.location.pathname}${window.location.search}`, env)), 0);
    return () => window.clearTimeout(timer);
  }, [params, project, defaultEnvironment, knownEnvironments]);

  useEffect(() => {
    // An answer counts only when it arrives, used or not: later it would be an old one. (React's
    // development check mounts twice, and may use its own again.)
    const arrived = taken.current === first ? held.current === null : !shown.has(first.id);
    if (arrived) taken.current = first;
    shown.add(first.id);
    const server = arrived && first.key === href ? first : null;
    const had = held.current;
    held.current ??= { table: { key: "", own: false }, calls: { key: "", own: false } };
    const now = held.current;

    // What the browser already holds, or is reading, is newer than the server's answer.
    if (now.table.key !== view || (server && !now.table.own)) {
      refreshes.current++;
      setRefreshing(false);
      if (now.table.key !== view) setTablePart(loading(view));
      now.table = { key: view, own: !server };
      if (!had || summary.current.key !== scope) {
        cancel("summary");
        showSummary(loading(scope));
      }
      // Without a kind the table is the summary: one still read on its own has nothing to add, and must not fail it.
      if (!q.dep) cancel("summary");
      const missing = summary.current.state !== "ok" && !running.current.has("summary");
      if (missing) showSummary(loading(scope));
      readTable(server?.table);
      if (q.dep && (missing || server)) readSummary(server?.summary);
    }
    if (now.calls.key !== calls || (server && calls && !now.calls.own)) {
      // Closing the drawer drops its calls, so opening it again reads them again.
      if (now.calls.key !== calls) setCallsPart(loading(calls));
      now.calls = { key: calls, own: !server };
      if (calls) readCalls(server?.calls);
      else cancel("calls");
    }
  }, [first, href, scope, view, calls, q.dep, cancel, showSummary, readTable, readSummary, readCalls]);

  useEffect(
    () => () => {
      for (const c of running.current.values()) c.abort();
      running.current.clear();
      held.current = null;
    },
    [],
  );

  const go = (next: DependenciesQuery) => {
    const to = dependenciesHref(project, next);
    // Without `window.history.state`: its Next.js mark would keep `useSearchParams` from updating.
    if (to !== href) window.history.pushState(null, "", to);
  };

  /** Reads the table again, and the summary too when that is on its own or failed as well. */
  const readAgain = (withSummary: boolean) => {
    if (held.current) held.current.table.own = true;
    setTablePart((p) => (p.state === "failed" ? loading(view) : p));
    if (summary.current.state === "failed") showSummary(loading(scope));
    return Promise.all([readTable(), q.dep && withSummary ? readSummary() : undefined]);
  };
  const refresh = async () => {
    setRefreshing(true);
    const mine = ++refreshes.current;
    await readAgain(true);
    if (refreshes.current === mine) setRefreshing(false);
  };

  const at = <T,>(p: Part<T>, key: string): Part<T> => (p.key === key ? p : loading(key));
  const table = at(tablePart, view);
  const time = at(summaryPart, scope);
  const examples = at(callsPart, calls);
  const rows = table.state === "ok" ? table.data.dependencies : null;

  const filtered = hasFilters(q);
  const empty = table.state === "ok" && table.data.dependencies.length === 0;
  const nothingYet = empty && !filtered && !table.data.counted;

  const open = (id: DependencyId) => {
    // Already open: nothing changes that would move the focus.
    if (q.open && dependencyKey(q.open) === dependencyKey(id)) return root.current?.querySelector<HTMLElement>(".dpx-drawer h2")?.focus();
    focusOn.current = dependencyKey(id);
    go({ ...q, open: id });
  };
  /** The state a filter changes: without the drawer, which a click on the filters closes too. */
  const closed = closeDrawer(q);
  const close = () => {
    (root.current?.querySelector<HTMLElement>('tr[aria-current="true"] .trx-link') ?? title.current)?.focus();
    go(closed);
  };

  return (
    <div ref={root} className="trx dpx">
      {/* The Traces explorer's title row, which is Explore's. */}
      <header className="exr-head trx-head">
        <h1 ref={title} className="exr-title" tabIndex={-1}>
          Dependencies
        </h1>
        {/* Under the drawer while it is open, so out of reach. */}
        <div className="exr-head__end" role="toolbar" aria-label="Dependencies actions" inert={q.open !== null}>
          <Tip label="Refresh dependencies">
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn ex-tbtn--icon" aria-label="Refresh dependencies" aria-busy={refreshing || undefined} onClick={refresh}>
              {refreshing ? (
                <span className="ex-tbtn__spin">
                  <Icon name="loader" />
                </span>
              ) : (
                <Icon name="refresh" />
              )}
            </button>
          </Tip>
          <Tip label={ABOUT}>
            <button type="button" className="exr-keys" aria-label={`About dependencies: ${ABOUT}`}>
              ?
            </button>
          </Tip>
        </div>
      </header>
      <DependencyFilters
        project={project}
        query={q}
        kinds={time.state === "ok" ? time.data.kinds : []}
        covered={q.open !== null}
        leftCovered={overLeft}
        href={(next) => dependenciesHref(project, next)}
        onChange={go}
      >
        <PageFilters>
          {/* Shown while the apps are read or when they could not be, so the row never shifts. */}
          <ScopePick
            field="app"
            picked={q.app}
            values={apps ? apps.map((a) => ({ value: a.id })) : null}
            label={(v) => (apps === undefined ? "App" : appName(apps, v))}
            href={(app) => dependenciesHref(project, { ...closed, app })}
            icon="box"
            unread={apps === undefined ? "Loading apps…" : "Couldn’t load the apps."}
            onPick={(app) => go({ ...closed, app })}
          />
          <ScopePick
            field="env"
            picked={q.env}
            values={environments.map((value) => ({ value }))}
            label={(v) => v}
            href={(env) => dependenciesHref(project, { ...closed, env })}
            icon="layers"
            unread=""
            onPick={(env) => {
              rememberEnv(project, envParam(env));
              go({ ...closed, env });
            }}
          />
          <TimeRangeFilter
            query={asExploreQuery(q)}
            onRange={(r) => {
              const s = pickedScope(r, TRAFFIC_RANGES);
              go("range" in s ? { ...closed, range: s.range as DependenciesQuery["range"], from: "", to: "" } : { ...closed, ...s });
            }}
          />
        </PageFilters>
      </DependencyFilters>
      {nothingYet ? (
        <StateBox
          icon={<Icon name="now" />}
          title="No dependencies yet"
          text="Database, HTTP, cache and queue calls appear here once the SDK counts them."
          action={
            <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={sdkSetupPath(project)}>
              Set up tracing
            </Link>
          }
        />
      ) : (
        <>
          {empty ? (
            <StateBox
              icon={<Icon name="explore" />}
              {...noMatch(q)}
              action={
                <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => go(filtered ? clearFilters(q) : { ...closed, range: "7d", from: "", to: "", env: "" })}>
                  {filtered ? "Clear filters" : "Show the last 7 days"}
                </button>
              }
            />
          ) : (
            <>
              {time.state !== "failed" ? (
                <TimeSummary data={time.state === "ok" ? time.data : null} picked={q.dep} />
              ) : table.state === "failed" ? null : (
                <div className="dpx-time dpx-time--failed" role="alert">
                  <p>Couldn’t load request time.</p>
                  <button
                    type="button"
                    className="ah-btn ah-btn--secondary ah-btn--sm"
                    onClick={() => {
                      showSummary(loading(scope));
                      readSummary();
                    }}
                  >
                    Try again
                  </button>
                </div>
              )}
              {table.state === "failed" ? (
                <StateBox
                  tone="error"
                  icon={<FilterIcon name="triangleAlert" />}
                  title="Couldn’t load dependencies"
                  text="Your filters are kept. Try again, or choose a shorter time range."
                  action={
                    <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => readAgain(time.state === "failed")}>
                      Try again
                    </button>
                  }
                />
              ) : (
                <>
                  <DependencyTable rows={rows} open={q.open} href={(id) => dependenciesHref(project, { ...q, open: id })} onOpen={open} />
                  <footer className="exl-foot trx-foot">
                    <p role="status">{table.state === "ok" ? footerText(table.data.dependencies.length, table.data.more) : "Loading dependencies…"}</p>
                  </footer>
                </>
              )}
            </>
          )}
        </>
      )}
      {q.open ? (
        <ExampleCalls
          project={project}
          dependency={q.open}
          rows={rows}
          calls={examples.state === "ok" ? examples.data : null}
          failed={examples.state === "failed"}
          sort={q.sort}
          onlyFailed={q.failed}
          focusOn={focusOn}
          onSort={(sort) => go({ ...q, sort })}
          onOnlyFailed={(failed) => go({ ...q, failed })}
          onRetry={() => {
            setCallsPart(loading(calls));
            readCalls();
          }}
          onClose={close}
          onDismiss={() => go(closed)}
        />
      ) : null}
    </div>
  );
}

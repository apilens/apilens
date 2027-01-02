"use client";

import { useEffect, useState } from "react";
import { asExploreQuery, paramsRecord, pickedScope } from "@/lib/explore-query";
import type { NamedApp, QueryRange } from "@/lib/identity";
import { envParam, envToRestore, hasEnv, hrefWithEnv, rememberEnv, rememberedEnv } from "@/lib/scope-defaults";
import { TRAFFIC_RANGES, appName } from "@/lib/traffic";
import { PageFilters } from "../explore/page-filters";
import { TimeRangeFilter } from "../explore/time-range";
import { ScopePick } from "../traffic/scope-select";

// What the pages of the Traces area share: how they take the server's streamed reads, the
// environment of a URL without one, and the page filters.

/**
 * A read the server began and streams when it is done: null when it failed, undefined when the
 * session could not make it, so the browser reads it instead.
 */
export type Streamed<T> = Promise<T | null | undefined>;

/** One read of a page, for the state its `key` names. */
export type Part<T> = { key: string } & ({ state: "loading" | "failed" } | { state: "ok"; data: T });

export const part = <T,>(key: string, data: T | null): Part<T> => (data === null ? { key, state: "failed" } : { key, state: "ok", data });

/** What a streamed read of the page's own names gave: undefined until it arrives, null when it failed. */
export function useStreamed<T>(read: Promise<T | null>): T | null | undefined {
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
 * A URL without an environment gets one: the last this person picked here, else the default. It
 * replaces the entry, so Back never lands on a URL that reads another environment. Nothing is
 * remembered, because nobody picked it. (EnvMemory cannot do this: it misses `pushState`.)
 */
export function useEnvInUrl(params: { toString(): string }, project: string, defaultEnvironment: string, knownEnvironments: readonly string[]): void {
  useEffect(() => {
    if (hasEnv(paramsRecord(new URLSearchParams(params.toString())))) return;
    const env = envToRestore(rememberedEnv(project), defaultEnvironment, knownEnvironments) ?? envParam(defaultEnvironment);
    // After this commit's effects: on a full load the router starts to follow the history in one of
    // them, and Back would skip an entry replaced before that.
    const timer = window.setTimeout(() => window.history.replaceState(null, "", hrefWithEnv(`${window.location.pathname}${window.location.search}`, env)), 0);
    return () => window.clearTimeout(timer);
  }, [params, project, defaultEnvironment, knownEnvironments]);
}

/** What the page filters set. "" is no app, every environment, and no window. */
interface PageScope {
  app: string;
  env: string;
  range: QueryRange;
  from: string;
  to: string;
}

/** App, Environment and Time range: the page filters, joined, as Explore's (PageFilters). */
export function ScopeFilters({
  project,
  scope,
  apps,
  environments,
  href,
  onChange,
}: {
  project: string;
  scope: PageScope;
  /** Undefined while they are read, null when they could not be. */
  apps: readonly NamedApp[] | null | undefined;
  environments: readonly string[];
  /** The page with `change` applied. */
  href: (change: Partial<PageScope>) => string;
  onChange: (change: Partial<PageScope>) => void;
}) {
  return (
    <PageFilters>
      {/* Shown while the apps are read or when they could not be, so the row never shifts. */}
      <ScopePick
        field="app"
        picked={scope.app}
        values={apps ? apps.map((a) => ({ value: a.id })) : null}
        label={(v) => (apps === undefined ? "App" : appName(apps, v))}
        href={(app) => href({ app })}
        icon="box"
        unread={apps === undefined ? "Loading apps…" : "Couldn’t load the apps."}
        onPick={(app) => onChange({ app })}
      />
      <ScopePick
        field="env"
        picked={scope.env}
        values={environments.map((value) => ({ value }))}
        label={(v) => v}
        href={(env) => href({ env })}
        icon="layers"
        unread=""
        onPick={(env) => {
          rememberEnv(project, envParam(env));
          onChange({ env });
        }}
      />
      <TimeRangeFilter
        query={asExploreQuery(scope)}
        onRange={(r) => {
          const s = pickedScope(r, TRAFFIC_RANGES);
          onChange("range" in s ? { range: s.range as QueryRange, from: "", to: "" } : s);
        }}
      />
    </PageFilters>
  );
}

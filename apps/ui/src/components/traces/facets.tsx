"use client";

import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { asExploreQuery, compactCount } from "@/lib/explore-query";
import type { NamedApp, TraceFacetField } from "@/lib/identity";
import { type TracesQuery, askRoute, tracesSearch } from "@/lib/traces";
import { appName } from "@/lib/traffic";
import type { FacetAnswer } from "@/app/api/projects/[project]/traces/facets/route";
import { Icon } from "../icons";
import { SidePanel } from "../shell/side-panel";
import { FACETS_ACTIONS_ID, FACETS_SLOT_ID } from "../explore/slots";
import { ExploreTimeRange } from "../explore/time-range";
import { Tip } from "../explore/tip";
import { isOpenMap, useStored } from "../explore/use-stored";

/**
 * The Traces page's secondary sidebar: Explore's (ExploreMenu), titled "Traces". The page portals
 * its facets and their Reset into the same slots, so both pages share one panel and one look.
 */
export function TracesMenu() {
  return (
    <SidePanel title="Traces" actions={<span id={FACETS_ACTIONS_ID} className="exf-actions" />}>
      <div id={FACETS_SLOT_ID} className="exf-slot" />
    </SidePanel>
  );
}

const LABELS: Record<TraceFacetField, string> = { status: "Status", kind: "Type", app: "App", endpoint: "Endpoint" };
const ORDER: readonly TraceFacetField[] = ["status", "kind", "app", "endpoint"];
/** Lists with more values than this get a search box, as Explore's. */
const SEARCH_FROM = 9;
const SEARCH_DEBOUNCE_MS = 400;
const LIST_MAX = 215;
const PAGE = 10;

const STATUS_TEXT: Record<string, string> = { ok: "OK", error: "Failed" };
const KIND_TEXT: Record<string, string> = { request: "Request", job: "Job", unattributed: "Other" };

type Value = { value: string; count: number };
type Read = { state: "loading" } | { state: "error" } | { state: "ok"; values: Value[]; hasMore: boolean };

/** The value of a field the query holds; a trace filter takes one value per field. */
function picked(q: TracesQuery, field: TraceFacetField): string {
  if (field === "status") return q.outcome;
  if (field === "kind") return q.kind;
  if (field === "app") return q.app;
  return q.method && q.path ? `${q.method} ${q.path}` : "";
}

/** `q` with `field` set to `value` ("" clears it). */
function withValue(q: TracesQuery, field: TraceFacetField, value: string): TracesQuery {
  if (field === "status") return { ...q, outcome: value as TracesQuery["outcome"] };
  if (field === "kind") return { ...q, kind: value as TracesQuery["kind"] };
  if (field === "app") return { ...q, app: value };
  const at = value.indexOf(" ");
  return at > 0 ? { ...q, method: value.slice(0, at), path: value.slice(at + 1) } : { ...q, method: "", path: "" };
}

/** The facet filters the panel can reset at once (time, environment and the rest stay). */
export const clearFacets = (q: TracesQuery): TracesQuery => ORDER.reduce((n, f) => withValue(n, f, ""), q);
const facetsSet = (q: TracesQuery) => ORDER.filter((f) => picked(q, f) !== "").length;

/**
 * The trace list's facet panel: Explore's (components/explore/facets.tsx) with the fields a trace
 * has, counted in stored traces. A trace filter holds one value per field, so ticking a value
 * replaces the field's other one; its own count list stays whole, as in Explore.
 */
export function TraceFacetPanel({ project, query: q, apps, onChange, refresh }: { project: string; query: TracesQuery; apps: NamedApp[] | null | undefined; onChange: (next: TracesQuery) => void; refresh: number }) {
  const [slot, setSlot] = useState<{ body: Element | null; actions: Element | null }>({ body: null, actions: null });
  useEffect(() => setSlot({ body: document.getElementById(FACETS_SLOT_ID), actions: document.getElementById(FACETS_ACTIONS_ID) }), []);
  const [open, setOpen] = useStored<Record<string, boolean>>("apilens.traces.facets.open.v1", {}, isOpenMap);
  const isOpen = (f: TraceFacetField) => open[f] ?? true;
  const set = facetsSet(q);
  const panel = (
    <div className="exf exf--x" role="region" aria-label="Filters">
      <div className="exf-scroll">
        <ExploreTimeRange
          query={asExploreQuery(q)}
          onRange={(r) => onChange({ ...q, range: r.from && r.to ? q.range : (r.range as TracesQuery["range"]), from: r.from ?? "", to: r.to ?? "" })}
        />
        {ORDER.map((f) => (
          <Facet key={f} project={project} field={f} query={q} apps={apps} onChange={onChange} open={isOpen(f)} onToggle={() => setOpen((m) => ({ ...m, [f]: !isOpen(f) }))} refresh={refresh} />
        ))}
      </div>
    </div>
  );
  return (
    <>
      {slot.body ? createPortal(panel, slot.body) : null}
      {slot.actions && set
        ? createPortal(
            <button type="button" className="exf-clear" onClick={() => onChange(clearFacets(q))}>
              Reset
            </button>,
            slot.actions,
          )
        : null}
    </>
  );
}

function Facet({
  project,
  field,
  query: q,
  apps,
  onChange,
  open,
  onToggle,
  refresh,
}: {
  project: string;
  field: TraceFacetField;
  query: TracesQuery;
  apps: NamedApp[] | null | undefined;
  onChange: (next: TracesQuery) => void;
  open: boolean;
  onToggle: () => void;
  refresh: number;
}) {
  const id = useId();
  const [read, setRead] = useState<Read>({ state: "loading" });
  const [search, setSearch] = useState("");
  const [needle, setNeedle] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [again, setAgain] = useState(0);
  const value = picked(q, field);
  // The field's own filter is left out by the API; the URL still names it, which is harmless.
  const url = `/api/projects/${encodeURIComponent(project)}/traces/facets${tracesSearch(q)}&${new URLSearchParams({ field, limit: String(limit), ...(needle ? { search: needle } : {}) })}`;

  useEffect(() => {
    const t = window.setTimeout(() => setNeedle(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    setRead((r) => (r.state === "ok" ? r : { state: "loading" }));
    askRoute<FacetAnswer>(url, stop.signal).then((a) => {
      if (a === undefined) return;
      setRead(a ? { state: "ok", values: a.facet.values.map((v) => ({ value: v.value, count: v.traces })), hasMore: a.facet.has_more } : { state: "error" });
    });
    return () => stop.abort();
    // `refresh` and `again` read the same URL anew.
  }, [open, url, refresh, again]);

  const label = (v: string) => (field === "status" ? (STATUS_TEXT[v] ?? v) : field === "kind" ? (KIND_TEXT[v] ?? v) : field === "app" ? (apps ? appName(apps, v) : v) : v);
  const values = read.state === "ok" ? read.values : [];
  const searchable = field === "endpoint" && (needle !== "" || values.length > SEARCH_FROM || (read.state === "ok" && read.hasMore));

  return (
    <section className={`exf-facet${open ? " is-open" : ""}`} aria-labelledby={`${id}-h`}>
      <div className="exf-facet__head">
        <h3 className="exf-facet__title" id={`${id}-h`}>
          <button type="button" aria-expanded={open} aria-controls={`${id}-b`} onClick={onToggle}>
            <Icon name={open ? "chevronDown" : "chevronRight"} />
            <span className="exf-facet__name">{LABELS[field]}</span>
            {value ? (
              <span className="exf-badge" aria-label="1 selected">
                1
              </span>
            ) : null}
          </button>
        </h3>
        {value ? (
          <Tip label={`Reset ${LABELS[field]}`}>
            <button type="button" className="exf-clear" aria-label={`Reset ${LABELS[field]}`} onClick={() => onChange(withValue(q, field, ""))}>
              Reset
            </button>
          </Tip>
        ) : !open ? (
          <span className="exf-any">Any</span>
        ) : null}
      </div>
      {open ? (
        <div className="exf-facet__body" id={`${id}-b`}>
          {searchable ? (
            <div className="ah-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={`Search ${LABELS[field]}`}
                placeholder="Search"
                value={search}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && search) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearch("");
                  }
                }}
              />
            </div>
          ) : null}
          {read.state === "error" ? (
            <p className="exf-note">
              Couldn’t load the counts.{" "}
              <button type="button" className="exf-link" onClick={() => setAgain((n) => n + 1)}>
                Retry
              </button>
            </p>
          ) : read.state === "loading" ? (
            <ul className="exf-list" aria-busy="true" aria-label={`${LABELS[field]} values`}>
              {[0, 1, 2].map((i) => (
                <li key={i} className="exf-item exf-item--skeleton">
                  <span className="exl-bone exf-bone-check" />
                  <span className="exl-bone" />
                </li>
              ))}
            </ul>
          ) : values.length === 0 ? (
            <div className="exf-empty">
              {needle ? (
                <>
                  <p className="exf-empty__title">No results found</p>
                  <p>Try a different search term</p>
                </>
              ) : (
                <p>No values in this range</p>
              )}
            </div>
          ) : (
            <ul className="exf-list" aria-label={`${LABELS[field]} values`} style={{ maxHeight: LIST_MAX }}>
              {values.map((v) => (
                <ValueRow
                  key={v.value}
                  field={field}
                  value={v.value}
                  label={label(v.value)}
                  count={v.count}
                  checked={value === v.value}
                  onSet={(on) => onChange(withValue(q, field, on ? v.value : ""))}
                />
              ))}
            </ul>
          )}
          {read.state === "ok" && read.hasMore && values.length > 0 ? (
            <button type="button" className="exf-more" onClick={() => setLimit((n) => Math.min(50, n + PAGE))}>
              Show more
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** One value: Explore's row (checkbox, label, count, Only on hover); Status shows Explore's level dot. */
function ValueRow({ field, value, label, count, checked, onSet }: { field: TraceFacetField; value: string; label: string; count: number; checked: boolean; onSet: (on: boolean) => void }) {
  const id = useId();
  return (
    <li className={`exf-item${checked ? " is-checked" : ""}`}>
      <input id={id} type="checkbox" checked={checked} onChange={(e) => onSet(e.target.checked)} />
      <label htmlFor={id} className={`exf-label${field === "endpoint" ? " is-mono" : ""}`} title={label}>
        {field === "status" ? (
          <span className="exf-level">
            <span className={`exf-dot exf-dot--${value === "error" ? "error" : "success"}`} aria-hidden="true" />
            <span className="exf-level__name">{label}</span>
          </span>
        ) : field === "endpoint" ? (
          <span className="exf-path">
            <bdi>{label}</bdi>
          </span>
        ) : (
          <span className="exf-label__text">{label}</span>
        )}
      </label>
      <span className="exf-count" title={`${count.toLocaleString("en-US")} traces`}>
        {compactCount(count)}
      </span>
      <button type="button" className="exf-only" aria-label={`Only ${label}`} onClick={() => onSet(true)}>
        Only
      </button>
    </li>
  );
}

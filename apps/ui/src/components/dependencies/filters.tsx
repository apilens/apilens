"use client";

import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type DependenciesQuery, clearFilters, explorerQuery, hasFilters, shownKinds } from "@/lib/dependencies";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import type { DependencyKindTotal } from "@/lib/identity";
import { type EndpointOption, askRoute, tracesApi } from "@/lib/traces";
import type { EndpointsAnswer } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT, TRAFFIC_RANGES } from "@/lib/traffic";
import { FilterIcon } from "../explore/filter-icons";
import { TimeRangePill } from "../explore/time-range";
import { Tip } from "../explore/tip";

type Change = (next: DependenciesQuery) => void;

/** The filter row (Figma 645:1032): the time range, the endpoint and Clear on the left, the kinds on the right. */
export function DependencyFilters({
  project,
  query: q,
  kinds,
  covered,
  clearCovered,
  onChange,
}: {
  project: string;
  query: DependenciesQuery;
  /** What the summary counted; "Other" is offered only when it has calls. */
  kinds: readonly DependencyKindTotal[];
  /** The drawer lies over the kinds, so nothing may reach them. */
  covered: boolean;
  /** On a narrower window it can lie over Clear too. */
  clearCovered: boolean;
  onChange: Change;
}) {
  const row = useRef<HTMLDivElement>(null);
  const filtered = hasFilters(q);
  /** Clear was pressed: it goes away with the filters, so the endpoint button takes the focus. */
  const cleared = useRef(false);
  useEffect(() => {
    if (filtered || !cleared.current) return;
    cleared.current = false;
    row.current?.querySelector<HTMLElement>(".trx-add__btn")?.focus();
  }, [filtered]);
  return (
    <div ref={row} className="trx-tools" role="group" aria-label="Filters">
      <div className="exp trx-exp">
        <ul className="exp-pills" aria-label="Time range">
          <TimeRangePill
            query={asExploreQuery(q)}
            onRange={(r) => {
              const s = pickedScope(r, TRAFFIC_RANGES);
              onChange("range" in s ? { ...q, range: s.range as DependenciesQuery["range"], from: "", to: "" } : { ...q, ...s });
            }}
          />
        </ul>
        <EndpointFilter project={project} query={q} onChange={onChange} />
        {filtered ? (
          <button
            type="button"
            className="exp-clear trx-clear"
            inert={clearCovered}
            onClick={() => {
              cleared.current = true;
              onChange(clearFilters(q));
            }}
          >
            Clear
          </button>
        ) : null}
      </div>
      <div className="dpx-kinds" role="group" aria-label="Kind" inert={covered}>
        {[{ kind: "" as const, label: "All" }, ...shownKinds(kinds, q.dep)].map(({ kind, label }) => (
          <button key={kind} type="button" className="dpx-chip" aria-pressed={q.dep === kind} onClick={() => onChange({ ...q, dep: kind })}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The endpoint panel's width in px, to keep it inside the window. */
const PANEL_WIDTH = 300;

type Endpoints = { state: "loading" | "failed" } | { state: "ok"; list: readonly EndpointOption[]; /** Less busy ones may be missing. */ capped: boolean };

const nameOf = (e: EndpointOption) => `${e.method} ${e.path}`.trim();

/** The endpoints of the page's time, environment and app, read each time the panel opens. */
function useEndpoints(url: string, open: boolean): Endpoints {
  const [read, setRead] = useState<Endpoints>({ state: "loading" });
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    askRoute<EndpointsAnswer>(url, stop.signal).then((a) => {
      if (a !== undefined) setRead(a ? { state: "ok", list: a.endpoints, capped: a.capped } : { state: "failed" });
    });
    // The next panel starts without this one's list.
    return () => {
      stop.abort();
      setRead({ state: "loading" });
    };
  }, [url, open]);
  return read;
}

/** The panel's line: when it has no endpoints to list, or may not list them all. */
function endpointsNote(read: Endpoints, matches: number, search: string): string | null {
  if (read.state !== "ok") return read.state === "loading" ? "Loading endpoints…" : "Couldn’t load endpoints.";
  const busiest = read.capped ? `Only the ${ENDPOINTS_LIMIT} busiest endpoints are listed.` : null;
  if (matches > 0) return busiest;
  return search ? ["No matches.", busiest].filter(Boolean).join(" ") : "No endpoints in this time range.";
}

/**
 * "Filter by endpoint…", or the picked endpoint as a chip in its place. Either opens a panel that
 * lists the endpoints, busiest first, with a box that narrows them.
 */
function EndpointFilter({ project, query: q, onChange }: { project: string; query: DependenciesQuery; onChange: Change }) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const [shift, setShift] = useState(0);
  const picked = q.path ? nameOf(q) : "";
  /** The endpoint whose chip (or, for "", the button) takes the focus once it is there. */
  const focusOn = useRef<string | null>(null);

  const read = useEndpoints(tracesApi(project, explorerQuery(q), "endpoints"), open);
  const needle = text.trim().toLowerCase();
  const list = read.state === "ok" ? read.list.filter((e) => nameOf(e).toLowerCase().includes(needle)) : [];
  const current = Math.min(at, Math.max(0, list.length - 1));
  const activeId = open && list[current] ? `${id}-${current}` : undefined;
  const note = endpointsNote(read, list.length, needle);

  const show = () => {
    focusOn.current = null;
    setText("");
    setAt(0);
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const set = (e: EndpointOption | null) => {
    focusOn.current = e ? nameOf(e) : "";
    setOpen(false);
    onChange({ ...q, method: e?.method ?? "", path: e?.path ?? "" });
  };

  // The chip and the button take each other's place only once the URL has changed.
  useEffect(() => {
    if (open || focusOn.current !== picked) return;
    focusOn.current = null;
    const now = document.activeElement;
    if (!now || now === document.body || root.current?.contains(now)) trigger.current?.focus();
  }, [open, picked]);

  useLayoutEffect(() => {
    if (!open) return;
    const left = root.current?.getBoundingClientRect().left ?? 0;
    setShift(Math.max(8 - left, Math.min(0, window.innerWidth - 8 - PANEL_WIDTH - left)));
    input.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [open]);

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const n = list.length;
    if (e.key === "ArrowDown") setAt(n ? (current + 1) % n : 0);
    else if (e.key === "ArrowUp") setAt(n ? (current - 1 + n) % n : 0);
    else if (e.key === "Enter") {
      if (list[current]) set(list[current]);
    } else return;
    e.preventDefault();
  };

  const opens = { ref: trigger, type: "button", "aria-haspopup": "dialog", "aria-expanded": open, onClick: () => (open ? close() : show()) } as const;
  return (
    <div
      ref={root}
      className="trx-add"
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return;
        e.preventDefault();
        close();
      }}
    >
      {picked ? (
        <div className="exp-pill">
          <button {...opens} className="exp-pill__body" aria-label={`Change filter: Endpoint = ${picked}`} title={`Endpoint = ${picked}`}>
            <span className="exp-pill__field">Endpoint</span> <span className="exp-pill__op">=</span> <span className="exp-pill__value is-mono">{picked}</span>
          </button>
          <Tip label="Remove filter">
            <button type="button" className="exp-pill__x" aria-label={`Remove filter: Endpoint = ${picked}`} onClick={() => set(null)}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
              </svg>
            </button>
          </Tip>
        </div>
      ) : (
        <button {...opens} className="trx-add__btn">
          Filter by endpoint…
        </button>
      )}
      {open ? (
        <div className="trx-menu" role="dialog" aria-label="Filter by endpoint" style={{ left: shift }} onMouseDown={(e) => e.target !== input.current && e.preventDefault()}>
          <div className="ah-pop exp-menu exp-menu--x trx-panel">
            <label className="exp-menu__input">
              <FilterIcon name="filter" />
              <input
                ref={input}
                type="text"
                role="combobox"
                aria-label="Find an endpoint"
                aria-expanded={list.length > 0}
                aria-controls={list.length > 0 ? `${id}-list` : undefined}
                aria-autocomplete="list"
                aria-activedescendant={activeId}
                placeholder="Find an endpoint…"
                value={text}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => {
                  setText(e.target.value);
                  setAt(0);
                }}
                onKeyDown={onKeyDown}
              />
            </label>
            {list.length ? (
              <ul id={`${id}-list`} role="listbox" aria-label="Endpoints">
                {list.map((e, i) => (
                  <li
                    key={nameOf(e)}
                    id={`${id}-${i}`}
                    role="option"
                    aria-selected={i === current}
                    className={i === current ? "is-active" : undefined}
                    title={nameOf(e)}
                    onMouseMove={() => i !== current && setAt(i)}
                    onClick={() => set(e)}
                  >
                    <span className="exp-menu__text is-mono">{nameOf(e)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {note ? (
              <p className={`exp-menu__note${read.state === "failed" ? " is-error" : ""}`} role={read.state === "failed" ? "alert" : "status"}>
                {note}
              </p>
            ) : null}
            <p className="exp-menu__keys" aria-hidden="true">
              <span>
                <kbd>↑↓</kbd> move
              </span>
              <span>
                <kbd>↵</kbd> pick
              </span>
              <span>
                <kbd>Esc</kbd> close
              </span>
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

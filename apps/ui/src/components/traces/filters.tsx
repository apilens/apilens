"use client";

import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { asExploreQuery, pickedScope } from "@/lib/explore-query";
import {
  type Choice,
  type TraceChip,
  type TraceFilterField,
  type TracesQuery,
  TRACE_FIELDS,
  MAX_SEARCH,
  askRoute,
  clearFilters,
  consumersApi,
  fieldLabel,
  filterValue,
  fixedChoices,
  hasFilters,
  pausedFilters,
  traceChips,
  tracesApi,
  withFilter,
} from "@/lib/traces";
import type { EndpointsAnswer } from "@/lib/traces-read";
import { ENDPOINTS_LIMIT, TRAFFIC_RANGES } from "@/lib/traffic";
import { FilterIcon } from "../explore/filter-icons";
import { TimeRangePill } from "../explore/time-range";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";

const ICONS: Record<TraceFilterField, ReactNode> = {
  endpoint: <FilterIcon name="route" />,
  outcome: <FilterIcon name="triangleAlert" />,
  duration: <Icon name="clock" />,
  kind: <FilterIcon name="hash" />,
  consumer: <FilterIcon name="user" />,
  dep: <FilterIcon name="database" />,
  spanKind: <FilterIcon name="code" />,
};

/** How long after the last key a consumer search is sent. */
const SEARCH_WAIT_MS = 250;
/** The menu's width: one panel, whose fields give way to the open one's values, as Explore's. */
const MENU_WIDTH = 300;

/** A chip's text, as it reads on screen. */
const chipText = (c: TraceChip) => [c.label, c.op, c.value].filter(Boolean).join(" ");
const chipName = (c: TraceChip) => `${chipText(c)}${c.paused ? ", paused" : ""}`;

type Values = { state: "loading" | "failed" } | { state: "ok"; values: readonly Choice[]; /** Less busy values may be missing. */ capped?: boolean };

/** The values of the open filter: its fixed ones, or the project's, read when the panel opens. */
function useValues(project: string, q: TracesQuery, field: TraceFilterField | null, text: string): Values {
  const [read, setRead] = useState<{ url: string } & Values>({ url: "", state: "loading" });
  const search = field === "consumer" ? text.trim() : "";
  const url = field === "endpoint" ? tracesApi(project, q, "endpoints") : field === "consumer" ? consumersApi(project, q, search) : "";
  useEffect(() => {
    if (!url) {
      setRead({ url: "", state: "loading" });
      return;
    }
    const stop = new AbortController();
    const timer = window.setTimeout(
      async () => {
        let values: readonly Choice[] | null | undefined;
        let capped = false;
        if (field === "endpoint") {
          const a = await askRoute<EndpointsAnswer>(url, stop.signal);
          values = a && a.endpoints.map((e) => ({ value: `${e.method} ${e.path}`, label: `${e.method} ${e.path}` }));
          capped = a?.capped ?? false;
        } else {
          const a = await askRoute<{ ok: true; values: { value: string; label?: string }[] }>(url, stop.signal);
          values = a && a.values.map((v) => ({ value: v.value, label: v.label || v.value, ...(v.label && v.label !== v.value ? { detail: v.value } : {}) }));
        }
        if (values !== undefined) setRead(values ? { url, state: "ok", values, capped } : { url, state: "failed" });
      },
      search ? SEARCH_WAIT_MS : 0,
    );
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [url, field, search]);

  if (!field) return { state: "loading" };
  const fixed = fixedChoices(field);
  const all: Values = fixed ? { state: "ok", values: fixed } : read.url === url ? read : { state: "loading" };
  const needle = field === "consumer" ? "" : text.trim().toLowerCase();
  if (all.state !== "ok" || !needle) return all;
  return { ...all, values: all.values.filter((v) => v.label.toLowerCase().includes(needle)) };
}

/** The value panel's line: when it has no values to list, or may not list them all. */
function valuesNote(field: TraceFilterField, values: Values, text: string): string | null {
  const what = field === "endpoint" ? "endpoints" : field === "consumer" ? "consumers" : "values";
  if (values.state !== "ok") return values.state === "loading" ? `Loading ${what}…` : `Couldn’t load ${what}.`;
  const busiest = values.capped ? `Only the ${ENDPOINTS_LIMIT} busiest endpoints are listed.` : null;
  if (values.values.length > 0) return busiest;
  return text.trim() ? ["No matches.", busiest].filter(Boolean).join(" ") : `No ${what} in this time range.`;
}

/**
 * The filter row, Explore's (PillBar): the time range, then each active filter with a button to
 * change it and one to remove it, then one input that fills the rest of the row ("Add filter…").
 * Typing narrows the fields, and the values of the open one; text that names no field searches
 * spans by name (Enter, or the first option), shown as its own pill. Clear sits at the row's end.
 * During a span search the filters it cannot use are dimmed and out of reach.
 */
export function TraceFilters({ project, query: q, onChange }: { project: string; query: TracesQuery; onChange: (next: TracesQuery) => void }) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [field, setField] = useState<TraceFilterField | null>(null);
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const [shift, setShift] = useState(0);

  const paused = pausedFilters(q);
  const needle = text.trim().toLowerCase();
  const fields = field ? TRACE_FIELDS : TRACE_FIELDS.filter((f) => f.label.toLowerCase().includes(needle));
  const usable = fields.filter((f) => !paused.includes(f.field));
  /** The first option while text is typed and no field is open: search spans by that name. */
  const spanText = !field ? text.trim().slice(0, MAX_SEARCH) : "";
  const lead = spanText ? 1 : 0;
  const values = useValues(project, q, open ? field : null, text);
  const choices = field && values.state === "ok" ? values.values : [];
  const note = field ? valuesNote(field, values, text) : null;
  const size = field ? choices.length : lead + usable.length;
  const current = Math.min(at, Math.max(0, size - 1));
  const fieldAt = (i: number) => usable[i - lead];
  const activeId = field ? (choices[current] ? `${id}-v-${current}` : undefined) : lead && current === 0 ? `${id}-span` : fieldAt(current) ? `${id}-f-${fieldAt(current).field}` : undefined;

  const show = (next: TraceFilterField | null) => {
    const value = next ? filterValue(q, next) : "";
    setField(next);
    setText("");
    setAt(next ? Math.max(0, fixedChoices(next)?.findIndex((c) => c.value === value) ?? 0) : 0);
    setOpen(true);
    input.current?.focus();
  };
  const back = () => {
    const from = TRACE_FIELDS.filter((f) => !paused.includes(f.field)).findIndex((f) => f.field === field);
    show(null);
    setAt(Math.max(0, from));
  };
  const close = () => {
    setOpen(false);
    setField(null);
    setText("");
  };
  const searchSpans = (name: string) => {
    onChange({ ...q, q: name });
    close();
  };
  const set = (f: TraceFilterField, value: string) => {
    onChange(withFilter(q, f, value));
    close();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const left = input.current?.getBoundingClientRect().left ?? 0;
    setShift(Math.max(8 - left, Math.min(0, window.innerWidth - 8 - MENU_WIDTH - left)));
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
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [open, activeId]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const box = e.currentTarget;
    const act = (fn: () => void) => {
      e.preventDefault();
      fn();
    };
    if (e.key === "ArrowDown") act(() => setAt(size ? (current + 1) % size : 0));
    else if (e.key === "ArrowUp") act(() => setAt(size ? (current - 1 + size) % size : 0));
    else if (e.key === "Enter")
      act(() => {
        if (field) {
          if (choices[current]) set(field, choices[current].value);
        } else if (lead && current === 0) searchSpans(spanText);
        else if (fieldAt(current)) show(fieldAt(current).field);
      });
    else if (!field && e.key === "ArrowRight" && box.selectionStart === text.length && fieldAt(current)) act(() => show(fieldAt(current).field));
    else if (field && text === "" && (e.key === "ArrowLeft" || e.key === "Backspace")) act(back);
  };

  return (
    <div className="exp trx-exp">
      <ul className="exp-pills" aria-label="Active filters">
        <TimeRangePill
          query={asExploreQuery(q)}
          onRange={(r) => {
            const s = pickedScope(r, TRAFFIC_RANGES);
            onChange("range" in s ? { ...q, range: s.range as TracesQuery["range"], from: "", to: "" } : { ...q, ...s });
          }}
        />
        {q.q ? (
          <li className="exp-pill">
            <button
              type="button"
              className="exp-pill__body"
              aria-label={`Change span search: ${q.q}`}
              title={`Span name contains ${q.q}`}
              onClick={() => {
                show(null);
                setText(q.q);
              }}
            >
              <span className="exp-pill__field">Span name</span> <span className="exp-pill__op">contains</span> <span className="exp-pill__value">{q.q}</span>
            </button>
            <Tip label="Remove filter">
              <button
                type="button"
                className="exp-pill__x"
                aria-label={`Remove span search: ${q.q}`}
                onClick={() => {
                  onChange({ ...q, q: "" });
                  input.current?.focus();
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </Tip>
          </li>
        ) : null}
        {traceChips(q).map((c) => (
          <li key={c.field} className={`exp-pill${c.paused ? " is-paused" : ""}`}>
            <button type="button" className="exp-pill__body" aria-label={`Change filter: ${chipName(c)}`} title={chipText(c)} disabled={c.paused} onClick={() => show(c.field)}>
              <span className="exp-pill__field">{c.label}</span> {c.op ? <span className="exp-pill__op">{c.op}</span> : null}{" "}
              <span className={`exp-pill__value${c.field === "endpoint" ? " is-mono" : ""}`}>{c.value}</span>
            </button>
            <Tip label="Remove filter">
              <button
                type="button"
                className="exp-pill__x"
                aria-label={`Remove filter: ${chipName(c)}`}
                disabled={c.paused}
                onClick={() => {
                  onChange(withFilter(q, c.field, ""));
                  input.current?.focus();
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                </svg>
              </button>
            </Tip>
          </li>
        ))}
      </ul>
      <div
        ref={root}
        className="exp-field trx-add"
        onBlur={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
        }}
        onKeyDown={(e) => {
          if (!open || e.key !== "Escape") return;
          e.preventDefault();
          close();
        }}
      >
        <div className="trx-add__field">
          {field ? (
            <span className="trx-draft">
              {fieldLabel(field)} <span className="exp-pill__op">=</span>
            </span>
          ) : null}
          <input
            ref={input}
            type="text"
            role="combobox"
            className="exp-input"
            aria-label={field ? `Find a value for ${fieldLabel(field)}` : "Add filter, or search spans by name"}
            aria-expanded={open && size > 0}
            aria-controls={open && size > 0 ? (field ? `${id}-values` : `${id}-fields`) : undefined}
            aria-autocomplete="list"
            aria-activedescendant={open ? activeId : undefined}
            placeholder={field === "endpoint" ? "Find an endpoint…" : field === "consumer" ? "Find a consumer…" : field ? "Pick a value…" : "Add filter…"}
            value={text}
            maxLength={MAX_SEARCH}
            spellCheck={false}
            autoComplete="off"
            onFocus={() => !open && show(field)}
            onClick={() => !open && show(field)}
            onChange={(e) => {
              setText(e.target.value);
              setAt(0);
              if (!open) setOpen(true);
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        {open ? (
          <div className="trx-menu" role="dialog" aria-label="Add filter" style={{ left: shift }} onMouseDown={(e) => e.target !== input.current && e.preventDefault()}>
            <div className="ah-pop exp-menu exp-menu--x trx-panel">
              {field ? (
                <>
                  <p className="exp-menu__head trx-menu__back">
                    <button type="button" onClick={back}>
                      Fields
                    </button>
                    <span aria-hidden="true">/</span>
                    <span>{fieldLabel(field)}</span>
                  </p>
                  {choices.length ? (
                    <ul id={`${id}-values`} className="trx-values" role="listbox" aria-label={`${fieldLabel(field)} values`}>
                      {choices.map((v, i) => (
                        <li
                          key={v.value}
                          id={`${id}-v-${i}`}
                          role="option"
                          aria-selected={i === current}
                          className={i === current ? "is-active" : undefined}
                          title={v.label}
                          onMouseMove={() => i !== current && setAt(i)}
                          onClick={() => set(field, v.value)}
                        >
                          <span className={field === "endpoint" ? "is-mono" : undefined}>{v.label}</span>
                          {v.detail ? <small>{v.detail}</small> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {note ? (
                    <p className={`exp-menu__note${values.state === "failed" ? " is-error" : ""}`} role={values.state === "failed" ? "alert" : "status"}>
                      {note}
                    </p>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="exp-menu__head" id={`${id}-head`}>
                    Fields
                  </p>
                  {lead || fields.length ? (
                    <ul id={`${id}-fields`} role="listbox" aria-labelledby={`${id}-head`}>
                      {lead ? (
                        <li id={`${id}-span`} role="option" aria-selected={current === 0} className={current === 0 ? "is-active" : undefined} onMouseMove={() => current !== 0 && setAt(0)} onClick={() => searchSpans(spanText)}>
                          <span className="exp-menu__ic">
                            <Icon name="explore" />
                          </span>
                          <span className="exp-menu__text">
                            Span name contains <strong>{spanText}</strong>
                          </span>
                        </li>
                      ) : null}
                      {fields.map((f) => {
                        const off = paused.includes(f.field);
                        const active = field ? f.field === field : fieldAt(current)?.field === f.field;
                        return (
                          <li
                            key={f.field}
                            id={`${id}-f-${f.field}`}
                            role="option"
                            aria-selected={active}
                            aria-disabled={off || undefined}
                            className={active ? "is-active" : undefined}
                            onMouseMove={() => !field && !off && !active && setAt(lead + usable.indexOf(f))}
                            onClick={() => !off && show(f.field)}
                          >
                            <span className="exp-menu__ic">{ICONS[f.field]}</span>
                            <span className="exp-menu__text">{f.label}</span>
                            {off ? <span className="exp-menu__detail">paused</span> : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="exp-menu__note" role="status">
                      No matches.
                    </p>
                  )}
                </>
              )}
              <p className="exp-menu__keys" aria-hidden="true">
                <span>
                  <kbd>↑↓</kbd> move
                </span>
                <span>
                  <kbd>↵</kbd> pick
                </span>
                {field ? (
                  <span>
                    <kbd>⌫</kbd> back
                  </span>
                ) : null}
                <span>
                  <kbd>Esc</kbd> close
                </span>
              </p>
            </div>
          </div>
        ) : null}
      </div>
      {hasFilters(q) || q.q ? (
        <button type="button" className="exp-clear trx-clear" onClick={() => onChange({ ...clearFilters(q), q: "" })}>
          Clear
        </button>
      ) : null}
    </div>
  );
}

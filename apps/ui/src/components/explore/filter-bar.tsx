"use client";

import { useRouter } from "next/navigation";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { compactCount } from "@/lib/explore-query";
import { type MetricCond, type MetricField, OP_SYMBOL, metricText, parseMetricInput } from "@/lib/traffic-metrics";
import { FilterIcon } from "./filter-icons";
import { Tip } from "./tip";
import "./explore-filter.css";

/** One value to pick: `on` marks a value in force, `href` is the page with the pick applied. */
export interface FilterOption {
  value: string;
  label: string;
  count?: number;
  on: boolean;
  href: string;
  icon?: ReactNode;
}

/**
 * A field to filter by: values to pick from (`options`), a number to compare (`metric`), or a value
 * typed in (`typed`: what was typed is the one row, e.g. "Contains “orders”").
 */
export interface FilterField {
  key: string;
  label: string;
  icon: ReactNode;
  mono?: boolean;
  options?: FilterOption[];
  metric?: { field: MetricField; href: (c: MetricCond) => string };
  typed?: { row: (text: string) => string; href: (text: string) => string };
  /** The value input's text ("Find an endpoint…"); the field's label with "…" by default. */
  hint?: string;
  /** The options already match what was typed (the page searched for them), so none is hidden here. */
  searched?: boolean;
  /** A line under the values: still loading, could not load, or only some are listed. */
  note?: { text: string; error?: boolean };
  /**
   * A condition built from what is typed, in steps (a key, an operator, a value): its rows for the
   * text so far. A row with `href` applies it; one with `fill` puts that text in the input for the
   * next step.
   */
  compose?: (text: string) => ComposeRow[];
}

/** One row of a composed field: applies a link, or fills the input for the next step. */
export interface ComposeRow {
  key: string;
  text: string;
  detail?: string;
  count?: number;
  mono?: boolean;
  href?: string;
  fill?: string;
}

/** A condition in force; `without` is the page without it. */
export interface FilterPill {
  key: string;
  label: string;
  op: string;
  value: string;
  mono?: boolean;
  without: string;
  /** What clicking the pill opens: a field and its input's text (a composed condition); its own key by default. */
  edit?: { field: string; text: string };
  /** The pill's tooltip, when it says more than its words. */
  tip?: string;
}

/** The value stage's hint for a metric field. */
const METRIC_HINT: Record<MetricField, string> = { requests: "> 1000, < 50", client_errors: "> 10, < 2%, = 0", server_errors: "> 0, < 1%", p95: "> 500 ms, < 1.5 s", p50: "> 200 ms" };

/** A menu row: an icon, the text, a compact count or a detail on the right. */
type Row = { key: string; text: string; detail?: string; count?: number; mono?: boolean; icon?: ReactNode; run: () => void };

/**
 * The filter bar of the pages whose filters are links (Traffic, Apps), Explore's in look and keys.
 * Conditions are pills (`Method = POST`): click one to change it, × to remove it. In the input,
 * type to find a field, Enter, then type or pick a value and Enter; Backspace in the empty input
 * selects the last pill, again removes it; ← → move between pills; Esc closes. `/` or ⇧F focuses
 * it from anywhere. Each choice is a link, so the filters stay in the URL. App, Environment and
 * Time range are the page filters beside it (PageFilters), never pills here.
 */
export function FilterBar({
  label,
  placeholder,
  prompt,
  rowsName,
  metricTag,
  fields,
  pills,
  clear,
  navigate,
  onQuery,
}: {
  /** The input's accessible name. */
  label: string;
  /** The empty input's text without a pill, and the open menu's. */
  placeholder: string;
  prompt: string;
  /** What a metric condition narrows ("Endpoints", "Apps"). */
  rowsName: string;
  /** Marks the metric fields in the menu where the other fields narrow more than those rows. */
  metricTag?: string;
  fields: FilterField[];
  pills: FilterPill[];
  /** The page without the added filters; the page filters stay. */
  clear: string;
  /** Goes to a picked link; the router's push by default (a page may keep its state in history itself). */
  navigate?: (href: string) => void;
  /** The field being given a value and what is typed, so the page can read its values. */
  onQuery?: (field: string | null, text: string) => void;
}) {
  const router = useRouter();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const menuEl = useRef<HTMLUListElement>(null);
  const [text, setText] = useState("");
  const [menu, setMenu] = useState(false);
  const [active, setActive] = useState(0);
  const [field, setField] = useState<string | null>(null);
  const [hl, setHl] = useState<number | null>(null);

  const go = (href: string) => {
    setText("");
    setField(null);
    setMenu(false);
    setHl(null);
    if (navigate) navigate(href);
    else router.push(href);
  };

  /** From a button that goes away with its filter: the input takes the focus, its menu closed. */
  const goFromBar = (href: string) => {
    input.current?.focus();
    go(href);
  };

  // `/` or ⇧F focuses the bar, as in Explore; not while typing elsewhere.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/" || (e.key === "F" && e.shiftKey)) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const fieldDef = field ? fields.find((f) => f.key === field) : undefined;
  useEffect(() => {
    onQuery?.(field, text);
  }, [onQuery, field, text]);
  // A metric field's value stage: what was typed, read as a condition (`> 500 ms`), else the
  // operators to start one with.
  const metricRows = (f: FilterField, m: NonNullable<FilterField["metric"]>): Row[] => {
    const c = text.trim() ? parseMetricInput(m.field, text) : null;
    if (c) return [{ key: "apply", text: metricText(c), detail: "apply", icon: f.icon, run: () => go(m.href(c)) }];
    return (["gt", "lt", "eq"] as const).map((op) => ({
      key: op,
      text: `${OP_SYMBOL[op]} ${op === "gt" ? "greater than" : op === "lt" ? "less than" : "equal to"}`,
      icon: f.icon,
      run: () => {
        setText(`${OP_SYMBOL[op]} `);
        input.current?.focus();
      },
    }));
  };
  const t = text.trim().toLowerCase();
  const typed = fieldDef?.typed;
  const rows: Row[] = fieldDef
    ? fieldDef.compose
      ? fieldDef.compose(text).map((r) => ({
          key: r.key,
          text: r.text,
          detail: r.detail,
          count: r.count,
          mono: r.mono,
          icon: fieldDef.icon,
          run: () => {
            if (r.href) return go(r.href);
            setText(r.fill ?? "");
            setActive(0);
            input.current?.focus();
          },
        }))
      : fieldDef.metric
        ? metricRows(fieldDef, fieldDef.metric)
        : typed
        ? text.trim()
          ? [{ key: "typed", text: typed.row(text.trim()), detail: "add", icon: fieldDef.icon, mono: fieldDef.mono, run: () => go(typed.href(text.trim())) }]
          : []
      : (fieldDef.options ?? [])
          .filter((o) => fieldDef.searched || !t || o.label.toLowerCase().includes(t) || o.value.toLowerCase().includes(t))
          .slice(0, 50)
          // A count as Explore shows it (compact, on the right); a value in force says so instead.
          .map((o) => ({ key: o.value, text: o.label, count: o.on ? undefined : o.count, detail: o.on ? "✓ in filter" : undefined, icon: o.icon ?? fieldDef.icon, mono: fieldDef.mono, run: () => go(o.href) }))
    : fields
        .filter((f) => !t || f.label.toLowerCase().includes(t))
        .map((f) => {
          const on = pills.find((p) => p.key === f.key);
          return { key: f.key, text: f.metric && metricTag ? `${f.label} ${metricTag}` : f.label, detail: on ? `${on.op === "=" ? "" : `${on.op} `}${on.value}` : undefined, icon: f.icon, run: () => pick(f.key) };
        });
  const at = Math.min(active, Math.max(0, rows.length - 1));

  function pick(f: string, prefill = "") {
    setField(f);
    setText(prefill);
    setActive(0);
    setMenu(true);
    setHl(null);
    input.current?.focus();
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const empty = text === "";
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!menu) return setMenu(true);
      setActive((a) => Math.max(0, Math.min(rows.length - 1, a + (e.key === "ArrowDown" ? 1 : -1))));
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (!field && empty && hl !== null) return pick(pills[hl].edit?.field ?? pills[hl].key, pills[hl].edit?.text);
      rows[at]?.run();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (hl !== null) return setHl(null);
      if (field) return setField(null);
      if (menu) return setMenu(false);
      if (text) return setText("");
      input.current?.blur();
      return;
    }
    if (e.key === "Backspace" && empty) {
      e.preventDefault();
      if (field) return setField(null);
      if (hl !== null) return go(pills[hl].without);
      if (pills.length) setHl(pills.length - 1);
      setMenu(false);
      return;
    }
    if (!field && empty && pills.length && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      if (e.key === "ArrowRight" && hl === null) return;
      e.preventDefault();
      setHl(e.key === "ArrowLeft" ? (hl === null ? pills.length - 1 : Math.max(0, hl - 1)) : hl !== null && hl < pills.length - 1 ? hl + 1 : null);
    }
  };

  const showMenu = menu && (rows.length > 0 || Boolean(field));
  // The menu opens under the input, from its left edge. Near the right of the window (the bar
  // after the page's own filters, or a draft pill), it moves left as far as it needs to stay in view.
  useLayoutEffect(() => {
    const el = menuEl.current;
    if (!showMenu || !el) return;
    el.style.removeProperty("left");
    const over = el.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) el.style.left = `${parseFloat(getComputedStyle(el).left) - over}px`;
  }, [showMenu, field, pills.length]);

  return (
    <div className="exp tr-fbar">
      {pills.length ? (
        <ul className="exp-pills" aria-label="Active filters">
          {pills.map((f, n) => {
            const words = `${f.label} ${f.op === "=" ? "is" : f.op} ${f.value}`;
            return (
              <li key={f.key} className={`exp-pill${hl === n ? " is-hl" : ""}`}>
                <Tip label={f.tip ?? `Change: ${words}`}>
                  <button type="button" className="exp-pill__body" onClick={() => pick(f.edit?.field ?? f.key, f.edit?.text)}>
                    <span className="ex-sr">Change filter: </span>
                    <span className="exp-pill__field">{f.label}</span>
                    <span className="exp-pill__op">{f.op}</span>
                    <span className={`exp-pill__value${f.mono ? " is-mono" : ""}`}>{f.value}</span>
                  </button>
                </Tip>
                <Tip label="Remove filter">
                  <button type="button" className="exp-pill__x" aria-label={`Remove filter: ${words}`} onClick={() => goFromBar(f.without)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                    </svg>
                  </button>
                </Tip>
              </li>
            );
          })}
          {fieldDef ? (
            <li className="exp-pill is-draft">
              <span className="exp-pill__seg exp-pill__field">{fieldDef.label}</span>
              {fieldDef.metric || fieldDef.compose ? null : <span className="exp-pill__seg exp-pill__op">=</span>}
            </li>
          ) : null}
        </ul>
      ) : fieldDef ? (
        <ul className="exp-pills" aria-label="Filter being added">
          <li className="exp-pill is-draft">
            <span className="exp-pill__seg exp-pill__field">{fieldDef.label}</span>
            {fieldDef.metric || fieldDef.compose ? null : <span className="exp-pill__seg exp-pill__op">=</span>}
          </li>
        </ul>
      ) : null}
      <div className="exp-field">
        <input
          ref={input}
          className={`exp-input${fieldDef?.mono ? " is-mono" : ""}`}
          type="text"
          role="combobox"
          aria-label={fieldDef ? `Value for ${fieldDef.label}` : label}
          aria-expanded={showMenu}
          aria-controls={`${id}-menu`}
          aria-autocomplete="list"
          aria-activedescendant={showMenu && rows[at] ? `${id}-o-${at}` : undefined}
          aria-keyshortcuts="Shift+F /"
          placeholder={fieldDef ? (fieldDef.metric ? METRIC_HINT[fieldDef.metric.field] : (fieldDef.hint ?? `${fieldDef.label}…`)) : pills.length ? "Add filter…" : placeholder}
          value={text}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
            setHl(null);
            setMenu(true);
          }}
          onFocus={() => setMenu(true)}
          onBlur={() =>
            window.setTimeout(() => {
              setMenu(false);
              setHl(null);
              setField(null);
            }, 150)
          }
          onKeyDown={onKeyDown}
        />
        {showMenu ? (
          <ul ref={menuEl} className="ah-pop exp-menu exp-menu--x" id={`${id}-menu`} role="listbox" aria-label={fieldDef ? `${fieldDef.label} values` : "Fields"}>
            <li className="exp-menu__input" role="presentation" aria-hidden="true">
              <FilterIcon name="filter" />
              <span className={text ? `exp-menu__typed${fieldDef?.mono ? " is-mono" : ""}` : "exp-menu__prompt"}>
                {text || (fieldDef ? (fieldDef.metric ? METRIC_HINT[fieldDef.metric.field] : (fieldDef.hint ?? `${fieldDef.label}…`)) : prompt)}
              </span>
            </li>
            <li className="exp-menu__head" role="presentation">
              {fieldDef ? (fieldDef.metric ? `${rowsName} where ${fieldDef.label} is` : "Values") : "Fields"}
              {fieldDef && !fieldDef.metric ? <span className="ex-sr">{` for ${fieldDef.label}`}</span> : null}
            </li>
            {rows.map((o, i) => (
              <li
                key={o.key}
                id={`${id}-o-${i}`}
                role="option"
                aria-selected={i === at}
                className={i === at ? "is-active" : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => i !== at && setActive(i)}
                onClick={() => o.run()}
              >
                {o.icon ? <span className="exp-menu__ic">{o.icon}</span> : null}
                <span className={`exp-menu__text${o.mono ? " is-mono" : ""}`}>{o.text}</span>
                {o.count !== undefined ? <code className="exp-menu__count">{compactCount(o.count)}</code> : o.detail ? <span className="exp-menu__detail">{o.detail}</span> : null}
              </li>
            ))}
            {fieldDef?.note ? (
              <li className={`exp-menu__note${fieldDef.note.error ? " is-error" : ""}`} role="presentation">
                {fieldDef.note.text}
              </li>
            ) : fieldDef && rows.length === 0 && (text.trim() || !fieldDef.typed) ? (
              <li className="exp-menu__note" role="presentation">
                {fieldDef.metric ? `Not a value for ${fieldDef.label}: try ${METRIC_HINT[fieldDef.metric.field]}.` : `Nothing matches “${text}”.`}
              </li>
            ) : null}
            <li className="exp-menu__keys" role="presentation" aria-hidden="true">
              <span>
                <kbd>↑↓</kbd> move
              </span>
              <span>
                <kbd>↵</kbd> {fieldDef ? "add" : "pick"}
              </span>
              {fieldDef ? (
                <span>
                  <kbd>⌫</kbd> back
                </span>
              ) : null}
              <span>
                <kbd>Esc</kbd> close
              </span>
            </li>
          </ul>
        ) : null}
      </div>
      {pills.length ? (
        <Tip label="Clear added filters">
          <button type="button" className="exp-clear" onClick={() => goFromBar(clear)}>
            Clear
          </button>
        </Tip>
      ) : null}
    </div>
  );
}

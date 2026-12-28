"use client";

import { useId, useRef, useState } from "react";
import { pickerEnvironments } from "@/lib/environments";
import type { Environment } from "@/lib/identity";
import { type Cond, type ExploreQuery, clearField, compactCount, onlyValue, ticked, toggleValue } from "@/lib/explore-query";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { useAppNames } from "./app-names";
import { useFieldCounts } from "./facets";

/** Lists longer than this get a search box, as the sidebar's facets. */
const SEARCH_FROM = 9;

const WORDS = {
  app: { one: "app", all: "All apps", icon: "box" },
  env: { one: "environment", all: "All environments", icon: "layers" },
} as const;

/**
 * The title row's App and Environment selects (Figma 5.1 Explore, title row): a toolbar button
 * naming what is picked ("All apps", "checkout-api", "2 apps") that opens the field's values with
 * the same counts as its sidebar facet. A checkbox adds or removes a value, "Only" keeps just it,
 * Clear drops the field's filter; every change is an `=` condition, so the pills, the facets and
 * these selects are one filter set. The Environment select follows Project settings › Environments
 * (`environments`, null when not read): their order, hidden ones left out unless picked.
 */
export function ScopeSelect({
  project,
  query: q,
  field,
  onChange,
  refresh,
  environments = null,
}: {
  project: string;
  query: ExploreQuery;
  field: "app" | "env";
  onChange: (conds: Cond[]) => void;
  refresh: number;
  environments?: Environment[] | null;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const appName = useAppNames();
  const counts = useFieldCounts(project, q, field, refresh);
  const words = WORDS[field];
  const picked = ticked(q.conds, field);
  const label = (value: string) => (field === "app" ? (appName(value) ?? `Unknown app ${value.slice(0, 8)}`) : value);
  const shown = picked.length === 0 ? words.all : picked.length === 1 ? label(picked[0]) : `${picked.length} ${words.one === "app" ? "apps" : "environments"}`;
  // Picked values lead and stay listed (at 0 when the counts no longer hold them).
  const others = counts.values.filter((c) => !picked.includes(c.value));
  const values = [...picked.map((v) => counts.values.find((c) => c.value === v) ?? { value: v, label: "", count: 0 }), ...(field === "env" ? pickerEnvironments(others, environments) : others)];
  const needle = find.trim().toLowerCase();
  const list = needle ? values.filter((v) => `${v.value} ${label(v.value)}`.toLowerCase().includes(needle)) : values;

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`exr-scope${picked.length ? " is-set" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${field === "app" ? "App" : "Environment"}: ${shown}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name={words.icon} />
        <span className="exr-scope__text">{shown}</span>
        <Icon name="chevronDown" />
      </button>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label={field === "app" ? "Apps" : "Environments"} role="dialog" width={260} className="exv exs" id={`${id}-pop`}>
        {values.length > SEARCH_FROM ? (
          <label className="ah-search exv-find">
            <Icon name="explore" />
            <input type="search" aria-label={`Find ${words.one === "app" ? "an app" : "an environment"}`} placeholder={`Find ${words.one === "app" ? "an app" : "an environment"}…`} value={find} autoComplete="off" onChange={(e) => setFind(e.target.value)} />
          </label>
        ) : null}
        <p className="exv-label">{field === "app" ? "Apps" : "Environments"}</p>
        {counts.state === "loading" && values.length === 0 ? (
          <ul className="exs-list" aria-busy="true" aria-label="Loading">
            {[0, 1, 2].map((i) => (
              <li key={i} className="exs-item exs-item--bone">
                <span className="exl-bone" />
              </li>
            ))}
          </ul>
        ) : counts.state === "error" ? (
          <p className="exv-note">
            Couldn’t load the counts.{" "}
            <button type="button" className="exf-link" onClick={counts.retry}>
              Retry
            </button>
          </p>
        ) : list.length === 0 ? (
          <p className="exv-note">{needle ? "No matches." : "No values in this range"}</p>
        ) : (
          <ul className="exs-list" aria-label={field === "app" ? "Apps" : "Environments"}>
            {list.map((v) => {
              const on = picked.includes(v.value);
              const name = label(v.value);
              return (
                <li key={v.value} className="exs-item">
                  <label className="exs-pick">
                    <input type="checkbox" checked={on} onChange={(e) => onChange(toggleValue(q.conds, field, v.value, e.target.checked))} />
                    <span className="exs-name" title={name}>
                      {name}
                    </span>
                    <span className="exs-count" title={`${v.count.toLocaleString("en-US")} requests`}>
                      {compactCount(v.count)}
                    </span>
                  </label>
                  <button type="button" className="exs-only" aria-label={`Only ${name}`} onClick={() => onChange(onlyValue(q.conds, field, v.value))}>
                    Only
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {picked.length ? (
          <>
            <hr />
            <button type="button" className="cp-sitem exv-item" onClick={() => onChange(clearField(q.conds, field))}>
              <Icon name="x" />
              <span className="exv-item__name">Show {words.all.toLowerCase()}</span>
            </button>
          </>
        ) : null}
      </PopMenu>
    </>
  );
}

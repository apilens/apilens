"use client";

import Link from "next/link";
import { type MouseEvent, useId, useRef, useState } from "react";
import { compactCount } from "@/lib/explore-query";
import type { NamedApp } from "@/lib/identity";
import { type TrafficState, appName, trafficHref } from "@/lib/traffic";
import { Icon, type IconName } from "../icons";
import { PopMenu } from "../pop-menu";

/** Lists longer than this get a search box, as Explore's. */
const SEARCH_FROM = 9;

const WORDS = {
  app: { name: "App", one: "app", all: "All apps", title: "Apps" },
  env: { name: "Environment", one: "environment", all: "All environments", title: "Environments" },
} as const;
const ICONS = { app: "box", env: "layers" } as const satisfies Record<keyof typeof WORDS, IconName>;

/** One value of a scope select; `count` is how many requests it has, where the page knows. */
export type ScopeValue = { value: string; count?: number };

/**
 * An App or Environment select of a title row, Explore's (ScopeSelect) in look: a button naming
 * what is picked ("All apps", "Shop Orders") that opens the field's values. The page reads one app
 * and one environment, so a row picks that value (a link: the scope is in the URL), the picked one
 * again lets it go, and "Show all" clears it. With `onPick` a plain click calls it instead of
 * following the link; a click with a modifier key still opens the link.
 */
export function ScopePick({
  field,
  picked,
  values,
  label,
  href,
  icon,
  unread,
  onPick,
}: {
  field: keyof typeof WORDS;
  /** The picked value; "" is all of them. */
  picked: string;
  /** Null when they could not be read. */
  values: readonly ScopeValue[] | null;
  label: (value: string) => string;
  href: (value: string) => string;
  icon?: IconName;
  /** What the menu says when the values could not be read. */
  unread: string;
  onPick?: (value: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const words = WORDS[field];
  const shown = picked ? label(picked) : words.all;
  // The picked value leads and stays listed when the values no longer hold it.
  const all = values ?? [];
  const list0: readonly ScopeValue[] = picked ? [all.find((v) => v.value === picked) ?? { value: picked }, ...all.filter((v) => v.value !== picked)] : all;
  const needle = find.trim().toLowerCase();
  const list = needle ? list0.filter((v) => `${v.value} ${label(v.value)}`.toLowerCase().includes(needle)) : list0;
  const pick = (value: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (onPick) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      onPick(value);
      trigger.current?.focus();
    }
    setOpen(false);
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`exr-scope${picked ? " is-set" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${words.name}: ${shown}`}
        onClick={() => setOpen((o) => !o)}
      >
        {icon ? <Icon name={icon} /> : null}
        <span className="exr-scope__text">{shown}</span>
        <Icon name="chevronDown" />
      </button>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label={words.title} role="dialog" width={260} className="exv exs" id={`${id}-pop`}>
        {list0.length > SEARCH_FROM ? (
          <label className="ah-search exv-find">
            <Icon name="explore" />
            <input type="search" aria-label={`Find an ${words.one}`} placeholder={`Find an ${words.one}…`} value={find} autoComplete="off" onChange={(e) => setFind(e.target.value)} />
          </label>
        ) : null}
        <p className="exv-label">{words.title}</p>
        {values === null ? (
          <p className="exv-note">{unread}</p>
        ) : list.length === 0 ? (
          <p className="exv-note">{needle ? "No matches." : "No values in this range"}</p>
        ) : (
          <ul className="exs-list" aria-label={words.title}>
            {list.map((v) => {
              const on = v.value === picked;
              const name = label(v.value);
              return (
                <li key={v.value} className="exs-item">
                  <Link className="exs-pick" href={href(on ? "" : v.value)} scroll={false} prefetch={false} aria-current={on ? "true" : undefined} onClick={pick(on ? "" : v.value)}>
                    <span className={`tr-scope-tick${on ? " is-on" : ""}`} aria-hidden="true">
                      {on ? <Icon name="check" /> : null}
                    </span>
                    <span className="exs-name" title={name}>
                      {name}
                    </span>
                    {v.count === undefined ? null : (
                      <span className="exs-count" title={`${v.count.toLocaleString("en-US")} requests`}>
                        {compactCount(v.count)}
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {picked ? (
          <>
            <hr />
            <Link className="cp-sitem exv-item" href={href("")} scroll={false} prefetch={false} onClick={pick("")}>
              <Icon name="x" />
              <span className="exv-item__name">Show {words.all.toLowerCase()}</span>
            </Link>
          </>
        ) : null}
      </PopMenu>
    </>
  );
}

/**
 * Traffic's App and Environment selects in the title row: ScopePick with each value's request count
 * under the other filters. They replace the sidebar's Environment section (Figma 5.10, 2026-12-27).
 */
export function TrafficScopeSelect({ project, query: q, field, values, apps }: { project: string; query: TrafficState; field: "app" | "env"; values: { value: string; label: string; count: number }[] | null; apps: NamedApp[] | null }) {
  const picked = field === "app" ? q.app : q.env === "all" ? "" : q.env;
  return (
    <ScopePick
      field={field}
      picked={picked}
      // The counts leave out a picked value without requests: it has 0.
      values={values && picked && !values.some((v) => v.value === picked) ? [{ value: picked, count: 0 }, ...values] : values}
      label={(v) => (field === "app" && apps ? appName(apps, v) : v)}
      href={(v) => trafficHref(project, { ...q, [field]: v })}
      icon={ICONS[field]}
      unread="Couldn’t load the counts."
    />
  );
}

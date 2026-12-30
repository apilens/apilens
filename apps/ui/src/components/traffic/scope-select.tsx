"use client";

import Link from "next/link";
import { useId, useRef, useState } from "react";
import { compactCount } from "@/lib/explore-query";
import type { NamedApp } from "@/lib/identity";
import { type TrafficState, appName, trafficHref } from "@/lib/traffic";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";

/** Lists longer than this get a search box, as Explore's. */
const SEARCH_FROM = 9;

const WORDS = {
  app: { one: "app", many: "apps", all: "All apps", icon: "box", title: "Apps" },
  env: { one: "environment", many: "environments", all: "All environments", icon: "layers", title: "Environments" },
} as const;

type Value = { value: string; label: string; count: number };

/**
 * Traffic's App and Environment selects in the title row, Explore's (ScopeSelect) in look: a button
 * naming what is picked ("All apps", "Shop Orders") that opens the field's values with their request
 * counts under the other filters. Traffic's reads take one app and one environment, so a row picks
 * that value (a link: the scope stays in the URL), the picked one again lets it go, and "Show all"
 * clears it. They replace the sidebar's Environment section (Figma 5.10, 2026-12-27).
 */
export function TrafficScopeSelect({ project, query: q, field, values, apps, hrefFor }: { project: string; query: TrafficState; field: "app" | "env"; values: Value[] | null; apps: NamedApp[] | null; /** Another page's link for a picked value; Traffic's own by default. */ hrefFor?: (value: string) => string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState("");
  const words = WORDS[field];
  const picked = field === "app" ? q.app : q.env === "all" ? "" : q.env;
  const label = (v: string) => (field === "app" ? (apps ? appName(apps, v) : v) : v);
  const shown = picked ? label(picked) : words.all;
  // The picked value leads and stays listed (at 0 when the counts no longer hold it).
  const all = values ?? [];
  const list0 = picked ? [all.find((v) => v.value === picked) ?? { value: picked, label: "", count: 0 }, ...all.filter((v) => v.value !== picked)] : all;
  const needle = find.trim().toLowerCase();
  const list = needle ? list0.filter((v) => `${v.value} ${label(v.value)}`.toLowerCase().includes(needle)) : list0;
  const href = hrefFor ?? ((v: string) => trafficHref(project, { ...q, [field]: v }));
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`exr-scope${picked ? " is-set" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${field === "app" ? "App" : "Environment"}: ${shown}`}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name={words.icon} />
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
          <p className="exv-note">Couldn’t load the counts.</p>
        ) : list.length === 0 ? (
          <p className="exv-note">{needle ? "No matches." : "No values in this range"}</p>
        ) : (
          <ul className="exs-list" aria-label={words.title}>
            {list.map((v) => {
              const on = v.value === picked;
              const name = label(v.value);
              return (
                <li key={v.value} className="exs-item">
                  <Link className="exs-pick" href={href(on ? "" : v.value)} scroll={false} prefetch={false} aria-current={on ? "true" : undefined} onClick={() => setOpen(false)}>
                    <span className={`tr-scope-tick${on ? " is-on" : ""}`} aria-hidden="true">
                      {on ? <Icon name="check" /> : null}
                    </span>
                    <span className="exs-name" title={name}>
                      {name}
                    </span>
                    <span className="exs-count" title={`${v.count.toLocaleString("en-US")} requests`}>
                      {compactCount(v.count)}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {picked ? (
          <>
            <hr />
            <Link className="cp-sitem exv-item" href={href("")} scroll={false} prefetch={false} onClick={() => setOpen(false)}>
              <Icon name="x" />
              <span className="exv-item__name">Show {words.all.toLowerCase()}</span>
            </Link>
          </>
        ) : null}
      </PopMenu>
    </>
  );
}

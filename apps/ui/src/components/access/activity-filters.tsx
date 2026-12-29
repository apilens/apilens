"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { type ActivityFilters as Filters, AUDIT_GROUPS, AUDIT_SEARCH_MAX, groupLabel } from "@/lib/audit";
import { Icon } from "../icons";
import { hrefWithoutPage, type SearchParams } from "@/lib/pagination";

/** The range presets (Figma 09 "Last 30 days"): days back from today, or "" for any time. */
const RANGES: readonly { value: string; label: string; days?: number }[] = [
  { value: "", label: "Any time" },
  { value: "1", label: "Last 24 hours", days: 1 },
  { value: "7", label: "Last 7 days", days: 7 },
  { value: "30", label: "Last 30 days", days: 30 },
  { value: "90", label: "Last 90 days", days: 90 },
  { value: "custom", label: "Custom range…" },
];

/** `YYYY-MM-DD`, `days` before today (UTC), the `from` a preset writes. */
export function daysAgo(days: number, now: Date = new Date()): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** Which preset the URL's dates are: "" without dates, the preset whose `from` matches, else "custom". */
export function rangeOf(filters: Pick<Filters, "from" | "to">, now: Date = new Date()): string {
  if (!filters.from && !filters.to) return "";
  if (!filters.to) for (const r of RANGES) if (r.days && filters.from === daysAgo(r.days, now)) return r.value;
  return "custom";
}

/** A person offered in the Person filter. */
export interface PersonOption {
  id: string;
  name: string;
}

/** A project offered in the Project filter of the organization's audit log (#813). */
export interface ProjectOption {
  slug: string;
  name: string;
}

/**
 * The Activity filters (#812, Figma 09): on the organization's audit log a project (#813), then a search of what changed (`q`), person, kind of change and a date range (a preset, or From/To for a custom one), all in the URL. Each change
 * navigates to the URL with the new filter and without the page cursor, so the reader starts
 * again on the newest events. A filter value the lists no longer hold (a shared link) stays
 * selectable.
 */
export function ActivityFilters({
  pathname,
  params,
  filters,
  people,
  projects,
  groups,
}: {
  pathname: string;
  params: SearchParams;
  filters: Filters;
  people: PersonOption[];
  /** Offered as the Project filter when present (the organization's audit log). */
  projects?: ProjectOption[];
  groups: readonly (typeof AUDIT_GROUPS)[number][];
}) {
  const router = useRouter();
  const id = useId();
  const go = (patch: Partial<Record<keyof Filters, string>>) => router.push(hrefWithoutPage(pathname, params, { cursor: null, ...patch }), { scroll: false });
  const unknownPerson = filters.who && !people.some((p) => p.id === filters.who);
  const unknownGroup = filters.group && !groups.some((g) => g.slug === filters.group);
  const any = !!(filters.who || filters.project || filters.group || filters.from || filters.to || filters.q);
  // Search: typed text goes to the URL (`q`) 400ms after the last key, or at once on Enter.
  const [text, setText] = useState(filters.q ?? "");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => setText(filters.q ?? ""), [filters.q]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const search = (v: string, now = false) => {
    setText(v);
    window.clearTimeout(timer.current);
    const send = () => {
      if (v.trim() !== (filters.q ?? "")) go({ q: v.trim() });
    };
    if (now) send();
    else timer.current = window.setTimeout(send, 400);
  };
  const [custom, setCustom] = useState(false);
  const range = custom ? "custom" : rangeOf(filters);
  const pickRange = (v: string) => {
    if (v === "custom") return setCustom(true);
    setCustom(false);
    const preset = RANGES.find((r) => r.value === v);
    go({ from: preset?.days ? daysAgo(preset.days) : "", to: "" });
  };
  return (
    <div className="acl-filters" role="group" aria-label="Filter activity">
      <span className="st-input acl-search">
        <Icon name="search" />
        <label htmlFor={`${id}-q`} className="sr-only">
          Search activity
        </label>
        <input
          id={`${id}-q`}
          type="search"
          placeholder="Search what changed…"
          value={text}
          maxLength={AUDIT_SEARCH_MAX}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") search(text, true);
          }}
        />
      </span>
      {projects ? (
        <span className="st-input acl-select">
          <label htmlFor={`${id}-project`} className="sr-only">
            Project
          </label>
          <select id={`${id}-project`} value={filters.project ?? ""} onChange={(e) => go({ project: e.target.value })}>
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        </span>
      ) : null}
      <span className="st-input acl-select">
        <label htmlFor={`${id}-who`} className="sr-only">
          Person
        </label>
        <select id={`${id}-who`} value={filters.who ?? ""} onChange={(e) => go({ who: e.target.value })}>
          <option value="">Anyone</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {unknownPerson ? <option value={filters.who}>Someone no longer here</option> : null}
        </select>
      </span>
      <span className="st-input acl-select">
        <label htmlFor={`${id}-group`} className="sr-only">
          Kind of change
        </label>
        <select id={`${id}-group`} value={filters.group ?? ""} onChange={(e) => go({ group: e.target.value })}>
          <option value="">All changes</option>
          {groups.map((g) => (
            <option key={g.slug} value={g.slug}>
              {g.label}
            </option>
          ))}
          {unknownGroup && filters.group ? <option value={filters.group}>{groupLabel(filters.group)}</option> : null}
        </select>
      </span>
      <span className="st-input acl-select">
        <label htmlFor={`${id}-range`} className="sr-only">
          Date range
        </label>
        <select id={`${id}-range`} value={range} onChange={(e) => pickRange(e.target.value)}>
          {RANGES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </span>
      {range === "custom" ? (
        <>
          <label className="st-input acl-date">
            <span>From</span>
            <input type="date" value={filters.from ?? ""} max={filters.to} onChange={(e) => go({ from: e.target.value })} />
          </label>
          <label className="st-input acl-date">
            <span>To</span>
            <input type="date" value={filters.to ?? ""} min={filters.from} onChange={(e) => go({ to: e.target.value })} />
          </label>
        </>
      ) : null}
      {any ? (
        <Link className="cp-link acl-clear" href={pathname} scroll={false}>
          Clear filters
        </Link>
      ) : null}
    </div>
  );
}

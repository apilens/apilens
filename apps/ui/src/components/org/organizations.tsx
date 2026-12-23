"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { newOrgHref, orgHref } from "@/lib/routes";
import { type ContextOrg, orgMark, plural, roleLabel } from "@/lib/scope";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "./org.css";

/** The organizations whose name or slug holds `q` (case-insensitive); all of them for an empty `q`. */
export function matchOrgs(orgs: readonly ContextOrg[], q: string): ContextOrg[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [...orgs];
  return orgs.filter((o) => o.name.toLowerCase().includes(needle) || o.slug.includes(needle));
}

/**
 * `/organizations` (Figma "4.1 App shell" → "Screen — 6 · Organizations (account scope)", 170:612;
 * no-match state 170:770): where sign-in lands. No rail, a centred page at most 1200px wide, the
 * title "Organizations" with a one-line lead, a toolbar (search on the left, "New organization" on
 * the right), then one card per organization in a grid (one, two or three columns): its mark, name,
 * your role and how many of its projects you can see. A card opens the organization's projects
 * (`/org/<org>`); nothing opens one by itself. A search that matches nothing says so.
 */
export function Organizations({ orgs }: { orgs: ContextOrg[] }) {
  const [q, setQ] = useState("");
  const searchId = useId();
  const shown = matchOrgs(orgs, q);
  return (
    <div className="page os org-page org-page--all">
      <PageHeader title="Organizations" lead="Pick an organization to open its projects." />

      <div className="org-tools">
        <label className="org-search" htmlFor={searchId}>
          <span className="org-sr">Search for an organization</span>
          <input id={searchId} type="search" className="ah-field ah-field--full" placeholder="Search for an organization" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
        </label>
        <Link className="ah-btn ah-btn--primary ah-btn--sm" href={newOrgHref()}>
          New organization
        </Link>
      </div>

      {shown.length === 0 ? (
        <div className="org-empty" role="status">
          <p className="org-empty__t">No organizations match “{q.trim()}”</p>
          <p className="org-empty__p">Search by an organization’s name or slug.</p>
        </div>
      ) : (
        <ul className="org-grid org-grid--all" aria-label="Organizations">
          {shown.map((o) => (
            <li key={o.slug}>
              <Link href={orgHref(o.slug)} className="org-card org-card--row">
                <span className="st-mark org-card__mark" aria-hidden="true">
                  {orgMark(o)}
                </span>
                <span className="org-card__t">
                  <b>{o.name}</b>
                  <span className="org-card__sub">
                    {roleLabel(o.role)} · {plural(o.projects.length, "project")}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

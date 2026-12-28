"use client";

import Link from "next/link";
import { type ReactNode, useState } from "react";
import { ListSearch, useCanonicalPage, useListSearch } from "@/components/list-search/list-search";
import { Pagination } from "@/components/pagination/pagination";
import { filterMembers, isRestrictedAndEmpty, parseMemberFilters } from "@/lib/access-members";
import type { Candidate } from "@/lib/access-changes";
import type { AccessMember, DefaultAccess, Invitation } from "@/lib/identity";
import { formatJoined } from "@/lib/org-members";
import { type SearchParams, parsePage, slicePage } from "@/lib/pagination";
import { useCan } from "@/lib/permissions";
import { useTimeZone } from "@/lib/time-zone-context";
import { projectHref } from "@/lib/routes";
import { Notice } from "../notice";
import { Footnote, Person, ReadOnlyNote, SettingsCard, SettingsEmpty, SettingsPage, SettingsSkeleton, SettingsTable, StatusLine } from "../settings/settings";
import { InvitationRow, type OrgRef } from "./invite";
import { type Announce, MemberActions, RoleCell, useAddPeople } from "./manage";

/** Access › Members' page (Figma 07): the title, its lead and the one primary action; the section menu is the layout's (#1051). */
export function MembersFrame({ projectName, actions, children }: { projectName: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <SettingsPage wide title="Members" lead={`Who can see ${projectName}, and what they can change.`} actions={actions}>
      {children}
    </SettingsPage>
  );
}

/** Placeholder rows while the list loads. */
export function AccessMembersLoading({ projectName }: { projectName: string }) {
  return (
    <MembersFrame projectName={projectName}>
      <SettingsSkeleton label="Loading the people with access" rows={1} />
      <SettingsSkeleton label="Loading the people with access" />
    </MembersFrame>
  );
}

/**
 * `/project/<project>/access` (#806, Figma 07 Members): the project's default access as one row,
 * then everyone who can reach the project in one table (person, role, when they were added, a ⋯
 * menu) with the pending invitations (#809) as rows at its end. Holders of `access.manage` invite
 * people, change roles in place and remove people (#807); everyone else reads the same table with
 * a note saying why. A search shows once the list runs past one page, with `?q=&page=&per=` in the
 * URL. `data` is null when the API could not answer; `candidates` (the org members "Invite people"
 * offers) is null when they could not be loaded; `now` is the server's clock so the first render
 * matches. `invitations` is undefined for people without `access.manage` (none are listed), null
 * when they could not be loaded. `defaultAccess` is the project's default access card (#808).
 */
export function AccessMembers({
  project,
  projectName,
  data,
  params,
  now,
  candidates = null,
  org,
  invitations,
  defaultAccess,
}: {
  project: string;
  projectName: string;
  data: { defaultAccess: DefaultAccess; members: AccessMember[] } | null;
  params: SearchParams;
  now: number;
  candidates?: Candidate[] | null;
  org: OrgRef;
  invitations?: Invitation[] | null;
  defaultAccess?: ReactNode;
}) {
  const tz = useTimeZone();
  const can = useCan("access.manage");
  const [status, setStatus] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const announce: Announce = setStatus;
  const add = useAddPeople({ project, projectName, org, candidates, announce });
  const pathname = projectHref(project, "access");
  const list = useListSearch(pathname, params);
  const members = data?.members ?? [];
  const matched = filterMembers(members, list.query, parseMemberFilters(list.params));
  const { rows, window } = slicePage(matched, parsePage(list.params));
  useCanonicalPage(pathname, params, data && list.settled ? window : null);

  if (!data) {
    return (
      <MembersFrame projectName={projectName}>
        <Notice tone="error">Couldn’t load the people with access to {projectName}. Reload the page to try again.</Notice>
      </MembersFrame>
    );
  }

  const pending = invitations ?? [];
  // The invitations follow the people, on the last page.
  const lastPage = window.page >= window.pages;
  const searching = list.query.trim() !== "";
  const searchable = members.length > window.per || searching;
  const alone = members.length <= 1 && pending.length === 0 && !searching;

  return (
    <MembersFrame projectName={projectName} actions={add.trigger}>
      {add.dialog}
      {!can.allowed ? <ReadOnlyNote>Only project admins can change who has access. You can see everyone who does.</ReadOnlyNote> : null}
      {defaultAccess}
      <StatusLine status={status} />

      {searchable ? <ListSearch value={list.query} onChange={list.setQuery} label="Search people" placeholder="Search by name or email" controls="am-list" /> : null}

      <SettingsCard>
        {isRestrictedAndEmpty(data.defaultAccess, members) && pending.length === 0 ? (
          <SettingsEmpty title={`Nobody has been added to ${projectName}`}>
            {projectName} is restricted: only organization owners and admins can open it. People added here are listed with the role they were given.
          </SettingsEmpty>
        ) : matched.length === 0 && searching ? (
          <SettingsEmpty
            title={`Nobody matches “${list.query.trim()}”`}
            action={
              <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={pathname} scroll={false} onClick={() => list.setQuery("")}>
                Clear search
              </Link>
            }
          >
            Search looks at names and email addresses.
          </SettingsEmpty>
        ) : (
          <>
            <SettingsTable
              id="am-list"
              label={`People with access to ${projectName}`}
              head={
                <tr>
                  <th scope="col">Person</th>
                  <th scope="col">Role</th>
                  <th scope="col">Added</th>
                  <th scope="col" className="act">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              }
            >
              {rows.map((m) => (
                <tr key={m.user_id}>
                  <th scope="row">
                    <Person
                      initials={m.avatar_initials || (m.email[0] ?? "?").toUpperCase()}
                      seed={m.user_id}
                      name={m.name || m.email}
                      sub={m.name && m.name !== m.email ? m.email : undefined}
                    />
                  </th>
                  <td>
                    <RoleCell project={project} projectName={projectName} member={m} announce={announce} />
                  </td>
                  <td>
                    <time dateTime={m.added_at}>{formatJoined(m.added_at, tz)}</time>
                  </td>
                  <td className="act">
                    <MemberActions project={project} projectName={projectName} orgName={org.name} member={m} announce={announce} />
                  </td>
                </tr>
              ))}
              {lastPage && !searching
                ? pending.map((inv) => <InvitationRow key={inv.id} project={project} projectName={projectName} org={org} invitation={inv} now={now} announce={announce} />)
                : null}
            </SettingsTable>
            {alone ? (
              <SettingsEmpty
                title="Only you so far"
                action={
                  add.open ? (
                    <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={add.open}>
                      Invite people
                    </button>
                  ) : null
                }
              >
                Invite your team so they can see this project.
              </SettingsEmpty>
            ) : null}
          </>
        )}
      </SettingsCard>
      <Pagination pathname={pathname} params={list.params} total={window.total} label="Members pages" />

      {invitations === null ? <Notice tone="error">Couldn’t load the pending invitations to {projectName}. Reload the page to try again.</Notice> : null}

      <Footnote>Admins manage access, keys and the danger zone. Editors change settings. Viewers only read.</Footnote>
    </MembersFrame>
  );
}

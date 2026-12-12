"use client";

import { useState, useTransition } from "react";
import { removeRepositoryConnection } from "@/app/org/[org]/(settings)/repositories/actions";
import type { OrgRole, RepositoryConnection, RepositoryConnectionState } from "@/lib/identity";
import { canManageRepositories } from "@/lib/repository-connection";
import { roleLabel } from "@/lib/scope";
import { ObIcon } from "../onboarding/ob";
import { OrgSettingsFrame } from "./nav";
import "./org-settings.css";

type OrgRef = { slug: string; name: string; role: OrgRole };

/**
 * `/org/<org>/repositories`: the organization's Repository connection. An organization admin
 * installs the install's GitHub App on selected repositories (GitHub does the picking) and can
 * remove the connection. With no GitHub App yet, the page says so and points an instance admin
 * to where it is created; a connection GitHub no longer honours shows as broken.
 */
export function OrgRepositories({
  org,
  state,
  instanceAdmin,
  notice,
}: {
  org: OrgRef;
  state: RepositoryConnectionState | null;
  instanceAdmin: boolean;
  notice: string | null;
}) {
  const [connection, setConnection] = useState<RepositoryConnection | null>(state?.connection ?? null);
  return (
    <OrgSettingsFrame org={org.slug} role={org.role} current="repositories" title="Repositories" measure>
      {!canManageRepositories(org.role) || !state ? (
        <p className="os-note">
          <ObIcon name="lock" />
          <span>
            You’re {org.role === "admin" ? "an" : "a"} {roleLabel(org.role).toLowerCase()} of {org.name}. Only owners and admins can connect or remove the organization’s repositories.
          </span>
        </p>
      ) : (
        <>
          {notice ? (
            <p className="os-note" role="alert">
              <ObIcon name="info" />
              <span>{notice}</span>
            </p>
          ) : null}
          <ConnectionCard org={org} state={state} connection={connection} instanceAdmin={instanceAdmin} />
          {connection ? <RemoveCard org={org} onRemoved={() => setConnection(null)} /> : null}
        </>
      )}
    </OrgSettingsFrame>
  );
}

function ConnectionCard({
  state,
  connection,
  instanceAdmin,
}: {
  org: OrgRef;
  state: RepositoryConnectionState;
  connection: RepositoryConnection | null;
  instanceAdmin: boolean;
}) {
  const created = state.github_app.created;
  const broken = connection?.status === "broken";
  return (
    <section className="os-card" aria-labelledby="repo-conn">
      <div className="os-card__head">
        <h2 id="repo-conn">GitHub</h2>
        <p>Read commits and blame for Suspect commits and source links, without anyone handing over a personal token.</p>
      </div>
      <div className="os-card__body">
        {!created ? (
          <p className="os-note" id="repo-gap">
            <ObIcon name="info" />
            <span>
              GitHub App not created. {instanceAdmin ? <a href="/settings/github-app">Create it</a> : "An instance admin has to create it"} before repositories can be connected.
            </span>
          </p>
        ) : connection ? (
          <>
            <p id="repo-status" className={broken ? "ob-err" : "os-help"} role={broken ? "alert" : "status"}>
              {broken
                ? `The connection to ${connection.account_login} is broken: GitHub no longer honours the installation, so repositories can’t be read. Connect again.`
                : `Connected to ${connection.account_login} on ${connection.base_url}.`}
            </p>
            {broken && state.install_url ? (
              <a className="ah-btn ah-btn--secondary ah-btn--sm" href={state.install_url}>
                Connect again
              </a>
            ) : null}
          </>
        ) : (
          <>
            <p className="os-help">Not connected. Install the APILens GitHub App on the repositories APILens may read; nothing else is accessible to it.</p>
            {state.install_url ? (
              <a className="ah-btn ah-btn--primary ah-btn--sm" href={state.install_url}>
                Connect GitHub
              </a>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function RemoveCard({ org, onRemoved }: { org: OrgRef; onRemoved: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const remove = () => {
    if (pending) return;
    start(async () => {
      const result = await removeRepositoryConnection(org.slug);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onRemoved();
    });
  };
  return (
    <section className="os-card os-card--danger" aria-labelledby="repo-remove">
      <div className="os-card__head">
        <h2 id="repo-remove">Remove connection</h2>
      </div>
      <div className="os-card__body">
        <div className="os-danger">
          <p className="t">
            <b>Disconnect {org.name}’s repositories</b>
            Apps go back to their own or the project’s repository link. The App stays installed on GitHub; uninstall it there to revoke its access.
          </p>
          <button type="button" className={`ah-btn ah-btn--sm os-btn-outline-danger${pending ? " is-loading" : ""}`} onClick={remove} disabled={pending}>
            Remove connection
          </button>
        </div>
        {error ? (
          <p className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}

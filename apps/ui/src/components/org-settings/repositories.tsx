"use client";

import { useState, useTransition } from "react";
import { authorizeGitLab, removeRepositoryConnection } from "@/app/org/[org]/(settings)/repositories/actions";
import type { OrgRole, RepositoryConnection, RepositoryConnectionState } from "@/lib/identity";
import { canManageRepositories } from "@/lib/repository-connection";
import { roleLabel } from "@/lib/scope";
import { ObIcon } from "../onboarding/ob";
import { OrgSettingsFrame } from "./nav";
import "./org-settings.css";

type OrgRef = { slug: string; name: string; role: OrgRole };

/**
 * `/org/<org>/repositories`: the organization's Repository connection. An organization admin
 * installs the install's GitHub App on selected repositories (GitHub does the picking), or
 * connects GitLab through an OAuth application the organization registers, and can remove the
 * connection. With no GitHub App yet, the page says so and points an instance admin to where it
 * is created; a connection the host no longer honours shows as broken.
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
          {connection?.kind !== "gitlab" ? <ConnectionCard org={org} state={state} connection={connection} instanceAdmin={instanceAdmin} /> : null}
          {connection?.kind !== "github" ? <GitLabCard org={org} redirectUri={state.gitlab_redirect_uri} connection={connection} /> : null}
          {connection ? <RemoveCard org={org} kind={connection.kind} onRemoved={() => setConnection(null)} /> : null}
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

/**
 * GitLab.com or a self-managed GitLab, through an OAuth application the organization registers
 * (group-owned is preferred: a user-owned one stops working when that user leaves). The secret
 * goes to the server once and is never shown again; GitLab takes the browser from there.
 */
function GitLabCard({ org, redirectUri, connection }: { org: OrgRef; redirectUri: string; connection: RepositoryConnection | null }) {
  const [baseUrl, setBaseUrl] = useState("https://gitlab.com");
  const [applicationId, setApplicationId] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<{ text: string; field?: "base_url" | "application" } | null>(null);
  const [pending, start] = useTransition();
  const broken = connection?.status === "broken";

  const connect = () => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await authorizeGitLab(org.slug, baseUrl, applicationId, secret);
      if (!result.ok) {
        setError({ text: result.error, field: result.field });
        return;
      }
      window.location.assign(result.authorizeUrl);
    });
  };

  return (
    <section className="os-card" aria-labelledby="gitlab-conn">
      <div className="os-card__head">
        <h2 id="gitlab-conn">GitLab</h2>
        <p>GitLab.com or a self-managed GitLab, through an OAuth application your organization registers. Tokens refresh on their own.</p>
      </div>
      <div className="os-card__body">
        {connection ? (
          <p id="gitlab-status" className={broken ? "ob-err" : "os-help"} role={broken ? "alert" : "status"}>
            {broken
              ? `The connection to GitLab as ${connection.account_login} is broken: GitLab refused to refresh its token, so repositories can’t be read. The authorization was revoked or the application changed. Connect again.`
              : `Connected to GitLab as ${connection.account_login} on ${connection.base_url}.`}
          </p>
        ) : null}
        {!connection || broken ? (
          <>
            <p className="os-help">
              Register an OAuth application on GitLab: group-owned is best (on self-managed, an instance-wide one works too). Set its redirect URI to{" "}
              <code id="gitlab-redirect">{redirectUri}</code>, keep it confidential and tick only the <code>read_api</code> scope.
            </p>
            <div className="ob-f">
              <label className="ob-l" htmlFor="gitlab-base">
                GitLab address<small>gitlab.com or your self-managed GitLab</small>
              </label>
              <div className={`ob-in${error?.field === "base_url" ? " bad" : ""}`}>
                <input
                  id="gitlab-base"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={baseUrl}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={error?.field === "base_url"}
                  aria-describedby={error?.field === "base_url" ? "gitlab-base-err" : undefined}
                />
              </div>
              {error?.field === "base_url" ? (
                <p id="gitlab-base-err" className="ob-err" role="alert">
                  {error.text}
                </p>
              ) : null}
            </div>
            <div className="ob-f">
              <label className="ob-l" htmlFor="gitlab-app">
                Application ID
              </label>
              <div className={`ob-in${error?.field === "application" ? " bad" : ""}`}>
                <input
                  id="gitlab-app"
                  autoComplete="off"
                  spellCheck={false}
                  value={applicationId}
                  onChange={(e) => {
                    setApplicationId(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={error?.field === "application"}
                />
              </div>
            </div>
            <div className="ob-f">
              <label className="ob-l" htmlFor="gitlab-secret">
                Secret<small>stored encrypted, never shown again</small>
              </label>
              <div className={`ob-in${error?.field === "application" ? " bad" : ""}`}>
                <input
                  id="gitlab-secret"
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value);
                    setError(null);
                  }}
                  aria-invalid={error?.field === "application"}
                  aria-describedby={error && error.field !== "base_url" ? "gitlab-err" : undefined}
                />
              </div>
            </div>
            {error && error.field !== "base_url" ? (
              <p id="gitlab-err" className="ob-err" role="alert">
                {error.text}
              </p>
            ) : null}
            <button type="button" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} onClick={connect} disabled={pending}>
              Connect GitLab
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}

function RemoveCard({ org, kind, onRemoved }: { org: OrgRef; kind: RepositoryConnection["kind"]; onRemoved: () => void }) {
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
            Apps go back to their own or the project’s repository link.{" "}
            {kind === "gitlab"
              ? "The application stays authorized on GitLab; revoke it there to remove its access."
              : "The App stays installed on GitHub; uninstall it there to revoke its access."}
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

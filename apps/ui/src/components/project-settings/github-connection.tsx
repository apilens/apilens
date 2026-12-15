"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { disconnectGitHub, startGitHubConnection } from "@/app/project/[project]/settings/github-actions";
import { GITHUB_DOCS_URL, type RepositoryConnectionState, callbackNotice, connectionSummary } from "@/lib/github-connection";
import { useCan } from "@/lib/permissions";
import "./github-connection.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * The GitHub row of Project settings › Integrations (Figma "Release/Repo connection" 402:266). Not
 * connected: Connect GitHub, which opens the server's GitHub App install page and comes back here
 * with `?github=<result>`. Connected: who it reads and Disconnect. Both need `access.manage`
 * (project admins): the connection lets the server read the repository. When the server has no
 * GitHub App, a plain line says so and links to the docs; there is nothing to press.
 */
export function GitHubConnection({ project, state, result }: { project: string; state: RepositoryConnectionState | null; result?: string | string[] }) {
  const manage = useCan("access.manage").allowed;
  const router = useRouter();
  const [status, setStatus] = useState<Status>(() => callbackNotice(result));
  const [pending, start] = useTransition();

  if (state === null) {
    return (
      <div className="ghc">
        <div className="ghc-text">
          <h3>GitHub</h3>
          <p role="alert">Couldn’t load the GitHub connection. Reload the page to try again.</p>
        </div>
      </div>
    );
  }

  const connect = () => {
    if (pending) return;
    setStatus(null);
    start(async () => {
      const r = await startGitHubConnection(project);
      if (!r.ok) return setStatus({ tone: "err", text: r.error });
      window.location.assign(r.url);
    });
  };
  const disconnect = () => {
    if (pending) return;
    setStatus(null);
    start(async () => {
      const r = await disconnectGitHub(project);
      if (!r.ok) return setStatus({ tone: "err", text: r.error });
      setStatus({ tone: "ok", text: "GitHub disconnected." });
      router.refresh();
    });
  };

  return (
    <div className="ghc">
      <div className="ghc-text">
        <h3>GitHub</h3>
        <p>
          {connectionSummary(state)}
          {state.configured ? null : (
            <>
              {" "}
              <a className="cp-link" href={GITHUB_DOCS_URL} target="_blank" rel="noreferrer noopener">
                How to set it up
              </a>
            </>
          )}
        </p>
        {status ? (
          <p className={`ghc-status ${status.tone}`} role={status.tone === "err" ? "alert" : "status"}>
            {status.text}
          </p>
        ) : null}
      </div>
      {state.configured && manage ? (
        state.connection ? (
          <button type="button" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={disconnect}>
            Disconnect
          </button>
        ) : (
          <button type="button" className={`ah-btn ah-btn--secondary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={pending} onClick={connect}>
            Connect GitHub
          </button>
        )
      ) : null}
    </div>
  );
}

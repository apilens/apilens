"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { startGitHubManifest } from "@/app/settings/github-app/actions";
import type { GitHubApp } from "@/lib/identity";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";

/**
 * `/settings/github-app`: the install's own GitHub App, which organizations install on selected
 * repositories to connect them. An instance admin creates it through GitHub's manifest flow: the
 * server prepares the manifest, this page POSTs it to GitHub (on github.com or an Enterprise
 * Server), and GitHub sends the admin back here to finish. Webhooks are off. The App's key and
 * secret are stored encrypted by the server and never shown.
 */
export function GitHubAppSettings({ app, notice }: { app: GitHubApp; notice: string | null }) {
  const [baseUrl, setBaseUrl] = useState("https://github.com");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const form = useRef<HTMLFormElement>(null);
  const [manifest, setManifest] = useState<{ postUrl: string; value: string } | null>(null);

  const create = () => {
    if (pending) return;
    setError(null);
    start(async () => {
      const result = await startGitHubManifest(baseUrl);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setManifest({ postUrl: result.start.post_url, value: result.start.manifest });
    });
  };

  // The form renders with the manifest; GitHub takes the browser from there.
  useEffect(() => {
    if (manifest) form.current?.submit();
  }, [manifest]);

  return (
    <div className="page page--narrow os">
      <PageHeader title="GitHub App" />
      {notice ? (
        <p className="os-note" role="alert">
          <ObIcon name="info" />
          <span>{notice}</span>
        </p>
      ) : null}
      <section className="os-card" aria-labelledby="gh-app">
        <div className="os-card__head">
          <h2 id="gh-app">Repository access</h2>
          <p>Organizations connect their repositories through a GitHub App this install owns. Webhooks are off, so GitHub never needs to reach APILens.</p>
        </div>
        <div className="os-card__body">
          {app.created ? (
            <p id="gh-app-status" className="os-help" role="status">
              GitHub App created: <a href={app.html_url}>{app.slug}</a> on {app.base_url}. Organization admins can now install it on selected repositories.
            </p>
          ) : (
            <>
              <div className="ob-f">
                <label className="ob-l" htmlFor="gh-base">
                  GitHub address<small>github.com or your Enterprise Server</small>
                </label>
                <div className={`ob-in${error ? " bad" : ""}`}>
                  <input
                    id="gh-base"
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    value={baseUrl}
                    onChange={(e) => {
                      setBaseUrl(e.target.value);
                      setError(null);
                    }}
                    aria-invalid={error !== null}
                    aria-describedby={error ? "gh-base-err" : undefined}
                  />
                </div>
                {error ? (
                  <p id="gh-base-err" className="ob-err" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>
              <button type="button" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} onClick={create} disabled={pending}>
                Create GitHub App
              </button>
              {manifest ? (
                <form ref={form} method="post" action={manifest.postUrl} hidden>
                  <input type="hidden" name="manifest" value={manifest.value} />
                </form>
              ) : null}
            </>
          )}
        </div>
      </section>
    </div>
  );
}

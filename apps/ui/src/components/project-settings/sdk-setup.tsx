"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { CodeBlock } from "@/components/code-block";
import { CopyValue } from "@/components/copy-value";
import { keysPath } from "@/lib/api-keys";
import { formatAgo } from "@/lib/first-data";
import type { IngestStatus } from "@/lib/identity";
import { KEY_PLACEHOLDER } from "@/lib/install";
import { connectPath } from "@/lib/landing";
import { LINKS, extLink } from "@/lib/links";
import { formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { type AppSetupStatus, SDK_LANGUAGES, lastDataLine, reportedSdk, sdkDocs, setupSnippets } from "@/lib/sdk-setup";
import { useTimeZone } from "@/lib/time-zone-context";
import { SettingRow, SettingsCard, SettingsEmpty, SettingsPage, Segmented } from "../settings/settings";
import "../security/security.css";
import "./sdk-setup.css";

/** What the page loaded: each part is null when the API could not answer. */
export interface SdkSetupLoad {
  apps: AppSetupStatus[] | null;
  ingest: IngestStatus | null;
  /** `APILENS_PUBLIC_INGEST_URL`, where the snippets send data. */
  ingestUrl: string;
}

/**
 * `/project/<project>/settings/sdk` (#817, Figma 03 "SDK setup"): three steps. Pick a language; the
 * install and init snippets for it with the key as a placeholder (a stored key is never shown; keys
 * are created under API keys and shown once) and the ingest URL; then one row per app with what its
 * SDK last reported, or that it is still waiting, with a refresh.
 */
export function SdkSetup({ project, load }: { project: string; projectName: string; load: SdkSetupLoad }) {
  const [language, setLanguage] = useState(SDK_LANGUAGES[0].id);
  return (
    <SettingsPage
      title="SDK setup"
      lead="Connect an app in three steps. Your first request shows up here."
      actions={
        <Link className="ah-btn ah-btn--primary ah-btn--sm" href={connectPath(project)}>
          Connect an app
        </Link>
      }
    >
      <SettingsCard title={<Step n={1}>Pick a language</Step>}>
        <div className="st-card__body">
          <Segmented label="SDK language" value={language} options={SDK_LANGUAGES.map((l) => ({ value: l.id, label: l.label }))} onChange={setLanguage} />
        </div>
      </SettingsCard>
      <InstallCard project={project} language={language} ingestUrl={load.ingestUrl} />
      <StatusCard apps={load.apps} ingest={load.ingest} />
    </SettingsPage>
  );
}

/** A card title with its step number. */
function Step({ n, children }: { n: number; children: string }) {
  return (
    <>
      <span className="sdk-step">{n}</span>
      {children}
    </>
  );
}

function InstallCard({ project, language, ingestUrl }: { project: string; language: string; ingestUrl: string }) {
  const canCreateKey = useCan("api_keys.create").allowed;
  const snippets = setupSnippets(language, project, ingestUrl);
  const docs = sdkDocs(LINKS.docs, language);
  const current = SDK_LANGUAGES.find((l) => l.id === language) ?? SDK_LANGUAGES[0];

  return (
    <SettingsCard title={<Step n={2}>Install and configure</Step>} description="The app name picks the app; a new name creates it.">
      <div className="st-card__body">
        {snippets.map((s) => (
          <CodeBlock key={`${language}-${s.id}`} snippet={s} />
        ))}
        {docs ? (
          <p className="st-note">
            <a className="cp-link" {...extLink(docs.href)}>
              {current.label} SDK docs ({docs.framework})
            </a>
          </p>
        ) : null}
      </div>
      <SettingRow
        label="API key"
        description={
          canCreateKey ? (
            <>
              Shown once when you create it. It replaces <code>{KEY_PLACEHOLDER}</code>.
            </>
          ) : (
            <>
              Shown once when it’s created. Ask an admin for one to replace <code>{KEY_PLACEHOLDER}</code>.
            </>
          )
        }
      >
        <a className="ah-btn ah-btn--secondary ah-btn--sm" href={keysPath(project)}>
          {canCreateKey ? "Create key" : "See keys"}
        </a>
      </SettingRow>
      <SettingRow label="Ingest URL">
        <CopyValue value={ingestUrl} label="ingest URL" />
      </SettingRow>
    </SettingsCard>
  );
}

/** `now`, refreshed every 30 s so "ago" stays true while the page is open. */
function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function StatusCard({ apps, ingest }: { apps: AppSetupStatus[] | null; ingest: IngestStatus | null }) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [checked, setChecked] = useState(false);
  const now = useNow();
  const tz = useTimeZone();
  const ago = (at: string) => (now === null ? `at ${formatExact(at, tz)}` : formatAgo(at, now));
  const refresh = () => {
    setChecked(false);
    startRefresh(() => {
      router.refresh();
      setChecked(true);
    });
  };
  const waiting = apps !== null && (apps.length === 0 || apps.some((a) => a.reports?.length === 0));

  return (
    <SettingsCard
      title={<Step n={3}>See it arrive</Step>}
      description={lastDataLine(ingest, ago)}
      actions={
        waiting ? (
          <>
            <span className="sdk-checked" role="status" aria-live="polite">
              {checked && !refreshing ? "Checked just now." : ""}
            </span>
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={refresh} disabled={refreshing}>
              {refreshing ? "Checking…" : "Refresh"}
            </button>
          </>
        ) : null
      }
    >
      {apps === null ? (
        <div className="st-card__body">
          <p className="pk-load-err" role="alert">
            Couldn’t load this project’s apps. Reload the page to try again.
          </p>
        </div>
      ) : apps.length === 0 ? (
        <SettingsEmpty title="Waiting for the first request">Send any request to your app; it shows here within seconds.</SettingsEmpty>
      ) : (
        apps.map((a) => <AppRow key={a.app.id} status={a} ago={ago} />)
      )}
    </SettingsCard>
  );
}

/**
 * One app: a dot, its name, and what its SDK last reported (the latest environment first, the
 * others named after it), with Receiving once an SDK reported, else Waiting.
 */
function AppRow({ status, ago }: { status: AppSetupStatus; ago: (at: string) => string }) {
  const { app, reports } = status;
  const latest = reports?.length ? [...reports].sort((a, b) => b.received_at.localeCompare(a.received_at)) : [];
  const first = latest[0];
  const others = latest.slice(1).map((r) => r.environment);
  const receiving = first !== undefined;
  const name = (
    <span className="sdk-app">
      {app.slug}
      {app.name !== app.slug ? <span className="sdk-app__name">{app.name}</span> : null}
    </span>
  );
  let meta;
  if (reports === null) {
    meta = (
      <span className="pk-load-err" role="alert">
        Couldn’t load what {app.name}’s SDKs reported. Reload the page to try again.
      </span>
    );
  } else if (first) {
    meta = (
      <>
        {first.environment} · {reportedSdk(first)} · reported <time dateTime={first.received_at}>{ago(first.received_at)}</time>
        {others.length ? ` · also ${others.join(", ")}` : ""}
      </>
    );
  } else {
    meta = "waiting for the first request";
  }
  return (
    <SettingRow lead={<span className={`st-dot${receiving ? " st-dot--ok" : ""}`} aria-hidden="true" />} label={name} description={meta}>
      {reports === null ? null : <span className={`ah-badge${receiving ? " ah-badge--ok" : ""}`}>{receiving ? "Receiving" : "Waiting"}</span>}
    </SettingRow>
  );
}

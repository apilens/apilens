"use client";

// Connect an app (/project/<p>/connect): three steps — name the app and its environment, pick the
// framework, then install. Step 3 creates an ingest key that may create apps (when the user can),
// fills it into the code, and polls the connect-status route until the first request arrives.
// Capture, logs and traces are not asked here: the SDK defaults apply and Project settings changes
// them later. Styled by connect.css; the steps follow the Figma "Connect an app wizard" section.
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState, useTransition } from "react";
import { inviteToProject } from "@/app/project/[project]/access/invite-actions";
import { createApiKey } from "@/app/project/[project]/access/keys-actions";
import { CodeBlock } from "@/components/code-block";
import { CopyValue } from "@/components/copy-value";
import { Dialog } from "@/components/dialog";
import { Icon } from "@/components/icons";
import { useReauth } from "@/components/reauth-dialog";
import { keysPath } from "@/lib/api-keys";
import { REJECTION_REASON } from "@/lib/app-manage";
import {
  CONNECT_LANGUAGES,
  type ConnectLanguage,
  type ConnectParams,
  type ConnectStep,
  type ConnectState,
  type ConnectStatusBody,
  ENVIRONMENT_LABEL,
  ENVIRONMENT_PRESETS,
  POLL_MS,
  appSlug,
  connectQuery,
  connectSnippet,
  connectState,
  connectStateText,
  frameworkOf,
  frameworksOf,
  isEnvironmentName,
  parseConnectParams,
} from "@/lib/connect";
import type { AppRejectionReason } from "@/lib/identity";
import { isEmail } from "@/lib/invite-input";
import { KEY_PLACEHOLDER } from "@/lib/install";
import { LINKS } from "@/lib/links";
import { useCan } from "@/lib/permissions";
import { radioKeyTarget, radioTabStop } from "@/lib/radio-group";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { trafficHref } from "@/lib/traffic";
import { FrameworkLogo } from "./framework-logo";
import "./connect.css";

export interface ConnectWizardProps {
  project: string;
  projectName: string;
  org: string;
  orgName: string;
  /** `APILENS_PUBLIC_INGEST_URL`: where the code sends data. */
  ingestUrl: string;
  /** Slugs of the project's apps, so step 1 can say a name is already an app. */
  appSlugs: readonly string[];
  laterHref: string;
}

const STEPS = ["App", "Framework", "Install"] as const;
const STEP_NUMBER: Record<ConnectStep, 1 | 2 | 3> = { app: 1, framework: 2, install: 3 };
const PRESETS: readonly string[] = ENVIRONMENT_PRESETS;

/**
 * The wizard keeps every choice in its URL (`?step=&app=&env=&fw=`, see parseConnectParams):
 * typing replaces the entry, Continue and Back push one, so refresh, shared links and the browser's
 * Back and Forward all land on the same step. The key never goes in the URL.
 */
export function ConnectWizard(props: ConnectWizardProps) {
  const { project, projectName, org, orgName, ingestUrl, appSlugs, laterHref } = props;
  const search = useSearchParams();
  const p = parseConnectParams(search);
  const query = connectQuery(p);
  const [customOpen, setCustomOpen] = useState(() => !PRESETS.includes(p.environment));
  const [customEnv, setCustomEnv] = useState(() => (PRESETS.includes(p.environment) ? "" : p.environment));
  const [sending, setSending] = useState(false);
  const [receivedApp, setReceivedApp] = useState<string | null>(null);

  const go = (next: Partial<ConnectParams>, mode: "push" | "replace") => {
    const url = `${window.location.pathname}${connectQuery({ ...p, ...next })}`;
    if (mode === "push") window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
  };

  // A bad or partial URL is replaced by the one for what is shown.
  useEffect(() => {
    if (window.location.search !== query) window.history.replaceState(null, "", `${window.location.pathname}${query}`);
  }, [query]);
  useEffect(() => setReceivedApp(null), [p.step, p.app]);

  const step = STEP_NUMBER[p.step];
  const slug = appSlug(p.app);
  const environment = customOpen ? customEnv.trim() : p.environment;
  const step1Ready = slug !== null && isEnvironmentName(environment);
  const exists = slug !== null && appSlugs.includes(slug);
  const language = frameworkOf(p.framework).language;

  return (
    <div className="cn">
      <Stepper step={step} />
      {step === 1 ? (
        <Section title="Name your app" lead="How it shows up in apiLens.">
          <div className="cn-field">
            <label className="cn-label" htmlFor="cn-app">
              App name
            </label>
            <div className="ob-in cn-input">
              <input
                id="cn-app"
                value={p.app}
                placeholder="payments-api"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={100}
                aria-describedby={exists ? "cn-app-hint" : undefined}
                onChange={(e) => go({ app: e.target.value }, "replace")}
              />
            </div>
            {exists ? (
              <p id="cn-app-hint" className="cn-hint">
                {slug} already exists. Data will join it.
              </p>
            ) : null}
          </div>
          <div className="cn-field">
            <span className="cn-label" id="cn-env-label">
              Environment
            </span>
            <Choices
              labelledBy="cn-env-label"
              className="cn-seg"
              value={customOpen ? "custom" : p.environment}
              onChange={(id) => {
                if (id === "custom") {
                  setCustomOpen(true);
                  if (isEnvironmentName(customEnv.trim())) go({ environment: customEnv.trim() }, "replace");
                } else {
                  setCustomOpen(false);
                  go({ environment: id }, "replace");
                }
              }}
              options={[...ENVIRONMENT_PRESETS, "custom"].map((id) => ({ id, label: ENVIRONMENT_LABEL[id] }))}
            />
            {customOpen ? (
              <div className="ob-in cn-input cn-input--sm">
                <input
                  aria-label="Environment name"
                  value={customEnv}
                  placeholder="qa"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={63}
                  onChange={(e) => {
                    setCustomEnv(e.target.value);
                    if (isEnvironmentName(e.target.value.trim())) go({ environment: e.target.value.trim() }, "replace");
                  }}
                />
              </div>
            ) : null}
          </div>
        </Section>
      ) : null}
      {step === 2 ? (
        <Section title="Pick your framework">
          <div className="cn-field">
            <span className="cn-label" id="cn-lang-label">
              Language
            </span>
            <Choices
              labelledBy="cn-lang-label"
              className="cn-tiles"
              value={language}
              onChange={(id) => go({ framework: frameworksOf(id as ConnectLanguage)[0].id }, "replace")}
              options={CONNECT_LANGUAGES.map((l) => ({ id: l.id, label: l.label, icon: <FrameworkLogo name={l.logo} /> }))}
            />
          </div>
          <div className="cn-field">
            <span className="cn-label" id="cn-fw-label">
              Framework
            </span>
            <Choices
              labelledBy="cn-fw-label"
              className="cn-tiles"
              value={p.framework}
              onChange={(id) => go({ framework: id }, "replace")}
              options={frameworksOf(language).map((f) => ({ id: f.id, label: f.label, icon: <FrameworkLogo name={f.logo} /> }))}
            />
          </div>
        </Section>
      ) : null}
      {step === 3 && slug ? (
        <Install project={project} appName={slug} framework={p.framework} environment={p.environment} ingestUrl={ingestUrl} onBack={() => go({ step: "app" }, "push")} onReceived={setReceivedApp} />
      ) : null}

      <div className="cn-foot">
        {step < 3 ? (
          <Link className="cn-quiet" href={laterHref}>
            Set up later
          </Link>
        ) : (
          <button type="button" className="cn-quiet" onClick={() => setSending(true)}>
            Send to a developer
          </button>
        )}
        <div className="cn-nav">
          {step > 1 ? (
            <button type="button" className="ah-btn ah-btn--secondary" onClick={() => go({ step: step === 3 ? "framework" : "app" }, "push")}>
              Back
            </button>
          ) : null}
          {step === 1 ? (
            <button type="button" className="ah-btn ah-btn--primary" disabled={!step1Ready} onClick={() => go({ step: "framework", environment }, "push")}>
              Continue
            </button>
          ) : null}
          {step === 2 ? (
            <button type="button" className="ah-btn ah-btn--primary" onClick={() => go({ step: "install" }, "push")}>
              Continue
            </button>
          ) : null}
          {step === 3 && receivedApp ? (
            <Link className="ah-btn ah-btn--primary" href={trafficHref(project, { app: receivedApp, env: p.environment })}>
              Open Traffic
            </Link>
          ) : null}
          {step === 3 && !receivedApp ? (
            <button type="button" className="ah-btn ah-btn--primary" disabled>
              Open Traffic
            </button>
          ) : null}
        </div>
      </div>
      {sending ? <SendDialog project={project} org={org} orgName={orgName} projectName={projectName} onClose={() => setSending(false)} /> : null}
    </div>
  );
}

function Stepper({ step }: { step: 1 | 2 | 3 }) {
  return (
    <ol className="cn-steps" aria-label="Steps">
      {STEPS.map((label, i) => {
        const n = i + 1;
        const state = n < step ? "done" : n === step ? "now" : "next";
        return (
          <li key={label} className={`cn-step cn-step--${state}`} aria-current={state === "now" ? "step" : undefined}>
            <span className="cn-step__dot" aria-hidden="true">
              {state === "done" ? <Icon name="check" /> : n}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}

function Section({ title, lead, children }: { title: string; lead?: string; children: ReactNode }) {
  return (
    <section className="cn-section">
      <header className="cn-head">
        <h1>{title}</h1>
        {lead ? <p>{lead}</p> : null}
      </header>
      <div className="cn-body">{children}</div>
    </section>
  );
}

interface ChoiceOption {
  id: string;
  label: string;
  icon?: ReactNode;
}

/** One-of choices as a radio group (arrow keys move, one tab stop): segments or tiles by class. */
function Choices({ labelledBy, className, value, onChange, options }: { labelledBy: string; className: string; value: string; onChange: (id: string) => void; options: ChoiceOption[] }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const checked = Math.max(0, options.findIndex((o) => o.id === value));
  const none = options.map(() => false);
  const onKey = (e: KeyboardEvent, i: number) => {
    const next = radioKeyTarget(e.key, i, none);
    if (next === null) return;
    e.preventDefault();
    onChange(options[next].id);
    refs.current[next]?.focus();
  };
  const stop = radioTabStop(checked, none);
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className={className}>
      {options.map((o, i) => (
        // biome-ignore lint/a11y/useSemanticElements: segments and tiles are styled buttons; the group keeps radio semantics and arrow keys.
        <button
          key={o.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.id === value}
          tabIndex={i === stop ? 0 : -1}
          className={o.id === value ? "on" : undefined}
          onClick={() => onChange(o.id)}
          onKeyDown={(e) => onKey(e, i)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

const KEY_STORE = "apilens.connect.key";

function Install({ project, appName, framework, environment, ingestUrl, onBack, onReceived }: { project: string; appName: string; framework: string; environment: string; ingestUrl: string; onBack: () => void; onReceived: (appId: string) => void }) {
  const canCreate = useCan("api_keys.create").allowed;
  const { withReauth, dialog: reauthDialog } = useReauth();
  const [key, setKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [creating, start] = useTransition();
  const status = useConnectStatus(project, appName, environment);
  const store = `${KEY_STORE}.${project}`;

  // A key made here is kept in sessionStorage, so refresh, Back and a new app name reuse it instead
  // of making another; it is never put in the URL. A new one is made only when asked: opening the
  // step to look doesn't leave keys behind.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(store);
      if (saved) setKey(saved);
    } catch {}
  }, [store]);

  const createKey = () =>
    start(async () => {
      setKeyError(null);
      const result = await withReauth(() => createApiKey(project, { name: "Connect an app", scopes: ["ingest"], canCreateApps: true, appIds: null }));
      if (result.ok) {
        setKey(result.key.key);
        try {
          sessionStorage.setItem(store, result.key.key);
        } catch {}
      } else if (result.code !== REAUTH_CANCELLED) setKeyError(result.error);
    });

  useEffect(() => {
    if (status.state === "received" && status.body?.app) onReceived(status.body.app.id);
  }, [status.state, status.body, onReceived]);

  const snippet = connectSnippet({ framework, apiKey: key ?? KEY_PLACEHOLDER, appName, environment, ingestUrl });
  const text = connectStateText(status.state, appName);
  const reason = status.body?.rejection?.reason as AppRejectionReason | undefined;
  const detail = status.state === "refused" && reason && REJECTION_REASON[reason] ? capitalize(REJECTION_REASON[reason].label) : text.detail;
  const host = hostOf(ingestUrl);
  const docs = LINKS.docs.replace(/\/$/, "");

  return (
    <Section title="Install the SDK" lead="Paste this, then restart your app.">
      <CopyValue value={snippet.install} label={framework === "spring" ? "Maven dependency" : "install command"} className="cn-install" />
      {framework === "spring" ? (
        <p className="cn-hint">
          The Java SDK isn’t on Maven Central yet: build it once into your local Maven repository.{" "}
          <a className="cp-link" href={`${docs}/setup-guides/spring-mvc`} target="_blank" rel="noreferrer">
            How to build it
          </a>
        </p>
      ) : null}
      <CodeBlock snippet={{ id: "env", title: "Your app’s environment", code: snippet.env }} secret={key ?? undefined} />
      {!key && canCreate ? (
        <p className="cn-hint">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={createKey} disabled={creating}>
            Create an ingest key
          </button>{" "}
          A project key that can send data and create apps. Or use one you have in place of {KEY_PLACEHOLDER}.
        </p>
      ) : null}
      <CodeBlock snippet={{ id: "code", title: snippet.file, code: snippet.code }} />
      {!canCreate ? <p className="cn-hint">You can’t create ingest keys here. Ask a project admin for one and set it as APILENS_API_KEY.</p> : null}
      {keyError ? (
        <p className="ob-err" role="alert">
          {keyError}
        </p>
      ) : null}
      <div className="cn-status" role="status" aria-live="polite">
        <span className={`cn-dot cn-dot--${status.state}`} aria-hidden="true" />
        <span className="cn-status__msg">{text.message}</span>
        {detail ? <span className="cn-status__detail">{detail}</span> : null}
      </div>
      {status.state === "still-waiting" ? (
        <ul className="cn-checks">
          <li>Set APILENS_API_KEY and restarted the app after adding the code</li>
          <li>Sent at least one request to your API</li>
          <li>Your server can reach {host}</li>
        </ul>
      ) : null}
      {status.state === "refused" ? (
        <div className="cn-fix">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onBack}>
            {reason === "environment_not_allowed" ? "Use another environment" : "Use another name"}
          </button>
          <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={keysPath(project)}>
            API keys
          </Link>
        </div>
      ) : null}
      <details className="cn-more">
        <summary>Running on Kubernetes?</summary>
        <p className="cn-hint">Add these to the container so the app page can name each pod and node, show the version it runs, and show CPU and memory against their limits.</p>
        <CodeBlock snippet={{ id: "k8s", title: "deployment.yaml", code: K8S_ENV }} />
      </details>
      {reauthDialog}
    </Section>
  );
}

/** The container settings behind pod and node names, versions and limits on the app page. */
const K8S_ENV = [
  "env:",
  "  - name: APILENS_API_KEY",
  "    valueFrom: { secretKeyRef: { name: apilens, key: api-key } }",
  "  - name: POD_NAME",
  "    valueFrom: { fieldRef: { fieldPath: metadata.name } }",
  "  - name: POD_UID",
  "    valueFrom: { fieldRef: { fieldPath: metadata.uid } }",
  "  - name: NODE_NAME",
  "    valueFrom: { fieldRef: { fieldPath: spec.nodeName } }",
  "  - name: APILENS_RELEASE",
  '    value: "1.4.2"   # your image tag or version',
  "resources:",
  '  limits: { cpu: "1", memory: 512Mi }',
].join("\n");

/** Polls connect-status every POLL_MS while the tab is visible, until the first request arrives. */
function useConnectStatus(project: string, app: string, env: string): { state: ConnectState; body: ConnectStatusBody | null } {
  const [body, setBody] = useState<ConnectStatusBody | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const started = useRef(Date.now());
  const state = connectState(body, elapsed);
  const done = state === "received";

  useEffect(() => {
    started.current = Date.now();
    setBody(null);
    setElapsed(0);
  }, [project, app, env]);

  useEffect(() => {
    if (done) return;
    let stopped = false;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      setElapsed(Date.now() - started.current);
      try {
        const q = new URLSearchParams({ app, env, since: new Date(started.current).toISOString() });
        const res = await fetch(`/api/projects/${encodeURIComponent(project)}/connect-status?${q}`, { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as { ok: boolean } & Partial<ConnectStatusBody>;
        if (!stopped && json.ok) setBody({ app: json.app ?? null, connected: json.connected, received: json.received === true, rejection: json.rejection ?? null });
      } catch {
        // A failed poll keeps the last answer; the next one tries again.
      }
    };
    void tick();
    const id = setInterval(tick, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [project, app, env, done]);

  return { state, body };
}

function SendDialog({ project, org, orgName, projectName, onClose }: { project: string; org: string; orgName: string; projectName: string; onClose: () => void }) {
  const ids = useId();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const valid = isEmail(email.trim());

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid || pending) return;
    setError(null);
    start(async () => {
      const result = await inviteToProject(project, org, [{ email: email.trim(), role: "member" }], "editor", { org: orgName, project: projectName });
      if (result.ok) setSent(result.message);
      else setError(result.problems ? Object.values(result.problems)[0] : result.error);
    });
  };

  return (
    <Dialog onClose={onClose} locked={pending} labelledBy={`${ids}-t`} describedBy={`${ids}-b`}>
      <form className="ah-dialog__in" onSubmit={submit}>
        <h2 id={`${ids}-t`}>Send setup to a developer</h2>
        <p id={`${ids}-b`} className="ah-dialog__p">
          They join {projectName} as an Editor and land on these steps.
        </p>
        {sent ? (
          <p className="cn-hint" role="status">
            {sent}
          </p>
        ) : (
          <div className="ah-dialog__field">
            <label className="cn-label" htmlFor={`${ids}-e`}>
              Developer’s email
            </label>
            <div className="ob-in cn-input">
              <input id={`${ids}-e`} type="email" value={email} placeholder="dev@example.com" autoComplete="off" disabled={pending} onChange={(e) => setEmail(e.target.value)} />
            </div>
          </div>
        )}
        {error ? (
          <p className="ob-err" role="alert">
            {error}
          </p>
        ) : null}
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onClose} disabled={pending}>
            {sent ? "Close" : "Cancel"}
          </button>
          {sent ? null : (
            <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={!valid || pending}>
              Send setup
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

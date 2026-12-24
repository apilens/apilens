"use client";

// Connect an app (/project/<p>/connect): three steps — name the app and its environment, pick the
// framework, then install. Step 3 creates an ingest key that may create apps (when the user can),
// fills it into the code, and polls the connect-status route until the first request arrives.
// Capture, logs and traces are not asked here: the SDK defaults apply and Project settings changes
// them later. Styled by connect.css; the steps follow the Figma "Connect an app wizard" section.
import Link from "next/link";
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState, useTransition } from "react";
import { inviteToProject } from "@/app/project/[project]/access/invite-actions";
import { createApiKey } from "@/app/project/[project]/settings/actions";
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
  type ConnectState,
  type ConnectStatusBody,
  ENVIRONMENT_LABEL,
  ENVIRONMENT_PRESETS,
  POLL_MS,
  appSlug,
  connectSnippet,
  connectState,
  connectStateText,
  frameworksOf,
  isEnvironmentName,
} from "@/lib/connect";
import type { AppRejectionReason } from "@/lib/identity";
import { isEmail } from "@/lib/invite-input";
import { KEY_PLACEHOLDER } from "@/lib/install";
import { useCan } from "@/lib/permissions";
import { radioKeyTarget, radioTabStop } from "@/lib/radio-group";
import { REAUTH_CANCELLED } from "@/lib/reauth";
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
  trafficHref: string;
  laterHref: string;
}

type Step = 1 | 2 | 3;
const STEPS = ["App", "Framework", "Install"] as const;

export function ConnectWizard(props: ConnectWizardProps) {
  const { project, projectName, org, orgName, ingestUrl, appSlugs, trafficHref, laterHref } = props;
  const [step, setStep] = useState<Step>(1);
  const [appName, setAppName] = useState("");
  const [env, setEnv] = useState<string>("production");
  const [customEnv, setCustomEnv] = useState("");
  const [language, setLanguage] = useState<ConnectLanguage>("python");
  const [framework, setFramework] = useState("fastapi");
  const [sending, setSending] = useState(false);
  const [received, setReceived] = useState(false);

  const slug = appSlug(appName);
  const environment = env === "custom" ? customEnv.trim() : env;
  const step1Ready = slug !== null && isEnvironmentName(environment);
  const exists = slug !== null && appSlugs.includes(slug);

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
                value={appName}
                placeholder="payments-api"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={100}
                aria-describedby={exists ? "cn-app-hint" : undefined}
                onChange={(e) => setAppName(e.target.value)}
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
              value={env}
              onChange={setEnv}
              options={[...ENVIRONMENT_PRESETS, "custom"].map((id) => ({ id, label: ENVIRONMENT_LABEL[id] }))}
            />
            {env === "custom" ? (
              <div className="ob-in cn-input cn-input--sm">
                <input
                  aria-label="Environment name"
                  value={customEnv}
                  placeholder="qa"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={63}
                  onChange={(e) => setCustomEnv(e.target.value)}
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
              onChange={(id) => {
                const l = id as ConnectLanguage;
                setLanguage(l);
                setFramework(frameworksOf(l)[0].id);
              }}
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
              value={framework}
              onChange={setFramework}
              options={frameworksOf(language).map((f) => ({ id: f.id, label: f.label, icon: <FrameworkLogo name={f.logo} /> }))}
            />
          </div>
        </Section>
      ) : null}
      {step === 3 && slug ? <Install project={project} appName={slug} framework={framework} environment={environment} ingestUrl={ingestUrl} onBack={() => {
            setReceived(false);
            setStep(1);
          }} onReceived={() => setReceived(true)} /> : null}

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
            <button
              type="button"
              className="ah-btn ah-btn--secondary"
              onClick={() => {
                setReceived(false);
                setStep((s) => (s - 1) as Step);
              }}
            >
              Back
            </button>
          ) : null}
          {step === 1 ? (
            <button type="button" className="ah-btn ah-btn--primary" disabled={!step1Ready} onClick={() => setStep(2)}>
              Continue
            </button>
          ) : null}
          {step === 2 ? (
            <button type="button" className="ah-btn ah-btn--primary" onClick={() => setStep(3)}>
              Continue
            </button>
          ) : null}
          {step === 3 && received ? (
            <Link className="ah-btn ah-btn--primary" href={trafficHref}>
              Open Traffic
            </Link>
          ) : null}
          {step === 3 && !received ? (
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

function Stepper({ step }: { step: Step }) {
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

function Install({ project, appName, framework, environment, ingestUrl, onBack, onReceived }: { project: string; appName: string; framework: string; environment: string; ingestUrl: string; onBack: () => void; onReceived: () => void }) {
  const canCreate = useCan("api_keys.create").allowed;
  const { withReauth, dialog: reauthDialog } = useReauth();
  const [key, setKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [, start] = useTransition();
  const asked = useRef(false);
  const status = useConnectStatus(project, appName);

  // One key per visit to step 3: an ingest key that may create apps, shown in the code below.
  useEffect(() => {
    if (!canCreate || asked.current) return;
    asked.current = true;
    start(async () => {
      const result = await withReauth(() => createApiKey(project, { name: `${appName} (Connect an app)`.slice(0, 100), scopes: ["ingest"], canCreateApps: true, appIds: null }));
      if (result.ok) setKey(result.key.key);
      else if (result.code !== REAUTH_CANCELLED) setKeyError(result.error);
    });
  }, [canCreate, project, appName, withReauth]);

  useEffect(() => {
    if (status.state === "received") onReceived();
  }, [status.state, onReceived]);

  const snippet = connectSnippet({ framework, apiKey: key ?? KEY_PLACEHOLDER, appName, environment, ingestUrl });
  const text = connectStateText(status.state, appName);
  const reason = status.body?.rejection?.reason as AppRejectionReason | undefined;
  const detail = status.state === "refused" && reason && REJECTION_REASON[reason] ? capitalize(REJECTION_REASON[reason].label) : text.detail;
  const host = hostOf(ingestUrl);

  return (
    <Section title="Install the SDK" lead="Paste this, then restart your app.">
      <CopyValue value={snippet.install} label="install command" className="cn-install" />
      <CodeBlock snippet={{ id: "code", title: snippet.file, code: snippet.code }} />
      {!canCreate ? <p className="cn-hint">You can’t create ingest keys here. Ask a project admin for one and put it where the code says {KEY_PLACEHOLDER}.</p> : null}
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
          <li>Restarted the app after adding the code</li>
          <li>Sent at least one request to your API</li>
          <li>Your server can reach {host}</li>
        </ul>
      ) : null}
      {status.state === "refused" ? (
        <div className="cn-fix">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onBack}>
            Use another name
          </button>
          <Link className="ah-btn ah-btn--ghost ah-btn--sm" href={keysPath(project)}>
            API keys
          </Link>
        </div>
      ) : null}
      {reauthDialog}
    </Section>
  );
}

/** Polls connect-status every POLL_MS while the tab is visible, until the first request arrives. */
function useConnectStatus(project: string, app: string): { state: ConnectState; body: ConnectStatusBody | null } {
  const [body, setBody] = useState<ConnectStatusBody | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const started = useRef(Date.now());
  const state = connectState(body, elapsed);
  const done = state === "received";

  useEffect(() => {
    started.current = Date.now();
    setBody(null);
    setElapsed(0);
  }, [project, app]);

  useEffect(() => {
    if (done) return;
    let stopped = false;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      setElapsed(Date.now() - started.current);
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(project)}/connect-status?app=${encodeURIComponent(app)}`, { cache: "no-store" });
        if (res.status === 401) {
          window.location.reload();
          return;
        }
        const json = (await res.json()) as { ok: boolean } & Partial<ConnectStatusBody>;
        if (!stopped && json.ok) setBody({ app: json.app ?? null, received: json.received === true, rejection: json.rejection ?? null });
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
  }, [project, app, done]);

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

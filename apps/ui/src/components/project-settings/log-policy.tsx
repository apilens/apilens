"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { saveLogPolicy } from "@/app/project/[project]/settings/log-policy-actions";
import type { LogDropRule, LogPolicy, NamedApp } from "@/lib/identity";
import { DROP_KINDS, LOG_MIN_LEVELS, LOG_POLICY_APPLIES_WITHIN, checkDropRule, dropKindHint, dropKindLabel, logPolicyPath, minLevelLabel } from "@/lib/log-policy";
import { formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { useTimeZone } from "@/lib/time-zone-context";
import { PROJECT_SETTINGS } from "@/lib/data";
import { ObIcon } from "../onboarding/ob";
import { PageHeader } from "../page-header";
import "../org-settings/org-settings.css";
import "../security/security.css";
import "./capture.css";

/** What the page loaded: each part is null when the API could not answer. */
export interface LogPolicyLoad {
  apps: NamedApp[] | null;
  /** The app on screen: `?app=`, else the project's first; null without apps. */
  app: NamedApp | null;
  policy: LogPolicy | null;
  /** A rule proposed from a log row (`?drop=`): prefilled in the add-rule row, saved only once confirmed. */
  proposed: LogDropRule | null;
}

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/log-policy`: an app's application log policy. The minimum level is
 * the lowest level ingest stores for the app; lines below it are dropped and counted. ERROR and
 * above are always stored. Holders of `capture.manage` edit; everyone else sees it read-only.
 */
export function LogPolicySettings({ project, projectName, userId, load }: { project: string; projectName: string; userId: string; load: LogPolicyLoad }) {
  const manage = useCan("capture.manage").allowed;
  const { apps, app, policy, proposed } = load;

  return (
    <div className="page page--measure os cps">
      <PageHeader title={PROJECT_SETTINGS.label} lead={PROJECT_SETTINGS.lead} section="Log policy" className="os-head" />

      {apps === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s apps. Reload the page to try again.
        </p>
      ) : app === null ? (
        <section className="os-card" aria-labelledby="lp-none">
          <div className="os-card__head">
            <h2 id="lp-none">No apps yet</h2>
            <p>Log policies are set per app. An app appears here once it is registered on {projectName}.</p>
          </div>
          <div className="os-card__body" />
        </section>
      ) : (
        <>
          {apps.length > 1 ? <AppPicker project={project} apps={apps} current={app} /> : null}
          {manage ? null : (
            <p className="os-note">
              <ObIcon name="lock" />
              <span>You can see this policy. Only project admins can change it.</span>
            </p>
          )}
          {policy === null ? (
            <section className="os-card" aria-labelledby="lp-title">
              <div className="os-card__head">
                <h2 id="lp-title">Log policy</h2>
              </div>
              <div className="os-card__body">
                <p className="pk-load-err" role="alert">
                  Couldn’t load the log policy of {app.name}. Reload the page to try again.
                </p>
              </div>
            </section>
          ) : (
            <PolicyCard project={project} app={app} initial={policy} manage={manage} userId={userId} proposed={manage ? proposed : null} />
          )}
        </>
      )}
    </div>
  );
}

const DROP_PLACEHOLDER: Record<string, string> = { logger: "urllib3", message_exact: "GET /healthz 200", message_glob: "Polling * for new jobs" };

function AppPicker({ project, apps, current }: { project: string; apps: NamedApp[]; current: NamedApp }) {
  const router = useRouter();
  return (
    <div className="ob-f cps-app">
      <label className="ob-l" htmlFor="lp-app">
        App<small>each app has its own policy</small>
      </label>
      <div className="ob-in">
        <select id="lp-app" value={current.slug} onChange={(e) => router.push(logPolicyPath(project, e.target.value))}>
          {apps.map((a) => (
            <option key={a.id} value={a.slug}>
              {a.name === a.slug ? a.slug : `${a.name} (${a.slug})`}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

function savedLine(policy: LogPolicy, userId: string, tz: string): string {
  if (!policy.updated_at) return "Never changed: the app stores every line.";
  const who = policy.updated_by === userId ? "you" : "a project admin";
  return `Last changed ${formatExact(policy.updated_at, tz)} by ${who}. Every change is recorded in the audit log.`;
}

function PolicyCard({ project, app, initial, manage, userId, proposed }: { project: string; app: NamedApp; initial: LogPolicy; manage: boolean; userId: string; proposed: LogDropRule | null }) {
  const tz = useTimeZone();
  const [saved, setSaved] = useState(initial);
  const [minLevel, setMinLevel] = useState(initial.min_level);
  const [drops, setDrops] = useState<LogDropRule[]>(initial.drops);
  const [kind, setKind] = useState<string>(proposed?.kind ?? DROP_KINDS[0].value);
  const [pattern, setPattern] = useState(proposed?.pattern ?? "");
  const [proposing, setProposing] = useState(proposed !== null);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const dirty = minLevel !== saved.min_level || JSON.stringify(drops) !== JSON.stringify(saved.drops);

  const edit = (apply: () => void) => {
    setProposing(false);
    apply();
  };

  const addRule = () => {
    const checked = checkDropRule({ kind, pattern }, drops);
    if (!checked.ok) {
      setRuleError(checked.error);
      return;
    }
    edit(() => {
      setDrops([...drops, checked.rule]);
      setPattern("");
      setRuleError(null);
      setStatus(null);
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!manage || !dirty || pending) return;
    start(async () => {
      const result = await saveLogPolicy(project, saved.app_id, { min_level: minLevel, drops });
      if (!result.ok) {
        setStatus({ tone: "err", text: result.error });
        return;
      }
      setSaved(result.policy);
      setMinLevel(result.policy.min_level);
      setDrops(result.policy.drops);
      setStatus({ tone: "ok", text: `Saved. Ingest applies it to ${app.name} within ${LOG_POLICY_APPLIES_WITHIN}.` });
    });
  };

  return (
    <form className="os-card" onSubmit={submit} aria-labelledby="lp-title" noValidate>
      <div className="os-card__head">
        <h2 id="lp-title">Log policy</h2>
        <p>
          Which of <b className="cps-app-name">{app.name}</b>’s application logs are stored. Saved changes apply within {LOG_POLICY_APPLIES_WITHIN}.
        </p>
      </div>
      <div className="os-card__body">
        <div className="ob-f">
          <label className="ob-l" htmlFor="lp-min-level">
            Minimum level<small>lines below it are not stored</small>
          </label>
          <div className={`ob-in lp-level${manage ? "" : " ro"}`}>
            <select
              id="lp-min-level"
              value={minLevel}
              disabled={!manage || pending}
              aria-describedby="lp-min-level-help"
              onChange={(e) => {
                setMinLevel(e.target.value);
                setStatus(null);
              }}
            >
              {LOG_MIN_LEVELS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <p id="lp-min-level-help" className="os-help">
            {minLevel === ""
              ? "Every line is stored."
              : `Lines below ${minLevel} are dropped at ingest and counted per level in the usage counters; ${minLevelLabel(minLevel)} are stored.`}{" "}
            ERROR and above are always stored, so the minimum cannot be set higher. Your ingest quota still counts everything the SDK sent.
          </p>
        </div>
        <div className="ob-f">
          <span className="ob-l" id="lp-drops-label">
            Drop rules<small>matching lines are not stored</small>
          </span>
          {proposing ? (
            <p className="os-note" role="status">
              <ObIcon name="info" />
              <span>
                Proposed from a log: drop lines whose whole message is <code>{pattern}</code>. Nothing is dropped until you add the rule and save. The message is matched as stored, after redaction.
              </span>
            </p>
          ) : null}
          <div className="lp-drops">
            {drops.length === 0 ? (
              <p className="os-help">No drop rules.</p>
            ) : (
              <ul className="lp-drops__list" aria-labelledby="lp-drops-label">
                {drops.map((r, i) => (
                  <li key={`${r.kind}:${r.pattern}`}>
                    <span>{dropKindLabel(r.kind)}</span> <code>{r.pattern}</code>
                    {manage ? (
                      <button
                        type="button"
                        className="ah-btn ah-btn--ghost ah-btn--sm"
                        disabled={pending}
                        aria-label={`Remove ${dropKindLabel(r.kind)} rule ${r.pattern}`}
                        onClick={() => {
                          setDrops(drops.filter((_, j) => j !== i));
                          setStatus(null);
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {manage ? (
              <div className="lp-add">
                <div className="ob-in lp-add__kind">
                  <select aria-label="Rule kind" value={kind} disabled={pending} onChange={(e) => edit(() => setKind(e.target.value))}>
                    {DROP_KINDS.map((k) => (
                      <option key={k.value} value={k.value}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={`ob-in lp-add__pattern${ruleError ? " bad" : ""}`}>
                  <input
                    aria-label="Rule pattern"
                    placeholder={DROP_PLACEHOLDER[kind] ?? ""}
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={ruleError !== null}
                    value={pattern}
                    disabled={pending}
                    onChange={(e) =>
                      edit(() => {
                        setPattern(e.target.value);
                        setRuleError(null);
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addRule();
                      }
                    }}
                  />
                </div>
                <button type="button" className="ah-btn ah-btn--secondary" disabled={pending || pattern.trim() === ""} onClick={addRule}>
                  Add rule
                </button>
              </div>
            ) : null}
          </div>
          {ruleError ? (
            <p className="os-help" role="alert">
              {ruleError}
            </p>
          ) : null}
          <p className="os-help">
            {dropKindHint(kind)} Matching is case-sensitive, and messages are matched as stored, after redaction. A rule never drops an ERROR or CRITICAL line. Dropped lines are counted per level like those below the minimum.
          </p>
        </div>
        <p className="cps-audit">{savedLine(saved, userId, tz)}</p>
      </div>
      {manage ? (
        <div className="os-card__foot">
          <span className={`os-status${status ? ` ${status.tone}` : ""}`} role="status" aria-live="polite">
            {status?.text ?? ""}
          </span>
          {dirty ? (
            <button
              type="button"
              className="ah-btn ah-btn--ghost ah-btn--sm"
              disabled={pending}
              onClick={() => {
                setMinLevel(saved.min_level);
                setDrops(saved.drops);
                setRuleError(null);
                setStatus(null);
              }}
            >
              Cancel
            </button>
          ) : null}
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={!dirty || pending}>
            Save
          </button>
        </div>
      ) : null}
    </form>
  );
}

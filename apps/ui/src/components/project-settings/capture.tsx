"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState, useTransition } from "react";
import { saveCapturePolicy } from "@/app/project/[project]/settings/capture-actions";
import {
  DEFAULT_POLICY,
  SLOW_TRACE_MAX_MS,
  SLOW_TRACE_MIN_MS,
  type FieldErrors,
  type PolicyDraft,
  type BodySize,
  bodySizeOf,
  bodySizePatch,
  capturePath,
  checkDraft,
  draftOf,
  effectiveRows,
  formatSize,
  payloadBounds,
  policyValues,
  runtimeLine,
  samePolicy,
  sdkCapsBelow,
} from "@/lib/capture-policy";
import type { AppEnvironmentReport, CapturePolicy, NamedApp, PutCapturePolicyRequest } from "@/lib/identity";
import { connectPath } from "@/lib/landing";
import { formatExact } from "@/lib/passkey-settings";
import { useCan } from "@/lib/permissions";
import { useTimeZone } from "@/lib/time-zone-context";
import { ConfirmDialog } from "../confirm-dialog";
import { ObIcon } from "../onboarding/ob";
import { ReadOnlyNote, SaveBar, Segmented, SettingRow, SettingsCard, SettingsEmpty, SettingsPage, SettingsTable, Switch } from "../settings/settings";
import "../security/security.css";
import "./capture.css";

/** What the page loaded: each part is null when the API could not answer. */
export interface CaptureLoad {
  apps: NamedApp[] | null;
  /** The app on screen: `?app=`, else the project's first; null without apps. */
  app: NamedApp | null;
  policy: CapturePolicy | null;
  reports: AppEnvironmentReport[] | null;
}

type Status = { tone: "ok" | "err"; text: string } | null;

/**
 * `/project/<project>/settings/capture` (#598, Figma 04 "Capture"): an app's remote capture policy
 * (kill switch, headers and bodies, slow traces; then sample rate, body size cap and slow
 * threshold) and, per environment, what its SDKs reported running with next to the narrower of the
 * two, which is what applies. Holders of `capture.manage` (project admins, organization owners and
 * admins) edit; everyone else sees the same values read-only. Turning capture off asks first.
 * Saved changes reach the SDKs within a minute.
 */
export function CaptureSettings({ project, userId, load }: { project: string; projectName: string; userId: string; load: CaptureLoad }) {
  const manage = useCan("capture.manage").allowed;
  const [saved, setSaved] = useState<CapturePolicy | null>(load.policy);
  const { apps, app } = load;

  return (
    <SettingsPage
      title="Capture"
      lead="What each app’s SDKs send. Changes reach the SDKs in a minute, no deploy."
      actions={apps && app && apps.length > 1 ? <AppPicker project={project} apps={apps} current={app} /> : null}
    >
      {apps === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s apps. Reload the page to try again.
        </p>
      ) : app === null ? (
        <SettingsCard>
          <SettingsEmpty
            title="No apps yet"
            action={
              <Link className="ah-btn ah-btn--primary ah-btn--sm" href={connectPath(project)}>
                Connect an app
              </Link>
            }
          >
            Capture is set per app. An app appears when an SDK sends its first request.
          </SettingsEmpty>
        </SettingsCard>
      ) : (
        <>
          {manage ? null : <ReadOnlyNote>You can see this policy. Only project admins can change it.</ReadOnlyNote>}
          {load.policy === null || saved === null ? (
            <SettingsCard title="What is captured">
              <div className="st-card__body">
                <p className="pk-load-err" role="alert">
                  Couldn’t load the capture policy of {app.name}. Reload the page to try again.
                </p>
              </div>
            </SettingsCard>
          ) : (
            <PolicyForm project={project} app={app} saved={saved} manage={manage} userId={userId} reports={load.reports ?? []} onSaved={setSaved} />
          )}
          <ReportsCard reports={load.reports} policy={saved ? policyValues(saved) : null} fallback={payloadBounds(saved).fallback} />
        </>
      )}
    </SettingsPage>
  );
}

function AppPicker({ project, apps, current }: { project: string; apps: NamedApp[]; current: NamedApp }) {
  const router = useRouter();
  return (
    <div className="st-input cps-pick">
      <label htmlFor="cps-app">App:</label>
      <select id="cps-app" value={current.slug} onChange={(e) => router.push(capturePath(project, e.target.value))}>
        {apps.map((a) => (
          <option key={a.id} value={a.slug}>
            {a.name === a.slug ? a.slug : `${a.name} (${a.slug})`}
          </option>
        ))}
      </select>
    </div>
  );
}

/** When and by whom the policy was last saved, or that it never was. */
function savedLine(policy: CapturePolicy, userId: string, tz: string): string {
  if (!policy.updated_at) return "Never changed: the app captures everything.";
  const who = policy.updated_by === userId ? "you" : "a project admin";
  return `Last changed ${formatExact(policy.updated_at, tz)} by ${who}. Every change is recorded in the audit log.`;
}

/** How many of the draft's fields differ from the saved policy's, for the save bar. */
function changedCount(draft: PolicyDraft, saved: PolicyDraft): number {
  return (Object.keys(saved) as (keyof PolicyDraft)[]).filter((k) => {
    const a = draft[k];
    const b = saved[k];
    return typeof a === "string" && typeof b === "string" ? a.trim() !== b.trim() : a !== b;
  }).length;
}


interface PolicyFormProps {
  project: string;
  app: NamedApp;
  saved: CapturePolicy;
  manage: boolean;
  userId: string;
  /** What the SDKs reported, to warn when their own cap is below the chosen one. */
  reports: AppEnvironmentReport[];
  onSaved: (policy: CapturePolicy) => void;
}

function PolicyForm({ project, app, saved, manage, userId, reports, onSaved }: PolicyFormProps) {
  const tz = useTimeZone();
  const [draft, setDraft] = useState<PolicyDraft>(() => draftOf(policyValues(saved)));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [status, setStatus] = useState<Status>(null);
  const [confirming, setConfirming] = useState(false);
  /** Custom picked in the cap's segmented control, even while its value matches a preset. */
  const [customCap, setCustomCap] = useState(false);
  const [pending, start] = useTransition();

  const { fallback, limit } = payloadBounds(saved);
  const checked = checkDraft(draft, limit);
  const savedDraft = draftOf(policyValues(saved));
  const dirty = !checked.ok || !samePolicy(checked.policy, policyValues(saved));
  const changes = changedCount(draft, savedDraft);
  const off = !draft.enabled;
  const locked = !manage || pending;

  const size: BodySize = customCap ? "custom" : bodySizeOf(draft, fallback, limit);
  const capBytes = draft.cap.trim() === "" ? fallback : Number(draft.cap.trim());
  // Custom shows only for a cap set some other way (or when picked), with its size in the label.
  const sizes: { value: BodySize; label: string }[] = [
    { value: "never", label: "Never" },
    { value: "small", label: "Small" },
    { value: "medium", label: "Medium" },
    { value: "always", label: "Always" },
    ...(size === "custom" ? [{ value: "custom" as const, label: Number.isFinite(capBytes) ? `Custom (${formatSize(capBytes)})` : "Custom" }] : []),
  ];

  const edit = (patch: Partial<PolicyDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setErrors({});
    setStatus(null);
    setConfirming(false);
  };

  const discard = () => {
    setDraft(savedDraft);
    setErrors({});
    setStatus(null);
    setConfirming(false);
    setCustomCap(false);
  };

  const save = (policy: PutCapturePolicyRequest) => {
    start(async () => {
      const result = await saveCapturePolicy(project, saved.app_id, policy);
      setConfirming(false);
      if (!result.ok) {
        setStatus({ tone: "err", text: result.error });
        return;
      }
      onSaved(result.policy);
      setDraft(draftOf(policyValues(result.policy)));
      setCustomCap(false);
      setStatus({
        tone: "ok",
        text: result.policy.enabled ? `Saved. ${app.name}’s SDKs pick it up within a minute.` : `Saved. ${app.name}’s SDKs stop capturing within a minute.`,
      });
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!manage || !dirty || pending) return;
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    // Turning capture off stops all data for the app: ask first.
    if (saved.enabled && !checked.policy.enabled) {
      setConfirming(true);
      return;
    }
    save(checked.policy);
  };

  return (
    <>
      <form className="st-stack" onSubmit={submit} aria-label={`Capture policy of ${app.name}`} noValidate>
        <SettingsCard title="What is captured" id="cps-what">
          <SettingRow
            label="Requests"
            descriptionId="cps-enabled-h"
            description={draft.enabled ? "Every request, its status and timing." : "Off: the SDKs send nothing for this app until capture is turned back on."}
          >
            <Switch on={draft.enabled} disabled={locked} label="Requests" describedBy="cps-enabled-h" onChange={(on) => edit({ enabled: on })} />
          </SettingRow>
          <div className={`cps-fields${off ? " is-off" : ""}`}>
            <SettingRow label="Headers" descriptionId="cps-headers-h" description="Masked by your Security & Privacy rules first.">
              <Switch on={draft.capture_headers} disabled={locked} label="Headers" describedBy="cps-headers-h" onChange={(on) => edit({ capture_headers: on })} />
            </SettingRow>
            <SettingRow label="Request bodies" description={`Small is 1 KB, medium 10 KB, always up to ${formatSize(limit)}.`}>
              <Segmented
                label="Request bodies"
                value={size}
                disabled={locked}
                options={sizes}
                onChange={(v) => {
                  if (v === "custom") return;
                  setCustomCap(false);
                  edit(bodySizePatch(v, limit));
                }}
              />
            </SettingRow>
            <SettingRow label="Response bodies" descriptionId="cps-resp-h" description="Captured up to the request body size.">
              <Switch on={draft.capture_response_body} disabled={locked} label="Response bodies" describedBy="cps-resp-h" onChange={(on) => edit({ capture_response_body: on })} />
            </SettingRow>
            <SettingRow label="Keep slow traces" descriptionId="cps-slow-h" description="Keep slow requests even when sampling drops them.">
              <Switch on={draft.keep_slow_traces} disabled={locked} label="Keep slow traces" describedBy="cps-slow-h" onChange={(on) => edit({ keep_slow_traces: on })} />
            </SettingRow>
          </div>
        </SettingsCard>

        <SettingsCard title="Limits" id="cps-limits">
          <div className={`cps-fields${off ? " is-off" : ""}`}>
            <SettingRow
              label="Traces sample rate"
              htmlFor="cps-rate"
              descriptionId="cps-rate-h"
              description="Share of requests kept. Errors are always kept."
              error={errors.percent}
              errorId="cps-rate-err"
            >
              <div className={`st-input st-input--sm${errors.percent ? " bad" : ""}`}>
                <input
                  id="cps-rate"
                  inputMode="decimal"
                  autoComplete="off"
                  value={draft.percent}
                  disabled={locked}
                  aria-invalid={errors.percent !== undefined}
                  aria-describedby={errors.percent ? "cps-rate-err" : "cps-rate-h"}
                  onChange={(e) => edit({ percent: e.target.value })}
                />
                <span className="st-input__unit" aria-hidden="true">
                  %
                </span>
              </div>
            </SettingRow>

            {size === "custom" ? (
              <SettingRow
                label="Custom cap"
                htmlFor="cps-cap"
                descriptionId="cps-cap-h"
                description="In bytes. Empty keeps the default."
                error={errors.cap}
                errorId="cps-cap-err"
              >
                <div className={`st-input cps-bytes${errors.cap ? " bad" : ""}`}>
                  <input
                    id="cps-cap"
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder={`${fallback.toLocaleString("en-US")} (default)`}
                    value={draft.cap}
                    disabled={locked}
                    aria-invalid={errors.cap !== undefined}
                    aria-describedby={errors.cap ? "cps-cap-err" : "cps-cap-h"}
                    onChange={(e) => edit({ cap: e.target.value })}
                  />
                  <span className="st-input__unit" aria-hidden="true">
                    bytes
                  </span>
                </div>
              </SettingRow>
            ) : null}
            {sdkCapsBelow(reports, checked.ok ? checked.policy.max_payload_bytes : null, fallback).map(({ environment, sdkCap }) => (
              <p key={environment} className="cps-sdk-cap" role="note">
                <ObIcon name="info" />
                <span>
                  Your SDK in <b>{environment}</b> caps bodies at {formatSize(sdkCap)} — set <code>APILENS_MAX_PAYLOAD_BYTES</code> (or <code>max_payload_bytes</code>) to capture more.
                </span>
              </p>
            ))}

            <SettingRow
              label="Slow threshold"
              htmlFor="cps-slow-ms"
              descriptionId="cps-slow-ms-h"
              description={`${SLOW_TRACE_MIN_MS} to ${SLOW_TRACE_MAX_MS}. Empty keeps the SDK’s 1 s; the SDK uses the larger of the two.`}
              error={errors.slowMs}
              errorId="cps-slow-ms-err"
            >
              <div className={`st-input cps-ms${errors.slowMs ? " bad" : ""}`}>
                <input
                  id="cps-slow-ms"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={String(SLOW_TRACE_MIN_MS)}
                  value={draft.slowMs}
                  disabled={locked || !draft.keep_slow_traces}
                  aria-invalid={errors.slowMs !== undefined}
                  aria-describedby={errors.slowMs ? "cps-slow-ms-err" : "cps-slow-ms-h"}
                  onChange={(e) => edit({ slowMs: e.target.value })}
                />
                <span className="st-input__unit" aria-hidden="true">
                  ms
                </span>
              </div>
            </SettingRow>
          </div>
        </SettingsCard>

        <p className="st-note">{savedLine(saved, userId, tz)}</p>

        {manage ? (
          <SaveBar
            dirty={dirty}
            pending={pending}
            text={changes === 1 ? "1 unsaved change" : changes > 1 ? `${changes} unsaved changes` : undefined}
            status={status}
            disabled={confirming}
            onDiscard={discard}
          />
        ) : null}
      </form>

      <ConfirmDialog
        open={confirming}
        title={`Stop capturing ${app.name}?`}
        actionLabel="Stop capturing"
        pending={pending}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          if (checked.ok) save(checked.policy);
        }}
      >
        Within a minute its SDKs stop sending requests. Nothing is recorded until you turn capture back on.
      </ConfirmDialog>
    </>
  );
}

/** Per environment: the SDK's runtime, and each setting as the policy, the SDK and what applies. */
function ReportsCard({ reports, policy, fallback }: { reports: AppEnvironmentReport[] | null; policy: PutCapturePolicyRequest | null; fallback: number }) {
  return (
    <SettingsCard title="What the SDKs run with" description="The config each environment’s SDK reported when it started. The SDK applies the narrower of it and this policy.">
      {reports === null ? (
        <div className="st-card__body">
          <p className="pk-load-err" role="alert">
            Couldn’t load what the SDKs reported. Reload the page to try again.
          </p>
        </div>
      ) : reports.length === 0 ? (
        <div className="st-card__body">
          <p className="st-note">No SDK has reported its config yet. SDKs report it once each time the app starts.</p>
        </div>
      ) : (
        reports.map((r) => <EnvironmentReport key={r.environment} report={r} policy={policy ?? DEFAULT_POLICY} fallback={fallback} />)
      )}
    </SettingsCard>
  );
}

function EnvironmentReport({ report, policy, fallback }: { report: AppEnvironmentReport; policy: PutCapturePolicyRequest; fallback: number }) {
  const tz = useTimeZone();
  const rows = effectiveRows(policy, report.config ?? {}, fallback);
  const runtime = runtimeLine(report);
  return (
    <>
      <SettingRow
        label={<span className="cps-env">{report.environment}</span>}
        description={
          <>
            {runtime ? `${runtime} · ` : ""}reported <time dateTime={report.received_at}>{formatExact(report.received_at, tz)}</time>
          </>
        }
      />
      <SettingsTable
        label={`What the SDK in ${report.environment} runs with`}
        head={
          <tr>
            <th scope="col">Setting</th>
            <th scope="col">This policy</th>
            <th scope="col">SDK config</th>
            <th scope="col">Applies</th>
          </tr>
        }
      >
        {rows.map((row) => (
          <tr key={row.label}>
            <th scope="row">{row.label}</th>
            <td>{row.policy}</td>
            <td>{row.sdk ?? <span className="pk-muted">Not reported</span>}</td>
            <td>
              <b className="cps-applies">{row.effective}</b>
              {row.narrowedBySdk ? <span className="cps-why">set by the SDK</span> : null}
            </td>
          </tr>
        ))}
      </SettingsTable>
    </>
  );
}

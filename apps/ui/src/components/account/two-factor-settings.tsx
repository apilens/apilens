"use client";

import { type FormEvent, type ReactNode, useRef, useState, useTransition } from "react";
import {
  type EnrollResult,
  disableTwoFactor,
  loadTwoFactorStatus,
  regenerateBackupCodes,
  startReplaceAuthenticator,
  startTwoFactor,
} from "@/app/settings/two-factor-actions";
import type { TwoFactorStatus } from "@/lib/identity";
import { REAUTH_CANCELLED } from "@/lib/reauth";
import { useRetryAfter } from "@/lib/retry-after";
import { cleanBackupCode, isBackupCode } from "@/lib/two-factor";
import { turnOffBlocked } from "@/lib/two-factor-required";
import { type RowTone, authenticatorLine, backupCodesBadge, backupCodesNotice, turnOffWarning } from "@/lib/two-factor-settings";
import { QuietAction } from "../onboarding/auth-primitives";
import { Notice } from "../notice";
import { CodeBoxes } from "../onboarding/code-boxes";
import { useReauth } from "../reauth-dialog";
import { AuthenticatorSetup } from "./authenticator-setup";
import { BackupCodesStep, Dialog, ErrorLine } from "./two-factor-dialog";
import { useTimeZone } from "@/lib/time-zone-context";
import "../org-settings/org-settings.css";
import "./two-factor.css";

type Flow = "enable" | "replace" | "disable" | "blocked" | "regenerate" | null;

/**
 * Security → Two-factor (#342, Figma 115:7062–8034): one row for the authenticator app (set up, or
 * on since when) and, once it is on, one for the backup codes (how many of ten are left, warning
 * at three or fewer). The flows that change them each run in a modal dialog: turning it on (QR
 * code and secret, a code from the app, then the backup codes shown once), turning it off (a code
 * or a backup code) and regenerating the backup codes (a code or a backup code, then the new ones).
 */
export function TwoFactorSettings({
  initial,
  email,
  requiredBy = null,
  passkeyCount = 0,
}: {
  initial: TwoFactorStatus;
  email: string | null;
  /** The organizations that require two-factor authentication ("Acme Inc"), or null. */
  requiredBy?: string | null;
  /** The user's passkeys when the page loaded: with none, the app is the last second factor. */
  passkeyCount?: number;
}) {
  const tz = useTimeZone();
  const [status, setStatus] = useState(initial);
  const [flow, setFlow] = useState<Flow>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<EnrollResult | null>(null);
  const [starting, setStarting] = useState(false);
  // Set when a setup on this page was left unfinished: starting again makes a new key.
  const [startedBefore, setStartedBefore] = useState(false);
  const { withReauth, dialog } = useReauth();
  const codes = backupCodesBadge(status.backup_codes_remaining);
  const locked = status.enabled && turnOffBlocked(requiredBy, passkeyCount);
  const low = status.enabled ? backupCodesNotice(status.backup_codes_remaining) : null;

  // Starting setup needs a recent sign-in: an older one first asks the user to confirm it's them
  // (the shared re-auth dialog), then starts it. Closing that dialog changes nothing.
  const begin = () => withReauth(() => startTwoFactor());
  const beginReplace = () => withReauth(() => startReplaceAuthenticator());
  const open = async (next: "enable" | "replace") => {
    if (starting) return;
    setStarting(true);
    setNotice(null);
    const res = await (next === "enable" ? begin() : beginReplace());
    setStarting(false);
    if (!res.ok && res.code === REAUTH_CANCELLED) return;
    setEnrollment(res);
    setFlow(next);
  };

  // Two-factor was turned on or off in another tab or on another device: show what identity
  // says now.
  const changedElsewhere = async () => {
    setFlow(null);
    const res = await loadTwoFactorStatus();
    if (!res.ok) return;
    setStatus(res.status);
    setNotice(res.status.enabled ? "Two-factor authentication is on." : "Two-factor authentication is off.");
  };

  const done = (next: TwoFactorStatus, message: string) => {
    setStatus(next);
    setNotice(message);
    setFlow(null);
  };

  return (
    <section className="os-card tf-card" id="two-factor" aria-labelledby="tf-title">
      <div className="os-card__head">
        <h2 id="tf-title" className="tf-title">
          Two-factor authentication
          {requiredBy ? (
            <span className="ah-badge ah-badge--info" data-testid="tf-required">
              Required by {requiredBy}
            </span>
          ) : null}
        </h2>
        <p>A second step after your email or passkey, so a stolen inbox isn’t enough to get in.</p>
      </div>
      <div className="os-card__body tf-rows">
        <Row
          icon="phone"
          title="Authenticator app"
          badge={status.enabled ? { label: "On", tone: "ok" } : { label: "Not set up", tone: "neutral" }}
          line={authenticatorLine(status.enabled, status.confirmed_at, tz)}
          testId="tf-state"
        >
          {status.enabled ? (
            <>
              <button
                type="button"
                className={`ah-btn ah-btn--secondary ah-btn--sm${starting ? " is-loading" : ""}`}
                onClick={() => open("replace")}
                disabled={starting}
              >
                Replace
              </button>
              <button
                type="button"
                className={`ah-btn ah-btn--secondary ah-btn--sm${locked ? " tf-btn-locked" : ""}`}
                aria-disabled={locked || undefined}
                onClick={() => setFlow(locked ? "blocked" : "disable")}
              >
                Turn off
              </button>
            </>
          ) : (
            <button type="button" className={`ah-btn ah-btn--primary ah-btn--sm${starting ? " is-loading" : ""}`} onClick={() => open("enable")} disabled={starting}>
              Set up
            </button>
          )}
        </Row>
        {locked ? (
          <p className="tf-why">{requiredBy} requires two-factor authentication, so it can’t be turned off. You can replace the app instead.</p>
        ) : null}
        {status.enabled ? (
          <Row icon="key" title="Backup codes" badge={codes} line="Each code signs you in once if you can’t use your phone." testId="tf-remaining">
            <button
              type="button"
              className={`ah-btn ah-btn--sm ${status.backup_codes_remaining > 0 ? "ah-btn--secondary" : "ah-btn--primary"}`}
              onClick={() => setFlow("regenerate")}
            >
              Regenerate
            </button>
          </Row>
        ) : null}
        {low ? (
          // Keyed by the count, so a dismissed warning comes back when the count changes.
          <Notice key={status.backup_codes_remaining} tone={low.tone} dismissible>
            {low.text}
          </Notice>
        ) : null}
        <p className="tf-notice" role="status" aria-live="polite">
          {notice ?? ""}
        </p>
      </div>

      {flow === "enable" && enrollment ? (
        <AuthenticatorSetup
          initial={enrollment}
          restart={begin}
          restarted={startedBefore}
          email={email}
          onAlreadyOn={changedElsewhere}
          onClose={() => {
            setFlow(null);
            if (enrollment.ok) setStartedBefore(true);
          }}
          onDone={(s) => done(s, "Two-factor authentication is on.")}
        />
      ) : null}
      {flow === "replace" && enrollment ? (
        <AuthenticatorSetup
          mode="replace"
          initial={enrollment}
          restart={beginReplace}
          email={email}
          onAlreadyOn={changedElsewhere}
          onClose={() => setFlow(null)}
          onDone={(s) => done(s, "Authenticator replaced. Codes from your old app no longer work.")}
        />
      ) : null}
      {flow === "blocked" ? (
        <Dialog title="You can’t turn this off" onClose={() => setFlow(null)}>
          <div className="ah-dialog__body">
            <Notice tone="info">
              {requiredBy ?? "Your organization"} requires two-factor authentication for everyone. To stop using this phone, replace the app
              instead.
            </Notice>
          </div>
          <div className="ah-dialog__foot">
            <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={() => setFlow(null)}>
              Close
            </button>
            <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => void open("replace")}>
              Replace authenticator
            </button>
          </div>
        </Dialog>
      ) : null}
      {dialog}
      {flow === "disable" ? (
        <DisableDialog
          codesLeft={status.backup_codes_remaining}
          onBlocked={() => setFlow("blocked")}
          onClose={() => setFlow(null)}
          onDone={(s) => done(s, "Two-factor authentication is off. Your other devices stay signed in.")}
        />
      ) : null}
      {flow === "regenerate" ? (
        <RegenerateDialog
          codesLeft={status.backup_codes_remaining}
          email={email}
          onClose={() => setFlow(null)}
          onDone={(s) => done(s, "New backup codes saved. The old ones no longer work.")}
        />
      ) : null}
    </section>
  );
}

// 18px row icons from the design's product set (1.5 stroke, like ObIcon).
const ROW_ICONS = {
  phone: (
    <>
      <rect x="4.5" y="1.75" width="9" height="14.5" rx="2" />
      <path d="M8 13.5h2" />
    </>
  ),
  key: (
    <>
      <circle cx="6" cy="12" r="3.25" />
      <path d="m8.3 9.7 6.2-6.2M12.5 5.5l2 2M10.75 7.25l1.5 1.5" />
    </>
  ),
} as const;

/** One setting in the card: an icon tile, the name with its status badge and a line, then actions. */
function Row({
  icon,
  title,
  badge,
  line,
  testId,
  children,
}: {
  icon: keyof typeof ROW_ICONS;
  title: string;
  badge: { label: string; tone: RowTone };
  line: ReactNode;
  testId?: string;
  children?: ReactNode;
}) {
  return (
    <div className="tf-row">
      <span className="tf-row__ic" aria-hidden="true">
        <svg viewBox="0 0 18 18">{ROW_ICONS[icon]}</svg>
      </span>
      <div className="tf-row__t">
        <h3>
          {title}
          <span className={`ah-badge ah-badge--${badge.tone}`} data-testid={testId}>
            {badge.label}
          </span>
        </h3>
        <p>{line}</p>
      </div>
      {children ? <div className="tf-row__act">{children}</div> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Turn off

/**
 * Turn off two-factor authentication (Figma 115:28107–29601): says what changes (only email or
 * passkey to sign in, the backup codes stop working) and takes a current code from the app or,
 * from "Use a backup code", one of the backup codes.
 */
function DisableDialog({
  codesLeft,
  onBlocked,
  onClose,
  onDone,
}: {
  codesLeft: number;
  /** Identity refused it: an organization requires two-factor and this was the last factor. */
  onBlocked: () => void;
  onClose: () => void;
  onDone: (s: TwoFactorStatus) => void;
}) {
  const [backup, setBackup] = useState(false);
  const [code, setCode] = useState("");
  const [backupCode, setBackupCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [wrong, setWrong] = useState(0);
  const [pending, start] = useTransition();
  const [wait, startWait] = useRetryAfter(0);
  const backupInput = useRef<HTMLInputElement>(null);
  const ready = (backup ? isBackupCode(backupCode) : code.length === 6) && wait === 0;

  const send = (proof: { code: string } | { backup_code: string }) => {
    if (pending || wait > 0) return;
    start(async () => {
      const res = await disableTwoFactor(proof);
      if (res.ok) {
        onDone(res.status);
        return;
      }
      if (res.code === "two_factor_required") {
        onBlocked();
        return;
      }
      setError(res.error);
      if (res.code === "rate_limited") startWait(res.retryAfter ?? 60);
      if ("code" in proof) {
        if (res.code === "invalid_totp") setWrong((n) => n + 1);
      } else backupInput.current?.select();
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    send(backup ? { backup_code: backupCode } : { code });
  };

  const toggle = () => {
    setBackup(!backup);
    setError(null);
    if (!backup) requestAnimationFrame(() => backupInput.current?.focus());
  };

  return (
    <Dialog title="Turn off two-factor authentication" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <div className="ah-dialog__body tf-stack">
          <Notice tone="warn" dismissible>
            {turnOffWarning(codesLeft)}
          </Notice>
          {backup ? (
            <div className="ob-f">
              <label className="ob-l" htmlFor="tf-disable-backup">
                Backup code
              </label>
              <div className={`ob-in${error ? " bad" : ""}`}>
                <input
                  ref={backupInput}
                  id="tf-disable-backup"
                  value={backupCode}
                  onChange={(e) => {
                    setBackupCode(cleanBackupCode(e.target.value));
                    setError(null);
                  }}
                  placeholder="xxxx-xxxx"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={9}
                  disabled={pending}
                  aria-invalid={error !== null || undefined}
                  aria-describedby={error ? "tf-disable-err" : undefined}
                />
              </div>
            </div>
          ) : (
            <>
              <p className="tf-lead" id="tf-disable-l">
                Enter the current code from your authenticator app to confirm.
              </p>
              <CodeBoxes
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (v) setError(null);
                }}
                onComplete={(v) => send({ code: v })}
                wrong={wrong}
                invalid={error !== null}
                busy={pending}
                typeAnywhere={false}
                describedBy={error ? "tf-disable-err" : "tf-disable-l"}
              />
            </>
          )}
          <ErrorLine id="tf-disable-err" text={error} />
          <QuietAction onClick={toggle}>{backup ? "Use your authenticator app" : "Use a backup code"}</QuietAction>
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--sm tf-btn-danger${pending ? " is-loading" : ""}`} disabled={!ready || pending}>
            Turn off
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Regenerate backup codes

/**
 * Make new backup codes (Figma 115:25025–26206, D3: codes are stored hashed, so there is no View;
 * making new ones is the only way to see codes again). Warns that the current codes stop working,
 * needs a fresh code from the app or, from "Use a backup code" (while any are left), one of the
 * current backup codes, so someone without their phone can still make new ones. Then shows the
 * new codes once and stays locked until they are saved.
 */
function RegenerateDialog({
  codesLeft,
  email,
  onClose,
  onDone,
}: {
  codesLeft: number;
  email: string | null;
  onClose: () => void;
  onDone: (s: TwoFactorStatus) => void;
}) {
  const [backup, setBackup] = useState(false);
  const [code, setCode] = useState("");
  const [backupCode, setBackupCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [wrong, setWrong] = useState(0);
  const [result, setResult] = useState<{ codes: string[]; status: TwoFactorStatus } | null>(null);
  const [pending, start] = useTransition();
  const [wait, startWait] = useRetryAfter(0);
  const backupInput = useRef<HTMLInputElement>(null);
  const ready = (backup ? isBackupCode(backupCode) : code.length === 6) && wait === 0;

  const send = (proof: { code: string } | { backup_code: string }) => {
    if (pending || wait > 0) return;
    start(async () => {
      const res = await regenerateBackupCodes(proof);
      if (res.ok) {
        setResult({ codes: res.backupCodes, status: res.status });
        return;
      }
      setError(res.error);
      if (res.code === "rate_limited") startWait(res.retryAfter ?? 60);
      if ("code" in proof) {
        if (res.code === "invalid_totp") setWrong((n) => n + 1);
      } else backupInput.current?.select();
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    send(backup ? { backup_code: backupCode } : { code });
  };

  const toggle = () => {
    setBackup(!backup);
    setError(null);
    if (!backup) requestAnimationFrame(() => backupInput.current?.focus());
  };

  if (result) {
    return (
      <Dialog title="Save your new backup codes" onClose={onClose} locked>
        <BackupCodesStep
          codes={result.codes}
          email={email}
          lead="Your old backup codes no longer work. Keep these somewhere safe instead."
          onDone={() => onDone(result.status)}
        />
      </Dialog>
    );
  }

  return (
    <Dialog title="Make new backup codes" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <div className="ah-dialog__body tf-stack">
          <Notice tone="warn" dismissible>
            Your current codes stop working as soon as you make new ones, used or not.
          </Notice>
          {backup ? (
            <div className="ob-f">
              <label className="ob-l" htmlFor="tf-regen-backup">
                Backup code
              </label>
              <div className={`ob-in${error ? " bad" : ""}`}>
                <input
                  ref={backupInput}
                  id="tf-regen-backup"
                  value={backupCode}
                  onChange={(e) => {
                    setBackupCode(cleanBackupCode(e.target.value));
                    setError(null);
                  }}
                  placeholder="xxxx-xxxx"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={9}
                  disabled={pending}
                  aria-invalid={error !== null || undefined}
                  aria-describedby={error ? "tf-regen-err" : undefined}
                />
              </div>
            </div>
          ) : (
            <>
              <p className="tf-lead" id="tf-regen-l">
                Enter the current code from your authenticator app to continue.
              </p>
              <CodeBoxes
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (v) setError(null);
                }}
                onComplete={(v) => send({ code: v })}
                wrong={wrong}
                invalid={error !== null}
                busy={pending}
                typeAnywhere={false}
                describedBy={error ? "tf-regen-err" : "tf-regen-l"}
              />
            </>
          )}
          <ErrorLine id="tf-regen-err" text={error} />
          {/* With none left there is no backup code to use. */}
          {codesLeft > 0 || backup ? <QuietAction onClick={toggle}>{backup ? "Use your authenticator app" : "Use a backup code"}</QuietAction> : null}
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${pending ? " is-loading" : ""}`} disabled={!ready || pending}>
            Make new codes
          </button>
        </div>
      </form>
    </Dialog>
  );
}

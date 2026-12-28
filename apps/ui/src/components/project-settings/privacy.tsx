"use client";

import { type FormEvent, type KeyboardEvent, useMemo, useState, useTransition } from "react";
import { savePrivacyPolicy } from "@/app/project/[project]/settings/privacy-actions";
import type { PrivacyPolicy } from "@/lib/identity";
import { LINKS, extLink } from "@/lib/links";
import { useCan } from "@/lib/permissions";
import { APPLIES_WITHIN, LISTS, type ListKey, MAX_PATTERNS, type PrivacyDraft, checkDraft, defaultsOf, draftOf, listsOf, sameLists } from "@/lib/privacy-policy";
import type { RedactorDefaults } from "@/lib/privacy-redact";
import { Chip, LockGlyph, ReadOnlyNote, SaveBar, SettingRow, SettingsCard, SettingsPage } from "../settings/settings";
import "../security/security.css";
import "./privacy.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/** The docs page on masking in the SDKs (`redact_query_params` and friends). */
const SDK_MASKING_DOCS = `${LINKS.docs.replace(/\/+$/, "")}/sdk-reference/masking`;

/**
 * `/project/<project>/settings/privacy` (#599, Figma 5.13 screen 05): the project's server-side
 * deny list. Three pattern lists (query parameters, headers, body fields) as chip wraps: the
 * built-ins locked, the project's own removable, "+ Add" for a new one, checked as it is added.
 * Then how to mask in the SDK instead. Holders of `project.update` (project admins and editors)
 * edit; viewers see the same lists read-only.
 */
export function PrivacySettings({ project, policy }: { project: string; projectName: string; policy: PrivacyPolicy | null }) {
  const manage = useCan("project.update").allowed;
  return (
    <SettingsPage title="Privacy" lead="Values that match are replaced with [redacted] before anything is stored.">
      {policy === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s privacy policy. Reload the page to try again.
        </p>
      ) : (
        <PrivacyEditor project={project} initial={policy} manage={manage} />
      )}
      <SdkCard />
    </SettingsPage>
  );
}

function PrivacyEditor({ project, initial, manage }: { project: string; initial: PrivacyPolicy; manage: boolean }) {
  const [saved, setSaved] = useState<PrivacyPolicy>(initial);
  const [draft, setDraft] = useState<PrivacyDraft>(() => draftOf(listsOf(initial)));
  // A pattern the API refused on the last save, per list.
  const [refused, setRefused] = useState<Partial<Record<ListKey, string>>>({});
  const [status, setStatus] = useState<Status>(null);
  const [pending, start] = useTransition();
  const defaults = useMemo(() => defaultsOf(saved), [saved]);

  const checked = checkDraft(draft);
  const dirty = !checked.ok || !sameLists(checked.policy, listsOf(saved));

  const edit = (key: ListKey, rows: string[]) => {
    setDraft((d) => ({ ...d, [key]: rows }));
    setRefused({});
    setStatus(null);
  };

  const discard = () => {
    setDraft(draftOf(listsOf(saved)));
    setRefused({});
    setStatus(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!manage || !dirty || pending) return;
    if (!checked.ok) {
      setStatus({ tone: "err", text: "Fix the highlighted patterns to save." });
      return;
    }
    const sent = checked.policy;
    start(async () => {
      const result = await savePrivacyPolicy(project, sent);
      if (!result.ok) {
        setStatus({ tone: "err", text: result.error });
        if (result.row) {
          // The API counts patterns of the list it received, in order.
          const { key, index, reason } = result.row;
          const pattern = sent[key][index];
          if (pattern !== undefined) setRefused({ [key]: `“${pattern}” wasn’t accepted: ${reason}.` });
        }
        return;
      }
      setSaved(result.policy);
      setDraft(draftOf(listsOf(result.policy)));
      setRefused({});
      setStatus({ tone: "ok", text: `Saved. The ingest edge applies it within ${APPLIES_WITHIN}.` });
    });
  };

  return (
    <>
      {manage ? null : <ReadOnlyNote>You can see this policy. Only project admins and editors can change it.</ReadOnlyNote>}
      <form onSubmit={submit} noValidate className="prv-form">
        <SettingsCard
          title="Masked fields"
          description={
            <>
              At our ingest edge, for every app in this project. <LockGlyph /> built in, always on.
            </>
          }
        >
          {LISTS.map((list) => (
            <SettingRow key={list.key} label={list.title} description={list.help} align="top">
              <PatternChips
                list={list}
                builtIns={builtIns(defaults, list.key)}
                rows={draft[list.key]}
                refused={refused[list.key]}
                manage={manage}
                pending={pending}
                onChange={(rows) => edit(list.key, rows)}
              />
            </SettingRow>
          ))}
        </SettingsCard>
        {manage ? (
          <SaveBar dirty={dirty} pending={pending} status={status} text={status?.tone === "err" ? status.text : undefined} onDiscard={discard} disabled={!checked.ok} />
        ) : null}
      </form>
    </>
  );
}

/** A list's locked patterns: its built-ins and, for headers, the names always masked exactly. */
function builtIns(defaults: RedactorDefaults, key: ListKey): string[] {
  const items = key === "mask_headers" ? [...defaults.sensitive_headers, ...defaults[key]] : [...defaults[key]];
  return [...new Set(items)];
}

interface PatternChipsProps {
  list: (typeof LISTS)[number];
  builtIns: readonly string[];
  rows: string[];
  refused?: string;
  manage: boolean;
  pending: boolean;
  onChange: (rows: string[]) => void;
}

/** One list as chips; "+ Add" opens an inline field (Enter adds, Esc cancels). */
function PatternChips({ list, builtIns, rows, refused, manage, pending, onChange }: PatternChipsProps) {
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = `prv-${list.key}-add`;
  const full = rows.length >= MAX_PATTERNS;

  const close = () => {
    setAdding(false);
    setValue("");
    setError(null);
  };

  const add = () => {
    const p = value.trim();
    if (p === "") return close();
    const next = [...rows, p];
    const checked = checkDraft({ mask_query_params: [], mask_headers: [], mask_body_fields: [], [list.key]: next });
    const err = checked.ok ? null : (checked.errors[list.key]?.[next.length - 1] ?? null);
    if (err) {
      setError(err);
      return;
    }
    onChange(next);
    setValue("");
    setError(null);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      // Enter adds the chip; the form is saved from the save bar.
      e.preventDefault();
      add();
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };

  return (
    <div className="prv-field">
      <ul className="st-chips prv-chips" aria-label={`${list.title}: masked patterns`}>
        {builtIns.map((p) => (
          <li key={`b:${p}`}>
            <Chip locked>{p}</Chip>
          </li>
        ))}
        {rows.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: patterns are unique in a list, the index keeps a stale render stable.
          <li key={`o:${i}:${p}`}>
            <Chip onRemove={manage && !pending ? () => onChange(rows.filter((_, j) => j !== i)) : undefined} removeLabel={`Remove ${p}`}>
              {p}
            </Chip>
          </li>
        ))}
        {manage ? (
          <li>
            {adding ? (
              <span className={`st-chip-input${error ? " bad" : ""}`}>
                <input
                  id={id}
                  // biome-ignore lint/a11y/noAutofocus: the field opens on the user's "+ Add".
                  autoFocus
                  value={value}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={list.placeholder}
                  aria-label={`New ${list.title.toLowerCase()} pattern`}
                  aria-invalid={error !== null}
                  aria-describedby={error ? `${id}-err` : undefined}
                  disabled={pending}
                  onChange={(e) => {
                    setValue(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={onKey}
                  onBlur={() => {
                    if (value.trim() === "") close();
                  }}
                />
              </span>
            ) : (
              <button type="button" className="st-chip-add" disabled={pending || full} onClick={() => setAdding(true)} aria-label={`Add a ${list.title.toLowerCase()} pattern`}>
                + Add
              </button>
            )}
          </li>
        ) : null}
      </ul>
      {error ? (
        <p id={`${id}-err`} className="st-field-err" role="alert">
          {error}
        </p>
      ) : null}
      {refused ? (
        <p className="st-field-err" role="alert">
          {refused}
        </p>
      ) : null}
      {manage && full ? <p className="prv-note">This list has the most patterns allowed ({MAX_PATTERNS}).</p> : null}
    </div>
  );
}

/** The tip: the same rules in the SDK mask values before they leave the user's server. */
function SdkCard() {
  return (
    <SettingsCard
      tone="accent"
      title={
        <>
          Even safer: mask it in your app <span className="ah-badge ah-badge--accent prv-badge">Most private</span>
        </>
      }
      description="Set the same rules in the SDK and values are replaced on your server, before anything is sent. The real value never reaches apiLens at all."
    >
      <div className="st-card__body">
        <p className="prv-flow">
          <span className="prv-flow__n">Your server</span>
          <span aria-hidden="true">→</span>
          <span className="prv-flow__n prv-flow__v">email: [redacted]</span>
          <span aria-hidden="true">→</span>
          <span className="prv-flow__n">apiLens</span>
        </p>
        <pre className="st-code" aria-label="Python example">
          <code>
            {"instrument_app(app, client,\n    "}
            <span className="k">redact_query_params</span>
            {"=["}
            <span className="s">r"^session_id$"</span>
            {"],\n    "}
            <span className="k">redact_headers</span>
            {"=["}
            <span className="s">r"^x-customer-id$"</span>
            {"],\n    "}
            <span className="k">redact_body_fields</span>
            {"=["}
            <span className="s">r"email"</span>
            {", "}
            <span className="s">r"phone"</span>
            {"],\n)"}
          </code>
        </pre>
        <div className="prv-foot">
          <p>Python shown. Node.js and Java use redactQueryParams, redactHeaders, redactBodyFields.</p>
          <a className="cp-link" {...extLink(SDK_MASKING_DOCS)}>
            Masking in the SDK →
          </a>
        </div>
      </div>
    </SettingsCard>
  );
}

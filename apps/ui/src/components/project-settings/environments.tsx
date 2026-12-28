"use client";

import { type DragEvent, type FormEvent, useEffect, useRef, useState, useTransition } from "react";
import { type EnvironmentsResult, addEnvironment, removeEnvironment, reorderEnvironments, updateEnvironment } from "@/app/project/[project]/settings/environments-actions";
import { ENVIRONMENT_COLORS, ENVIRONMENT_COLOR_LABELS, inOrder, lastSeenText, moveEnvironment, newEnvironmentError, removeBlocker, stepEnvironment } from "@/lib/environments";
import type { Environment, EnvironmentColor, EnvironmentsList, UpdateEnvironmentRequest } from "@/lib/identity";
import { useCan } from "@/lib/permissions";
import { useTimeZone } from "@/lib/time-zone-context";
import { ConfirmDialog } from "../confirm-dialog";
import { Dialog } from "../dialog";
import { type RowAction, RowMenu } from "../row-menu";
import { ReadOnlyNote, SettingsCard, SettingsEmpty, SettingsPage } from "../settings/settings";
import "./environments.css";

type Status = { tone: "ok" | "err"; text: string } | null;

/** The dialog that is up: add, colour, remove (confirm), or why one can't be removed. */
type Open = { kind: "add" } | { kind: "colour"; name: string } | { kind: "confirm"; name: string } | { kind: "refused"; name: string; text: string } | null;

/** The page's one-line lead (Figma 5.13, 02 Environments). */
export const ENVIRONMENTS_LEAD = "Where your SDKs report from. Order and colour apply everywhere.";

const ADD_ID = "env-add";

/**
 * `/project/<project>/settings/environments` (#816, #753 D11; Figma 5.13 02 Environments): the
 * project's environments in order, each with its colour, production label, where it came from, when
 * data last arrived and the keys limited to it. Holders of `project.update` (project admins and
 * editors) add, reorder (drag, or Move up/down in the row's menu), colour, mark as production, hide
 * and remove; an environment with data can only be hidden. Hidden ones sit in a collapsed group;
 * pickers such as Traffic's leave them out. Viewers see the list only.
 */
export function EnvironmentsSection({ project, list }: { project: string; list: EnvironmentsList | null }) {
  const manage = useCan("project.update").allowed;
  const [open, setOpen] = useState<Open>(null);
  const full = list !== null && (list.environments ?? []).length >= list.max_environments;
  return (
    <SettingsPage
      title="Environments"
      lead={ENVIRONMENTS_LEAD}
      actions={
        manage && list !== null ? (
          <button type="button" id={ADD_ID} className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => setOpen({ kind: "add" })} title={full ? `All ${list.max_environments} environments are used.` : undefined}>
            Add environment
          </button>
        ) : null
      }
    >
      {list === null ? (
        <p className="pk-load-err" role="alert">
          Couldn’t load this project’s environments. Reload the page to try again.
        </p>
      ) : (
        <Editor project={project} initial={list} manage={manage} open={open} setOpen={setOpen} />
      )}
    </SettingsPage>
  );
}

/** Where an environment came from and what it has, in a few words: `SDK · seen 1 min ago · 3 keys`. */
function metaText(e: Environment, tz: string): string {
  const source = e.source === "sdk" ? "SDK" : "Added by hand";
  const seen = e.last_seen_at ? lastSeenText(e.last_seen_at, tz).replace(/^Last seen/, "seen") : "no data yet";
  const keys = e.api_keys === 0 ? null : `${e.api_keys} ${e.api_keys === 1 ? "key" : "keys"}`;
  return [source, seen, keys].filter(Boolean).join(" · ");
}

/** Why `env` can't be removed, as the "can't be removed" dialog says it. */
function blockedText(e: Environment, fallback: string): string {
  const reasons: string[] = [];
  if (e.has_data) reasons.push("It has data");
  if (e.api_keys > 0) reasons.push(`${e.api_keys} API ${e.api_keys === 1 ? "key is" : "keys are"} limited to it`);
  if (e.health_checks > 0) reasons.push(`${e.health_checks} ${e.health_checks === 1 ? "health check uses" : "health checks use"} it`);
  if (reasons.length === 0) return fallback;
  const why = reasons.length === 1 ? reasons[0] : `${reasons.slice(0, -1).join(", ")}, and ${reasons.at(-1)}`;
  const sentence = why.charAt(0).toUpperCase() + why.slice(1);
  return e.hidden ? `${sentence}.` : `${sentence}. Hide it instead: it keeps receiving data but leaves pickers and filters.`;
}

/** The full order after `name` is dropped at `to` among the visible ones; hidden ones keep their places. */
function dropOrder(envs: readonly Environment[], name: string, to: number): string[] | null {
  const all = inOrder(envs);
  const visible = all.filter((e) => !e.hidden).map((e) => e.name);
  const moved = moveEnvironment(visible, name, to);
  if (moved.every((n, i) => n === visible[i])) return null;
  let at = 0;
  return all.map((e) => (e.hidden ? e.name : moved[at++]));
}

function Editor({
  project,
  initial,
  manage,
  open,
  setOpen,
}: {
  project: string;
  initial: EnvironmentsList;
  manage: boolean;
  open: Open;
  setOpen: (o: Open) => void;
}) {
  const [list, setList] = useState(initial);
  const [status, setStatus] = useState<Status>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [busy, start] = useTransition();

  const envs = inOrder(list.environments ?? []);
  const visible = envs.filter((e) => !e.hidden);
  const hidden = envs.filter((e) => e.hidden);
  const byName = (name: string) => envs.find((e) => e.name === name);

  // Buttons are disabled while a change runs, so focus moves once it has finished. An id may name a
  // wrapper (a row's menu): its button gets focus.
  useEffect(() => {
    if (!focus || busy) return;
    const el = document.getElementById(focus);
    const target = el instanceof HTMLButtonElement || el?.tagName === "SUMMARY" ? el : el?.querySelector("button");
    if (target && !(target instanceof HTMLButtonElement && target.disabled)) target.focus();
    setFocus(null);
  }, [focus, busy]);

  /** Runs one change; on success shows `done` and moves focus to `then`, on failure says why. */
  const apply = (call: () => Promise<EnvironmentsResult>, done: string, then?: string, onRefused?: (code?: string, text?: string) => boolean) => {
    if (busy) return;
    setStatus(null);
    start(async () => {
      const result = await call();
      if (!result.ok) {
        if (!onRefused?.(result.code, result.error)) setStatus({ tone: "err", text: result.error });
        return;
      }
      setList(result.list);
      setOpen(null);
      setStatus({ tone: "ok", text: done });
      if (then) setFocus(then);
    });
  };

  const actions: RowActions = {
    move: (env, step) => {
      const names = stepEnvironment(envs, env.name, step);
      if (!names) return;
      apply(() => reorderEnvironments(project, names), `Moved ${env.name} ${step < 0 ? "up" : "down"}.`, rowId(env.name, "menu"));
    },
    drop: (name, to) => {
      const names = dropOrder(envs, name, to);
      if (names) apply(() => reorderEnvironments(project, names), `Moved ${name}.`);
    },
    patch: (env, body, done) => apply(() => updateEnvironment(project, env.name, body), done, rowId(env.name, "menu")),
    hide: (env) =>
      apply(() => updateEnvironment(project, env.name, { hidden: true }), `${env.name} is hidden. It still receives data; pickers leave it out.`, "env-hidden-summary"),
    show: (env) => apply(() => updateEnvironment(project, env.name, { hidden: false }), `${env.name} is shown again.`, rowId(env.name, "menu")),
    askColour: (env) => {
      setStatus(null);
      setOpen({ kind: "colour", name: env.name });
    },
    askRemove: (env) => {
      setStatus(null);
      const why = removeBlocker(env);
      setOpen(why ? { kind: "refused", name: env.name, text: blockedText(env, why) } : { kind: "confirm", name: env.name });
    },
  };

  const remove = (name: string) =>
    apply(
      () => removeEnvironment(project, name),
      `${name} was removed.`,
      ADD_ID,
      (code, text) => {
        if (code !== "environment_in_use") return false;
        const env = byName(name);
        setOpen({ kind: "refused", name, text: env ? blockedText(env, text ?? "") : (text ?? "") });
        return true;
      },
    );

  const close = () => {
    if (!busy) setOpen(null);
  };

  const rowProps = { manage, busy, actions, dragging, setDragging };
  const current = open && open.kind !== "add" ? byName(open.name) : undefined;

  return (
    <>
      {manage ? null : (
        <ReadOnlyNote>
          <b>You can view these environments.</b> Only project admins and editors can change them.
        </ReadOnlyNote>
      )}
      <SettingsCard
        title="Environments"
        id="env-list"
        description={envs.length === 0 ? undefined : `${envs.length} of ${list.max_environments} used.${manage && visible.length > 1 ? " Drag to reorder." : ""}`}
      >
        <div aria-busy={busy}>
          {envs.length === 0 ? (
            <SettingsEmpty
              title="No environments yet"
              action={
                manage ? (
                  <button type="button" className="ah-btn ah-btn--primary ah-btn--sm" onClick={() => setOpen({ kind: "add" })}>
                    Add environment
                  </button>
                ) : null
              }
            >
              Environments appear when an SDK sends its first request.{manage ? " You can also add one by hand." : ""}
            </SettingsEmpty>
          ) : visible.length === 0 ? (
            <SettingsEmpty title="Every environment is hidden">Show one from the hidden group below.</SettingsEmpty>
          ) : (
            <ul className="env-rows" aria-label="Environments in order">
              {visible.map((e, i) => (
                <Row key={e.name} env={e} index={i} first={i === 0} last={i === visible.length - 1} {...rowProps} />
              ))}
            </ul>
          )}
          {hidden.length > 0 ? (
            <details className="env-hidden">
              <summary id="env-hidden-summary">Hidden environments · {hidden.length}</summary>
              <p className="env-hidden__note">Hidden environments still receive data. Pickers and filters leave them out.</p>
              <ul className="env-rows" aria-label="Hidden environments">
                {hidden.map((e, i) => (
                  <Row key={e.name} env={e} index={i} first last {...rowProps} />
                ))}
              </ul>
            </details>
          ) : null}
        </div>
        <p className={`st-card__status${status ? ` st-card__status--${status.tone}` : ""}`} role="status" aria-live="polite">
          {status?.text ?? ""}
        </p>
      </SettingsCard>

      {manage ? (
        <AddDialog
          open={open?.kind === "add"}
          project={project}
          list={list}
          busy={busy}
          onCancel={close}
          onAdded={(next, name, note) => apply(async () => ({ ok: true, list: next }), note ? `Added ${name}. ${note}` : `Added ${name}.`, rowId(name, "menu"))}
        />
      ) : null}
      {current && open?.kind === "colour" ? (
        <ColourDialog
          env={current}
          busy={busy}
          onCancel={close}
          onSave={(v) =>
            actions.patch(current, { color: v }, v === "none" ? `${current.name} has no colour now.` : `${current.name} is ${ENVIRONMENT_COLOR_LABELS[v].toLowerCase()} now.`)
          }
        />
      ) : null}
      <ConfirmDialog
        open={open?.kind === "confirm"}
        title={`Remove ${open?.kind === "confirm" ? open.name : ""}?`}
        actionLabel="Remove"
        pending={busy}
        onConfirm={() => open?.kind === "confirm" && remove(open.name)}
        onCancel={close}
      >
        <p>It has no data and no key uses it. You can add it again later.</p>
      </ConfirmDialog>
      {open?.kind === "refused" ? <RefusedDialog name={open.name} text={open.text} env={current} busy={busy} onHide={(env) => actions.hide(env)} onCancel={close} /> : null}
    </>
  );
}

interface RowActions {
  move: (env: Environment, step: -1 | 1) => void;
  drop: (name: string, to: number) => void;
  patch: (env: Environment, body: UpdateEnvironmentRequest, done: string) => void;
  hide: (env: Environment) => void;
  show: (env: Environment) => void;
  askColour: (env: Environment) => void;
  askRemove: (env: Environment) => void;
}

const rowId = (name: string, what: string) => `env-${what}-${name}`;

function Row({
  env: e,
  index,
  first,
  last,
  manage,
  busy,
  actions,
  dragging,
  setDragging,
}: {
  env: Environment;
  index: number;
  first: boolean;
  last: boolean;
  manage: boolean;
  busy: boolean;
  actions: RowActions;
  dragging: string | null;
  setDragging: (name: string | null) => void;
}) {
  const tz = useTimeZone();
  const [over, setOver] = useState(false);
  const titleId = rowId(e.name, "title");
  const colour = e.color ? ENVIRONMENT_COLOR_LABELS[e.color] : "No colour";
  const draggable = manage && !busy && !e.hidden;

  const menu: RowAction[] = [
    { label: "Colour", onSelect: () => actions.askColour(e) },
    {
      label: e.is_production ? "Unmark production" : "Mark as production",
      onSelect: () => actions.patch(e, { is_production: !e.is_production }, e.is_production ? `${e.name} is no longer marked as production.` : `${e.name} is marked as production.`),
    },
    ...(e.hidden
      ? []
      : [
          { label: "Move up", onSelect: () => actions.move(e, -1), disabled: first },
          { label: "Move down", onSelect: () => actions.move(e, 1), disabled: last },
        ]),
    e.hidden ? { label: "Show", onSelect: () => actions.show(e) } : { label: "Hide", onSelect: () => actions.hide(e) },
    { label: "Remove", onSelect: () => actions.askRemove(e), danger: true },
  ];

  const dragProps = draggable
    ? {
        draggable: true,
        onDragStart: (ev: DragEvent<HTMLLIElement>) => {
          ev.dataTransfer.effectAllowed = "move";
          ev.dataTransfer.setData("text/plain", e.name);
          setDragging(e.name);
        },
        onDragEnd: () => {
          setDragging(null);
          setOver(false);
        },
        onDragOver: (ev: DragEvent<HTMLLIElement>) => {
          if (!dragging || dragging === e.name) return;
          ev.preventDefault();
          setOver(true);
        },
        onDragLeave: () => setOver(false),
        onDrop: (ev: DragEvent<HTMLLIElement>) => {
          ev.preventDefault();
          setOver(false);
          const name = dragging;
          setDragging(null);
          if (name && name !== e.name) actions.drop(name, index);
        },
      }
    : {};

  return (
    <li className={`st-row env-row${dragging === e.name ? " is-dragging" : ""}${over ? " is-over" : ""}`} aria-labelledby={titleId} {...dragProps}>
      {manage && !e.hidden ? (
        <span className="env-grip" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12">
            {[4, 8, 12].map((y) => (
              <g key={y}>
                <circle cx="6" cy={y} r="1.1" />
                <circle cx="10" cy={y} r="1.1" />
              </g>
            ))}
          </svg>
        </span>
      ) : null}
      <span className={`st-dot env-dot${e.color ? "" : " env-dot--none"}`} style={e.color ? { background: `var(--env-${e.color})` } : undefined} aria-hidden="true" />
      <div className="st-row__text">
        <span className="st-row__label env-head">
          <code id={titleId} className="env-name">
            {e.name}
          </code>
          {e.is_production ? <span className="ah-badge ah-badge--ok">Production</span> : null}
        </span>
        <span className="st-row__desc">
          {metaText(e, tz)}
          {/* The menu says this for whoever may change it. */}
          {manage ? null : ` · ${colour}`}
        </span>
      </div>
      {manage ? (
        <div className="st-row__control" id={rowId(e.name, "menu")}>
          <RowMenu label={`Actions for ${e.name}`} actions={menu} disabled={busy} />
        </div>
      ) : null}
    </li>
  );
}

function AddDialog({
  open,
  project,
  list,
  busy,
  onCancel,
  onAdded,
}: {
  open: boolean;
  project: string;
  list: EnvironmentsList;
  busy: boolean;
  onCancel: () => void;
  onAdded: (list: EnvironmentsList, name: string, note?: string) => void;
}) {
  const [name, setName] = useState("");
  const [color, setColor] = useState<EnvironmentColor | "none">("none");
  const [error, setError] = useState<string | null>(null);
  const [sending, start] = useTransition();
  const nameRef = useRef<HTMLInputElement>(null);
  const envs = list.environments ?? [];
  const full = envs.length >= list.max_environments;

  useEffect(() => {
    if (open) return;
    setName("");
    setColor("none");
    setError(null);
  }, [open]);

  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (busy || sending || full) return;
    const wrong = newEnvironmentError(name, envs, list.max_environments);
    if (wrong) {
      setError(wrong);
      nameRef.current?.focus();
      return;
    }
    const sent = name.trim();
    start(async () => {
      const result = await addEnvironment(project, sent);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (color === "none") {
        onAdded(result.list, sent);
        return;
      }
      const coloured = await updateEnvironment(project, sent, { color });
      if (coloured.ok) onAdded(coloured.list, sent);
      else onAdded(result.list, sent, `Its colour wasn’t saved: ${coloured.error}`);
    });
  };

  const hintId = error ? "env-name-err" : full ? "env-full" : "env-name-hint";
  return (
    <Dialog open={open} onClose={onCancel} locked={sending} labelledBy="env-add-t" describedBy="env-add-p" initialFocus={nameRef}>
      <form className="ah-dialog__in" onSubmit={submit} noValidate>
        <h2 id="env-add-t">Add an environment</h2>
        <div id="env-add-p" className="ah-dialog__p">
          <p>Use it before an SDK reports from it, for example to limit a key to it.</p>
        </div>
        <div className="ah-dialog__field">
          <label className="ah-dialog__label" htmlFor="env-name">
            Name
          </label>
          <div className={`ob-in env-in${error ? " bad" : ""}`}>
            <input
              ref={nameRef}
              id="env-name"
              value={name}
              placeholder="staging"
              maxLength={64}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={full || sending}
              aria-invalid={error ? true : undefined}
              aria-describedby={hintId}
              onChange={(ev) => {
                setName(ev.target.value);
                setError(null);
              }}
            />
          </div>
          {error ? (
            <p id="env-name-err" className="st-field-err">
              {error}
            </p>
          ) : full ? (
            <p id="env-full" className="env-hint">
              All {list.max_environments} environments are used. Remove one to add another.
            </p>
          ) : (
            <p id="env-name-hint" className="env-hint">
              Letters, digits, . _ and -, up to 64.
            </p>
          )}
        </div>
        <div className="ah-dialog__field">
          <label className="ah-dialog__label" htmlFor="env-colour">
            Colour
          </label>
          <ColourSelect id="env-colour" value={color} disabled={full || sending} onChange={setColor} />
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel} disabled={sending}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${sending ? " is-loading" : ""}`} disabled={busy || sending || full || name.trim() === "" || error !== null}>
            Add environment
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ColourSelect({ id, value, disabled, onChange }: { id: string; value: EnvironmentColor | "none"; disabled?: boolean; onChange: (v: EnvironmentColor | "none") => void }) {
  return (
    <select id={id} className="ah-field ah-field--lg" value={value} disabled={disabled} onChange={(ev) => onChange(ev.target.value as EnvironmentColor | "none")}>
      <option value="none">No colour</option>
      {ENVIRONMENT_COLORS.map((c) => (
        <option key={c} value={c}>
          {ENVIRONMENT_COLOR_LABELS[c]}
        </option>
      ))}
    </select>
  );
}

/** Colour, from a row's menu: the eight colours (or none) in a select, then Save. */
function ColourDialog({ env, busy, onCancel, onSave }: { env: Environment; busy: boolean; onCancel: () => void; onSave: (v: EnvironmentColor | "none") => void }) {
  const [value, setValue] = useState<EnvironmentColor | "none">(env.color ?? "none");
  const submit = (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (value === (env.color ?? "none")) onCancel();
    else onSave(value);
  };
  return (
    <Dialog onClose={onCancel} locked={busy} labelledBy="env-colour-t">
      <form className="ah-dialog__in" onSubmit={submit}>
        <h2 id="env-colour-t">Colour of {env.name}</h2>
        <div className="ah-dialog__p">
          <p>Shown next to it wherever environments are listed.</p>
        </div>
        <div className="ah-dialog__field">
          <label className="ah-dialog__label" htmlFor="env-colour-pick">
            Colour
          </label>
          <ColourSelect id="env-colour-pick" value={value} disabled={busy} onChange={setValue} />
        </div>
        <div className="ah-dialog__foot">
          <button type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={`ah-btn ah-btn--primary ah-btn--sm${busy ? " is-loading" : ""}`} disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** "<name> can't be removed": why, and Hide <name> instead (or just OK for a hidden one). */
function RefusedDialog({ name, text, env, busy, onHide, onCancel }: { name: string; text: string; env?: Environment; busy: boolean; onHide: (env: Environment) => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const hideRef = useRef<HTMLButtonElement>(null);
  const canHide = env !== undefined && !env.hidden;
  return (
    <Dialog onClose={onCancel} locked={busy} labelledBy="env-refused-t" describedBy="env-refused-p" initialFocus={canHide ? hideRef : cancelRef}>
      <div className="ah-dialog__in">
        <h2 id="env-refused-t">{name} can’t be removed</h2>
        <div id="env-refused-p" className="ah-dialog__p">
          <p>{text}</p>
        </div>
        <div className="ah-dialog__foot">
          <button ref={cancelRef} type="button" className="ah-btn ah-btn--ghost ah-btn--sm" onClick={onCancel} disabled={busy}>
            {canHide ? "Cancel" : "OK"}
          </button>
          {canHide ? (
            <button type="button" className={`ah-btn ah-btn--primary ah-btn--sm${busy ? " is-loading" : ""}`} disabled={busy} onClick={() => onHide(env)} ref={hideRef}>
              Hide {name}
            </button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

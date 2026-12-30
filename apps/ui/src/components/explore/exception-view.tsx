"use client";

import { type ReactNode, useMemo, useState } from "react";
import { codeTokens } from "@/lib/code-tokens";
import { type ExceptionBlock, type StackFormat, type StackFrame, exceptionTags, frameLocation, frameRows, newestFirst, openFrameKey, parseException } from "@/lib/stack-trace";
import { CopyAction } from "../copy-action";
import { CloseButton, Dialog } from "../dialog";
import { Tip } from "./tip";
import { Icon } from "../icons";
import "./exception-view.css";

/** One exception to show: its stored traceback (or message), and the log's exception attributes. */
export interface ExceptionInput {
  payload: string;
  attributes?: Record<string, string> | null;
}

/**
 * Every exception of a request or a span, one view each (the Exception tab of Explore's request
 * drawer, and a failed span's details).
 */
export function ExceptionList({ items }: { items: readonly ExceptionInput[] }) {
  return (
    <div className="xv-list">
      {items.map((x, i) => (
        <ExceptionView key={i} {...x} index={items.length > 1 ? `${i + 1}/${items.length}` : null} />
      ))}
    </div>
  );
}

/**
 * One exception, read top down: its type and message, a few tags the SDK sent (how it was caught,
 * whether it was handled), then its frames, newest first, as compact rows (Frames): the newest
 * frame of the app's own open on the source around the line that ran, its locals under it.
 * Chained causes follow folded. Only what the SDK sent is shown: without source context a frame
 * shows the line that ran alone.
 */
export function ExceptionView({ payload, attributes, index = null, aside, expandable = false }: ExceptionInput & { index?: string | null; aside?: ReactNode; /** Offers "Open larger": the same view in a wide dialog in the middle of the screen (for a narrow panel). */ expandable?: boolean }) {
  const [large, setLarge] = useState(false);
  const parsed = useMemo(() => parseException(payload), [payload]);
  const [raised, ...causes] = parsed.blocks;
  const type = attributes?.["exception.type"]?.trim() || raised?.type || "";
  const message = attributes?.["exception.message"]?.trim() || raised?.message || "";
  const tags = exceptionTags(attributes);
  return (
    <article className="xv" aria-label={`Exception${index ? ` ${index}` : ""}: ${type || "error"}`}>
      <header className="xv-head">
        {index ? <span className="xv-index">{index}</span> : null}
        <div className="xv-what">
          {type ? <code className="xv-type">{type}</code> : null}
          {message ? <p className="xv-msg">{message}</p> : null}
        </div>
        {aside}
        <CopyAction className="xv-icon" icon="copy" iconOnly label="Copy" ariaLabel="Copy the full exception" text={() => payload} disabled={!payload} />
        {expandable ? (
          <Tip label="Open larger">
            <button type="button" className="xv-icon" aria-label="Open the exception larger" onClick={() => setLarge(true)}>
              <svg viewBox="0 0 16 16" aria-hidden="true" className="xv-expand">
                <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" />
              </svg>
            </button>
          </Tip>
        ) : null}
      </header>
      {tags.length ? (
        <p className="xv-tags">
          {tags.map((t) => (
            <span key={t.key} className={`xv-tag${t.bad ? " is-bad" : ""}`}>
              <span className="xv-tag__k">{t.key}</span>
              <span className="xv-tag__v">{t.value}</span>
            </span>
          ))}
        </p>
      ) : null}
      {expandable && raised && parsed.format !== "raw" ? (
        // A narrow panel shows the gist; the whole exception opens larger.
        <Brief block={raised} format={parsed.format} causes={causes.length} onOpen={() => setLarge(true)} />
      ) : parsed.format === "raw" || !raised ? (
        payload && payload.trim() !== message ? <pre className="xv-raw">{payload}</pre> : null
      ) : (
        <Frames block={raised} format={parsed.format} />
      )}
      {expandable && raised && parsed.format !== "raw"
        ? null
        : causes.map((b, i) => (
            <Cause key={i} block={b} format={parsed.format} />
          ))}
      {large ? (
        // The same exception with room to read it: centred, wide, scrolling inside; Esc or a click outside closes it.
        <Dialog onClose={() => setLarge(false)} dismissable className="xv-dialog is-deep">
          <div className="xv-dialog__in">
            <div className="xv-dialog__bar">
              <span className="xv-dialog__title">Exception</span>
              <CloseButton onClick={() => setLarge(false)} />
            </div>
            <div className="xv-dialog__body">
              <ExceptionView payload={payload} attributes={attributes} aside={aside} />
            </div>
          </div>
        </Dialog>
      ) : null}
    </article>
  );
}

/** The gist for a narrow panel: where it was raised in the app's own code, that line on one line, and "Open full exception". */
function Brief({ block, format, causes, onOpen }: { block: ExceptionBlock; format: StackFormat; causes: number; onOpen: () => void }) {
  const newest = newestFirst(block.frames, format).filter((f) => !f.note);
  const f = newest.find((x) => x.inApp) ?? newest[0];
  const line = f?.context?.find((c) => c.current)?.code ?? f?.code?.split("\n")[0] ?? "";
  const more = newest.length - 1 + causes;
  return (
    <div className="xv-brief">
      {f ? (
        <p className="xv-brief__at" title={frameLocation(f)}>
          {shortFile(f)}
          {f.fn ? ` in ${f.fn}` : ""}
        </p>
      ) : null}
      {line ? (
        <p className="xv-brief__line">
          {f?.line !== null && f?.line !== undefined ? <span className="xv-brief__ln">{f.line}</span> : null}
          <code className="xv-brief__code" title={line.trim()}>
            {line.trim()}
          </code>
        </p>
      ) : null}
      <button type="button" className="xv-link xv-brief__open" onClick={onOpen}>
        Open full exception{more > 0 ? ` (${more} more ${more === 1 ? "frame" : "frames"})` : ""}
      </button>
    </div>
  );
}

/**
 * A block's frames, newest first, as compact rows: each frame of the app's own is a row; each run
 * of library frames between them is one row, "Called from" its first frame, the rest behind "Show
 * N more frames". A row opens to its code; only the newest frame of the app's own starts open.
 */
function Frames({ block, format }: { block: ExceptionBlock; format: StackFormat }) {
  const rows = useMemo(() => frameRows(newestFirst(block.frames, format)), [block, format]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    const first = openFrameKey(rows);
    return new Set(first ? [first] : []);
  });
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setOpen((o) => {
      const next = new Set(o);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  if (!rows.length) return null;
  return (
    <div className="xv-frames">
      {rows.map((r) => {
        if (r.kind === "frame") return <FrameRowView key={r.key} frame={r.frame} open={open.has(r.key)} onToggle={() => toggle(r.key)} />;
        const [lead, ...rest] = r.frames;
        const shown = unfolded.has(r.key);
        return (
          <div key={r.key} className="xv-lib">
            <FrameRowView
              frame={lead}
              open={open.has(`${r.key}-0`)}
              onToggle={() => toggle(`${r.key}-0`)}
              lead={rest.length ? "Called from" : undefined}
              more={
                rest.length ? (
                  <button
                    type="button"
                    className="xv-more"
                    aria-expanded={shown}
                    onClick={() =>
                      setUnfolded((u) => {
                        const next = new Set(u);
                        if (!next.delete(r.key)) next.add(r.key);
                        return next;
                      })
                    }
                  >
                    {shown ? "Hide" : `Show ${rest.length} more ${rest.length === 1 ? "frame" : "frames"}`}
                    <Icon name={shown ? "chevronUp" : "chevronDown"} />
                  </button>
                ) : undefined
              }
            />
            {shown
              ? rest.map((f, i) => <FrameRowView key={i} frame={f} open={open.has(`${r.key}-${i + 1}`)} onToggle={() => toggle(`${r.key}-${i + 1}`)} nested />)
              : null}
          </div>
        );
      })}
    </div>
  );
}

/** `flask/app.py:852`: the last parts of the path and the line. */
function shortFile(f: StackFrame, parts = 3): string {
  const file = f.file.split(/[\\/]/).slice(-parts).join("/") || f.file;
  return f.line !== null ? `${file}:${f.line}` : file;
}

/** A line of code with light colours (keywords, strings, numbers, comments). */
function Code({ text }: { text: string }) {
  return (
    <code className="xv-code__text">
      {codeTokens(text).map((t, j) =>
        t.kind === "plain" ? (
          t.text
        ) : (
          <span key={j} className={`xv-tok--${t.kind}`}>
            {t.text}
          </span>
        ),
      )}
    </code>
  );
}

/**
 * One frame as a row: where it is (`main.py:144 in flaky_checkout`), In app for the app's own, Copy
 * when open or hovered, and a chevron. Open, it shows the source around the line that ran (that line
 * marked by a quiet background) when the SDK sent it, else the line itself, then the frame's locals.
 */
function FrameRowView({ frame: f, open, onToggle, lead, more, nested = false }: { frame: StackFrame; open: boolean; onToggle: () => void; lead?: string; more?: ReactNode; nested?: boolean }) {
  const lines = f.context?.length ? f.context : f.code ? f.code.split("\n").map((code, i) => ({ line: f.line !== null ? f.line + i : 0, code, current: i === 0 })) : [];
  const canOpen = lines.length > 0 || Boolean(f.locals?.length);
  return (
    <section className={`xv-frame${f.inApp ? " is-app" : ""}${open ? " is-open" : ""}${nested ? " is-nested" : ""}`} aria-label={frameLocation(f)}>
      <div className="xv-frame__head">
        <button type="button" className="xv-frame__toggle" aria-expanded={canOpen ? open : undefined} disabled={!canOpen} onClick={onToggle} title={frameLocation(f)}>
          {lead ? <span className="xv-frame__lead">{lead}: </span> : null}
          <span className="xv-frame__file">{shortFile(f)}</span>
          {f.fn ? (
            <>
              <span className="xv-frame__in"> in </span>
              <span className="xv-frame__fn">{f.fn}</span>
            </>
          ) : null}
        </button>
        {more}
        {f.inApp ? <span className="xv-pill">In app</span> : null}
        <CopyAction className="xv-icon xv-frame__copy" icon="copy" iconOnly label="Copy" ariaLabel={`Copy ${frameLocation(f)}`} text={() => [frameLocation(f), ...lines.map((l) => l.code)].filter(Boolean).join("\n")} />
        {/* The "Called from" row has its own toggle (Show N more frames); its place still opens the frame. */}
        {canOpen && !more ? (
          <button type="button" className="xv-icon xv-frame__chev" aria-label={open ? "Close frame" : "Open frame"} aria-expanded={open} onClick={onToggle}>
            <Icon name={open ? "chevronUp" : "chevronDown"} />
          </button>
        ) : null}
      </div>
      {open && lines.length ? (
        <div className="xv-code" role="group" aria-label="Code">
          {lines.map((l) => (
            <div key={l.line + l.code} className={`xv-code__row${l.current ? " is-current" : ""}`}>
              <span className="xv-code__ln">{l.line || ""}</span>
              <Code text={l.code} />
            </div>
          ))}
        </div>
      ) : null}
      {open && f.locals?.length ? <Locals pairs={f.locals} /> : null}
    </section>
  );
}

/** A frame's locals: name and value; a long value shows its start and opens in place. */
function Locals({ pairs }: { pairs: readonly [string, string][] }) {
  return (
    <dl className="xv-locals" aria-label="Local variables">
      {pairs.map(([k, v]) => (
        <div key={k} className="xv-locals__row">
          <dt>{k}</dt>
          <dd>
            <LocalValue value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

const LONG_VALUE = 120;

function LocalValue({ value }: { value: string }) {
  const [all, setAll] = useState(false);
  if (value.length <= LONG_VALUE) return <>{value}</>;
  return (
    <>
      {all ? value : `${value.slice(0, LONG_VALUE)}…`}{" "}
      <button type="button" className="xv-link" onClick={() => setAll((v) => !v)}>
        {all ? "less" : "more"}
      </button>
    </>
  );
}

/** A chained exception (caused by, while handling), folded to one line until opened. */
function Cause({ block, format }: { block: ExceptionBlock; format: StackFormat }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="xv-cause">
      <button type="button" className="xv-cause__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} />
        <span className="xv-cause__label">{block.label}</span>
        <code className="xv-type">{block.type}</code>
        {block.message ? <span className="xv-cause__msg">{block.message}</span> : null}
      </button>
      {open ? <Frames block={block} format={format} /> : null}
    </section>
  );
}

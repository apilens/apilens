"use client";

import { type ReactNode, useMemo, useState } from "react";
import { codeTokens } from "@/lib/code-tokens";
import { type ExceptionBlock, type StackFormat, type StackFrame, exceptionTags, frameLocation, newestFirst, parseException } from "@/lib/stack-trace";
import { CopyAction } from "../copy-action";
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
 * whether it was handled), then the app's own frames, latest call first, each with where it is,
 * the code that ran (the raising line marked, keywords and strings coloured), and its local
 * variables when the SDK captured them. The library frames between fold under "Show N more
 * frames"; chained causes follow folded. Only what the traceback holds is shown: a Python
 * traceback carries the failing statement, not the lines around it.
 */
export function ExceptionView({ payload, attributes, index = null, aside }: ExceptionInput & { index?: string | null; aside?: ReactNode }) {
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
      {parsed.format === "raw" || !raised ? (
        payload && payload.trim() !== message ? <pre className="xv-raw">{payload}</pre> : null
      ) : (
        <Frames block={raised} format={parsed.format} />
      )}
      {causes.map((b, i) => (
        <Cause key={i} block={b} format={parsed.format} />
      ))}
    </article>
  );
}

/** A block's frames: the app's own, latest first, the library frames folded between them. */
function Frames({ block, format }: { block: ExceptionBlock; format: StackFormat }) {
  const [all, setAll] = useState(false);
  const latest = newestFirst(block.frames, format).filter((f) => !f.note);
  const own = latest.filter((f) => f.inApp);
  // With no frame of the app's own, the one that raised it stands in.
  const shown = all ? latest : own.length ? own : latest.slice(0, 1);
  const hidden = latest.length - shown.length;
  // The frame that called the oldest one shown: where the app's code was entered from.
  const last = shown[shown.length - 1];
  const caller = !all && last ? latest[latest.indexOf(last) + 1] : undefined;
  if (!latest.length) return null;
  return (
    <div className="xv-frames">
      {shown.map((f, i) => (
        <FrameCard key={i} frame={f} />
      ))}
      {hidden > 0 || all ? (
        <p className="xv-foot">
          {caller ? (
            <span className="xv-foot__from" title={frameLocation(caller)}>
              Called from: <span className="xv-foot__at">{shortLocation(caller)}</span>
            </span>
          ) : (
            <span />
          )}
          <button type="button" className="xv-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? "Show only the app's frames" : `Show ${hidden} more ${hidden === 1 ? "frame" : "frames"}`}
            <Icon name={all ? "chevronUp" : "chevronDown"} />
          </button>
        </p>
      ) : null}
    </div>
  );
}

/** `flask/app.py:852 in dispatch_request`: the last two parts of the path. */
function shortLocation(f: StackFrame): string {
  const file = f.file.split(/[\\/]/).slice(-2).join("/");
  const at = f.line !== null ? `${file}:${f.line}` : file;
  return f.fn ? `${at} in ${f.fn}` : at;
}

/** One frame: where it is (with In app), its code with line numbers, the raising line marked, then its locals. */
function FrameCard({ frame: f }: { frame: StackFrame }) {
  const rows = f.code ? f.code.split("\n") : [];
  const file = f.file.split(/[\\/]/).slice(-3).join("/") || f.file;
  return (
    <section className={`xv-frame${f.inApp ? " is-app" : ""}`} aria-label={frameLocation(f)}>
      <header className="xv-frame__head">
        <p className="xv-frame__at" title={frameLocation(f)}>
          <span className="xv-frame__file">{f.line !== null ? `${file}:${f.line}` : file}</span>
          {f.fn ? (
            <>
              <span className="xv-frame__in"> in </span>
              <span className="xv-frame__fn">{f.fn}</span>
            </>
          ) : null}
        </p>
        {f.inApp ? <span className="xv-pill">In app</span> : null}
        <CopyAction className="xv-icon" icon="copy" iconOnly label="Copy" ariaLabel={`Copy ${frameLocation(f)}`} text={() => [frameLocation(f), f.code].filter(Boolean).join("\n")} />
      </header>
      {rows.length ? (
        <div className="xv-code" role="group" aria-label="Code">
          {rows.map((text, i) => (
            <div key={i} className="xv-code__row">
              <span className="xv-code__ln">{f.line !== null ? f.line + i : ""}</span>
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
            </div>
          ))}
        </div>
      ) : null}
      {f.locals?.length ? (
        <dl className="xv-locals" aria-label="Local variables">
          {f.locals.map(([k, v]) => (
            <div key={k} className="xv-locals__row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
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

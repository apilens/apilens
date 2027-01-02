"use client";

import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { exportFileName } from "@/lib/explore-detail";
import type { TraceRow } from "@/lib/identity";
import { type TracesQuery, askRoute, tracesApi, tracesCsv, tracesJson } from "@/lib/traces";
import type { TraceListAnswer } from "@/lib/traces-read";
import { ColumnsToggleMenu } from "../explore/columns-toggle-menu";
import { download } from "../explore/export-dialog";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { TRACE_COLUMNS, type TraceColumn } from "./trace-table";

/** How many of the newest traces an export can read (pages of the list, 50 each). */
const EXPORT_LIMITS = [100, 500, 1000] as const;

/** Columns for the trace table (ColumnsToggleMenu): Time and Trace always show. */
export function TraceColumnsMenu({ hidden, onHidden }: { hidden: readonly TraceColumn[]; onHidden: (next: TraceColumn[]) => void }) {
  return (
    <ColumnsToggleMenu
      fixed={[
        { id: "time", label: "Time" },
        { id: "trace", label: "Trace" },
      ]}
      columns={TRACE_COLUMNS}
      hidden={hidden}
      onHidden={onHidden}
    />
  );
}

/** The newest `limit` traces of the page's filters, read page by page from the list's route handler. */
async function readTraces(project: string, q: TracesQuery, limit: number, signal: AbortSignal): Promise<TraceRow[]> {
  const out: TraceRow[] = [];
  let cursor = "";
  do {
    const stop = new AbortController();
    signal.addEventListener("abort", () => stop.abort(), { once: true });
    const page = await askRoute<TraceListAnswer>(tracesApi(project, { ...q, sort: "latest" }, "", cursor), stop.signal);
    if (page === undefined) return out;
    if (page === null) throw new Error("read failed");
    out.push(...page.traces);
    cursor = page.next_cursor ?? "";
  } while (cursor && out.length < limit);
  return out.slice(0, limit);
}

/**
 * Export, Explore's (export-dialog.tsx): "Download as CSV" or "as JSON", then how many of the newest
 * traces (100 to 1,000) of every current filter and the range. The file is written in the browser.
 */
export function TraceExportMenu({ project, query: q, rangeLabel }: { project: string; query: TracesQuery; rangeLabel: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const ctl = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<"csv" | "json" | null>(null);
  const [limit, setLimit] = useState<number>(500);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const close = () => {
    ctl.current?.abort();
    setOpen(false);
    setFormat(null);
  };

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      const pop = document.getElementById(`${id}-pop`);
      (format ? pop?.querySelector<HTMLElement>("select") : pop?.querySelector<HTMLElement>("[role=menuitem]"))?.focus();
    }, 0);
    return () => clearTimeout(t);
  }, [open, format, id]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!format) return;
    setBusy(true);
    setErr(null);
    ctl.current = new AbortController();
    try {
      const rows = await readTraces(project, q, limit, ctl.current.signal);
      const name = exportFileName(project, q.from && q.to ? rangeLabel : q.range, Date.now(), format, "traces");
      download(format === "csv" ? tracesCsv(rows) : tracesJson(rows), name, format === "csv" ? "text/csv" : "application/json");
      close();
    } catch (x) {
      if ((x as Error).name !== "AbortError") setErr("We couldn’t read the traces just now. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  };

  return (
    <>
      <Tip label="Download">
        <button
          ref={trigger}
          type="button"
          className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn"
          aria-haspopup="menu"
          aria-label="Export traces"
          aria-expanded={open}
          onClick={() => {
            setErr(null);
            setFormat(null);
            setOpen((o) => !o);
          }}
        >
          <Icon name="download" />
          Export
        </button>
      </Tip>
      <PopMenu
        open={open}
        onClose={close}
        triggerRef={trigger}
        label={format ? `Download traces as ${format.toUpperCase()}` : "Export traces"}
        role={format ? "dialog" : "menu"}
        id={`${id}-pop`}
        align="end"
        width={format ? 280 : 176}
        className="exe-pop"
      >
        {format === null ? (
          <div ref={menu} className="exe-menu" onKeyDown={onMenuKey}>
            {(["csv", "json"] as const).map((f) => (
              <button key={f} type="button" role="menuitem" className="exe-item" onClick={() => setFormat(f)}>
                <Icon name="download" />
                Download as {f.toUpperCase()}
              </button>
            ))}
          </div>
        ) : (
          <form className="exe-form" onSubmit={submit} noValidate>
            <div className="exe-head">
              <p className="exe-title">Download traces as {format.toUpperCase()}</p>
              <p className="ex-hint">{rangeLabel}, with the page’s filters. Span details are not exported.</p>
            </div>
            <label className="exe-field" htmlFor={`${id}-limit`}>
              <span>Traces, newest first</span>
              <select id={`${id}-limit`} className="ah-field" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
                {EXPORT_LIMITS.map((n) => (
                  <option key={n} value={n}>
                    {n.toLocaleString("en-US")}
                  </option>
                ))}
              </select>
            </label>
            {err ? (
              <p className="ex-error" role="alert">
                {err}
              </p>
            ) : null}
            <div className="exe-actions">
              <button type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" onClick={() => setFormat(null)} disabled={busy}>
                Back
              </button>
              <button type="submit" className="ah-btn ah-btn--primary ah-btn--sm ex-tbtn" disabled={busy}>
                {busy ? "Exporting…" : "Export"}
              </button>
            </div>
          </form>
        )}
      </PopMenu>
    </>
  );
}

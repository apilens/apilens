"use client";

import { type KeyboardEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import type { EndpointTraffic, NamedApp } from "@/lib/identity";
import { appName, endpointExportRows, endpointsCsv } from "@/lib/traffic";
import { download } from "../explore/export-dialog";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";

/**
 * Traffic's Export, Explore's button (Download, ⇧E) over the endpoints table: every row the page
 * lists under its filters, in the table's order, as CSV or JSON. The rows are already on the page,
 * so the file is written here without another read.
 */
export function TrafficExport({ project, endpoints, apps, range, triggerRef }: { project: string; endpoints: readonly EndpointTraffic[]; apps: NamedApp[] | null; range: string; triggerRef?: RefObject<HTMLButtonElement | null> }) {
  const id = useId();
  const own = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? own;
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);

  // ⇧E opens it, as in Explore; not while typing.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === "E") {
        e.preventDefault();
        setOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (open) setTimeout(() => menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus(), 0);
  }, [open]);

  const save = (format: "csv" | "json") => {
    const rows = endpointExportRows(endpoints, (a) => appName(apps, a));
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const name = `${project}-endpoints-${range.replace(/\s+/g, "-").toLowerCase()}-${stamp}.${format}`;
    download(format === "csv" ? endpointsCsv(rows) : `${JSON.stringify(rows, null, 2)}\n`, name, format === "csv" ? "text/csv" : "application/json");
    setOpen(false);
  };
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  };
  const n = endpoints.length;

  return (
    <>
      <Tip label="Download" keys={["⇧", "E"]}>
        <button ref={trigger} type="button" className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn" aria-haspopup="menu" aria-label="Export endpoints" aria-keyshortcuts="Shift+E" aria-expanded={open} disabled={n === 0} onClick={() => setOpen((o) => !o)}>
          <Icon name="download" />
          Export
        </button>
      </Tip>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="Export endpoints" align="end" width={240} className="exv" id={`${id}-pop`}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: ↑/↓ move between the menu's items, as Explore's Export. */}
        <div ref={menu} onKeyDown={onMenuKey}>
          <p className="menu-label">
            {n.toLocaleString("en-US")} {n === 1 ? "endpoint" : "endpoints"} · {range}
          </p>
          <button type="button" role="menuitem" className="cp-sitem exv-item" onClick={() => save("csv")}>
            <Icon name="download" />
            <span className="exv-item__name">Download CSV</span>
          </button>
          <button type="button" role="menuitem" className="cp-sitem exv-item" onClick={() => save("json")}>
            <Icon name="download" />
            <span className="exv-item__name">Download JSON</span>
          </button>
        </div>
      </PopMenu>
    </>
  );
}

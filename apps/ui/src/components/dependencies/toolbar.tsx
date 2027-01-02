"use client";

import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { dependenciesCsv, dependenciesJson } from "@/lib/dependencies";
import { exportFileName } from "@/lib/explore-detail";
import type { DependencyRow } from "@/lib/identity";
import { ColumnsToggleMenu } from "../explore/columns-toggle-menu";
import { download } from "../explore/export-dialog";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { PopMenu } from "../pop-menu";
import { DEPENDENCY_COLUMNS, type DependencyColumn } from "./dependency-table";

/** Columns for the dependency table (ColumnsToggleMenu): Dependency always shows. */
export function DependencyColumnsMenu({ hidden, onHidden }: { hidden: readonly DependencyColumn[]; onHidden: (next: DependencyColumn[]) => void }) {
  return <ColumnsToggleMenu fixed={[{ id: "dependency", label: "Dependency" }]} columns={DEPENDENCY_COLUMNS} hidden={hidden} onHidden={onHidden} />;
}

/**
 * Export: "Download as CSV" or "as JSON" of the rows the table shows, with every current filter and
 * the range. They are all read already (at most 200), so the file is written at once in the browser.
 * `rows` null while they load, when there is nothing to export yet.
 */
export function DependencyExportMenu({ project, rows, range }: { project: string; rows: readonly DependencyRow[] | null; range: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const none = !rows || rows.length === 0;

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus(), 0);
    return () => clearTimeout(t);
  }, [open]);

  const save = (format: "csv" | "json") => {
    if (!rows) return;
    download(format === "csv" ? dependenciesCsv(rows) : dependenciesJson(rows), exportFileName(project, range, Date.now(), format, "dependencies"), format === "csv" ? "text/csv" : "application/json");
    setOpen(false);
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
      <Tip label={none ? "Nothing to export yet" : "Download the dependencies shown"}>
        <button
          ref={trigger}
          type="button"
          className="ah-btn ah-btn--secondary ah-btn--sm ex-tbtn"
          aria-haspopup="menu"
          aria-label="Export dependencies"
          aria-expanded={open}
          disabled={none}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="download" />
          Export
        </button>
      </Tip>
      <PopMenu open={open} onClose={() => setOpen(false)} triggerRef={trigger} label="Export dependencies" role="menu" id={`${id}-pop`} align="end" width={176} className="exe-pop">
        <div ref={menu} className="exe-menu" onKeyDown={onMenuKey}>
          {(["csv", "json"] as const).map((f) => (
            <button key={f} type="button" role="menuitem" className="exe-item" onClick={() => save(f)}>
              <Icon name="download" />
              Download as {f.toUpperCase()}
            </button>
          ))}
        </div>
      </PopMenu>
    </>
  );
}

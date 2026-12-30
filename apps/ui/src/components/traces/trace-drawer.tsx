"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { traceHref } from "@/lib/routes";
import type { TraceLinkState } from "@/lib/trace";
import type { OpenTrace } from "@/lib/trace-drawer";
import { DrawerSheet } from "../explore/drawer-sheet";
import { Tip } from "../explore/tip";
import { Icon } from "../icons";
import { type TraceFirst, type TraceInDrawer, TracePage } from "../trace/trace-page";
import "./trace-drawer.css";

/** Numbers the drawer's reads, as the server numbers its answers. */
let opened = 0;

/**
 * The trace a row of the Traces list opens, in Explore's drawer over the list: the trace page's
 * header (no breadcrumb, with Open full page and Close) and waterfall, then Explore's footer with
 * previous / next. The page reads it in the browser: nothing was read for it on arrival.
 */
export function TraceDrawer({
  project,
  open,
  canPrev,
  canNext,
  onMove,
  onGo,
  onClose,
  onDismiss,
}: {
  project: string;
  open: OpenTrace;
  canPrev: boolean;
  canNext: boolean;
  onMove: (delta: number) => void;
  /** Shows the open trace at another span, or as a whole, in place. */
  onGo: (link: TraceLinkState) => void;
  /** Close and Esc. */
  onClose: () => void;
  /** A click outside the drawer. */
  onDismiss: () => void;
}) {
  return (
    <DrawerSheet label="Trace details" rows=".trx-table tbody tr" className="trd-sheet" onClose={onDismiss}>
      <section className="exd trd" aria-label="Trace details">
        <Body key={open.traceId} project={project} open={open} onGo={onGo} onClose={onClose} />
        <footer className="exd-foot">
          <span className="exd-keys">j k to move · Esc to close</span>
          <Tip label="Previous trace" keys={["K"]}>
            <button type="button" className="exd-nav" aria-label="Previous trace" aria-keyshortcuts="K" disabled={!canPrev} onClick={() => onMove(-1)}>
              <Icon name="chevronUp" />
            </button>
          </Tip>
          <Tip label="Next trace" keys={["J"]}>
            <button type="button" className="exd-nav" aria-label="Next trace" aria-keyshortcuts="J" disabled={!canNext} onClick={() => onMove(1)}>
              <Icon name="chevronDown" />
            </button>
          </Tip>
        </footer>
      </section>
    </DrawerSheet>
  );
}

function Body({ project, open, onGo, onClose }: { project: string; open: OpenTrace; onGo: (link: TraceLinkState) => void; onClose: () => void }) {
  // One trace, read from its start time when the drawer opened; undefined: the browser reads the summary.
  const [first] = useState<TraceFirst>(() => ({ id: `drawer-${++opened}`, start: open.start, summary: Promise.resolve(undefined) }));
  const full = traceHref(project, open.traceId, { start: open.start, span: open.span });
  const drawer = useMemo<TraceInDrawer>(
    () => ({
      go: onGo,
      onClose,
      actions: (
        <>
          <Tip label="Open this trace on its own page">
            <Link className="ah-btn ah-btn--secondary ah-btn--sm" href={full} prefetch={false}>
              Open full page
            </Link>
          </Tip>
          <Tip label="Close" keys={["Esc"]}>
            <button type="button" className="ah-x" aria-label="Close trace details" aria-keyshortcuts="Escape" onClick={onClose}>
              <Icon name="x" />
            </button>
          </Tip>
        </>
      ),
    }),
    [full, onGo, onClose],
  );
  return <TracePage project={project} traceId={open.traceId} first={first} drawer={drawer} />;
}

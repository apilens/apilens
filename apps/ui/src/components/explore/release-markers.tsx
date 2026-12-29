"use client";

import { useEffect, useRef, useState } from "react";
import { copyText } from "@/lib/clipboard";
import { formatInstant } from "@/lib/explore-timeline";
import { type MarkerGroup, type ReleaseMarker, chipLabel, chipLeft, groupMarkers, placeMarkers } from "@/lib/release-markers";
import { useTimeZone } from "@/lib/time-zone-context";
import { GitHubMark } from "./github";

/**
 * The releases first seen in the chart's window, over its plot: a thin line at each release's
 * deploy (or first request) and a chip on top with its version, GitHub's mark first when the
 * project's repository is on GitHub. Markers too close to label apart share one "3 releases"
 * chip, which lists them. A chip's menu shows the release's requests, opens it on GitHub and
 * copies the version; hovering it gives the exact time. The lines take no pointer, so dragging
 * across the plot still zooms.
 */
export function ReleaseMarkers({
  markers,
  start,
  end,
  width,
  github,
  githubUrl,
  onShow,
  onPointerOver,
}: {
  markers: readonly ReleaseMarker[];
  /** The plot's window, in ms: its first bucket's start and its last bucket's end. */
  start: number;
  end: number;
  width: number;
  /** Whether the project's repository is on GitHub (the chips then show GitHub's mark). */
  github: boolean;
  githubUrl: (release: string) => string | null;
  /** "Show requests from …": filters the log to that release. */
  onShow: (release: string) => void;
  /** The pointer reached a chip or the menu: the chart hides its bar tooltip. */
  onPointerOver?: () => void;
}) {
  const tz = useTimeZone();
  const placed = placeMarkers(markers, start, end, width);
  const groups = groupMarkers(placed);
  const [open, setOpen] = useState<{ group: number; release: string | null } | null>(null);
  const [said, setSaid] = useState("");
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Element | null;
      if (menu.current?.contains(t) || t?.closest?.(".relm-chip")) return;
      setOpen(null);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    menu.current?.querySelector<HTMLElement>("button, a")?.focus();
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  if (!groups.length) return null;

  const when = (m: ReleaseMarker) =>
    m.deployed_at
      ? `deployed ${formatInstant(m.deployed_at, { tz, seconds: true, withDay: true })}, first request ${formatInstant(m.first_seen, { tz, seconds: true, withDay: true })}`
      : `first seen ${formatInstant(m.first_seen, { tz, seconds: true, withDay: true })}`;
  const title = (g: MarkerGroup) => g.markers.map((p) => `${p.marker.release} · ${when(p.marker)}`).join("\n");
  const openGroup = open ? groups[open.group] : null;
  const release = openGroup ? (open?.release ?? (openGroup.markers.length === 1 ? openGroup.markers[0].marker.release : null)) : null;
  const picked = release ? openGroup?.markers.find((p) => p.marker.release === release)?.marker : null;
  const ghUrl = picked ? githubUrl(picked.release) : null;

  return (
    <div className="relm" onKeyDown={(e) => e.stopPropagation()}>
      {placed.map((p) => (
        <span key={`l-${p.marker.release}`} className="relm-line" style={{ left: p.x }} aria-hidden="true" />
      ))}
      {groups.map((g, i) => (
        <button
          key={`c-${g.markers[0].marker.release}`}
          type="button"
          className={`relm-chip${g.markers.length > 1 ? " is-many" : ""}`}
          style={{ left: chipLeft(g.x, width) }}
          title={title(g)}
          aria-haspopup="menu"
          aria-expanded={open?.group === i}
          aria-label={g.markers.length === 1 ? `Release ${chipLabel(g)}, ${when(g.markers[0].marker)}` : `${chipLabel(g)}: ${g.markers.map((p) => p.marker.release).join(", ")}`}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => {
            e.stopPropagation();
            onPointerOver?.();
          }}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((o) => (o?.group === i ? null : { group: i, release: null }));
          }}
        >
          {github && g.markers.length === 1 ? <GitHubMark /> : null}
          <span className="relm-chip__v">{chipLabel(g)}</span>
        </button>
      ))}
      {openGroup ? (
        <div
          ref={menu}
          className="ah-pop exc-menu relm-menu"
          role="menu"
          aria-label={picked ? `Release ${picked.release}` : chipLabel(openGroup)}
          style={{ left: Math.max(0, Math.min(chipLeft(openGroup.x, width), width - 232)) }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => {
            e.stopPropagation();
            onPointerOver?.();
          }}
        >
          {picked ? (
            <>
              <p className="relm-menu__label" title={when(picked)}>
                {github ? <GitHubMark /> : null}
                <span className="relm-menu__v">{picked.release}</span>
                <span className="relm-menu__when">{when(picked)}</span>
              </p>
              <hr />
              <button
                type="button"
                role="menuitem"
                className="exc-menu__item"
                onClick={() => {
                  setOpen(null);
                  onShow(picked.release);
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M14 2H2l4.8 5.7V12l2.4 1.2V7.7L14 2z" />
                </svg>
                Show requests from {picked.release}
              </button>
              {ghUrl ? (
                <a role="menuitem" className="exc-menu__item" href={ghUrl} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(null)}>
                  <GitHubMark />
                  Open release on GitHub
                </a>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="exc-menu__item"
                onClick={() => {
                  const done = copyText(picked.release);
                  setOpen(null);
                  done.then((ok) => setSaid(ok ? `Copied ${picked.release}.` : "Couldn’t copy. Your browser blocked the clipboard."));
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M5.5 5.5h7v7h-7zM10.5 5.5v-2h-7v7h2" />
                </svg>
                Copy version
              </button>
            </>
          ) : (
            <>
              <p className="exc-menu__label">{chipLabel(openGroup)}</p>
              <hr />
              {openGroup.markers.map((p) => (
                <button
                  key={p.marker.release}
                  type="button"
                  role="menuitem"
                  className="exc-menu__item relm-menu__pick"
                  title={when(p.marker)}
                  onClick={() => setOpen({ group: open?.group ?? 0, release: p.marker.release })}
                >
                  {github ? <GitHubMark /> : null}
                  <span className="relm-menu__v">{p.marker.release}</span>
                  <span className="relm-menu__when">{formatInstant(p.marker.at, { tz, withDay: true })}</span>
                </button>
              ))}
            </>
          )}
        </div>
      ) : null}
      <span className="ex-sr" role="status">
        {said}
      </span>
    </div>
  );
}

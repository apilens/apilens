// Release markers on Explore's status chart: where each release first seen in the window goes on
// the plot, and which ones sit too close to label apart (they share one "3 releases" chip). Pure;
// unit-tested in release-markers.test.ts.

/** One release of `GET /requests/releases`. */
export interface ReleaseMarker {
  release: string;
  /** The commit its first request reported; empty when none. */
  commit: string;
  /** When it served its first request under the filters. */
  first_seen: string;
  /** Its earliest deploy reported inside the window, when there was one. */
  deployed_at?: string;
  /** Where the marker goes: the deploy when there is one, else the first request. */
  at: string;
}

/** A marker on the plot: its x (px from the plot's left) and its release. */
export interface PlacedMarker {
  x: number;
  marker: ReleaseMarker;
}

/** A chip over the plot: the markers it labels (one, or several close together) and its x. */
export interface MarkerGroup {
  x: number;
  markers: PlacedMarker[];
}

/** The widest a chip may be before the next one has to join it, in px (a mono version and the mark). */
export const CHIP_GAP_PX = 84;

/**
 * Each marker's x on a plot `width` px wide showing [start, end) (ms), oldest first; markers outside
 * the window or with an unreadable time are left out.
 */
export function placeMarkers(markers: readonly ReleaseMarker[], start: number, end: number, width: number): PlacedMarker[] {
  if (!(end > start) || !(width > 0)) return [];
  const out: PlacedMarker[] = [];
  for (const m of markers) {
    const t = Date.parse(m.at);
    if (Number.isNaN(t) || t < start || t >= end) continue;
    out.push({ x: ((t - start) / (end - start)) * width, marker: m });
  }
  return out.sort((a, b) => a.x - b.x || a.marker.release.localeCompare(b.marker.release));
}

/**
 * The chips of placed markers: a marker closer than `gap` px to the first of the chip before it
 * joins that chip, so labels never overlap. A chip sits at its first marker.
 */
export function groupMarkers(placed: readonly PlacedMarker[], gap = CHIP_GAP_PX): MarkerGroup[] {
  const out: MarkerGroup[] = [];
  for (const p of [...placed].sort((a, b) => a.x - b.x)) {
    const last = out[out.length - 1];
    if (last && p.x - last.x < gap) last.markers.push(p);
    else out.push({ x: p.x, markers: [p] });
  }
  return out;
}

/** What a chip says: the version, or `3 releases`. */
export const chipLabel = (g: MarkerGroup) => (g.markers.length === 1 ? g.markers[0].marker.release : `${g.markers.length} releases`);

/** A chip's left edge, kept inside the plot: at its marker, or pulled in from the right edge. */
export const chipLeft = (x: number, width: number, chipW = CHIP_GAP_PX) => Math.max(0, Math.min(x, width - chipW));

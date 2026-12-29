// Explore's table columns (#1052): their default order and widths, which ones the viewer turned
// on or off and in what order (remembered in this browser), the ones that hide themselves when the
// loaded rows leave them empty, and the ones narrow tables drop. Pure helpers, unit-tested in
// explore-columns.test.ts.
import type { RequestRow } from "./identity";

export type ColumnId = "time" | "status" | "method" | "path" | "app" | "release" | "commit" | "env" | "latency" | "consumer" | "size" | "db_ms" | "http_ms";

export interface ColumnDef {
  id: ColumnId;
  label: string;
  /** Its CSS grid track. */
  width: string;
  align?: "end";
}

/** Every column in the default order, at the Figma's widths (5.1 Final · Explore, Log row 54:293; 12px gaps between). Path takes the rest. */
export const COLUMNS: readonly ColumnDef[] = [
  { id: "time", label: "Time", width: "150px" },
  { id: "status", label: "Status", width: "64px" },
  { id: "method", label: "Method", width: "64px" },
  { id: "path", label: "Endpoint", width: "minmax(140px, 1fr)" },
  { id: "app", label: "App", width: "120px" },
  // Figma 731:2488: Release after App, 96px mono; Commit next to it, off until turned on.
  { id: "release", label: "Release", width: "96px" },
  { id: "commit", label: "Commit", width: "96px" },
  { id: "env", label: "Env", width: "96px" },
  { id: "latency", label: "Latency", width: "80px", align: "end" },
  { id: "consumer", label: "Consumer", width: "140px" },
  { id: "size", label: "Size", width: "72px", align: "end" },
  { id: "db_ms", label: "DB time", width: "90px", align: "end" },
  { id: "http_ms", label: "Outbound time", width: "120px", align: "end" },
];

/** The columns that are off until the viewer turns them on: the commit, and a request's database and outbound HTTP time (its dependency summary). */
export const OPT_IN: ReadonlySet<ColumnId> = new Set<ColumnId>(["commit", "db_ms", "http_ms"]);

export const columnDef = (id: ColumnId): ColumnDef => COLUMNS.find((c) => c.id === id) ?? COLUMNS[0];
const isColumn = (v: unknown): v is ColumnId => COLUMNS.some((c) => c.id === v);

/** How tall the table's rows are: compact 32px, comfortable 40px (the Columns menu's Density). */
export type Density = "compact" | "comfortable";

/** The row height of a density, in px. */
export const densityRowH = (d: Density | undefined) => (d === "comfortable" ? 40 : 32);

/** The viewer's choices: the order, the columns turned on (true) or off (false) by hand, and the density. */
export interface ColumnPrefs {
  order: ColumnId[];
  shown: Partial<Record<ColumnId, boolean>>;
  density: Density;
}

export const DEFAULT_PREFS: ColumnPrefs = { order: COLUMNS.map((c) => c.id), shown: {}, density: "compact" };

/**
 * A remembered value as prefs: unknown columns dropped, missing ones (columns added since it was
 * stored, like Release and Commit) put back at their default place, right after the column they
 * follow by default, or first.
 */
export function readPrefs(v: unknown): ColumnPrefs {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const order = Array.isArray(o.order) ? [...new Set(o.order.filter(isColumn))] : [];
  COLUMNS.forEach((c, i) => {
    if (order.includes(c.id)) return;
    const after = i > 0 ? order.indexOf(COLUMNS[i - 1].id) : -1;
    order.splice(after + 1, 0, c.id);
  });
  const shown: Partial<Record<ColumnId, boolean>> = {};
  if (typeof o.shown === "object" && o.shown !== null) {
    for (const [k, val] of Object.entries(o.shown)) if (isColumn(k) && typeof val === "boolean") shown[k] = val;
  }
  // Prefs stored before Density existed read as compact.
  const density: Density = o.density === "comfortable" ? "comfortable" : "compact";
  return { order, shown, density };
}

export const isPrefs = (v: unknown): v is ColumnPrefs => typeof v === "object" && v !== null && Array.isArray((v as ColumnPrefs).order);

/**
 * The columns that hide themselves for these rows (until turned on by hand): App and Env when the
 * loaded rows show at most one app or environment, Consumer and Release when no row has one.
 */
export function autoHidden(rows: readonly (Pick<RequestRow, "app_id" | "environment" | "consumer_id" | "consumer_name"> & Partial<Pick<RequestRow, "release">>)[]): Set<ColumnId> {
  const out = new Set<ColumnId>();
  if (rows.length === 0) return out;
  const distinct = (f: (r: (typeof rows)[number]) => string | undefined) => new Set(rows.map(f).filter((v) => v)).size;
  if (distinct((r) => r.app_id) <= 1) out.add("app");
  if (distinct((r) => r.environment) <= 1) out.add("env");
  if (distinct((r) => (r.consumer_id || r.consumer_name || "").trim()) === 0) out.add("consumer");
  if (distinct((r) => (r.release ?? "").trim()) === 0) out.add("release");
  return out;
}

/** Whether a column is on: as the viewer set it, else on unless it hides itself or is one the viewer has to turn on. */
export const isShown = (prefs: ColumnPrefs, auto: ReadonlySet<ColumnId>, id: ColumnId) => prefs.shown[id] ?? (!auto.has(id) && !OPT_IN.has(id));

/** The columns narrow tables drop: App, Release, Commit, Env, Size, DB time and Outbound time under 860px, Method too under 640px. */
export function droppedAt(width: number): Set<ColumnId> {
  const out = new Set<ColumnId>();
  if (width > 0 && width < 860) for (const id of ["app", "release", "commit", "env", "size", "db_ms", "http_ms"] as const) out.add(id);
  if (width > 0 && width < 640) out.add("method");
  return out;
}

/** The columns the table draws, in order. Path and Time always stay. */
export function visibleColumns(prefs: ColumnPrefs, auto: ReadonlySet<ColumnId>, width: number): ColumnId[] {
  const dropped = droppedAt(width);
  return prefs.order.filter((id) => id === "path" || id === "time" || (isShown(prefs, auto, id) && !dropped.has(id)));
}

/** The grid tracks of a row: the 28px status dot, then each column. */
export const gridTemplate = (cols: readonly ColumnId[]) => ["28px", ...cols.map((id) => columnDef(id).width)].join(" ");

/** `order` with `id` moved to `to` (an index, clamped). */
export function moveColumn(order: readonly ColumnId[], id: ColumnId, to: number): ColumnId[] {
  const rest = order.filter((c) => c !== id);
  const at = Math.max(0, Math.min(rest.length, to));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

import { describe, expect, it } from "vitest";
import type { LightSpan } from "./identity";
import { GROUP_MIN, type TreeRow, type TreeView, allOpen, buildTree, groupKey, matchSpans, mergeMatches, placeIn, stepMatch, visibleRows, windowTicks, zoomWindow } from "./trace-tree";

const T0 = Date.parse("2026-12-27T14:58:13Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const span = (id: string, parent: string, start: number, extra: Partial<LightSpan> = {}): LightSpan => ({
  span_id: id, parent_span_id: parent, name: id, kind: "internal", service_name: "api", start: at(start), duration_ms: 10, status: "ok", status_code: 0, dep_kind: "", has_exception: false, ...extra,
});
const q = (id: string, start: number, extra: Partial<LightSpan> = {}) => span(id, "root", start, { name: "SELECT order_items", kind: "db", dep_kind: "db", duration_ms: 5, ...extra });
const tree = (spans: LightSpan[]) => buildTree({ spans, logs: [], spans_truncated: false });
const view = (t: ReturnType<typeof tree>, extra: Partial<TreeView> = {}): TreeView => ({ logs: true, failedOnly: false, open: allOpen(t), keep: new Set(), group: true, ...extra });
const label = (r: TreeRow) => `${"  ".repeat(r.depth)}${r.type === "span" ? r.span.span_id : r.type === "group" ? `${r.spans.length}×${r.spans[0].name}` : r.type}`;

describe("folding repeated spans", () => {
  const t = tree([span("root", "", 0, { duration_ms: 100 }), span("a", "root", 1), q("q1", 10), q("q2", 20), q("q3", 30), q("q4", 40), span("b", "root", 60)]);

  it("folds a run of repeats into one row with its extent and total", () => {
    const rows = visibleRows(t, view(t));
    expect(rows.map(label)).toEqual(["root", "  a", "  4×SELECT order_items", "  b"]);
    const g = rows[2];
    expect(g.type === "group" && [g.key, g.offsetMs, g.extentMs, g.sumMs]).toEqual([groupKey("q1"), 10, 35, 20]);
  });

  it("opens a group to show its spans under it", () => {
    const rows = visibleRows(t, view(t, { open: new Set([...allOpen(t), groupKey("q1")]) }));
    expect(rows.map(label)).toEqual(["root", "  a", "  4×SELECT order_items", "    q1", "    q2", "    q3", "    q4", "  b"]);
  });

  it("opens the group of a linked span or a search match", () => {
    expect(visibleRows(t, view(t, { keep: new Set(["q3"]) })).map(label)).toContain("    q3");
    expect(visibleRows(t, view(t, { reveal: new Set(["q2"]) })).map(label)).toContain("    q2");
  });

  it("never folds a failed span, and needs GROUP_MIN in a row", () => {
    const broken = tree([span("root", "", 0), q("q1", 10), q("q2", 20), q("q3", 30, { status: "error" }), q("q4", 40)]);
    expect(visibleRows(broken, view(broken)).map(label)).toEqual(["root", "  q1", "  q2", "  q3", "  q4"]);
    expect(GROUP_MIN).toBe(3);
  });

  it("leaves rows as they are without `group`", () => {
    expect(visibleRows(t, view(t, { group: false })).map(label)).toEqual(["root", "  a", "  q1", "  q2", "  q3", "  q4", "  b"]);
  });

  it("counts a parent's child spans", () => {
    const [root] = visibleRows(t, view(t));
    expect(root.type === "span" && root.childSpans).toBe(6);
  });
});

describe("the tree's lines", () => {
  it("says, per level above a row, whether that branch goes on below it", () => {
    const t = tree([span("root", "", 0), span("a", "root", 1), span("a1", "a", 2), span("b", "root", 5), span("b1", "b", 6)]);
    const rows = visibleRows(t, view(t));
    const by = (id: string) => rows.find((r) => r.type === "span" && r.span.span_id === id);
    // a1's parent a has a later sibling b, so the line under root goes on past a1; under b it does not.
    expect(by("a1")?.trail).toEqual([false, true]);
    expect(by("b1")?.trail).toEqual([false, false]);
    expect([by("a")?.position, by("a")?.siblings, by("b")?.position]).toEqual([1, 2, 2]);
  });
});

describe("zoom", () => {
  it("places spans in the window", () => {
    expect(placeIn({ from: 0, to: 100 }, 500, 20, 10)).toEqual({ left: 100, width: 50 });
    expect(placeIn({ from: 50, to: 100 }, 500, 20, 10)).toEqual({ left: -300, width: 100 });
  });

  it("turns a drag into a window, and a click into none", () => {
    expect(zoomWindow({ from: 0, to: 100 }, 500, 100, 300, 100)).toEqual({ from: 20, to: 60 });
    expect(zoomWindow({ from: 20, to: 60 }, 500, 0, 250, 100)).toEqual({ from: 20, to: 40 });
    expect(zoomWindow({ from: 0, to: 100 }, 500, 100, 103, 100)).toBeNull();
    // Dragged past the edges, it stays inside the timeline.
    expect(zoomWindow({ from: 0, to: 100 }, 500, -50, 900, 100)).toEqual({ from: 0, to: 100 });
  });

  it("labels the window with round steps, named by their time from the start", () => {
    expect(windowTicks({ from: 0, to: 2410 }, 764).map((t) => t.label)).toEqual(["0", "500 ms", "1 s", "1.5 s", "2 s"]);
    const zoomed = windowTicks({ from: 1000, to: 1500 }, 764);
    expect(zoomed.map((t) => t.label)).toEqual(["1 s", "1.2 s", "1.4 s"]);
    expect(zoomed[0].x).toBe(0);
  });
});

describe("search", () => {
  const t = tree([span("root", "", 0, { name: "GET /orders", service_name: "shop-orders" }), q("q1", 10), span("x", "root", 5, { name: "POST inventory", service_name: "shop-inventory" })]);

  it("matches names and services on the page, by time", () => {
    expect(matchSpans(t, "order")).toEqual(["root", "q1"]);
    expect(matchSpans(t, "INVENTORY")).toEqual(["x"]);
    expect(matchSpans(t, "  ")).toEqual([]);
  });

  it("joins the server's matches in time order, each once, only spans on the page", () => {
    expect(mergeMatches(t, ["q1"], ["x", "q1", "gone"])).toEqual(["x", "q1"]);
  });

  it("steps through matches and goes round", () => {
    expect(stepMatch(-1, 3, 1)).toBe(0);
    expect(stepMatch(-1, 3, -1)).toBe(2);
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(0, 0, 1)).toBe(-1);
  });
});

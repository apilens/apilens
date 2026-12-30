import { describe, expect, it } from "vitest";
import type { LightLog, LightSpan } from "./identity";
import { BAR_ROOM, type TreeRow, type TreeView, allOpen, buildTree, initialOpen, instantMs, isFailed, matchesInList, placeOf, spanKey, ticks, stepMatch, visibleRows, wayTo, wayToFailures } from "./trace-tree";

const T0 = Date.parse("2026-12-27T14:58:13Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const span = (id: string, parent: string, start: number, extra: Partial<LightSpan> = {}): LightSpan => ({
  span_id: id, parent_span_id: parent, name: id, kind: "internal", service_name: "api", start: at(start), duration_ms: 10, status: "ok", status_code: 0, dep_kind: "", has_exception: false, ...extra,
});
const log = (id: string, span_id: string, ms: number, extra: Partial<LightLog> = {}): LightLog => ({ id, span_id, timestamp: at(ms), level: "INFO", message: id, message_truncated: false, exception: false, ...extra });
const tree = (spans: LightSpan[], logs: LightLog[] = [], spans_truncated = false) => buildTree({ spans, logs, spans_truncated });
const ALL: TreeView = { logs: true, failedOnly: false, open: new Set(), keep: new Set() };
const name = (r: TreeRow) => (r.type === "span" ? r.span.span_id : r.type === "log" ? r.log.id : r.reason);
/** Every row, indented by its level. */
const drawn = (t: ReturnType<typeof tree>, view: Partial<TreeView> = {}) => visibleRows(t, { ...ALL, open: allOpen(t), ...view }).map((r) => `${"  ".repeat(r.depth)}${name(r)}`);
const keys = (...ids: string[]) => new Set(ids.map(spanKey));

describe("buildTree", () => {
  it("1. puts parents before children and siblings in order of start, then of the API", () => {
    const t = tree([span("root", "", 0), span("c", "root", 20), span("b", "root", 5), span("a", "root", 5), span("b1", "b", 6)]);
    expect(drawn(t)).toEqual(["root", "  b", "    b1", "  a", "  c"]);
  });

  it("2. puts spans whose parent is not loaded under one row that says why", () => {
    expect(drawn(tree([span("a", "gone", 5), span("b", "gone2", 9)]))).toEqual(["start-not-stored", "  a", "  b"]);
    const orphan = [span("root", "", 0), span("a", "gone", 5)];
    expect(drawn(tree(orphan))).toEqual(["root", "parent-not-stored", "  a"]);
    expect(drawn(tree(orphan, [], true))).toEqual(["root", "parent-not-shown", "  a"]);
    expect(drawn(tree([span("a", "gone", 5)], [], true))).toEqual(["start-not-stored", "  a"]);
  });

  it("3. shows every span once when parents form a circle or an id repeats", () => {
    expect(drawn(tree([span("root", "", 0), span("self", "self", 1), span("under", "self", 2)]))).toEqual(["root", "parent-not-stored", "  self", "    under"]);
    // `tail` hangs on the circle but is not part of it, and is listed first.
    expect(drawn(tree([span("tail", "x", 0), span("x", "z", 1), span("y", "x", 2), span("z", "y", 3)]))).toEqual(["start-not-stored", "  x", "    tail", "  y", "  z"]);
    const twice = tree([span("root", "", 0), span("a", "root", 1), span("a", "root", 2, { name: "second" })]);
    expect(drawn(twice)).toEqual(["root", "  a"]);
    expect(twice.spans.get("a")?.span.name).toBe("a");
  });

  it("4. builds a chain and a fan of 10,000 spans", () => {
    const chain = tree(Array.from({ length: 10_000 }, (_, i) => span(`s${i}`, i ? `s${i - 1}` : "", i)));
    const rows = visibleRows(chain, { ...ALL, open: allOpen(chain) });
    expect([rows.length, rows[9_999].depth]).toEqual([10_000, 9_999]);
    expect(wayTo(chain, ["s9999"]).size).toBe(9_999);
    const fan = tree([span("root", "", 0), ...Array.from({ length: 10_000 }, (_, i) => span(`s${i}`, "root", 10_000 - i))]);
    const spread = visibleRows(fan, { ...ALL, open: allOpen(fan) });
    expect([spread.length, name(spread[1]), spread[1].siblings]).toEqual([10_001, "s9999", 10_000]);
  });

  it("5. puts logs under their span by time, and at the top without a loaded one", () => {
    const t = tree([span("root", "", 0), span("a", "root", 10), span("b", "root", 30)], [log("early", "", -5), log("mid", "root", 20), log("leaf", "b", 31), log("lost", "gone", 40), log("leaf", "b", 32)]);
    expect(drawn(t)).toEqual(["early", "root", "  a", "  mid", "  b", "    leaf", "    leaf", "lost"]);
    const rows = visibleRows(t, { ...ALL, open: allOpen(t) });
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    // `b` has logs only, so there is nothing to open.
    expect(rows.find((r) => name(r) === "b")).toMatchObject({ parent: false, open: false });
    expect(drawn(t, { logs: false })).toEqual(["root", "  a", "  b"]);
  });
});

describe("the timeline", () => {
  it("6. keeps microseconds, and starts at the earliest span", () => {
    const micro = (us: string, id: string, parent: string) => span(id, parent, 0, { start: `2026-12-27T14:58:13.${us}Z` });
    const t = tree([micro("000400", "root", ""), micro("000200", "child", "root")]);
    const rows = visibleRows(t, { ...ALL, open: allOpen(t) });
    const offsets = rows.map((r) => (r.type === "gap" ? 0 : Math.round(r.offsetMs * 1000)));
    expect(offsets).toEqual([200, 0]);
    expect(instantMs("2026-12-27T20:28:13.5+05:30")).toBe(T0 + 500);
  });

  it("7. counts a span for a day at most, and has a length for one log", () => {
    const long = tree([span("root", "", 0, { duration_ms: 30 * 3_600_000 })]);
    expect(long.totalMs).toBe(86_400_000);
    const [row] = visibleRows(long, ALL);
    expect(row).toMatchObject({ span: { duration_ms: 30 * 3_600_000 } });
    expect(row.type === "span" && placeOf(long, row)).toEqual({ left: 0, width: 1 });
    const one = tree([], [log("only", "", 0)]);
    expect([one.totalMs, drawn(one)]).toEqual([1, ["only"]]);
  });

  it("8. labels round steps, at most 5 and with room for each", () => {
    const labels = (ms: number, timeline: number) => ticks(ms, timeline - BAR_ROOM).map((t) => t.label);
    expect(labels(2410, 764)).toEqual(["0", "500 ms", "1 s", "1.5 s", "2 s"]);
    expect(labels(2410, 448)).toEqual(["0", "1 s", "2 s"]);
    expect(labels(0.4, 764)).toEqual(["0", "0.1 ms", "0.2 ms", "0.3 ms", "0.4 ms"]);
    expect(labels(0.4, 448)).toEqual(["0", "0.1 ms", "0.2 ms", "0.3 ms", "0.4 ms"]);
    expect(labels(3 * 3_600_000, 764)).toEqual(["0", "1 h", "2 h", "3 h"]);
    expect(labels(3 * 3_600_000, 448)).toEqual(["0", "1 h", "2 h", "3 h"]);
    expect(labels(90_000, 764)).toEqual(["0", "20 s", "40 s", "1 min", "80 s"]);
    expect(labels(12 * 86_400_000, 764)).toEqual(["0", "3 d", "6 d", "9 d", "12 d"]);
    expect(labels(2410, 100)).toEqual(["0"]);
    for (const width of [764, 448]) for (const ms of [0.4, 7, 93, 2410, 61_000, 3 * 3_600_000, 50 * 86_400_000]) {
      const all = ticks(ms, width - BAR_ROOM);
      expect(all.length).toBeLessThanOrEqual(5);
      if (all.length > 1) expect((all[1].ms / ms) * (width - BAR_ROOM)).toBeGreaterThanOrEqual(90);
    }
  });
});

describe("open rows", () => {
  const calls = (failed = -1) => Array.from({ length: 24 }, (_, i) => span(`q${i}`, "load", 10 + i, { name: "SELECT payment_methods", status: i === failed ? "error" : "ok" }));
  const others = Array.from({ length: 12 }, (_, i) => span(`o${i}`, i ? `o${i - 1}` : "root", 100 + i));
  const finding = { span_id: "q0", parent_span_id: "load", calls: 24 };

  it("9. opens a small trace except what a finding sums up, and a large one to its failures", () => {
    const small = [span("root", "", 0), span("load", "root", 5), ...calls(), ...others];
    expect(small).toHaveLength(38);
    const closed = (spans: LightSpan[], findings = [finding], selected = "") => {
      const t = tree(spans);
      const open = initialOpen(t, findings, selected);
      return [...allOpen(t)].filter((k) => !open.has(k));
    };
    expect(closed(small)).toEqual([spanKey("load")]);
    expect(closed(small, [])).toEqual([]);
    expect(closed(small, [finding], "q3")).toEqual([]);
    expect(closed([span("root", "", 0), span("load", "root", 5), ...calls(7), ...others])).toEqual([]);
    expect(closed([...small, span("other", "load", 60)])).toEqual([]);

    // Ten branches of 500 spans, each a chain; one span deep in the fourth failed.
    const branch = (b: number) => Array.from({ length: 500 }, (_, i) => span(`${b}-${i}`, i ? `${b}-${i - 1}` : "root", b * 1000 + i, { status: b === 3 && i === 40 ? "error" : "ok" }));
    const large = tree([span("root", "", 0), ...Array.from({ length: 10 }, (_, b) => branch(b)).flat()]);
    const levels = ["root", ...Array.from({ length: 10 }, (_, b) => `${b}-0`)];
    const way = Array.from({ length: 40 }, (_, i) => `3-${i}`);
    expect(initialOpen(large, [], "")).toEqual(keys(...levels, ...way));
    expect(initialOpen(large, [], "5-3")).toEqual(keys(...levels, ...way, "5-1", "5-2"));
    expect(initialOpen(large, [{ span_id: "7-2", parent_span_id: "7-1", calls: 1 }], "")).toEqual(keys(...levels, ...way, "7-1"));
  });

  it("10. Failed only keeps failures, what must stay, their parents, and error logs", () => {
    const t = tree(
      [span("root", "", 0), span("a", "root", 1), span("a1", "a", 2, { status: "error" }), span("a2", "a1", 3, { status: "error" }), span("b", "root", 4), span("b1", "b", 5), span("c", "root", 6, { has_exception: true }), span("d", "root", 7)],
      [log("info", "a1", 2), log("err", "d", 8, { level: "ERROR" }), log("exc", "", 9, { level: "INFO", exception: true })],
    );
    const view = { failedOnly: true, keep: new Set<string>() };
    expect(drawn(t, view)).toEqual(["root", "  a", "    a1", "      a2", "  c", "  d", "    err", "exc"]);
    expect(drawn(t, { ...view, keep: new Set(["b1"]) })).toEqual(["root", "  a", "    a1", "      a2", "  b", "    b1", "  c", "  d", "    err", "exc"]);
    expect(drawn(t, { ...view, logs: false })).toEqual(["root", "  a", "    a1", "      a2", "  c"]);
    // What turning the filter on opens.
    expect(wayToFailures(t, { logs: true, keep: new Set(["b1"]) })).toEqual(keys("root", "a", "a1", "b"));
    expect(drawn(t, { ...view, open: wayToFailures(t, { logs: true, keep: view.keep }) })).toEqual(drawn(t, view));
    // `b` has nothing to open while its child is hidden.
    expect(visibleRows(t, { ...ALL, ...view, keep: new Set(["b"]), open: allOpen(t) }).find((r) => name(r) === "b")).toMatchObject({ parent: false });
    expect([t.failures, tree([span("root", "", 0)]).failures]).toEqual([true, false]);
  });

  it("11. a status code alone is not a failure", () => {
    const t = tree([span("root", "", 0, { status: "ok", status_code: 500 })]);
    expect([isFailed({ status: "ok" }), t.failures, drawn(t, { failedOnly: true })]).toEqual([false, false, []]);
  });

  it("12. draws the rows of what is open, with their level and position", () => {
    const t = tree([span("root", "", 0), span("a", "root", 1), span("a1", "a", 2), span("a2", "a", 3), span("b", "root", 4)]);
    const rows = (open: ReadonlySet<string>) => visibleRows(t, { ...ALL, open }).map((r) => [name(r), r.depth, r.position, r.siblings]);
    expect(rows(keys("root", "a"))).toEqual([["root", 0, 1, 1], ["a", 1, 1, 2], ["a1", 2, 1, 2], ["a2", 2, 2, 2], ["b", 1, 2, 2]]);
    expect(rows(keys("root"))).toEqual([["root", 0, 1, 1], ["a", 1, 1, 2], ["b", 1, 2, 2]]);
    // A row stays as it was under a closed parent.
    expect(rows(keys("a"))).toEqual([["root", 0, 1, 1]]);
  });
});

describe("matches", () => {
  it("31. steps through the matches in the list, around both ends", () => {
    const t = tree([span("root", "", 0), span("a", "root", 1), span("a1", "a", 2), span("b", "root", 4)]);
    const { ids, open } = matchesInList(t, ["b", "past", "a1"]);
    expect(ids).toEqual(["b", "a1"]);
    expect(open).toEqual(keys("root", "a"));
    expect([stepMatch(ids, "", 1), stepMatch(ids, "b", 1), stepMatch(ids, "a1", 1), stepMatch(ids, "b", -1)]).toEqual(["b", "a1", "b", "a1"]);
    expect([stepMatch(["b"], "b", 1), stepMatch(["b"], "b", -1)]).toEqual(["b", "b"]);
    expect([stepMatch([], "", 1), stepMatch([], "b", -1)]).toEqual(["", ""]);
    expect(matchesInList(t, ["past"])).toEqual({ ids: [], open: new Set() });
  });
});

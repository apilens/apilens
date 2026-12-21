import { describe, expect, it } from "vitest";
import type { TraceSpan } from "./identity";
import { buildTree, durationText, flatten, matches, revealPath, spanDescription, spanOp, ticks, timeBreakdown, timeScale, traceStats } from "./waterfall";

const T0 = Date.parse("2026-12-14T10:00:00.000Z");
const sp = (id: string, parent: string, start: number, dur: number, extra: Partial<TraceSpan> = {}): TraceSpan => ({
  span_id: id,
  parent_span_id: parent,
  name: id,
  kind: "internal",
  service_name: "api",
  start: new Date(T0 + start).toISOString(),
  duration_ms: dur,
  status: "ok",
  status_code: 0,
  status_message: "",
  attributes: null,
  events: null,
  links: null,
  ...extra,
});

describe("spanOp and spanDescription", () => {
  it("reads the semantic attributes first", () => {
    expect(spanOp({ kind: "client", attributes: { "db.system": "postgresql" } })).toBe("db");
    expect(spanOp({ kind: "client", attributes: { "db.system": "redis" } })).toBe("cache");
    expect(spanOp({ kind: "producer", attributes: { "messaging.system": "sqs" } })).toBe("queue");
    expect(spanOp({ kind: "client", attributes: { "http.request.method": "POST" } })).toBe("http.client");
    expect(spanOp({ kind: "server", attributes: null })).toBe("http.server");
    expect(spanOp({ kind: "internal", attributes: null })).toBe("function");
  });
  it("describes by statement, URL, destination, then name", () => {
    expect(spanDescription({ name: "q", kind: "client", attributes: { "db.system": "pg", "db.statement": "SELECT 1" } })).toBe("SELECT 1");
    expect(spanDescription({ name: "x", kind: "client", attributes: { "http.request.method": "POST", "url.full": "https://a.test/v1" } })).toBe("POST https://a.test/v1");
    expect(spanDescription({ name: "charges.create", kind: "internal", attributes: null })).toBe("charges.create");
  });
});

describe("buildTree and flatten", () => {
  const spans = [sp("root", "", 0, 1000), sp("a", "root", 10, 100), sp("b", "root", 400, 100), sp("a1", "a", 20, 50), sp("lost", "gone", 5, 5)];
  it("nests by parent, children by start, with orphans as roots", () => {
    const tree = buildTree(spans);
    expect(tree.duration).toBe(1000);
    expect(tree.roots.map((n) => n.id)).toEqual(["root", "lost"]);
    const rows = flatten(tree, new Set());
    expect(rows.map((r) => [r.node.id, r.depth])).toEqual([
      ["root", 0],
      ["a", 1],
      ["a1", 2],
      ["b", 1],
      ["lost", 0],
    ]);
    expect(rows[0].count).toBe(3);
    expect(rows[1].guides).toEqual([true]);
    expect(rows[2].guides).toEqual([true, true]);
    expect(rows[3].last).toBe(true);
    expect(rows.find((r) => r.node.id === "lost")?.node).toMatchObject({ orphan: true });
  });
  it("hides the rows under a closed span", () => {
    const rows = flatten(buildTree(spans), new Set(["a"]));
    expect(rows.map((r) => r.node.id)).not.toContain("a1");
    expect(rows.find((r) => r.node.id === "a")?.expanded).toBe(false);
  });
  it("puts a gap row between siblings more than 100 ms apart", () => {
    const rows = flatten(buildTree(spans, { gaps: true }), new Set());
    const gap = rows.find((r) => r.node.kind === "gap");
    expect(gap?.node).toMatchObject({ start: 110, end: 400 });
    expect(gap?.depth).toBe(1);
  });
  it("folds five like siblings into a closed group", () => {
    const db = (i: number) => sp(`q${i}`, "root", 10 + i * 10, 5, { kind: "client", attributes: { "db.system": "pg", "db.statement": "SELECT 1" } });
    const tree = buildTree([sp("root", "", 0, 200), ...[0, 1, 2, 3, 4].map(db)], { autogroup: true });
    const rows = flatten(tree, new Set());
    expect(rows.map((r) => r.node.kind)).toEqual(["span", "group"]);
    expect(rows[1].count).toBe(5);
    expect(flatten(tree, new Set(["group:q0"])).length).toBe(7);
    expect(buildTree([sp("root", "", 0, 200), ...[0, 1, 2, 3].map(db)], { autogroup: true }).roots[0]).toMatchObject({ children: { length: 4 } });
  });
  it("opens the path to a span", () => {
    const tree = buildTree(spans);
    const open = revealPath(tree, "a1", new Set(["root", "a"]));
    expect(open.has("root")).toBe(false);
    expect(open.has("a")).toBe(false);
  });
});

describe("timeScale", () => {
  it("is linear without long idle stretches", () => {
    const s = timeScale([{ start: 0, end: 1000 }], 1000, true);
    expect(s.x(500)).toBe(0.5);
    expect(s.breaks).toEqual([]);
  });
  it("squeezes an idle stretch and keeps order", () => {
    const s = timeScale(
      [
        { start: 0, end: 100 },
        { start: 900, end: 1000 },
      ],
      1000,
      true,
    );
    expect(s.breaks).toHaveLength(1);
    expect(s.breaks[0].skipped).toBe(800);
    expect(s.x(100)).toBeCloseTo(0.485, 3);
    expect(s.x(900)).toBeCloseTo(0.515, 3);
    expect(s.x(1000)).toBeCloseTo(1, 6);
  });
});

describe("matches", () => {
  const n = buildTree([sp("x", "", 0, 10, { kind: "client", status: "error", attributes: { "db.system": "pg", "db.statement": "UPDATE holds", "db.name": "ledger" } })]).roots[0];
  it("matches words and key:value pairs", () => {
    expect(matches(n, "update")).toBe(true);
    expect(matches(n, "span.op:db")).toBe(true);
    expect(matches(n, "status:error")).toBe(true);
    expect(matches(n, "db.name:ledg")).toBe(true);
    expect(matches(n, "db.name:other")).toBe(false);
    expect(matches(n, "")).toBe(false);
  });
});

describe("timeBreakdown", () => {
  it("splits a span into its children by op and its own code", () => {
    const tree = buildTree([
      sp("p", "", 0, 1000),
      sp("d1", "p", 0, 300, { attributes: { "db.system": "pg" } }),
      sp("d2", "p", 200, 300, { attributes: { "db.system": "pg" } }),
      sp("h", "p", 600, 200, { kind: "client", attributes: { "http.method": "GET" } }),
    ]);
    const parts = timeBreakdown(tree.roots[0] as Extract<(typeof tree.roots)[number], { kind: "span" }>);
    expect(parts.map((p) => [p.label, p.ms, p.calls])).toEqual([
      ["db", 500, 2],
      ["http.client", 200, 1],
      ["own code", 300, 0],
    ]);
  });
});

describe("small helpers", () => {
  it("counts the trace", () => {
    expect(traceStats([sp("a", "", 0, 1), sp("b", "a", 0, 1, { status_code: 503, service_name: "ledger" })], [])).toEqual({ spans: 2, errors: 1, services: ["api", "ledger"], errorLogs: 0 });
  });
  it("writes durations and ticks", () => {
    expect(durationText(0.4)).toBe("400 µs");
    expect(durationText(34.2)).toBe("34 ms");
    expect(durationText(1040)).toBe("1.04 s");
    expect(ticks(2410)).toEqual([0, 500, 1000, 1500, 2000]);
  });
});

describe("duplicate spans", () => {
  it("draws a span stored twice once", () => {
    const twice = [sp("r", "", 0, 10), sp("r", "", 0, 10), sp("c", "r", 1, 2)];
    expect(flatten(buildTree(twice), new Set()).map((r) => r.node.id)).toEqual(["r", "c"]);
    expect(traceStats(twice, []).spans).toBe(2);
  });
});

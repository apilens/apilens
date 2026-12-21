import { describe, expect, it } from "vitest";
import { DEFAULT_LOG_RANGE, hidePatternHref, levelKey, logEndpoint, mergeLive, logsHref, logsParams, logsSearched, optInSnippets, parseLogsQuery, patternChange, patternsBefore, previousWindow } from "./logs";

describe("parseLogsQuery", () => {
  it("defaults to the last hour, every level", () => {
    expect(parseLogsQuery({})).toEqual({ range: DEFAULT_LOG_RANGE, env: "", q: "", level: "", cursor: "", filters: [], cols: [], log: "", from: "", to: "", pins: [], live: false, tab: "logs", more: "", fsearch: "", facets: [] });
  });
  it("keeps known values and drops the rest", () => {
    expect(parseLogsQuery({ range: "24h", env: "prod", q: "  charge  ", level: "WARNING", cursor: "abc" })).toEqual({ range: "24h", env: "prod", q: "charge", level: "warning", cursor: "abc", filters: [], cols: [], log: "", from: "", to: "", pins: [], live: false, tab: "logs", more: "", fsearch: "", facets: [] });
    expect(parseLogsQuery({ range: "30d", level: "loud" })).toMatchObject({ range: DEFAULT_LOG_RANGE, level: "" });
  });
});

describe("logsParams", () => {
  it("turns the level into a threshold condition", () => {
    expect(logsParams(parseLogsQuery({ level: "warning", q: "x" }))).toEqual({ range: "1h", q: "x", filter: ["level:gte:warning"] });
  });
  it("leaves out what is not set", () => {
    expect(logsParams(parseLogsQuery({}))).toEqual({ range: "1h" });
  });
});

describe("logsHref", () => {
  it("drops defaults and starts again from the newest page on any change", () => {
    const q = parseLogsQuery({ range: "6h", cursor: "c1", q: "x" });
    expect(logsHref("orders", q, { level: "error" })).toBe("/project/orders/logs?range=6h&q=x&level=error");
    expect(logsHref("orders", q, { cursor: "c2" })).toBe("/project/orders/logs?range=6h&q=x&cursor=c2");
    expect(logsHref("orders")).toBe("/project/orders/logs");
  });
});

describe("helpers", () => {
  it("knows when the list is narrowed", () => {
    expect(logsSearched(parseLogsQuery({ range: "24h" }))).toBe(false);
    expect(logsSearched(parseLogsQuery({ level: "error" }))).toBe(true);
  });
  it("reads unknown levels as info", () => {
    expect(levelKey("CRITICAL")).toBe("critical");
    expect(levelKey("NOTICE")).toBe("info");
  });
  it("writes the request a log was written in", () => {
    expect(logEndpoint({ endpoint_method: "POST", endpoint_path: "/orders/{id}", status_code: 402 })).toBe("POST /orders/{id} · 402");
    expect(logEndpoint({ endpoint_method: "", endpoint_path: "", status_code: 0 })).toBe("");
  });
});

describe("conditions", () => {
  it("reads repeated filters and drops malformed ones", () => {
    const q = parseLogsQuery({ filter: ["logger:eq:orders", "nope", "attr.tenant:neq:acme", "logger:eq:orders"] });
    expect(q.filters).toEqual(["logger:eq:orders", "attr.tenant:neq:acme"]);
    expect(logsParams({ ...q, level: "error" }).filter).toEqual(["level:gte:error", "logger:eq:orders", "attr.tenant:neq:acme"]);
    expect(logsHref("p", q)).toBe("/project/p/logs?filter=logger%3Aeq%3Aorders&filter=attr.tenant%3Aneq%3Aacme");
  });
  it("words a pill", async () => {
    const { filterWords } = await import("./logs");
    expect(filterWords("attr.gateway:neq:stripe")).toBe("gateway ≠ stripe");
    expect(filterWords("attr.gateway:exists:true")).toBe("has gateway");
    expect(filterWords("message:contains:a:b")).toBe("message contains a:b");
  });
  it("replaces the opposite condition on the same value", async () => {
    const { withFilter } = await import("./logs");
    expect(withFilter(["logger:eq:orders", "x:eq:1"], "logger:neq:orders")).toEqual(["x:eq:1", "logger:neq:orders"]);
  });
  it("cuts text around matches, ignoring case", async () => {
    const { matchPieces } = await import("./logs");
    expect(matchPieces("Charge declined, charge", "CHARGE")).toEqual([
      { text: "Charge", match: true },
      { text: " declined, ", match: false },
      { text: "charge", match: true },
    ]);
    expect(matchPieces("abc", "")).toEqual([{ text: "abc", match: false }]);
  });
});

describe("drawer state", () => {
  it("keeps the page when a log opens, and starts again when the listing changes", () => {
    const q = parseLogsQuery({ cursor: "c1", col: ["gateway", "bad key"], log: "abc_-1" });
    expect(q.cols).toEqual(["gateway"]);
    expect(logsHref("p", q, { log: "zz" })).toBe("/project/p/logs?col=gateway&cursor=c1&log=zz");
    expect(logsHref("p", q, { q: "x" })).toBe("/project/p/logs?q=x&col=gateway&log=abc_-1");
    expect(logsParams(q).attr).toEqual(["gateway"]);
  });
  it("nests dotted attribute keys", async () => {
    const { attrTree } = await import("./logs");
    expect(attrTree({ "message.parameter.0": "42", gateway: "stripe", "message.template": "t" })).toEqual([
      { name: "gateway", key: "gateway", value: "stripe", children: [] },
      {
        name: "message",
        children: [
          { name: "parameter", children: [{ name: "0", key: "message.parameter.0", value: "42", children: [] }] },
          { name: "template", key: "message.template", value: "t", children: [] },
        ],
      },
    ]);
  });
});

describe("context pivots and pins", () => {
  const now = Date.parse("2026-12-09T10:00:00Z");
  const log = { id: "L1", timestamp: "2026-12-09T09:30:00Z", trace_id: "abc" };
  it("opens the minute around a log, filters cleared, the log pinned", async () => {
    const { timeContextHref } = await import("./logs");
    const q = parseLogsQuery({ q: "x", filter: "logger:eq:a", cursor: "c" });
    expect(timeContextHref("p", q, log, now)).toBe("/project/p/logs?from=2026-12-09T09%3A29%3A00.000Z&to=2026-12-09T09%3A31%3A00.000Z&pin=L1&log=L1");
  });
  it("opens a log's trace", async () => {
    const { traceContextHref } = await import("./logs");
    expect(traceContextHref("p", parseLogsQuery({}), log, now)).toBe("/project/p/logs?filter=trace_id%3Aeq%3Aabc&pin=L1&log=L1");
  });
  it("toggles pins and keeps at most five", async () => {
    const { togglePin } = await import("./logs");
    expect(togglePin(["a", "b"], "a")).toEqual(["b"]);
    expect(togglePin(["a", "b", "c", "d", "e"], "f")).toEqual(["b", "c", "d", "e", "f"]);
  });
  it("reads the window and pins from the URL", () => {
    const q = parseLogsQuery({ from: "2026-12-09T09:29:00Z", to: "nope", pin: ["L1", "bad id"] });
    expect(q).toMatchObject({ from: "2026-12-09T09:29:00.000Z", to: "", pins: ["L1"] });
    expect(logsParams(q)).toMatchObject({ from: "2026-12-09T09:29:00.000Z" });
  });
});

describe("histogram", () => {
  it("gives each bucket the window a click zooms to, the last one cut at the window's end", async () => {
    const { histogramBars } = await import("./logs");
    const bars = histogramBars({
      from: "2026-12-09T09:00:00Z",
      to: "2026-12-09T09:01:30Z",
      bucket_seconds: 60,
      buckets: [
        { ts: "2026-12-09T09:00:00Z", total: 3, trace: 0, debug: 1, info: 1, warning: 0, error: 1, critical: 0 },
        { ts: "2026-12-09T09:01:00Z", total: 0, trace: 0, debug: 0, info: 0, warning: 0, error: 0, critical: 0 },
      ],
    });
    expect(bars.map((b) => [b.from, b.to, b.total])).toEqual([
      ["2026-12-09T09:00:00.000Z", "2026-12-09T09:01:00.000Z", 3],
      ["2026-12-09T09:01:00.000Z", "2026-12-09T09:01:30.000Z", 0],
    ]);
    expect(bars[0].counts.error).toBe(1);
  });
  it("counts the matches out of the window without the search and conditions", async () => {
    const { unfiltered } = await import("./logs");
    expect(unfiltered(parseLogsQuery({ q: "x", level: "error", filter: "a:eq:b", range: "6h" }))).toMatchObject({ q: "", level: "", filters: [], range: "6h" });
  });
});

describe("live", () => {
  it("is blocked on an older page or a fixed window, and kept in the URL", async () => {
    const { liveBlocked } = await import("./logs");
    expect(liveBlocked(parseLogsQuery({}))).toBe("");
    expect(liveBlocked(parseLogsQuery({ cursor: "c" }))).not.toBe("");
    expect(liveBlocked(parseLogsQuery({ from: "2026-12-09T09:00:00Z" }))).not.toBe("");
    expect(logsHref("p", parseLogsQuery({ live: "1" }))).toBe("/project/p/logs?live=1");
  });
  it("reads the rate of the newest full bucket", async () => {
    const { newestRate } = await import("./logs");
    const b = (total: number) => ({ ts: "", total, trace: 0, debug: 0, info: 0, warning: 0, error: 0, critical: 0 });
    expect(newestRate({ from: "", to: "", bucket_seconds: 60, buckets: [b(60), b(600), b(1)] })).toBe(10);
    expect(newestRate(null)).toBe(0);
  });
});

describe("patterns", () => {
  it("keeps the tab in the URL and opens a pattern as a filtered list", async () => {
    const { patternHref } = await import("./logs");
    const q = parseLogsQuery({ tab: "patterns", level: "warning" });
    expect(logsHref("p", q)).toBe("/project/p/logs?level=warning&tab=patterns");
    expect(patternHref("p", q, "order <n> created")).toBe("/project/p/logs?level=warning&filter=pattern%3Aeq%3Aorder+%3Cn%3E+created");
  });
});

describe("saved views", () => {
  it("keep the page's state without the moment (page, open log, live, pins) and open it again", async () => {
    const { viewQuery, viewHref } = await import("./logs");
    const q = parseLogsQuery({ range: "6h", level: "error", filter: "logger:eq:billing", col: "gateway", cursor: "c", log: "L1", live: "1", pin: "L2", tab: "patterns" });
    const kept = viewQuery(q);
    expect(kept).toBe("range=6h&level=error&filter=logger%3Aeq%3Abilling&col=gateway&tab=patterns");
    expect(viewHref("p", { query: kept })).toBe(`/project/p/logs?${kept}`);
    expect(viewHref("p", null)).toBe("/project/p/logs");
  });
});

describe("export", () => {
  it("downloads the page's state, from the newest page", async () => {
    const { logsExportHref } = await import("./logs");
    expect(logsExportHref("p", parseLogsQuery({ level: "error", cursor: "c", log: "L" }), "csv")).toBe("/api/projects/p/logs/export?level=error&format=csv");
  });
  it("writes CSV that spreadsheets cannot run", async () => {
    const { logCsvHeader, logCsvLine } = await import("./logs");
    expect(logCsvHeader(["gateway"]).endsWith(",attr.gateway")).toBe(true);
    const row = { timestamp: "t", level: "ERROR", message: 'a, "b"', message_template: "=cmd()", attributes: { gateway: "stripe" } } as unknown as import("./identity").LogRow;
    expect(logCsvLine(row, ["gateway"]).startsWith('t,ERROR,"a, ""b""",\'=cmd()')).toBe(true);
    expect(logCsvLine(row, ["gateway"]).endsWith(",stripe")).toBe(true);
  });
});

describe("open in Logs", () => {
  it("lists a trace's logs over the last 7 days", async () => {
    const { traceLogsHref } = await import("./logs");
    expect(traceLogsHref("p", "abc")).toBe("/project/p/logs?range=7d&filter=trace_id%3Aeq%3Aabc");
  });

  it("offers the link only when Logs is released and there is a trace", async () => {
    const { releasedTraceLogsHref } = await import("./logs");
    expect(releasedTraceLogsHref(true, "p", "abc")).toBe("/project/p/logs?range=7d&filter=trace_id%3Aeq%3Aabc");
    expect(releasedTraceLogsHref(false, "p", "abc")).toBeNull();
    expect(releasedTraceLogsHref(true, "p", "")).toBeNull();
    expect(releasedTraceLogsHref(true, "p", undefined)).toBeNull();
  });
});

describe("sidebar with many values", () => {
  it("keeps the opened field, its search and the chosen attribute fields in the URL", () => {
    const q = parseLogsQuery({ more: "logger", fsearch: " bill ", facet: ["attr.gateway", "logger", "attr.tenant"] });
    expect(q).toMatchObject({ more: "logger", fsearch: "bill", facets: ["attr.gateway", "attr.tenant"] });
    expect(logsHref("p", q)).toBe("/project/p/logs?facet=attr.gateway&facet=attr.tenant&more=logger&fsearch=bill");
    expect(parseLogsQuery({ more: "nope" }).more).toBe("");
  });
  it("calls a field id-like when every value is counted once and more follow", async () => {
    const { highCardinality } = await import("./logs");
    expect(highCardinality([{ count: 1 }, { count: 1 }, { count: 1 }], true)).toBe(true);
    expect(highCardinality([{ count: 1 }, { count: 1 }, { count: 1 }], false)).toBe(false);
    expect(highCardinality([{ count: 9 }, { count: 1 }, { count: 1 }], true)).toBe(false);
  });
  it("shows the most seen attributes until the user picks, then their picks", async () => {
    const { sidebarAttrs, toggleFacet } = await import("./logs");
    const seen = ["attr.a", "attr.b", "attr.c", "attr.d", "attr.e", "attr.f"];
    const q = parseLogsQuery({});
    expect(sidebarAttrs(q, seen)).toEqual(["attr.a", "attr.b", "attr.c", "attr.d", "attr.e"]);
    expect(toggleFacet(q, sidebarAttrs(q, seen), "attr.a")).toEqual(["attr.b", "attr.c", "attr.d", "attr.e"]);
    expect(toggleFacet(q, sidebarAttrs(q, seen), "attr.f")).toEqual([...seen]);
    expect(sidebarAttrs(parseLogsQuery({ facet: "attr.f" }), seen)).toEqual(["attr.f"]);
  });
});

describe("optInSnippets", () => {
  it("names the opt-in of each SDK platform", () => {
    expect(optInSnippets.map((s) => s.platform)).toEqual(["Python", "JavaScript", "Java"]);
    expect(optInSnippets.find((s) => s.platform === "Python")?.option).toBe('capture_logs="info"');
    expect(optInSnippets.find((s) => s.platform === "JavaScript")?.option).toBe('captureLogs: "info"');
    expect(optInSnippets.find((s) => s.platform === "Java")?.option).toBe("apilens.capture-logs=info");
    for (const s of optInSnippets) expect(s.env).toBe("APILENS_CAPTURE_LOGS=info");
  });
});

describe("previousWindow", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  it("is the hour before the last hour, read over 6 hours so the API does not clamp it", () => {
    expect(previousWindow({ range: "1h", from: "", to: "" }, now)).toEqual({ range: "6h", from: "2026-12-19T10:00:00Z", to: "2026-12-19T11:00:00Z" });
  });
  it("is as long as a zoomed window and ends where it starts", () => {
    expect(previousWindow({ range: "1h", from: "2026-12-19T11:40:00Z", to: "2026-12-19T11:50:00Z" }, now)).toEqual({ range: "1h", from: "2026-12-19T11:30:00Z", to: "2026-12-19T11:40:00Z" });
  });
  it("is none when no range reaches back that far", () => {
    expect(previousWindow({ range: "7d", from: "", to: "" }, now)).toBeNull();
  });
});

describe("patternChange", () => {
  const before = new Map([["a", 10], ["b", 40]]);
  it("compares a count with the window before", () => {
    expect(patternChange(30, before, "a", true)).toEqual({ kind: "more", times: 3 });
    expect(patternChange(10, before, "b", true)).toEqual({ kind: "fewer", times: 4 });
    expect(patternChange(12, before, "a", true)).toEqual({ kind: "same" });
  });
  it("calls a missing pattern new only when the window before was listed whole", () => {
    expect(patternChange(5, before, "c", true)).toEqual({ kind: "new" });
    expect(patternChange(5, before, "c", false)).toBeNull();
    expect(patternChange(5, null, "a", true)).toBeNull();
  });
  it("hides a pattern with a condition that keeps the tab", () => {
    const href = hidePatternHref("shop", parseLogsQuery({ tab: "patterns" }), "GET /health <n>");
    expect(new URL(href, "http://x").searchParams.getAll("filter")).toEqual(["pattern:neq:GET /health <n>"]);
  });
});

describe("live console", () => {
  const line = (id: string, timestamp: string) => ({ id, timestamp });

  it("puts the newest at the bottom and adds only lines it did not hold", () => {
    const held = [line("a", "2026-12-19T10:00:01Z"), line("b", "2026-12-19T10:00:02Z")];
    const { lines, added } = mergeLive(held, [line("d", "2026-12-19T10:00:04Z"), line("c", "2026-12-19T10:00:03Z"), line("b", "2026-12-19T10:00:02Z")]);
    expect(lines.map((l) => l.id)).toEqual(["a", "b", "c", "d"]);
    expect(added).toBe(2);
  });

  it("drops the oldest past the cap", () => {
    const { lines } = mergeLive([line("a", "1"), line("b", "2")], [line("c", "3")], 2);
    expect(lines.map((l) => l.id)).toEqual(["b", "c"]);
  });
});


describe("patternsBefore", () => {
  const window = { from: "2026-12-19T12:00:00Z", to: "2026-12-19T13:00:00Z" };
  const p = (pattern: string, count: number, first_seen: string) => ({ pattern, count, first_seen });
  it("compares with a window logs covered from near its start", () => {
    const b = patternsBefore([p("GET <*>", 40, "2026-12-19T12:03:00Z"), p("boot", 1, "2026-12-19T12:40:00Z")], window, 200);
    expect(b?.counts.get("GET <*>")).toBe(40);
    expect(b?.complete).toBe(true);
  });
  it("does not compare when logging began during it, or with an empty window", () => {
    expect(patternsBefore([p("GET <*>", 3, "2026-12-19T12:52:00Z")], window, 200)).toBeNull();
    expect(patternsBefore([], window, 200)).toBeNull();
  });
});

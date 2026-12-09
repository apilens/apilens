import { describe, expect, it } from "vitest";
import type { RumReplayEvent } from "./identity";
import { callFailed, clampOpening, clickTitle, currentAt, currentMark, eventKind, eventTitle, formatClock, isSessionId, matchLabel, matchStartMs, mergeExtras, networkDetails, NO_EXTRAS, pageEvents, parseReplayStart, parseReplaysQuery, placeholderRules, replayClicks, replayClient, replayExtras, replayHref, replayMarks, replaySegmentsPath, replaysHref, replaysParams, replaysSearchParams, replaysSearched, timelineItems } from "./replays";

const event = (over: Partial<RumReplayEvent>): RumReplayEvent => ({ timestamp: "2026-12-09T10:00:00.000Z", type: "view", view_id: "v", view_name: "/orders/{id}", view_path: "/orders/42", ...over });

describe("replays URL state", () => {
  it("reads the range and environment, with defaults for anything unknown", () => {
    const none = { click: "", console: "", level: "" };
    expect(parseReplaysQuery({})).toEqual({ range: "24h", env: "", ...none });
    expect(parseReplaysQuery({ range: "7d", env: "staging" })).toEqual({ range: "7d", env: "staging", ...none });
    expect(parseReplaysQuery({ range: "30d", env: ["a", "b"] })).toEqual({ range: "24h", env: "a", ...none });
  });

  it("reads the search inside recordings as the API takes it", () => {
    const q = parseReplaysQuery({ click: "  button#pay ", console: "declined", level: "error" });
    expect(q).toMatchObject({ click: "button#pay", console: "declined", level: "error" });
    expect(replaysSearched(q)).toBe(true);
    expect(replaysSearchParams(q)).toEqual({ click: "button#pay", console: "declined", console_level: "error" });
    // Too short to search, an unknown level, and a term past the limit.
    const odd = parseReplaysQuery({ click: "p", console: " é ", level: "fatal" });
    expect(odd).toMatchObject({ click: "", console: "", level: "" });
    expect(replaysSearched(odd)).toBe(false);
    expect(replaysSearchParams(odd)).toEqual({});
    expect(parseReplaysQuery({ click: "é".repeat(150) }).click).toBe("é".repeat(100));
    // A level alone is a search.
    expect(replaysSearched(parseReplaysQuery({ level: "warn" }))).toBe(true);
  });

  it("keeps the search in links and clears it on request", () => {
    const q = parseReplaysQuery({ range: "7d", env: "staging", click: "button#pay", level: "error" });
    expect(replaysHref("shop", q)).toBe("/project/shop/replays?range=7d&env=staging&click=button%23pay&level=error");
    expect(replaysHref("shop", q, { range: "24h" })).toBe("/project/shop/replays?env=staging&click=button%23pay&level=error");
    expect(replaysHref("shop", q, { click: "", console: "", level: "" })).toBe("/project/shop/replays?range=7d&env=staging");
    expect(replaysParams({ ...q, click: "", level: "" })).toEqual([["range", "7d"], ["env", "staging"]]);
  });

  it("opens a recording just before a match", () => {
    expect(matchStartMs({ offset_ms: 13_000 })).toBe(11_000);
    expect(matchStartMs({ offset_ms: 900 })).toBe(0);
    const id = "0b6f2d7e-1111-4222-8333-444455556666";
    expect(replayHref("shop", id, 11_000)).toBe(`/project/shop/replays/${id}?t=11000`);
    expect(replayHref("shop", id, 0)).toBe(`/project/shop/replays/${id}`);
    expect(parseReplayStart("11000")).toBe(11_000);
    expect(parseReplayStart(["500", "9"])).toBe(500);
    for (const bad of [undefined, "", "-5", "1.5", "1e3", "abc", "12345678901"]) expect(parseReplayStart(bad)).toBe(0);
  });

  it("says what matched", () => {
    expect(matchLabel({ kind: "click", at: "", offset_ms: 0, target: "button#pay", text: "Pay now" })).toEqual({ lead: "Clicked", what: "button#pay", quote: "Pay now" });
    expect(matchLabel({ kind: "click", at: "", offset_ms: 0, target: "div.card" })).toEqual({ lead: "Clicked", what: "div.card", quote: "" });
    expect(matchLabel({ kind: "console", at: "", offset_ms: 0, level: "error", text: "declined" })).toEqual({ lead: "Console error", what: "", quote: "declined" });
  });

  it("keeps defaults out of the URL", () => {
    expect(replaysHref("shop")).toBe("/project/shop/replays");
    expect(replaysHref("shop", { range: "24h", env: "staging" }, { range: "1h" })).toBe("/project/shop/replays?range=1h&env=staging");
  });

  it("links a recording by its session id", () => {
    expect(replayHref("shop", "0B6F2D7E-1111-4222-8333-444455556666")).toBe("/project/shop/replays/0b6f2d7e-1111-4222-8333-444455556666");
    expect(isSessionId("0b6f2d7e-1111-4222-8333-444455556666")).toBe(true);
    expect(isSessionId("nope")).toBe(false);
    expect(isSessionId("0b6f2d7e-1111-4222-8333-444455556666/segments")).toBe(false);
  });
});

describe("segments", () => {
  it("asks the console for a recording from a segment on", () => {
    expect(replaySegmentsPath("shop", "0B6F2D7E-1111-4222-8333-444455556666", 3)).toBe("/api/projects/shop/replays/0b6f2d7e-1111-4222-8333-444455556666/segments?from=3");
    expect(replaySegmentsPath("shop", "0b6f2d7e-1111-4222-8333-444455556666", -2)).toMatch(/from=0$/);
  });

  it("flattens a page in segment order and says where to go on", () => {
    const a = { type: 4, timestamp: 1, data: {} };
    const b = { type: 2, timestamp: 2, data: {} };
    const c = { type: 3, timestamp: 3, data: {} };
    const page = pageEvents(
      [
        { segment_id: 1, events: [c, null, { type: "x" }, "junk"] },
        { segment_id: 0, events: [a, b] },
      ],
      0,
    );
    expect(page).toEqual({ events: [a, b, c], next: 2 });
    expect(pageEvents([], 5)).toEqual({ events: [], next: 5 });
  });
});

describe("formatClock", () => {
  it("reads like a player's clock", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(7_900)).toBe("0:07");
    expect(formatClock(725_000)).toBe("12:05");
    expect(formatClock(3_723_000)).toBe("1:02:03");
    expect(formatClock(-5)).toBe("0:00");
    expect(formatClock(Number.NaN)).toBe("0:00");
  });
});

describe("replayMarks at the edges of a recording", () => {
  const start = "2026-12-09T10:00:00.000Z";
  const end = "2026-12-09T10:00:10.000Z";

  it("opens on the last page view before the recording, and leaves earlier events out", () => {
    const marks = replayMarks(
      [event({ timestamp: "2026-12-09T09:50:00.000Z" }), event({ timestamp: "2026-12-09T09:55:00.000Z", type: "error" }), event({ timestamp: "2026-12-09T09:59:59.990Z" })],
      start,
      end,
    );
    expect(marks.map((m) => [m.offsetMs, m.inside])).toEqual([
      [-600_000, false],
      [-300_000, false],
      [0, true],
    ]);
  });

  it("counts an event just past the last recorder event as the end", () => {
    const marks = replayMarks([event({ timestamp: "2026-12-09T10:00:11.500Z", type: "error" }), event({ timestamp: "2026-12-09T10:00:13.000Z", type: "error" })], start, end);
    expect(marks.map((m) => [m.offsetMs, m.inside])).toEqual([
      [10_000, true],
      [13_000, false],
    ]);
  });
});

describe("replayClient", () => {
  it("joins what the reduced User-Agent says", () => {
    expect(replayClient({ browser_name: "Chrome", browser_version: "131", os_name: "macOS", device_type: "desktop" })).toBe("Chrome 131 · macOS · desktop");
    expect(replayClient({ browser_name: "Firefox" })).toBe("Firefox");
    expect(replayClient({})).toBe("");
  });
});

describe("session events", () => {
  it("names each kind of event", () => {
    expect(eventTitle(event({}))).toBe("/orders/42");
    expect(eventTitle(event({ type: "resource", method: "POST", url_path: "/v1/charge", status_code: 500 }))).toBe("POST /v1/charge");
    expect(eventTitle(event({ type: "error", error_type: "TypeError", message: "x is undefined" }))).toBe("TypeError: x is undefined");
    expect(eventTitle(event({ type: "error" }))).toBe("Error");
  });

  it("tells a failed call from one that worked", () => {
    expect(callFailed({ status_code: 200 })).toBe(false);
    expect(callFailed({ status_code: 404 })).toBe(true);
    expect(callFailed({})).toBe(true);
    expect(eventKind(event({ type: "resource", status_code: 204 }))).toBe("call");
    expect(eventKind(event({ type: "resource", status_code: 503 }))).toBe("failed");
    expect(eventKind(event({ type: "error" }))).toBe("error");
    expect(eventKind(event({}))).toBe("view");
  });

  it("places events on the recording's time axis", () => {
    const events = [
      event({ timestamp: "2026-12-09T09:58:00.000Z" }),
      event({ timestamp: "2026-12-09T10:00:02.000Z", type: "resource", status_code: 500 }),
      event({ timestamp: "2026-12-09T10:00:04.500Z", type: "error" }),
      event({ timestamp: "2026-12-09T10:00:30.000Z" }),
    ];
    const marks = replayMarks(events, "2026-12-09T10:00:00.000Z", "2026-12-09T10:00:10.000Z");
    expect(marks).toEqual([
      { index: 0, kind: "view", offsetMs: 0, inside: true },
      { index: 1, kind: "failed", offsetMs: 2000, inside: true },
      { index: 2, kind: "error", offsetMs: 4500, inside: true },
      { index: 3, kind: "view", offsetMs: 30_000, inside: false },
    ]);
    expect(currentMark(marks, -1)).toBe(-1);
    expect(currentMark(marks, 0)).toBe(0);
    expect(currentMark(marks, 2000)).toBe(1);
    expect(currentMark(marks, 9000)).toBe(2);
  });
});

describe("clicks, console and calls in the recorder stream", () => {
  const custom = (timestamp: number, tag: string, payload: unknown) => ({ type: 5, timestamp, data: { tag, payload } });
  const stream = [
    { type: 4, timestamp: 1000, data: { href: "https://app.example.com/" } },
    custom(1500, "apilens.click", { selector: "button#pay", tag: "button", id: "pay", text: "Pay now" }),
    custom(1600, "apilens.console", { level: "warn", message: "cart is empty" }),
    custom(1700, "apilens.console", { level: "trace", message: "odd level" }),
    custom(2400, "apilens.network", { method: "post", url: "https://api.example.com/orders", status: 422, started_at: 2000, duration_ms: 380, request: { headers: { "content-type": "application/json" }, body: "{}", size: 2 }, response: { headers: { a: 1 }, body: "x", size: 30000, truncated: true } }),
    custom(2500, "apilens.click", { tag: "div" }),
    custom(2600, "apilens.network", "not an object"),
    custom(2700, "someone.else", { selector: "a" }),
    { type: 5, timestamp: 2800, data: null },
  ];

  it("reads each kind and leaves out what is not the SDK's", () => {
    const x = replayExtras(stream);
    expect(x.clicks).toEqual([{ at: 1500, selector: "button#pay", tag: "button", text: "Pay now" }]);
    expect(x.console).toEqual([
      { at: 1600, level: "warn", message: "cart is empty" },
      { at: 1700, level: "log", message: "odd level" },
    ]);
    expect(x.network).toEqual([{ at: 2000, method: "POST", url: "https://api.example.com/orders", status: 422, durationMs: 380, request: { headers: { "content-type": "application/json" }, body: "{}", size: 2 }, response: { headers: {}, body: "x", size: 30000, truncated: true } }]);
  });

  it("adds a later page to what is loaded and keeps the same object when the page has nothing", () => {
    const first = replayExtras(stream);
    expect(mergeExtras(first, NO_EXTRAS)).toBe(first);
    const both = mergeExtras(first, replayExtras([custom(9000, "apilens.click", { selector: "a.nav", tag: "a" })]));
    expect(both.clicks.map((c) => c.at)).toEqual([1500, 9000]);
    expect(both.console).toHaveLength(2);
  });

  it("names a click by its text, then its label, then its selector", () => {
    expect(clickTitle({ at: 0, selector: "a.nav", tag: "a", text: "Orders", label: "Open orders" })).toBe("Orders");
    expect(clickTitle({ at: 0, selector: "a.nav", tag: "a", label: "Open orders" })).toBe("Open orders");
    expect(clickTitle({ at: 0, selector: "a.nav", tag: "a" })).toBe("a.nav");
    expect(clickTitle({ at: 0, selector: "", tag: "", x: 412, y: 96 })).toBe("Pointer at 412, 96");
  });

  const pointer = (timestamp: number, x: number, y: number) => ({ type: 3, timestamp, data: { source: 2, type: 2, id: 7, x, y } });

  it("reads the recorder's own clicks, and no other pointer event", () => {
    const x = replayExtras([pointer(1200, 40.4, 80.6), { type: 3, timestamp: 1300, data: { source: 2, type: 1, id: 7, x: 1, y: 1 } }, { type: 3, timestamp: 1400, data: { source: 1, positions: [] } }]);
    expect(x.pointer).toEqual([{ at: 1200, selector: "", tag: "", x: 40, y: 81 }]);
    expect(x.clicks).toEqual([]);
  });

  it("lists a click once: named by the SDK where it was, by its place where only the recorder saw it", () => {
    const x = replayExtras([pointer(1000, 10, 20), pointer(1496, 300, 40), ...stream, pointer(5000, 7, 8)]);
    expect(replayClicks(x).map((c) => [c.at, clickTitle(c)])).toEqual([
      [1000, "Pointer at 10, 20"],
      [1500, "Pay now"],
      [5000, "Pointer at 7, 8"],
    ]);
    const named = replayExtras(stream);
    expect(replayClicks(named)).toBe(named.clicks);
  });

  it("gives each of two quick clicks its own row", () => {
    const x = replayExtras([pointer(1000, 1, 1), pointer(1100, 2, 2), custom(1004, "apilens.click", { selector: "button.add", tag: "button" })]);
    expect(replayClicks(x).map((c) => clickTitle(c))).toEqual(["button.add", "Pointer at 2, 2"]);
  });

  it("reads how the page was recorded, from the first time the SDK says it", () => {
    const strict = custom(1001, "apilens.options", { mask_all_text: true, mask_all_inputs: true, block_all_media: true });
    const open = custom(61001, "apilens.options", { mask_all_text: false, mask_all_inputs: false, block_all_media: false });
    expect(replayExtras(stream).privacy).toBeUndefined();
    expect(replayExtras([strict, open]).privacy).toEqual({ maskAllText: true, maskAllInputs: true, blockAllMedia: true });
    expect(mergeExtras(replayExtras([strict]), replayExtras([open])).privacy?.maskAllText).toBe(true);
    // A recording whose first page of segments did not say it learns it from a later one.
    expect(mergeExtras(NO_EXTRAS, replayExtras([open])).privacy).toEqual({ maskAllText: false, maskAllInputs: false, blockAllMedia: false });
  });

  it("opens a recording at its end when asked for a moment past it", () => {
    expect(clampOpening(7000, 6200)).toBe(6200);
    expect(clampOpening(3000, 6200)).toBe(3000);
    expect(clampOpening(-5, 6200)).toBe(0);
    expect(clampOpening(10, 0)).toBe(0);
  });

  it("marks blocked media in the player only where the recording blocked it", () => {
    expect(placeholderRules(undefined).join(" ")).not.toContain("img");
    expect(placeholderRules({ maskAllText: true, maskAllInputs: true, blockAllMedia: false }).join(" ")).not.toContain("img");
    const rules = placeholderRules({ maskAllText: true, maskAllInputs: true, blockAllMedia: true });
    expect(rules.join(" ")).toContain("img:not([src])");
    expect(rules[0]).toMatch(/^canvas \{/);
    // A canvas keeps its place in the layout though the player draws nothing in it.
    expect(rules[0]).toContain("width: attr(width px, 300px)");
  });

  it("puts clicks between the session's events in time order", () => {
    const events: RumReplayEvent[] = [
      { timestamp: "2026-12-08T10:00:00.000Z", type: "view", view_id: "v", view_name: "/", view_path: "/" },
      { timestamp: "2026-12-08T10:00:04.000Z", type: "resource", view_id: "v", view_name: "/", view_path: "/", method: "GET", url_path: "/x", status_code: 200 },
    ];
    const start = Date.parse("2026-12-08T10:00:01.000Z");
    const marks = replayMarks(events, "2026-12-08T10:00:01.000Z", "2026-12-08T10:00:11.000Z");
    const items = timelineItems(marks, [{ at: start + 2000, selector: "b", tag: "button" }, { at: start + 60_000, selector: "c", tag: "button" }, { at: start - 500, selector: "a", tag: "a" }, { at: start + 3000, selector: "d", tag: "button" }], start, 10_000);
    // The click at the same millisecond as the call it set off is listed before it.
    expect(items.map((i) => [i.kind, i.offsetMs, i.inside])).toEqual([
      ["click", -500, false],
      ["view", 0, true],
      ["click", 2000, true],
      ["click", 3000, true],
      ["call", 3000, true],
      ["click", 60_000, false],
    ]);
    expect(items[2]).toMatchObject({ key: "c0", click: 0 });
    expect(items[4]).toMatchObject({ key: "e1", event: 1 });
    expect(currentAt(items, -1000)).toBe(-1);
    expect(currentAt(items, 2500)).toBe(2);
    expect(currentAt(items, 9000)).toBe(4);
  });

  it("gives each call of the session its recorded details once", () => {
    const call = (timestamp: string, method: string, url_path: string): RumReplayEvent => ({ timestamp, type: "resource", view_id: "v", view_name: "/", view_path: "/", method, url_host: "api.example.com", url_path, status_code: 200 });
    const events = [
      call("2026-12-08T10:00:00.000Z", "POST", "/orders"),
      call("2026-12-08T10:00:02.000Z", "POST", "/orders"),
      call("2026-12-08T10:00:03.000Z", "GET", "/orders"),
      call("2026-12-08T10:05:00.000Z", "POST", "/orders"),
      { timestamp: "2026-12-08T10:00:00.000Z", type: "view", view_id: "v", view_name: "/", view_path: "/" } as RumReplayEvent,
    ];
    const t = Date.parse("2026-12-08T10:00:00.000Z");
    const rec = (at: number, method: string, url: string) => ({ at, method, url, status: 200, durationMs: 1, request: { headers: {} }, response: { headers: {} } });
    const calls = [rec(t + 2010, "POST", "https://api.example.com/orders"), rec(t + 20, "POST", "https://api.example.com/orders"), rec(t + 3000, "GET", "https://other.example.com/orders"), rec(t, "GET", "not a url")];
    expect(networkDetails(events, calls)).toEqual([calls[1], calls[0], undefined, undefined, undefined]);
  });
});

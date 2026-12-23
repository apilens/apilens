import { describe, expect, it } from "vitest";
import type { RumReplayEvent } from "./identity";
import { callFailed, clampOpening, clickKinds, clickTitle, currentAt, currentUrl, DEFAULT_REPLAY_PREFS, addCanvasFrames, canvasFrame, canvasFrameAt, snapshotCanvasFrames, hasFirstSnapshot, highlightBox, markTab, nearClick, PAUSE_LABEL, parseReplayPrefs, parseReplayTab, replayTabSearch, stageScale, trackTime, currentMark, eventKind, eventTitle, formatClock, isSessionId, matchLabel, matchStartMs, mergeExtras, networkDetails, NO_EXTRAS, pageEvents, parseReplayStart, parseReplaysQuery, placeholderRules, replayClicks, replayClient, replayExtras, replayHref, replayMarks, replaySegmentsPath, replaysHref, replaysParams, replaysSearchParams, replaysSearched, timelineItems, END_LABEL, FORMAT_HTML_CUT, FORMAT_HTML_MAX, followScroll, formatHtml, inZoomWindow, recordingEndMs, REPLAY_ZOOMS, xAtTime, zoomAnchor, zoomScroll, zoomStep, zoomWindow, type ZoomedTrack } from "./replays";

const event = (over: Partial<RumReplayEvent>): RumReplayEvent => ({ timestamp: "2026-12-09T10:00:00.000Z", type: "view", view_id: "v", view_name: "/orders/{id}", view_path: "/orders/42", ...over });

describe("replays URL state", () => {
  it("reads the range and environment, with defaults for anything unknown", () => {
    const none = { click: "", console: "", level: "", sort: "started", per: 25 };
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

  it("reads the order and the page size, and keeps them in links without the page", () => {
    expect(parseReplaysQuery({ sort: "errors", per: "50" })).toMatchObject({ sort: "errors", per: 50 });
    expect(parseReplaysQuery({ sort: "size", per: "7" })).toMatchObject({ sort: "started", per: 25 });
    const q = parseReplaysQuery({ sort: "duration", per: "100", page: "3" });
    expect(replaysHref("shop", q)).toBe("/project/shop/replays?sort=duration&per=100");
    expect(replaysHref("shop", q, { sort: "started" })).toBe("/project/shop/replays?per=100");
    expect(replaysParams(q)).toEqual([["sort", "duration"], ["per", "100"]]);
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

describe("what the player reads from the recorder stream", () => {
  const custom = (timestamp: number, tag: string, payload: unknown) => ({ type: 5, timestamp, data: { tag, payload } });
  const incremental = (timestamp: number, source: number, more: object = {}) => ({ type: 3, timestamp, data: { source, ...more } });
  const meta = (timestamp: number, href: string) => ({ type: 4, timestamp, data: { href, width: 1280, height: 720 } });

  it("drops pointer moves without positions before the player sees them", () => {
    const moved = incremental(3, 1, { positions: [{ x: 1, y: 2, id: 7, timeOffset: 0 }] });
    const page = pageEvents([{ segment_id: 0, events: [meta(1, "https://app.example.com/"), incremental(2, 1, { positions: [] }), moved, incremental(4, 6, { positions: [] }), incremental(5, 0, { positions: [] }), incremental(6, 2, { type: 2 })] }], 0);
    // A mouse move (1) and a touch move (6) with nothing in them go; a mutation that happens to carry the key stays.
    expect(page.events.map((e) => e.timestamp)).toEqual([1, 3, 5, 6]);
  });

  it("tells a recording the player can draw from one without its first snapshot", () => {
    expect(hasFirstSnapshot([meta(1, "/"), { type: 2, timestamp: 2, data: {} }, incremental(3, 0)])).toBe(true);
    expect(hasFirstSnapshot([meta(1, "/"), incremental(3, 0)])).toBe(false);
    expect(hasFirstSnapshot([{ type: 2, timestamp: 2, data: {} }])).toBe(false);
    expect(hasFirstSnapshot([])).toBe(false);
  });

  it("follows the page the recording is on", () => {
    const x = replayExtras([meta(1000, "https://app.example.com/"), incremental(1500, 0), meta(4000, "https://app.example.com/orders"), { type: 4, timestamp: 5000, data: { width: 1 } }]);
    expect(x.pages).toEqual([
      { at: 1000, href: "https://app.example.com/" },
      { at: 4000, href: "https://app.example.com/orders" },
    ]);
    expect(currentUrl(x.pages, 500)).toBe("https://app.example.com/");
    expect(currentUrl(x.pages, 3999)).toBe("https://app.example.com/");
    expect(currentUrl(x.pages, 4000)).toBe("https://app.example.com/orders");
    expect(currentUrl(x.pages, 99_000)).toBe("https://app.example.com/orders");
    expect(currentUrl([], 1000)).toBe("");
    // A later page of segments adds its pages to the ones known.
    expect(mergeExtras(x, replayExtras([meta(9000, "https://app.example.com/pay")])).pages).toHaveLength(3);
  });

  it("reads the element a click landed on, where the SDK wrote it", () => {
    const x = replayExtras([custom(1, "apilens.click", { selector: "button#pay", tag: "button", node_id: 42 }), custom(2, "apilens.click", { selector: "a.nav", tag: "a", node_id: "7" }), custom(3, "apilens.click", { selector: "a.nav", tag: "a", node_id: -1 })]);
    expect(x.clicks.map((c) => c.nodeId)).toEqual([42, undefined, undefined]);
  });

  it("calls a click on a control dead when the page does not answer within three seconds", () => {
    const click = (at: number, tag: string, role?: string) => custom(at, "apilens.click", { selector: `${tag}.x${at}`, tag, ...(role ? { role } : {}) });
    const x = replayExtras([
      meta(0, "https://app.example.com/"),
      click(1000, "button"),
      incremental(1200, 1, { positions: [{ x: 1, y: 1, id: 1, timeOffset: 0 }] }),
      incremental(4001, 0),
      click(10_000, "a"),
      incremental(12_500, 3),
      click(20_000, "div"),
      click(30_000, "div", "button"),
      click(40_000, "input"),
      incremental(42_000, 5),
      click(50_000, "summary"),
      meta(53_000, "https://app.example.com/next"),
      click(60_000, "button"),
    ]);
    const kinds = clickKinds(x.clicks, x.activity, 62_000);
    // A pointer move is no answer and a change a millisecond late is too late; a scroll, an input and a new page are answers;
    // a plain div is no control unless its role says so; the last click is too close to the end to judge.
    expect(kinds).toEqual(["dead", undefined, undefined, "dead", undefined, undefined, undefined]);
    expect(clickKinds(x.clicks, x.activity, 63_000)[6]).toBe("dead");
  });

  it("calls three clicks on one control within a second rage clicks, each of them", () => {
    const at = [1000, 1400, 1900, 2300, 5000, 5600, 6200, 9000];
    const clicks = [...at.map((t) => ({ at: t, selector: "button#pay", tag: "button" })), { at: 9100, selector: "a.nav", tag: "a" }, { at: 9200, selector: "", tag: "" }, { at: 9300, selector: "", tag: "" }, { at: 9400, selector: "", tag: "" }].sort((a, b) => a.at - b.at);
    // Something changes right after every click, so none is dead.
    const kinds = clickKinds(clicks, clicks.map((c) => c.at + 1), 99_000);
    expect(kinds).toHaveLength(clicks.length);
    expect(kinds).toEqual(["rage", "rage", "rage", "rage", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    // A click that is both is a rage click.
    expect(clickKinds(clicks.slice(0, 3), [], 99_000)).toEqual(["rage", "rage", "rage"]);
  });

  it("lists the recorder's pauses on the timeline", () => {
    const x = replayExtras([custom(3000, "apilens.pause", { reason: "idle" }), custom(8000, "apilens.pause", { reason: "mutations", count: 12_480 }), custom(9000, "apilens.pause", { reason: "other" }), custom(9500, "apilens.pause", "idle")]);
    expect(x.pauses).toEqual([
      { at: 3000, reason: "idle" },
      { at: 8000, reason: "mutations", count: 12_480 },
    ]);
    expect(PAUSE_LABEL[x.pauses[0].reason]).toBe("Recording paused: no activity");
    expect(PAUSE_LABEL[x.pauses[1].reason]).toBe("Recording paused: the page changed more than 10,000 elements at once");
    expect(mergeExtras(NO_EXTRAS, x).pauses).toHaveLength(2);
    const items = timelineItems([], [{ at: 3000, selector: "b", tag: "button" }], 1000, 6000, x.pauses);
    expect(items.map((i) => [i.key, i.kind, i.offsetMs, i.inside])).toEqual([
      ["c0", "click", 2000, true],
      ["p0", "pause", 2000, true],
      ["p1", "pause", 7000, false],
    ]);
    expect(items[1].pause).toBe(0);
  });

  it("reads how the page was recorded when the SDK also says what it unmasked", () => {
    const x = replayExtras([custom(1, "apilens.options", { mask_all_text: true, mask_all_inputs: true, block_all_media: false, unmask: true, unblock: false })]);
    expect(x.privacy).toEqual({ maskAllText: true, maskAllInputs: true, blockAllMedia: false, unmask: true });
  });
});

describe("the player's own state", () => {
  it("keeps the tab in the URL next to the opening moment", () => {
    expect(parseReplayTab(undefined)).toBe("timeline");
    expect(parseReplayTab("network")).toBe("network");
    expect(parseReplayTab(["clicks", "console"])).toBe("clicks");
    expect(parseReplayTab("nope")).toBe("timeline");
    expect(replayTabSearch("?t=11000", "console")).toBe("?t=11000&tab=console");
    expect(replayTabSearch("?t=11000&tab=console", "clicks")).toBe("?t=11000&tab=clicks");
    expect(replayTabSearch("?tab=console&t=11000", "timeline")).toBe("?t=11000");
    expect(replayTabSearch("?tab=console", "timeline")).toBe("");
    expect(replayTabSearch("", "timeline")).toBe("");
  });

  it("opens the tab that lists a mark", () => {
    expect(markTab("click")).toBe("clicks");
    expect(markTab("failed")).toBe("network");
    expect(markTab("call")).toBe("network");
    expect(markTab("view")).toBe("timeline");
    expect(markTab("error")).toBe("timeline");
    expect(markTab("pause")).toBe("timeline");
  });

  it("reads the stored speed and skip setting, with defaults for anything else", () => {
    expect(parseReplayPrefs(JSON.stringify({ speed: 16, skip: false }))).toEqual({ speed: 16, skip: false });
    expect(parseReplayPrefs(JSON.stringify({ speed: 0.5 }))).toEqual({ speed: 0.5, skip: true });
    expect(parseReplayPrefs(JSON.stringify({ speed: 3, skip: "no" }))).toEqual(DEFAULT_REPLAY_PREFS);
    for (const bad of [null, undefined, "", "{", "null", "7", "[]"]) expect(parseReplayPrefs(bad)).toEqual(DEFAULT_REPLAY_PREFS);
  });

  it("fits the recorded page into the stage and enlarges it no more than one and a half times", () => {
    expect(stageScale(960, 600, 1920, 1080)).toBe(0.5);
    // A phone's page in a wide stage is bound by its height.
    expect(stageScale(900, 700, 390, 844)).toBeCloseTo(700 / 844);
    expect(stageScale(1800, 1200, 400, 300)).toBe(1.5);
    expect(stageScale(0, 600, 1920, 1080)).toBe(1);
    expect(stageScale(960, 600, 0, 0)).toBe(1);
  });

  it("reads the moment under the pointer on the scrubber", () => {
    expect(trackTime(8, 216, 60_000, 8)).toBe(0);
    expect(trackTime(108, 216, 60_000, 8)).toBe(30_000);
    expect(trackTime(208, 216, 60_000, 8)).toBe(60_000);
    expect(trackTime(-20, 216, 60_000, 8)).toBe(0);
    expect(trackTime(500, 216, 60_000, 8)).toBe(60_000);
    expect(trackTime(50, 100, 10_000)).toBe(5000);
    expect(trackTime(50, 10, 10_000, 8)).toBe(0);
    expect(trackTime(50, 100, 0)).toBe(0);
  });

  it("places the highlight of a clicked element on the stage", () => {
    expect(nearClick(10_000, 11_500)).toBe(true);
    expect(nearClick(13_000, 11_000)).toBe(true);
    expect(nearClick(10_000, 12_001)).toBe(false);
    expect(highlightBox({ left: 100, top: 40, width: 200, height: 30 }, 0.5, { left: 20, top: 10 })).toEqual({ left: 70, top: 30, width: 100, height: 15 });
  });
});

describe("the recording's end on the timeline", () => {
  const start = Date.parse("2026-12-09T10:00:00.000Z");

  it("places the end inside what the player has", () => {
    expect(recordingEndMs("2026-12-09T10:01:00.000Z", start, 60_000)).toBe(60_000);
    // The player's first event came a little after the start the list knows.
    expect(recordingEndMs("2026-12-09T10:01:00.000Z", start + 400, 59_600)).toBe(59_600);
    // Never past what can be played, never before the start, and the end for a time that is none.
    expect(recordingEndMs("2026-12-09T10:05:00.000Z", start, 60_000)).toBe(60_000);
    expect(recordingEndMs("2026-12-09T09:00:00.000Z", start, 60_000)).toBe(0);
    expect(recordingEndMs("", start, 60_000)).toBe(60_000);
    expect(recordingEndMs("2026-12-09T10:01:00.000Z", start, -5)).toBe(0);
  });

  it("adds the end as the last row of its moment, only when asked", () => {
    const marks = replayMarks([event({ timestamp: "2026-12-09T10:00:01.000Z" }), event({ type: "error", timestamp: "2026-12-09T10:00:10.000Z" }), event({ type: "error", timestamp: "2026-12-09T10:02:00.000Z" })], "2026-12-09T10:00:00.000Z", "2026-12-09T10:00:10.000Z");
    const clicks = [{ at: start + 10_000, selector: "b", tag: "button" }];
    const without = timelineItems(marks, clicks, start, 10_000);
    expect(without.some((it) => it.kind === "end")).toBe(false);
    const items = timelineItems(marks, clicks, start, 10_000, [], 10_000);
    expect(items).toHaveLength(without.length + 1);
    // After the click and the error of the same moment, before what the session sent later.
    expect(items.map((it) => it.key)).toEqual(["e0", "c0", "e1", "end", "e2"]);
    expect(items[3]).toEqual({ key: "end", kind: "end", offsetMs: 10_000, inside: true });
    expect(currentAt(items, 9000)).toBe(0);
    expect(currentAt(items, 10_000)).toBe(3);
    expect(markTab("end")).toBe("timeline");
    expect(END_LABEL).toBe("Recording ended");
    // A recording with nothing in it still says where it stops.
    expect(timelineItems([], [], start, 0, [], 0)).toEqual([{ key: "end", kind: "end", offsetMs: 0, inside: true }]);
  });
});

describe("the zoomed scrubber", () => {
  const track = (zoom: number, over: Partial<ZoomedTrack> = {}): ZoomedTrack => ({ totalMs: 600_000, view: 416, zoom, inset: 8, ...over });

  it("places a moment on the scrubber, the way the pointer reads it back", () => {
    expect(xAtTime(0, 216, 60_000, 8)).toBe(8);
    expect(xAtTime(30_000, 216, 60_000, 8)).toBe(108);
    expect(xAtTime(60_000, 216, 60_000, 8)).toBe(208);
    expect(xAtTime(-5, 216, 60_000, 8)).toBe(8);
    expect(xAtTime(90_000, 216, 60_000, 8)).toBe(208);
    expect(xAtTime(5000, 100, 10_000)).toBe(50);
    expect(xAtTime(5000, 10, 10_000, 8)).toBe(8);
    expect(xAtTime(5000, 100, 0)).toBe(0);
    for (const zoom of REPLAY_ZOOMS) {
      const width = 416 * zoom;
      for (const ms of [0, 1000, 123_400, 300_000, 599_900, 600_000]) expect(Math.abs(trackTime(xAtTime(ms, width, 600_000, 8), width, 600_000, 8) - ms)).toBeLessThanOrEqual(1);
    }
  });

  it("steps through the zoom levels and stops at either end", () => {
    expect(REPLAY_ZOOMS).toEqual([1, 2, 4, 8, 16]);
    expect(zoomStep(1, 1)).toBe(2);
    expect(zoomStep(4, 1)).toBe(8);
    expect(zoomStep(16, 1)).toBe(16);
    expect(zoomStep(16, -1)).toBe(8);
    expect(zoomStep(2, -1)).toBe(1);
    expect(zoomStep(1, -1)).toBe(1);
    expect(zoomStep(3 as never, 1)).toBe(2);
  });

  it("shows the whole recording at 1x and a part of it when zoomed", () => {
    expect(zoomWindow(track(1), 0)).toEqual({ fromMs: 0, toMs: 600_000 });
    expect(inZoomWindow(track(1), 0, 0)).toBe(true);
    expect(inZoomWindow(track(1), 0, 600_000)).toBe(true);
    expect(zoomScroll(track(1), 300_000, 0)).toBe(0);
    // Four times as wide: 1,664 pixels, 1,648 of them the recording's ten minutes.
    const first = zoomWindow(track(4), 0);
    expect(first.fromMs).toBe(0);
    expect(first.toMs).toBe(Math.round((408 / 1648) * 600_000));
    const last = zoomWindow(track(4), 1664 - 416);
    expect(last.toMs).toBe(600_000);
    expect(last.toMs - last.fromMs).toBe(first.toMs - first.fromMs);
    expect(inZoomWindow(track(4), 0, 100_000)).toBe(true);
    expect(inZoomWindow(track(4), 0, 300_000)).toBe(false);
    expect(inZoomWindow(track(4), 1248, 100_000)).toBe(false);
    expect(inZoomWindow(track(4), 1248, 600_000)).toBe(true);
  });

  it("zooms around the pointer: the moment under it stays under it", () => {
    for (const [from, to] of [[1, 2], [2, 4], [4, 16], [16, 8], [8, 1]] as const) {
      for (const [scroll, x] of [[0, 100], [0, 300], [200, 208], [40, 400]] as const) {
        const before = track(from);
        const left = from === 1 ? 0 : Math.min(scroll, 416 * (from - 1));
        const ms = trackTime(left + x, 416 * from, 600_000, 8);
        const next = zoomScroll(track(to), ms, x);
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThanOrEqual(416 * (to - 1));
        // Held in place unless the scrubber's end is reached first.
        const landed = xAtTime(ms, 416 * to, 600_000, 8) - next;
        if (next > 0 && next < 416 * (to - 1)) expect(landed).toBeCloseTo(x, 6);
        expect(inZoomWindow(track(to), next, ms)).toBe(true);
        expect(before.view).toBe(416);
      }
    }
  });

  it("zooms around the playhead with the buttons, or the middle when it is out of sight", () => {
    // In view at 2x: it stays where it shows.
    const a = zoomAnchor(track(2), 0, 150_000);
    expect(a.ms).toBe(150_000);
    expect(a.x).toBeCloseTo(8 + 0.25 * 816);
    const scroll = zoomScroll(track(4), a.ms, a.x);
    expect(xAtTime(150_000, 1664, 600_000, 8) - scroll).toBeCloseTo(a.x);
    // Out of sight: brought to the middle.
    expect(zoomAnchor(track(4), 0, 500_000)).toEqual({ ms: 500_000, x: 208 });
    expect(inZoomWindow(track(8), zoomScroll(track(8), 500_000, 208), 500_000)).toBe(true);
    // At 1x the playhead is always in view.
    expect(zoomAnchor(track(1), 0, 300_000)).toEqual({ ms: 300_000, x: 208 });
  });

  it("follows the playhead out of the view, and leaves a reader who scrolled away alone", () => {
    const t = track(4);
    const edge = zoomWindow(t, 0).toMs;
    // Still in view: nothing moves.
    expect(followScroll(t, 0, edge - 1000, edge - 1200)).toBe(0);
    // Played past the right edge: the view turns so the playhead is a tenth of the way in.
    const turned = followScroll(t, 0, edge + 200, edge - 100);
    expect(turned).toBeGreaterThan(0);
    expect(xAtTime(edge + 200, 1664, 600_000, 8) - turned).toBeCloseTo(41.6);
    expect(inZoomWindow(t, turned, edge + 200)).toBe(true);
    // The reader scrolled away while it played: the playhead was already out of sight.
    expect(followScroll(t, 1000, 20_200, 20_000)).toBe(1000);
    // A seek is followed wherever the view is, back to the start too.
    expect(inZoomWindow(t, followScroll(t, 1000, 20_200, 20_000, true), 20_200)).toBe(true);
    expect(followScroll(t, 1000, 0, 500_000, true)).toBe(0);
    expect(followScroll(t, 0, 600_000, 0, true)).toBe(1248);
    // At 1x there is nowhere to go.
    expect(followScroll(track(1), 0, 600_000, 0, true)).toBe(0);
  });
});

describe("the replayed page's HTML as text", () => {
  it("indents by nesting and keeps short elements on one line", () => {
    expect(formatHtml('<html lang="en"><head><meta charset="utf-8"><title>Orders</title></head><body><div id="app"><h1>Orders</h1><p>Total: <b>3</b> open</p><br><ul></ul></div></body></html>')).toBe(
      ['<html lang="en">', "  <head>", '    <meta charset="utf-8">', "    <title>Orders</title>", "  </head>", "  <body>", '    <div id="app">', "      <h1>Orders</h1>", "      <p>", "        Total:", "        <b>3</b>", "        open", "      </p>", "      <br>", "      <ul></ul>", "    </div>", "  </body>", "</html>"].join("\n"),
    );
    expect(formatHtml("")).toBe("");
    expect(formatHtml("<!DOCTYPE html><p>a</p>")).toBe("<!DOCTYPE html>\n<p>a</p>");
    expect(formatHtml("<div>\n   spaced \n  out   text </div><!-- kept -->")).toBe("<div>spaced out text</div>\n<!-- kept -->");
  });

  it("leaves out what the player wrote on the page for itself", () => {
    const out = formatHtml('<html class="rrweb-paused"><style></style><head><style>a { color: red }</style></head><body class="dark rrweb-paused"><dialog rr_open_mode="modal" open="">x</dialog><input type="text" data-rr-is-password="true" value="***" autocomplete="off"><img rrweb-original-src="/a.png" src="/b.png" alt="it\'s > 1"><a data-rrx="1" data-row="2" href="/x?a=1&amp;b=2">go</a></body></html>');
    expect(out).toBe(["<html>", "  <head>", "    <style>a { color: red }</style>", "  </head>", '  <body class="dark">', '    <dialog open="">x</dialog>', '    <input type="text" value="***" autocomplete="off">', '    <img src="/b.png" alt="it\'s > 1">', '    <a data-row="2" href="/x?a=1&amp;b=2">go</a>', "  </body>", "</html>"].join("\n"));
    // An empty stylesheet of the page itself, inside the head, is the page's.
    expect(formatHtml("<html><head><style></style></head></html>")).toContain("<style></style>");
  });

  it("keeps what is inside pre, script, style and textarea as written", () => {
    const pre = "<pre>  a\n    <b>b</b>\n  c</pre>";
    expect(formatHtml(`<div>${pre}</div>`)).toBe(`<div>\n  ${pre}\n</div>`);
    expect(formatHtml("<div><textarea>  one\n  two  </textarea><noscript>if (a < b) {\n  go();\n}</noscript><style>\n.a > .b { }\n</style></div>")).toContain("<textarea>  one\n  two  </textarea>");
    expect(formatHtml("<body><style>\n.a > .b { }\n</style><p>x</p></body>")).toBe("<body>\n  <style>\n.a > .b { }\n</style>\n  <p>x</p>\n</body>");
    // Masked text is text like any other: it is shown as it was recorded.
    expect(formatHtml("<p>**** ******</p>")).toBe("<p>**** ******</p>");
  });

  it("cuts a long stylesheet, a long data URL and a long page, and says so", () => {
    const css = `.a{color:red}`.repeat(1000);
    const sheet = formatHtml(`<head><style>${css}</style></head>`);
    expect(sheet.length).toBeLessThan(4300);
    expect(sheet).toContain(`/* ${(css.length - 4000).toLocaleString("en-US")} more characters not shown */`);
    expect(sheet.endsWith("</style>\n</head>")).toBe(true);
    const img = formatHtml(`<img src="data:image/png;base64,${"A".repeat(5000)}" alt="x">`);
    expect(img.length).toBeLessThan(200);
    expect(img).toContain("... (5,022 characters)");
    expect(img).toContain('alt="x"');
    const long = formatHtml(`<body>${'<div class="row"><span>cell</span></div>'.repeat(40_000)}</body>`);
    expect(long.length).toBeLessThanOrEqual(FORMAT_HTML_MAX);
    expect(long.endsWith(`\n${FORMAT_HTML_CUT}`)).toBe(true);
    expect(formatHtml("<p>short</p>")).not.toContain(FORMAT_HTML_CUT);
  });

  it("gets through markup that is not well formed", () => {
    expect(formatHtml("</div></div><p>a < b</p>")).toBe("</div>\n</div>\n<p>\n  a\n  < b\n</p>");
    expect(formatHtml("<div><pre>never closed")).toBe("<div>\n  <pre>never closed</pre>");
    expect(formatHtml('<div title="unclosed>text')).toBe('<div title="unclosed>text');
    expect(formatHtml("<!-- open")).toBe("<!-- open");
    expect(formatHtml("<div>".repeat(200)).split("\n").every((l) => l.length <= 125)).toBe(true);
  });
});

describe("canvas frames", () => {
  const frame = (id: number, at: number, base64 = "UklGRg==", type = "image/webp") => ({
    type: 3,
    timestamp: at,
    data: { source: 9, id, type: 0, commands: [{ property: "clearRect", args: [0, 0, 300, 150] }, { property: "drawImage", args: [{ rr_type: "ImageBitmap", args: [{ rr_type: "Blob", data: [{ rr_type: "ArrayBuffer", base64 }], type }] }, 0, 0] }] },
  });

  it("reads the picture of a canvas frame, and nothing else", () => {
    expect(canvasFrame(frame(7, 1000))).toEqual({ id: 7, at: 1000, url: "data:image/webp;base64,UklGRg==" });
    expect(canvasFrame(frame(7, 1000, "iVBORw0KGgo=", "image/png"))?.url).toBe("data:image/png;base64,iVBORw0KGgo=");
    // Another source, another event type, a broken payload, and drawing commands recorded one by one.
    expect(canvasFrame({ type: 3, timestamp: 2, data: { source: 0 } })).toBeNull();
    expect(canvasFrame({ type: 5, timestamp: 2, data: frame(7, 2).data })).toBeNull();
    expect(canvasFrame({ type: 3, timestamp: 3, data: null })).toBeNull();
    expect(canvasFrame({ type: 3, timestamp: 4, data: { source: 9, id: 7, type: 0, commands: [{ property: "fillRect", args: [0, 0, 10, 10] }] } })).toBeNull();
  });

  it("takes only a plain image as base64", () => {
    expect(canvasFrame(frame(7, 1, "UklGRg==", "image/svg+xml"))).toBeNull();
    expect(canvasFrame(frame(7, 1, "UklGRg==", "text/html"))).toBeNull();
    expect(canvasFrame(frame(7, 1, 'x") , url("https://evil.example/a'))).toBeNull();
    expect(canvasFrame(frame(7, 1, ""))).toBeNull();
  });

  it("shows each canvas the last picture taken by a moment", () => {
    const frames = addCanvasFrames(new Map(), [frame(7, 1000, "AAAA"), frame(8, 1500, "BBBB"), { type: 3, timestamp: 1600, data: { source: 0 } }]);
    // A later segment, with one picture out of order.
    addCanvasFrames(frames, [frame(7, 3000, "DDDD"), frame(7, 2000, "CCCC")]);
    expect([...frames.keys()]).toEqual([7, 8]);
    const seven = frames.get(7) ?? [];
    expect(seven.map((f) => f.at)).toEqual([1000, 2000, 3000]);
    expect(canvasFrameAt(seven, 999)).toBeNull();
    expect(canvasFrameAt(seven, 1000)?.url).toContain("AAAA");
    expect(canvasFrameAt(seven, 2500)?.url).toContain("CCCC");
    expect(canvasFrameAt(seven, 9000)?.url).toContain("DDDD");
    expect(canvasFrameAt([], 9000)).toBeNull();
  });

  it("starts a canvas with the picture its snapshot carries", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const canvas = (id: number, url: string) => ({ type: 2, id, tagName: "canvas", attributes: { width: 300, rr_dataURL: url }, childNodes: [] });
    const snapshot = { type: 2, timestamp: 500, data: { node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "body", attributes: {}, childNodes: [canvas(7, png), canvas(8, "javascript:alert(1)"), { type: 2, id: 9, tagName: "img", attributes: { rr_dataURL: png }, childNodes: [] }] }] } } };
    expect(snapshotCanvasFrames(snapshot)).toEqual([{ id: 7, at: 500, url: png }]);
    // A canvas added later, and events that carry none.
    const added = { type: 3, timestamp: 900, data: { source: 0, adds: [{ parentId: 2, node: canvas(11, png) }] } };
    expect(snapshotCanvasFrames(added)).toEqual([{ id: 11, at: 900, url: png }]);
    expect(snapshotCanvasFrames({ type: 3, timestamp: 1, data: { source: 2 } })).toEqual([]);
    expect(snapshotCanvasFrames({ type: 4, timestamp: 1, data: null })).toEqual([]);
    const frames = addCanvasFrames(new Map(), [snapshot, frame(7, 1000, "AAAA"), added]);
    expect(canvasFrameAt(frames.get(7) ?? [], 600)?.url).toBe(png);
    expect(canvasFrameAt(frames.get(7) ?? [], 1000)?.url).toContain("AAAA");
    expect(frames.get(11)?.length).toBe(1);
  });

  it("keeps the placeholder that gives a canvas its size", () => {
    expect(placeholderRules(undefined).join(" ")).toContain("canvas {");
  });
});

import { describe, expect, it } from "vitest";
import type { RumReplayEvent } from "./identity";
import { callFailed, currentMark, eventKind, eventTitle, formatClock, isSessionId, pageEvents, parseReplaysQuery, replayClient, replayHref, replayMarks, replaySegmentsPath, replaysHref } from "./replays";

const event = (over: Partial<RumReplayEvent>): RumReplayEvent => ({ timestamp: "2026-12-09T10:00:00.000Z", type: "view", view_id: "v", view_name: "/orders/{id}", view_path: "/orders/42", ...over });

describe("replays URL state", () => {
  it("reads the range and environment, with defaults for anything unknown", () => {
    expect(parseReplaysQuery({})).toEqual({ range: "24h", env: "" });
    expect(parseReplaysQuery({ range: "7d", env: "staging" })).toEqual({ range: "7d", env: "staging" });
    expect(parseReplaysQuery({ range: "30d", env: ["a", "b"] })).toEqual({ range: "24h", env: "a" });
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

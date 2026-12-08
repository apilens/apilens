import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSessions, SESSION_KEY } from "../src/session";
import { uuid } from "../src/util";
import { cleanup, resetPage, start, UUID_V4 } from "./helpers";

const MINUTE = 60_000;

beforeEach(() => {
  resetPage();
  vi.useFakeTimers({ now: new Date("2026-12-08T10:00:00.000Z") });
});
afterEach(cleanup);

describe("session", () => {
  it("creates a UUID v4 session and stores it as one JSON value", () => {
    const session = createSessions(1)();
    expect(session.id).toMatch(UUID_V4);
    expect(sessionStorage.length).toBe(1);
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!)).toEqual({
      id: session.id,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      sampled: true,
      rate: 1,
    });
  });

  it("is reused by the next page load in the same tab", () => {
    const first = createSessions(1)();
    vi.advanceTimersByTime(5 * MINUTE);
    const second = createSessions(1)();
    expect(second.id).toBe(first.id);
    expect(second.startedAt).toBe(first.startedAt);
    expect(second.lastActivityAt).toBe(Date.now());
  });

  it("stays the same object while it is active", () => {
    const touch = createSessions(1);
    const session = touch();
    vi.advanceTimersByTime(14 * MINUTE);
    expect(touch()).toBe(session);
    vi.advanceTimersByTime(14 * MINUTE);
    expect(touch()).toBe(session);
  });

  it("expires after 15 minutes without activity", () => {
    const touch = createSessions(1);
    const first = touch();
    vi.advanceTimersByTime(15 * MINUTE + 1);
    const second = touch();
    expect(second.id).not.toBe(first.id);
    expect(second.id).toMatch(UUID_V4);
    expect(second.startedAt).toBe(Date.now());
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!).id).toBe(second.id);
  });

  it("expires 4 hours after it started, however active", () => {
    const touch = createSessions(1);
    const first = touch();
    for (let elapsed = 0; elapsed < 240; elapsed += 10) {
      expect(touch().id).toBe(first.id);
      vi.advanceTimersByTime(10 * MINUTE);
    }
    expect(touch().id).toBe(first.id); // exactly 4 h
    vi.advanceTimersByTime(1);
    expect(touch().id).not.toBe(first.id);
  });

  it("a stored session past its idle limit is not picked up", () => {
    const first = createSessions(1)();
    vi.advanceTimersByTime(16 * MINUTE);
    expect(createSessions(1)().id).not.toBe(first.id);
  });

  it("lives in memory when sessionStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    const touch = createSessions(1);
    const session = touch();
    expect(session.id).toMatch(UUID_V4);
    vi.advanceTimersByTime(MINUTE);
    expect(touch().id).toBe(session.id);
    vi.advanceTimersByTime(16 * MINUTE);
    expect(touch().id).not.toBe(session.id);
  });

  it("replaces a stored value it cannot trust", () => {
    for (const junk of ["{not json", '{"id":"abc","startedAt":1,"lastActivityAt":1,"sampled":true,"rate":1}', "null", "42"]) {
      sessionStorage.setItem(SESSION_KEY, junk);
      const session = createSessions(1)();
      expect(session.id).toMatch(UUID_V4);
      expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!).id).toBe(session.id);
    }
  });

  it("writes no cookie and nothing to localStorage", async () => {
    const { rum, app } = start();
    await fetch("/api/orders");
    rum.captureError(new Error("boom"));
    await rum.flush();
    expect(app).toHaveBeenCalledTimes(1);
    expect(document.cookie).toBe("");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(1);
  });

  it("exposes the session id on the client and sends it with the batch", async () => {
    const { rum, batches } = start();
    await rum.flush();
    expect(rum.sessionId).toMatch(UUID_V4);
    expect(batches()[0].session_id).toBe(rum.sessionId);
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!).id).toBe(rum.sessionId);
  });

  it("restarts the current view under a new session after the idle limit", async () => {
    const { rum, batches } = start();
    const firstSession = rum.sessionId;
    await rum.flush();
    vi.advanceTimersByTime(16 * MINUTE);

    rum.captureError(new Error("after the break"));
    await rum.flush();

    expect(rum.sessionId).not.toBe(firstSession);
    const [before, after] = batches();
    expect(batches()).toHaveLength(2);
    expect(before.session_id).toBe(firstSession);
    expect(after.session_id).toBe(rum.sessionId);
    const [view, error] = after.events;
    expect(view).toMatchObject({ type: "view", navigation_type: "restore", view_name: "/orders/{id}", view_path: "/orders/42" });
    expect(view.view_id).not.toBe(before.events[0].view_id);
    expect(error).toMatchObject({ type: "error", view_id: view.view_id });
  });

  it("never mixes two sessions in one batch", async () => {
    const { rum, batches } = start();
    rum.captureError(new Error("one"));
    vi.advanceTimersByTime(16 * MINUTE);
    rum.captureError(new Error("two"));
    await rum.flush();
    const sent = batches();
    expect(sent).toHaveLength(2);
    expect(sent[0].session_id).not.toBe(sent[1].session_id);
    expect(sent[0].events.map((e) => e.type)).toEqual(["view", "error"]);
    expect(sent[1].events.map((e) => e.type)).toEqual(["view", "error"]);
    expect(new Set(sent[0].events.map((e) => e.view_id)).size).toBe(1);
    expect(sent[1].events[0].view_id).not.toBe(sent[0].events[0].view_id);
  });
});

describe("uuid", () => {
  it("uses crypto.getRandomValues when randomUUID is missing (insecure context)", () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 255;
      return bytes;
    });
    vi.stubGlobal("crypto", { getRandomValues });
    const id = uuid();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(id).toMatch(UUID_V4);
  });

  it("still returns a v4 UUID with no crypto at all", () => {
    vi.stubGlobal("crypto", undefined);
    const a = uuid();
    const b = uuid();
    expect(a).toMatch(UUID_V4);
    expect(b).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });
});

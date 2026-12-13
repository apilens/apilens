import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_KEY } from "../src/session";
import { cleanup, resetPage, setVisibility, start, stubBeacon, tick, UUID_V4 } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

describe("session sampling", () => {
  it("a session that is sampled out sends nothing and patches nothing", async () => {
    const pushState = history.pushState;
    const xhrSend = XMLHttpRequest.prototype.send;
    const beacon = stubBeacon(true);
    const listen = vi.spyOn(window, "addEventListener");
    const { rum, app, ingest, pageFetch } = start({ sessionSampleRate: 0, flushIntervalMs: 100 });

    expect(window.fetch).toBe(pageFetch);
    expect(history.pushState).toBe(pushState);
    expect(Object.prototype.hasOwnProperty.call(history, "pushState")).toBe(false);
    expect(XMLHttpRequest.prototype.send).toBe(xhrSend);
    expect(listen).not.toHaveBeenCalled();

    await fetch("/api/orders", { headers: { "x-a": "1" } });
    expect(app.mock.calls[0][1]).toEqual({ headers: { "x-a": "1" } }); // no traceparent
    rum.captureError(new Error("boom"));
    rum.startView("/manual");
    window.dispatchEvent(new ErrorEvent("error", { error: new Error("uncaught"), message: "uncaught" }));
    history.pushState({}, "", "/somewhere/else");
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rum.flush();
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));
    await tick();

    expect(ingest).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    expect(rum.sessionId).toMatch(UUID_V4);
  });

  it("decides once per session and keeps the decision with it", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9);
    const out = start({ sessionSampleRate: 0.5 });
    const sessionId = out.rum.sessionId;
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!)).toMatchObject({ id: sessionId, sampled: false, rate: 0.5 });
    out.rum.shutdown();

    // Next page load in the same tab: the dice would now say yes, the session still says no.
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const again = start({ sessionSampleRate: 0.5 });
    expect(again.rum.sessionId).toBe(sessionId);
    again.rum.captureError(new Error("boom"));
    await again.rum.flush();
    expect(again.ingest).not.toHaveBeenCalled();
  });

  it("a sampled session carries the rate it was sampled at on every batch", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const { rum, batches } = start({ sessionSampleRate: 0.25 });
    await rum.flush();
    rum.captureError(new Error("boom"));
    await rum.flush();
    expect(batches().map((b) => b.sample_rate)).toEqual([0.25, 0.25]);
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY)!)).toMatchObject({ sampled: true, rate: 0.25 });
  });

  it("defaults to every session and clamps a rate out of range", async () => {
    const a = start();
    await a.rum.flush();
    expect(a.batches()[0].sample_rate).toBe(1);
    a.rum.shutdown();
    sessionStorage.clear();

    const b = start({ sessionSampleRate: 7 });
    await b.rum.flush();
    expect(b.batches()[0].sample_rate).toBe(1);
  });

  it("a session that renews into an unsampled one stops recording and stops adding traceparent", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-08T10:00:00.000Z"), toFake: ["Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const { rum, app, batches } = start({ sessionSampleRate: 0.5 });
    await fetch("/api/one");
    expect(new Headers(app.mock.calls[0][1]?.headers).get("traceparent")).toBeTruthy();
    await tick();
    await rum.flush();
    const sentBefore = batches().length;

    vi.spyOn(Math, "random").mockReturnValue(0.9);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    const init = { headers: { "x-a": "1" } };
    await fetch("/api/two", init);
    expect(app.mock.calls[1][1]).toBe(init);
    rum.captureError(new Error("boom"));
    await tick();
    await rum.flush();
    expect(batches()).toHaveLength(sentBefore);
  });
});

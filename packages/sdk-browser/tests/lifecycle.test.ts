import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { init, type RumEvent } from "../src/index";
import { cleanup, INGEST, KEY, resetPage, setVisibility, start, stubBeacon, tick } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

describe("init", () => {
  it("returns the first client when called twice, and ignores the second options", async () => {
    const { rum, batches } = start({ environment: "production" });
    const again = init({ key: "apl_pub_other", endpoint: "https://other.example.com", environment: "staging" });
    expect(again).toBe(rum);
    await rum.flush();
    expect(batches()).toHaveLength(1); // one client: one view, one set of patches
    expect(batches()[0].environment).toBe("production");
    expect(batches()[0].events).toHaveLength(1);
  });

  it("starts a new client after shutdown", () => {
    const first = start();
    first.rum.shutdown();
    const second = start();
    expect(second.rum).not.toBe(first.rum);
    expect(second.rum.sessionId).toBe(first.rum.sessionId); // same tab, same session
  });

  it("an old client's shutdown does not take the new one with it", () => {
    const first = start();
    first.rum.shutdown();
    const second = start();
    first.rum.shutdown();
    expect(init({ key: KEY, endpoint: INGEST })).toBe(second.rum);
  });

  it.each([
    ["no key", { key: "" }],
    ["no endpoint", { endpoint: "" }],
  ])("with %s it warns once, does nothing and patches nothing", async (_label, options) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { rum, ingest, pageFetch } = start(options);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("key");
    expect(rum.sessionId).toBe("");
    expect(window.fetch).toBe(pageFetch);
    rum.captureError(new Error("x"));
    rum.startView("/x");
    await rum.flush();
    rum.shutdown();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("does not throw when called with nothing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => init(undefined as never)).not.toThrow();
    expect(() => init(null as never)).not.toThrow();
  });

  it("does not throw on an endpoint that is not a URL", async () => {
    const { rum, ingest, pageFetch } = start({ endpoint: "http://[not a url" });
    expect(rum.sessionId).toBe("");
    expect(window.fetch).toBe(pageFetch);
    await rum.flush();
    expect(ingest).not.toHaveBeenCalled();
  });

  it("starts the first page view at navigation start, which web vitals count from", async () => {
    const origin = Date.now() - 1500;
    vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(origin);
    const { ofType } = start();
    const [first] = await ofType("view");
    expect(Date.parse(first.timestamp)).toBe(origin);
  });

  it("does not throw when sessionStorage is not available", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    const { rum, ofType } = start();
    expect(rum.sessionId).not.toBe("");
    expect(await ofType("view")).toHaveLength(1);
  });
});

describe("shutdown", () => {
  it("puts fetch, XMLHttpRequest and history back exactly as they were", () => {
    const xhr = XMLHttpRequest.prototype;
    const before = {
      open: xhr.open,
      send: xhr.send,
      setRequestHeader: xhr.setRequestHeader,
      pushState: history.pushState,
      replaceState: history.replaceState,
      ownPush: Object.prototype.hasOwnProperty.call(history, "pushState"),
      ownReplace: Object.prototype.hasOwnProperty.call(history, "replaceState"),
      ownFetch: Object.getOwnPropertyDescriptor(window, "fetch"),
    };
    const { rum, pageFetch } = start();
    // Same kind of property as the page's fetch `start` installed; only the value differs while patched.
    before.ownFetch = { ...Object.getOwnPropertyDescriptor(window, "fetch"), value: pageFetch };

    // It did patch them.
    expect(window.fetch).not.toBe(pageFetch);
    expect(xhr.open).not.toBe(before.open);
    expect(xhr.send).not.toBe(before.send);
    expect(xhr.setRequestHeader).not.toBe(before.setRequestHeader);
    expect(history.pushState).not.toBe(before.pushState);
    expect(history.replaceState).not.toBe(before.replaceState);

    rum.shutdown();

    expect(window.fetch).toBe(pageFetch);
    expect(Object.getOwnPropertyDescriptor(window, "fetch")).toEqual(before.ownFetch);
    expect(xhr.open).toBe(before.open);
    expect(xhr.send).toBe(before.send);
    expect(xhr.setRequestHeader).toBe(before.setRequestHeader);
    expect(history.pushState).toBe(before.pushState);
    expect(history.replaceState).toBe(before.replaceState);
    expect(Object.prototype.hasOwnProperty.call(history, "pushState")).toBe(before.ownPush);
    expect(Object.prototype.hasOwnProperty.call(history, "replaceState")).toBe(before.ownReplace);
  });

  it("leaves alone a patch someone else put on top of ours", async () => {
    const { rum, app } = start();
    const ours = window.fetch;
    const theirs = vi.fn((...args: Parameters<typeof fetch>) => ours(...args));
    window.fetch = theirs as typeof fetch;
    rum.shutdown();
    expect(window.fetch).toBe(theirs);
    await fetch("/api/still-works");
    expect(app).toHaveBeenCalledTimes(1);
    expect(app.mock.calls[0]).toEqual(["/api/still-works"]); // passes straight through: no header, no event
  });

  it("removes every listener it added", () => {
    const targets = [window, document] as const;
    const added = targets.map((t) => vi.spyOn(t, "addEventListener"));
    const removed = targets.map((t) => vi.spyOn(t, "removeEventListener"));
    const { rum } = start();
    const listeners = added.map((spy) => spy.mock.calls.map((call) => [call[0], call[1], call[2]]));
    expect(listeners[0].map((l) => l[0]).sort()).toEqual(["error", "pagehide", "pageshow", "popstate", "unhandledrejection"]);
    expect(listeners[1].map((l) => l[0])).toEqual(["visibilitychange"]);

    rum.shutdown();
    for (let i = 0; i < targets.length; i++) {
      expect(removed[i].mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual(expect.arrayContaining(listeners[i]));
      expect(removed[i].mock.calls).toHaveLength(listeners[i].length);
    }
  });

  it("sends what is queued, then nothing more", async () => {
    vi.useFakeTimers();
    const beacon = stubBeacon(true);
    const { rum, ingest, app, batches } = start({ flushIntervalMs: 1000 });
    rum.captureError(new Error("last words"));
    rum.shutdown();
    await vi.advanceTimersByTimeAsync(0);
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(batches()[0].events.map((e) => e.type)).toEqual(["view", "error"]);

    window.dispatchEvent(new ErrorEvent("error", { error: new Error("after"), message: "after" }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: new Error("after") }));
    history.pushState({}, "", "/after/1");
    window.dispatchEvent(new Event("popstate"));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    rum.captureError(new Error("after"));
    rum.startView("/after");
    rum.setAttributes({ a: "b" });
    await fetch("/api/after");
    await rum.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(beacon).not.toHaveBeenCalled();
    expect(app.mock.calls).toEqual([["/api/after"]]);
  });

  it("can be called twice", () => {
    const { rum } = start();
    rum.shutdown();
    expect(() => rum.shutdown()).not.toThrow();
  });
});

describe("beforeSend", () => {
  it("runs on every event, last, and what it returns is what is sent", async () => {
    const seen: RumEvent[] = [];
    const { rum, ofType, events } = start({
      beforeSend(event) {
        seen.push(JSON.parse(JSON.stringify(event)));
        if (event.type === "error") {
          const scrub = (text: string): string => text.replace(/\d{16}/g, "[card]");
          return { ...event, message: scrub(event.message), stack: event.stack && scrub(event.stack) };
        }
        if (event.type === "resource") event.url_path = "/scrubbed"; // changing it in place works too
        return event;
      },
    });
    rum.setAttributes({ plan: "pro" });
    rum.captureError(new Error("card 4111111111111111 declined"), { attributes: { step: "pay" } });
    await fetch("/api/pay/4111111111111111");

    expect((await ofType("error"))[0].message).toBe("card [card] declined");
    expect((await ofType("resource"))[0].url_path).toBe("/scrubbed");
    expect(seen.map((e) => e.type)).toEqual(["view", "error", "resource"]);
    // It sees the finished event: truncated, with attributes merged.
    expect(seen[1]).toMatchObject({ attributes: { plan: "pro", step: "pay" }, view_name: "/orders/{id}", handled: true });
    expect(JSON.stringify(await events())).not.toContain("4111111111111111");
  });

  it("discards an event when it returns null", async () => {
    const { rum, events } = start({ beforeSend: (event) => (event.type === "error" ? null : event) });
    rum.captureError(new Error("secret"));
    await fetch("/api/orders");
    expect((await events()).map((e) => e.type)).toEqual(["view", "resource"]);
  });

  it("a discarded event is not a drop", async () => {
    const { rum, batches } = start({ beforeSend: (event) => (event.type === "error" ? null : event) });
    rum.captureError(new Error("secret"));
    await rum.flush();
    expect(batches()[0]).not.toHaveProperty("dropped");
  });

  it("sends the event unchanged when it returns nothing", async () => {
    const { rum, ofType } = start({ beforeSend: () => undefined });
    rum.captureError(new Error("kept"));
    expect((await ofType("error"))[0].message).toBe("kept");
  });

  it("sends the event unchanged when it throws, and the page does not see the exception", async () => {
    const beforeSend = vi.fn(() => {
      throw new Error("bug in the host's hook");
    });
    const { rum, events } = start({ beforeSend });
    expect(() => rum.captureError(new Error("kept"))).not.toThrow();
    await expect(fetch("/api/orders")).resolves.toMatchObject({ status: 200 });
    expect((await events()).map((e) => e.type)).toEqual(["view", "error", "resource"]);
    expect(beforeSend).toHaveBeenCalledTimes(3);
  });
});

describe("setAttributes", () => {
  it("adds the attributes to every later event, as strings", async () => {
    const { rum, events } = start();
    rum.setAttributes({ plan: "pro", seats: 12, beta: true, nested: { a: 1 } });
    rum.captureError(new Error("x"));
    await fetch("/api/orders");
    rum.startView("/next");
    const [first, ...rest] = await events();
    expect(first).not.toHaveProperty("attributes"); // sent before they were set
    expect(rest).toHaveLength(3);
    for (const event of rest) {
      expect(event.attributes).toEqual({ plan: "pro", seats: "12", beta: "true", nested: '{"a":1}' });
    }
  });

  it("merges, and null or undefined removes a key", async () => {
    const { rum, ofType } = start();
    rum.setAttributes({ plan: "pro", team: "core" });
    rum.setAttributes({ plan: "free", team: null, region: "eu", gone: undefined });
    rum.captureError(new Error("x"));
    expect((await ofType("error"))[0].attributes).toEqual({ plan: "free", region: "eu" });
  });

  it("keeps at most 20 keys and cuts values to 256 characters", async () => {
    const { rum, ofType } = start();
    rum.setAttributes(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])));
    rum.setAttributes({ k0: "v".repeat(1000), k25: "late" });
    rum.captureError(new Error("x"), { attributes: { extra: "no room", k1: "override" } });
    const { attributes } = (await ofType("error"))[0];
    expect(Object.keys(attributes!)).toEqual(Array.from({ length: 20 }, (_, i) => `k${i}`));
    expect(attributes!.k0).toBe("v".repeat(256));
    expect(attributes!.k1).toBe("override");
  });

  it("attributes given to captureError stay on that one error", async () => {
    const { rum, ofType } = start();
    rum.captureError(new Error("one"), { attributes: { step: "pay" } });
    rum.captureError(new Error("two"));
    const [one, two] = await ofType("error");
    expect(one.attributes).toEqual({ step: "pay" });
    expect(two).not.toHaveProperty("attributes");
  });

  it("does not throw on a value that is not an object", () => {
    const { rum } = start();
    expect(() => rum.setAttributes(null as never)).not.toThrow();
    expect(() => rum.setAttributes("x" as never)).not.toThrow();
  });
});

describe("the host page", () => {
  it("never sees an exception from a hook it gave us", async () => {
    const { rum, ofType } = start({
      viewName: () => {
        throw new Error("bug in viewName");
      },
    });
    expect(() => history.pushState({}, "", "/customers/7")).not.toThrow();
    expect(() => rum.startView()).not.toThrow();
    expect((await ofType("view")).map((v) => v.view_name)).toEqual(["/orders/{id}", "/customers/{id}", "/customers/{id}"]);
  });

  it("still gets its own fetch errors", async () => {
    const { app, ofType } = start();
    const failure = new TypeError("Failed to fetch");
    app.mockRejectedValueOnce(failure);
    await expect(fetch("/api/orders")).rejects.toBe(failure);
    expect((await ofType("resource"))[0].status_code).toBe(0);
  });

  it("does not add global names", () => {
    const before = Object.keys(window);
    const { rum } = start();
    rum.shutdown();
    expect(Object.keys(window).filter((key) => !before.includes(key))).toEqual([]);
  });
});

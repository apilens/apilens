import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_BODY_BYTES } from "../src/client";
import type { RumEvent } from "../src/index";
import { beaconBatches, cleanup, INGEST, KEY, resetPage, setVisibility, start, stubBeacon, tick } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** Every post carries its batch's idempotency key as the last query parameter. */
const IDEMPOTENCY = /&idempotency_key=([0-9a-f]{32})$/;
const idempotencyKeyOf = (url: unknown): string => {
  const match = IDEMPOTENCY.exec(String(url));
  expect(match, `no idempotency_key in ${String(url)}`).not.toBeNull();
  return match![1];
};
/** The URL without the idempotency key, after checking that it is there. */
const endpointOf = (url: unknown): string => {
  idempotencyKeyOf(url);
  return String(url).replace(IDEMPOTENCY, "");
};

function bigError(i: number): Error {
  const error = new Error(`big ${i}`);
  error.stack = `Error: big ${i}\n    at f${i} (https://app.example.com/a.js:1:1)\n${"x".repeat(9000)}`;
  return error;
}

describe("transport", () => {
  it("posts to `${endpoint}/v1/rum?key=...` as text/plain with keepalive and no credentials", async () => {
    const { rum, ingest } = start({ environment: "production", release: "web@1.4.2" });
    await rum.flush();
    expect(ingest).toHaveBeenCalledTimes(1);
    const [url, init] = ingest.mock.calls[0];
    expect(endpointOf(url)).toBe(`${INGEST}/v1/rum?key=${KEY}`);
    expect(init).toEqual({
      method: "POST",
      body: expect.any(String),
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      keepalive: true,
      credentials: "omit",
      mode: "cors",
    });
    const body = JSON.parse(init!.body as string);
    expect(body).toEqual({
      sdk: "apilens-browser-sdk/0.2.0",
      environment: "production",
      release: "web@1.4.2",
      session_id: rum.sessionId,
      sample_rate: 1,
      events: [expect.objectContaining({ type: "view" })],
    });
  });

  it.each([
    ["https://ingest.example.com/", "https://ingest.example.com/v1/rum?key=apl_pub_test"],
    ["https://ingest.example.com/v1/rum", "https://ingest.example.com/v1/rum?key=apl_pub_test"],
    ["https://ingest.example.com/v1/rum/", "https://ingest.example.com/v1/rum?key=apl_pub_test"],
    ["https://example.com/telemetry", "https://example.com/telemetry/v1/rum?key=apl_pub_test"],
    ["/apilens", "https://app.example.com/apilens/v1/rum?key=apl_pub_test"],
  ])("endpoint %s posts to %s", async (endpoint, url) => {
    const { rum, ingest } = start({ endpoint });
    await rum.flush();
    expect(endpointOf(ingest.mock.calls[0][0])).toBe(url);
  });

  it("URL-encodes the key", async () => {
    const { rum, ingest } = start({ key: "apl_pub_a&b=c" });
    await rum.flush();
    expect(endpointOf(ingest.mock.calls[0][0])).toBe(`${INGEST}/v1/rum?key=apl_pub_a%26b%3Dc`);
  });

  it("sends nothing when there is nothing to send", async () => {
    const { rum, ingest } = start();
    await rum.flush();
    await rum.flush();
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("flushes on the interval", async () => {
    vi.useFakeTimers();
    const { rum, ingest } = start({ flushIntervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(4999);
    expect(ingest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ingest).toHaveBeenCalledTimes(1);
    rum.captureError(new Error("later"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(ingest).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20000);
    expect(ingest).toHaveBeenCalledTimes(2);
  });

  it("flushes as soon as the queue reaches maxBatchEvents", async () => {
    const { rum, ingest, batches } = start({ maxBatchEvents: 5 });
    for (let i = 0; i < 3; i++) rum.captureError(new Error(`e${i}`));
    await tick();
    expect(ingest).not.toHaveBeenCalled(); // view + 3 errors
    rum.captureError(new Error("e3"));
    await tick();
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(batches()[0].events).toHaveLength(5);
  });

  it("never puts more than maxBatchEvents in one batch", async () => {
    const { rum, ingest, batches } = start({ maxBatchEvents: 5 });
    let release!: () => void;
    ingest.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = () => resolve(new Response("{}", { status: 200 })))),
    );
    for (let i = 0; i < 16; i++) rum.captureError(new Error(`e${i}`));
    await tick(); // the first batch is out and unanswered
    expect(ingest).toHaveBeenCalledTimes(1);
    release();
    await rum.flush();
    expect(batches().map((b) => b.events.length)).toEqual([5, 5, 5, 2]);
  });

  it("splits what is queued into bodies under 48 KiB, and flushes on size before the timer", async () => {
    const { rum, ingest, batches } = start();
    for (let i = 0; i < 12; i++) rum.captureError(bigError(i));
    await tick();
    expect(ingest).toHaveBeenCalled(); // 12 events is far from maxBatchEvents: this was the size trigger
    await rum.flush();

    const bodies = ingest.mock.calls.map((call) => call[1]!.body as string);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) expect(bytes(body)).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(MAX_BODY_BYTES).toBe(48 * 1024);
    const errors = batches().flatMap((b) => b.events).filter((e) => e.type === "error");
    expect(errors.map((e) => (e as { message: string }).message)).toEqual(Array.from({ length: 12 }, (_, i) => `big ${i}`));
    // every body is as full as it can be: no batch could have taken the next event
    expect(batches().slice(0, -1).every((b) => b.events.length >= 4)).toBe(true);
  });

  it("counts multi-byte text by its UTF-8 size", async () => {
    const { rum, ingest } = start();
    for (let i = 0; i < 8; i++) {
      const error = new Error(`wide ${i}`);
      error.stack = `at f${i} (a.js)\n${"界".repeat(8000)}`; // 3 bytes per character
      rum.captureError(error);
    }
    await rum.flush();
    const bodies = ingest.mock.calls.map((call) => call[1]!.body as string);
    expect(bodies.length).toBeGreaterThan(1);
    for (const body of bodies) expect(bytes(body)).toBeLessThanOrEqual(MAX_BODY_BYTES);
  });

  it("drops a single event over the limit as event_too_large and says so on the next batch", async () => {
    const beforeSend = (event: RumEvent): RumEvent =>
      event.type === "error" && event.message === "huge" ? { ...event, stack: "y".repeat(60 * 1024) } : event;
    const { rum, batches } = start({ beforeSend });
    rum.captureError(new Error("huge"));
    rum.captureError(new Error("small"));
    await rum.flush();
    const [batch] = batches();
    expect(batch.events.map((e) => e.type)).toEqual(["view", "error"]);
    expect(batch.events[1]).toMatchObject({ message: "small" });
    expect(batch.dropped).toEqual({ event_too_large: 1 });
  });

  it("caps the queue at 500 events, dropping the oldest as queue_full", async () => {
    const { rum, ingest, batches } = start({ maxBatchEvents: 50 });
    let release!: () => void;
    ingest.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = () => resolve(new Response("{}", { status: 200 })))),
    );
    // 1 view + 49 resources fill the first batch, which then hangs; 560 more pile up behind it.
    for (let i = 0; i < 609; i++) await fetch(`/api/items/${i}`);
    await tick();
    expect(ingest).toHaveBeenCalledTimes(1);

    release();
    await rum.flush();
    const sent = batches();
    const paths = sent.flatMap((b) => b.events).flatMap((e) => (e.type === "resource" ? [e.url_path] : []));
    expect(paths).toHaveLength(49 + 500);
    expect(paths[48]).toBe("/api/items/48");
    expect(paths[49]).toBe("/api/items/109"); // 49..108, the oldest 60 in the queue, are gone
    expect(paths[paths.length - 1]).toBe("/api/items/608");
    expect(sent[1].dropped).toEqual({ queue_full: 60 });
    expect(sent.slice(2).every((b) => b.dropped === undefined)).toBe(true);
  });

  describe("when the page is hidden", () => {
    it("uses sendBeacon with a text/plain Blob", async () => {
      const beacon = stubBeacon(true);
      const { rum, ingest } = start();
      rum.captureError(new Error("before leaving"));
      setVisibility("hidden");

      expect(ingest).not.toHaveBeenCalled();
      expect(beacon).toHaveBeenCalledTimes(1);
      const [url, blob] = beacon.mock.calls[0];
      expect(endpointOf(url)).toBe(`${INGEST}/v1/rum?key=${KEY}`);
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.type.toLowerCase()).toBe("text/plain;charset=utf-8");
      const [batch] = await beaconBatches(beacon);
      expect(batch.session_id).toBe(rum.sessionId);
      expect(batch.events.map((e) => e.type)).toEqual(["view", "error"]);
    });

    it("flushes on pagehide even when the page still says it is visible (Safari)", async () => {
      const beacon = stubBeacon(true);
      const { ingest } = start();
      window.dispatchEvent(new Event("pagehide"));
      expect(beacon).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event("pagehide"));
      setVisibility("hidden");
      expect(beacon).toHaveBeenCalledTimes(1); // nothing left
      expect(ingest).not.toHaveBeenCalled();
    });

    it("falls back to fetch with keepalive when sendBeacon refuses", async () => {
      const beacon = stubBeacon(false);
      const { ingest, batches } = start();
      setVisibility("hidden");
      expect(beacon).toHaveBeenCalledTimes(1);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(ingest.mock.calls[0][1]).toMatchObject({ keepalive: true, credentials: "omit" });
      expect(batches()[0].events).toHaveLength(1);
    });

    it("falls back to fetch when sendBeacon is missing or throws", async () => {
      Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: undefined });
      const first = start();
      setVisibility("hidden");
      expect(first.ingest).toHaveBeenCalledTimes(1);
      first.rum.shutdown();

      resetPage();
      const beacon = stubBeacon(true);
      beacon.mockImplementation(() => {
        throw new Error("blocked");
      });
      const second = start();
      setVisibility("hidden");
      expect(second.ingest).toHaveBeenCalledTimes(1);
    });

    it("sends what is recorded while hidden right away, in one beacon per task", async () => {
      const beacon = stubBeacon(true);
      const { rum } = start();
      setVisibility("hidden");
      expect(beacon).toHaveBeenCalledTimes(1);
      rum.captureError(new Error("late one"));
      rum.captureError(new Error("late two"));
      await tick();
      expect(beacon).toHaveBeenCalledTimes(2);
      const sent = await beaconBatches(beacon);
      expect(sent[1].events.map((e) => (e as { message: string }).message)).toEqual(["late one", "late two"]);
    });

    it("splits a hidden flush into several beacons under 48 KiB", async () => {
      const beacon = stubBeacon(true);
      const { rum, ingest } = start();
      ingest.mockImplementation(() => new Promise<Response>(() => {})); // the size-triggered send never answers
      for (let i = 0; i < 12; i++) rum.captureError(bigError(i));
      await tick();
      expect(ingest).toHaveBeenCalledTimes(1);
      setVisibility("hidden");
      const sizes = beacon.mock.calls.map((call) => call[1].size);
      expect(sizes.length).toBeGreaterThanOrEqual(2);
      for (const size of sizes) expect(size).toBeLessThanOrEqual(MAX_BODY_BYTES);
      const total = (await beaconBatches(beacon)).reduce((n, b) => n + b.events.length, 0) +
        JSON.parse(ingest.mock.calls[0][1]!.body as string).events.length;
      expect(total).toBe(13);
    });

    it("never listens for unload or beforeunload", () => {
      const onWindow = vi.spyOn(window, "addEventListener");
      const onDocument = vi.spyOn(document, "addEventListener");
      start({ trackVitals: true });
      const types = [...onWindow.mock.calls, ...onDocument.mock.calls].map((call) => call[0]);
      expect(types).toEqual(expect.arrayContaining(["pagehide", "visibilitychange"]));
      expect(types).not.toContain("unload");
      expect(types).not.toContain("beforeunload");
    });
  });

  describe("failures", () => {
    it("retries a batch once after a network error, then counts it as send_failed", async () => {
      const { rum, ingest, batches } = start();
      rum.captureError(new Error("one"));
      ingest.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch"));

      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(1);
      await rum.flush(); // the retry, with the same events
      expect(ingest).toHaveBeenCalledTimes(2);
      expect(batches()[1].events).toEqual(batches()[0].events);
      await rum.flush(); // nothing left: no third attempt
      expect(ingest).toHaveBeenCalledTimes(2);

      rum.captureError(new Error("two"));
      await rum.flush();
      expect(batches()[2].events.map((e) => (e as { message: string }).message)).toEqual(["two"]);
      expect(batches()[2].dropped).toEqual({ send_failed: 2 });

      rum.captureError(new Error("three"));
      await rum.flush();
      expect(batches()[3]).not.toHaveProperty("dropped");
    });

    it("sends the idempotency key in the URL, never as a header (no preflight)", async () => {
      const { rum, ingest } = start();
      await rum.flush();
      const [url, init] = ingest.mock.calls[0];
      expect(idempotencyKeyOf(url)).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
      expect(init!.headers).toEqual({ "Content-Type": "text/plain;charset=UTF-8" });
    });

    it("gives each batch its own idempotency key", async () => {
      const { rum, ingest } = start();
      await rum.flush();
      rum.captureError(new Error("next"));
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(2);
      expect(idempotencyKeyOf(ingest.mock.calls[0][0])).not.toBe(idempotencyKeyOf(ingest.mock.calls[1][0]));
    });

    it("sends a retry with the same idempotency key and only its own events", async () => {
      const { rum, ingest, batches } = start();
      rum.captureError(new Error("one"));
      ingest.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await rum.flush();
      rum.captureError(new Error("newer")); // queued behind the batch that failed
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(3);
      const keys = ingest.mock.calls.map((call) => idempotencyKeyOf(call[0]));
      expect(keys[1]).toBe(keys[0]);
      expect(batches()[1].events).toEqual(batches()[0].events);
      expect(keys[2]).not.toBe(keys[0]);
      expect(batches()[2].events.map((e) => (e as { message: string }).message)).toEqual(["newer"]);
    });

    it("retries a 409 idempotency_conflict with the same key", async () => {
      const { rum, ingest, batches } = start();
      ingest.mockResolvedValueOnce(
        new Response('{"error":"idempotency_conflict"}', { status: 409, headers: { "Retry-After": "1" } }),
      );
      await rum.flush();
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(2);
      expect(idempotencyKeyOf(ingest.mock.calls[1][0])).toBe(idempotencyKeyOf(ingest.mock.calls[0][0]));
      expect(batches()[1].events).toEqual(batches()[0].events);
      rum.captureError(new Error("next"));
      await rum.flush();
      expect(batches()[2]).not.toHaveProperty("dropped");
    });

    it.each([500, 503, 429])("retries after a %i", async (status) => {
      const { rum, ingest, batches } = start();
      ingest.mockResolvedValueOnce(new Response("busy", { status }));
      await rum.flush();
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(2);
      expect(batches()[1].events).toEqual(batches()[0].events);
      expect(batches()[1]).not.toHaveProperty("dropped");
      rum.captureError(new Error("next"));
      await rum.flush();
      expect(batches()[2]).not.toHaveProperty("dropped"); // the retry was accepted: nothing was lost
    });

    it("does not try again on every new event while the endpoint is failing", async () => {
      const { rum, ingest } = start({ maxBatchEvents: 3 });
      ingest.mockRejectedValue(new TypeError("offline"));
      for (let i = 0; i < 10; i++) rum.captureError(new Error(`e${i}`));
      await tick();
      await tick();
      expect(ingest).toHaveBeenCalledTimes(1); // the next attempt waits for the timer
    });

    it("the retry waits for the next interval", async () => {
      vi.useFakeTimers();
      const { ingest } = start({ flushIntervalMs: 5000 });
      ingest.mockRejectedValueOnce(new TypeError("offline"));
      await vi.advanceTimersByTimeAsync(5000);
      expect(ingest).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4999);
      expect(ingest).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ingest).toHaveBeenCalledTimes(2);
    });

    it("drops a batch the endpoint rejects (4xx) without retrying, as `rejected`", async () => {
      const { rum, ingest, batches } = start();
      rum.captureError(new Error("one"));
      ingest.mockResolvedValueOnce(new Response('{"error":"bad_request"}', { status: 400 }));
      await rum.flush();
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(1);
      rum.captureError(new Error("two"));
      await rum.flush();
      expect(batches()[1].events).toHaveLength(1);
      expect(batches()[1].dropped).toEqual({ rejected: 2 });
    });

    it.each([401, 403])("stops for the rest of the page after a %i", async (status) => {
      vi.useFakeTimers();
      const beacon = stubBeacon(true);
      const { rum, ingest, app, pageFetch } = start({ flushIntervalMs: 1000 });
      ingest.mockResolvedValueOnce(new Response('{"error":"origin_not_allowed"}', { status }));
      await rum.flush();
      expect(ingest).toHaveBeenCalledTimes(1);

      rum.captureError(new Error("after"));
      rum.startView("/after");
      await fetch("/api/orders");
      await rum.flush();
      await vi.advanceTimersByTimeAsync(10_000);
      setVisibility("hidden");
      window.dispatchEvent(new Event("pagehide"));

      expect(ingest).toHaveBeenCalledTimes(1);
      expect(beacon).not.toHaveBeenCalled();
      expect(window.fetch).toBe(pageFetch); // patches are gone too
      expect(app.mock.calls[0]).toEqual(["/api/orders"]);
    });

    it("keeps drop counts until a batch that carries them is accepted", async () => {
      const beforeSend = (event: RumEvent): RumEvent =>
        event.type === "error" && event.message === "huge" ? { ...event, stack: "y".repeat(60 * 1024) } : event;
      const { rum, ingest, batches } = start({ beforeSend });
      rum.captureError(new Error("huge"));
      ingest.mockResolvedValueOnce(new Response("down", { status: 500 }));

      await rum.flush();
      expect(batches()[0].dropped).toEqual({ event_too_large: 1 });
      await rum.flush();
      expect(batches()[1].dropped).toEqual({ event_too_large: 1 }); // still owed
      rum.captureError(new Error("later"));
      await rum.flush();
      expect(batches()[2]).not.toHaveProperty("dropped"); // delivered once, not repeated
    });

    it("a beacon that was taken clears the drop counts it carried", async () => {
      const beforeSend = (event: RumEvent): RumEvent | null => (event.type === "view" ? event : { ...event, stack: "y".repeat(60 * 1024) } as RumEvent);
      const beacon = stubBeacon(true);
      const { rum } = start({ beforeSend });
      rum.captureError(new Error("huge"));
      setVisibility("hidden");
      setVisibility("visible");
      rum.startView("/next");
      setVisibility("hidden");
      const sent = await beaconBatches(beacon);
      expect(sent[0].dropped).toEqual({ event_too_large: 1 });
      expect(sent[1]).not.toHaveProperty("dropped");
    });

    it("flush never rejects", async () => {
      const { rum, ingest } = start();
      ingest.mockImplementationOnce(() => {
        throw new Error("fetch exploded synchronously");
      });
      await expect(rum.flush()).resolves.toBeUndefined();
      ingest.mockResolvedValueOnce({ status: 200, text: () => Promise.reject(new Error("no body")) } as unknown as Response);
      await expect(rum.flush()).resolves.toBeUndefined();
    });

    it("with debug on, logs why the endpoint refused a batch", async () => {
      const log = vi.spyOn(console, "debug").mockImplementation(() => {});
      const { rum, ingest } = start({ debug: true });
      ingest.mockResolvedValueOnce(new Response('{"error":"invalid_body"}', { status: 400 }));
      await rum.flush();
      await tick();
      expect(log.mock.calls.some((call) => call.includes(400) && call.includes('{"error":"invalid_body"}'))).toBe(true);
    });

    it("with debug off, logs nothing", async () => {
      const log = vi.spyOn(console, "debug").mockImplementation(() => {});
      const { rum, ingest } = start();
      ingest.mockResolvedValueOnce(new Response("no", { status: 400 }));
      await rum.flush();
      await tick();
      expect(log).not.toHaveBeenCalled();
    });
  });
});

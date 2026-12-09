import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_IDLE_MS } from "../src/session";
import { REPLAY_KEY, SEGMENT_FLUSH_BYTES, replay, type Recorder, type RecorderEvent, type RecorderOptions, type ReplayOptions } from "../src/replay";
import type { RumOptions } from "../src/types";
import { cleanup, INGEST, KEY, resetPage, setVisibility, start, stubBeacon, UUID_V4 } from "./helpers";

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(resetPage);
afterEach(async () => {
  cleanup();
  // A segment cut by the shutdown is compressed and answered after it: let it
  // finish before the next test empties sessionStorage.
  await wait(30);
});

interface Header {
  session_id: string;
  segment_id: number;
  replay_type: string;
  encoding: string;
  started_at: string;
  ended_at: string;
  events: number;
  full_snapshot: boolean;
  sdk: string;
  environment?: string;
  release?: string;
}

interface Sent {
  url: string;
  init: RequestInit;
  header: Header;
  events: RecorderEvent[];
}

/** A recorder that emits what the test tells it to, after the two events every recording starts with. */
function fakeRecorder() {
  const runs: RecorderOptions[] = [];
  const stopped = vi.fn();
  const recorder: Recorder = (options) => {
    runs.push(options);
    options.emit({ type: 4, timestamp: Date.now(), data: { href: location.href } });
    options.emit({ type: 2, timestamp: Date.now() });
    return stopped;
  };
  const emit = (event: Partial<RecorderEvent> & { pad?: string }, isCheckout?: boolean): void =>
    runs[runs.length - 1].emit({ type: 3, timestamp: Date.now(), ...event }, isCheckout);
  /** What the recorder does every minute: a new meta event and full snapshot. */
  const checkout = (): void => {
    emit({ type: 4, data: { href: location.href } }, true);
    emit({ type: 2 }, true);
  };
  return { recorder, runs, stopped, emit, checkout };
}

function record(options: ReplayOptions = {}, rum: Partial<RumOptions> = {}) {
  const fake = fakeRecorder();
  // A hidden page sends its events with sendBeacon; here they go to the fake fetch.
  stubBeacon(false);
  const page = start({ ...rum, replay: replay({ recorder: fake.recorder, flushIntervalMs: 3_600_000, ...options }) });
  /** Every segment the endpoint has been sent so far, decoded. */
  const sent = (): Promise<Sent[]> =>
    Promise.all(
      page.segments.mock.calls.map(async ([url, init]) => {
        const bytes = new Uint8Array(await (init!.body as Blob).arrayBuffer());
        const line = bytes.indexOf(10);
        const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, line))) as Header;
        const payload = bytes.subarray(line + 1);
        const text = new TextDecoder().decode(header.encoding === "gzip" ? gunzipSync(payload) : payload);
        return { url: String(url), init: init!, header, events: JSON.parse(text) as RecorderEvent[] };
      }),
    );
  /** Ask for a flush the way a page does when it is hidden, and wait for `n` segments to have an answer. */
  const flushed = async (n: number): Promise<Sent[]> => {
    setVisibility("hidden");
    setVisibility("visible");
    await vi.waitFor(() => expect(page.segments.mock.results.length).toBeGreaterThanOrEqual(n));
    await Promise.allSettled(page.segments.mock.results.map((r) => r.value));
    // The recorder reads the status in a later microtask.
    await wait(0);
    return sent();
  };
  return { ...page, ...fake, sent, flushed };
}

const stored = (): Record<string, unknown> => JSON.parse(sessionStorage.getItem(REPLAY_KEY) || "null");

describe("session replay", () => {
  it("records nothing unless a rate is set", async () => {
    const { runs, segments, rum } = record();
    rum.captureError(new Error("boom"));
    await rum.flush();
    expect(runs).toHaveLength(0);
    expect(segments).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ type: "off", live: false });
  });

  it("sends a session recording as numbered segments", async () => {
    const { rum, emit, flushed } = record({ sessionSampleRate: 1 }, { environment: "production", release: "web@1.4.2" });
    emit({ data: { source: 2 } });
    const [first] = await flushed(1);
    expect(first.url).toBe(`${INGEST}/v1/rum/replay?key=${KEY}`);
    expect(first.init).toMatchObject({ method: "POST", credentials: "omit", mode: "cors", headers: { "Content-Type": "text/plain" } });
    expect(first.header).toEqual({
      session_id: rum.sessionId,
      segment_id: 0,
      replay_type: "session",
      encoding: expect.stringMatching(/^(gzip|identity)$/),
      started_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      ended_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      events: 3,
      full_snapshot: true,
      sdk: expect.stringMatching(/^apilens-browser-sdk\/\d+\.\d+\.\d+$/),
      environment: "production",
      release: "web@1.4.2",
    });
    expect(rum.sessionId).toMatch(UUID_V4);
    expect(first.events.map((e) => e.type)).toEqual([4, 2, 3]);

    emit({ data: { source: 3 } });
    const [, second] = await flushed(2);
    expect(second.header).toMatchObject({ segment_id: 1, events: 1, full_snapshot: false });
    expect(stored()).toMatchObject({ id: rum.sessionId, type: "session", live: true, next: 2, done: false });
  });

  it("cuts the page URL in the recording to origin and path", async () => {
    const { flushed } = record({ sessionSampleRate: 1 });
    const [segment] = await flushed(1);
    expect(segment.events[0].data).toEqual({ href: "https://app.example.com/orders/42" });
  });

  it("sends a segment on the flush interval", async () => {
    const { segments } = record({ sessionSampleRate: 1, flushIntervalMs: 100 });
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it("sends a segment early when it grows large", async () => {
    const { emit, segments, sent } = record({ sessionSampleRate: 1 });
    emit({ pad: "x".repeat(SEGMENT_FLUSH_BYTES) });
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(1));
    expect((await sent())[0].header.events).toBe(3);
  });

  it("masks text and inputs and blocks media unless told otherwise", () => {
    const strict = record({ sessionSampleRate: 1 });
    expect(strict.runs[0]).toMatchObject({
      maskAllInputs: true,
      maskInputOptions: { password: true },
      maskTextSelector: "*",
      maskTextClass: "apilens-mask",
      blockClass: "apilens-block",
      blockSelector: "img,video,audio,picture,svg,canvas,object,embed,iframe",
      ignoreClass: "apilens-ignore",
      recordCanvas: false,
      recordCrossOriginIframes: false,
      inlineImages: false,
    });
    cleanup();
    resetPage();
    const open = record({ sessionSampleRate: 1, maskAllText: false, maskAllInputs: false, blockAllMedia: false, mask: ".pii", block: ".ads" });
    expect(open.runs[0]).toMatchObject({
      maskAllInputs: false,
      // Passwords are masked whatever the options say.
      maskInputOptions: { password: true },
      maskTextSelector: ".pii",
      blockSelector: ".ads",
      recordCanvas: false,
      recordCrossOriginIframes: false,
    });
  });

  it("does not record a session that is not sampled for RUM", () => {
    const { runs } = record({ sessionSampleRate: 1 }, { sessionSampleRate: 0 });
    expect(runs).toHaveLength(0);
    expect(sessionStorage.getItem(REPLAY_KEY)).toBeNull();
  });
});

describe("session replay kept for errors", () => {
  it("sends nothing until an error happens, then what led to it and what follows", async () => {
    const { rum, emit, segments, flushed } = record({ onErrorSampleRate: 1 });
    emit({ data: { source: 2 } });
    setVisibility("hidden");
    setVisibility("visible");
    await wait(20);
    expect(segments).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ type: "buffer", live: false, next: 0 });

    rum.captureError(new Error("boom"));
    const [first] = await flushed(1);
    expect(first.header).toMatchObject({ segment_id: 0, replay_type: "buffer", events: 3, full_snapshot: true });
    expect(first.events.map((e) => e.type)).toEqual([4, 2, 3]);

    emit({ data: { source: 5 } });
    const [, second] = await flushed(2);
    expect(second.header).toMatchObject({ segment_id: 1, replay_type: "buffer", events: 1 });
    expect(stored()).toMatchObject({ type: "buffer", live: true, next: 2 });
  });

  it("keeps the events since the full snapshot before last", async () => {
    const { rum, emit, checkout, flushed } = record({ onErrorSampleRate: 1 });
    emit({ data: { source: 1 } }); // minute 1: dropped by the second checkout
    checkout();
    emit({ data: { source: 2 } }); // minute 2
    checkout();
    emit({ data: { source: 3 } }); // minute 3
    rum.captureError(new Error("boom"));
    const [segment] = await flushed(1);
    expect(segment.events.map((e) => [e.type, e.data?.source])).toEqual([
      [4, undefined],
      [2, undefined],
      [3, 2],
      [4, undefined],
      [2, undefined],
      [3, 3],
    ]);
  });

  it("is kept by an uncaught error too", async () => {
    const { flushed } = record({ onErrorSampleRate: 1 });
    window.dispatchEvent(new ErrorEvent("error", { error: new TypeError("x is undefined"), message: "Uncaught" }));
    const [segment] = await flushed(1);
    expect(segment.header.replay_type).toBe("buffer");
  });
});

describe("session replay delivery", () => {
  it("retries a failed segment once under the same number, then stops", async () => {
    const { emit, segments, flushed, stopped } = record({ sessionSampleRate: 1 });
    segments.mockImplementation(async () => new Response("", { status: 503 }));
    const [first] = await flushed(1);
    emit({ data: { source: 2 } });
    const [, second] = await flushed(2);
    expect(second.header.segment_id).toBe(0);
    // The retry is the same segment, not the same number with other events.
    expect(second.events).toEqual(first.events);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ next: 0, done: true });

    emit({ data: { source: 2 } });
    setVisibility("hidden");
    await wait(20);
    expect(segments).toHaveBeenCalledTimes(2);
  });

  it("carries on after a retry that works", async () => {
    const { emit, segments, flushed } = record({ sessionSampleRate: 1 });
    segments.mockImplementationOnce(async () => {
      throw new TypeError("network");
    });
    await flushed(1);
    emit({ data: { source: 2 } });
    await flushed(2);
    const all = await flushed(3);
    expect(all.map((s) => s.header.segment_id)).toEqual([0, 0, 1]);
    expect(all[2].events).toHaveLength(1);
    expect(stored()).toMatchObject({ next: 2, done: false });
  });

  it.each([401, 403, 413, 422, 429])("stops for the session when the endpoint answers %i", async (status) => {
    const { segments, flushed, stopped, rum } = record({ sessionSampleRate: 1 });
    segments.mockImplementation(async () => new Response("", { status }));
    await flushed(1);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ id: rum.sessionId, done: true });

    // The next page of the same session does not start again.
    rum.shutdown();
    const next = record({ sessionSampleRate: 1 });
    expect(next.runs).toHaveLength(0);
  });

  it("keeps its mode and its segment counter on the next page of the session", async () => {
    const one = record({ onErrorSampleRate: 1 });
    one.rum.captureError(new Error("boom"));
    await one.flushed(1);
    const id = one.rum.sessionId;
    one.rum.shutdown();

    // The rates changed, but the session was already decided.
    const two = record({ onErrorSampleRate: 0 });
    expect(two.rum.sessionId).toBe(id);
    const [segment] = await two.flushed(1);
    expect(segment.header).toMatchObject({ session_id: id, segment_id: 1, replay_type: "buffer", full_snapshot: true });
  });

  it("starts a new recording when the session is replaced", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { rum, runs, stopped, flushed } = record({ sessionSampleRate: 1 });
    const [first] = await flushed(1);
    const old = rum.sessionId;

    vi.setSystemTime(Date.now() + SESSION_IDLE_MS + 1000);
    rum.captureError(new Error("after the break"));
    expect(rum.sessionId).not.toBe(old);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(2);
    const all = await flushed(2);
    expect(first.header.session_id).toBe(old);
    expect(all[1].header).toMatchObject({ session_id: rum.sessionId, segment_id: 0, full_snapshot: true });
  });

  it("stops recording on shutdown", async () => {
    const { rum, emit, stopped, segments } = record({ sessionSampleRate: 1 });
    rum.shutdown();
    expect(stopped).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(1));
    emit({ data: { source: 2 } });
    setVisibility("hidden");
    await wait(20);
    expect(segments).toHaveBeenCalledTimes(1);
  });

  it("does not record its own sends as calls of the page", async () => {
    const { flushed, ofType } = record({ sessionSampleRate: 1 });
    await flushed(1);
    expect(await ofType("resource")).toEqual([]);
  });
});

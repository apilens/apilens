import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_IDLE_MS } from "../src/session";
import { IDLE_PAUSE_MS, MUTATION_MAX, REPLAY_KEY, SEGMENT_FLUSH_BYTES, replay, type Recorder, type RecorderEvent, type RecorderOptions, type ReplayOptions } from "../src/replay";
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
  const page = start({ ...rum, replay: replay({ recorder: fake.recorder, flushIntervalMs: 3_600_000, retryAfterMs: [0, 0, 0], ...options }) });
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
      events: 4,
      full_snapshot: true,
      sdk: expect.stringMatching(/^apilens-browser-sdk\/\d+\.\d+\.\d+$/),
      environment: "production",
      release: "web@1.4.2",
    });
    expect(rum.sessionId).toMatch(UUID_V4);
    // Meta, full snapshot, how the page is recorded, then what the person did.
    expect(first.events.map((e) => e.type)).toEqual([4, 2, 5, 3]);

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
    expect((await sent())[0].header.events).toBe(4);
  });

  it("sends the first snapshot of a page with megabytes of stylesheets", async () => {
    const { emit, flushed } = record({ sessionSampleRate: 1 });
    const pad = "x".repeat(7 * 1024 * 1024);
    emit({ type: 2, pad });
    // What was waiting goes first; the snapshot is a segment of its own.
    const all = await flushed(2);
    expect(all[1].header).toMatchObject({ segment_id: 1, events: 1, full_snapshot: true });
    expect((all[1].events[0] as RecorderEvent & { pad: string }).pad).toHaveLength(pad.length);
    expect(stored()).toMatchObject({ done: false });
  });

  it("says after every full snapshot how the page is recorded", async () => {
    const strict = record({ sessionSampleRate: 1 });
    strict.checkout();
    const [first] = await strict.flushed(1);
    const options = first.events.filter((e) => e.type === 5);
    expect(options).toHaveLength(2);
    expect(options[0].data).toEqual({
      tag: "apilens.options",
      payload: { mask_all_text: true, mask_all_inputs: true, block_all_media: true, record_canvas: false, mask: false, block: false, unmask: false, unblock: false, console: false, network_details: false },
    });
    cleanup();
    await wait(30);
    resetPage();

    const open = record({ sessionSampleRate: 1, maskAllText: false, maskAllInputs: false, blockAllMedia: false, mask: ".secret", block: ".ad", console: true, networkDetailUrls: ["https://api.example.com"] });
    const [segment] = await open.flushed(1);
    expect(segment.events.find((e) => e.type === 5)?.data?.payload).toEqual({
      mask_all_text: false,
      mask_all_inputs: false,
      block_all_media: false,
      record_canvas: false,
      mask: true,
      block: true,
      unmask: false,
      unblock: false,
      console: true,
      network_details: true,
    });
  });

  it("masks text and inputs and blocks media unless told otherwise", () => {
    const strict = record({ sessionSampleRate: 1 });
    expect(strict.runs[0]).toMatchObject({
      maskAllInputs: true,
      maskInputOptions: { password: true },
      maskTextSelector: "*",
      maskTextClass: "apilens-mask",
      blockClass: "apilens-block",
      blockSelector:
        'base,iframe[srcdoc]:not([src]),img,video,audio,picture,svg,canvas,object,embed,iframe,map,link[rel~="icon"],link[rel="apple-touch-icon"]',
      ignoreClass: "apilens-ignore",
      // The name of a chosen file is never recorded.
      ignoreSelector: 'input[type="file"]',
      ignoreCSSAttributes: new Set(["background-image"]),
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
      // A base URL and an inline frame are left out whatever the options say.
      blockSelector: "base,iframe[srcdoc]:not([src]),.ads",
      ignoreCSSAttributes: new Set(),
      recordCanvas: false,
      recordCrossOriginIframes: false,
    });
  });

  it("keeps text readable and media recorded where the app asks for it", () => {
    document.body.innerHTML = '<p class="open"><b id="in">Plan</b></p><p id="out">Card</p><input id="pw" class="open" type="password">';
    const { runs } = record({ sessionSampleRate: 1, unmask: ".open", unblock: ".logo" });
    const el = (id: string): Element => document.getElementById(id)!;
    expect(runs[0].maskTextFn("Plan", el("in"))).toBe("Plan");
    expect(runs[0].maskTextFn("Card 42", el("out"))).toBe("**** **");
    expect(runs[0].maskInputFn("hunter2", el("pw"))).toBe("*******");
    expect(runs[0].blockSelector).toContain("img:not(.logo),video:not(.logo)");
  });

  it("keeps what is marked private masked inside an unmasked element: the closest mark wins", async () => {
    document.body.innerHTML =
      '<nav class="open"><b id="menu">Settings</b><i id="name" class="apilens-mask" title="Jane Doe"><u id="deep">Jane</u></i><i id="extra" class="pii">Doe</i><input id="field" class="pii"></nav>' +
      '<div class="apilens-mask"><p id="shown" class="open">Plans</p></div><p id="both" class="open apilens-mask">Card</p>';
    const { recorder, runs, emit, flushed } = record({ sessionSampleRate: 1, unmask: ".open", mask: ".pii" });
    const el = (id: string): Element => document.getElementById(id)!;
    expect(runs[0].maskTextFn("Settings", el("menu"))).toBe("Settings");
    expect(runs[0].maskTextFn("Jane", el("deep"))).toBe("****");
    expect(runs[0].maskTextFn("Doe", el("extra"))).toBe("***");
    expect(runs[0].maskInputFn("Doe", el("field"))).toBe("***");
    expect(runs[0].maskTextFn("Plans", el("shown"))).toBe("Plans");
    expect(runs[0].maskTextFn("Card", el("both"))).toBe("****");
    recorder.mirror = { getId: () => -1, getNode: (id) => (id === 7 ? el("name") : el("menu")) };
    emit({ data: { source: 0, attributes: [{ id: 7, attributes: { title: "Jane Doe" } }, { id: 8, attributes: { title: "Open settings" } }] } });
    const text = JSON.stringify((await flushed(1))[0].events);
    expect(text).toContain('"title":"**** ***"');
    expect(text).toContain('"title":"Open settings"');
  });

  it("masks a password that the page shows as text", () => {
    // The recorder leaves this attribute on a password input whose type changes.
    document.body.innerHTML = '<input id="pw" class="open" type="text" data-rr-is-password="true">';
    const { runs } = record({ sessionSampleRate: 1, unmask: ".open" });
    expect(runs[0].maskInputFn("hunter2", document.getElementById("pw"))).toBe("*******");
  });

  it("does not throw the recorder's own errors into the page", () => {
    const { runs } = record({ sessionSampleRate: 1 });
    expect(runs[0].errorHandler(new Error("observer"))).toBe(true);
  });

  it("masks the attributes that carry text, and the images of an inline style", async () => {
    const { emit, flushed } = record({ sessionSampleRate: 1 });
    const input = { type: 2, id: 2, tagName: "input", attributes: { placeholder: "you@example.com", title: "Your email", "aria-label": "Email" }, childNodes: [] };
    const submit = { type: 2, id: 3, tagName: "input", attributes: { type: "submit", value: "Pay now" }, childNodes: [] };
    const file = { type: 2, id: 4, tagName: "input", attributes: { type: "file", value: "C:\\fakepath\\passport.pdf" }, childNodes: [] };
    const hero = { type: 2, id: 5, tagName: "div", attributes: { style: "color: red; background: url('/me.png') center" }, childNodes: [input, submit, file] };
    emit({ type: 2, data: { node: { type: 0, id: 1, childNodes: [hero] } } as RecorderEvent["data"] });
    emit({ data: { source: 0, adds: [{ node: { type: 2, id: 6, tagName: "a", attributes: { title: "Open Jane's invoice" }, childNodes: [] } }], attributes: [{ id: 5, attributes: { "aria-label": "Jane Doe", style: { "background-image": "url(/me.png)" } } }] } });
    const [segment] = await flushed(1);
    const text = JSON.stringify(segment.events);
    for (const secret of ["you@example.com", "Your email", "Pay now", "passport", "me.png", "Jane"]) expect(text).not.toContain(secret);
    expect(text).toContain('"placeholder":"***************"');
    expect(text).toContain('"value":"*** ***"');
    expect(text).toContain("color: red; background: none center");
  });

  it("records no canvas unless asked to, and then records it as pictures while other media stays blocked", () => {
    const off = record({ sessionSampleRate: 1 });
    expect(off.runs[0].recordCanvas).toBe(false);
    expect(off.runs[0].sampling.canvas).toBeUndefined();
    expect(off.runs[0].blockSelector).toContain("canvas");
    cleanup();
    resetPage();
    const on = record({ sessionSampleRate: 1, recordCanvas: true });
    expect(on.runs[0].recordCanvas).toBe(true);
    expect(on.runs[0].sampling.canvas).toBe(2);
    expect(on.runs[0].dataURLOptions).toEqual({ type: "image/webp", quality: 0.5 });
    expect(on.runs[0].blockSelector).not.toContain("canvas");
    expect(on.runs[0].blockSelector).toContain("img,video");
  });

  it("strips the images a stylesheet names when media is blocked", async () => {
    const { emit, flushed } = record({ sessionSampleRate: 1 });
    const link = { type: 2, id: 2, tagName: "link", attributes: { _cssText: "@font-face{src:url(/i.woff2)}.hero{background:url(/me.png)}" }, childNodes: [] };
    emit({ type: 2, data: { node: { type: 0, id: 1, childNodes: [link] } } as RecorderEvent["data"] });
    emit({ data: { source: 8, adds: [{ rule: ".b{background-image:url(/team.jpg)}", index: 0 }] } as RecorderEvent["data"] });
    const [segment] = await flushed(1);
    const text = JSON.stringify(segment.events);
    expect(text).not.toContain("me.png");
    expect(text).not.toContain("team.jpg");
    expect(text).toContain("url(/i.woff2)");
  });

  it("leaves those attributes alone when text is not masked and media is not blocked", async () => {
    const { emit, flushed } = record({ sessionSampleRate: 1, maskAllText: false, blockAllMedia: false });
    emit({ type: 2, data: { node: { type: 2, id: 1, tagName: "input", attributes: { placeholder: "Search", style: "background: url(/a.png)" }, childNodes: [] } } as RecorderEvent["data"] });
    const [segment] = await flushed(1);
    const text = JSON.stringify(segment.events);
    expect(text).toContain('"placeholder":"Search"');
    expect(text).toContain("url(/a.png)");
  });
});

describe("session replay pauses", () => {
  it("stops after five minutes without activity and starts over with the next one", async () => {
    const { runs, stopped, emit, sent, rum } = record({ sessionSampleRate: 1, flushIntervalMs: 100 });
    emit({ data: { source: 2 } });
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + IDLE_PAUSE_MS + 1000);
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
    const id = rum.sessionId;
    await vi.waitFor(async () => expect(tagged(await sent(), "apilens.pause")).toEqual([{ reason: "idle" }]));
    expect(stored()).toMatchObject({ done: false });

    window.dispatchEvent(new Event("keydown"));
    expect(runs).toHaveLength(2);
    expect(rum.sessionId).toBe(id);
    // Once is enough: the listeners are gone.
    window.dispatchEvent(new Event("keydown"));
    expect(runs).toHaveLength(2);
  });

  it("does not keep a DOM change of more than ten thousand nodes", async () => {
    const { runs, stopped, emit, flushed } = record({ sessionSampleRate: 1 });
    emit({ data: { source: 0, adds: new Array(MUTATION_MAX + 1).fill({}) } });
    expect(stopped).toHaveBeenCalledTimes(1);
    const [segment] = await flushed(1);
    expect(segment.events.some((e) => e.type === 3)).toBe(false);
    expect(tagged([segment], "apilens.pause")).toEqual([{ reason: "mutations", count: MUTATION_MAX + 1 }]);

    window.dispatchEvent(new Event("pointerdown"));
    expect(runs).toHaveLength(2);
    expect(stored()).toMatchObject({ done: false });
  });

  it("gives up on a page that keeps changing that much", () => {
    const { runs, emit } = record({ sessionSampleRate: 1 });
    for (let i = 0; i < 4; i++) {
      emit({ data: { source: 0, removes: new Array(MUTATION_MAX + 1).fill({}) } });
      window.dispatchEvent(new Event("pointerdown"));
    }
    expect(runs).toHaveLength(4);
    expect(stored()).toMatchObject({ done: true });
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
    expect(first.header).toMatchObject({ segment_id: 0, replay_type: "buffer", events: 4, full_snapshot: true });
    expect(first.events.map((e) => e.type)).toEqual([4, 2, 5, 3]);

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
      [5, undefined],
      [3, 2],
      [4, undefined],
      [2, undefined],
      [5, undefined],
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
  it("retries a failed segment three times under the same number, then stops", async () => {
    const { emit, segments, flushed, stopped } = record({ sessionSampleRate: 1 });
    segments.mockImplementation(async () => new Response("", { status: 503 }));
    const [first] = await flushed(1);
    emit({ data: { source: 2 } });
    await flushed(2);
    await flushed(3);
    expect(stopped).not.toHaveBeenCalled();
    const all = await flushed(4);
    expect(all.map((s) => s.header.segment_id)).toEqual([0, 0, 0, 0]);
    // The retry is the same segment, not the same number with other events.
    for (const again of all) expect(again.events).toEqual(first.events);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ next: 1, done: true });

    emit({ data: { source: 2 } });
    setVisibility("hidden");
    await wait(20);
    expect(segments).toHaveBeenCalledTimes(4);
  });

  it("waits before it sends a failed segment again", async () => {
    const { segments, flushed } = record({ sessionSampleRate: 1, retryAfterMs: [60_000] });
    segments.mockImplementationOnce(async () => new Response("", { status: 503 }));
    await flushed(1);
    setVisibility("hidden");
    await wait(20);
    expect(segments).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ next: 1, done: false });
  });

  it("sends everything that waits while the page is hidden, and when it goes away", async () => {
    const { emit, segments, sent } = record({ sessionSampleRate: 1 });
    let answer!: (res: Response) => void;
    segments.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
    setVisibility("hidden");
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(1));
    emit({ data: { source: 2 } });
    answer(new Response("", { status: 200 }));
    // No tick and no other trigger: the answer to one segment sends the next.
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(2));
    setVisibility("visible");

    emit({ data: { source: 2 } });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(3));
    expect((await sent()).map((s) => s.header.segment_id)).toEqual([0, 1, 2]);
  });

  it("never reuses a segment number on the next page when the last answer did not arrive", async () => {
    const one = record({ sessionSampleRate: 1 });
    // The page unloads before the endpoint answers: the answer never reaches the recorder.
    one.segments.mockImplementation(() => new Promise<Response>(() => {}));
    one.emit({ data: { source: 2 } });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(one.segments).toHaveBeenCalledTimes(1));
    one.rum.shutdown();
    await wait(30);
    const last = Math.max(...(await one.sent()).map((s) => s.header.segment_id));

    const two = record({ sessionSampleRate: 1 });
    expect(two.rum.sessionId).toBe(one.rum.sessionId);
    const [first] = await two.flushed(1);
    expect(first.header.segment_id).toBeGreaterThan(last);
  });

  it("sends every waiting segment when the page goes away, without waiting for answers", async () => {
    const { emit, segments, sent } = record({ sessionSampleRate: 1 });
    segments.mockImplementation(() => new Promise<Response>(() => {}));
    const pad = "x".repeat(700 * 1024);
    emit({ pad });
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(1));
    // Two more segments' worth, held back while the first has no answer.
    emit({ pad });
    emit({ pad });
    await wait(20);
    expect(segments).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(3));
    // They go out together and may arrive in any order: the numbers say where each one goes.
    expect((await sent()).map((s) => s.header.segment_id).sort()).toEqual([0, 1, 2]);
    expect(stored()).toMatchObject({ next: 3 });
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

/** The custom events with `tag` among everything sent, as their payloads. */
const tagged = (sent: Sent[], tag: string): Record<string, unknown>[] =>
  sent
    .flatMap((s) => s.events)
    .filter((e) => e.type === 5 && e.data?.tag === tag)
    .map((e) => e.data!.payload as Record<string, unknown>);

function page(html: string): void {
  document.body.innerHTML = html;
}

describe("clicks in a recording", () => {
  it("names the control that was clicked, without its text while text is masked", async () => {
    page('<button id="pay" class="btn primary" data-testid="checkout-pay"><span>Pay now</span></button>');
    const { flushed } = record({ sessionSampleRate: 1 });
    document.querySelector("span")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const clicks = tagged(await flushed(1), "apilens.click");
    expect(clicks).toEqual([
      { selector: 'button[data-testid="checkout-pay"]', tag: "button", id: "pay", classes: ["btn", "primary"], testid: "checkout-pay" },
    ]);
  });

  it("adds the text and the label where the recording shows text", async () => {
    page(
      '<a class="nav" aria-label="Open  orders" href="/orders">Orders</a>' +
        '<div class="apilens-mask"><button id="secret">4111 1111</button></div>' +
        '<input id="email" value="someone@example.com">',
    );
    const { flushed } = record({ sessionSampleRate: 1, maskAllText: false });
    for (const el of ["a", "#secret", "#email"]) document.querySelector(el)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const clicks = tagged(await flushed(1), "apilens.click");
    expect(clicks).toEqual([
      { selector: "a.nav", tag: "a", classes: ["nav"], label: "Open orders", text: "Orders" },
      { selector: "button#secret", tag: "button", id: "secret" },
      { selector: "input#email", tag: "input", id: "email" },
    ]);
  });

  it("carries the recorder's id of the element, and its text where the app unmasked it", async () => {
    page('<nav class="open"><a href="/plans">Plans</a></nav><button id="card">4111</button>');
    const { recorder, flushed } = record({ sessionSampleRate: 1, unmask: ".open" });
    recorder.mirror = { getId: (node) => ((node as Element).tagName === "A" ? 41 : -1), getNode: () => null };
    for (const el of ["a", "#card"]) document.querySelector(el)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(tagged(await flushed(1), "apilens.click")).toEqual([
      { selector: "a", tag: "a", text: "Plans", node_id: 41 },
      { selector: "button#card", tag: "button", id: "card" },
    ]);
  });

  it("leaves out the text of a readable control that holds something private", async () => {
    page('<div class="open"><button id="assign">Assign to <b class="apilens-mask">Jane</b></button></div>');
    for (const options of [{ unmask: ".open" }, { maskAllText: false }]) {
      const { flushed, rum } = record({ sessionSampleRate: 1, ...options });
      document.querySelector("b")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(tagged(await flushed(1), "apilens.click")).toEqual([{ selector: "button#assign", tag: "button", id: "assign" }]);
      rum.shutdown();
      await wait(30);
      sessionStorage.clear();
    }
  });

  it("can be turned off, and stops with the recording", async () => {
    page("<button>Go</button>");
    const off = record({ sessionSampleRate: 1, clicks: false });
    document.querySelector("button")!.click();
    expect(tagged(await off.flushed(1), "apilens.click")).toEqual([]);
    off.rum.shutdown();
    await wait(30);
    sessionStorage.clear();

    const on = record({ sessionSampleRate: 1 });
    on.rum.shutdown();
    document.querySelector("button")!.click();
    await vi.waitFor(() => expect(on.segments).toHaveBeenCalledTimes(1));
    expect(tagged(await on.sent(), "apilens.click")).toEqual([]);
  });
});

describe("console output in a recording", () => {
  it("is not recorded unless asked for", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { flushed } = record({ sessionSampleRate: 1 });
    console.warn("careful");
    expect(tagged(await flushed(1), "apilens.console")).toEqual([]);
  });

  it("records the levels asked for as one line each and still prints them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { flushed } = record({ sessionSampleRate: 1, console: ["warn", "error"] }, { debug: true });
    console.warn("cart", { items: 2 }, new TypeError("bad total"));
    console.log("not this level");
    console.warn("[apilens]", "the SDK's own output");
    console.warn("x".repeat(3000));
    const lines = tagged(await flushed(1), "apilens.console");
    expect(lines.slice(0, 1)).toEqual([{ level: "warn", message: 'cart {"items":2} TypeError: bad total' }]);
    expect(lines).toHaveLength(2);
    expect(String(lines[1].message)).toHaveLength(1000);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("drops what goes past 100 messages in 5 seconds and puts console back on shutdown", async () => {
    const original = vi.spyOn(console, "info").mockImplementation(() => {});
    const { flushed, rum } = record({ sessionSampleRate: 1, console: true });
    const patched = console.info;
    expect(patched).not.toBe(original);
    for (let i = 0; i < 150; i++) console.info("line", i);
    expect(tagged(await flushed(1), "apilens.console")).toHaveLength(100);
    rum.shutdown();
    expect(console.info).toBe(original);
  });
});

describe("network details in a recording", () => {
  const json = (body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status: 422, headers: { "Content-Type": "application/json", ...headers } });

  it("records nothing for a call to a URL that is not listed", async () => {
    const { flushed } = record({ sessionSampleRate: 1, networkDetailUrls: ["https://api.example.com/v1"] });
    await fetch("https://api.example.com/v2/orders");
    await fetch("/orders");
    expect(tagged(await flushed(1), "apilens.network")).toEqual([]);
  });

  it("records a listed fetch call with its headers and bodies, secrets left out", async () => {
    const { app, flushed, ofType } = record({
      sessionSampleRate: 1,
      networkDetailUrls: ["https://api.example.com"],
      networkRequestHeaders: ["X-Request-Id", "Authorization", "X-Api-Key"],
      networkResponseHeaders: ["x-ratelimit-remaining", "set-cookie"],
      redactBodyFields: ["email", /^dob$/],
    });
    app.mockResolvedValueOnce(json({ error: "invalid", fields: [{ name: "total" }], session_token: "st_1" }, { "X-RateLimit-Remaining": "7" }));
    const res = await fetch("https://api.example.com/orders/42?coupon=SECRET", {
      method: "post",
      headers: { "Content-Type": "application/json", "X-Request-Id": "r-1", Authorization: "Bearer abc", "X-Api-Key": "k" },
      body: JSON.stringify({ total: -1, email: "a@b.co", dob: "2000-01-01", card: { number: "4111" }, user: { password: "hunter2", name: "Ann" } }),
    });
    // The page reads the response as if nothing else had.
    expect(await res.json()).toMatchObject({ error: "invalid" });
    await wait(10);
    const [call, ...rest] = tagged(await flushed(1), "apilens.network");
    expect(rest).toEqual([]);
    expect(call).toEqual({
      method: "POST",
      url: "https://api.example.com/orders/42",
      status: 422,
      started_at: expect.any(Number),
      duration_ms: expect.any(Number),
      request: {
        headers: { "content-type": "application/json", "x-request-id": "r-1" },
        body: '{"total":-1,"email":"[redacted]","dob":"[redacted]","card":"[redacted]","user":{"password":"[redacted]","name":"Ann"}}',
        size: 118,
      },
      response: {
        headers: { "content-type": "application/json", "x-ratelimit-remaining": "7" },
        body: '{"error":"invalid","fields":[{"name":"total"}],"session_token":"[redacted]"}',
        size: 76,
      },
    });
    // The call is still the one resource event it always was.
    expect(await ofType("resource")).toHaveLength(1);
  });

  it("cuts a long body, skips formats that are not text, and survives a call that fails", async () => {
    const { app, flushed } = record({ sessionSampleRate: 1, networkDetailUrls: [/api\.example\.com/] });
    app.mockResolvedValueOnce(new Response("y".repeat(30_000), { headers: { "Content-Type": "text/plain" } }));
    await fetch("https://api.example.com/big", { method: "POST", body: new URLSearchParams({ q: "x", password: "p" }) });
    app.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } }));
    await fetch("https://api.example.com/logo");
    app.mockResolvedValueOnce(new Response("data: 1\n\n", { headers: { "Content-Type": "text/event-stream" } }));
    await fetch("https://api.example.com/stream");
    app.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await fetch("https://api.example.com/down").catch(() => {});
    await wait(10);
    // A call is written when its response has been read, so not always in the order it was made.
    const order = ["big", "logo", "stream", "down"];
    const calls = (
      tagged(await flushed(1), "apilens.network") as unknown as Array<{
        url: string;
        status: number;
        request: { body?: string };
        response: { body?: string; size?: number; truncated?: boolean };
      }>
    ).sort((a, b) => order.indexOf(a.url.split("/").pop()!) - order.indexOf(b.url.split("/").pop()!));
    expect(calls.map((c) => [c.url.split("/").pop(), c.status])).toEqual([
      ["big", 200],
      ["logo", 200],
      ["stream", 200],
      ["down", 0],
    ]);
    expect(calls[0].request.body).toBe("q=x&password=%5Bredacted%5D");
    expect(calls[0].response).toMatchObject({ size: 30_000, truncated: true });
    expect(calls[0].response.body).toHaveLength(10_240);
    expect(calls[1].response.body).toBeUndefined();
    expect(calls[2].response.body).toBeUndefined();
    expect(calls[3].response).toEqual({ headers: {} });
  });

  it("records headers only when bodies are turned off", async () => {
    const { app, flushed } = record({ sessionSampleRate: 1, networkDetailUrls: ["https://api.example.com"], networkBodies: false });
    app.mockResolvedValueOnce(json({ ok: true }));
    await fetch("https://api.example.com/orders", { method: "POST", body: '{"a":1}' });
    await wait(10);
    const [call] = tagged(await flushed(1), "apilens.network");
    expect(call).toMatchObject({ request: { headers: {} }, response: { headers: { "content-type": "application/json" } } });
    expect(call.request).not.toHaveProperty("body");
    expect(call.response).not.toHaveProperty("body");
  });

  it("records a listed XMLHttpRequest call and puts the prototype back", async () => {
    class FakeXhr extends EventTarget {
      status = 0;
      responseType = "";
      responseText = "";
      response: unknown = null;
      open(_method: string, _url: string): void {}
      setRequestHeader(_name: string, _value: string): void {}
      send(_body?: unknown): void {}
      getAllResponseHeaders(): string {
        return "Content-Type: application/json\r\nSet-Cookie: sid=1\r\n";
      }
    }
    const original = { open: FakeXhr.prototype.open, send: FakeXhr.prototype.send, set: FakeXhr.prototype.setRequestHeader };
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    const { flushed, rum } = record({ sessionSampleRate: 1, networkDetailUrls: ["https://api.example.com"] });
    const x = new XMLHttpRequest() as unknown as FakeXhr;
    x.open("PUT", "https://api.example.com/profile?x=1");
    x.setRequestHeader("Content-Type", "application/json");
    x.setRequestHeader("Cookie", "sid=1");
    x.send('{"name":"Ann","api_key":"k"}');
    x.status = 200;
    x.responseText = '{"saved":true}';
    x.dispatchEvent(new Event("loadend"));
    const [call] = tagged(await flushed(1), "apilens.network");
    expect(call).toMatchObject({
      method: "PUT",
      url: "https://api.example.com/profile",
      status: 200,
      request: { headers: { "content-type": "application/json" }, body: '{"name":"Ann","api_key":"[redacted]"}' },
      response: { headers: { "content-type": "application/json" }, body: '{"saved":true}' },
    });
    rum.shutdown();
    expect(FakeXhr.prototype.open).toBe(original.open);
    expect(FakeXhr.prototype.send).toBe(original.send);
    expect(FakeXhr.prototype.setRequestHeader).toBe(original.set);
  });

  it("leaves fetch as it found it on shutdown", () => {
    const { rum, pageFetch } = record({ sessionSampleRate: 1, networkDetailUrls: ["https://api.example.com"] });
    expect(window.fetch).not.toBe(pageFetch);
    rum.shutdown();
    expect(window.fetch).toBe(pageFetch);
  });
});

describe("patterns masked in a recording", () => {
  const maskPatterns = [/EMP-\d+/, /\S+@example\.com/gi];

  it("masks what matches in text, labels and inputs that are readable", async () => {
    document.body.innerHTML =
      '<nav class="open"><b id="who"></b><input id="field"><input id="pw" type="password"></nav><p id="body"></p><p class="apilens-mask"><b id="private"></b></p><div id="host" class="apilens-mask"></div>';
    const inner = document.getElementById("host")!.attachShadow({ mode: "open" }).appendChild(document.createElement("i"));
    const el = (id: string): Element => document.getElementById(id)!;

    const some = record({ sessionSampleRate: 1, unmask: ".open", maskPatterns });
    expect(some.runs[0].maskTextFn("Assign EMP-4821 or emp-1", el("who"))).toBe("Assign ******** or emp-1");
    expect(some.runs[0].maskTextFn("Assign EMP-4821", el("who"))).toBe("Assign ********");
    expect(some.runs[0].maskTextFn("Plain text", el("body"))).toBe("***** ****");
    expect(some.runs[0].maskInputFn("to Jo@Example.com", el("field"))).toBe("to **************");
    expect(some.runs[0].maskInputFn("hunter2", el("pw"))).toBe("*******");
    some.recorder.mirror = { getId: () => -1, getNode: () => el("who") };
    some.emit({ data: { source: 0, attributes: [{ id: 7, attributes: { title: "Open EMP-4821" } }] } });
    expect(JSON.stringify((await some.flushed(1))[0].events)).toContain('"title":"Open ********"');
    some.rum.shutdown();
    await wait(30);
    sessionStorage.clear();

    // Nothing is masked as a whole here, so every text and input goes through the patterns.
    const all = record({ sessionSampleRate: 1, maskAllText: false, maskAllInputs: false, maskPatterns });
    expect(all.runs[0]).toMatchObject({ maskTextSelector: "*", maskAllInputs: true });
    expect(all.runs[0].maskTextFn("Plain EMP-1", el("body"))).toBe("Plain *****");
    expect(all.runs[0].maskTextFn("Jane", el("private"))).toBe("****");
    expect(all.runs[0].maskTextFn("Jane", inner)).toBe("****");
    expect(all.runs[0].maskInputFn("note EMP-1", el("field"))).toBe("note *****");
    expect(all.runs[0].maskInputFn("hunter2", el("pw"))).toBe("*******");
    all.recorder.mirror = { getId: () => -1, getNode: () => el("body") };
    all.emit({ data: { source: 0, attributes: [{ id: 7, attributes: { "aria-label": "Call EMP-4821" } }] } });
    expect(JSON.stringify((await all.flushed(1))[0].events)).toContain('"aria-label":"Call ********"');
  });

  it("masks what matches in clicks, console lines and calls, before they are cut", async () => {
    page('<button aria-label="Open EMP-4821">EMP-4821 today</button>');
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { flushed, app } = record({ sessionSampleRate: 1, maskAllText: false, console: ["warn"], networkDetailUrls: ["https://api.example.com"], networkResponseHeaders: ["x-owner"], maskPatterns });
    document.querySelector("button")!.click();
    console.warn("saved EMP-4821");
    console.warn("x".repeat(996) + " EMP-4821");
    app.mockResolvedValueOnce(new Response(JSON.stringify({ owner: "jo@example.com" }), { headers: { "Content-Type": "application/json", "X-Owner": "EMP-4821" } }));
    await fetch("https://api.example.com/v1/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: "EMP-4821" }) });
    await wait(10);
    const segments = await flushed(1);
    expect(tagged(segments, "apilens.click")[0]).toMatchObject({ label: "Open ********", text: "******** today" });
    expect(tagged(segments, "apilens.console").map((l) => String(l.message).slice(-8))).toEqual(["********", "xxxx ***"]);
    const [call] = tagged(segments, "apilens.network") as unknown as Array<{ request: { body: string }; response: { body: string; headers: Record<string, string> } }>;
    expect(call.request.body).toBe('{"to":"********"}');
    expect(call.response.headers["x-owner"]).toBe("********");
    expect(call.response.body).toBe('{"owner":"**************"}');
  });
});

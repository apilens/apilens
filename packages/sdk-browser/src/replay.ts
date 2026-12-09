import { record } from "@rrweb/record";

import { capture, type CaptureOptions } from "./replay-capture";
import { createCompressor } from "./replay-compress";
import type { ReplayHandle, ReplayHost, ReplayIntegration } from "./types";

export type { CaptureOptions, ClickPayload, ConsoleLevel, NetworkPart, NetworkPayload } from "./replay-capture";

/**
 * Session replay: an opt-in recording of what the page showed, sent to
 * `POST /v1/rum/replay` as numbered segments. This entry carries the recorder
 * and is only downloaded by apps that import it.
 */

export const REPLAY_KEY = "apilens_rum_replay";
/** A segment goes out early when it holds this much. */
export const SEGMENT_FLUSH_BYTES = 512 * 1024;
/** One segment never holds more than this, unless a single event is larger. */
const SEGMENT_MAX_BYTES = 1024 * 1024;
/**
 * The endpoint takes 4 MiB per request and 20 MiB of events; stay clear of both.
 * One event may be that large: the first snapshot of a page carries all of its stylesheets.
 */
const BODY_MAX_BYTES = 4 * 1024 * 1024 - 8 * 1024;
const EVENTS_MAX_BYTES = 18 * 1024 * 1024;
/** What may wait in memory before the recorder gives up. */
const MEMORY_MAX_BYTES = 40 * 1024 * 1024;
const MAX_SEGMENTS = 4000;
export const REPLAY_MAX_MS = 60 * 60 * 1000;
const CHECKOUT_MS = 60 * 1000;
/** A request the browser may finish after the page is gone must be this small. */
const KEEPALIVE_MAX_BYTES = 60 * 1024;

const MEDIA = "img,video,audio,picture,svg,canvas,object,embed,iframe";
/** The custom event that says how the page was recorded: what was masked and blocked. */
export const OPTIONS_TAG = "apilens.options";

/** One recorder event. Only these fields are read; the rest belongs to the recorder and the player. */
export interface RecorderEvent {
  type: number;
  timestamp: number;
  data?: { href?: string; source?: number; tag?: string; payload?: unknown };
}

/** The part of the recorder's options this module sets. */
export interface RecorderOptions {
  emit(event: RecorderEvent, isCheckout?: boolean): void;
  checkoutEveryNms: number;
  maskAllInputs: boolean;
  maskInputOptions: { password: true };
  maskTextSelector?: string;
  maskTextClass: string;
  blockClass: string;
  blockSelector?: string;
  ignoreClass: string;
  inlineStylesheet: boolean;
  inlineImages: false;
  collectFonts: true;
  recordCanvas: false;
  recordCrossOriginIframes: false;
  slimDOMOptions: "all";
  sampling: { mousemove: number; scroll: number; input: "last" };
  errorHandler(error: unknown): void;
}

export type Recorder = ((options: RecorderOptions) => (() => void) | undefined) & {
  takeFullSnapshot?(isCheckout?: boolean): void;
};

export interface ReplayOptions extends CaptureOptions {
  /** 0..1, default 0: the share of sessions recorded from their start. */
  sessionSampleRate?: number;
  /**
   * 0..1, default 0: the share of the other sessions that keep the last minute
   * or two in memory and are stored only if an error happens.
   */
  onErrorSampleRate?: number;
  /** Default true: every text on the page is recorded as asterisks. */
  maskAllText?: boolean;
  /** Default true: every input value is recorded as asterisks. Passwords always are. */
  maskAllInputs?: boolean;
  /** Default true: images, video, audio, SVG, canvas and embedded frames are recorded as empty boxes. */
  blockAllMedia?: boolean;
  /** More elements to record as empty boxes, as a CSS selector. `.apilens-block` always is. */
  block?: string;
  /** More elements whose text is masked, as a CSS selector. `.apilens-mask` always is. */
  mask?: string;
  /** Default 5000. */
  flushIntervalMs?: number;
  /**
   * Default true: segments are compressed in a worker, off the page's main
   * thread. The worker is started from a `blob:` URL; where the page's
   * Content Security Policy does not allow that, compression falls back to
   * the main thread. Set false to never start a worker.
   */
  compressionWorker?: boolean;
  /** @internal The recorder, replaced in tests. */
  recorder?: Recorder;
}

type ReplayType = "session" | "buffer";

/** What a multi-page session keeps between pages, in `sessionStorage`. */
interface State {
  /** The RUM session the recording belongs to. */
  id: string;
  /** How the session was sampled; "off": not recorded. */
  type: ReplayType | "off";
  /** Segments are being sent. A buffer recording is not live until an error happens. */
  live: boolean;
  /** Number of the next segment. It moves when the endpoint has stored one. */
  next: number;
  /** When the first segment was cut, for the 60 minute limit. */
  startedAt: number;
  /** The recording ended: limit reached, or the endpoint refused it. */
  done: boolean;
}

interface Item {
  json: string;
  at: number;
  full: boolean;
  /** The person did something: pointer, scroll, input or touch. */
  active: boolean;
}

/** Recorder events in order, with their size. */
interface Chunk {
  items: Item[];
  bytes: number;
}

interface Segment {
  id: number;
  items: Item[];
  retried?: boolean;
}

const rate = (v: unknown): number => (typeof v === "number" && v > 0 ? Math.min(1, v) : 0);

const chunk = (): Chunk => ({ items: [], bytes: 0 });

function add(to: Chunk, json: string, event: RecorderEvent): void {
  // Incremental snapshot (3) from the pointer (1, 2, 6), a scroll (3) or an input (5).
  const source = event.type === 3 && event.data ? event.data.source : undefined;
  to.items.push({
    json,
    at: event.timestamp,
    full: event.type === 2,
    active: source === 1 || source === 2 || source === 3 || source === 5 || source === 6,
  });
  to.bytes += json.length;
}

/**
 * The replay integration for `init`:
 *
 * ```ts
 * init({ key, endpoint, replay: replay({ onErrorSampleRate: 1 }) });
 * ```
 *
 * Nothing is recorded unless one of the two rates is above 0.
 */
export function replay(options: ReplayOptions = {}): ReplayIntegration {
  return { setup: (host) => createRecorder(options, host) };
}

function createRecorder(o: ReplayOptions, host: ReplayHost): ReplayHandle {
  const { debug } = host;
  const recorder: Recorder = o.recorder || (record as unknown as Recorder);
  const sessionRate = rate(o.sessionSampleRate);
  const errorRate = rate(o.onErrorSampleRate);

  let state: State | undefined;
  let stopRecorder: (() => void) | undefined;
  /** Removes the click, console and network capture of the running recording. */
  let stopCapture: (() => void) | undefined;
  /** The recorder is running. It emits its first snapshot before it returns. */
  let recording = false;
  /** Buffer mode, before an error: the events since the full snapshot before last. */
  let previous = chunk();
  let current = chunk();
  /** Live: the events of the segments to come. */
  let pending = chunk();
  let inFlight = false;
  /** A segment that failed once and waits for the next tick. */
  let again: Segment | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const compressor = createCompressor(o.compressionWorker !== false, debug);

  const guard =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args);
      } catch (err) {
        debug(err);
      }
    };

  function save(): void {
    try {
      if (state) sessionStorage.setItem(REPLAY_KEY, JSON.stringify(state));
    } catch {
      // in memory only
    }
  }

  /** The state of the session `id`: what an earlier page left, or a new decision. */
  function load(id: string): State {
    try {
      const s = JSON.parse(sessionStorage.getItem(REPLAY_KEY) || "null") as State | null;
      if (
        s &&
        s.id === id &&
        (s.type === "session" || s.type === "buffer" || s.type === "off") &&
        s.next >= 0 &&
        s.next <= MAX_SEGMENTS &&
        isFinite(s.startedAt)
      ) {
        return { id, type: s.type, live: !!s.live, next: Math.floor(s.next), startedAt: s.startedAt, done: !!s.done };
      }
    } catch {
      // blocked or corrupt: decide again
    }
    const type = Math.random() < sessionRate ? "session" : Math.random() < errorRate ? "buffer" : "off";
    return { id, type, live: type === "session", next: 0, startedAt: 0, done: false };
  }

  function halt(): void {
    const stop = stopRecorder;
    stopRecorder = undefined;
    recording = false;
    // The capture's patches sit on top of everyone else's: they come off first.
    const uncapture = stopCapture;
    stopCapture = undefined;
    if (uncapture) guard(uncapture)();
    if (stop) guard(stop)();
    if (timer) clearInterval(timer);
    timer = undefined;
    previous = chunk();
    current = chunk();
  }

  /** The recording is over for this session, on this page and the next. */
  function end(why: string): void {
    debug("replay stopped:", why);
    halt();
    pending = chunk();
    again = undefined;
    if (state) state.done = true;
    save();
  }

  const onEvent = guard((event: RecorderEvent, isCheckout?: boolean): void => {
    if (!state || state.done || !recording) return;
    // The page's URL goes out like every other URL: no query string, no fragment.
    if (event.type === 4 && event.data && typeof event.data.href === "string") {
      try {
        const url = new URL(event.data.href);
        event.data.href = url.origin + url.pathname;
      } catch {
        event.data.href = "";
      }
    }
    const json = JSON.stringify(event);
    if (json.length > EVENTS_MAX_BYTES) return end("a single recorder event is too large to send");
    if (state.live) {
      add(pending, json, event);
      if (pending.bytes > MEMORY_MAX_BYTES) return end("segments are not getting through");
      if (event.type === 2) describe(event.timestamp);
      if (pending.bytes >= SEGMENT_FLUSH_BYTES) flush();
      return;
    }
    // A checkout starts with a meta event: the older half of the buffer goes.
    if (isCheckout && event.type === 4) {
      previous = current;
      current = chunk();
    }
    add(current, json, event);
    if (previous.bytes + current.bytes > MEMORY_MAX_BYTES) {
      if (previous.items.length) previous = chunk();
      else return end("the page is too large to keep in memory");
    }
    if (event.type === 2) describe(event.timestamp);
  });

  /**
   * How this page is recorded, written after every full snapshot so that a
   * recording cut anywhere still says it. The player reads it to tell a
   * masked page from a broken one.
   */
  function describe(at: number): void {
    onEvent({
      type: 5,
      timestamp: at,
      data: {
        tag: OPTIONS_TAG,
        payload: {
          mask_all_text: o.maskAllText !== false,
          mask_all_inputs: o.maskAllInputs !== false,
          block_all_media: o.blockAllMedia !== false,
          mask: !!o.mask,
          block: !!o.block,
          console: !!o.console,
          network_details: !!(o.networkDetailUrls && o.networkDetailUrls.length),
        },
      },
    });
  }

  function start(): void {
    if (closed) return;
    halt();
    pending = chunk();
    again = undefined;
    const session = host.session();
    if (!session.sampled) {
      state = undefined;
      return;
    }
    state = load(session.id);
    save();
    if (state.type === "off" || state.done) return;
    const selector = (base: string | false, extra?: string): string | undefined =>
      [base, extra].filter(Boolean).join(",") || undefined;
    recording = true;
    stopRecorder =
      recorder({
        emit: onEvent,
        checkoutEveryNms: CHECKOUT_MS,
        maskAllInputs: o.maskAllInputs !== false,
        maskInputOptions: { password: true },
        maskTextSelector: o.maskAllText !== false ? "*" : o.mask || undefined,
        maskTextClass: "apilens-mask",
        blockClass: "apilens-block",
        blockSelector: selector(o.blockAllMedia !== false && MEDIA, o.block),
        ignoreClass: "apilens-ignore",
        inlineStylesheet: true,
        inlineImages: false,
        collectFonts: true,
        recordCanvas: false,
        recordCrossOriginIframes: false,
        slimDOMOptions: "all",
        sampling: { mousemove: 50, scroll: 150, input: "last" },
        errorHandler: debug,
      }) || undefined;
    if (!stopRecorder) {
      debug("the recorder did not start");
      halt();
      return;
    }
    // Text may be named in a click only where the recording shows it too.
    const hidden = [".apilens-mask", ".apilens-block", o.mask, o.block].filter(Boolean).join(",");
    stopCapture = capture(o, {
      readable: (el) => o.maskAllText === false && !el.closest(hidden),
      // A custom event (type 5) in the recorder's stream, at the moment it is known.
      emit: (tag, payload) => onEvent({ type: 5, timestamp: Date.now(), data: { tag, payload } }),
      debug,
    });
    timer = setInterval(flush, Math.max(100, o.flushIntervalMs || 5000));
  }

  /** The next segment: events in order, up to the size cap. */
  function cut(): Segment | undefined {
    if (!state || !pending.items.length) return;
    let n = 0;
    let bytes = 0;
    while (n < pending.items.length && (!n || bytes + pending.items[n].json.length <= SEGMENT_MAX_BYTES)) {
      bytes += pending.items[n++].json.length;
    }
    const items = pending.items.splice(0, n);
    pending.bytes -= bytes;
    return { id: state.next, items };
  }

  function post(body: Blob, small: boolean): Promise<number> {
    try {
      if (!host.fetch) return Promise.resolve(0);
      return host.fetch
        .call(window, host.url, {
          method: "POST",
          body,
          // A CORS-safelisted content type and no other header: no preflight.
          headers: { "Content-Type": "text/plain" },
          keepalive: small,
          credentials: "omit",
          mode: "cors",
        })
        .then(
          (res) => res.status,
          () => 0,
        );
    } catch {
      return Promise.resolve(0);
    }
  }

  function send(segment: Segment): void {
    const owner = state;
    if (!owner) return;
    inFlight = true;
    const { items } = segment;
    const payload = "[" + items.map((item) => item.json).join(",") + "]";
    let first = items[0].at;
    let last = first;
    for (const item of items) {
      first = Math.min(first, item.at);
      last = Math.max(last, item.at);
    }
    void compressor
      .gzip(payload)
      .then((packed) => {
        const header = JSON.stringify({
          session_id: owner.id,
          segment_id: segment.id,
          replay_type: owner.type,
          encoding: packed ? "gzip" : "identity",
          started_at: new Date(first).toISOString(),
          ended_at: new Date(last).toISOString(),
          events: items.length,
          full_snapshot: items.some((item) => item.full),
          sdk: host.sdk,
          environment: host.environment,
          release: host.release,
        });
        const body = new Blob([header, "\n", packed || payload], { type: "text/plain" });
        if (body.size > BODY_MAX_BYTES) return 413;
        return post(body, body.size <= KEEPALIVE_MAX_BYTES);
      })
      .then((status) => {
        inFlight = false;
        // The session was replaced, or the recorder shut down, while this was on its way.
        if (state !== owner || owner.done) return;
        if (status >= 200 && status < 300) {
          owner.next = segment.id + 1;
          if (!owner.startedAt) owner.startedAt = first;
          save();
          if (items.some((item) => item.active)) host.touch();
          if (state !== owner) return;
          if (owner.next >= MAX_SEGMENTS) return end("the recording reached its segment limit");
          if (Date.now() - owner.startedAt > REPLAY_MAX_MS) return end("the recording reached 60 minutes");
          if (pending.bytes >= SEGMENT_FLUSH_BYTES) flush();
          return;
        }
        if ((!status || status >= 500) && !segment.retried) {
          // Once more on the next tick. A recording with a hole cannot be played, so nothing is skipped.
          segment.retried = true;
          again = segment;
          return;
        }
        end("the endpoint answered " + (status || "nothing"));
      })
      .catch((err) => {
        inFlight = false;
        debug(err);
      });
  }

  const flush = guard((): void => {
    if (closed || inFlight || !state || !state.live || state.done) return;
    const segment = again || cut();
    again = undefined;
    if (segment) send(segment);
  });

  const onHidden = guard((): void => {
    if (document.visibilityState === "hidden") flush();
  });
  document.addEventListener("visibilitychange", onHidden);

  guard(start)();

  return {
    onError: guard(() => {
      if (!state || state.live || state.done || state.type !== "buffer" || !recording) return;
      // From here on the buffer is a recording: what led to the error, then what follows it.
      state.live = true;
      save();
      pending = { items: previous.items.concat(current.items, pending.items), bytes: previous.bytes + current.bytes + pending.bytes };
      previous = chunk();
      current = chunk();
      flush();
    }),
    onSession: guard(start),
    stop: guard(() => {
      flush();
      closed = true;
      halt();
      // A segment the worker still has is finished on the main thread.
      compressor.close();
      document.removeEventListener("visibilitychange", onHidden);
    }),
  };
}

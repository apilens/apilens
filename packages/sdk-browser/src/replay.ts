import { record } from "@rrweb/record";

import { capture, type CaptureOptions } from "./replay-capture";
import { isUnmasked, isWithin, maskAttributes, scrubber, stars, type AttributeRules, type Maskable } from "./replay-mask";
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
/** What the browser may finish after the page is gone: the keepalive requests in flight together stay this small. */
const KEEPALIVE_MAX_BYTES = 60 * 1024;

/** A segment that got no answer, or a 5xx, is sent again after these waits; then the recording ends. */
const RETRY_AFTER_MS = [5000, 10_000, 30_000];
/** Nobody has done anything for this long: the recorder stops until they do. */
export const IDLE_PAUSE_MS = 5 * 60 * 1000;
/** One DOM change touching more nodes than this is not kept, and the recorder stops until the next activity. */
export const MUTATION_MAX = 10_000;
/** A page that keeps changing like that is not recorded further. */
const MUTATION_PAUSES_MAX = 3;

const MEDIA = [
  "img",
  "video",
  "audio",
  "picture",
  "svg",
  "canvas",
  "object",
  "embed",
  "iframe",
  "map",
  'link[rel~="icon"]',
  'link[rel="apple-touch-icon"]',
];
/** Never recorded: a base URL would send the replay's links elsewhere, and an inline frame is a document of its own. */
const ALWAYS_BLOCKED = "base,iframe[srcdoc]:not([src])";
/** Pictures of a canvas a second, and how they are encoded: small enough to send, clear enough to read a chart. */
const CANVAS_FPS = 2;
const CANVAS_PICTURE = { type: "image/webp", quality: 0.5 };
const ACTIVITY = ["pointerdown", "keydown", "scroll", "touchstart"];
/** The custom event that says how the page was recorded: what was masked and blocked. */
export const OPTIONS_TAG = "apilens.options";
/** The custom event that says the recorder stopped for a while, and why. */
export const PAUSE_TAG = "apilens.pause";

/** One recorder event. Only these fields are read; the rest belongs to the recorder and the player. */
export interface RecorderEvent {
  type: number;
  timestamp: number;
  data?: {
    href?: string;
    source?: number;
    tag?: string;
    payload?: unknown;
    adds?: unknown[];
    removes?: unknown[];
    texts?: unknown[];
    attributes?: unknown[];
  };
}

/** The part of the recorder's options this module sets. */
export interface RecorderOptions {
  emit(event: RecorderEvent, isCheckout?: boolean): void;
  checkoutEveryNms: number;
  maskAllInputs: boolean;
  maskInputOptions: { password: true };
  maskTextSelector?: string;
  maskTextClass: string;
  maskTextFn(text: string, element: Element | null): string;
  maskInputFn(text: string, element: Element | null): string;
  blockClass: string;
  blockSelector?: string;
  ignoreClass: string;
  ignoreSelector: string;
  ignoreCSSAttributes: Set<string>;
  inlineStylesheet: boolean;
  inlineImages: false;
  collectFonts: true;
  recordCanvas: boolean;
  dataURLOptions?: { type: string; quality: number };
  recordCrossOriginIframes: false;
  slimDOMOptions: "all";
  sampling: { mousemove: number | false; scroll: number; input: "last"; canvas?: number };
  /** True: the error is dealt with, and is not thrown into the page. */
  errorHandler(error: unknown): boolean;
}

export type Recorder = ((options: RecorderOptions) => (() => void) | undefined) & {
  takeFullSnapshot?(isCheckout?: boolean): void;
  /** The recorder's ids for the page's nodes. */
  mirror?: { getId(node: Node): number; getNode(id: number): Node | null };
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
  /** Elements whose text, labels and input values stay readable while the rest is masked, as a CSS selector. What `mask` or `.apilens-mask` marks inside them stays masked. Passwords always are masked. */
  unmask?: string;
  /**
   * What is recorded as asterisks wherever it appears in text that is otherwise
   * readable: page text, labels, input values, clicks, console lines, and the
   * headers and bodies of listed calls. For what has a fixed shape, such as
   * `/EMP-\d+/`; it does not replace masking.
   */
  maskPatterns?: RegExp[];
  /** Media elements that are recorded while the rest is blocked, as a CSS selector. */
  unblock?: string;
  /**
   * Default false: what the page draws on `<canvas>` elements is recorded as
   * pictures, a few a second, also while media is blocked. A canvas cannot be
   * masked: turn this on only where the drawings show nothing private, and
   * keep the others out with `block`.
   */
  recordCanvas?: boolean;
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
  /** @internal The waits before a failed segment is sent again. */
  retryAfterMs?: number[];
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
  /**
   * Number of the next segment. It moves when a segment is cut, before it is
   * sent: a page that goes away before its last answer leaves no number for
   * the next page to send again. A retry keeps its segment's number.
   */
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
  /** How often it has failed. */
  failed?: number;
  /** Not sent again before this. */
  notBefore?: number;
}

const IOS = typeof navigator !== "undefined" && /iP(hone|ad|od)/.test(navigator.userAgent || "");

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
  /** Segments sent and not yet answered. */
  let inFlight = 0;
  /** Bytes of the keepalive requests among them. */
  let keepalive = 0;
  /** Segments that failed and wait to be sent again, lowest number first. */
  let again: Segment[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  /** The page is hidden or going away: everything that waits is sent, one segment after the other. */
  let draining = false;
  /** The recorder is stopped until the person does something. */
  let paused = false;
  let lastActive = 0;
  let mutationPauses = 0;
  const retryAfter = o.retryAfterMs || RETRY_AFTER_MS;
  const scrub = scrubber(o.maskPatterns);
  const allText = o.maskAllText !== false;
  const allInputs = o.maskAllInputs !== false;
  const rules: AttributeRules = {
    text: allText,
    scrub,
    media: o.blockAllMedia !== false,
    unmasked: (el) => unmasked(el),
    element: (id) => {
      const node = recorder.mirror && recorder.mirror.getNode(id);
      return node && node.nodeType === 1 ? (node as Element) : undefined;
    },
    styleText: (id) => {
      const node = recorder.mirror && recorder.mirror.getNode(id);
      return !!node && node.nodeType === 3 && !!node.parentNode && node.parentNode.nodeName === "STYLE";
    },
  };
  const masks = [".apilens-mask", o.mask].filter(Boolean).join(",");
  const unmasked = (el: Element | null): boolean => isUnmasked(el, o.unmask, masks);
  /** A password, also while the page shows it as text: the recorder marks an input whose type it saw change. */
  const isPassword = (el: Element | null): boolean =>
    !!el && ((el as HTMLInputElement).type === "password" || el.hasAttribute("data-rr-is-password"));
  const maskText = (text: string, el: Element | null): string =>
    // Without an element there is no telling what it was marked as.
    unmasked(el) || (!allText && el && !isWithin(el, masks)) ? (scrub ? scrub(text) : text) : stars(text);
  const maskInput = (text: string, el: Element | null): string =>
    !isPassword(el) && (unmasked(el) || !allInputs) ? (scrub ? scrub(text) : text) : "*".repeat(text.length);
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

  /** Stops the recorder and the capture. What was recorded stays. */
  function quiet(): void {
    const stop = stopRecorder;
    stopRecorder = undefined;
    recording = false;
    // The capture's patches sit on top of everyone else's: they come off first.
    const uncapture = stopCapture;
    stopCapture = undefined;
    if (uncapture) guard(uncapture)();
    if (stop) guard(stop)();
  }

  function halt(): void {
    quiet();
    if (paused) for (const type of ACTIVITY) window.removeEventListener(type, onActivity, true);
    paused = false;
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
    again = [];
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
    if (event.type === 3 && event.data && event.data.source === 0) {
      const { adds, removes, texts, attributes } = event.data;
      const count = (adds || []).length + (removes || []).length + (texts || []).length + (attributes || []).length;
      // Without this change the rest would not replay: the recorder starts over with the next activity.
      if (count > MUTATION_MAX) return pause("mutations", count);
    }
    if (event.type === 2 || event.type === 3) maskAttributes(event as Maskable, rules);
    const json = JSON.stringify(event);
    if (json.length > EVENTS_MAX_BYTES) return end("a single recorder event is too large to send");
    if (state.live) {
      add(pending, json, event);
      if (pending.items[pending.items.length - 1].active) lastActive = event.timestamp;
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
    if (current.items[current.items.length - 1].active) lastActive = event.timestamp;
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
          record_canvas: !!o.recordCanvas,
          mask: !!o.mask,
          block: !!o.block,
          unmask: !!o.unmask,
          unblock: !!o.unblock,
          console: !!o.console,
          network_details: !!(o.networkDetailUrls && o.networkDetailUrls.length),
        },
      },
    });
  }

  /**
   * The recorder stops until the person does something, and then starts over
   * with a new snapshot: after five minutes without activity, and after a DOM
   * change too large to keep.
   */
  function pause(reason: "idle" | "mutations", count?: number): void {
    if (!state || state.done || !recording) return;
    if (reason === "mutations" && ++mutationPauses > MUTATION_PAUSES_MAX) return end("the page keeps changing too much at once");
    debug("replay paused:", reason);
    onEvent({ type: 5, timestamp: Date.now(), data: { tag: PAUSE_TAG, payload: count ? { reason, count } : { reason } } });
    quiet();
    paused = true;
    for (const type of ACTIVITY) window.addEventListener(type, onActivity, { capture: true, passive: true });
    flush();
  }

  const onActivity = guard((): void => {
    if (!paused) return;
    paused = false;
    for (const type of ACTIVITY) window.removeEventListener(type, onActivity, true);
    if (closed || !state || state.done) return;
    // The session may have ended while nothing happened: its successor decides for itself.
    if (host.session().id !== state.id) return start();
    run();
  });

  const tick = guard((): void => {
    if (recording && lastActive && Date.now() - lastActive > IDLE_PAUSE_MS) pause("idle");
    flush();
  });

  function start(): void {
    if (closed) return;
    halt();
    pending = chunk();
    again = [];
    mutationPauses = 0;
    const session = host.session();
    if (!session.sampled) {
      state = undefined;
      return;
    }
    state = load(session.id);
    // An earlier page cut the last segment there may be, and went away before it was answered.
    if (state.next >= MAX_SEGMENTS) state.done = true;
    save();
    if (state.type === "off" || state.done) return;
    run();
  }

  /** Starts the recorder for the session `state` describes. It begins with a full snapshot. */
  function run(): void {
    const unblock = o.unblock ? ":not(" + o.unblock + ")" : "";
    const media = o.recordCanvas ? MEDIA.filter((m) => m !== "canvas") : MEDIA;
    const blocked = [ALWAYS_BLOCKED, o.blockAllMedia !== false && media.map((m) => m + unblock).join(","), o.block]
      .filter(Boolean)
      .join(",");
    recording = true;
    lastActive = Date.now();
    stopRecorder =
      recorder({
        emit: onEvent,
        checkoutEveryNms: CHECKOUT_MS,
        // With patterns the recorder asks about every text and input, also those that stay readable.
        maskAllInputs: allInputs || !!scrub,
        maskInputOptions: { password: true },
        maskTextSelector: allText || scrub ? "*" : o.mask || undefined,
        maskTextClass: "apilens-mask",
        maskTextFn: maskText,
        maskInputFn: maskInput,
        blockClass: "apilens-block",
        blockSelector: blocked,
        ignoreClass: "apilens-ignore",
        ignoreSelector: 'input[type="file"]',
        ignoreCSSAttributes: new Set(o.blockAllMedia !== false ? ["background-image"] : []),
        inlineStylesheet: true,
        inlineImages: false,
        collectFonts: true,
        recordCanvas: !!o.recordCanvas,
        dataURLOptions: CANVAS_PICTURE,
        recordCrossOriginIframes: false,
        slimDOMOptions: "all",
        // Safari on iOS fires moves faster than it can afford to have them recorded.
        // A canvas is recorded as pictures of it, not as every call that drew it.
        sampling: { mousemove: IOS ? false : 50, scroll: 150, input: "last", ...(o.recordCanvas ? { canvas: CANVAS_FPS } : {}) },
        errorHandler: (err) => {
          debug(err);
          return true;
        },
      }) || undefined;
    if (!stopRecorder) {
      debug("the recorder did not start");
      halt();
      return;
    }
    // Text may be named in a click only where the recording shows it too.
    const hidden = [masks, ".apilens-block", o.block].filter(Boolean).join(",");
    stopCapture = capture(o, {
      readable: (el) => !el.closest(hidden) && !el.querySelector(hidden) && (!allText || unmasked(el)),
      scrub,
      nodeId: (el) => {
        const id = recorder.mirror ? recorder.mirror.getId(el) : -1;
        return id > 0 ? id : undefined;
      },
      // A custom event (type 5) in the recorder's stream, at the moment it is known.
      emit: (tag, payload) => onEvent({ type: 5, timestamp: Date.now(), data: { tag, payload } }),
      debug,
    });
    if (!timer) timer = setInterval(tick, Math.max(100, o.flushIntervalMs || 5000));
  }

  /** The next segment: events in order, up to the size cap. Its number is taken, and kept for the next page. */
  function cut(): Segment | undefined {
    if (!state || !pending.items.length || state.next >= MAX_SEGMENTS) return;
    let n = 0;
    let bytes = 0;
    while (n < pending.items.length && (!n || bytes + pending.items[n].json.length <= SEGMENT_MAX_BYTES)) {
      bytes += pending.items[n++].json.length;
    }
    const items = pending.items.splice(0, n);
    pending.bytes -= bytes;
    const id = state.next++;
    if (!state.startedAt) state.startedAt = items[0].at;
    save();
    return { id, items };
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
    inFlight++;
    let small = 0;
    let answered = false;
    const settle = (): void => {
      if (answered) return;
      answered = true;
      inFlight--;
      keepalive -= small;
    };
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
        if (keepalive + body.size <= KEEPALIVE_MAX_BYTES) keepalive += small = body.size;
        return post(body, small > 0);
      })
      .then((status) => {
        settle();
        // The session was replaced, or the recorder shut down, while this was on its way.
        if (state !== owner || owner.done) return;
        if (status >= 200 && status < 300) {
          if (items.some((item) => item.active)) host.touch();
          if (state !== owner) return;
          if (segment.id + 1 >= MAX_SEGMENTS) return end("the recording reached its segment limit");
          if (Date.now() - owner.startedAt > REPLAY_MAX_MS) return end("the recording reached 60 minutes");
          if (pending.bytes >= SEGMENT_FLUSH_BYTES || draining) flush();
          return;
        }
        const failed = segment.failed || 0;
        if ((!status || status >= 500) && failed < retryAfter.length) {
          // The same segment again, later. A recording with a hole cannot be played, so nothing is skipped.
          segment.notBefore = Date.now() + retryAfter[failed];
          segment.failed = failed + 1;
          again.push(segment);
          again.sort((a, b) => a.id - b.id);
          return;
        }
        end("the endpoint answered " + (status || "nothing"));
      })
      .catch((err) => {
        settle();
        debug(err);
      });
  }

  /** The segment to send next. A retry goes first, and nothing passes it while it waits, unless the page is going away. */
  function take(now: boolean): Segment | undefined {
    if (!again.length) return cut();
    if (!now && (again[0].notBefore || 0) > Date.now()) return;
    return again.shift();
  }

  /** Sends the next segment, after the one on its way. `all`: every segment there is, at once, for a page that goes away. */
  const flush = guard((all?: boolean): void => {
    if (closed || (inFlight && !all) || !state || !state.live || state.done) return;
    for (let segment = take(!!all); segment; segment = all ? take(true) : undefined) send(segment);
  });

  const onHidden = guard((): void => {
    draining = document.visibilityState === "hidden";
    if (draining) flush();
  });
  /** The page is going away, or the window lost focus on the way there: send what there is. */
  const onLeave = guard((event: Event): void => {
    if (event.type !== "pagehide") return flush();
    // No answer will arrive to send the next one: everything goes now.
    draining = true;
    flush(true);
  });
  document.addEventListener("visibilitychange", onHidden);
  window.addEventListener("pagehide", onLeave);
  window.addEventListener("blur", onLeave);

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
      window.removeEventListener("pagehide", onLeave);
      window.removeEventListener("blur", onLeave);
    }),
  };
}

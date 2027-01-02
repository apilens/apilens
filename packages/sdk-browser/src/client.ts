import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";

import { createSessions, type Session } from "./session";
import type { CaptureErrorOptions, NavigationType, ReplayHandle, RumClient, RumEvent, RumOptions } from "./types";
import { byteLength, cut, hex, patch, safeString, uuid } from "./util";
import { defaultViewName } from "./view-name";

declare const __SDK_VERSION__: string;

/** A whole request body stays under this so it fits `sendBeacon` and `fetch` with `keepalive`. */
export const MAX_BODY_BYTES = 48 * 1024;
/** Room kept for the batch fields around `events`. */
const ENVELOPE_RESERVE = 2048;
const MAX_EVENT_BYTES = MAX_BODY_BYTES - ENVELOPE_RESERVE;
const MAX_QUEUE = 500;
const MAX_ERRORS_PER_VIEW = 50;
const MAX_ATTRIBUTES = 20;

const TRACEPARENT = /^[\da-f]{2}-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}$/;
const EXTENSION = /(chrome|moz|safari|safari-web)-extension:\/\//;

interface View {
  id: string;
  name: string;
  path: string;
  session: Session;
  errors: number;
  /** Error fingerprint → when it was last sent. */
  seen: Record<string, number>;
}

interface Entry {
  session: Session;
  json: string;
  bytes: number;
  retried?: boolean;
  /** The failed batch this entry goes out again with: same key, same drop counts. */
  batch?: Retry;
}

interface Retry {
  key: string;
  dropped?: Record<string, number>;
}

interface Batch {
  entries: Entry[];
  body: string;
  dropped?: Record<string, number>;
  /**
   * Idempotency key, made with the batch and reused when it is sent again, so a batch whose
   * answer was lost is not stored twice. Sent as `idempotency_key=` in the URL, not as an
   * `Idempotency-Key` header: a custom header would make every post a CORS preflight.
   */
  key: string;
}

interface Call {
  view: View;
  url: URL;
  method: string;
  startedAt: number;
  t0: number;
  target: boolean;
  traceId?: string;
  spanId?: string;
}

type Fields = Record<string, string | number | boolean | undefined>;

const done = Promise.resolve();

export const noopClient: RumClient = {
  startView() {},
  captureError() {},
  setAttributes() {},
  flush: () => done,
  shutdown() {},
  sessionId: "",
};

/** Maps the Navigation Timing and web-vitals vocabularies to ours. */
function navigationType(type: string | undefined): NavigationType {
  return type === "reload"
    ? "reload"
    : type === "back_forward" || type === "back-forward"
      ? "back_forward"
      : type === "back-forward-cache"
        ? "restore"
        : "navigate";
}

const clock = (): number => (typeof performance === "undefined" ? Date.now() : performance.now());

export function createClient(o: RumOptions, onStop: () => void): RumClient {
  const debug = (...args: unknown[]): void => {
    if (o.debug) console.debug("[apilens]", ...args);
  };

  /** Nothing the SDK does may throw into the page. */
  const guard =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args);
      } catch (err) {
        debug(err);
      }
    };

  // ---- configuration -------------------------------------------------------

  const base = o.endpoint.replace(/\/+$/, "");
  const endpoint = new URL(/\/v1\/rum$/.test(base) ? base : base + "/v1/rum", location.href);
  const keyed = (url: URL): string => url.href + (url.search ? "&" : "?") + "key=" + encodeURIComponent(o.key);
  const sendUrl = keyed(endpoint);
  const rate = Math.min(1, Math.max(0, typeof o.sessionSampleRate === "number" ? o.sessionSampleRate : 1));
  const maxBatch = Math.min(200, Math.max(1, o.maxBatchEvents || 50));
  const targets = o.traceTargets || [];
  const nativeFetch: typeof fetch | undefined = window.fetch;
  const envelope = {
    sdk: "apilens-browser-sdk/" + __SDK_VERSION__,
    environment: o.environment ? cut(String(o.environment), 128) : undefined,
    release: o.release ? cut(String(o.release), 128) : undefined,
  };

  const touch = createSessions(rate);
  const first = touch();
  if (!first.sampled) {
    // The session is out: nothing is patched, nothing is sent.
    debug("session not sampled");
    return { ...noopClient, shutdown: onStop, sessionId: first.id };
  }

  // ---- state ---------------------------------------------------------------

  let stopped = false;
  let view: View;
  /** The view LCP, FCP and TTFB belong to: the document load, or the last bfcache restore. */
  let documentView: View;
  /** With `trackViews: false`, the document load's view event waits for the first `startView()`. */
  let pendingView: NavigationType | undefined;
  let firstView = true;
  const attributes: Record<string, string> = {};
  const teardown: Array<() => void> = [];
  /** The recorder, when the app passed `replay`. */
  let recording: ReplayHandle | undefined;

  let queue: Entry[] = [];
  let queuedBytes = 0;
  const dropped: Record<string, number> = {};
  /** Drop counts are on a batch that has no answer yet. */
  let droppedInFlight = false;
  /** The last send failed: wait for the timer instead of trying again on every event. */
  let backoff = false;
  let sending: Promise<void> | undefined;
  let microtask = false;

  const hidden = (): boolean => document.visibilityState === "hidden";

  const drop = (reason: string, n = 1): void => {
    if (n > 0) dropped[reason] = (dropped[reason] || 0) + n;
  };

  // ---- attributes ----------------------------------------------------------

  function assign(into: Record<string, string>, from: Record<string, unknown> | undefined): Record<string, string> {
    for (const key in from) {
      const value = from[key];
      if (value == null) delete into[key];
      else if (key in into || Object.keys(into).length < MAX_ATTRIBUTES) into[key] = cut(safeString(value), 256);
    }
    return into;
  }

  // ---- queue and transport -------------------------------------------------

  function emit(v: View, type: RumEvent["type"], id: string, at: number, fields: Fields, extra?: Record<string, unknown>): void {
    if (stopped || !v.session.sampled) return;
    const base: Record<string, unknown> = {
      type,
      id,
      timestamp: new Date(at).toISOString(),
      view_id: v.id,
      view_name: v.name,
      view_path: v.path,
    };
    for (const key in fields) if (fields[key] !== undefined) base[key] = fields[key];
    const attrs = assign(assign({}, attributes), extra);
    if (Object.keys(attrs).length) base.attributes = attrs;

    let event = base as unknown as RumEvent;
    if (o.beforeSend) {
      try {
        const result = o.beforeSend(event);
        if (result === null) return;
        if (result && typeof result === "object") event = result;
      } catch (err) {
        debug("beforeSend threw; event sent unchanged", err);
      }
    }
    const json = JSON.stringify(event);
    const bytes = byteLength(json);
    if (bytes > MAX_EVENT_BYTES) return drop("event_too_large");

    queue.push({ session: v.session, json, bytes });
    queuedBytes += bytes;
    trim();
    if (hidden()) {
      // The page may never run a timer again: send as soon as this task's events are in.
      if (!microtask) {
        microtask = true;
        void done.then(() => {
          microtask = false;
          void flush();
        });
      }
    } else if (!backoff && (queue.length >= maxBatch || queuedBytes >= MAX_EVENT_BYTES)) {
      void flush();
    }
  }

  function trim(): void {
    while (queue.length > MAX_QUEUE) {
      queuedBytes -= queue.shift()!.bytes;
      drop("queue_full");
    }
  }

  /**
   * The next batch: one session, at most `maxBatch` events, under the body cap. A batch sent
   * again goes out alone, with its key and drop counts: never with newer events under its key.
   */
  function take(): Batch {
    const session = queue[0].session;
    const retry = queue[0].batch;
    let counts: Record<string, number> | undefined;
    if (retry) counts = retry.dropped;
    else if (!droppedInFlight && Object.keys(dropped).length) counts = { ...dropped };
    const head = JSON.stringify({ ...envelope, session_id: session.id, sample_rate: session.rate, dropped: counts });
    let size = byteLength(head) + 12;
    let n = 0;
    while (
      n < queue.length &&
      n < maxBatch &&
      queue[n].session === session &&
      queue[n].batch === retry &&
      (!n || retry || size + queue[n].bytes + 1 <= MAX_BODY_BYTES)
    ) {
      size += queue[n++].bytes + 1;
    }
    const entries = queue.splice(0, n);
    for (const e of entries) queuedBytes -= e.bytes;
    return {
      entries,
      dropped: counts,
      body: head.slice(0, -1) + ',"events":[' + entries.map((e) => e.json).join(",") + "]}",
      key: retry ? retry.key : uuid().replace(/-/g, ""),
    };
  }

  /** The endpoint URL for one batch: the public key, then the batch's idempotency key. */
  const batchUrl = (batch: Batch): string => sendUrl + "&idempotency_key=" + encodeURIComponent(batch.key);

  function accepted(batch: Batch): void {
    for (const reason in batch.dropped) {
      dropped[reason] -= batch.dropped[reason];
      if (!(dropped[reason] > 0)) delete dropped[reason];
    }
  }

  function beacon(batch: Batch): boolean {
    try {
      return (
        !!navigator.sendBeacon &&
        navigator.sendBeacon(batchUrl(batch), new Blob([batch.body], { type: "text/plain;charset=UTF-8" }))
      );
    } catch {
      return false;
    }
  }

  /** Resolves to the HTTP status, 0 when there was no answer. Uses the fetch that was there before ours. */
  function post(batch: Batch): Promise<number> {
    try {
      if (!nativeFetch) return Promise.resolve(beacon(batch) ? 202 : 0);
      return nativeFetch
        .call(window, batchUrl(batch), {
          method: "POST",
          body: batch.body,
          // A CORS-safelisted content type and no other header: no preflight.
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          keepalive: true,
          credentials: "omit",
          mode: "cors",
        })
        .then(
          (res) => {
            if (o.debug) res.text().then((text) => debug("endpoint answered", res.status, text), debug);
            return res.status;
          },
          () => 0,
        );
    } catch {
      return Promise.resolve(0);
    }
  }

  /** Resolves true when the next batch may go out. */
  function send(batch: Batch): Promise<boolean> {
    if (batch.dropped) droppedInFlight = true;
    return post(batch).then((status) => {
      if (batch.dropped) droppedInFlight = false;
      if (status >= 200 && status < 400) {
        accepted(batch);
        return true;
      }
      if (status === 401 || status === 403) {
        // Wrong key or origin. It will not get better on this page.
        debug("endpoint refused the key or the origin; telemetry is off for this page");
        // The client stays the one `init` returns, so a second init does not start over.
        queue = [];
        stop();
        return false;
      }
      // 409: the first post with this key is still being handled; send it again later.
      if (!status || status === 409 || status === 429 || status >= 500) {
        const again = batch.entries.filter((e) => !e.retried);
        drop("send_failed", batch.entries.length - again.length);
        const retry: Retry = { key: batch.key, dropped: batch.dropped };
        for (const e of again) {
          e.retried = true;
          e.batch = retry;
          queuedBytes += e.bytes;
        }
        queue = again.concat(queue);
        trim();
        backoff = true;
        return false;
      }
      drop("rejected", batch.entries.length);
      return true;
    });
  }

  function flush(pageIsGoing?: boolean): Promise<void> {
    try {
      if (pageIsGoing || hidden()) {
        while (queue.length) {
          const batch = take();
          if (beacon(batch)) accepted(batch);
          else void send(batch);
        }
        return done;
      }
      backoff = false;
      if (!sending) {
        const next = (): Promise<void> | void => {
          if (queue.length) return send(take()).then((go) => (go ? next() : undefined));
        };
        sending = done
          .then(next)
          .catch(debug)
          .then(() => {
            sending = undefined;
          });
      }
      return sending;
    } catch (err) {
      debug(err);
      return done;
    }
  }

  // ---- views ---------------------------------------------------------------

  function viewName(): string {
    try {
      const name = o.viewName && o.viewName(new URL(location.href));
      if (typeof name === "string" && name) return name;
    } catch (err) {
      debug("viewName threw", err);
    }
    return defaultViewName(location.pathname);
  }

  /** When the document's navigation began (ms since epoch); now when the browser cannot say. */
  function navigationStart(): number {
    try {
      const origin = performance.timeOrigin;
      if (Number.isFinite(origin) && origin > 0 && origin <= Date.now()) return Math.round(origin);
    } catch {
      // no Performance API
    }
    return Date.now();
  }

  function sendView(type: NavigationType): void {
    let referrer: string | undefined;
    // A document load starts at navigation start (performance.timeOrigin), which web vitals count
    // from; a route change starts now.
    const at = firstView ? navigationStart() : Date.now();
    if (firstView) {
      firstView = false;
      try {
        const host = new URL(document.referrer).host;
        if (host !== location.host) referrer = host;
      } catch {
        // no referrer
      }
    }
    pendingView = undefined;
    emit(view, "view", view.id, at, { navigation_type: type, referrer_host: referrer });
  }

  /** `keepName`: the same page seen again (restore, new session), so a name given by hand stays. */
  function newView(type: NavigationType | undefined, name?: string, keepName?: boolean): void {
    const path = location.pathname;
    const kept = keepName && view && view.path === path ? view.name : undefined;
    const session = touch();
    const rotated = view && view.session !== session;
    view = { id: uuid(), name: name || kept || viewName(), path, session, errors: 0, seen: {} };
    if (type) sendView(type);
    // A recording belongs to one session: the recorder starts over under the new id.
    if (rotated && recording) recording.onSession();
  }

  /** The view an event that is happening now belongs to; nothing when it must not be recorded. */
  function activeView(): View | undefined {
    if (stopped) return;
    if (touch() !== view.session) newView("restore", undefined, true);
    return view.session.sampled ? view : undefined;
  }

  function startView(name?: string): void {
    if (stopped) return;
    if (pendingView && touch() === view.session) {
      // Manual mode: the first call names the document load.
      view.path = location.pathname;
      view.name = name || viewName();
      sendView(pendingView);
    } else {
      newView("route_change", name);
    }
  }

  // ---- errors --------------------------------------------------------------

  function reportError(
    error: unknown,
    handled: boolean,
    fallbackMessage?: string,
    fallbackType = "Error",
    extra?: Record<string, unknown>,
    source?: string,
  ): void {
    const v = activeView();
    if (!v) return;
    const e = error as { name?: unknown; message?: unknown; stack?: unknown } | null | undefined;
    const isError = !!e && typeof e === "object" && typeof e.message === "string";
    const type = isError ? safeString(e!.name || "Error") : fallbackType;
    const message = isError ? (e!.message as string) : fallbackMessage || safeString(error);
    const stack = isError && typeof e!.stack === "string" ? e!.stack : undefined;
    if (!handled) {
      if (!stack && /^Script error\.?$/.test(message)) return;
      if (EXTENSION.test(stack || "") || EXTENSION.test(source || "")) return;
    }
    const frame = (stack || "").split("\n").find((line) => /^\s*at |@/.test(line)) || "";
    const fingerprint = type + "\n" + message + "\n" + frame;
    const now = Date.now();
    if (now - v.seen[fingerprint] < 1000) return;
    v.seen[fingerprint] = now;
    if (v.errors >= MAX_ERRORS_PER_VIEW) return drop("error_limit");
    v.errors++;
    emit(
      v,
      "error",
      uuid(),
      now,
      { error_type: cut(type, 256), message: cut(message, 1024), stack: stack && cut(stack, 8192), handled },
      extra,
    );
    // A recording that was only kept in memory is sent from here on.
    if (recording) recording.onError();
  }

  // ---- resources -----------------------------------------------------------

  function isTarget(url: URL): boolean {
    if (url.origin === location.origin) return true;
    const path = url.origin + url.pathname + "/";
    return targets.some((t) =>
      typeof t === "string" ? path.indexOf(t.replace(/\/+$/, "") + "/") === 0 : t.test(url.href),
    );
  }

  /** A fetch or XHR call is starting. Nothing is returned when it is not to be recorded. */
  function begin(method: string, rawUrl: string): Call | undefined {
    if (stopped) return;
    const url = new URL(rawUrl, location.href);
    // The SDK's own sends (events and replay segments) are not calls of the page.
    if (!/^https?:$/.test(url.protocol) || (url.origin === endpoint.origin && url.pathname.indexOf(endpoint.pathname) === 0)) return;
    const v = activeView();
    if (!v) return;
    return { view: v, url, method: method.toUpperCase(), startedAt: Date.now(), t0: clock(), target: isTarget(url) };
  }

  /**
   * Trace ids for a call to a trace target. A `traceparent` the application
   * set itself is reused and left alone; otherwise the header value to add is
   * returned.
   */
  function trace(call: Call, existing: string | null | undefined): string | undefined {
    if (existing) {
      const match = TRACEPARENT.exec(existing.trim().toLowerCase());
      if (match) {
        call.traceId = match[1];
        call.spanId = match[2];
      }
      return;
    }
    call.traceId = hex(16);
    call.spanId = hex(8);
    return "00-" + call.traceId + "-" + call.spanId + "-01";
  }

  const end = guard((call: Call, status: number): void => {
    emit(call.view, "resource", uuid(), call.startedAt, {
      method: call.method,
      url_host: call.url.host,
      url_path: call.url.pathname,
      status_code: status,
      duration_ms: Math.round((clock() - call.t0) * 10) / 10,
      trace_id: call.traceId,
      span_id: call.spanId,
    });
  });

  function patchFetch(): void {
    if (!nativeFetch) return;
    teardown.push(
      patch(window, "fetch", (original) => {
        return function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const args = arguments as unknown as Parameters<typeof fetch>;
          let call: Call | undefined;
          let traced: RequestInit | undefined;
          try {
            const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
            call = begin((init && init.method) || (request && request.method) || "GET", request ? request.url : String(input));
            if (call && call.target) {
              // Same rule as fetch itself: headers in `init` replace the Request's.
              const headers = new Headers((init && init.headers) || (request && request.headers) || undefined);
              const header = trace(call, headers.get("traceparent"));
              if (header) {
                headers.set("traceparent", header);
                // fetch(request, { headers }) is new Request(request, { headers }): the body is not read here.
                traced = { ...init, headers };
              }
            }
          } catch (err) {
            debug(err);
            call = traced = undefined;
          }
          if (!call) return original.apply(this as typeof globalThis, args);
          const started = call;
          let promise: Promise<Response>;
          try {
            promise = traced ? original.call(this as typeof globalThis, input, traced) : original.apply(this as typeof globalThis, args);
          } catch (err) {
            end(started, 0);
            throw err;
          }
          try {
            promise.then(
              (res) => end(started, res.status),
              () => end(started, 0),
            );
          } catch (err) {
            debug(err);
          }
          return promise;
        } as typeof fetch;
      }),
    );
  }

  function patchXhr(): void {
    if (typeof XMLHttpRequest === "undefined") return;
    const proto = XMLHttpRequest.prototype;
    const calls = new WeakMap<XMLHttpRequest, { method: string; url: string; traceparent?: string }>();
    let setHeader: XMLHttpRequest["setRequestHeader"];
    teardown.push(
      patch(proto, "open", (original) => {
        return function (this: XMLHttpRequest, method: string, url: string | URL) {
          try {
            calls.set(this, { method: String(method), url: String(url) });
          } catch (err) {
            debug(err);
          }
          return original.apply(this, arguments as unknown as Parameters<XMLHttpRequest["open"]>);
        } as XMLHttpRequest["open"];
      }),
      patch(proto, "setRequestHeader", (original) => {
        setHeader = original;
        return function (this: XMLHttpRequest, name: string, value: string) {
          try {
            const call = calls.get(this);
            if (call && String(name).toLowerCase() === "traceparent") call.traceparent = String(value);
          } catch (err) {
            debug(err);
          }
          return original.apply(this, arguments as unknown as [string, string]);
        };
      }),
      patch(proto, "send", (original) => {
        return function (this: XMLHttpRequest) {
          try {
            const info = calls.get(this);
            const call = info && begin(info.method, info.url);
            if (call) {
              if (call.target) {
                const header = trace(call, info!.traceparent);
                if (header) setHeader.call(this, "traceparent", header);
              }
              // status is 0 after an error, an abort or a timeout.
              this.addEventListener("loadend", () => end(call, this.status), { once: true });
            }
          } catch (err) {
            debug(err);
          }
          return original.apply(this, arguments as unknown as [Document | XMLHttpRequestBodyInit | null | undefined]);
        };
      }),
    );
  }

  // ---- wiring --------------------------------------------------------------

  function on<T extends Event>(target: EventTarget, type: string, handler: (event: T) => void, capture?: boolean): void {
    const listener = guard(handler) as EventListener;
    target.addEventListener(type, listener, capture);
    teardown.push(() => target.removeEventListener(type, listener, capture));
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // The recorder patched last, on top of the patches below: it goes first.
    if (recording) guard(recording.stop)();
    recording = undefined;
    for (const undo of teardown.splice(0)) guard(undo)();
  }

  const nav = performance.getEntriesByType && (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming);
  newView(undefined);
  documentView = view!;
  pendingView = navigationType(nav ? nav.type : undefined);
  if (o.trackViews !== false) {
    sendView(pendingView);
    const routeChanged = guard(() => {
      if (!stopped && location.pathname !== view.path) newView("route_change");
    });
    const wrapHistory = (original: History["pushState"]): History["pushState"] =>
      function (this: History) {
        const result = original.apply(this, arguments as unknown as Parameters<History["pushState"]>);
        routeChanged();
        return result;
      };
    teardown.push(patch(history, "pushState", wrapHistory), patch(history, "replaceState", wrapHistory));
    on(window, "popstate", routeChanged);
  }
  on<PageTransitionEvent>(window, "pageshow", (event) => {
    if (event.persisted) {
      newView("restore", undefined, true);
      documentView = view;
    }
  });

  if (o.trackResources !== false) {
    patchFetch();
    patchXhr();
  }

  if (o.trackErrors !== false) {
    on<ErrorEvent>(window, "error", (event) => {
      if (event.error != null || event.message) reportError(event.error, false, event.message, "Error", undefined, event.filename);
    });
    on<PromiseRejectionEvent>(window, "unhandledrejection", (event) => {
      reportError(event.reason, false, undefined, "UnhandledRejection");
    });
  }

  if (o.trackVitals !== false) {
    const report = guard((metric: { name: string; id: string; value: number; navigationType?: string }) => {
      const { name, value } = metric;
      // Out of range is a broken measurement, not a slow page.
      if (stopped || !(value >= 0 && value <= (name === "CLS" ? 100 : 60000))) return;
      emit(name === "CLS" || name === "INP" ? view : documentView, "vital", cut(metric.id, 64), Date.now(), {
        name,
        value,
        navigation_type: navigationType(metric.navigationType),
      });
    });
    const opts = { reportAllChanges: false };
    guard(() => {
      onLCP(report, opts);
      onINP(report, opts);
      onCLS(report, opts);
      onFCP(report, opts);
      onTTFB(report, opts);
    })();
  }

  if (o.replay && typeof o.replay.setup === "function") {
    guard(() => {
      const url = new URL(endpoint.href);
      url.pathname += "/replay";
      recording = o.replay!.setup({
        url: keyed(url),
        sdk: envelope.sdk,
        environment: envelope.environment,
        release: envelope.release,
        session: () => view.session,
        touch: guard(() => void activeView()),
        fetch: nativeFetch,
        debug,
      });
    })();
  }

  on(document, "visibilitychange", () => {
    if (hidden()) void flush();
  });
  on(window, "pagehide", () => void flush(true));
  const timer = setInterval(
    guard(() => void flush()),
    Math.max(100, o.flushIntervalMs || 5000),
  );
  teardown.push(() => clearInterval(timer));

  return {
    startView: guard(startView),
    captureError: guard((error: unknown, options?: CaptureErrorOptions) => {
      reportError(error, !options || options.handled !== false, undefined, "Error", options && options.attributes);
    }),
    setAttributes: guard((values: Record<string, unknown>) => void assign(attributes, values)),
    flush: () => flush(),
    shutdown: guard(() => {
      // Also after a 401 or 403 stopped it: `init` may then start a new client.
      if (!stopped) void flush();
      stop();
      onStop();
    }),
    get sessionId() {
      return view.session.id;
    },
  };
}

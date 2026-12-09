/** How a view was reached. */
export type NavigationType = "navigate" | "reload" | "back_forward" | "route_change" | "restore";

export type VitalName = "LCP" | "INP" | "CLS" | "FCP" | "TTFB";

interface BaseEvent {
  /** Event id, 1 to 64 characters. A vital keeps its id across re-reports. */
  id: string;
  /** ISO 8601 with milliseconds: when the thing happened (a resource: when the call started). */
  timestamp: string;
  view_id: string;
  /** Route template, for example `/orders/{id}`. */
  view_name: string;
  /** Pathname only: no query string, no fragment. */
  view_path: string;
  attributes?: Record<string, string>;
}

export interface ViewEvent extends BaseEvent {
  type: "view";
  navigation_type: NavigationType;
  /** Host of `document.referrer`, on the first view of a page and only when it is another host. */
  referrer_host?: string;
}

export interface VitalEvent extends BaseEvent {
  type: "vital";
  name: VitalName;
  value: number;
  navigation_type: NavigationType;
}

export interface ResourceEvent extends BaseEvent {
  type: "resource";
  method: string;
  url_host: string;
  /** Pathname only: no query string, no fragment. */
  url_path: string;
  /** 0 when the call failed or was aborted before a response. */
  status_code: number;
  duration_ms: number;
  /** Set when the call went to a trace target. */
  trace_id?: string;
  span_id?: string;
}

export interface ErrorEvent extends BaseEvent {
  type: "error";
  error_type: string;
  message: string;
  stack?: string;
  handled: boolean;
}

export type RumEvent = ViewEvent | VitalEvent | ResourceEvent | ErrorEvent;

export interface RumOptions {
  /** Browser key (`apl_pub_...`). Public by design: it can only write browser events for one app. */
  key: string;
  /**
   * Base URL of the ingest endpoint. Events are posted to `${endpoint}/v1/rum?key=...`.
   * A URL that already ends in `/v1/rum` is used as given. May be relative (`/apilens`)
   * when the page proxies the endpoint on its own origin.
   */
  endpoint: string;
  environment?: string;
  release?: string;
  /** 0..1, default 1. Decided once per session; a session is recorded whole or not at all. */
  sessionSampleRate?: number;
  /**
   * Where the `traceparent` header is added besides the page's own origin.
   * A string matches an origin or a URL prefix on a path boundary; a RegExp is tested against the full URL.
   */
  traceTargets?: Array<string | RegExp>;
  /** Names a view from its URL. Return nothing to use the default templater. */
  viewName?: (url: URL) => string | undefined | null;
  /** Runs last on every event. Return the event (changed or not) to send it, `null` to discard it. */
  beforeSend?: (event: RumEvent) => RumEvent | null | undefined;
  /** Default true. False: no view event is sent until `startView()` is called. */
  trackViews?: boolean;
  /** Default true. */
  trackVitals?: boolean;
  /** Default true. False also turns the `traceparent` header off. */
  trackResources?: boolean;
  /** Default true. `captureError()` works either way. */
  trackErrors?: boolean;
  /** Default 5000. */
  flushIntervalMs?: number;
  /** Default 50, at most 200. */
  maxBatchEvents?: number;
  /**
   * Session replay, from `apilens-browser-sdk/replay`: `replay: replay({ onErrorSampleRate: 1 })`.
   * Off unless given; the recorder is not part of this bundle.
   */
  replay?: ReplayIntegration;
  /** Log what the SDK does and why the endpoint refused something. */
  debug?: boolean;
}

/** What the client gives the recorder. The contract between the SDK's two entry points. */
export interface ReplayHost {
  /** Where segments are posted: `${endpoint}/v1/rum/replay?key=...`. */
  url: string;
  sdk: string;
  environment?: string;
  release?: string;
  /** The session events are recorded under right now. Does not count as activity. */
  session(): { id: string; sampled: boolean };
  /** The person did something: keeps the session from going idle, and rotates it when it already has. */
  touch(): void;
  /** The `fetch` that was there before the SDK patched it. */
  fetch?: typeof fetch;
  debug(...args: unknown[]): void;
}

/** What the recorder gives the client back. */
export interface ReplayHandle {
  /** An error event was recorded. */
  onError(): void;
  /** The session was replaced by a new one. */
  onSession(): void;
  stop(): void;
}

export interface ReplayIntegration {
  setup(host: ReplayHost): ReplayHandle;
}

export interface CaptureErrorOptions {
  attributes?: Record<string, unknown>;
  /** Default true. */
  handled?: boolean;
}

export interface RumClient {
  /** Start a view by hand, for example on a route change with the route's template as its name. */
  startView(name?: string): void;
  captureError(error: unknown, options?: CaptureErrorOptions): void;
  /** Merge into the attributes sent with every event. A `null` or `undefined` value removes the key. */
  setAttributes(attributes: Record<string, unknown>): void;
  /** Send what is queued now. Never rejects. */
  flush(): Promise<void>;
  /** Send what is queued, remove every listener and put the patched globals back. */
  shutdown(): void;
  /** Current session id; an empty string where there is no browser. */
  readonly sessionId: string;
}

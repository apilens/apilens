import { vi } from "vitest";

import { init, type RumClient, type RumEvent, type RumOptions } from "../src/index";

export const PAGE_URL = "https://app.example.com/orders/42?tab=items#top";
export const INGEST = "https://ingest.example.com";
export const KEY = "apl_pub_test";

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface Batch {
  sdk: string;
  environment?: string;
  release?: string;
  session_id: string;
  sample_rate: number;
  dropped?: Record<string, number>;
  events: RumEvent[];
}

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

const clients: RumClient[] = [];
let visibility: DocumentVisibilityState = "visible";

export function setUrl(url: string): void {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
}

/** Put the page in a known state. Call from beforeEach. */
export function resetPage(): void {
  setUrl(PAGE_URL);
  sessionStorage.clear();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(document, "referrer", { configurable: true, get: () => "" });
}

/** Shut down every client a test started. Call from afterEach. */
export function cleanup(): void {
  for (const client of clients.splice(0)) client.shutdown();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (navigator as { sendBeacon?: unknown }).sendBeacon;
}

export function setReferrer(value: string): void {
  Object.defineProperty(document, "referrer", { configurable: true, get: () => value });
}

export function setVisibility(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

export function stubBeacon(result: boolean) {
  const beacon = vi.fn((_url: string, _body: Blob) => result);
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: beacon });
  return beacon;
}

export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const urlOf = (input: RequestInfo | URL): string => String(input instanceof Request ? input.url : input);
const isIngest = (input: RequestInfo | URL): boolean => urlOf(input).includes("/v1/rum");
const isReplay = (input: RequestInfo | URL): boolean => urlOf(input).includes("/v1/rum/replay");

/**
 * Installs a fake `window.fetch` (so the SDK treats it as the page's own
 * fetch), then starts the SDK. `app` answers the page's calls, `ingest` the
 * SDK's own sends and `segments` the recorder's.
 */
export function start(options: Partial<RumOptions> = {}) {
  const app = vi.fn(async (..._args: FetchArgs) => new Response("ok", { status: 200 }));
  const ingest = vi.fn(async (..._args: FetchArgs) => new Response('{"accepted":1,"invalid":0}', { status: 200 }));
  const segments = vi.fn(async (..._args: FetchArgs) => new Response('{"accepted":1}', { status: 200 }));
  const pageFetch = vi.fn((...args: FetchArgs) =>
    isReplay(args[0]) ? segments(...args) : isIngest(args[0]) ? ingest(...args) : app(...args),
  );
  vi.stubGlobal("fetch", pageFetch);

  const rum = init({
    key: KEY,
    endpoint: INGEST,
    trackVitals: false,
    flushIntervalMs: 60_000,
    ...options,
  });
  clients.push(rum);

  /** Every batch the endpoint has been sent over fetch so far. */
  const batches = (): Batch[] => ingest.mock.calls.map((call) => JSON.parse(String(call[1]?.body)) as Batch);
  /** Flush, then every event sent so far (over fetch). */
  const events = async (): Promise<RumEvent[]> => {
    await tick();
    await rum.flush();
    return batches().flatMap((batch) => batch.events);
  };
  const ofType = async <T extends RumEvent["type"]>(type: T) =>
    (await events()).filter((event): event is Extract<RumEvent, { type: T }> => event.type === type);

  return { rum, app, ingest, segments, pageFetch, batches, events, ofType };
}

export async function beaconBatches(beacon: ReturnType<typeof stubBeacon>): Promise<Batch[]> {
  return Promise.all(beacon.mock.calls.map(async (call) => JSON.parse(await call[1].text()) as Batch));
}

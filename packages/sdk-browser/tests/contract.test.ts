import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import pkg from "../package.json";
import { cleanup, resetPage, start, UUID_V4 } from "./helpers";

type Report = (metric: { name: string; id: string; value: number; navigationType?: string }) => void;

const vitals = vi.hoisted(() => ({ onLCP: vi.fn(), onINP: vi.fn(), onCLS: vi.fn(), onFCP: vi.fn(), onTTFB: vi.fn() }));
vi.mock("web-vitals", () => vitals);

beforeEach(resetPage);
afterEach(cleanup);

/**
 * The body of POST /v1/rum as the ingest endpoint validates it (ADR 0019).
 * Written out by hand, on purpose: it must not share code with the SDK.
 */
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const NAVIGATION = ["navigate", "reload", "back_forward", "route_change", "restore"];
const COMMON = ["type", "id", "timestamp", "view_id", "view_name", "view_path", "attributes"];
const FIELDS: Record<string, { required: string[]; optional: string[] }> = {
  view: { required: ["navigation_type"], optional: ["referrer_host"] },
  vital: { required: ["name", "value", "navigation_type"], optional: [] },
  resource: { required: ["method", "url_host", "url_path", "status_code", "duration_ms"], optional: ["trace_id", "span_id"] },
  error: { required: ["error_type", "message", "handled"], optional: ["stack"] },
};

function checkEvent(e: Record<string, unknown>): void {
  const spec = FIELDS[e.type as string];
  expect(spec, `unknown event type ${String(e.type)}`).toBeDefined();
  const allowed = [...COMMON, ...spec.required, ...spec.optional];
  expect(Object.keys(e).filter((key) => !allowed.includes(key))).toEqual([]);
  for (const key of ["type", "id", "timestamp", "view_id", "view_name", "view_path", ...spec.required]) {
    expect(e, `${String(e.type)} is missing ${key}`).toHaveProperty(key);
  }
  for (const [key, value] of Object.entries(e)) expect(value, key).not.toBeNull();

  expect(typeof e.id).toBe("string");
  expect((e.id as string).length).toBeGreaterThanOrEqual(1);
  expect((e.id as string).length).toBeLessThanOrEqual(64);
  expect(e.timestamp).toMatch(ISO);
  expect(e.view_id).toMatch(UUID_V4);
  expect(e.view_name).toMatch(/^\//);
  expect(e.view_path).toMatch(/^\/[^?#]*$/);
  if (e.attributes !== undefined) {
    const entries = Object.entries(e.attributes as Record<string, unknown>);
    expect(entries.length).toBeLessThanOrEqual(20);
    for (const [, value] of entries) {
      expect(typeof value).toBe("string");
      expect((value as string).length).toBeLessThanOrEqual(256);
    }
  }

  switch (e.type) {
    case "view":
      expect(e.id).toBe(e.view_id);
      expect(NAVIGATION).toContain(e.navigation_type);
      if (e.referrer_host !== undefined) expect(e.referrer_host).toMatch(/^[a-z0-9.-]+(:\d+)?$/);
      break;
    case "vital":
      expect(["LCP", "INP", "CLS", "FCP", "TTFB"]).toContain(e.name);
      expect(typeof e.value).toBe("number");
      expect(e.value as number).toBeGreaterThanOrEqual(0);
      expect(e.value as number).toBeLessThanOrEqual(e.name === "CLS" ? 100 : 60000);
      expect(NAVIGATION).toContain(e.navigation_type);
      break;
    case "resource":
      expect(e.id).toMatch(UUID_V4);
      expect(e.method).toMatch(/^[A-Z]+$/);
      expect(e.url_host).toMatch(/^[a-z0-9.-]+(:\d+)?$/);
      expect(e.url_path).toMatch(/^\/[^?#]*$/);
      expect(Number.isInteger(e.status_code)).toBe(true);
      expect(typeof e.duration_ms).toBe("number");
      expect(e.duration_ms as number).toBeGreaterThanOrEqual(0);
      expect(e.trace_id === undefined).toBe(e.span_id === undefined);
      if (e.trace_id !== undefined) {
        expect(e.trace_id).toMatch(/^[0-9a-f]{32}$/);
        expect(e.span_id).toMatch(/^[0-9a-f]{16}$/);
        expect(e.trace_id).not.toMatch(/^0+$/);
        expect(e.span_id).not.toMatch(/^0+$/);
      }
      break;
    case "error":
      expect(e.id).toMatch(UUID_V4);
      expect(typeof e.error_type).toBe("string");
      expect(typeof e.message).toBe("string");
      expect((e.message as string).length).toBeLessThanOrEqual(1024);
      if (e.stack !== undefined) expect((e.stack as string).length).toBeLessThanOrEqual(8192);
      expect(typeof e.handled).toBe("boolean");
      break;
  }
}

function checkBatch(batch: Record<string, unknown>, expected: { environment?: string; release?: string; rate: number }): void {
  const allowed = ["sdk", "environment", "release", "session_id", "sample_rate", "dropped", "events"];
  expect(Object.keys(batch).filter((key) => !allowed.includes(key))).toEqual([]);
  expect(batch.sdk).toBe(`apilens-browser-sdk/${pkg.version}`);
  expect(batch.sdk).toMatch(/^apilens-browser-sdk\/\d+\.\d+\.\d+/);
  expect(batch.environment).toBe(expected.environment);
  expect(batch.release).toBe(expected.release);
  expect(batch.session_id).toMatch(UUID_V4);
  expect(batch.sample_rate).toBe(expected.rate);
  if (batch.dropped !== undefined) {
    for (const [reason, n] of Object.entries(batch.dropped as Record<string, unknown>)) {
      expect(reason).toMatch(/^[a-z_]+$/);
      expect(Number.isInteger(n) && (n as number) > 0).toBe(true);
    }
  }
  const events = batch.events as Array<Record<string, unknown>>;
  expect(Array.isArray(events)).toBe(true);
  expect(events.length).toBeGreaterThanOrEqual(1);
  expect(events.length).toBeLessThanOrEqual(200);
  for (const event of events) checkEvent(event);
}

describe("wire contract of POST /v1/rum", () => {
  it("every kind of event the SDK can produce has the documented shape", async () => {
    Object.defineProperty(document, "referrer", { configurable: true, get: () => "https://www.google.com/search?q=apilens" });
    const { rum, app, ingest } = start({
      environment: "production",
      release: "web@1.4.2",
      sessionSampleRate: 0.999999,
      trackVitals: true,
      traceTargets: ["https://api.example.com"],
      maxBatchEvents: 200,
    });
    vi.spyOn(Math, "random").mockReturnValue(0); // keep any later session sampled

    // resources: traced, untraced, failed, XHR
    await fetch("/api/orders/42?expand=items", { method: "post", body: "{}" });
    await fetch("https://api.example.com/v2/items#frag");
    await fetch("https://cdn.example.net:8443/font.woff2");
    app.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await fetch("/api/down").catch(() => {});
    app.mockResolvedValueOnce(new Response("no", { status: 503 }));
    await fetch("/api/busy", { method: "DELETE" });

    // views
    history.pushState({}, "", "/customers/7f3d2c1a-9b8e-4f6a-a1b2-c3d4e5f60718/edit?x=1#y");
    rum.startView("/checkout/{step}");
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));

    // vitals
    const metric = (name: "LCP" | "INP" | "CLS" | "FCP" | "TTFB", value: number, navigationType: string): void =>
      (vitals[`on${name}`].mock.calls[0][0] as Report)({ name, value, id: `v5-1765188000000-${name}`, navigationType });
    metric("TTFB", 87.30000001, "navigate");
    metric("FCP", 412, "reload");
    metric("LCP", 1290.5, "back-forward");
    metric("INP", 48, "back-forward-cache");
    metric("CLS", 0.0312, "prerender");

    // errors
    rum.setAttributes({ plan: "pro", seats: 12 });
    window.dispatchEvent(new ErrorEvent("error", { error: new TypeError("x is undefined"), message: "Uncaught TypeError" }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: { code: 402 } }));
    rum.captureError(new Error("m".repeat(3000)), { attributes: { step: "pay" } });
    rum.captureError("a string", { handled: false });

    await rum.flush();
    expect(ingest).toHaveBeenCalledTimes(1);
    const body = ingest.mock.calls[0][1]!.body as string;
    const batch = JSON.parse(body) as Record<string, unknown>;
    checkBatch(batch, { environment: "production", release: "web@1.4.2", rate: 0.999999 });
    expect(batch.session_id).toBe(rum.sessionId);

    const events = batch.events as Array<Record<string, unknown>>;
    expect(events.map((e) => e.type)).toEqual([
      "view",
      "resource",
      "resource",
      "resource",
      "resource",
      "resource",
      "view",
      "view",
      "view",
      "vital",
      "vital",
      "vital",
      "vital",
      "vital",
      "error",
      "error",
      "error",
      "error",
    ]);
    expect(events[0]).toMatchObject({ navigation_type: "navigate", referrer_host: "www.google.com" });
    expect(events.filter((e) => e.type === "view").map((e) => e.view_name)).toEqual([
      "/orders/{id}",
      "/customers/{id}/edit",
      "/checkout/{step}",
      "/checkout/{step}",
    ]);
    expect(events.filter((e) => e.type === "resource").map((e) => [e.url_host, e.url_path, e.status_code, !!e.trace_id])).toEqual([
      ["app.example.com", "/api/orders/42", 200, true],
      ["api.example.com", "/v2/items", 200, true],
      ["cdn.example.net:8443", "/font.woff2", 200, false],
      ["app.example.com", "/api/down", 0, true],
      ["app.example.com", "/api/busy", 503, true],
    ]);
    // ids are unique, except a view's id, which is its view_id
    const ids = events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    // nothing of a URL beyond host and path leaves the page
    for (const leak of ["expand", "frag", "x=1", "#y", "q=apilens", "search"]) expect(body).not.toContain(leak);
  });

  it("omits environment, release and dropped when there is nothing to say", async () => {
    const { rum, ingest } = start();
    await rum.flush();
    const batch = JSON.parse(ingest.mock.calls[0][1]!.body as string);
    expect(Object.keys(batch).sort()).toEqual(["events", "sample_rate", "sdk", "session_id"]);
    checkBatch(batch, { rate: 1 });
  });

  it("sample_rate is the rate the session was sampled at, clamped to 0..1", async () => {
    const { rum, ingest } = start({ sessionSampleRate: 7 });
    await rum.flush();
    expect(JSON.parse(ingest.mock.calls[0][1]!.body as string).sample_rate).toBe(1);
  });

  it("cuts environment and release to 128 characters", async () => {
    const { rum, ingest } = start({ environment: "e".repeat(300), release: "r".repeat(300) });
    await rum.flush();
    const batch = JSON.parse(ingest.mock.calls[0][1]!.body as string);
    expect(batch.environment).toBe("e".repeat(128));
    expect(batch.release).toBe("r".repeat(128));
  });
});

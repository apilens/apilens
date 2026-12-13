import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanup, INGEST, KEY, resetPage, start, tick, UUID_V4 } from "./helpers";

beforeEach(resetPage);
afterEach(cleanup);

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

function sentHeaders(call: unknown[]): Headers {
  return new Headers((call[1] as RequestInit | undefined)?.headers);
}

describe("fetch", () => {
  it("records a same-origin call and sends it with a traceparent that matches the event", async () => {
    const { app, ofType } = start();
    const response = await fetch("/api/orders/42?expand=items#frag", { method: "post", body: "{}", headers: { "x-a": "1" } });

    expect(response.status).toBe(200);
    expect(app).toHaveBeenCalledTimes(1);
    const [input, init] = app.mock.calls[0];
    expect(input).toBe("/api/orders/42?expand=items#frag");
    expect(init).toMatchObject({ method: "post", body: "{}" });
    const headers = sentHeaders(app.mock.calls[0]);
    expect(headers.get("x-a")).toBe("1");
    const [, traceId, spanId] = TRACEPARENT.exec(headers.get("traceparent")!)!;

    const [resource] = await ofType("resource");
    expect(resource).toEqual({
      type: "resource",
      id: expect.stringMatching(UUID_V4),
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      view_id: expect.stringMatching(UUID_V4),
      view_name: "/orders/{id}",
      view_path: "/orders/42",
      method: "POST",
      url_host: "app.example.com",
      url_path: "/api/orders/42",
      status_code: 200,
      duration_ms: expect.any(Number),
      trace_id: traceId,
      span_id: spanId,
    });
    expect(resource.duration_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(resource)).not.toContain("expand");
  });

  it("uses a new trace id for every call", async () => {
    const { app } = start();
    await fetch("/api/a");
    await fetch("/api/b");
    const ids = app.mock.calls.map((call) => sentHeaders(call).get("traceparent"));
    expect(ids[0]).toMatch(TRACEPARENT);
    expect(ids[1]).toMatch(TRACEPARENT);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("records a cross-origin call that is not a trace target, and leaves the call untouched", async () => {
    const { app, ofType } = start({ traceTargets: ["https://api.example.com"] });
    const init = { method: "GET", headers: { "x-a": "1" } };
    await fetch("https://cdn.other.net:8443/v2/assets/7?sig=abc", init);

    expect(app.mock.calls[0]).toEqual(["https://cdn.other.net:8443/v2/assets/7?sig=abc", init]);
    expect(app.mock.calls[0][1]).toBe(init);
    expect(init.headers).toEqual({ "x-a": "1" });

    const [resource] = await ofType("resource");
    expect(resource).toMatchObject({ method: "GET", url_host: "cdn.other.net:8443", url_path: "/v2/assets/7", status_code: 200 });
    expect(resource).not.toHaveProperty("trace_id");
    expect(resource).not.toHaveProperty("span_id");
  });

  it("calls the original with no second argument when none was given", async () => {
    const { app } = start();
    await fetch("https://cdn.other.net/x.json");
    expect(app.mock.calls[0]).toEqual(["https://cdn.other.net/x.json"]);
  });

  it("traceTargets: a string matches an origin or a path prefix, on a boundary", async () => {
    const { app } = start({ traceTargets: ["https://api.example.com", "https://partner.net/api/"] });
    const urls = [
      "https://api.example.com/v1/orders",
      "https://api.example.com",
      "https://partner.net/api/things",
      "https://partner.net/api",
      "https://api.example.com.evil.net/v1/orders",
      "https://partner.net/apiary",
      "https://partner.net/other",
      "http://api.example.com/v1/orders",
    ];
    for (const url of urls) await fetch(url);
    const traced = app.mock.calls.map((call) => !!sentHeaders(call).get("traceparent"));
    expect(traced).toEqual([true, true, true, true, false, false, false, false]);
  });

  it("traceTargets: a RegExp is tested against the whole URL", async () => {
    const { app, ofType } = start({ traceTargets: [/^https:\/\/.*\.example\.com\//] });
    await fetch("https://billing.example.com/invoices?id=1");
    await fetch("https://example.org/invoices");
    expect(sentHeaders(app.mock.calls[0]).get("traceparent")).toMatch(TRACEPARENT);
    expect(app.mock.calls[1]).toEqual(["https://example.org/invoices"]);
    const resources = await ofType("resource");
    expect(resources[0].trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(resources[0].span_id).toMatch(/^[0-9a-f]{16}$/);
    expect(resources[1].trace_id).toBeUndefined();
  });

  it.each([
    ["a plain object", (tp: string) => ({ TraceParent: tp, "x-a": "1" })],
    ["a Headers object", (tp: string) => new Headers({ traceparent: tp })],
    ["a list of pairs", (tp: string) => [["traceparent", tp]] as [string, string][]],
  ])("respects a traceparent the application set (%s)", async (_label, make) => {
    const existing = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00";
    const { app, ofType } = start();
    const init = { headers: make(existing) };
    await fetch("/api/orders", init);

    expect(app.mock.calls[0][1]).toBe(init); // not rebuilt, not overwritten
    expect(sentHeaders(app.mock.calls[0]).get("traceparent")).toBe(existing);
    const [resource] = await ofType("resource");
    expect(resource.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(resource.span_id).toBe("00f067aa0ba902b7");
  });

  it("leaves a traceparent it cannot parse alone and records no trace ids", async () => {
    const { app, ofType } = start();
    const init = { headers: { traceparent: "garbage" } };
    await fetch("/api/orders", init);
    expect(app.mock.calls[0][1]).toBe(init);
    const [resource] = await ofType("resource");
    expect(resource).not.toHaveProperty("trace_id");
    expect(resource).not.toHaveProperty("span_id");
  });

  it("handles a URL object", async () => {
    const { app, ofType } = start();
    const url = new URL("https://app.example.com/api/items/9?q=1");
    await fetch(url);
    expect(app.mock.calls[0][0]).toBe(url);
    expect(sentHeaders(app.mock.calls[0]).get("traceparent")).toMatch(TRACEPARENT);
    expect((await ofType("resource"))[0]).toMatchObject({ method: "GET", url_host: "app.example.com", url_path: "/api/items/9" });
  });

  it("handles a Request: the header is added beside its own, the body is not read", async () => {
    const { app, ofType } = start();
    const request = new Request("https://app.example.com/api/orders?draft=1", {
      method: "PUT",
      body: JSON.stringify({ a: 1 }),
      headers: { "content-type": "application/json", "x-a": "1" },
    });
    await fetch(request);

    const [input, init] = app.mock.calls[0];
    expect(input).toBe(request);
    expect(request.bodyUsed).toBe(false);
    expect(Object.keys(init!)).toEqual(["headers"]);
    const headers = sentHeaders(app.mock.calls[0]);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-a")).toBe("1");
    const [, traceId, spanId] = TRACEPARENT.exec(headers.get("traceparent")!)!;
    // What the page's fetch does with (request, { headers }) is what the brief asks for:
    const effective = new Request(input as Request, init);
    expect(effective.method).toBe("PUT");
    expect(effective.headers.get("traceparent")).toBe(`00-${traceId}-${spanId}-01`);
    expect(await effective.text()).toBe('{"a":1}');

    expect((await ofType("resource"))[0]).toMatchObject({
      method: "PUT",
      url_path: "/api/orders",
      trace_id: traceId,
      span_id: spanId,
    });
  });

  it("respects a traceparent already on a Request", async () => {
    const existing = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
    const { app, ofType } = start();
    const request = new Request("https://app.example.com/api/orders", { headers: { traceparent: existing } });
    await fetch(request);
    expect(app.mock.calls[0]).toEqual([request]);
    expect((await ofType("resource"))[0]).toMatchObject({
      trace_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      span_id: "bbbbbbbbbbbbbbbb",
    });
  });

  it("init.method wins over the Request's method, like fetch itself", async () => {
    const { ofType } = start();
    await fetch(new Request("https://app.example.com/api/orders", { method: "POST", body: "x" }), { method: "DELETE" });
    expect((await ofType("resource"))[0].method).toBe("DELETE");
  });

  it("returns the original promise's result unchanged", async () => {
    const { app } = start();
    const response = new Response("payload", { status: 418 });
    app.mockResolvedValueOnce(response);
    const result = await fetch("/api/teapot");
    expect(result).toBe(response);
    expect(await result.text()).toBe("payload");
  });

  it("records the status of error responses", async () => {
    const { app, ofType } = start();
    app.mockResolvedValueOnce(new Response("no", { status: 503 }));
    await fetch("/api/down");
    expect((await ofType("resource"))[0].status_code).toBe(503);
  });

  it("passes a rejection through unchanged and records status 0", async () => {
    const { app, ofType } = start();
    const failure = new TypeError("Failed to fetch");
    app.mockRejectedValueOnce(failure);
    await expect(fetch("/api/orders")).rejects.toBe(failure);
    const [resource] = await ofType("resource");
    expect(resource).toMatchObject({ status_code: 0, url_path: "/api/orders", method: "GET" });
    expect(resource.trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("records an aborted call as status 0", async () => {
    const { app, ofType } = start();
    const abort = new DOMException("The operation was aborted.", "AbortError");
    app.mockRejectedValueOnce(abort);
    await expect(fetch("/api/slow", { signal: new AbortController().signal })).rejects.toBe(abort);
    expect((await ofType("resource"))[0].status_code).toBe(0);
  });

  it("passes a synchronous throw from the original through", async () => {
    const { app, ofType } = start();
    const failure = new TypeError("bad init");
    app.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => fetch("/api/orders")).toThrow(failure);
    expect((await ofType("resource"))[0].status_code).toBe(0);
  });

  it("still calls the original, untouched, when it cannot read the arguments", async () => {
    const { app, ofType } = start();
    const weird = { toString: () => "http://[bad" };
    await fetch(weird as unknown as string);
    expect(app.mock.calls[0]).toEqual([weird]);
    expect(await ofType("resource")).toEqual([]);
  });

  it("does not record calls to its own endpoint, its own sends included", async () => {
    const { rum, ingest, ofType } = start();
    await fetch(`${INGEST}/v1/rum?key=${KEY}`, { method: "POST", body: '{"events":[]}' });
    await fetch("/api/orders");
    await rum.flush();
    await rum.flush();
    const resources = await ofType("resource");
    expect(resources.map((r) => r.url_path)).toEqual(["/api/orders"]);
    // the page's own call to the endpoint got no traceparent either
    expect(new Headers(ingest.mock.calls[0][1]?.headers).get("traceparent")).toBeNull();
  });

  it("does not record data: and blob: URLs", async () => {
    const { ofType } = start();
    await fetch("data:text/plain,hello");
    await fetch("blob:https://app.example.com/0b9f6a1e-6d0f-4c58-9c5e-3f2a1b7c9d10");
    expect(await ofType("resource")).toEqual([]);
  });

  it("uses the start of the call as the timestamp, and the view the call started in", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-08T10:00:00.000Z"), toFake: ["Date", "performance"] });
    const { app, ofType } = start();
    let respond!: (r: Response) => void;
    app.mockReturnValueOnce(new Promise<Response>((resolve) => (respond = resolve)));
    const pending = fetch("/api/slow");
    vi.advanceTimersByTime(1250);
    history.pushState({}, "", "/customers/7");
    respond(new Response("ok"));
    await pending;

    const [resource] = await ofType("resource");
    expect(resource.timestamp).toBe("2026-12-08T10:00:00.000Z");
    expect(resource.duration_ms).toBe(1250);
    expect(resource.view_path).toBe("/orders/42");
  });

  it("with trackResources off, fetch is not patched and nothing is recorded", async () => {
    const { pageFetch, app, ofType } = start({ trackResources: false });
    expect(window.fetch).toBe(pageFetch);
    await fetch("/api/orders");
    expect(app.mock.calls[0]).toEqual(["/api/orders"]);
    expect(await ofType("resource")).toEqual([]);
  });
});

class FakeXhr extends EventTarget {
  static instances: FakeXhr[] = [];
  status = 0;
  opened: unknown[] = [];
  headers: Array<[string, string]> = [];
  sent: unknown[] | undefined;
  constructor() {
    super();
    FakeXhr.instances.push(this);
  }
  open(...args: unknown[]): string {
    this.opened = args;
    this.headers = [];
    return "open-result";
  }
  setRequestHeader(name: string, value: string): void {
    this.headers.push([name, value]);
  }
  send(...args: unknown[]): string {
    this.sent = args;
    return "send-result";
  }
  finish(status: number, type = "load"): void {
    this.status = status;
    this.dispatchEvent(new Event(type));
    this.dispatchEvent(new Event("loadend"));
  }
}

describe("XMLHttpRequest", () => {
  const original = { open: FakeXhr.prototype.open, send: FakeXhr.prototype.send, set: FakeXhr.prototype.setRequestHeader };

  beforeEach(() => {
    FakeXhr.instances = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
  });

  function xhr(): FakeXhr {
    return new XMLHttpRequest() as unknown as FakeXhr;
  }

  it("records a same-origin call with a traceparent that matches the event", async () => {
    const { ofType } = start();
    const x = xhr();
    expect(x.open("post", "/api/orders/42?expand=1#f", true)).toBe("open-result");
    x.setRequestHeader("Content-Type", "application/json");
    expect(x.send("body")).toBe("send-result");

    expect(x.opened).toEqual(["post", "/api/orders/42?expand=1#f", true]);
    expect(x.sent).toEqual(["body"]);
    expect(x.headers[0]).toEqual(["Content-Type", "application/json"]);
    expect(x.headers).toHaveLength(2);
    expect(x.headers[1][0]).toBe("traceparent");
    const [, traceId, spanId] = TRACEPARENT.exec(x.headers[1][1])!;

    x.finish(201);
    const [resource] = await ofType("resource");
    expect(resource).toMatchObject({
      type: "resource",
      method: "POST",
      url_host: "app.example.com",
      url_path: "/api/orders/42",
      status_code: 201,
      trace_id: traceId,
      span_id: spanId,
    });
    expect(resource.id).toMatch(UUID_V4);
  });

  it("adds no header to a cross-origin call that is not a trace target", async () => {
    const { ofType } = start({ traceTargets: [/^https:\/\/api\.example\.com\//] });
    const other = xhr();
    other.open("GET", "https://cdn.other.net/x.json?v=3");
    other.send();
    const target = xhr();
    target.open("GET", "https://api.example.com/v1/orders");
    target.send();
    other.finish(200);
    target.finish(200);

    expect(other.headers).toEqual([]);
    expect(other.sent).toEqual([]);
    expect(target.headers.map((h) => h[0])).toEqual(["traceparent"]);
    const resources = await ofType("resource");
    expect(resources[0]).toMatchObject({ url_host: "cdn.other.net", url_path: "/x.json" });
    expect(resources[0]).not.toHaveProperty("trace_id");
    expect(resources[1].trace_id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("respects a traceparent the application set", async () => {
    const { ofType } = start();
    const x = xhr();
    x.open("GET", "/api/orders");
    x.setRequestHeader("TraceParent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    x.send();
    x.finish(200);
    expect(x.headers).toEqual([["TraceParent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"]]);
    expect((await ofType("resource"))[0]).toMatchObject({
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      span_id: "00f067aa0ba902b7",
    });
  });

  it("records status 0 for a network error and for an abort", async () => {
    const { ofType } = start();
    const failed = xhr();
    failed.open("GET", "/api/a");
    failed.send();
    failed.finish(0, "error");
    const aborted = xhr();
    aborted.open("DELETE", "/api/b");
    aborted.send();
    aborted.finish(0, "abort");
    const resources = await ofType("resource");
    expect(resources.map((r) => [r.method, r.url_path, r.status_code])).toEqual([
      ["GET", "/api/a", 0],
      ["DELETE", "/api/b", 0],
    ]);
  });

  it("records each use of a reused object once", async () => {
    const { ofType } = start();
    const x = xhr();
    x.open("GET", "/api/first");
    x.send();
    x.finish(200);
    x.open("GET", "/api/second");
    x.send();
    x.finish(404);
    const resources = await ofType("resource");
    expect(resources.map((r) => [r.url_path, r.status_code])).toEqual([
      ["/api/first", 200],
      ["/api/second", 404],
    ]);
    expect(resources[0].trace_id).not.toBe(resources[1].trace_id);
  });

  it("does not record calls to its own endpoint", async () => {
    const { ofType } = start();
    const x = xhr();
    x.open("POST", `${INGEST}/v1/rum?key=${KEY}`);
    x.send("{}");
    x.finish(200);
    expect(x.headers).toEqual([]);
    expect(await ofType("resource")).toEqual([]);
  });

  it("still sends when the page's own setRequestHeader throws", async () => {
    const { ofType } = start();
    const x = xhr();
    x.open("GET", "/api/orders");
    x.setRequestHeader = () => {
      throw new Error("page code");
    };
    // The SDK calls the prototype's original, not the instance override, so the header still goes on.
    expect(x.send()).toBe("send-result");
    x.finish(200);
    expect((await ofType("resource"))[0].status_code).toBe(200);
  });

  it("shutdown puts open, send and setRequestHeader back", async () => {
    const { rum } = start();
    expect(FakeXhr.prototype.open).not.toBe(original.open);
    expect(FakeXhr.prototype.send).not.toBe(original.send);
    expect(FakeXhr.prototype.setRequestHeader).not.toBe(original.set);
    rum.shutdown();
    expect(FakeXhr.prototype.open).toBe(original.open);
    expect(FakeXhr.prototype.send).toBe(original.send);
    expect(FakeXhr.prototype.setRequestHeader).toBe(original.set);
    await tick();
  });
});

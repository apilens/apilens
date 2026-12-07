/**
 * Trace-first observability (ADR 0012): the per-request dependency summary,
 * span attribution and slow requests keeping their spans. Mirrors the Python
 * SDK's `tests/test_dependencies.py`.
 */
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { instrumentPg } from "../src/db.js";
import {
  DepSummary,
  MAX_DEP_GROUPS,
  MAX_LIVE_DEP_GROUPS,
  SLOW_FLOOR_MS,
  SLOW_MAX_ENDPOINTS,
  SlowTracker,
  slowTracker,
} from "../src/deps.js";
import { loadEnvConfig } from "../src/env.js";
import { useApiLens } from "../src/express.js";
import { resetLlmSettings } from "../src/llm/settings.js";
import { currentTraceContext } from "../src/trace.js";
import type { ApiLensExpressConfig } from "../src/types.js";

type Call = { url: string; body: Record<string, unknown[]> };
type Dep = {
  kind: string;
  system: string;
  target: string;
  operation: string;
  calls: number;
  total_ms: number;
  max_ms: number;
  errors: number;
};

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(here, "data", "deps_golden.json");
const INGEST_GOLDEN_PATH = join(here, "..", "..", "..", "internal", "ingest", "testdata", "deps_golden.json");
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as {
  groups: Array<{ in: [string, string, string, string]; out: [string, string, string, string] }>;
};

const servers: http.Server[] = [];

beforeEach(() => {
  delete process.env.APILENS_CAPTURE_SPANS;
});

afterEach(async () => {
  process.env.APILENS_CAPTURE_SPANS = "false";
  slowTracker.floorMs = SLOW_FLOOR_MS;
  await ApiLensClient.shutdown();
  resetLlmSettings();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

function config(calls: Call[], extra: ApiLensExpressConfig = {}): ApiLensExpressConfig {
  return {
    apiKey: "test-api-key",
    appId: "checkout",
    environment: "test",
    batchSize: 1000,
    compress: false,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), body: JSON.parse(String(options?.body || "{}")) });
      return new Response(null, { status: 202 });
    },
    ...extra,
  };
}

function sent(calls: Call[], path: string, key: string): Array<Record<string, any>> {
  return calls
    .filter((c) => new URL(c.url).pathname === path)
    .flatMap((c) => (c.body[key] || []) as Array<Record<string, any>>);
}

async function flushed(calls: Call[]): Promise<{ record: Record<string, any>; spans: Array<Record<string, any>> }> {
  // The record is captured when the response finishes, which can be just after the client saw it.
  for (let i = 0; i < 400; i++) {
    await ApiLensClient.getInstance().flushAll();
    if (sent(calls, "/v1/requests", "requests").length > 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Spans are queued in the same tick as the record; one more flush sends any left.
  await ApiLensClient.getInstance().flushAll();
  const [record] = sent(calls, "/v1/requests", "requests");
  return { record, spans: sent(calls, "/v1/traces", "spans") };
}

/** A stand-in for `pg`: `Client#query` resolves, or rejects a statement with "boom". */
function fakePg(database: string) {
  class Client {
    database = database;
    query(text: string): Promise<unknown> {
      return text.includes("boom") ? Promise.reject(new Error("relation does not exist")) : Promise.resolve({ rows: [] });
    }
  }
  instrumentPg({ Client });
  return new Client();
}

/** Count one call against the request being handled, as the instrumentation does. */
function addDep(kind: string, system: string, target: string, operation: string, durationMs: number, error = false): void {
  currentTraceContext()?.sink?.dependency?.({ kind, system, target, operation, durationMs, error });
}

function byKey(deps: Dep[]): Record<string, Dep> {
  return Object.fromEntries(deps.map((d) => [[d.kind, d.system, d.target, d.operation].join("|"), d]));
}

describe("dependency identity", () => {
  it("ships the same golden table as ingest", () => {
    // Outside the monorepo (a published package) there is nothing to compare with.
    if (existsSync(INGEST_GOLDEN_PATH)) {
      expect(readFileSync(GOLDEN_PATH, "utf8")).toBe(readFileSync(INGEST_GOLDEN_PATH, "utf8"));
    }
  });

  it.each(golden.groups.map((c) => [JSON.stringify(c.in), c] as const))("normalises %s like ingest", (_name, c) => {
    const [kind, system, target, operation] = c.in;
    const summary = new DepSummary();
    summary.add({ kind, system, target, operation, durationMs: 1, error: false });
    const [dep] = summary.toWire();
    expect([dep.kind, dep.system, dep.target, dep.operation]).toEqual(c.out);
  });
});

describe("DepSummary", () => {
  it("folds the smallest groups into one other group per kind", () => {
    const summary = new DepSummary();
    for (let i = 0; i < 80; i++) {
      summary.add({ kind: "db", system: "postgresql", target: `tenant_${i}`, operation: "SELECT", durationMs: i + 1, error: i % 10 === 0 });
    }
    for (let i = 0; i < 5; i++) {
      summary.add({ kind: "http", target: `svc-${i}.internal`, operation: "GET", durationMs: 0.001, error: false });
    }
    const deps = summary.toWire();
    expect(deps.length).toBeLessThanOrEqual(MAX_DEP_GROUPS);

    // Calls, time and errors per kind are what they were before the fold.
    const total = (kind: string, field: "calls" | "total_ms" | "errors"): number =>
      deps.filter((d) => d.kind === kind).reduce((sum, d) => sum + d[field], 0);
    expect([total("db", "calls"), total("db", "total_ms"), total("db", "errors")]).toEqual([80, 3240, 8]);
    expect(total("http", "calls")).toBe(5);
    expect(total("http", "total_ms")).toBeCloseTo(0.005, 6);

    const groups = byKey(deps);
    // 45 largest kept: tenants 79 down to 35; the other 35 are folded.
    expect(groups["db|postgresql|tenant_79|SELECT"]).toMatchObject({ calls: 1, total_ms: 80, max_ms: 80 });
    expect(groups["db|postgresql|tenant_35|SELECT"]).toBeDefined();
    expect(groups["db|postgresql|tenant_34|SELECT"]).toBeUndefined();
    expect(groups["db|other||"]).toEqual({
      kind: "db", system: "other", target: "", operation: "", calls: 35, total_ms: 630, max_ms: 35, errors: 4,
    });
    expect(groups["http|other||"]).toMatchObject({ calls: 5, max_ms: 0.001, errors: 0 });
    expect(deps).toHaveLength(47);
  });

  it("sends exactly 50 groups unfolded", () => {
    const summary = new DepSummary();
    for (let i = 0; i < MAX_DEP_GROUPS; i++) {
      summary.add({ kind: "db", system: "mysql", target: `db_${i}`, operation: "SELECT", durationMs: 1, error: false });
    }
    const deps = summary.toWire();
    expect(deps).toHaveLength(MAX_DEP_GROUPS);
    expect(deps.some((d) => d.system === "other")).toBe(false);
  });

  it("bounds the groups tracked while a request runs", () => {
    const summary = new DepSummary();
    for (let i = 0; i < MAX_LIVE_DEP_GROUPS + 100; i++) {
      summary.add({ kind: "db", system: "postgresql", target: `t_${i}`, operation: "SELECT", durationMs: 2, error: false });
    }
    // A group seen before the bound still counts under its own name.
    summary.add({ kind: "db", system: "postgresql", target: "t_0", operation: "SELECT", durationMs: 2, error: false });
    expect(summary.size).toBe(MAX_LIVE_DEP_GROUPS + 1);
    const deps = summary.toWire();
    expect(deps.length).toBeLessThanOrEqual(MAX_DEP_GROUPS);
    expect(deps.reduce((sum, d) => sum + d.calls, 0)).toBe(MAX_LIVE_DEP_GROUPS + 101);
    expect(deps.reduce((sum, d) => sum + d.total_ms, 0)).toBe((MAX_LIVE_DEP_GROUPS + 101) * 2);
  });

  it("counts a negative or non-finite duration as zero", () => {
    const summary = new DepSummary();
    for (const durationMs of [-5, Number.NaN, Number.POSITIVE_INFINITY, 2.00049]) {
      summary.add({ kind: "db", system: "pg", target: "orders", operation: "select", durationMs, error: false });
    }
    expect(summary.toWire()).toEqual([
      { kind: "db", system: "postgresql", target: "orders", operation: "SELECT", calls: 4, total_ms: 2, max_ms: 2, errors: 0 },
    ]);
  });
});

describe("dependency summary on the request record", () => {
  it("counts every call of a sampled-out request, and sends no spans", async () => {
    const calls: Call[] = [];
    const stripe = await listen((req, res) => {
      res.statusCode = req.url === "/v1/fail" ? 503 : 200;
      res.end("ok");
    });
    const billing = await listen((_req, res) => res.end("ok"));
    const pg = fakePg("orders");
    const app = express();
    useApiLens(app, config(calls, { sampleRate: 0 }));
    app.get("/orders/:id", async (_req, res) => {
      for (let i = 0; i < 3; i++) {
        await pg.query(`SELECT * FROM orders WHERE id = ${i}`);
      }
      await pg.query("INSERT INTO boom VALUES (1)").catch(() => undefined);
      await (await fetch(`${stripe}/v1/charges?key=secret`, { method: "POST" })).text();
      await (await fetch(`${stripe}/v1/fail`, { method: "POST" })).text();
      await (await fetch(`${billing}/invoices/7`)).text();
      res.json({ ok: true });
    });

    await request(app).get("/orders/42").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(record.request_headers).toBe("");
    expect(spans).toEqual([]);
    const deps = byKey(record.deps);
    expect(Object.keys(deps).sort()).toEqual([
      "db|postgresql|orders|INSERT",
      "db|postgresql|orders|SELECT",
      `http|http|${new URL(billing).host}|GET`,
      `http|http|${new URL(stripe).host}|POST`,
    ].sort());
    expect(deps["db|postgresql|orders|SELECT"]).toMatchObject({ calls: 3, errors: 0 });
    expect(deps["db|postgresql|orders|INSERT"]).toMatchObject({ calls: 1, errors: 1 });
    expect(deps[`http|http|${new URL(stripe).host}|POST`]).toMatchObject({ calls: 2, errors: 1 });
    expect(deps[`http|http|${new URL(billing).host}|GET`]).toMatchObject({ calls: 1, errors: 0 });
    for (const dep of record.deps as Dep[]) {
      expect(dep.total_ms).toBeGreaterThanOrEqual(dep.max_ms);
      expect(dep.max_ms).toBeGreaterThanOrEqual(0);
    }
  });

  it("sends the summary and the spans of a sampled-in request", async () => {
    const calls: Call[] = [];
    const pg = fakePg("orders");
    const app = express();
    useApiLens(app, config(calls));
    app.get("/orders", async (_req, res) => {
      await pg.query("SELECT 1");
      res.end("ok");
    });

    await request(app).get("/orders").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(true);
    expect(record.deps).toHaveLength(1);
    expect(record.deps[0]).toMatchObject({ kind: "db", system: "postgresql", target: "orders", operation: "SELECT", calls: 1 });
    const db = spans.find((s) => s.kind === "db")!;
    expect(db.attributes["db.name"]).toBe("orders");
  });

  it("leaves deps out when the request made no calls", async () => {
    const calls: Call[] = [];
    const app = express();
    useApiLens(app, config(calls));
    app.get("/hello", (_req, res) => res.end("hi"));

    await request(app).get("/hello").expect(200);
    const { record } = await flushed(calls);
    expect(record).not.toHaveProperty("deps");
  });

  it("does not count LLM calls", async () => {
    const calls: Call[] = [];
    const llm = await listen((_req, res) => res.end("{}"));
    const other = await listen((_req, res) => res.end("ok"));
    const app = express();
    useApiLens(app, config(calls, { llmHosts: { [new URL(llm).host]: "openai" } }));
    app.get("/chat", async (_req, res) => {
      await (await fetch(`${llm}/v1/chat/completions`, { method: "POST", body: "{}" })).text();
      await (await fetch(`${other}/stock`)).text();
      res.end("ok");
    });

    await request(app).get("/chat").expect(200);
    const { record } = await flushed(calls);
    expect((record.deps as Dep[]).map((d) => d.target)).toEqual([new URL(other).host]);
  });

  it("captureDependencies: false sends no summary but still sends spans", async () => {
    const calls: Call[] = [];
    const pg = fakePg("orders");
    const app = express();
    useApiLens(app, config(calls, { captureDependencies: false }));
    app.get("/orders", async (_req, res) => {
      await pg.query("SELECT 1");
      res.end("ok");
    });

    await request(app).get("/orders").expect(200);
    const { record, spans } = await flushed(calls);
    expect(record).not.toHaveProperty("deps");
    expect(spans.map((s) => s.kind).sort()).toEqual(["db", "server"]);
  });

  it("folds a request with more than 50 dependencies", async () => {
    const calls: Call[] = [];
    const app = express();
    useApiLens(app, config(calls, { sampleRate: 0 }));
    app.get("/fanout", (_req, res) => {
      for (let i = 0; i < 80; i++) {
        addDep("db", "postgresql", `tenant_${i}`, "SELECT", i + 1, i % 10 === 0);
      }
      res.end("ok");
    });

    await request(app).get("/fanout").expect(200);
    const { record } = await flushed(calls);
    const deps = record.deps as Dep[];
    expect(deps).toHaveLength(46);
    expect(deps.reduce((sum, d) => sum + d.calls, 0)).toBe(80);
    expect(deps.reduce((sum, d) => sum + d.total_ms, 0)).toBe(3240);
    expect(deps.reduce((sum, d) => sum + d.errors, 0)).toBe(8);
    expect(byKey(deps)["db|other||"]).toMatchObject({ calls: 35, total_ms: 630, max_ms: 35 });
  });

  it("reads both options from the environment", () => {
    expect(loadEnvConfig({ APILENS_CAPTURE_DEPENDENCIES: "false", APILENS_KEEP_SLOW_TRACES: "0" })).toMatchObject({
      captureDependencies: false,
      keepSlowTraces: false,
    });
    expect(loadEnvConfig({})).not.toHaveProperty("captureDependencies");
  });
});

describe("span attribution", () => {
  it("stamps every span of a request with its endpoint and consumer", async () => {
    const calls: Call[] = [];
    const downstream = await listen((_req, res) => res.end("ok"));
    const pg = fakePg("orders");
    const app = express();
    useApiLens(app, config(calls, {
      getConsumer: () => ({ consumer_id: "acme", consumer_name: "Acme", consumer_group: "enterprise" }),
    }));
    app.get("/orders/:id", async (_req, res) => {
      await pg.query("SELECT 1");
      await (await fetch(`${downstream}/stock`)).text();
      res.end("ok");
    });

    await request(app).get("/orders/42").expect(200);
    const { spans } = await flushed(calls);

    expect(spans.map((s) => s.kind).sort()).toEqual(["db", "http", "server"]);
    for (const span of spans) {
      expect(span).toMatchObject({
        attribution: "request",
        root_method: "GET",
        root_path: "/orders/{id}",
        consumer_id: "acme",
        consumer_group: "enterprise",
      });
    }
  });

  it("stamps a span that finishes after the response", async () => {
    const calls: Call[] = [];
    const pg = fakePg("orders");
    let late: Promise<unknown> = Promise.resolve();
    const app = express();
    useApiLens(app, config(calls));
    app.post("/jobs", (_req, res) => {
      res.end("ok");
      late = new Promise((resolve) => setTimeout(resolve, 20)).then(() => pg.query("SELECT 1"));
    });

    await request(app).post("/jobs").expect(200);
    await late;
    const { record, spans } = await flushed(calls);

    const db = spans.find((s) => s.kind === "db")!;
    expect(db).toMatchObject({ attribution: "request", root_method: "POST", root_path: "/jobs" });
    // The record was already sent: a late call is not in its summary.
    expect(record).not.toHaveProperty("deps");
  });
});

describe("SlowTracker", () => {
  it("is slow past the floor and twice the endpoint's recent p95", () => {
    const tracker = new SlowTracker();
    // No history: only the floor decides.
    expect(tracker.observe("GET", "/new", 900)).toBe(false);
    expect(tracker.observe("GET", "/new", 1500)).toBe(true);

    // A slow endpoint: 2 x p95 is above the floor.
    for (let i = 0; i < 30; i++) {
      tracker.observe("GET", "/report", 2000);
    }
    expect(tracker.observe("GET", "/report", 3000)).toBe(false);
    expect(tracker.observe("GET", "/report", 5000)).toBe(true);

    // A fast endpoint: the floor still applies.
    for (let i = 0; i < 30; i++) {
      tracker.observe("GET", "/ping", 5);
    }
    expect(tracker.observe("GET", "/ping", 500)).toBe(false);
    expect(tracker.observe("GET", "/ping", 1200)).toBe(true);
  });

  it("needs 20 samples before the p95 counts", () => {
    const tracker = new SlowTracker();
    for (let i = 0; i < 19; i++) {
      tracker.observe("GET", "/report", 4000);
    }
    expect(tracker.observe("GET", "/report", 5000)).toBe(true);
    // The 21st request is judged against 20 samples: 2 x p95 = 10 s.
    expect(tracker.observe("GET", "/report", 5000)).toBe(false);
  });

  it("forgets requests older than the last 100", () => {
    const tracker = new SlowTracker();
    for (let i = 0; i < 100; i++) {
      tracker.observe("GET", "/report", 4000);
    }
    expect(tracker.observe("GET", "/report", 3000)).toBe(false);
    for (let i = 0; i < 100; i++) {
      tracker.observe("GET", "/report", 100);
    }
    expect(tracker.observe("GET", "/report", 3000)).toBe(true);
  });

  it("bounds the endpoints it tracks", () => {
    const tracker = new SlowTracker();
    for (let i = 0; i < SLOW_MAX_ENDPOINTS + 50; i++) {
      tracker.observe("GET", `/e/${i}`, 10);
    }
    expect(tracker.size).toBe(SLOW_MAX_ENDPOINTS);
    // An endpoint past the bound is judged by the floor alone.
    expect(tracker.observe("GET", "/unseen", 1500)).toBe(true);
    expect(tracker.observe("GET", "/unseen", 500)).toBe(false);
  });
});

describe("slow requests keep their spans", () => {
  function slowApp(calls: Call[], extra: ApiLensExpressConfig): express.Express {
    const pg = fakePg("orders");
    const app = express();
    useApiLens(app, config(calls, extra));
    app.get("/slow/:id", async (_req, res) => {
      await pg.query("SELECT 1");
      await new Promise((resolve) => setTimeout(resolve, 5));
      res.end("ok");
    });
    return app;
  }

  it("keeps the spans of a slow sampled-out request, not its headers", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    await request(slowApp(calls, { sampleRate: 0 })).get("/slow/1").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(record.request_headers).toBe("");
    expect(record.response_payload).toBe("");
    expect(spans.map((s) => s.kind).sort()).toEqual(["db", "server"]);
    for (const span of spans) {
      expect(span.trace_id).toBe(record.trace_id);
      expect(span).toMatchObject({ attribution: "request", root_path: "/slow/{id}" });
    }
  });

  it("drops the spans of a fast sampled-out request", async () => {
    const calls: Call[] = [];
    await request(slowApp(calls, { sampleRate: 0 })).get("/slow/1").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(record.deps).toHaveLength(1);
    expect(spans).toEqual([]);
  });

  it("keepSlowTraces: false drops them", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    await request(slowApp(calls, { sampleRate: 0, keepSlowTraces: false })).get("/slow/1").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(spans).toEqual([]);
  });

  it("does not bring back a request sampleOnResponse dropped", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    await request(slowApp(calls, { sampleOnResponse: () => false })).get("/slow/1").expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(spans).toEqual([]);
  });
});

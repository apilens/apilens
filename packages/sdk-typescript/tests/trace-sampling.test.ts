/**
 * Trace-consistent sampling and span weights (ADR 0018): the decision is a
 * function of the trace id, the trace's rate travels in `tracestate`, the
 * `traceparent` flag is truthful, and every kept span carries the
 * probability it was stored at. The decision and the `tracestate` format are
 * checked against the fixture every SDK shares.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { SLOW_FLOOR_MS, SlowTracker, slowTracker } from "../src/deps.js";
import { loadEnvConfig } from "../src/env.js";
import { useApiLens } from "../src/express.js";
import { CAPTURE_EVERYTHING, applyRemotePolicy, parseRemotePolicy } from "../src/policy.js";
import {
  buildTracestate,
  formatSampleRate,
  parseTracestateRate,
  Sampler,
  traceSampled,
} from "../src/sampling.js";
import { formatTraceparent } from "../src/trace.js";
import type { ApiLensExpressConfig, ApiLensRecord } from "../src/types.js";

type Call = { url: string; body: Record<string, unknown[]> };
type Fixture = {
  decisions: Array<{ trace_id: string; rate: number; keep: boolean }>;
  tracestate: {
    parse: Array<{ header: string; rate: number | null }>;
    build: Array<{ rate: number; existing: string; header: string }>;
  };
};

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, "..", "..", "..", "test", "fixtures", "sampling", "decisions.json"), "utf8"),
) as Fixture;

// The last 13 hex digits decide: R / 2^52 is about 0, exactly 0.5, and about 1.
const PREFIX = "4bf92f3577b34da6a3c";
const LOW = `${PREFIX}0000000000001`;
const MID = `${PREFIX}8000000000000`;
const HIGH = `${PREFIX}fffffffffffff`;
const PARENT = "00f067aa0ba902b7";
const EVERYTHING_WIRE = {
  enabled: true,
  sample_rate: 1,
  capture_headers: true,
  capture_request_body: true,
  capture_response_body: true,
  max_payload_bytes: null,
};

const servers: http.Server[] = [];
// The slow tracker learns each endpoint's usual time, so a test about slow
// requests uses a route no other test has called.
let slowRoutes = 0;
let heartbeatPolicy: Record<string, unknown> | undefined;

beforeEach(() => {
  delete process.env.APILENS_CAPTURE_SPANS;
  heartbeatPolicy = undefined;
});

afterEach(async () => {
  process.env.APILENS_CAPTURE_SPANS = "false";
  process.env.APILENS_SEND_HEARTBEAT = "false";
  slowTracker.floorMs = SLOW_FLOOR_MS;
  await ApiLensClient.shutdown();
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
    logger: { debug() {}, warn() {}, error() {} },
    fetchImpl: async (url, options) => {
      if (String(url).endsWith("/heartbeat")) {
        return new Response(JSON.stringify({ policy: heartbeatPolicy }), { status: 200 });
      }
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
  for (let i = 0; i < 400; i++) {
    await ApiLensClient.getInstance().flushAll();
    if (sent(calls, "/v1/requests", "requests").length > 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await ApiLensClient.getInstance().flushAll();
  const [record] = sent(calls, "/v1/requests", "requests");
  return { record, spans: sent(calls, "/v1/traces", "spans") };
}

type Seen = { traceparent: string; tracestate: string | undefined };

/**
 * An app whose `GET /work` calls a downstream service once (through `fetch`
 * unless `via` says `http`), and whose `GET /boom` answers 500 after the
 * same call. `slowPath` is `/work` under a route of this app's own. `seen` collects what the downstream service received.
 */
async function tracedApp(
  calls: Call[],
  extra: ApiLensExpressConfig,
  options: { policy?: Record<string, unknown>; via?: "fetch" | "http"; tracestate?: string } = {},
): Promise<{ app: express.Express; seen: Seen[]; slowPath: string }> {
  const seen: Seen[] = [];
  const downstream = await listen((req, res) => {
    seen.push({
      traceparent: String(req.headers.traceparent || ""),
      tracestate: req.headers.tracestate as string | undefined,
    });
    res.end("ok");
  });
  const headers = options.tracestate ? { tracestate: options.tracestate } : undefined;
  const call = (): Promise<void> =>
    options.via === "http"
      ? new Promise((resolve, reject) => {
          http
            .get(downstream, { headers }, (res) => {
              res.resume();
              res.on("end", () => resolve());
            })
            .on("error", reject);
        })
      : fetch(downstream, { headers }).then((res) => res.text()).then(() => undefined);

  if (options.policy) {
    process.env.APILENS_SEND_HEARTBEAT = "true";
    heartbeatPolicy = options.policy;
  }
  const app = express();
  useApiLens(app, config(calls, extra));
  if (options.policy) {
    const client = ApiLensClient.getInstance();
    client.stop();
    expect(await client.sendHeartbeat()).toBe(true);
  }
  const slowPath = `/slow${++slowRoutes}`;
  app.get(["/work", slowPath], async (_req, res) => {
    await call();
    await new Promise((resolve) => setTimeout(resolve, 5));
    res.end("ok");
  });
  app.get("/boom", async (_req, res) => {
    await call();
    res.status(500).end("no");
  });
  return { app, seen, slowPath };
}

function traceparent(traceId: string): string {
  return `00-${traceId}-${PARENT}-01`;
}

describe("the shared sampling fixture", () => {
  it.each(fixture.decisions)("decides $trace_id at rate $rate: keep $keep", ({ trace_id, rate, keep }) => {
    expect(traceSampled(trace_id, rate)).toBe(keep);
  });

  it.each(fixture.tracestate.parse)("parses the rate of tracestate '$header'", ({ header, rate }) => {
    expect(parseTracestateRate(header) ?? null).toBe(rate);
  });

  it.each(fixture.tracestate.build)("builds '$header' for rate $rate", ({ rate, existing, header }) => {
    expect(buildTracestate(rate, existing)).toBe(header);
  });

  it("has cases of every kind", () => {
    expect(fixture.decisions.length).toBeGreaterThan(0);
    expect(fixture.tracestate.parse.length).toBeGreaterThan(0);
    expect(fixture.tracestate.build.length).toBeGreaterThan(0);
  });
});

describe("traceSampled", () => {
  it("gives the same trace id the same decision every time", () => {
    for (const traceId of [LOW, MID, HIGH, "0af7651916cd43dd8448eb211c80319c"]) {
      for (const rate of [0.01, 0.25, 0.5, 0.75, 0.99]) {
        expect(traceSampled(traceId, rate)).toBe(traceSampled(traceId, rate));
      }
    }
    // Two samplers, as two services at the same rate would be, agree too.
    const info = () => ({ method: "GET", path: "/", query: "", userAgent: "", headers: {}, clientIp: "" });
    const a = new Sampler({ sampleRate: 0.5, random: () => 0 });
    const b = new Sampler({ sampleRate: 0.5, random: () => 0.99 });
    for (const traceId of [LOW, MID, HIGH]) {
      expect(a.decideRequest(info, traceId)).toBe(b.decideRequest(info, traceId));
      expect(a.decideRequest(info, traceId)).toBe(a.decideRequest(info, traceId));
    }
  });

  it("always keeps at 1 and never at 0", () => {
    expect(traceSampled(HIGH, 1)).toBe(true);
    expect(traceSampled(HIGH, 2)).toBe(true);
    expect(traceSampled(LOW, 0)).toBe(false);
    expect(traceSampled(LOW, -1)).toBe(false);
    expect(traceSampled(LOW, Number.NaN)).toBe(false);
  });

  it("keeps a subset at a lower rate", () => {
    let seed = 7;
    const hex = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      // The high bits: an LCG's low ones repeat.
      return (seed >>> 27).toString(16);
    };
    let keptHigh = 0;
    for (let i = 0; i < 2000; i++) {
      const traceId = Array.from({ length: 32 }, hex).join("");
      if (traceSampled(traceId, 0.1)) {
        expect(traceSampled(traceId, 0.4)).toBe(true);
      }
      keptHigh += traceSampled(traceId, 0.4) ? 1 : 0;
    }
    expect(keptHigh).toBeGreaterThan(600);
    expect(keptHigh).toBeLessThan(1000);
  });

  it("uses only the last 13 hex digits", () => {
    expect(traceSampled(MID, 0.5)).toBe(false);
    expect(traceSampled(MID, 0.500001)).toBe(true);
    expect(traceSampled(`ffffffffffffffffff0${"0".repeat(13)}`, 0.000001)).toBe(true);
  });
});

describe("tracestate", () => {
  it("formats a rate with at most six decimals and no exponent", () => {
    expect(formatSampleRate(0.5)).toBe("0.5");
    expect(formatSampleRate(1)).toBe("1");
    expect(formatSampleRate(0)).toBe("0");
    expect(formatSampleRate(0.000001)).toBe("0.000001");
    expect(formatSampleRate(1e-9)).toBe("0");
    expect(formatSampleRate(0.1 + 0.2)).toBe("0.3");
  });

  it("reads a header given as a list", () => {
    expect(parseTracestateRate(["vendor=x", "apilens=r:0.2"])).toBe(0.2);
    expect(parseTracestateRate(undefined)).toBeUndefined();
  });

  it("formats the sampled flag truthfully", () => {
    expect(formatTraceparent(LOW, PARENT)).toBe(`00-${LOW}-${PARENT}-01`);
    expect(formatTraceparent(LOW, PARENT, false)).toBe(`00-${LOW}-${PARENT}-00`);
  });
});

describe("the request decision", () => {
  it("follows the trace id: the same trace is decided the same way twice", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.6 });
    for (const traceId of [MID, MID, HIGH, HIGH]) {
      await request(app).get("/work").set("traceparent", traceparent(traceId)).expect(200);
    }
    await flushed(calls);
    const records = sent(calls, "/v1/requests", "requests");
    expect(records.map((r) => [r.trace_id, r.sampled])).toEqual([
      [MID, true], [MID, true], [HIGH, false], [HIGH, false],
    ]);
  });

  it("an incoming apilens rate replaces the local one and is passed on", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 0 });
    await request(app)
      .get("/work")
      .set("traceparent", traceparent(MID))
      .set("tracestate", "vendor=x, apilens=r:0.9")
      .expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].traceparent).toMatch(new RegExp(`^00-${MID}-[0-9a-f]{16}-01$`));
    expect(seen[0].tracestate).toBe("apilens=r:0.9");
    expect(spans.length).toBeGreaterThanOrEqual(2);
    for (const span of spans) {
      expect(span.sample_rate).toBe(0.9);
    }
  });

  it("an incoming rate can also drop what the local rate would keep", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 1 });
    await request(app)
      .get("/work")
      .set("traceparent", traceparent(MID))
      .set("tracestate", "apilens=r:0.25")
      .expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(seen[0].traceparent.endsWith("-00")).toBe(true);
    expect(seen[0].tracestate).toBe("apilens=r:0.25");
    expect(spans).toEqual([]);
  });

  it("ignores an invalid incoming rate, and a tracestate without a traceparent", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 1 });
    await request(app)
      .get("/work")
      .set("traceparent", traceparent(MID))
      .set("tracestate", "apilens=r:1.5")
      .expect(200);
    await request(app).get("/work").set("tracestate", "apilens=r:0").expect(200);
    await flushed(calls);

    const records = sent(calls, "/v1/requests", "requests");
    expect(records.map((r) => r.sampled)).toEqual([true, true]);
    expect(seen.map((s) => s.tracestate)).toEqual(["apilens=r:1", "apilens=r:1"]);
  });

  it("continueTraceSampling: false keeps the local rate", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 0, continueTraceSampling: false });
    await request(app)
      .get("/work")
      .set("traceparent", traceparent(MID))
      .set("tracestate", "apilens=r:0.9")
      .expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(seen[0].traceparent).toMatch(new RegExp(`^00-${MID}-[0-9a-f]{16}-00$`));
    expect(seen[0].tracestate).toBe("apilens=r:0");
    expect(spans).toEqual([]);
  });

  it("reads the option from the environment", () => {
    expect(loadEnvConfig({ APILENS_CONTINUE_TRACE_SAMPLING: "false" })).toMatchObject({
      continueTraceSampling: false,
    });
    expect(loadEnvConfig({ APILENS_CONTINUE_TRACE_SAMPLING: "1" })).toMatchObject({
      continueTraceSampling: true,
    });
    expect(loadEnvConfig({})).not.toHaveProperty("continueTraceSampling");
  });

  it("the remote rate narrows the incoming rate, in the same decision", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 1 }, {
      policy: { ...EVERYTHING_WIRE, sample_rate: 0.25 },
    });
    for (const traceId of [MID, LOW]) {
      await request(app)
        .get("/work")
        .set("traceparent", traceparent(traceId))
        .set("tracestate", "apilens=r:0.9")
        .expect(200);
    }
    const { spans } = await flushed(calls);
    const records = sent(calls, "/v1/requests", "requests");

    // 0.5 is under 0.9 but not under min(0.9, 0.25).
    expect(records.map((r) => [r.trace_id, r.sampled])).toEqual([[MID, false], [LOW, true]]);
    // The trace's rate goes on, not the capped one; the flag says what happened here.
    expect(seen.map((s) => s.tracestate)).toEqual(["apilens=r:0.9", "apilens=r:0.9"]);
    expect(seen[0].traceparent.endsWith("-00")).toBe(true);
    expect(seen[1].traceparent.endsWith("-01")).toBe(true);
    expect(spans.length).toBeGreaterThanOrEqual(2);
    for (const span of spans) {
      expect(span.trace_id).toBe(LOW);
      expect(span.sample_rate).toBe(0.25);
    }
  });

  it("the remote rate narrows a local rate without a second draw", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.75 }, {
      policy: { ...EVERYTHING_WIRE, sample_rate: 0.6 },
    });
    // Two independent draws would keep MID at 0.75 and then again at 0.6 or
    // not; one decision at min(0.75, 0.6) always keeps it.
    for (let i = 0; i < 5; i++) {
      await request(app).get("/work").set("traceparent", traceparent(MID)).expect(200);
    }
    const { spans } = await flushed(calls);
    const records = sent(calls, "/v1/requests", "requests");
    expect(records.map((r) => r.sampled)).toEqual([true, true, true, true, true]);
    expect(new Set(spans.map((s) => s.sample_rate))).toEqual(new Set([0.6]));
  });

  it("marks a dropped request's outgoing calls not sampled", async () => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 0 }, { via: "http" });
    await request(app).get("/work").expect(200);
    const { record } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(seen[0].traceparent).toMatch(new RegExp(`^00-${record.trace_id}-[0-9a-f]{16}-00$`));
    expect(seen[0].tracestate).toBe("apilens=r:0");
  });

  it.each(["fetch", "http"] as const)("keeps the caller's other tracestate members (%s)", async (via) => {
    const calls: Call[] = [];
    const { app, seen } = await tracedApp(calls, { sampleRate: 0.5 }, {
      via,
      tracestate: "vendor=x, apilens=r:0.9, other=y",
    });
    await request(app).get("/work").set("traceparent", traceparent(LOW)).expect(200);
    await flushed(calls);

    expect(seen[0].traceparent.endsWith("-01")).toBe(true);
    expect(seen[0].tracestate).toBe("apilens=r:0.5,vendor=x,other=y");
  });

  it("decides a record captured outside the middleware from its trace id", () => {
    const base = {
      timestamp: "2026-01-01T00:00:00.000Z", environment: "test", method: "GET", path: "/",
      status_code: 200, response_time_ms: 1, sampled: true,
    } as unknown as ApiLensRecord;
    const policy = { ...CAPTURE_EVERYTHING, sampleRate: 0.6 };
    for (const random of [() => 0, () => 0.99]) {
      const mid = { ...base, trace_id: MID };
      const high = { ...base, trace_id: HIGH };
      applyRemotePolicy(mid, policy, random);
      applyRemotePolicy(high, policy, random);
      expect([mid.sampled, high.sampled]).toEqual([true, false]);
    }
  });
});

describe("sample_rate on spans", () => {
  it("is the rate the trace was decided at, on every span", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.6 });
    await request(app).get("/work").set("traceparent", traceparent(MID)).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(true);
    expect(spans.map((s) => s.kind).sort()).toEqual(["http", "server"]);
    expect(spans.map((s) => s.sample_rate)).toEqual([0.6, 0.6]);
  });

  it("is left out at rate 1", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, {});
    await request(app).get("/work").expect(200);
    const { spans } = await flushed(calls);

    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span).not.toHaveProperty("sample_rate");
    }
  });

  it("is 1 for a failed request", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.6 });
    // HIGH is dropped at 0.6 and MID kept: a failure is stored either way.
    await request(app).get("/boom").set("traceparent", traceparent(HIGH)).expect(500);
    await request(app).get("/boom").set("traceparent", traceparent(MID)).expect(500);
    const { spans } = await flushed(calls);

    expect(spans).toHaveLength(4);
    for (const span of spans) {
      expect(span).not.toHaveProperty("sample_rate");
    }
  });

  it("is 1 for a slow request when slow traces are kept", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 0.6 });
    await request(app).get(slowPath).set("traceparent", traceparent(HIGH)).expect(200);
    await request(app).get(slowPath).set("traceparent", traceparent(MID)).expect(200);
    const { spans } = await flushed(calls);
    const records = sent(calls, "/v1/requests", "requests");

    expect(records.map((r) => r.sampled)).toEqual([false, true]);
    expect(spans).toHaveLength(4);
    for (const span of spans) {
      expect(span).not.toHaveProperty("sample_rate");
    }
  });

  it("is the trace's rate for a slow request when slow traces are off", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 0.6, keepSlowTraces: false });
    await request(app).get(slowPath).set("traceparent", traceparent(MID)).expect(200);
    const { spans } = await flushed(calls);

    expect(spans.map((s) => s.sample_rate)).toEqual([0.6, 0.6]);
  });

  it("is 1 when a sampling callback's own verdict kept the request", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.1, sampleOnRequest: () => true });
    await request(app).get("/work").set("traceparent", traceparent(HIGH)).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(true);
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span).not.toHaveProperty("sample_rate");
    }
  });

  it("is a callback's rate when it answered with one", async () => {
    const calls: Call[] = [];
    const { app } = await tracedApp(calls, { sampleRate: 0.1, sampleOnRequest: () => 0.75 });
    await request(app).get("/work").set("traceparent", traceparent(MID)).expect(200);
    const { spans } = await flushed(calls);

    expect(spans.map((s) => s.sample_rate)).toEqual([0.75, 0.75]);
  });
});

describe("slow traces under the remote policy", () => {
  it("keeps the spans of a slow request only the remote rate dropped", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, seen, slowPath } = await tracedApp(calls, { sampleRate: 1 }, {
      policy: { ...EVERYTHING_WIRE, sample_rate: 0 },
    });
    await request(app).get(slowPath).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(record.request_headers).toBe("");
    // The drop was known when the request arrived, so the spans were held.
    expect(seen[0].traceparent.endsWith("-00")).toBe(true);
    expect(spans.map((s) => s.kind).sort()).toEqual(["http", "server"]);
    for (const span of spans) {
      expect(span.trace_id).toBe(record.trace_id);
      expect(span).not.toHaveProperty("sample_rate");
    }
  });

  it("drops the spans of a fast request the remote rate dropped", async () => {
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 1 }, {
      policy: { ...EVERYTHING_WIRE, sample_rate: 0 },
    });
    await request(app).get(slowPath).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(spans).toEqual([]);
  });

  it("keep_slow_traces: false turns slow traces off", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 0 }, {
      policy: { ...EVERYTHING_WIRE, keep_slow_traces: false },
    });
    await request(app).get(slowPath).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(spans).toEqual([]);
  });

  it("keep_slow_traces: true does not turn on what the local option turned off", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 0, keepSlowTraces: false }, {
      policy: { ...EVERYTHING_WIRE, keep_slow_traces: true },
    });
    await request(app).get(slowPath).expect(200);
    const { spans } = await flushed(calls);

    expect(spans).toEqual([]);
  });

  it("slow_trace_ms raises the slow floor", async () => {
    slowTracker.floorMs = 0;
    const calls: Call[] = [];
    const { app, slowPath } = await tracedApp(calls, { sampleRate: 0 }, {
      policy: { ...EVERYTHING_WIRE, slow_trace_ms: 1000 },
    });
    // A few milliseconds: slow against a floor of 0, not against 1000.
    await request(app).get(slowPath).expect(200);
    const { record, spans } = await flushed(calls);

    expect(record.sampled).toBe(false);
    expect(spans).toEqual([]);
  });

  it("the floor is the larger of the SDK's and the remote one", () => {
    const tracker = new SlowTracker();
    expect(tracker.observe("GET", "/a", 1500)).toBe(true);
    expect(tracker.observe("GET", "/b", 1500, 2000)).toBe(false);
    expect(tracker.observe("GET", "/c", 2500, 2000)).toBe(true);
    // A remote value under the SDK's floor does not lower it.
    expect(tracker.observe("GET", "/d", 800, 500)).toBe(false);
    expect(tracker.observe("GET", "/e", 800, null)).toBe(false);
  });

  it("parses the slow settings, and a malformed one narrows nothing", () => {
    expect(parseRemotePolicy({ policy: {} })).toMatchObject({ keepSlowTraces: true, slowTraceMs: null });
    expect(parseRemotePolicy({ policy: { keep_slow_traces: false, slow_trace_ms: 2500 } })).toMatchObject({
      keepSlowTraces: false,
      slowTraceMs: 2500,
    });
    expect(parseRemotePolicy({ policy: { slow_trace_ms: 1000 } })?.slowTraceMs).toBe(1000);
    expect(parseRemotePolicy({ policy: { slow_trace_ms: 600000 } })?.slowTraceMs).toBe(600000);
    for (const bad of [999, 600001, -1, "2000", null, Number.NaN, true, {}]) {
      expect(parseRemotePolicy({ policy: { slow_trace_ms: bad } })?.slowTraceMs).toBeNull();
    }
    for (const bad of ["no", 0, null, "false"]) {
      expect(parseRemotePolicy({ policy: { keep_slow_traces: bad } })?.keepSlowTraces).toBe(true);
    }
    expect(CAPTURE_EVERYTHING).toMatchObject({ keepSlowTraces: true, slowTraceMs: null });
  });
});

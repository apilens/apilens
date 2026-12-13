import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { loadEnvConfig } from "../src/env.js";
import { apiLensFastify } from "../src/fastify.js";
import {
  consoleLog,
  createLogger,
  fillTemplate,
  logger,
  logStream,
  normalizeCaptureLogs,
  shipsLevel,
  uninstallConsoleCapture,
} from "../src/logs.js";
import { beginRequestTrace, runWithTrace } from "../src/trace.js";
import type { ApiLensClientConfig, ApiLensLogRecord } from "../src/types.js";

type Call = { url: string; body: Record<string, any> };

function client(extra: ApiLensClientConfig = {}): ApiLensClient {
  const c = new ApiLensClient({
    apiKey: "test",
    appId: "orders",
    environment: "test",
    compress: false,
    fetchImpl: async () => new Response(null, { status: 202 }),
    ...extra,
  });
  c.stop();
  return c;
}

function logs(c: ApiLensClient): ApiLensLogRecord[] {
  return c.logQueue;
}

afterEach(async () => {
  uninstallConsoleCapture();
  vi.restoreAllMocks();
  delete process.env.APILENS_CAPTURE_SPANS;
  await ApiLensClient.shutdown();
  process.env.APILENS_CAPTURE_SPANS = "false";
});

describe("captureLogs", () => {
  it("normalizes the modes, their aliases and booleans", () => {
    expect(normalizeCaptureLogs(undefined)).toBe("errors");
    expect(normalizeCaptureLogs(true)).toBe("errors");
    expect(normalizeCaptureLogs(false)).toBe("off");
    expect(normalizeCaptureLogs(" Info ")).toBe("info");
    expect(normalizeCaptureLogs("warn")).toBe("warning");
    expect(normalizeCaptureLogs("error")).toBe("errors");
    expect(normalizeCaptureLogs("0")).toBe("off");
    expect(() => normalizeCaptureLogs("verbose")).toThrow(/captureLogs: expected one of off, errors/);
  });

  it("is read from APILENS_CAPTURE_LOGS", () => {
    expect(loadEnvConfig({ APILENS_CAPTURE_LOGS: "debug" }).captureLogs).toBe("debug");
    expect(() => loadEnvConfig({ APILENS_CAPTURE_LOGS: "loud" })).toThrow(/APILENS_CAPTURE_LOGS/);
  });

  it("ships a level when it is at or above the mode", () => {
    expect(shipsLevel("errors", "error")).toBe(true);
    expect(shipsLevel("errors", "fatal")).toBe(true);
    expect(shipsLevel("errors", "warn")).toBe(false);
    expect(shipsLevel("warning", "warn")).toBe(true);
    expect(shipsLevel("info", "debug")).toBe(false);
    expect(shipsLevel("debug", "debug")).toBe(true);
    expect(shipsLevel("debug", "trace")).toBe(false);
    expect(shipsLevel("off", "fatal")).toBe(false);
  });

  it("ships only errors by default", () => {
    const c = client();
    logger.info("order paid");
    logger.warn("retrying");
    logger.error("charge failed");
    expect(logs(c).map((l) => l.level)).toEqual(["ERROR"]);
  });

  it("ships nothing when off, and nothing before a client exists", () => {
    logger.error("no client yet");
    const c = client({ captureLogs: "off" });
    logger.fatal("down");
    expect(logs(c)).toEqual([]);
  });
});

describe("logger", () => {
  it("fills {name} from the attributes and keeps the template", () => {
    const c = client({ captureLogs: "info" });
    logger.info("order {orderId} paid by {user}", { orderId: 42, user: "ana", amount: 19.5, vip: true });
    const [log] = logs(c);
    expect(log).toMatchObject({
      level: "INFO",
      message: "order 42 paid by ana",
      message_template: "order {orderId} paid by {user}",
      logger_name: "app",
      origin: "manual.logger",
      app_id: "orders",
      environment: "test",
      trace_id: "",
      request_span_id: "",
    });
    // Numbers and booleans stay typed.
    expect(log.attributes).toEqual({ orderId: 42, user: "ana", amount: 19.5, vip: true });
  });

  it("maps every level to its wire name", () => {
    const c = client({ captureLogs: "debug" });
    const named = createLogger("billing");
    named.debug("d");
    named.info("i");
    named.warn("w");
    named.error("e");
    named.fatal("f");
    named.child("billing.retry").warn("again");
    expect(logs(c).map((l) => [l.level, l.logger_name])).toEqual([
      ["DEBUG", "billing"],
      ["INFO", "billing"],
      ["WARNING", "billing"],
      ["ERROR", "billing"],
      ["CRITICAL", "billing"],
      ["WARNING", "billing.retry"],
    ]);
  });

  it("turns an Error attribute into an exception log", () => {
    const c = client();
    const err = new TypeError("card declined");
    logger.error("charge failed", { error: err, gateway: "stripe" });
    const [log] = logs(c);
    expect(log.logger_name).toBe("apilens.exception");
    expect(log.message).toBe("TypeError: card declined");
    expect(log.payload).toContain("TypeError: card declined");
    expect(log.attributes).toMatchObject({
      gateway: "stripe",
      "exception.type": "TypeError",
      "log.logger": "app",
      "log.message": "charge failed",
    });
    expect(log.attributes).not.toHaveProperty("error");
  });

  it("does not send an error twice", () => {
    const c = client();
    const err = new Error("boom");
    c.captureException(err);
    logger.error("again", { error: err });
    expect(logs(c)).toHaveLength(1);
  });

  it("links a log to the request it was written in", () => {
    const c = client({ captureLogs: "info" });
    const ctx = beginRequestTrace(undefined);
    runWithTrace(ctx, () => logger.info("inside"));
    const [log] = logs(c);
    expect(log.trace_id).toBe(ctx.traceId);
    expect(log.span_id).toBe(ctx.spanId);
    expect(log.request_span_id).toBe(ctx.spanId);
  });

  it("bounds attributes", () => {
    const c = client();
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    logger.error("big", { ...many, long: "x".repeat(600), circular });
    const attrs = logs(c)[0].attributes ?? {};
    expect(Object.keys(attrs)).toHaveLength(32);
    c.logQueue.length = 0;
    logger.error("one", { long: "x".repeat(600), circular, nested: { a: [1, 2] } });
    expect(logs(c)[0].attributes).toEqual({
      long: "x".repeat(512),
      circular: "[object Object]",
      nested: { a: [1, 2] },
    });
  });

  it("leaves placeholders without a value", () => {
    expect(fillTemplate("order {id} for {who}", { id: 7 })).toEqual({
      message: "order 7 for {who}",
      template: "order {id} for {who}",
    });
    expect(fillTemplate("no fields", { id: 7 })).toEqual({ message: "no fields", template: "" });
  });
});

describe("console", () => {
  it("is not captured unless captureConsole is set", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const c = client();
    console.error("not shipped");
    expect(logs(c)).toEqual([]);
  });

  it("ships console calls at the level, and still prints them", () => {
    const printed = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const c = client({ captureLogs: "info", captureConsole: true });
    console.info("order %s paid: %d", "A-1", 42, { extra: true });
    console.debug("below the level");
    expect(printed).toHaveBeenCalledWith("order %s paid: %d", "A-1", 42, { extra: true });
    expect(logs(c)).toHaveLength(1);
    expect(logs(c)[0]).toMatchObject({
      level: "INFO",
      message: 'order A-1 paid: 42 {"extra":true}',
      message_template: "order %s paid: %d",
      logger_name: "console",
      origin: "auto.log.console",
      attributes: { "message.parameter.0": "A-1", "message.parameter.1": 42 },
    });
  });

  it("never ships the SDK's own diagnostics", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ captureLogs: "warning", captureConsole: true });
    c.config.logger.warn?.("API Lens heartbeat failed");
    expect(logs(c)).toEqual([]);
  });

  it("formats arguments like console does", () => {
    expect(consoleLog(["plain", 1, { a: 1 }])).toEqual({ message: 'plain 1 {"a":1}', error: undefined });
    expect(consoleLog(["100%% done %i", 3.7])).toMatchObject({ message: "100% done 3", template: "100%% done %i" });
    const err = new Error("x");
    expect(consoleLog(["failed", err]).error).toBe(err);
  });
});

describe("entry points", () => {
  it("share the live client and the request, as separately bundled copies of the SDK do", async () => {
    const c = client({ captureLogs: "info" });
    // A second copy of the modules, like the main entry next to an adapter's bundle.
    vi.resetModules();
    const other = await import("../src/client.js");
    const otherLogs = await import("../src/logs.js");
    const otherTrace = await import("../src/trace.js");
    expect(other.ApiLensClient).not.toBe(ApiLensClient);
    expect(other.ApiLensClient.current()).toBe(c);

    const ctx = beginRequestTrace(undefined);
    runWithTrace(ctx, () => {
      expect(otherTrace.currentTraceId()).toBe(ctx.traceId);
      otherLogs.logger.info("from the other copy");
    });
    expect(logs(c)).toHaveLength(1);
    expect(logs(c)[0].request_span_id).toBe(ctx.spanId);
  });
});

describe("logStream", () => {
  it("ships pino lines with their fields, level and error", () => {
    const c = client({ captureLogs: "info" });
    const stream = logStream();
    stream.write(
      `${JSON.stringify({ level: 30, time: 1_700_000_000_000, pid: 1, hostname: "h", msg: "paid", orderId: 42 })}\n`,
    );
    stream.write(
      `${JSON.stringify({ level: 50, msg: "charge failed", err: { type: "TypeError", message: "declined", stack: "TypeError: declined\n    at charge (pay.js:1:1)" } })}\n`,
    );
    stream.write(`${JSON.stringify({ level: 20, msg: "debug is below info" })}\n`);
    const [info, error] = logs(c);
    expect(logs(c)).toHaveLength(2);
    expect(info).toMatchObject({
      level: "INFO",
      message: "paid",
      logger_name: "pino",
      origin: "auto.log.pino",
      timestamp: new Date(1_700_000_000_000).toISOString(),
      attributes: { orderId: 42 },
    });
    expect(error).toMatchObject({ level: "ERROR", logger_name: "apilens.exception" });
    expect(error.payload).toContain("at charge (pay.js:1:1)");
  });

  it("ships winston and plain lines", () => {
    const c = client({ captureLogs: "info" });
    const stream = logStream({ loggerName: "orders" });
    stream.write(`${JSON.stringify({ level: "warn", message: "slow", ms: 812 })}\n${"not json"}\n`);
    expect(logs(c).map((l) => [l.level, l.message, l.origin, l.logger_name])).toEqual([
      ["WARNING", "slow", "auto.log.winston", "orders"],
      ["INFO", "not json", "auto.log.stream", "orders"],
    ]);
  });

  it("links a Fastify request log to its request", async () => {
    delete process.env.APILENS_CAPTURE_SPANS;
    const calls: Call[] = [];
    const fastify = Fastify({ logger: { level: "info", stream: logStream() } });
    await fastify.register(apiLensFastify, {
      apiKey: "test",
      appId: "orders",
      compress: false,
      captureLogs: "info",
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), body: JSON.parse(String(options?.body || "{}")) });
        return new Response(null, { status: 202 });
      },
    });
    fastify.get("/orders/:id", async (request) => {
      request.log.info({ orderId: 42 }, "order loaded");
      return { ok: true };
    });
    try {
      await fastify.inject({ method: "GET", url: "/orders/42" });
      await ApiLensClient.getInstance().flushAll();
    } finally {
      await fastify.close();
    }
    const sent = (path: string, key: string) =>
      calls.filter((c) => new URL(c.url).pathname === path).flatMap((c) => c.body[key] || []);
    const [request] = sent("/v1/requests", "requests");
    const loaded = sent("/v1/logs", "logs").find((l: ApiLensLogRecord) => l.message === "order loaded");
    expect(loaded).toMatchObject({
      level: "INFO",
      origin: "auto.log.pino",
      trace_id: request.trace_id,
      request_span_id: request.span_id,
    });
    expect(loaded.attributes).toMatchObject({ orderId: 42 });
  });
});

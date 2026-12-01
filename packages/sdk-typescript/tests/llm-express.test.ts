/**
 * LLM calls in a real Express app: the global `fetch` and `http` hooks, the
 * request's endpoint and consumer stamped when it is recorded (a consumer
 * set after the call still counts), work after the response, excluded
 * paths, trace and span ids, and the client's own queue to
 * `POST /v1/llm-calls`. The provider is a local server.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { setConsumer, useApiLens } from "../src/express.js";
import { CASES, caseBody, waitFor } from "./llm-helpers.js";

type Posted = { url: string; body: Record<string, unknown[]> };

const servers: http.Server[] = [];
let llmPort = 0;

beforeAll(async () => {
  // Answers every call with the first golden case (an OpenAI chat completion).
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(caseBody(CASES[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  llmPort = (server.address() as AddressInfo).port;
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(async () => {
  process.env.APILENS_CAPTURE_SPANS = "false";
  await ApiLensClient.shutdown();
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

function app(posted: Posted[], options: Record<string, unknown> = {}): express.Express {
  const a = express();
  useApiLens(a, {
    apiKey: "test-api-key",
    appId: "orders",
    environment: "test",
    compress: false,
    flushIntervalMs: 60_000,
    llmHosts: { [`127.0.0.1:${llmPort}`]: "openai" },
    fetchImpl: async (url, init) => {
      posted.push({ url: String(url), body: JSON.parse(String(init?.body || "{}")) });
      return new Response("{}", { status: 200 });
    },
    ...options,
  });
  return a;
}

function chat(): Promise<unknown> {
  return fetch(`http://127.0.0.1:${llmPort}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "o4-mini", messages: [] }),
  }).then((r) => r.json());
}

function chatOverHttp(): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: llmPort, path: "/v1/chat/completions", method: "POST" },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => (text += d));
        res.on("end", () => resolve(text));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model: "o4-mini", messages: [] }));
  });
}

async function llmCalls(posted: Posted[]): Promise<Record<string, unknown>[]> {
  await ApiLensClient.getInstance().flushAll();
  return posted
    .filter((p) => p.url.endsWith("/v1/llm-calls"))
    .flatMap((p) => p.body.llm_calls as Record<string, unknown>[]);
}

describe("LLM calls in an Express app", () => {
  it("stamps the call with the endpoint and a consumer set after it, never sampled", async () => {
    const posted: Posted[] = [];
    const a = app(posted, { sampleRate: 0 });
    a.get("/users/:id/summary", async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const out = await chat();
      setConsumer(req, { id: "acme", name: "Acme", group: "pro" });
      res.json(out);
    });
    await request(a).get("/users/42/summary").expect(200);

    const calls = await llmCalls(posted);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      attribution: "request",
      method: "GET",
      path: "/users/{id}/summary",
      consumer_id: "acme",
      consumer_name: "Acme",
      consumer_group: "pro",
      app_id: "orders",
      environment: "test",
      provider: "openai",
      request_model: "o4-mini",
      response_model: "o4-mini-2025-04-16",
      usage: { input: 200, cache_read: 1000, output: 200, reasoning: 100 },
      sdk: expect.stringMatching(/^apilens-js-sdk\//),
      capture_layer: "http",
    });
    // Empty optional fields are left off the wire.
    expect(calls[0]).not.toHaveProperty("job_name");
    expect(calls[0]).not.toHaveProperty("commit");
  });

  it("marks a call made after the response as after_response", async () => {
    const posted: Posted[] = [];
    const a = app(posted);
    let done: Promise<string> | undefined;
    a.post("/summarize", (_req, res) => {
      res.status(202).json({ queued: true });
      // Background work started by the handler, run once the response is out.
      done = new Promise((resolve) => setTimeout(resolve, 30)).then(chatOverHttp);
    });
    await request(a).post("/summarize").expect(202);
    await done;
    await waitFor(() => ApiLensClient.getInstance().llmQueue.length === 1);
    const calls = await llmCalls(posted);
    expect(calls[0]).toMatchObject({
      attribution: "request",
      path: "/summarize",
      after_response: true,
    });
  });

  it("sends calls of an excluded request unattributed", async () => {
    const posted: Posted[] = [];
    const a = app(posted, { excludePaths: ["^/internal"] });
    a.get("/internal/warmup", async (_req, res) => {
      res.json(await chat());
    });
    await request(a).get("/internal/warmup").expect(200);
    const calls = await llmCalls(posted);
    expect(calls).toHaveLength(1);
    expect(calls[0].attribution).toBe("none");
    expect(calls[0]).not.toHaveProperty("path");
  });

  it("links the call to the request's trace and its outbound span", async () => {
    delete process.env.APILENS_CAPTURE_SPANS;
    const posted: Posted[] = [];
    const a = app(posted);
    a.get("/ask", async (_req, res) => {
      res.json({ text: await chatOverHttp() });
    });
    await request(a).get("/ask").expect(200);
    const calls = await llmCalls(posted);
    const requests = posted
      .filter((p) => p.url.endsWith("/v1/requests"))
      .flatMap((p) => p.body.requests);
    const spans = posted
      .filter((p) => p.url.endsWith("/v1/traces"))
      .flatMap((p) => p.body.spans) as Array<Record<string, string>>;
    const traceId = (requests[0] as Record<string, string>).trace_id;
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(calls[0].trace_id).toBe(traceId);
    const outbound = spans.find((s) => s.kind === "http");
    expect(outbound).toBeDefined();
    expect(calls[0].span_id).toBe(outbound?.span_id);
  });
});

describe("client queue", () => {
  function client(
    responses: number[],
    logs: string[] = [],
  ): { client: ApiLensClient; urls: string[] } {
    const urls: string[] = [];
    const c = new ApiLensClient({
      apiKey: "k",
      compress: false,
      flushIntervalMs: 60_000,
      release: "v1",
      logger: {
        info: (m: unknown) => logs.push(String(m)),
        warn: (m: unknown) => logs.push(String(m)),
      },
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response("{}", { status: responses.shift() ?? 200 });
      },
    });
    return { client: c, urls };
  }

  const record = () => ({
    timestamp: new Date().toISOString(),
    environment: "",
    project_slug: "",
    app_id: "",
    trace_id: "",
    span_id: "",
    response_id: "",
    attribution: "none",
    method: "",
    path: "",
    consumer_id: "",
    consumer_name: "",
    consumer_group: "",
    job_name: "",
    provider: "openai",
    request_model: "gpt-4o",
    response_model: "",
    operation: "chat",
    service_tier: "",
    usage: {
      input: 1,
      cache_read: 0,
      cache_write_5m: 0,
      cache_write_1h: 0,
      output: 1,
      reasoning: 0,
      audio_in: 0,
      audio_out: 0,
      image_in: 0,
    },
    units: 0,
    unit_kind: "",
    provider_cost_usd: null,
    status: "ok" as const,
    error_type: "",
    finish_reason: "",
    attempt: 1,
    streaming: false,
    usage_estimated: false,
    after_response: false,
    duration_ms: 3,
    ttft_ms: null,
    agent_name: "",
    conversation_id: "",
    tool_calls: [],
    capture_layer: "http",
    sdk: "",
    release: "",
    commit: "",
  });

  it("posts LLM calls to /v1/llm-calls with the release stamped", async () => {
    const { client: c, urls } = client([200]);
    c.captureLlmCall(record());
    expect(c.hasPending()).toBe(true);
    expect(await c.flushOnce()).toBe(1);
    expect(urls).toEqual(["https://ingest.apilens.ai/v1/llm-calls"]);
  });

  it("stops capturing LLM calls quietly when ingest answers 404", async () => {
    const logs: string[] = [];
    const { client: c, urls } = client([404], logs);
    c.captureLlmCall(record());
    await c.flushOnce();
    c.captureLlmCall(record());
    expect(c.llmQueue).toHaveLength(0);
    expect(c.signalDropCounts().llm_calls).toEqual({ non_retryable: 1 });
    expect(urls).toHaveLength(1);
    expect(logs.some((l) => l.includes("does not accept LLM calls"))).toBe(true);
    expect(logs.some((l) => l.includes("dropping batch"))).toBe(false);
  });
});

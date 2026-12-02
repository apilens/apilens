/**
 * LLM capture review fixes: Bedrock golden cases, error codes only, fetch
 * polyfills, per-client recorders and hosts, conversation isolation, the 404
 * backoff, the fetch wrapper's own properties, byte streams, the request
 * body copy, the event stream reader's cost and a request whose recording
 * fails. No test talks to a provider.
 */
import "../src/node.js";

import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { useApiLens } from "../src/express.js";
import {
  beginRequestScope,
  captureOrigin,
  dispatch,
  type RequestLlm,
  runWithScope,
  setAgent,
  setConversation,
  stampRequest,
} from "../src/llm/context.js";
import { EventStreamReader } from "../src/llm/eventstream.js";
import { wrapFetch } from "../src/llm/fetch.js";
import { BodyCopy, instrumentHttpLlm } from "../src/llm/http.js";
import { instrumentLlmCalls } from "../src/llm/index.js";
import type { ApiLensLlmCallRecord } from "../src/types.js";
import {
  BEDROCK_CASES,
  CASES,
  caseBody,
  caseResponse,
  check,
  chunkedStream,
  chunks,
  eventFrame,
  type GoldenCase,
  resetLlm,
  stubClient,
  useStub,
  waitFor,
} from "./llm-helpers.js";

beforeAll(() => {
  instrumentHttpLlm();
});

afterEach(async () => {
  resetLlm();
  await ApiLensClient.shutdown();
});

function post(c: GoldenCase): RequestInit {
  return { method: "POST", body: JSON.stringify(c.request) };
}

function caseLength(c: GoldenCase): number {
  return caseBody(c).length;
}

describe("bedrock golden cases on http", () => {
  let port = 0;
  beforeAll(async () => {
    const server = http.createServer((req, res) => {
      const c = BEDROCK_CASES[Number(req.headers["x-case"])];
      req.resume();
      req.on("end", async () => {
        res.writeHead(c.status, { "content-type": c.content_type, ...c.response_headers });
        for (const part of chunks(caseBody(c), 9)) {
          res.write(part);
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (!c.abort) {
          res.end();
        }
        // An aborted case keeps the stream open until the client goes away.
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    return () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    };
  });

  it.each(BEDROCK_CASES.map((c, i) => [c.name, c, i] as const))("%s", async (_name, c, i) => {
    const calls = useStub({ [`127.0.0.1:${port}`]: "bedrock" });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: c.path, method: "POST", headers: { "x-case": String(i) } },
        (res) => {
          let got = 0;
          res.on("data", (d: Buffer) => {
            got += d.length;
            if (c.abort && got >= caseLength(c)) {
              res.destroy();
              resolve();
            }
          });
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(c.request));
    });
    await waitFor(() => calls.length === 1);
    check(calls[0], c.expect);
    expect(JSON.stringify(calls[0])).not.toContain("quoted");
  });
});

describe("bedrock golden cases on fetch", () => {
  it.each(BEDROCK_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const calls = useStub();
    const llmFetch = wrapFetch(
      async () =>
        new Response(chunkedStream(chunks(caseBody(c), 9)), {
          status: c.status,
          headers: { "content-type": c.content_type, ...c.response_headers },
        }),
    );
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      got += value.length;
      if (c.abort && got >= caseLength(c)) {
        await reader.cancel();
        break;
      }
    }
    await waitFor(() => calls.length === 1);
    check(calls[0], c.expect);
  });
});

describe("error types are codes, never free text", () => {
  it.each([
    [
      "anthropic stream error",
      "https://api.anthropic.com/v1/messages",
      "text/event-stream",
      'event: error\ndata: {"type":"error","error":{"type":"the prompt said: hello there","message":"x"}}\n\n',
    ],
    [
      "openai chat stream error",
      "https://api.openai.com/v1/chat/completions",
      "text/event-stream",
      'data: {"error":{"type":"bad thing with the prompt in it","message":"x"}}\n\n',
    ],
    [
      "openai responses stream error",
      "https://api.openai.com/v1/responses",
      "text/event-stream",
      'data: {"type":"error","code":"' + "x".repeat(300) + '"}\n\n',
    ],
  ])("%s", async (_name, url, ctype, body) => {
    const calls = useStub();
    const llmFetch = wrapFetch(
      async () => new Response(body, { status: 200, headers: { "content-type": ctype } }),
    );
    await (await llmFetch(url, { method: "POST", body: '{"model":"m","stream":true}' })).text();
    expect(calls[0].status).toBe("error");
    expect(calls[0].error_type).toBe("stream_error");
  });

  it("an event stream exception type with free text", async () => {
    const calls = useStub();
    const frame = eventFrame(
      { ":message-type": "exception", ":exception-type": "Your prompt mentioned Acme Corp" },
      { message: "no" },
    );
    const llmFetch = wrapFetch(
      async () =>
        new Response(chunkedStream([frame]), {
          headers: { "content-type": "application/vnd.amazon.eventstream" },
        }),
    );
    await (
      await llmFetch("https://bedrock-runtime.us-east-1.amazonaws.com/model/m/converse-stream", {
        method: "POST",
        body: "{}",
      })
    ).arrayBuffer();
    expect(calls[0].error_type).toBe("stream_error");
  });

  it("a thrown error whose name is free text", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(async () => {
      const error = new Error("x");
      error.name = "Failure while sending the prompt about Acme";
      throw error;
    });
    await expect(
      llmFetch(`https://${CASES[0].host}${CASES[0].path}`, post(CASES[0])),
    ).rejects.toThrow();
    expect(calls[0].error_type).toBe("Error");
  });
});

describe("a fetch polyfill whose body has no getReader", () => {
  /** A node-fetch-like Response: its body is a Node stream, not a web stream. */
  function polyfilled(c: GoldenCase): Response {
    const bytes = caseBody(c);
    const make = (): unknown => ({
      status: c.status,
      ok: c.status < 400,
      headers: new Headers({ "content-type": c.content_type }),
      body: Readable.from([Buffer.from(bytes)]),
      clone: make,
      arrayBuffer: async () => bytes.slice().buffer,
      text: async () => new TextDecoder().decode(bytes),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    });
    return make() as Response;
  }

  it.each([CASES[0], CASES.find((c) => c.name === "anthropic stream") as GoldenCase])(
    "records $name without marking it failed",
    async (c) => {
      const calls = useStub();
      const original = polyfilled(c);
      const llmFetch = wrapFetch(async () => original);
      const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
      expect(response).toBe(original);
      await waitFor(() => calls.length === 1);
      expect(calls[0].status).toBe("ok");
      expect(calls[0].error_type).toBe("");
      check(calls[0], { usage: (c.expect as { usage: Record<string, number> }).usage });
    },
  );
});

describe("attribution context", () => {
  it("setConversation and setAgent outside a request or job do nothing", async () => {
    const calls = useStub();
    setConversation("someone-elses-chat");
    setAgent("someone-elses-agent");
    const llmFetch = wrapFetch(async () => caseResponse(CASES[0]));
    const scope = beginRequestScope("");
    await runWithScope(scope, async () => {
      await (await llmFetch(`https://${CASES[0].host}${CASES[0].path}`, post(CASES[0]))).text();
      await waitFor(() => (scope.request as RequestLlm).held.length === 1);
    });
    stampRequest(scope.request as RequestLlm, {
      method: "GET",
      path: "/",
      appId: "",
      environment: "",
      consumerId: "",
      consumerName: "",
      consumerGroup: "",
    });
    await (await llmFetch(`https://${CASES[0].host}${CASES[0].path}`, post(CASES[0]))).text();
    await waitFor(() => calls.length === 2);
    for (const record of calls) {
      expect(record.conversation_id).toBe("");
      expect(record.agent_name).toBe("");
    }
  });

  it("sends each request's calls with the client of the middleware that captured it", () => {
    useStub();
    const a = stubClient();
    const b = stubClient();
    const recA = {
      client: a.client,
      appId: "app-a",
      environment: "env-a",
      injectStreamUsage: false,
    };
    const recB = {
      client: b.client,
      appId: "app-b",
      environment: "env-b",
      injectStreamUsage: false,
    };
    for (const [rec, path] of [
      [recA, "/a"],
      [recB, "/b"],
    ] as const) {
      const scope = beginRequestScope("", rec);
      runWithScope(scope, () => dispatch(record(), captureOrigin()));
      stampRequest(scope.request as RequestLlm, {
        method: "GET",
        path,
        appId: rec.appId,
        environment: rec.environment,
        consumerId: "",
        consumerName: "",
        consumerGroup: "",
      });
    }
    expect(a.calls.map((r) => [r.path, r.app_id])).toEqual([["/a", "app-a"]]);
    expect(b.calls.map((r) => [r.path, r.app_id])).toEqual([["/b", "app-b"]]);
  });

  it("merges the extra hosts of every client, and keeps injectStreamUsage per client", async () => {
    const a = stubClient();
    const b = stubClient();
    Object.assign(a.client.config, { llmHosts: { "gw-a:1": "litellm" }, injectStreamUsage: true });
    Object.assign(b.client.config, { llmHosts: { "gw-b:1": "litellm" }, injectStreamUsage: false });
    const recA = instrumentLlmCalls(a.client);
    instrumentLlmCalls(b.client);
    const stream = CASES.find(
      (c) => c.name === "openai chat stream without usage is estimated",
    ) as GoldenCase;
    const bodies: string[] = [];
    const llmFetch = wrapFetch(async (_input: unknown, init: unknown) => {
      bodies.push(String((init as RequestInit).body));
      return caseResponse(stream);
    });
    // Outside a request: the last client instrumented; a's host still counts.
    await (await llmFetch("http://gw-a:1/v1/chat/completions", post(stream))).text();
    await (await llmFetch("http://gw-b:1/v1/chat/completions", post(stream))).text();
    expect(b.calls).toHaveLength(2);
    expect(bodies.map((x) => JSON.parse(x).stream_options)).toEqual([undefined, undefined]);
    // In a request captured with a's middleware: a's injectStreamUsage.
    const scope = beginRequestScope("", recA);
    await runWithScope(scope, async () => {
      await (await llmFetch("http://gw-b:1/v1/chat/completions", post(stream))).text();
    });
    expect(JSON.parse(bodies[2]).stream_options).toEqual({ include_usage: true });
  });
});

describe("ingest without /v1/llm-calls", () => {
  it("pauses LLM calls for 10 minutes on a 404, then probes again", async () => {
    const statuses = [404, 200];
    const urls: string[] = [];
    const client = new ApiLensClient({
      apiKey: "k",
      compress: false,
      flushIntervalMs: 60_000,
      logger: {},
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response("{}", { status: statuses.shift() ?? 200 });
      },
    });
    let now = 1_000_000;
    client.nowFn = () => now;
    client.captureLlmCall(record());
    await client.flushOnce();
    expect(client.llmNotFoundCount).toBe(1);
    client.captureLlmCall(record());
    expect(client.llmQueue).toHaveLength(0);
    now += 10 * 60_000 - 1;
    client.captureLlmCall(record());
    expect(client.llmQueue).toHaveLength(0);
    now += 1;
    client.captureLlmCall(record());
    expect(client.llmQueue).toHaveLength(1);
    expect(await client.flushOnce()).toBe(1);
    expect(urls).toHaveLength(2);
  });
});

describe("the fetch wrapper", () => {
  it("keeps the original's own properties (not Next.js's markers), name and length", () => {
    const preconnect = (): void => undefined;
    const original = Object.assign(
      async function fetch(_input: unknown, _init?: unknown): Promise<Response> {
        return new Response("");
      },
      { __nextPatched: true, _nextOriginalFetch: "orig", preconnect },
    );
    // The transform may rename a local function called fetch; the runtime's is "fetch".
    Object.defineProperty(original, "name", { value: "fetch" });
    const wrapped = wrapFetch(original) as unknown as typeof original;
    expect(wrapped).not.toBe(original);
    // Next.js reads these to find the fetch it patched: they stay off ours.
    expect(wrapped.__nextPatched).toBeUndefined();
    expect(wrapped._nextOriginalFetch).toBeUndefined();
    expect(wrapped.preconnect).toBe(preconnect);
    expect(wrapped.name).toBe("fetch");
    expect(wrapped.length).toBe(2);
  });

  it("hands a stream over as a byte stream, so a BYOB reader works", async () => {
    useStub();
    const c = CASES.find((x) => x.name === "anthropic stream") as GoldenCase;
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader({ mode: "byob" });
    const parts: number[] = [];
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(64));
      if (done) {
        break;
      }
      parts.push(...value);
    }
    expect(new Uint8Array(parts)).toEqual(caseBody(c));
  });
});

describe("costs", () => {
  it("the request body copy is dropped once it has been read", () => {
    const copy = new BodyCopy();
    copy.add("hello ", undefined);
    copy.add(new TextEncoder().encode("world"), undefined);
    expect(new TextDecoder().decode(copy.take())).toBe("hello world");
    expect(copy.size).toBe(11);
    expect(copy.take()).toBeUndefined();
  });

  it("reads a large event stream frame fed one byte at a time in linear time", () => {
    const frame = eventFrame({ ":event-type": "chunk" }, { bytes: "x".repeat(1_000_000) });
    const reader = new EventStreamReader();
    const started = performance.now();
    const out = [];
    for (let i = 0; i < frame.length; i += 1) {
      out.push(...reader.push(frame.subarray(i, i + 1)));
    }
    expect(out).toHaveLength(1);
    expect(out[0].headers[":event-type"]).toBe("chunk");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("a request whose recording fails", () => {
  it("sends its LLM calls right away, unattributed", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(caseBody(CASES[0]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const app = express();
      useApiLens(app, {
        apiKey: "k",
        flushIntervalMs: 60_000,
        logger: {},
        llmHosts: { [`127.0.0.1:${port}`]: "openai" },
        fetchImpl: async () => new Response("{}"),
        getConsumer: () => {
          throw new Error("recording fails");
        },
      });
      app.get("/ask", async (_req, res) => {
        const out = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          body: '{"model":"o4-mini"}',
        });
        res.json(await out.json());
      });
      await request(app).get("/ask").expect(200);
      const client = ApiLensClient.getInstance();
      await waitFor(() => client.llmQueue.length === 1);
      expect(client.llmQueue[0]).toMatchObject({ attribution: "none", path: "" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

function record(): ApiLensLlmCallRecord {
  return {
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
    status: "ok",
    error_type: "",
    finish_reason: "",
    attempt: 1,
    streaming: false,
    usage_estimated: false,
    after_response: false,
    duration_ms: 1,
    ttft_ms: null,
    agent_name: "",
    conversation_id: "",
    tool_calls: [],
    capture_layer: "http",
    sdk: "",
    release: "",
    commit: "",
  };
}

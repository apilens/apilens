/**
 * LLM call capture (ADR 0011): the golden cases on `fetch` and on
 * `http`/`https`, streaming pass-through, aborts, hosts that are not LLM
 * providers, Bedrock, job and conversation attribution, and the per-request
 * cap. No test talks to a provider: `fetch` responses are built in memory and
 * `http` ones come from a local server.
 */
import "../src/node.js";

import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  beginRequestScope,
  captureOrigin,
  dispatch,
  job,
  MAX_LLM_CALLS_PER_REQUEST,
  type RequestLlm,
  runWithScope,
  setAgent,
  setConversation,
  stampRequest,
  UNRECORDED_REQUEST_MS,
} from "../src/llm/context.js";
import { wrapFetch } from "../src/llm/fetch.js";
import { instrumentHttpLlm } from "../src/llm/http.js";
import { instrumentLlmCalls } from "../src/llm/index.js";
import { matchTarget } from "../src/llm/providers.js";
import type { ApiLensLlmCallRecord } from "../src/types.js";
import {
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

afterEach(() => {
  resetLlm();
});

function post(c: GoldenCase): RequestInit {
  return {
    method: "POST",
    body: JSON.stringify(c.request),
    headers: { "content-type": "application/json" },
  };
}

async function drain(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

describe("golden cases on fetch", () => {
  it.each(CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const calls = useStub();
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    expect(await drain(response)).toEqual(caseBody(c));
    await waitFor(() => calls.length === 1);
    const record = calls[0];
    expect(record.attribution).toBe("none");
    expect(record.app_id).toBe("svc");
    expect(record.environment).toBe("test");
    expect(record.capture_layer).toBe("http");
    expect(record.duration_ms).toBeGreaterThanOrEqual(0);
    check(record, c.expect);
  });
});

/** A local server answering each request with the golden case its path and `x-case` name. */
async function goldenServer(
  gzipJson: boolean,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const c = CASES[Number(req.headers["x-case"])];
    req.resume();
    req.on("end", async () => {
      const headers: Record<string, string> = { "content-type": c.content_type };
      let body = caseBody(c);
      if (gzipJson && c.content_type === "application/json") {
        headers["content-encoding"] = "gzip";
        body = gzipSync(body);
      }
      res.writeHead(c.status, headers);
      for (const part of chunks(body, 11)) {
        res.write(part);
        await new Promise((resolve) => setImmediate(resolve));
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function httpPost(
  port: number,
  path: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Buffer; res: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d: Buffer) => parts.push(d));
        res.on("end", () =>
          resolve({ status: res.statusCode || 0, body: Buffer.concat(parts), res }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(body.slice(0, 5));
    req.end(body.slice(5));
  });
}

describe("golden cases on http", () => {
  let server: { port: number; close: () => Promise<void> };
  beforeAll(async () => {
    server = await goldenServer(true);
    return () => server.close();
  });

  it.each(CASES.map((c, i) => [c.name, c, i] as const))("%s", async (_name, c, i) => {
    // The case's own host is mapped to the local server.
    const provider = matchTarget(c.host, c.path)?.provider as string;
    expect(provider).toBeTruthy();
    const calls = useStub({ [`127.0.0.1:${server.port}`]: provider });
    const out = await httpPost(server.port, c.path, JSON.stringify(c.request), {
      "x-case": String(i),
    });
    const sent = c.content_type === "application/json" ? gzipSync(caseBody(c)) : caseBody(c);
    // The app reads exactly what the server sent (still compressed: http does not inflate).
    expect(new Uint8Array(out.body)).toEqual(new Uint8Array(sent));
    await waitFor(() => calls.length === 1);
    check(calls[0], { ...c.expect, provider });
  });
});

describe("streams", () => {
  const sseCase = CASES.find((c) => c.name === "anthropic stream") as GoldenCase;

  it("hands the app the stream byte for byte, chunk for chunk", async () => {
    const calls = useStub();
    const parts = chunks(caseBody(sseCase), 5);
    const llmFetch = wrapFetch(
      async () =>
        new Response(chunkedStream(parts), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const response = await llmFetch(`https://${sseCase.host}${sseCase.path}`, post(sseCase));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const seen: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      seen.push(value);
    }
    expect(seen).toEqual(parts);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(calls).toHaveLength(1);
    expect(calls[0].finish_reason).toBe("end_turn");
    expect(calls[0].usage.output).toBe(15);
  });

  it("records a stream the app cancels as aborted, and cancels the network stream", async () => {
    const calls = useStub();
    const c = CASES.find(
      (x) => x.name === "openai chat stream without usage is estimated",
    ) as GoldenCase;
    let cancelled = false;
    const llmFetch = wrapFetch(
      async () =>
        new Response(
          chunkedStream(chunks(caseBody(c), 40), () => (cancelled = true)),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
    );
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel();
    expect(cancelled).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].finish_reason).toBe("aborted");
    expect(calls[0].usage_estimated).toBe(true);
    expect(calls[0].streaming).toBe(true);
  });

  it("records a call aborted before its response, and rethrows", async () => {
    const calls = useStub();
    const c = CASES[0];
    const llmFetch = wrapFetch(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    await expect(llmFetch(`https://${c.host}${c.path}`, post(c))).rejects.toThrow("aborted");
    expect(calls).toHaveLength(1);
    expect(calls[0].finish_reason).toBe("aborted");
    expect(calls[0].status).toBe("ok");
  });

  it("records a network failure as an error, and rethrows it", async () => {
    const calls = useStub();
    const c = CASES[0];
    const llmFetch = wrapFetch(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(llmFetch(`https://${c.host}${c.path}`, post(c))).rejects.toThrow("fetch failed");
    expect(calls[0].status).toBe("error");
    expect(calls[0].error_type).toBe("TypeError");
  });

  it("a cancel after the stream said it was done is not an abort", async () => {
    const calls = useStub();
    const c = CASES.find((x) => x.name === "openai chat stream with include_usage") as GoldenCase;
    const llmFetch = wrapFetch(
      async () =>
        new Response(chunkedStream([caseBody(c), new TextEncoder().encode(": keep-alive\n\n")]), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel();
    expect(calls[0].finish_reason).toBe("stop");
    expect(calls[0].usage_estimated).toBe(false);
  });

  it("keeps the app's Response for a whole body", async () => {
    useStub();
    const c = CASES[0];
    const original = caseResponse(c);
    const llmFetch = wrapFetch(async () => original);
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    expect(response).toBe(original);
    expect(await response.json()).toEqual(c.body);
  });
});

describe("other traffic", () => {
  it("passes a call to a host that is not an LLM provider straight through", async () => {
    const calls = useStub();
    const original = new Response("{}", { headers: { "content-type": "application/json" } });
    const init = { method: "POST", body: '{"model":"gpt-4o"}' };
    let got: unknown[] = [];
    const llmFetch = wrapFetch(async (...args: unknown[]) => {
      got = args;
      return original;
    });
    const response = await llmFetch("https://api.example.com/v1/chat/completions", init);
    expect(response).toBe(original);
    expect(got[1]).toBe(init);
    expect(calls).toHaveLength(0);
  });

  it("passes everything through while capture is off", async () => {
    const calls = useStub();
    resetLlm();
    const original = caseResponse(CASES[0]);
    const llmFetch = wrapFetch(async () => original);
    expect(await llmFetch(`https://${CASES[0].host}${CASES[0].path}`, post(CASES[0]))).toBe(
      original,
    );
    expect(calls).toHaveLength(0);
  });

  it("leaves http requests to other hosts unwrapped", async () => {
    const calls = useStub();
    const server = http.createServer((_req, res) => res.end('{"usage":{"prompt_tokens":1}}'));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
      });
      expect(req.emit).toBe(http.ClientRequest.prototype.emit);
      expect(req.write).toBe(http.ClientRequest.prototype.write);
      const body = await new Promise<string>((resolve) => {
        req.on("response", (res) => {
          expect(res.push).toBe(http.IncomingMessage.prototype.push);
          let text = "";
          res.on("data", (d) => (text += d));
          res.on("end", () => resolve(text));
        });
        req.end("{}");
      });
      expect(body).toContain("usage");
      expect(calls).toHaveLength(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("does not read a call twice when fetch is built on http", async () => {
    const c = CASES.find((x) => x.name === "openai embeddings") as GoldenCase;
    const i = CASES.indexOf(c);
    const server = await goldenServer(false);
    try {
      const calls = useStub({ [`127.0.0.1:${server.port}`]: "openai" });
      // Records sent by the time the http response has ended: the http layer
      // finishes its call when the parser ends the body, before 'end'.
      let afterHttp = -1;
      // A fetch polyfill that sends with http.request underneath.
      const polyfill = wrapFetch(async (input: unknown, init: unknown) => {
        const out = await httpPost(
          server.port,
          new URL(String(input)).pathname,
          String((init as RequestInit).body),
          { "x-case": String(i) },
        );
        afterHttp = calls.length;
        return new Response(new Uint8Array(out.body), {
          status: out.status,
          headers: { "content-type": c.content_type },
        });
      });
      await drain(await polyfill(`http://127.0.0.1:${server.port}${c.path}`, post(c)));
      expect(afterHttp).toBe(0);
      // The fetch layer's own record, read from a clone after the app's read.
      await waitFor(() => calls.length >= 1);
      expect(calls).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe("request details", () => {
  it("reads extra hosts, the gateway cost header and the retry attempt", async () => {
    const calls = useStub({ "llm-gateway.internal:4000": "litellm" });
    const c = CASES[0];
    const llmFetch = wrapFetch(async () =>
      caseResponse(c, { "x-litellm-response-cost": "0.0042" }),
    );
    await drain(
      await llmFetch("http://llm-gateway.internal:4000/v1/chat/completions", {
        ...post(c),
        headers: { "x-stainless-retry-count": "2" },
      }),
    );
    await waitFor(() => calls.length === 1);
    expect(calls[0].provider).toBe("litellm");
    expect(calls[0].provider_cost_usd).toBe(0.0042);
    expect(calls[0].attempt).toBe(3);
  });

  it("asks for the stream usage chunk only when injectStreamUsage is on", async () => {
    const c = CASES.find(
      (x) => x.name === "openai chat stream without usage is estimated",
    ) as GoldenCase;
    let sent = "";
    const llmFetch = wrapFetch(async (_input: unknown, init: unknown) => {
      sent = String((init as RequestInit).body);
      return caseResponse(c);
    });
    useStub({}, false);
    await drain(await llmFetch(`https://${c.host}${c.path}`, post(c)));
    expect(JSON.parse(sent).stream_options).toBeUndefined();
    useStub({}, true);
    await drain(
      await llmFetch(`https://${c.host}${c.path}`, {
        ...post(c),
        headers: { "content-length": "9" },
      }),
    );
    expect(JSON.parse(sent).stream_options).toEqual({ include_usage: true });
  });

  it("never sends a free-form error message, only its code", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(
      async () =>
        new Response(
          JSON.stringify({ error: { message: "secret prompt text", type: "this has spaces" } }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    await drain(await llmFetch("https://api.openai.com/v1/chat/completions", post(CASES[0])));
    await waitFor(() => calls.length === 1);
    expect(calls[0].error_type).toBe("http_400");
    expect(JSON.stringify(calls[0])).not.toContain("secret");
  });

  it("names the model unknown when neither request nor response does", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(
      async () =>
        new Response(JSON.stringify({ choices: [] }), {
          headers: { "content-type": "application/json" },
        }),
    );
    await drain(
      await llmFetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: "{}" }),
    );
    await waitFor(() => calls.length === 1);
    expect(calls[0].request_model).toBe("unknown");
  });
});

describe("bedrock", () => {
  it("recognises the runtime endpoint and its model", () => {
    const target = matchTarget(
      "bedrock-runtime.us-east-1.amazonaws.com",
      "/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse-stream",
    );
    expect(target).toMatchObject({
      provider: "bedrock",
      operation: "chat",
      urlModel: "anthropic.claude-3-haiku-20240307-v1:0",
      streamingUrl: true,
    });
    expect(matchTarget("bedrock.us-east-1.amazonaws.com", "/foundation-models")).toBeUndefined();
  });

  async function bedrockServer(
    handler: (path: string, res: http.ServerResponse) => void,
  ): Promise<{ port: number; close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => handler(String(req.url), res));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      port: (server.address() as AddressInfo).port,
      close: () => new Promise((resolve) => server.close(() => resolve())),
    };
  }

  it("reads Converse and InvokeModel", async () => {
    const server = await bedrockServer((path, res) => {
      if (path.endsWith("/converse")) {
        res.writeHead(200, { "content-type": "application/json", "x-amzn-requestid": "req-1" });
        res.end(
          JSON.stringify({
            output: { message: { content: [{ text: "hi" }, { toolUse: { name: "lookup" } }] } },
            stopReason: "tool_use",
            usage: {
              inputTokens: 30,
              outputTokens: 7,
              cacheReadInputTokens: 100,
              cacheWriteInputTokens: 5,
            },
          }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "x-amzn-requestid": "req-2",
        "x-amzn-bedrock-input-token-count": "12",
        "x-amzn-bedrock-output-token-count": "4",
      });
      res.end(JSON.stringify({ generation: "ok", stop_reason: "stop" }));
    });
    try {
      const calls = useStub({ [`127.0.0.1:${server.port}`]: "bedrock" });
      await httpPost(server.port, "/model/amazon.nova-lite-v1%3A0/converse", "{}");
      await httpPost(server.port, "/model/meta.llama3-8b-instruct-v1%3A0/invoke", '{"prompt":"x"}');
      await waitFor(() => calls.length === 2);
      check(calls[0], {
        provider: "bedrock",
        request_model: "amazon.nova-lite-v1:0",
        response_id: "req-1",
        finish_reason: "tool_use",
        tool_calls: ["lookup"],
        usage: { input: 30, output: 7, cache_read: 100, cache_write_5m: 5 },
      });
      check(calls[1], {
        request_model: "meta.llama3-8b-instruct-v1:0",
        response_id: "req-2",
        finish_reason: "stop",
        usage: { input: 12, output: 4 },
      });
    } finally {
      await server.close();
    }
  });

  it("reads ConverseStream and InvokeModelWithResponseStream event streams", async () => {
    const converse = [
      eventFrame(
        { ":message-type": "event", ":event-type": "messageStart" },
        { role: "assistant" },
      ),
      eventFrame(
        { ":message-type": "event", ":event-type": "contentBlockDelta" },
        { delta: { text: "Hi" } },
      ),
      eventFrame(
        { ":message-type": "event", ":event-type": "messageStop" },
        { stopReason: "end_turn" },
      ),
      eventFrame(
        { ":message-type": "event", ":event-type": "metadata" },
        { usage: { inputTokens: 9, outputTokens: 3 }, metrics: { latencyMs: 10 } },
      ),
    ];
    const chunk = (data: unknown) =>
      eventFrame(
        { ":message-type": "event", ":event-type": "chunk" },
        { bytes: Buffer.from(JSON.stringify(data)).toString("base64") },
      );
    const invoke = [
      chunk({ type: "content_block_delta", delta: { text: "Hi" } }),
      chunk({
        type: "message_stop",
        "amazon-bedrock-invocationMetrics": { inputTokenCount: 21, outputTokenCount: 6 },
      }),
    ];
    const server = await bedrockServer(async (path, res) => {
      res.writeHead(200, {
        "content-type": "application/vnd.amazon.eventstream",
        "x-amzn-requestid": "req-s",
      });
      const frames = Buffer.concat(path.includes("converse") ? converse : invoke);
      for (const part of chunks(frames, 13)) {
        res.write(part);
        await new Promise((resolve) => setImmediate(resolve));
      }
      res.end();
    });
    try {
      const calls = useStub({ [`127.0.0.1:${server.port}`]: "bedrock" });
      await httpPost(server.port, "/model/amazon.nova-lite-v1%3A0/converse-stream", "{}");
      await httpPost(server.port, "/model/anthropic.claude-v2/invoke-with-response-stream", "{}");
      await waitFor(() => calls.length === 2);
      check(calls[0], {
        streaming: true,
        has_ttft: true,
        finish_reason: "end_turn",
        usage_estimated: false,
        usage: { input: 9, output: 3 },
      });
      check(calls[1], { streaming: true, has_ttft: true, usage: { input: 21, output: 6 } });
    } finally {
      await server.close();
    }
  });
});

describe("attribution", () => {
  const c = CASES[0];

  it("attributes calls inside job() to the job, across awaits", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(async () => caseResponse(c));
    await job("nightly_digest", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      setConversation("chat-1");
      setAgent("digest-bot");
      await drain(await llmFetch(`https://${c.host}${c.path}`, post(c)));
    });
    await waitFor(() => calls.length === 1);
    check(calls[0], {
      attribution: "job",
      job_name: "nightly_digest",
      conversation_id: "chat-1",
      agent_name: "digest-bot",
    });
  });

  it("attributes a call to where it started, even when its stream is read elsewhere", async () => {
    const calls = useStub();
    const s = CASES.find((x) => x.name === "anthropic stream") as GoldenCase;
    const llmFetch = wrapFetch(async () => caseResponse(s));
    const response = await job("started-here", () =>
      llmFetch(`https://${s.host}${s.path}`, post(s)),
    );
    await job("read-here", () => drain(response));
    expect(calls[0].job_name).toBe("started-here");
  });

  it("holds a request's calls until it is recorded, then stamps them", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const scope = beginRequestScope("0af7651916cd43dd8448eb211c80319c");
    await runWithScope(scope, async () => {
      await Promise.resolve();
      await drain(await llmFetch(`https://${c.host}${c.path}`, post(c)));
      await waitFor(() => (scope.request as RequestLlm).held.length === 1);
    });
    expect(calls).toHaveLength(0);
    stampRequest(scope.request as RequestLlm, {
      method: "post",
      path: "/summarize",
      appId: "svc",
      environment: "test",
      consumerId: "acme",
      consumerName: "Acme",
      consumerGroup: "pro",
    });
    check(calls[0], {
      attribution: "request",
      method: "POST",
      path: "/summarize",
      consumer_id: "acme",
      consumer_group: "pro",
      trace_id: "0af7651916cd43dd8448eb211c80319c",
      after_response: false,
    });
    // A call that finishes after the request was recorded goes straight out.
    await runWithScope(scope, async () =>
      drain(await llmFetch(`https://${c.host}${c.path}`, post(c))),
    );
    await waitFor(() => calls.length === 2);
    check(calls[1], { attribution: "request", path: "/summarize", after_response: true });
  });

  it("caps a runaway request and sums the rest without losing tokens", () => {
    const calls = useStub();
    const scope = beginRequestScope("");
    const record = (
      input: number,
      extra: Partial<ApiLensLlmCallRecord> = {},
    ): ApiLensLlmCallRecord => ({
      ...baseRecord(),
      usage: { ...baseRecord().usage, input },
      ...extra,
    });
    runWithScope(scope, () => {
      const origin = captureOrigin();
      for (let i = 0; i < MAX_LLM_CALLS_PER_REQUEST; i += 1) {
        dispatch(record(1), origin);
      }
      dispatch(record(10, { provider_cost_usd: 0.5 }), origin);
      dispatch(record(20, { provider_cost_usd: 0.25 }), origin);
      dispatch(
        record(5, { units: 2, unit_kind: "web_search_call", provider_cost_usd: 0.1 }),
        origin,
      );
      dispatch(record(7), origin);
    });
    stampRequest(scope.request as RequestLlm, {
      method: "GET",
      path: "/loop",
      appId: "svc",
      environment: "test",
      consumerId: "",
      consumerName: "",
      consumerGroup: "",
    });
    expect(calls).toHaveLength(MAX_LLM_CALLS_PER_REQUEST + 2);
    const overflow = calls.slice(MAX_LLM_CALLS_PER_REQUEST);
    expect(overflow.every((r) => r.finish_reason === "overflow" && r.path === "/loop")).toBe(true);
    const tokens = overflow.find((r) => !r.unit_kind) as ApiLensLlmCallRecord;
    // 10 + 20 + 7: a call without a gateway cost makes the summed cost unknown.
    expect(tokens.usage.input).toBe(37);
    expect(tokens.provider_cost_usd).toBeNull();
    const searches = overflow.find(
      (r) => r.unit_kind === "web_search_call",
    ) as ApiLensLlmCallRecord;
    expect(searches).toMatchObject({ units: 2, provider_cost_usd: 0.1 });
  });

  it("sends the calls of a request never recorded unattributed, after a while", () => {
    const calls = useStub();
    vi.useFakeTimers();
    try {
      const scope = beginRequestScope("");
      runWithScope(scope, () => dispatch(baseRecord(), captureOrigin()));
      vi.advanceTimersByTime(UNRECORDED_REQUEST_MS - 1);
      expect(calls).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(calls).toHaveLength(1);
      expect(calls[0].attribution).toBe("none");
      // Later calls of it go straight out too.
      runWithScope(scope, () => dispatch(baseRecord(), captureOrigin()));
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends calls outside any request or job unattributed", async () => {
    const calls = useStub();
    const llmFetch = wrapFetch(async () => caseResponse(c));
    await drain(await llmFetch(`https://${c.host}${c.path}`, post(c)));
    await waitFor(() => calls.length === 1);
    expect(calls[0].attribution).toBe("none");
    expect(calls[0].job_name).toBe("");
  });

  it("instrumentLlmCalls is a no-op when the client turns capture off", async () => {
    const kept = useStub();
    const { client, calls } = stubClient();
    (client.config as { captureLlmCalls: boolean }).captureLlmCalls = false;
    instrumentLlmCalls(client);
    const llmFetch = wrapFetch(async () => caseResponse(c));
    await drain(await llmFetch(`https://${c.host}${c.path}`, post(c)));
    await waitFor(() => kept.length === 1);
    expect(calls).toHaveLength(0);
  });
});

function baseRecord(): ApiLensLlmCallRecord {
  return {
    timestamp: new Date().toISOString(),
    environment: "",
    project_slug: "",
    app_id: "",
    trace_id: "",
    span_id: "",
    response_id: "chatcmpl-1",
    attribution: "",
    method: "",
    path: "",
    consumer_id: "",
    consumer_name: "",
    consumer_group: "",
    job_name: "",
    provider: "openai",
    request_model: "gpt-4o",
    response_model: "gpt-4o-2024-08-06",
    operation: "chat",
    service_tier: "",
    usage: {
      input: 0,
      cache_read: 0,
      cache_write_5m: 0,
      cache_write_1h: 0,
      output: 0,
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
    finish_reason: "stop",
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

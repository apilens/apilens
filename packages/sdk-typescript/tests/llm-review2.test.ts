/**
 * Second review round of the LLM capture: fetch polyfill bodies (a clone
 * that stalls, a capped read), a copy whose read fails, the shared
 * registry's version and lazily bound context store, reinstalling the fetch
 * hook, the 404 pause and releasing the recorder on shutdown.
 */
import "../src/node.js";

import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { currentRecorder, setRecorder } from "../src/llm/context.js";
import { installFetchHook, POLYFILL_READ_TIMEOUT_MS, wrapFetch } from "../src/llm/fetch.js";
import { llmRegistry, llmStore } from "../src/llm/registry.js";
import { SyncContextStore } from "../src/runtime.js";
import {
  CASES,
  caseBody,
  caseResponse,
  type GoldenCase,
  resetLlm,
  stubClient,
  useStub,
  waitFor,
} from "./llm-helpers.js";

const KEY = Symbol.for("apilens.llm");
const WRAPPED = Symbol.for("apilens.llm.fetch");
const g = globalThis as unknown as Record<PropertyKey, unknown> & { fetch: typeof fetch };

afterEach(async () => {
  vi.useRealTimers();
  resetLlm();
  await ApiLensClient.shutdown();
});

function post(c: GoldenCase): RequestInit {
  return { method: "POST", body: JSON.stringify(c.request) };
}

/**
 * A node-fetch-like Response: Node stream bodies, and a clone() whose body
 * gets data only when `stall` is false (node-fetch's tee stops at its high
 * water mark while the app has not read the original).
 */
function nodeFetchLike(
  c: GoldenCase,
  stall: boolean,
): { response: Response; clones: PassThrough[] } {
  const clones: PassThrough[] = [];
  const bytes = Buffer.from(caseBody(c));
  const response = {
    status: c.status,
    ok: c.status < 400,
    headers: new Headers({ "content-type": c.content_type }),
    body: new PassThrough(),
    clone() {
      const body = new PassThrough();
      clones.push(body);
      if (!stall) {
        body.end(bytes);
      }
      return { ...response, body };
    },
  };
  return { response: response as unknown as Response, clones };
}

describe("fetch polyfill bodies", () => {
  it("records a call whose clone stalls once the read times out, and lets the clone go", async () => {
    const calls = useStub();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const c = CASES[0];
    const { response, clones } = nodeFetchLike(c, true);
    const llmFetch = wrapFetch(async () => response);
    expect(await llmFetch(`https://${c.host}${c.path}`, post(c))).toBe(response);
    await Promise.resolve();
    expect(calls).toHaveLength(0);
    vi.advanceTimersByTime(POLYFILL_READ_TIMEOUT_MS);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: "ok", usage_estimated: true });
    expect(calls[0].usage.input).toBeGreaterThan(0);
    expect(clones[0].destroyed).toBe(true);
  });

  it("reads a clone that flows, capped, without waiting on the app", async () => {
    const calls = useStub();
    const c = CASES[0];
    const { response } = nodeFetchLike(c, false);
    const llmFetch = wrapFetch(async () => response);
    await llmFetch(`https://${c.host}${c.path}`, post(c));
    await waitFor(() => calls.length === 1);
    expect(calls[0]).toMatchObject({
      status: "ok",
      usage_estimated: false,
      response_id: "chatcmpl-AbC1",
    });
  });

  it("keeps free-form error text out on the polyfill path", async () => {
    const calls = useStub();
    const c: GoldenCase = {
      ...CASES[0],
      status: 400,
      body: { error: { type: "the prompt about Acme was rejected", message: "x" } },
    };
    const { response } = nodeFetchLike(c, false);
    const llmFetch = wrapFetch(async () => response);
    await llmFetch(`https://${c.host}${c.path}`, post(c));
    await waitFor(() => calls.length === 1);
    expect(calls[0]).toMatchObject({ status: "error", error_type: "http_400" });
  });
});

describe("a failed read of the copy", () => {
  it("is recorded as a stream error, not as a call that returned nothing", async () => {
    const calls = useStub();
    const c = CASES[0];
    const head = caseBody(c).slice(0, 20);
    const llmFetch = wrapFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(head);
              controller.error(new TypeError("terminated"));
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c));
    await expect(response.text()).rejects.toThrow();
    await waitFor(() => calls.length === 1);
    expect(calls[0]).toMatchObject({ status: "error", error_type: "stream_error" });
  });
});

describe("the shared registry", () => {
  it("is not reused by a copy that finds another version of it", async () => {
    const saved = g[KEY];
    const savedFetch = g.fetch;
    const plain = (async () => caseResponse(CASES[0])) as typeof fetch;
    try {
      g[KEY] = { version: 999, settings: "not ours" };
      g.fetch = plain;
      vi.resetModules();
      const copy = await import("../src/llm/index.js");
      const debug: unknown[] = [];
      const { client } = stubClient();
      (client.config as { logger?: unknown }).logger = { debug: (m: unknown) => debug.push(m) };
      copy.instrumentLlmCalls(client);
      copy.instrumentLlmCalls(client);
      expect(g.fetch).toBe(plain);
      expect(g[KEY]).toEqual({ version: 999, settings: "not ours" });
      expect(debug).toHaveLength(1);
    } finally {
      g[KEY] = saved;
      g.fetch = savedFetch;
    }
  });

  it("is version 2, and a version 1 registry (no content capture) is not reused", async () => {
    expect(llmRegistry().version).toBe(2);
    const saved = g[KEY];
    const savedFetch = g.fetch;
    const plain = (async () => caseResponse(CASES[0])) as typeof fetch;
    const old = { version: 1, settings: { enabled: false, hosts: {} } };
    try {
      g[KEY] = old;
      g.fetch = plain;
      vi.resetModules();
      const copy = await import("../src/llm/index.js");
      const { client } = stubClient();
      (client.config as { logger?: unknown }).logger = { debug: () => undefined };
      expect(copy.instrumentLlmCalls(client)).toBeUndefined();
      expect(g.fetch).toBe(plain);
      expect(g[KEY]).toBe(old);
      expect(old.settings.enabled).toBe(false);
    } finally {
      g[KEY] = saved;
      g.fetch = savedFetch;
    }
  });

  it("moves to AsyncLocalStorage once a copy can reach it", async () => {
    const registry = llmRegistry();
    const saved = { store: registry.store, async: registry.storeAsync };
    try {
      // What a Hono-first copy without Node's builtins leaves behind.
      registry.store = new SyncContextStore();
      registry.storeAsync = false;
      const store = llmStore();
      expect(store).not.toBeInstanceOf(SyncContextStore);
      const seen = await store.run({ job: "j", conversation: "", agent: "" }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return store.getStore()?.job;
      });
      expect(seen).toBe("j");
    } finally {
      registry.store = saved.store;
      registry.storeAsync = saved.async;
    }
  });
});

describe("reinstalling the fetch hook", () => {
  it("wraps a fetch that replaced ours, and a wrapper around a wrapper records once", async () => {
    const savedFetch = g.fetch;
    try {
      const calls = useStub();
      const plain = (async () => caseResponse(CASES[0])) as typeof fetch;
      g.fetch = plain;
      installFetchHook(false);
      expect(g.fetch).not.toBe(plain);
      expect((g.fetch as unknown as Record<symbol, unknown>)[WRAPPED]).toBe(true);
      // Something else wraps ours, then we are asked to install again.
      const ours = g.fetch;
      g.fetch = ((...args: Parameters<typeof fetch>) => ours(...args)) as typeof fetch;
      installFetchHook(false);
      await (await fetch(`https://${CASES[0].host}${CASES[0].path}`, post(CASES[0]))).text();
      await waitFor(() => calls.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(calls).toHaveLength(1);
    } finally {
      g.fetch = savedFetch;
    }
  });
});

describe("ingest without /v1/llm-calls", () => {
  it("discards calls during the pause without counting them, and logs once per pause", async () => {
    const statuses = [404, 404];
    const logs: string[] = [];
    const client = new ApiLensClient({
      apiKey: "k",
      compress: false,
      flushIntervalMs: 60_000,
      logger: {
        info: (m: unknown) => logs.push(String(m)),
        debug: (m: unknown) => logs.push(String(m)),
      },
      fetchImpl: async () => new Response("{}", { status: statuses.shift() ?? 200 }),
    });
    let now = 1_000_000;
    client.nowFn = () => now;
    const record = () => ({ ...recordBase() });
    client.captureLlmCall(record());
    await client.flushOnce();
    for (let i = 0; i < 5; i += 1) {
      client.captureLlmCall(record());
    }
    expect(client.signalDropCounts().llm_calls).toEqual({ non_retryable: 1 });
    expect(logs.filter((l) => l.includes("does not accept LLM calls"))).toHaveLength(1);
    now += 10 * 60_000;
    client.captureLlmCall(record());
    await client.flushOnce();
    expect(client.llmNotFoundCount).toBe(2);
    expect(logs.filter((l) => l.includes("does not accept LLM calls"))).toHaveLength(2);
  });
});

describe("shutdown", () => {
  it("releases the recorder of the client that shut down", async () => {
    const client = new ApiLensClient({ apiKey: "k", flushIntervalMs: 60_000, logger: {} });
    setRecorder(client, "", "test");
    expect(currentRecorder()?.client).toBe(client);
    await client.handleShutdown({ flush: false });
    expect(currentRecorder()).toBeUndefined();
  });

  it("keeps another client's recorder", async () => {
    const other = stubClient();
    setRecorder(other.client, "", "test");
    const client = new ApiLensClient({ apiKey: "k", flushIntervalMs: 60_000, logger: {} });
    await client.handleShutdown({ flush: false });
    expect(currentRecorder()?.client).toBe(other.client);
  });
});

function recordBase() {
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
    status: "ok" as const,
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

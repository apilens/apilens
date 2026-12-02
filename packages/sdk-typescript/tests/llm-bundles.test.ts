/**
 * Each tsup entry point (root, express, fastify, koa, hono, nestjs) bundles
 * its own copy of the LLM capture. Loaded together they must still capture a
 * call once, and `job()` / `setConversation()` from the root must reach the
 * request an adapter captured. Two module instances of the sources stand in
 * for two bundles.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { CASES, caseResponse, stubClient, waitFor } from "./llm-helpers.js";

const KEY = Symbol.for("apilens.llm");
const g = globalThis as Record<PropertyKey, unknown> & { fetch: typeof fetch };
const realFetch = g.fetch;
const c = CASES[0];
let served = 0;

type Copy = {
  llm: typeof import("../src/llm/index.js");
  context: typeof import("../src/llm/context.js");
};

let first: Copy;
let second: Copy;

beforeAll(async () => {
  delete g[KEY];
  g.fetch = (async () => {
    served += 1;
    return caseResponse(c);
  }) as typeof fetch;
  first = {
    llm: await import("../src/llm/index.js"),
    context: await import("../src/llm/context.js"),
  };
  vi.resetModules();
  second = {
    llm: await import("../src/llm/index.js"),
    context: await import("../src/llm/context.js"),
  };
});

afterAll(() => {
  g.fetch = realFetch;
});

function call(): Promise<string> {
  return fetch(`https://${c.host}${c.path}`, {
    method: "POST",
    body: JSON.stringify(c.request),
  }).then((r) => r.text());
}

describe("two bundled copies of the SDK", () => {
  it("are two module instances", () => {
    expect(second.llm).not.toBe(first.llm);
    expect(second.context.job).not.toBe(first.context.job);
  });

  it("capture a call once, whichever copy was instrumented", async () => {
    const a = stubClient();
    const b = stubClient();
    first.llm.instrumentLlmCalls(a.client);
    second.llm.instrumentLlmCalls(b.client);
    await call();
    await waitFor(() => a.calls.length + b.calls.length >= 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.calls.length + b.calls.length).toBe(1);
    expect(served).toBe(1);
  });

  it("share job(), setConversation() and setAgent() with the copy that captures the request", async () => {
    const a = stubClient();
    second.llm.instrumentLlmCalls(a.client);
    const rec = {
      client: a.client,
      appId: "orders",
      environment: "test",
      injectStreamUsage: false,
    };
    // The adapter's copy runs the request; the app calls the root copy's helpers.
    const scope = second.context.beginRequestScope("", rec);
    await second.context.runWithScope(scope, async () => {
      first.context.setConversation("chat-7");
      first.context.setAgent("helper");
      await first.context.job("inner", () => call());
      await waitFor(() => (scope.request?.held.length ?? 0) === 1);
    });
    second.context.stampRequest(scope.request as never, {
      method: "GET",
      path: "/chat",
      appId: "orders",
      environment: "test",
      consumerId: "",
      consumerName: "",
      consumerGroup: "",
    });
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]).toMatchObject({
      attribution: "request",
      path: "/chat",
      conversation_id: "chat-7",
      agent_name: "helper",
    });
  });

  it("a job() outside a request, from the other copy", async () => {
    const a = stubClient();
    first.llm.instrumentLlmCalls(a.client);
    await second.context.job("nightly", () => call());
    await waitFor(() => a.calls.length === 1);
    expect(a.calls[0]).toMatchObject({ attribution: "job", job_name: "nightly" });
  });
});

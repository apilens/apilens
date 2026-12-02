/**
 * Spec A19: a fault in the capture costs a record, never the app's call.
 * Every parser entry point and the client's queue are made to throw; the
 * app still gets its whole response, unchanged.
 */
import "../src/node.js";

import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

// How often a throwing parser was reached: a case that never reaches one
// would prove nothing.
const reached = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/llm/providers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/llm/providers.js")>();
  const boom = (): never => {
    reached.count += 1;
    throw new Error("parser bug");
  };
  return { ...original, parseBody: boom, feedEvent: boom, errorType: boom };
});

import type { ApiLensClient } from "../src/client.js";
import { setRecorder } from "../src/llm/context.js";
import { wrapFetch } from "../src/llm/fetch.js";
import { instrumentHttpLlm } from "../src/llm/http.js";
import { configureLlm } from "../src/llm/settings.js";
import { CASES, caseBody, caseResponse, resetLlm, useStub, waitFor } from "./llm-helpers.js";

afterEach(() => {
  resetLlm();
  reached.count = 0;
});

describe("faults in the capture never break the app's call", () => {
  it.each(CASES.map((c) => [c.name, c] as const))("fetch: %s", async (_name, c) => {
    useStub();
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const response = await llmFetch(`https://${c.host}${c.path}`, {
      method: "POST",
      body: JSON.stringify(c.request),
    });
    expect(response.status).toBe(c.status);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(caseBody(c));
    // A whole body is parsed from a clone, after the app's read.
    await waitFor(() => reached.count > 0);
  });

  it("http: the app reads the whole response", async () => {
    instrumentHttpLlm();
    const c = CASES.find((x) => x.name === "anthropic stream") ?? CASES[0];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": c.content_type });
        res.end(caseBody(c));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      useStub({ [`127.0.0.1:${port}`]: "anthropic" });
      const body = await new Promise<Buffer>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, path: c.path, method: "POST" },
          (res) => {
            const parts: Buffer[] = [];
            res.on("data", (d: Buffer) => parts.push(d));
            res.on("end", () => resolve(Buffer.concat(parts)));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(c.request));
      });
      expect(new Uint8Array(body)).toEqual(caseBody(c));
      expect(reached.count).toBeGreaterThan(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("a client that throws while queueing does not reach the app", async () => {
    let thrown = 0;
    const throwing = {
      config: { environment: "test", projectSlug: "" },
      captureLlmCall: () => {
        thrown += 1;
        throw new Error("queue bug");
      },
    } as unknown as ApiLensClient;
    setRecorder(throwing, "svc", "test");
    configureLlm({ enabled: true });
    const c = CASES[0];
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const response = await llmFetch(`https://${c.host}${c.path}`, { method: "POST", body: "{}" });
    expect(await response.json()).toEqual(c.body);
    await waitFor(() => thrown === 1);
  });
});

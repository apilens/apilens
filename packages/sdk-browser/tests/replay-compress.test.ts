import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WORKER_SOURCE, WORKER_TIMEOUT_MS, createCompressor, gzip } from "../src/replay-compress";

const TEXT = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ type: 3, timestamp: 1792670340000 + i, data: { source: 1, x: i } })));

async function inflate(blob: Blob | undefined): Promise<string> {
  if (!blob) throw new Error("nothing was compressed");
  return gunzipSync(new Uint8Array(await blob.arrayBuffer())).toString("utf8");
}

type Behaviour = "work" | "throw" | "error" | "silent" | "refuse";

/** A stand-in for `Worker` that runs the SDK's own worker source. */
function fakeWorker(behaviour: Behaviour) {
  const made: FakeWorker[] = [];
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    onerror: ((e: { preventDefault(): void }) => void) | null = null;
    terminated = false;
    posted = 0;
    private scope: { onmessage?: (e: { data: unknown }) => void } = {};
    constructor(public url: string) {
      if (behaviour === "throw") throw new Error("blocked by the policy");
      made.push(this);
      // The source is what a browser would run: load it with the worker's two globals.
      const postMessage = (data: unknown) => {
        if (!this.terminated) this.onmessage?.({ data });
      };
      new Function("self", "postMessage", `var onmessage;${WORKER_SOURCE};self.onmessage=onmessage;`)(this.scope, postMessage);
      if (behaviour === "error") queueMicrotask(() => this.onerror?.({ preventDefault() {} }));
    }
    postMessage(data: unknown) {
      this.posted++;
      if (behaviour === "work") this.scope.onmessage?.({ data });
      if (behaviour === "refuse") queueMicrotask(() => this.onmessage?.({ data: { id: (data as { id: number }).id } }));
    }
    terminate() {
      this.terminated = true;
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  return made;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("replay compression", () => {
  it("compresses on the main thread", async () => {
    expect(await inflate(await gzip(TEXT))).toBe(TEXT);
  });

  it("sends a segment as it is where the browser cannot compress", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    const made = fakeWorker("work");
    expect(await gzip(TEXT)).toBeUndefined();
    expect(await createCompressor(true).gzip(TEXT)).toBeUndefined();
    expect(made).toHaveLength(0);
  });

  it("compresses in one worker, started with the first segment", async () => {
    const made = fakeWorker("work");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const c = createCompressor(true);
    expect(made).toHaveLength(0);
    const [a, b] = await Promise.all([c.gzip(TEXT), c.gzip("[]")]);
    expect(await inflate(a)).toBe(TEXT);
    expect(await inflate(b)).toBe("[]");
    expect(made).toHaveLength(1);
    expect(made[0].url).toMatch(/^blob:/);
    expect(made[0].posted).toBe(2);
    c.close();
    expect(made[0].terminated).toBe(true);
    expect(revoke).toHaveBeenCalledWith(made[0].url);
    // After close the main thread does it.
    expect(await inflate(await c.gzip(TEXT))).toBe(TEXT);
    expect(made).toHaveLength(1);
  });

  it("never starts a worker when told not to", async () => {
    const made = fakeWorker("work");
    expect(await inflate(await createCompressor(false).gzip(TEXT))).toBe(TEXT);
    expect(made).toHaveLength(0);
  });

  it("falls back when the worker cannot be created", async () => {
    const made = fakeWorker("throw");
    const debug = vi.fn();
    const c = createCompressor(true, debug);
    expect(await inflate(await c.gzip(TEXT))).toBe(TEXT);
    expect(await inflate(await c.gzip("[]"))).toBe("[]");
    expect(made).toHaveLength(0);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it("falls back, with the segment it had, when a policy blocks the worker", async () => {
    const made = fakeWorker("error");
    const c = createCompressor(true);
    expect(await inflate(await c.gzip(TEXT))).toBe(TEXT);
    expect(made).toHaveLength(1);
    expect(made[0].terminated).toBe(true);
    // Not tried again.
    expect(await inflate(await c.gzip("[]"))).toBe("[]");
    expect(made).toHaveLength(1);
    expect(made[0].posted).toBe(1);
  });

  it("gives up on a worker that does not answer", async () => {
    vi.useFakeTimers();
    const made = fakeWorker("silent");
    const c = createCompressor(true);
    const first = c.gzip(TEXT);
    const second = c.gzip("[]");
    await vi.advanceTimersByTimeAsync(WORKER_TIMEOUT_MS + 1);
    vi.useRealTimers();
    expect(await inflate(await first)).toBe(TEXT);
    expect(await inflate(await second)).toBe("[]");
    expect(made[0].terminated).toBe(true);
  });

  it("sends the segment as it is when the worker could not compress it", async () => {
    fakeWorker("refuse");
    expect(await createCompressor(true).gzip(TEXT)).toBeUndefined();
  });
});

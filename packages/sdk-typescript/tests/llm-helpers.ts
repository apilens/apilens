/**
 * Shared helpers for the LLM call tests: the golden cases (read from
 * `test/fixtures/llm/cases.json` itself, never a copy), fake provider
 * responses and a stub client. Nothing here talks to a provider.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

import type { ApiLensClient } from "../src/client.js";
import { clearRecentLlmCalls, clearRecorder, setRecorder } from "../src/llm/context.js";
import { configureLlm, resetLlmSettings } from "../src/llm/settings.js";
import type { ApiLensLlmCallRecord } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));

export type GoldenCase = {
  name: string;
  host: string;
  path: string;
  request: Record<string, unknown>;
  status: number;
  content_type: string;
  body?: unknown;
  sse?: string[];
  ndjson?: string[];
  /** Bedrock cases: AWS event stream frames, response headers, and an app that stops reading. */
  eventstream?: Array<{ headers: Record<string, string>; payload: unknown }>;
  response_headers?: Record<string, string>;
  abort?: boolean;
  expect: Record<string, unknown>;
  /** Content cases: the exact `content` sent with content capture on (null: none). */
  expect_content?: unknown;
};

const GOLDEN = JSON.parse(
  readFileSync(join(here, "..", "..", "..", "test", "fixtures", "llm", "cases.json"), "utf8"),
);

export const CASES: GoldenCase[] = GOLDEN.cases;
export const BEDROCK_CASES: GoldenCase[] = GOLDEN.bedrock_cases;
/**
 * Content cases use `{"$repeat": s, "times": n}` (s repeated n times) and
 * `{"$concat": [parts]}` (its parts joined) to keep large strings short in
 * the file; expanded here, recursively, before any case runs.
 */
export function expandFixture(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(expandFixture);
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$repeat === "string" && typeof obj.times === "number") {
      return obj.$repeat.repeat(obj.times);
    }
    if (Array.isArray(obj.$concat)) {
      return obj.$concat.map((part) => String(expandFixture(part))).join("");
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(obj)) {
      out[key] = expandFixture(child);
    }
    return out;
  }
  return value;
}

export const CONTENT_CASES: GoldenCase[] = (GOLDEN.content_cases as unknown[]).map(
  (c) => expandFixture(c) as GoldenCase,
);

const BUCKETS = [
  "input",
  "cache_read",
  "cache_write_5m",
  "cache_write_1h",
  "output",
  "reasoning",
  "audio_in",
  "audio_out",
  "image_in",
] as const;

export function caseBody(c: GoldenCase): Uint8Array {
  if (c.sse) {
    return new TextEncoder().encode(`${c.sse.join("\n\n")}\n\n`);
  }
  if (c.ndjson) {
    return new TextEncoder().encode(`${c.ndjson.join("\n")}\n`);
  }
  if (c.eventstream) {
    const frames = c.eventstream.map((f) => eventFrame(f.headers, f.payload));
    const out = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of frames) {
      out.set(f, at);
      at += f.length;
    }
    return out;
  }
  return new TextEncoder().encode(JSON.stringify(c.body));
}

/** Small chunks, split mid-line, as a network delivers a stream. */
export function chunks(data: Uint8Array, size = 7): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += size) {
    out.push(data.slice(i, i + size));
  }
  return out;
}

/** A live, chunked body (pulled one chunk at a time, never pre-read). */
export function chunkedStream(
  parts: Uint8Array[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (i < parts.length) {
          controller.enqueue(parts[i]);
          i += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        onCancel?.();
      },
    },
    { highWaterMark: 0 },
  );
}

export function caseResponse(c: GoldenCase, headers: Record<string, string> = {}): Response {
  return new Response(chunkedStream(chunks(caseBody(c))), {
    status: c.status,
    headers: { "content-type": c.content_type, ...headers },
  });
}

export function check(record: ApiLensLlmCallRecord, expected: Record<string, unknown>): void {
  for (const [key, want] of Object.entries(expected)) {
    if (key === "usage") {
      for (const bucket of BUCKETS) {
        expect(record.usage[bucket], bucket).toBe((want as Record<string, number>)[bucket] ?? 0);
      }
    } else if (key === "usage_includes") {
      for (const [bucket, exact] of Object.entries(want as Record<string, number>)) {
        expect(record.usage[bucket as (typeof BUCKETS)[number]], bucket).toBe(exact);
      }
    } else if (key === "usage_min") {
      for (const [bucket, low] of Object.entries(want as Record<string, number>)) {
        expect(record.usage[bucket as (typeof BUCKETS)[number]], bucket).toBeGreaterThanOrEqual(
          low,
        );
      }
    } else if (key === "has_ttft") {
      expect(record.ttft_ms !== null, "ttft").toBe(want);
    } else {
      expect(record[key as keyof ApiLensLlmCallRecord], key).toEqual(want);
    }
  }
}

/** A client that only collects LLM calls. */
export function stubClient(): { client: ApiLensClient; calls: ApiLensLlmCallRecord[] } {
  const calls: ApiLensLlmCallRecord[] = [];
  const client = {
    config: {
      environment: "test",
      projectSlug: "",
      appId: "svc",
      captureLlmCalls: true,
      llmHosts: {},
    },
    captureLlmCall: (record: ApiLensLlmCallRecord) => {
      calls.push(record);
    },
  } as unknown as ApiLensClient;
  return { client, calls };
}

/** Route LLM calls to a fresh stub client, with `hosts` as extra LLM hosts. */
export function useStub(
  hosts: Record<string, string> = {},
  injectStreamUsage = false,
  content: Parameters<typeof setRecorder>[4] = {},
): ApiLensLlmCallRecord[] {
  const { client, calls } = stubClient();
  resetLlmSettings();
  clearRecentLlmCalls();
  setRecorder(client, "svc", "test", injectStreamUsage, content);
  configureLlm({ enabled: true, hosts });
  return calls;
}

export function resetLlm(): void {
  resetLlmSettings();
  clearRecentLlmCalls();
  clearRecorder();
}

export async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** An AWS event stream frame (CRCs left zero: the reader does not check them). */
export function eventFrame(headers: Record<string, string>, payload: unknown): Uint8Array {
  const enc = new TextEncoder();
  const headerBytes: number[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = enc.encode(name);
    const v = enc.encode(value);
    headerBytes.push(n.length, ...n, 7, (v.length >> 8) & 0xff, v.length & 0xff, ...v);
  }
  const body = enc.encode(JSON.stringify(payload));
  const total = 12 + headerBytes.length + body.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  out.set(headerBytes, 12);
  out.set(body, 12 + headerBytes.length);
  return out;
}

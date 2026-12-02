/**
 * Opt-in LLM content capture (P8.2): the shared `content_cases` golden
 * cases on `fetch` and on `http`, off by default, the option and its env
 * var, the request's sample decision, the caps and their marker, UTF-8
 * boundaries, base64 markers, body-field rules on tool arguments, faults
 * that cost only `content`, and nothing logged. No provider is called:
 * `fetch` responses are built in memory and `http` ones come from a local
 * server.
 */
import "../src/node.js";

import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ApiLensClient } from "../src/client.js";
import { useApiLens } from "../src/express.js";
import {
  buildContent,
  ContentCapture,
  contentFor,
  MAX_CONTENT_CALL_BYTES,
  MAX_CONTENT_STRING_BYTES,
  mediaMarker,
  redactSecrets,
  SECRET_PATTERN,
  sha256Plain,
  TRUNCATED_MARKER,
  utf8Length,
} from "../src/llm/content.js";
import {
  beginRequestScope,
  captureOrigin,
  dispatch,
  flushUnstamped,
  MAX_HELD_CONTENT_BYTES,
  runWithScope,
  stampRequest,
} from "../src/llm/context.js";
import { wrapFetch } from "../src/llm/fetch.js";
import { instrumentHttpLlm } from "../src/llm/http.js";
import { instrumentLlmCalls } from "../src/llm/index.js";
import { matchTarget, OPENAI_CHAT, type Target } from "../src/llm/providers.js";
import { Redactor } from "../src/sanitize.js";
import type { ApiLensLlmCallRecord, ApiLensLlmMessage } from "../src/types.js";
import {
  CASES,
  CONTENT_CASES,
  caseBody,
  caseResponse,
  chunks,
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
  delete process.env.APILENS_CAPTURE_LLM_CONTENT;
  await ApiLensClient.shutdown();
});

function post(body: unknown): RequestInit {
  return {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  };
}

async function callOnFetch(
  c: GoldenCase,
  content: Parameters<typeof useStub>[2] = { capture: true },
): Promise<ApiLensLlmCallRecord> {
  const calls = useStub({}, false, content);
  const llmFetch = wrapFetch(async () => caseResponse(c));
  const response = await llmFetch(`https://${c.host}${c.path}`, post(c.request));
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(caseBody(c));
  await waitFor(() => calls.length === 1);
  return calls[0];
}

/** A chat completion answering `text`, as OpenAI would. */
function chatCase(request: unknown, answer: string): GoldenCase {
  return {
    ...CASES[0],
    request: request as Record<string, unknown>,
    body: {
      id: "chatcmpl-x",
      model: "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: answer } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    },
  };
}

describe("content golden cases on fetch", () => {
  it("has the shared cases", () => {
    expect(CONTENT_CASES.length).toBeGreaterThanOrEqual(7);
  });

  it.each(CONTENT_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const record = await callOnFetch(c);
    expect(record.content ?? null).toStrictEqual(c.expect_content);
    // What goes on the wire is the same JSON.
    expect(JSON.parse(JSON.stringify(record.content ?? null))).toEqual(c.expect_content);
    if (c.expect) {
      expect(record.provider).toBe(c.expect.provider);
    }
  });
});

describe("content golden cases on http", () => {
  let port = 0;
  beforeAll(async () => {
    const server = http.createServer((req, res) => {
      const c = CONTENT_CASES[Number(req.headers["x-case"])];
      req.resume();
      req.on("end", async () => {
        res.writeHead(c.status, { "content-type": c.content_type });
        for (const part of chunks(caseBody(c), 13)) {
          res.write(part);
          await new Promise((resolve) => setImmediate(resolve));
        }
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it.each(CONTENT_CASES.map((c, i) => [c.name, c, i] as const))("%s", async (_name, c, i) => {
    const provider = matchTarget(c.host, c.path)?.provider as string;
    const calls = useStub({ [`127.0.0.1:${port}`]: provider }, false, { capture: true });
    const body = JSON.stringify(c.request);
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: c.path,
          method: "POST",
          headers: { "content-type": "application/json", "x-case": String(i) },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      // Written in pieces, as a client library may.
      req.write(body.slice(0, 7));
      req.end(body.slice(7));
    });
    await waitFor(() => calls.length === 1);
    expect(calls[0].content ?? null).toStrictEqual(c.expect_content);
  });
});

describe("the option", () => {
  const chat = CONTENT_CASES[0];

  it("is off by default: no content", async () => {
    const record = await callOnFetch(chat, {});
    expect(record).not.toHaveProperty("content");
    expect(record.status).toBe("ok");
  });

  it("is off by default on the client", () => {
    const client = new ApiLensClient({ apiKey: "k", fetchImpl: async () => new Response("{}") });
    expect(client.config.captureLlmContent).toBe(false);
  });

  it("APILENS_CAPTURE_LLM_CONTENT turns it on; an explicit option wins", async () => {
    process.env.APILENS_CAPTURE_LLM_CONTENT = "true";
    const on = new ApiLensClient({ apiKey: "k", fetchImpl: async () => new Response("{}") });
    expect(on.config.captureLlmContent).toBe(true);
    const recorder = instrumentLlmCalls(on);
    expect(recorder?.captureContent).toBe(true);
    expect(recorder?.contentRedactor).toBeInstanceOf(Redactor);
    await ApiLensClient.shutdown();
    const off = new ApiLensClient({
      apiKey: "k",
      captureLlmContent: false,
      fetchImpl: async () => new Response("{}"),
    });
    expect(off.config.captureLlmContent).toBe(false);
    expect(instrumentLlmCalls(off)?.captureContent).toBe(false);
  });

  it("the env var makes a client's calls carry content", async () => {
    process.env.APILENS_CAPTURE_LLM_CONTENT = "1";
    const { client, calls } = stubClient();
    (client.config as { captureLlmContent?: boolean }).captureLlmContent = new ApiLensClient({
      apiKey: "k",
      fetchImpl: async () => new Response("{}"),
    }).config.captureLlmContent;
    resetLlm();
    instrumentLlmCalls(client);
    const llmFetch = wrapFetch(async () => caseResponse(chat));
    await (await llmFetch(`https://${chat.host}${chat.path}`, post(chat.request))).text();
    await waitFor(() => calls.length === 1);
    expect(calls[0].content).toStrictEqual(chat.expect_content);
  });

  it("instrumentLlmCalls takes redactBodyFields", () => {
    const { client } = stubClient();
    (client.config as { captureLlmContent?: boolean }).captureLlmContent = true;
    const recorder = instrumentLlmCalls(client, { redactBodyFields: ["^city$"] });
    expect(recorder?.contentRedactor?.redactBody('{"city":"Paris"}')).toBe('{"city":"[redacted]"}');
  });
});

/** An Express app whose handler makes one LLM call to a local server answering `CASES[0]`. */
async function expressApp(options: Record<string, unknown>): Promise<{
  app: express.Express;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(caseBody(CASES[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const app = express();
  useApiLens(app, {
    apiKey: "k",
    flushIntervalMs: 60_000,
    logger: {},
    captureSpans: false,
    captureLlmContent: true,
    llmHosts: { [`127.0.0.1:${port}`]: "openai" },
    fetchImpl: async () => new Response("{}"),
    ...options,
  });
  app.get("/ask", async (_req, res) => {
    const out = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "o4-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    res.json(await out.json());
  });
  return { app, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe("the request's sample decision", () => {
  it("a sampled-in request's call carries its content", async () => {
    const { app, close } = await expressApp({ sampleRate: 1 });
    try {
      await request(app).get("/ask").expect(200);
      const client = ApiLensClient.getInstance();
      await waitFor(() => client.llmQueue.length === 1);
      expect(client.llmQueue[0].attribution).toBe("request");
      expect(client.llmQueue[0].content?.messages).toEqual([{ role: "user", text: "hi" }]);
    } finally {
      await close();
    }
  });

  it("a sampled-out request's call is sent without its content", async () => {
    const { app, close } = await expressApp({ sampleRate: 0 });
    try {
      await request(app).get("/ask").expect(200);
      const client = ApiLensClient.getInstance();
      await waitFor(() => client.llmQueue.length === 1);
      const record = client.llmQueue[0];
      expect(record).toMatchObject({ attribution: "request", path: "/ask", status: "ok" });
      expect(record.usage.input).toBeGreaterThan(0);
      expect(record).not.toHaveProperty("content");
    } finally {
      await close();
    }
  });

  it("sampleOnResponse narrowing it drops the content too", async () => {
    const { app, close } = await expressApp({ sampleOnResponse: () => false });
    try {
      await request(app).get("/ask").expect(200);
      const client = ApiLensClient.getInstance();
      await waitFor(() => client.llmQueue.length === 1);
      expect(client.llmQueue[0]).not.toHaveProperty("content");
    } finally {
      await close();
    }
  });

  function contentRecord(): ApiLensLlmCallRecord {
    return {
      timestamp: new Date().toISOString(),
      provider: "openai",
      request_model: "m",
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
      content: { messages: [{ role: "user", text: "hi" }], reply: null, truncated: false },
    } as unknown as ApiLensLlmCallRecord;
  }

  const stamp = {
    method: "GET",
    path: "/x",
    appId: "",
    environment: "",
    consumerId: "",
    consumerName: "",
    consumerGroup: "",
  };

  it("held calls and calls after the response follow the stamp", () => {
    const { client, calls } = stubClient();
    const recorder = { client, appId: "svc", environment: "test", injectStreamUsage: false };
    const scope = beginRequestScope("t", recorder);
    runWithScope(scope, () => dispatch(contentRecord(), captureOrigin()));
    stampRequest(scope.request as NonNullable<typeof scope.request>, { ...stamp, sampled: false });
    runWithScope(scope, () => dispatch(contentRecord(), captureOrigin()));
    expect(calls).toHaveLength(2);
    expect(calls[0]).not.toHaveProperty("content");
    expect(calls[1]).not.toHaveProperty("content");
    expect(calls[1].after_response).toBe(true);

    const kept = beginRequestScope("t", recorder);
    runWithScope(kept, () => dispatch(contentRecord(), captureOrigin()));
    stampRequest(kept.request as NonNullable<typeof kept.request>, stamp);
    expect(calls[2].content?.messages).toHaveLength(1);
  });

  it("a request never recorded uses its request-time decision", () => {
    const { client, calls } = stubClient();
    const recorder = { client, appId: "svc", environment: "test", injectStreamUsage: false };
    const scope = beginRequestScope("t", recorder);
    const req = scope.request as NonNullable<typeof scope.request>;
    req.sampled = false;
    runWithScope(scope, () => dispatch(contentRecord(), captureOrigin()));
    flushUnstamped(req);
    expect(calls[0].attribution).toBe("none");
    expect(calls[0]).not.toHaveProperty("content");
  });

  it("a call outside any request keeps its content", () => {
    const calls = useStub({}, false, { capture: true });
    dispatch(contentRecord(), captureOrigin());
    expect(calls[0].content?.messages).toHaveLength(1);
  });
});

/** The v3 secret pattern (contract v3 B2), spelled out here so the test pins it. */
const V3_PATTERN =
  "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|\\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\\bAKIA[0-9A-Z]{16}\\b|\\bAIza[0-9A-Za-z_-]{35}|\\bgh[pousr]_[A-Za-z0-9]{20,}|\\bxox[abprs]-[A-Za-z0-9-]{10,}|\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}";

/**
 * ref_redact.py's `scan`: the regex run on a view where each JSON escape is
 * spaces of the same length, each match's span replaced in the original.
 */
function escapeAwareReference(text: string): string {
  const view = text.replace(/\\(?:[nrtbf]|u[0-9A-Fa-f]{4})/g, (m) => " ".repeat(m.length));
  let out = "";
  let last = 0;
  for (const m of view.matchAll(new RegExp(V3_PATTERN, "g"))) {
    out += `${text.slice(last, m.index)}[redacted]`;
    last = (m.index ?? 0) + m[0].length;
  }
  return out + text.slice(last);
}

function user(text: string): {
  role: "user";
  text: string;
  name: string;
  toolCallId: string;
  toolCalls: [];
} {
  return { role: "user", text, name: "", toolCallId: "", toolCalls: [] };
}

describe("caps", () => {
  it("cuts a string at 64 KB with the marker, flagging the message and the content", async () => {
    const long = "a".repeat(MAX_CONTENT_STRING_BYTES + 10);
    const c = chatCase({ model: "gpt-4o", messages: [{ role: "user", content: long }] }, "ok");
    const record = await callOnFetch(c);
    const message = record.content?.messages[0] as ApiLensLlmMessage;
    expect(message.text).toBe(`${"a".repeat(MAX_CONTENT_STRING_BYTES)}${TRUNCATED_MARKER}`);
    expect(TRUNCATED_MARKER).toBe("…[truncated]");
    expect(message.truncated).toBe(true);
    expect(record.content?.truncated).toBe(true);
    expect(record.content?.reply).toStrictEqual({ role: "assistant", text: "ok" });
  });

  it("spends the 256 KB budget on the reply, the system prompt, then newest to oldest", () => {
    const big = "b".repeat(MAX_CONTENT_STRING_BYTES);
    const reply = { ...user(big), role: "assistant" as const };
    const system = { ...user("sys"), role: "system" as const };
    const messages = [system, user(big), user(big), user(big), user(big), user("late")];
    const content = buildContent(messages, reply, undefined);
    expect(content.reply?.text).toBe(big);
    expect(content.reply?.truncated).toBeUndefined();
    expect(content.messages[0]).toStrictEqual({ role: "system", text: "sys" });
    expect(content.messages[5]).toStrictEqual({ role: "user", text: "late" });
    // Left after the reply, "sys" and "late": 262144 - 65536 - 3 - 4.
    expect(content.messages[4].text).toBe(big);
    expect(content.messages[3].text).toBe(big);
    expect(content.messages[2].text).toBe(`${"b".repeat(65_529)}${TRUNCATED_MARKER}`);
    // The oldest turn gets only the marker; the output keeps the order.
    expect(content.messages[1]).toStrictEqual({
      role: "user",
      text: TRUNCATED_MARKER,
      truncated: true,
    });
    expect(content.truncated).toBe(true);
    expect(MAX_CONTENT_CALL_BYTES).toBe(4 * MAX_CONTENT_STRING_BYTES);
  });

  it("a first message that is not a system prompt is spent on last; empty strings are never cut", () => {
    const messages = [
      user("123456789"),
      user("c".repeat(MAX_CONTENT_STRING_BYTES)),
      user("c".repeat(MAX_CONTENT_STRING_BYTES)),
      user("c".repeat(MAX_CONTENT_STRING_BYTES)),
      user("c".repeat(MAX_CONTENT_STRING_BYTES - 5)),
      user(""),
    ];
    const content = buildContent(messages, null, undefined);
    expect(content.messages[0].text).toBe(`12345${TRUNCATED_MARKER}`);
    expect(content.messages[0].truncated).toBe(true);
    expect(content.messages[5]).toStrictEqual({ role: "user", text: "" });
    expect(content.messages.slice(1, 5).every((m) => m.truncated === undefined)).toBe(true);
  });

  it("caps tool call arguments and flags their message", () => {
    const args = JSON.stringify({ q: "x".repeat(MAX_CONTENT_STRING_BYTES) });
    const m = {
      ...user(""),
      role: "assistant" as const,
      toolCalls: [{ id: "c1", name: "f", arguments: args }],
    };
    const content = buildContent([m as never], null, undefined);
    const call = content.messages[0].tool_calls?.[0];
    expect(call?.arguments.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(utf8Length(call?.arguments.slice(0, -TRUNCATED_MARKER.length) ?? "")).toBe(
      MAX_CONTENT_STRING_BYTES,
    );
    expect(content.messages[0].truncated).toBe(true);
  });

  it("never splits a multi-byte character", () => {
    // 3-byte characters: 65536 is not a multiple of 3, so the cut lands inside one.
    const euro = "€".repeat(30_000);
    const kept = buildContent([user(euro)], null, undefined).messages[0].text;
    const prefix = kept.slice(0, -TRUNCATED_MARKER.length);
    expect(prefix).toBe("€".repeat(Math.floor(MAX_CONTENT_STRING_BYTES / 3)));
    // 4-byte characters (surrogate pairs) are kept whole too.
    const emoji = "\u{1F600}".repeat(20_000);
    const cut = buildContent([user(`x${emoji}`)], null, undefined).messages[0].text;
    const head = cut.slice(0, -TRUNCATED_MARKER.length);
    expect(Buffer.byteLength(head, "utf8")).toBe(
      1 + 4 * Math.floor((MAX_CONTENT_STRING_BYTES - 1) / 4),
    );
    expect(head.endsWith("\u{1F600}")).toBe(true);
    expect(Buffer.from(head, "utf8").toString("utf8")).toBe(head);
  });
});

describe("media markers", () => {
  it("KB = max(1, ceil(floor(len * 3 / 4) / 1024)) and the first 12 hex of the sha256", () => {
    const hash = (s: string) => createHash("sha256").update(s, "ascii").digest("hex").slice(0, 12);
    expect(mediaMarker("image", "")).toBe(`[image 1 KB sha256:${hash("")}]`);
    expect(mediaMarker("image", "AAAA")).toBe(`[image 1 KB sha256:${hash("AAAA")}]`);
    // 1368 chars -> 1026 bytes -> 2 KB; 1364 -> 1023 bytes -> 1 KB; 1366 -> 1024 -> 1 KB.
    expect(mediaMarker("audio", "A".repeat(1368))).toBe(
      `[audio 2 KB sha256:${hash("A".repeat(1368))}]`,
    );
    expect(mediaMarker("file", "A".repeat(1364))).toMatch(/^\[file 1 KB sha256:[0-9a-f]{12}\]$/);
    expect(mediaMarker("file", "A".repeat(1366))).toMatch(/^\[file 1 KB /);
    expect(mediaMarker("file", "A".repeat(1367))).toMatch(/^\[file 2 KB /);
  });

  it("the plain sha256 (runtimes without node:crypto) matches node's", () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 4097]) {
      const data = new Uint8Array(size).map((_, i) => (i * 31 + 7) & 0xff);
      expect(sha256Plain(data), String(size)).toBe(createHash("sha256").update(data).digest("hex"));
    }
  });

  it("a remote image is [image] (its URL may carry a signed token)", async () => {
    const c = chatCase(
      {
        model: "gpt-4o",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: { url: "https://cdn.example/x.png?sig=abc" } },
            ],
          },
        ],
      },
      "a cat",
    );
    const record = await callOnFetch(c);
    expect(record.content?.messages).toStrictEqual([{ role: "user", text: "look\n[image]" }]);
    expect(JSON.stringify(record.content)).not.toContain("sig=abc");
  });
});

describe("redaction", () => {
  it("emails and API keys", () => {
    expect(
      redactSecrets(
        "mail a.b+c@x.co, key sk-proj-ABCDEFGHIJKLMNOP12, AKIA" + "ABCDEFGHIJKLMNOP, ghp_abcdefghijklmnopqrstuv, xoxb-1234567890-ab, eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl",
      ),
    ).toBe("mail [redacted], key [redacted], [redacted], [redacted], [redacted], [redacted]");
    expect(redactSecrets("sk-short and task-abcdefghijklmnopqrst")).toBe(
      "sk-short and task-abcdefghijklmnopqrst",
    );
  });

  it("is exactly the contract's regex, run on the escape view (contract v3 B1, B2)", () => {
    expect(SECRET_PATTERN).toBe(V3_PATTERN);
    const refScan = (text: string) => escapeAwareReference(text);
    const alphabet = [
      "\\n",
      "\\t",
      "\\u000a",
      "\\u00",
      "\\\\",
      "\\x",
      "\\",
      "sk_live_",
      "rk_test_",
      "pk_",
      "AIza",
      "AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "a",
      "Z",
      "0",
      ".",
      "-",
      "_",
      "%",
      "+",
      "@",
      " ",
      "/",
      "é",
      "sk-",
      "pk-",
      "AKIA",
      "ghp_",
      "xoxb-",
      "eyJ",
      "co",
      "x.io",
      "AAAAAAAAAAAAAAAA",
      "abcdefghij",
      "eyJabcdefgh",
      ".",
      "-",
    ];
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let i = 0; i < 20_000; i += 1) {
      let text = "";
      const parts = 1 + rand(14);
      for (let j = 0; j < parts; j += 1) {
        text += alphabet[rand(alphabet.length)];
      }
      expect(redactSecrets(text), JSON.stringify(text)).toBe(refScan(text));
    }
    for (const text of [
      "a@b.co",
      "x a@b.c.de9 y",
      "a@b.c",
      "a@@b.com",
      "first.last+tag@sub.example.co.uk, then sk-abcdefghijklmnopqrstuvwxyz",
      "sk-abcdefghijklmnopqr@example.com",
      "foo@bar.com@baz.org",
      "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl@x.io",
      "AKIA" + "ABCDEFGHIJKLMNOP@x.io AKIA" + "ABCDEFGHIJKLMNOPQ",
      "a.b@c.d.e.fg.h",
      "-a@b.cc",
      "x eyJabcdefgh.abcdefgh.abcdefgh y",
      "_eyJabcdefgh.abcdefgh.abcdefgh",
      "-eyJabcdefgh.abcdefgh.abcdefg",
      "eyJ-eyJabcdefgh.abcdefgh.abcdefgh.eyJabcdefgh.abcdefgh.abcdefgh",
      "-eyJ-eyJabcdefgh.abcdefg.abcdefgh -eyJabcdefgh..abcdefgh",
      "a@b.cc.eyJabcdefgh.abcdefgh.abcdefgh",
      String.raw`done\nsk-proj-abcdefghijklmnop1234`,
      String.raw`a\u000Ajane@example.com\tb`,
      String.raw`x\\nsk-proj-abcdefghijklmnop1234`,
      String.raw`\u00zzsk-proj-abcdefghijklmnop1234`,
      "sk_live_abcdefghij1234 rk_test_ZYXWVUTSRQ9876 pk_live_short",
      "AIzaSyA" + "1234567890abcdefghijklmnopqrstuvXYZ xAIzaSyA" + "1234567890abcdefghijklmnopqrstuv",
    ]) {
      expect(redactSecrets(text), text).toBe(refScan(text));
    }
  });

  it("takes linear time on long runs the regex backtracks on", () => {
    const started = performance.now();
    for (const text of [
      "a".repeat(2_000_000),
      `${"a".repeat(2_000_000)}@`,
      `${"a".repeat(1_000_000)}@${"b".repeat(1_000_000)}`,
      `x@${"b.".repeat(500_000)}`,
      "-eyJ".repeat(500_000),
      `${"-eyJ".repeat(250_000)}.${"abcdefghij".repeat(10)}.x`,
      "sk-abc ".repeat(300_000),
    ]) {
      expect(redactSecrets(text).length).toBeGreaterThan(0);
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("the app's body-field patterns apply to tool arguments and results", async () => {
    const c = CONTENT_CASES.find((k) => k.host === "api.anthropic.com") as GoldenCase;
    const record = await callOnFetch(c, {
      capture: true,
      redactor: new Redactor({ bodyFields: ["^city$"] }),
    });
    const assistant = record.content?.messages.find((m) => m.role === "assistant");
    expect(assistant?.tool_calls?.[0].arguments).toBe('{"city":"[redacted]"}');
    // Plain-text tool results are left to the regex.
    expect(record.content?.messages.find((m) => m.role === "tool")?.text).toBe("18C and sunny");
  });
});

describe("JSON text (amendment A1)", () => {
  it("finds a key right after a JSON escape in any message's text", () => {
    const text = String.raw`{"a":"x\nsk-proj-abcdefghijklmnop1234","b":["y\u000aAKIA${""}ABCDEFGHIJKLMNOP"]}`;
    const content = buildContent([user(text)], null, undefined);
    expect(content.messages[0].text).toBe(String.raw`{"a":"x\n[redacted]","b":["y\n[redacted]"]}`);
  });

  it("walks a JSON string text too; an unchanged one stays byte for byte", () => {
    const quoted = String.raw`"line\tghp_abcdefghijklmnopqrstuvwx1234"`;
    expect(buildContent([user(quoted)], null, undefined).messages[0].text).toBe(
      String.raw`"line\t[redacted]"`,
    );
    const spaced = '{ "a" : "no secret" }';
    expect(buildContent([user(spaced)], null, undefined).messages[0].text).toBe(spaced);
  });

  it("applies the body-field rules to tool texts and arguments only", () => {
    const json = '{"password":"hunter2","note":"ok"}';
    const tool = { ...user(json), role: "tool" as const };
    const content = buildContent([user(json), tool], null, undefined);
    expect(content.messages[0].text).toBe(json);
    expect(content.messages[1].text).toBe('{"password":"[redacted]","note":"ok"}');
  });

  it("v3 B1: a literal JSON escape in plain text is a word boundary", () => {
    const text = String.raw`log: done\nsk-proj-abcdefghijklmnop1234 and\u000Ajane@example.com`;
    expect(buildContent([user(text)], null, undefined).messages[0].text).toBe(
      String.raw`log: done\n[redacted] and\u000A[redacted]`,
    );
  });

  it("v3 B1: text that is not valid JSON still gets the escape-aware scan", () => {
    const text = String.raw`{"log":"x\tghp_abcdefghijklmnopqrstuvwx1234",}`;
    const tool = { ...user(text), role: "tool" as const };
    expect(buildContent([tool], null, undefined).messages[0].text).toBe(
      String.raw`{"log":"x\t[redacted]",}`,
    );
  });

  it("v3 B2: Stripe and Google API keys", () => {
    expect(redactSecrets("a sk_live_abcdefghij1234 b rk_test_ZYXWVUTSRQ9876 c")).toBe(
      "a [redacted] b [redacted] c",
    );
    expect(redactSecrets("k=AIzaSyA1234567890abcdefghijklmnopqrstuv!")).toBe("k=[redacted]!");
    expect(redactSecrets("pk_live_short sk_prod_abcdefghijkl")).toBe(
      "pk_live_short sk_prod_abcdefghijkl",
    );
  });

  it("v3 B3: object keys are scanned; the body-field rule reads the original key", () => {
    const args = '{"jane@example.com":{"role":"admin"},"password":"x","ok":1}';
    const m = { ...user(""), role: "assistant" as const };
    const content = buildContent(
      [{ ...m, toolCalls: [{ id: "c", name: "f", arguments: args }] } as never],
      null,
      undefined,
    );
    expect(content.messages[0].tool_calls?.[0].arguments).toBe(
      '{"[redacted]":{"role":"admin"},"password":"[redacted]","ok":1}',
    );
  });

  it("v3 B3: JSON inside a string value is walked, up to depth 3", () => {
    const inner = JSON.stringify({ token: "abc", note: "y\nsk-proj-abcdefghijklmnop1234" });
    const tool = { ...user(JSON.stringify({ content: [{ text: inner }] })), role: "tool" as const };
    const out = buildContent([tool], null, undefined).messages[0].text;
    expect(JSON.parse(JSON.parse(out).content[0].text)).toEqual({
      token: "[redacted]",
      note: "y\n[redacted]",
    });
    // Depth 1 -> 2 -> 3: the third level is scanned as a string, not parsed.
    const level3 = JSON.stringify({ note: "z\nsk-proj-abcdefghijklmnop1234" });
    const deep = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ c: level3 }) }) });
    const scanned = buildContent([user(deep)], null, undefined).messages[0].text;
    const c = JSON.parse(JSON.parse(JSON.parse(scanned).a).b).c;
    expect(c).toBe(String.raw`{"note":"z\n[redacted]"}`);
  });

  it("v3 B3: an unchanged nested JSON string keeps its bytes", () => {
    const text = JSON.stringify({ a: '{ "b" : 1 }', c: "sk-proj-abcdefghijklmnop1234" });
    expect(buildContent([user(text)], null, undefined).messages[0].text).toBe(
      '{"a":"{ \\"b\\" : 1 }","c":"[redacted]"}',
    );
  });

  it("v3 B3: a top-level JSON string holding JSON is walked too", () => {
    const text = JSON.stringify(JSON.stringify({ password: "x", mail: "a@b.co" }));
    const tool = { ...user(text), role: "tool" as const };
    expect(buildContent([tool], null, undefined).messages[0].text).toBe(
      JSON.stringify(JSON.stringify({ password: "[redacted]", mail: "[redacted]" })),
    );
  });

  it("re-serialises control characters as JSON does", () => {
    const text = String.raw`{"k":"a\u0001b\u001Fc\r\b\f\"\\ sk-proj-abcdefghijklmnop1234 é"}`;
    expect(buildContent([user(text)], null, undefined).messages[0].text).toBe(
      String.raw`{"k":"a\u0001b\u001fc\r\b\f\"\\ [redacted] é"}`,
    );
  });
});

describe("sampled-out requests and held content (amendment A4, A5)", () => {
  const stamp = {
    method: "GET",
    path: "/x",
    appId: "",
    environment: "",
    consumerId: "",
    consumerName: "",
    consumerGroup: "",
  };

  function heldRecord(text: string): ApiLensLlmCallRecord {
    return {
      timestamp: new Date().toISOString(),
      provider: "openai",
      request_model: "m",
      operation: "chat",
      usage: { input: 1, output: 1 },
      content: { messages: [{ role: "user", text }], reply: null, truncated: false },
    } as unknown as ApiLensLlmCallRecord;
  }

  it("a call started in a request sampled out builds no content, even if the request is kept later", async () => {
    useStub({}, false, { capture: true });
    const { client, calls } = stubClient();
    const recorder = {
      client,
      appId: "svc",
      environment: "test",
      injectStreamUsage: false,
      captureContent: true,
    };
    const scope = beginRequestScope("t", recorder);
    const req = scope.request as NonNullable<typeof scope.request>;
    req.sampled = false;
    const target = matchTarget("api.openai.com", "/v1/chat/completions") as Target;
    expect(runWithScope(scope, () => contentFor(target))).toBeUndefined();
    const c = CONTENT_CASES[0];
    const llmFetch = wrapFetch(async () => caseResponse(c));
    await runWithScope(scope, async () => {
      await (await llmFetch(`https://${c.host}${c.path}`, post(c.request))).text();
    });
    await waitFor(() => req.count === 1);
    // An error flips the request to kept: the content does not come back.
    stampRequest(req, { ...stamp, sampled: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("content");
    expect(calls[0].response_id).toBe("chatcmpl-C1");
  });

  it("releases the raw request bytes once they are parsed", () => {
    const capture = new ContentCapture(OPENAI_CHAT, undefined);
    capture.setRequest(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
    expect(capture.holdsRawRequest).toBe(true);
    capture.prepare();
    expect(capture.holdsRawRequest).toBe(false);
    expect(
      capture.build(false, { choices: [{ index: 0, message: { content: "yo" } }] }),
    ).toStrictEqual({
      messages: [{ role: "user", text: "hi" }],
      reply: { role: "assistant", text: "yo" },
      truncated: false,
    });
  });

  it("a request holds at most 1 MiB of content; later calls lose theirs, counted as a drop", () => {
    const drops: unknown[] = [];
    const { client, calls } = stubClient();
    (client as unknown as { reportDrop: unknown }).reportDrop = (...a: unknown[]) => drops.push(a);
    const recorder = { client, appId: "svc", environment: "test", injectStreamUsage: false };
    const scope = beginRequestScope("t", recorder);
    for (let i = 0; i < 7; i += 1) {
      runWithScope(scope, () => dispatch(heldRecord("z".repeat(200_000)), captureOrigin()));
    }
    expect(MAX_HELD_CONTENT_BYTES).toBe(1024 * 1024);
    stampRequest(scope.request as NonNullable<typeof scope.request>, stamp);
    expect(calls).toHaveLength(7);
    expect(calls.filter((c) => c.content !== undefined)).toHaveLength(5);
    expect(calls[5]).not.toHaveProperty("content");
    expect(drops).toEqual([
      ["llm_calls", "llm_content_overflow", 1],
      ["llm_calls", "llm_content_overflow", 1],
    ]);
  });

  it("the client counts llm_content_overflow, outside droppedCount (the record is sent)", () => {
    const client = new ApiLensClient({ apiKey: "k", fetchImpl: async () => new Response("{}") });
    client.reportDrop("llm_calls", "llm_content_overflow", 2);
    expect(client.dropCounts().llm_content_overflow).toBe(2);
    expect(client.droppedCount).toBe(0);
    expect(client.signalDropCounts().llm_calls).toEqual({ llm_content_overflow: 2 });
  });

  it("a sampled-in request never recorded flushes its calls with content (A5)", () => {
    const { client, calls } = stubClient();
    const recorder = { client, appId: "svc", environment: "test", injectStreamUsage: false };
    const scope = beginRequestScope("t", recorder);
    runWithScope(scope, () => dispatch(heldRecord("hi"), captureOrigin()));
    flushUnstamped(scope.request as NonNullable<typeof scope.request>);
    expect(calls[0].attribution).toBe("none");
    expect(calls[0].content?.messages).toHaveLength(1);
  });
});

describe("faults", () => {
  it("a failure inside content capture drops only the content", async () => {
    const throwing = {
      get bodyFields(): RegExp {
        throw new Error("boom");
      },
    } as unknown as Redactor;
    const c = CONTENT_CASES[0];
    const record = await callOnFetch(c, { capture: true, redactor: throwing });
    expect(record).not.toHaveProperty("content");
    expect(record.status).toBe("ok");
    expect(record.response_id).toBe("chatcmpl-C1");
    expect(record.usage.input).toBe(90);
  });

  it("an unreadable request body drops only the content", async () => {
    const c = CONTENT_CASES[0];
    const calls = useStub({}, false, { capture: true });
    const llmFetch = wrapFetch(async () => caseResponse(c));
    await (await llmFetch(`https://${c.host}${c.path}`, post("{not json"))).text();
    await waitFor(() => calls.length === 1);
    expect(calls[0]).not.toHaveProperty("content");
    expect(calls[0].response_id).toBe("chatcmpl-C1");
  });

  it("a stream cut by the app keeps the prompt and the partial reply", async () => {
    const c = CONTENT_CASES.find((k) => k.sse) as GoldenCase;
    const calls = useStub({}, false, { capture: true });
    const llmFetch = wrapFetch(async () => caseResponse(c));
    const response = await llmFetch(`https://${c.host}${c.path}`, post(c.request));
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel();
    await waitFor(() => calls.length === 1);
    expect(calls[0].content?.messages).toStrictEqual([
      { role: "user", text: "Say hello, then check the time" },
    ]);
  });
});

describe("nothing is logged", () => {
  it("no prompt or reply reaches the console or the SDK logger", async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    const logged: unknown[] = [];
    try {
      for (const c of CONTENT_CASES) {
        const { client, calls } = stubClient();
        (client.config as unknown as { logger: unknown }).logger = {
          debug: (...a: unknown[]) => logged.push(a),
          info: (...a: unknown[]) => logged.push(a),
          warn: (...a: unknown[]) => logged.push(a),
          error: (...a: unknown[]) => logged.push(a),
        };
        (client.config as { captureLlmContent?: boolean }).captureLlmContent = true;
        resetLlm();
        instrumentLlmCalls(client);
        const llmFetch = wrapFetch(async () => caseResponse(c));
        await (await llmFetch(`https://${c.host}${c.path}`, post(c.request))).text();
        await waitFor(() => calls.length === 1);
      }
      expect(logged).toEqual([]);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});

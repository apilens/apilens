#!/usr/bin/env node
// Feeds a demo project with recorded AI traffic (plan P9.5): request rows on
// POST /v1/requests and the LLM calls those requests made on POST
// /v1/llm-calls, so the AI view, the request drawer and the Consumers page
// show tokens and spend without any provider key. Nothing here calls a
// provider; every call is made up from a fixed script and a seeded random
// generator, so the same seed and the same "now" give the same batches.
//
//   APILENS_API_KEY=... node examples/ai-demo/feed.mjs
//   node examples/ai-demo/feed.mjs --dry-run            # print the batches, send nothing
//   node examples/ai-demo/feed.mjs --seed 7 --hours 6
//
// Environment:
//   APILENS_INGEST_URL   ingest edge base URL (default http://localhost:8080; a trailing /v1 is fine)
//   APILENS_API_KEY      project API key that may create apps (required unless --dry-run)
//   APILENS_APP          app name the rows are sent as (default ai-demo; created on first use)
//   APILENS_ENVIRONMENT  environment name (default demo)

import { pathToFileURL } from "node:url";

/** Records per POST; the edge's max_records_per_request is larger. */
export const CHUNK = 100;

/** The custom model no price catalog knows, to show "unpriced" and "Set price". */
export const UNPRICED = { provider: "selfhosted", model: "acme-llm-7b" };

/** mulberry32: a small seeded generator, so a seed always gives the same data. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CONSUMERS = [
  { id: "acme-corp", name: "Acme Corp", group: "enterprise" },
  { id: "globex", name: "Globex", group: "enterprise" },
  { id: "initech", name: "Initech", group: "startup" },
  { id: "umbrella", name: "Umbrella Labs", group: "startup" },
  { id: "hooli", name: "Hooli", group: "free" },
];

/**
 * Builds the demo batches. `now` is a Date; every timestamp falls in the
 * `hours` before it (the edge refuses LLM calls older than 7 days).
 */
export function buildBatches({ seed = 1, now = new Date(), hours = 6, app = "ai-demo", environment = "demo" } = {}) {
  const rand = rng(seed);
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
  const span = hours * 3600_000;
  const end = now.getTime() - 60_000; // a minute back, so nothing lands in the future
  const iso = (ms) => new Date(ms).toISOString();

  const requests = [];
  const calls = [];

  /** One request row, and the context its calls copy. */
  const request = (method, path, consumer, at, responseTimeMs, status = 200) => {
    const r = {
      app_id: app,
      environment,
      timestamp: iso(at),
      method,
      path,
      raw_path: path,
      status_code: status,
      response_time_ms: responseTimeMs,
      request_size: int(200, 4000),
      response_size: int(500, 20000),
      consumer_id: consumer?.id ?? "",
      consumer_name: consumer?.name ?? "",
      consumer_group: consumer?.group ?? "",
      trace_id: hex(32),
      span_id: hex(16),
      sampled: true,
    };
    requests.push(r);
    return r;
  };

  /** One LLM call of request `r` (or of a job when `r` is null), starting `offsetMs` into it. */
  const call = (r, offsetMs, fields) => {
    const c = {
      app_id: app,
      environment,
      timestamp: iso((r ? Date.parse(r.timestamp) : fields.at) + offsetMs),
      trace_id: r ? r.trace_id : hex(32),
      span_id: hex(16),
      response_id: `resp_${hex(24)}`,
      attribution: r ? "request" : "job",
      method: r?.method ?? "",
      path: r?.path ?? "",
      consumer_id: r?.consumer_id ?? "",
      consumer_name: r?.consumer_name ?? "",
      consumer_group: r?.consumer_group ?? "",
      operation: "chat",
      status: "ok",
      attempt: 1,
      streaming: false,
      usage_estimated: false,
      duration_ms: 800,
      ttft_ms: null,
      tool_calls: [],
      capture_layer: "L1",
      sdk: "ai-demo",
      ...fields,
      usage: { input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0, reasoning: 0, audio_in: 0, audio_out: 0, image_in: 0, ...fields.usage },
    };
    delete c.at;
    calls.push(c);
    return c;
  };

  // Everyday traffic: each endpoint with its usual models.
  const everyday = 60;
  for (let i = 0; i < everyday; i++) {
    const at = end - span + Math.floor((span * (i + rand())) / everyday);
    const consumer = pick(CONSUMERS);
    switch (i % 4) {
      case 0: {
        // POST /summarize: Claude with a cached system prompt.
        const r = request("POST", "/summarize", consumer, at, int(2500, 6000));
        call(r, 40, {
          provider: "anthropic",
          request_model: "claude-sonnet-4-5",
          response_model: "claude-sonnet-4-5-20250929",
          usage: { input: int(800, 3000), cache_read: 4096, cache_write_5m: i % 8 === 0 ? 4096 : 0, output: int(200, 700) },
          finish_reason: "end_turn",
          duration_ms: r.response_time_ms - 120,
        });
        break;
      }
      case 1: {
        // POST /chat: streamed GPT-4o.
        const r = request("POST", "/chat", consumer, at, int(1500, 5000));
        call(r, 25, {
          provider: "openai",
          request_model: "gpt-4o",
          response_model: "gpt-4o-2024-08-06",
          usage: { input: int(300, 2500), output: int(100, 900) },
          streaming: true,
          ttft_ms: int(250, 900),
          finish_reason: "stop",
          duration_ms: r.response_time_ms - 60,
        });
        break;
      }
      case 2: {
        // POST /search: an embedding, then a small model reranks.
        const r = request("POST", "/search", consumer, at, int(600, 1800));
        call(r, 10, {
          provider: "openai",
          request_model: "text-embedding-3-small",
          response_model: "text-embedding-3-small",
          operation: "embeddings",
          usage: { input: int(20, 200) },
          duration_ms: int(60, 180),
        });
        call(r, 250, {
          provider: "openai",
          request_model: "gpt-4o-mini",
          response_model: "gpt-4o-mini-2024-07-18",
          usage: { input: int(1500, 4000), output: int(40, 200) },
          finish_reason: "stop",
          duration_ms: r.response_time_ms - 300,
        });
        break;
      }
      default: {
        // GET /recommendations: Gemini, or Claude Haiku on Bedrock.
        const r = request("GET", "/recommendations", consumer, at, int(700, 2500));
        const bedrock = i % 8 === 3;
        call(r, 30, {
          provider: bedrock ? "bedrock" : "gemini",
          request_model: bedrock ? "anthropic.claude-3-5-haiku-20241022-v1:0" : "gemini-2.5-flash",
          response_model: bedrock ? "anthropic.claude-3-5-haiku-20241022-v1:0" : "gemini-2.5-flash",
          usage: { input: int(400, 1800), output: int(80, 400), reasoning: bedrock ? 0 : int(0, 300) },
          finish_reason: bedrock ? "end_turn" : "stop",
          duration_ms: r.response_time_ms - 80,
        });
      }
    }
  }

  // An agent loop: one request, twelve calls with tools, the context growing each turn.
  {
    const at = end - Math.floor(span / 3);
    const r = request("POST", "/agent/run", CONSUMERS[0], at, 48_000);
    const conversation = `conv_${hex(12)}`;
    const tools = ["search_docs", "read_file", "run_sql", "search_docs", "fetch_url", "run_sql", "read_file", "summarize", "run_sql", "fetch_url", "search_docs", ""];
    let offset = 100;
    for (let turn = 0; turn < 12; turn++) {
      const duration = int(1800, 3600);
      const tool = tools[turn];
      call(r, offset, {
        provider: "anthropic",
        request_model: "claude-sonnet-4-5",
        response_model: "claude-sonnet-4-5-20250929",
        usage: { input: 1200 + turn * 1800, cache_read: turn > 0 ? 3000 : 0, cache_write_5m: turn === 0 ? 3000 : 0, output: int(150, 500) },
        finish_reason: tool ? "tool_use" : "end_turn",
        tool_calls: tool ? [tool] : [],
        agent_name: "research-agent",
        conversation_id: conversation,
        duration_ms: duration,
      });
      offset += duration + 150;
    }
  }

  // A rate-limited call, retried once with success.
  {
    const at = end - Math.floor(span / 2);
    const r = request("POST", "/chat", CONSUMERS[2], at, 4200);
    call(r, 20, {
      provider: "openai",
      request_model: "gpt-4o",
      response_model: "",
      response_id: "",
      status: "error",
      error_type: "rate_limit_error",
      usage: {},
      duration_ms: 180,
    });
    call(r, 1200, {
      provider: "openai",
      request_model: "gpt-4o",
      response_model: "gpt-4o-2024-08-06",
      attempt: 2,
      usage: { input: 900, output: 350 },
      streaming: true,
      ttft_ms: 610,
      finish_reason: "stop",
      duration_ms: 2900,
    });
  }

  // A stream the provider sent no usage for: tokens estimated from the text.
  {
    const r = request("POST", "/chat", CONSUMERS[3], end - Math.floor(span / 5), 3100);
    call(r, 30, {
      provider: "openai",
      request_model: "gpt-4o-mini",
      response_model: "gpt-4o-mini-2024-07-18",
      usage: { input: 640, output: 410 },
      streaming: true,
      ttft_ms: 380,
      usage_estimated: true,
      finish_reason: "stop",
      duration_ms: 3000,
    });
  }

  // Through a gateway that reports its own cost (OpenRouter).
  {
    const r = request("POST", "/summarize", CONSUMERS[1], end - Math.floor(span / 4), 2600);
    call(r, 30, {
      provider: "openrouter",
      request_model: "openai/gpt-4o-mini",
      response_model: "openai/gpt-4o-mini",
      usage: { input: 2100, output: 300 },
      provider_cost_usd: 0.000495,
      finish_reason: "stop",
      duration_ms: 2400,
    });
  }

  // A self-hosted model no catalog prices: shows as unpriced until a price is set.
  for (let i = 0; i < 6; i++) {
    const r = request("POST", "/classify", pick(CONSUMERS), end - span + Math.floor((span * (i + 0.5)) / 6), int(300, 900));
    call(r, 15, {
      provider: UNPRICED.provider,
      request_model: UNPRICED.model,
      response_model: UNPRICED.model,
      usage: { input: int(200, 800), output: int(5, 30) },
      finish_reason: "stop",
      duration_ms: r.response_time_ms - 40,
    });
  }

  // A nightly job, outside any request.
  call(null, 0, {
    at: end - span + 5 * 60_000,
    job_name: "nightly_digest",
    provider: "openai",
    request_model: "gpt-4o",
    response_model: "gpt-4o-2024-08-06",
    service_tier: "batch",
    usage: { input: 18_000, output: 2_400 },
    finish_reason: "stop",
    duration_ms: 14_000,
  });

  return { requests, llm_calls: calls };
}

/** The edge's base URL with /v1, whether or not the setting ends in it. */
export function v1Base(url) {
  const base = (url || "http://localhost:8080").replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

function chunks(xs, n) {
  const out = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

async function post(url, key, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}: ${text.slice(0, 500)}`);
  return text;
}

function parseArgs(argv) {
  const args = { dryRun: false, seed: 1, hours: 6 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--seed") args.seed = Number(argv[++i]);
    else if (a === "--hours") args.hours = Number(argv[++i]);
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(args.seed)) throw new Error("--seed takes an integer");
  if (!(args.hours > 0 && args.hours <= 72)) throw new Error("--hours takes a number from 1 to 72");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node examples/ai-demo/feed.mjs [--dry-run] [--seed N] [--hours H]");
    return;
  }
  const batches = buildBatches({
    seed: args.seed,
    hours: args.hours,
    app: process.env.APILENS_APP || "ai-demo",
    environment: process.env.APILENS_ENVIRONMENT || "demo",
  });
  if (args.dryRun) {
    console.log(JSON.stringify(batches, null, 2));
    return;
  }
  const key = process.env.APILENS_API_KEY;
  if (!key) throw new Error("set APILENS_API_KEY (or use --dry-run)");
  const base = v1Base(process.env.APILENS_INGEST_URL);
  // Requests first, so a call's request is there when its drawer opens.
  for (const part of chunks(batches.requests, CHUNK)) await post(`${base}/requests`, key, { requests: part });
  for (const part of chunks(batches.llm_calls, CHUNK)) await post(`${base}/llm-calls`, key, { llm_calls: part });
  console.log(`sent ${batches.requests.length} requests and ${batches.llm_calls.length} LLM calls to ${base}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

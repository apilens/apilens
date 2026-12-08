# API Lens — JavaScript / TypeScript SDK

[![npm version](https://img.shields.io/npm/v/apilens-js-sdk.svg)](https://www.npmjs.com/package/apilens-js-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Drop-in observability for Node.js and edge HTTP services. Add one middleware
and API Lens captures every request — endpoint, latency, status, payloads —
attributes it to the consumer who made it, and stitches it into a distributed
trace, then streams it to your dashboard from background timers that never
block your request path.

```js
import express from "express";
import { useApiLens } from "apilens-js-sdk/express";

const app = express();
useApiLens(app, { apiKey: "apilens_xxx", appId: "orders-api" });
```

That is the whole setup. No agent, no sidecar, no code changes to your handlers.

---

## Table of contents

- [Install](#install)
- [The two values you need](#the-two-values-you-need)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Endpoint grouping (path templating)](#endpoint-grouping-path-templating)
- [Framework integrations](#framework-integrations)
  - [Express](#express) · [Fastify](#fastify) · [NestJS](#nestjs) · [Koa](#koa) · [Hono](#hono-node-bun-deno-cloudflare-workers-vercel-edge)
- [Consumer attribution](#consumer-attribution)
- [Distributed tracing](#distributed-tracing)
- [AI calls](#ai-calls)
- [Configuration reference](#configuration-reference)
- [Manual capture](#manual-capture)
- [Reliability & performance](#reliability--performance)
- [SDK health & stats](#sdk-health--stats)
- [App metadata](#app-metadata)
- [Heartbeat](#heartbeat)
- [Runtime resources](#runtime-resources)
- [Deployment shapes](#deployment-shapes)
- [Security & privacy](#security--privacy)
- [Network requirements](#network-requirements)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Support](#support)

---

## Install

```bash
npm install apilens-js-sdk      # or: pnpm add apilens-js-sdk / yarn add apilens-js-sdk
```

Each framework adapter is its own entry point (`apilens-js-sdk/express`,
`/fastify`, `/nestjs`, `/koa`, `/hono`); the framework itself is an optional
peer dependency, so you only need the one you use. The package ships ESM and
CommonJS builds with TypeScript types.

Requires Node.js 18+ (for the global `fetch`). The Hono entry point also runs
on Bun, Deno, Cloudflare Workers and Vercel Edge. There are no runtime
dependencies.

---

## The values you need

| Value | What it is | Where to find it |
|-------|-----------|------------------|
| `apiKey` | **Project-level** key. One key works for every app in the project — the server derives the project from the key. | Project → API keys, in the [dashboard](https://app.apilens.ai). |
| `appId` | *Optional.* Name of the app (service) you're instrumenting, e.g. `"orders-api"` or `"Orders API"` — the server normalizes it to a slug and creates apps it hasn't seen. Falls back to env `APILENS_APP_ID`, then `OTEL_SERVICE_NAME`; with none set, data goes to the project's default app. | Any name you choose, or the app's page in the dashboard. |

`apiKey` is required: the client throws at startup without it. The app choice
is logged once at info, e.g. `APILens: app "orders-api" (from APILENS_APP_ID)`.
`projectSlug`
is **optional** — you only pass it if you want the SDK to assert the key
belongs to a specific project. `baseUrl` defaults to
`https://ingest.apilens.ai/v1`.

> Keep the API key out of source. Read it from the environment (`APILENS_API_KEY`
> is picked up automatically) or your secrets manager.

---

## Quick start

```js
import express from "express";
import { useApiLens } from "apilens-js-sdk/express";

const app = express();
app.use(express.json()); // before API Lens, if you want request bodies

useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  captureProfile: "metadata", // metadata | redacted | full
});

app.get("/orders/:id", (req, res) => res.json({ id: req.params.id }));

process.on("SIGTERM", async () => {
  await app.apilensClient?.handleShutdown({ flush: true });
  process.exit(0);
});
```

Deploy, send traffic, and requests appear in the dashboard within a few seconds.
`captureProfile: "metadata"` sends no headers or bodies, the recommended first
production rollout; see [capture profiles](#capture-profiles).
From here you'll typically add [consumer attribution](#consumer-attribution) (who
called each endpoint) and lean on the automatic [distributed tracing](#distributed-tracing).

---

## How it works

```
┌─────────────────────────────────────────┐
│ your process                             │
│                                          │
│  request ─▶ ApiLens middleware ─▶ handler│
│                    │                     │
│            captures a record             │
│                    ▼                     │
│            in-memory queue  ──┐          │
└───────────────────────────────┼─────────┘
                                 │  background timer (unref'd)
                                 ▼  (batch of 200, or every 3s)
                POST /requests  ·  POST /traces  ·  POST /logs
                                 ▼
                        API Lens ingest ─▶ dashboard
```

1. **Capture is synchronous but trivial.** The middleware wraps the request,
   records method, path, status, latency, byte sizes, client IP, user-agent,
   consumer identity, and (optionally) payloads/headers, then hands the finished
   record to an in-memory queue. It does not touch the network on the request path.
2. **Delivery is asynchronous.** A timer drains the queue in batches (default
   200 records, or every 3 seconds, whichever comes first) and POSTs them to the
   ingest endpoint with retries and exponential backoff. The timers are
   `unref()`'d, so they never keep your process alive.
3. **It fails safe.** If the ingest endpoint is unreachable the queue absorbs the
   backlog up to `maxQueueSize` (default 10,000) records and `maxQueueBytes`
   (default 64 MB) and drops the **oldest** records once either is reached — your
   app keeps serving traffic regardless. Nothing the SDK does can throw into
   your handler.
4. **Requests, spans and logs share the pipeline.** Request records go to
   `/requests`; [trace spans](#distributed-tracing) go to `/traces` and the
   automatic error log to `/logs`, on the same batching client.

Call `client.handleShutdown({ flush: true })` on graceful shutdown to send what
is still queued; see [Deployment shapes](#deployment-shapes). On an edge
runtime the Hono adapter delivers per request instead (`flushMode: "inline"`).

---

## Endpoint grouping (path templating)

`GET /product/123` and `GET /product/324` are the **same endpoint**, so the SDK
groups them under the route template `GET /product/{id}` instead of exploding
into one endpoint per id. It does this the accurate way — by reading the
**matched route** from your framework, with `:name` parameters spelled `{name}`:

| Framework | Source of the template |
| --- | --- |
| Express | `req.baseUrl + req.route.path` (mounted routers included) |
| Fastify | `request.routeOptions.url` |
| NestJS | the Express or Fastify route underneath Nest |
| Koa | `@koa/router`'s `ctx._matchedRoute` (prefixes included) |
| Hono | `c.req.routePath` (`:id{[0-9]+}` spelled `{id}`) |

The **exact URL** is preserved separately as `raw_path` — the path as received
plus the query string, with sensitive query values redacted
(`/product/123?token=[redacted]&page=2`) — and shown in the request log, so you
lose nothing.

Express reports a router's mount path such as `/teams/:teamId` already filled in
(`/teams/42`), so its id-looking segments go through the heuristic below
(`/teams/{id}/members/{memberId}`).

When no route matches (a 404, static files, a RegExp route), the SDK falls back
to a conservative heuristic: integer and ULID segments become `{id}`, UUIDs
`{uuid}`, hex strings of 24+ chars `{hash}`, and mixed alphanumeric tokens of
16+ chars with a digit `{id}`. Disable the fallback with
`parametrizePaths: false` on the middleware, or globally (this wins over code):

```bash
export APILENS_PARAMETRIZE_PATHS=false
```

---

## Framework integrations

| Framework | Entry point | Mechanism | Tracing |
|-----------|-------------|-----------|:-------:|
| Express 4 / 5 | `apilens-js-sdk/express` | Middleware | ✅ |
| Fastify 4 / 5 | `apilens-js-sdk/fastify` | Plugin (hooks) | ✅ |
| NestJS 10+ | `apilens-js-sdk/nestjs` | Module + global interceptor | ✅ |
| Koa 2 / 3 | `apilens-js-sdk/koa` | Middleware | ✅ |
| Hono 4 (Node, Bun, Deno, edge) | `apilens-js-sdk/hono` | Middleware | ✅ |

Every adapter takes the same options (see the
[configuration reference](#configuration-reference)) and builds the client for
you; pass `client` to share one you built yourself. Only one `ApiLensClient`
can exist per process, so instrument each app once.

### Express

```js
import express from "express";
import { useApiLens, setConsumer } from "apilens-js-sdk/express";

const app = express();
app.use(express.json());
useApiLens(app, { apiKey: process.env.APILENS_API_KEY, appId: "orders-api" });

app.get("/v1/orders/:id", (req, res) => {
  setConsumer(req, { id: "user_123", name: "Demo User", group: "starter" });
  res.json({ ok: true });
});
```

`useApiLens(app, config)` mounts the middleware and sets `app.apilensClient`.
`createApiLensMiddleware(config)` returns the bare middleware (aliases
`createExpressMiddleware`, `instrumentExpress`). Add `express.json()` before the
API Lens middleware if you want request payload capture. An error a route
passes to `next(err)` is recorded for the 5xx error log and passed on unchanged.

### Fastify

```js
import Fastify from "fastify";
import { apiLensFastify, setConsumer } from "apilens-js-sdk/fastify";

const app = Fastify();
await app.register(apiLensFastify, { apiKey: process.env.APILENS_API_KEY, appId: "orders-api" });

app.get("/v1/orders/:id", async (request) => {
  setConsumer(request, { id: "user_123", group: "starter" });
  return { ok: true };
});
```

Register the plugin at the root, before the routes; it skips encapsulation so
it covers every route. `instrumentFastify(app, config)` does the same without
`register`.

### NestJS

```ts
import { Module } from "@nestjs/common";
import { ApiLensModule } from "apilens-js-sdk/nestjs";

@Module({
  imports: [ApiLensModule.forRoot({ apiKey: process.env.APILENS_API_KEY, appId: "orders-api" })],
})
export class AppModule {}
```

The module instruments the Express or Fastify platform underneath Nest when
the app is created, and binds `ApiLensInterceptor` globally so a handler's
error reaches the 5xx error log. `setConsumer(req, consumer)` from
`apilens-js-sdk/nestjs` works with either platform's request; the client is
injectable as `APILENS_CLIENT`. Metadata reports the framework as `nestjs`.

### Koa

```js
import Koa from "koa";
import Router from "@koa/router";
import { bodyParser } from "@koa/bodyparser";
import { apiLensKoa, setConsumer } from "apilens-js-sdk/koa";

const app = new Koa();
const router = new Router();
app.use(apiLensKoa({ apiKey: process.env.APILENS_API_KEY, appId: "orders-api", routers: [router] }));
app.use(bodyParser());

router.get("/v1/orders/:id", (ctx) => {
  setConsumer(ctx, { id: "user_123", group: "starter" });
  ctx.body = { ok: true };
});
app.use(router.routes());
```

Mount the middleware first. A thrown error is kept for the 5xx error log and
rethrown. `routers` lists the routes in the [metadata report](#app-metadata).
`instrumentKoa(app, config)` mounts it and sets `app.context.apilensClient`.

### Hono (Node, Bun, Deno, Cloudflare Workers, Vercel Edge)

```ts
import { Hono } from "hono";
import { instrumentHono, setConsumer } from "apilens-js-sdk/hono";

const app = new Hono();
instrumentHono(app, { apiKey: "<key>", appId: "orders-api" });

app.get("/v1/orders/:id", (c) => {
  setConsumer(c, { id: "user_123", group: "starter" });
  return c.json({ ok: true });
});

export default app;
```

`instrumentHono(app, config)` is `app.use("*", apiLensHono(config))` plus the
app's routes in the metadata report; call it before the routes. `c.error` goes
in the 5xx error log.

`apilens-js-sdk/hono` imports no `node:` module. Node builtins are used when
the runtime has them (`process.getBuiltinModule`), else Web APIs are:
`CompressionStream` for gzip, Web Crypto for ids, and a synchronous trace
context without `AsyncLocalStorage`. Outbound `http` spans need Node. The
capture core uses `Buffer`, so on Cloudflare Workers enable the
`nodejs_compat` compatibility flag. See [serverless and edge](#serverless) for
its `flushMode`.

---

## Consumer attribution

API Lens **never infers who the caller is.** It does not read your `Authorization`
header, decode JWTs, or inspect sessions. You attach the identity explicitly,
once your own auth has resolved it — so you decide exactly what identity (if any)
leaves your process.

Use `setConsumer(req, consumer)` (alias `trackConsumer`) from the adapter's
entry point, with the framework's request object (`req`, `request`, `ctx` or `c`).

| Field | Type | Notes |
|----------|------|-------|
| `id` (or `identifier`) | `string` | **Required.** Stable id — user id, email, API-key prefix, tenant id. |
| `name` | `string` | Human-readable label shown in the dashboard. |
| `group` | `string` | Team, plan tier, org, or role — used for grouping. |

**Per request, after your auth ran:**

```js
app.use((req, res, next) => {
  if (req.user) {
    setConsumer(req, { id: req.user.id, name: req.user.username, group: req.user.org });
  }
  next();
});
```

**Centralized resolver** — `getConsumer(req, res)` runs when the response is
captured, for requests where `setConsumer` was not called (an explicit
`setConsumer` always wins):

```js
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  getConsumer: (req) => (req.user ? { id: req.user.email, group: req.user.role } : null),
});
```

You can also pass a plain string (used as the id). Both accept `id`/`identifier`,
`name` and `group` (or `consumer_id`/`consumer_name`/`consumer_group`).

---

## Distributed tracing

Every instrumented request is automatically the root of a trace. With zero extra
code you get:

- a **root span** per request (`kind: "server"`), timed and status-aware, sent to
  `POST /v1/traces`;
- **child spans for outbound HTTP** made with `http`/`https` (`request`, `get`,
  so axios and most clients) and `fetch`/undici (observed through
  `diagnostics_channel`), with the W3C `traceparent` header injected so
  downstream services join the same trace, and `tracestate` carrying the
  trace's sample rate (see [sampling a whole trace](#sampling-a-whole-trace)).
  Span names carry the URL without query string or credentials;
- **database spans** (`kind: "db"`) for every `pg` and `mysql2` statement
  (pools and `mysql2/promise` included), with `db.system`, `db.operation` and
  `db.statement`. The statement is obfuscated before it leaves the process:
  string, number and hex literals become `?`, comments are removed, and it is
  cut to 2 KiB; bound parameters are never read. Prisma has no shared
  prototype to patch, so use the client returned by `instrumentPrisma`:

  ```ts
  import { instrumentPrisma } from "apilens-js-sdk";
  export const prisma = instrumentPrisma(new PrismaClient());
  ```

  `captureDbSpans: false` turns database spans off;
- **cross-service stitching** — an inbound `traceparent` is continued, so a call
  chain across several of your services shows up as one waterfall in the dashboard.

Spans are captured **entirely automatically** — there is no manual span API.
A request keeps at most 2,000 child spans; the rest are dropped and counted as
`span_cap` in the heartbeat's drop report, so Ingest health shows them.
Calls made outside a request and the SDK's own uploads are never traced.

### Automatic error capture

When a request's **handler throws** or it **returns a 5xx**, APILens records
one log on that request's trace: the error message and stack when the handler
threw (`logger_name` `apilens.exception`), else `HTTP 503 on GET /path`
(`apilens.http`). The level is ERROR for a 5xx (the span is marked errored)
and WARN for a thrown error your app answered below 500 (a validation error
mapped to 400, say). It shows up under **Trace messages** in the dashboard,
lined up with the span.

Errors are never sampled: a failed request keeps its detail, spans and error
log whatever `sampleRate`, `sampleOnRequest`, `sampleOnResponse` or the remote
sample rate say. The error log is sent with tracing off too (without a trace
id). Only turning capture off (`enabled: false`, or remotely) drops it.

The exception log carries the **full exception**: `name: message`, the stack,
then each `Caused by:` from `error.cause` (up to 10 levels, cycle-safe) and
each `AggregateError` member. A thrown non-`Error` value is sent as
`String(value)` plus a JSON preview. The payload is capped at 64 KiB keeping
the head and the tail (`…[N chars truncated]…` in the middle), so both the
raised error and its root cause survive. The log also carries the attributes
`exception.type`, `exception.message` and `exception.chain_depth` (the number
of `cause` links). V8 keeps only 10 frames per stack, so the middleware raises
`Error.stackTraceLimit` to 50 at init (`stackTraceLimit` option); a limit your
app already set higher is left alone.

Nothing to call — a clean request has no trace messages; a failing one does.
Exception logs are the only thing written to `/v1/logs`; it is not a general
logging API.

### Errors outside a request and errors you catch

On Node the client also listens for `uncaughtException` and
`unhandledRejection` (`captureUnhandled`, default `true`; background flush
mode). The error is shipped as an ERROR exception log (attribute
`exception.mechanism` `uncaughtException` / `unhandledRejection`) and flushed
before the process exits, within `shutdownTimeoutMs`. Node's exit behaviour is
unchanged: an error that would have crashed the process still crashes it
(printed to stderr, exit code 1) once the flush is done, the
`--unhandled-rejections` mode is honoured, and when your app has its own
listener it stays in charge and the process keeps running.

For an error your code catches and handles, call `captureException`. Inside a
request it carries that request's trace id (through `AsyncLocalStorage`), so
it shows up under **Trace messages** next to the request:

```js
import { captureException } from "apilens-js-sdk";

try {
  await chargeCard(order);
} catch (err) {
  captureException(err, { level: "WARN" }); // ERROR by default
  res.status(402).json({ error: "payment declined" });
}
```

It sends the same full exception as above and is a no-op before the client
is created or while capture is off.

### Dependency summary

Every request record carries `deps`: the database statements and outbound
HTTP calls the request made, grouped by dependency (kind, system, database or
host, operation) with `calls`, `total_ms`, `max_ms` and `errors`. It is
counted before sampling and sent for every request, so "this endpoint spends
70% of its time in Postgres" is exact at any `sampleRate`; the spans are the
examples behind those numbers. A request sends at most 50 groups: past that
the 45 with the most time are kept and the rest are folded into one `other`
group per kind, so calls and time per kind stay exact. LLM calls are not
dependencies (see [AI calls](#ai-calls)). The database name is read from the
`pg` client or `mysql2` connection; Prisma groups have no target.

The counting uses the span hooks: `captureSpans: false` turns it off too, and
`captureDbSpans: false` its database part. `captureDependencies: false` (env
`APILENS_CAPTURE_DEPENDENCIES=false`) turns off the summary alone.

Every span sent from inside a request also carries `attribution: "request"`
with the request's `root_method`, `root_path` (the route template),
`consumer_id` and `consumer_group`.

### Slow requests keep their spans

A request slower than 1 s and slower than twice its endpoint's recent p95
(its last 100 requests, once there are 20) keeps its spans even when
`sampleRate`, `sampleOnRequest`, the caller's rate or the remote policy's
`sample_rate` dropped its detail. Its record still says `sampled: false` and
its headers and bodies stay dropped. A request `sampleOnResponse` dropped
stays dropped. Turn it off with `keepSlowTraces: false` (env
`APILENS_KEEP_SLOW_TRACES=false`). The remote policy can turn it off too
(`keep_slow_traces: false`) and raise the 1 s floor (`slow_trace_ms`); it
cannot turn it on or lower the floor.

### Propagating the trace

`currentTraceId()`, `currentSpanId()` and `currentTraceparent()` (from
`apilens-js-sdk`) return the active context (empty strings outside a request).
Use `currentTraceparent()` to stamp your own logs or to propagate the trace
across a boundary the SDK doesn't patch (a message queue, a gRPC call).

### Turning tracing on and off

Tracing is on by default (with or without an `appId`). Request analytics keep
working with tracing off — you just stop emitting trace ids, spans and
`traceparent` propagation. The error log is still sent.

**Per integration** — pass `captureSpans: false`:

```js
useApiLens(app, { apiKey: process.env.APILENS_API_KEY, appId: "orders-api", captureSpans: false });
```

**Globally, without a code change** — set the environment variable (accepts
`0`/`false`/`no`/`off`). This is a kill-switch: it can only turn tracing **off**,
and it overrides any `captureSpans: true` in code:

```bash
export APILENS_CAPTURE_SPANS=false
```

Spans are request detail: a [sampled-out](#sampling) request keeps its trace
ids and still propagates `traceparent`, but sends no spans, unless it was
[slow](#slow-requests-keep-their-spans). A failed request is never sampled out.

---

## AI calls

Calls your app makes to LLM providers (OpenAI, Azure OpenAI, Anthropic, Gemini,
Vertex, Bedrock, Mistral, Groq, OpenRouter, Ollama, ...) are captured with their
model, tokens, latency and the **endpoint and consumer of the request that made
them**, and sent to `POST /v1/llm-calls`. They are read on the global `fetch` and
on Node's `http`/`https`, so `openai`, `@anthropic-ai/sdk`, `@google/genai`,
`@aws-sdk/client-bedrock-runtime`, the Vercel AI SDK, LangChain.js and other
libraries built on them are covered with no code. Calls are never sampled.
Prompts and completions are read only with the opt-in `captureLlmContent`
(see [Prompt and reply content](#prompt-and-reply-content)).

The adapters turn it on. Importing the SDK wraps `globalThis.fetch` (once per
process, whichever entry point you import; it passes calls straight through
until capture is on, and `APILENS_CAPTURE_LLM_CALLS=false` leaves `fetch`
alone). Import the SDK before your code builds its provider clients: the OpenAI
and Anthropic SDKs keep the `fetch` they find at construction. Outside a web
request:

```ts
import { instrumentLlmCalls, job, setConversation } from "apilens-js-sdk";

instrumentLlmCalls(client, { appId: "worker" });

await job("nightly_digest", () => summariseEverything()); // attribute to a background job

await job("chat", async () => {
  setConversation("chat-123"); // group a chat session or agent run
  await answer();
});
```

`setConversation()` and `setAgent()` apply to the current request or `job()`;
outside both they do nothing. Each request's calls go to the client of the
middleware that captured it; calls outside a request go to the last client
instrumented. `llmHosts` add up across clients; `injectStreamUsage` is per
client. If ingest answers `/v1/llm-calls` with 404 (a server without AI-call
support), LLM calls pause for 10 minutes and are then tried again; calls made
during the pause are discarded.

With a `fetch` polyfill whose body is a Node stream (`node-fetch`), the SDK
reads a copy of the body for at most 30 seconds and 8 MB without waiting on
your code; a body your code never reads is recorded without its tokens
(flagged estimated).

Known limit: run one version of the SDK per process. Every entry point of one
version shares one capture (a call is recorded once); a different version in
the same process leaves the shared state alone and captures nothing, and a
release older than this shared state wraps `fetch` and `http` on its own, so
calls can be recorded twice.

A consumer set after the call still counts, and a call that finishes after the
response (a stream read later, background work) stays with its request, flagged
`after_response`. Streamed responses reach your code byte for byte, as you read
them. Turn it off with `captureLlmCalls: false` (env
`APILENS_CAPTURE_LLM_CALLS=false`). Details:
[AI calls](https://apilens.ai/docs/sdk-reference/llm-calls).

### Prompt and reply content

Off by default. `captureLlmContent: true` (env `APILENS_CAPTURE_LLM_CONTENT=true`)
adds a `content` member to the call records of chat-like calls (OpenAI chat
completions and Responses, Anthropic messages, Gemini `generateContent`,
Bedrock Converse, Ollama `/api/chat`): the prompt messages in order and the
reply, normalised to `{role, text, name?, tool_call_id?, tool_calls?}`.
Embeddings, images, audio and other calls never carry it.

- It follows the request's sample decision: a request sampled out (by
  `sampleRate`, `sampleOnResponse` or the remote policy) still sends its call
  records, without `content`. A call started in a request already sampled out
  when it arrived never reads its content, so an error that later keeps the
  request does not bring it back. A request holds at most 1 MiB of content
  while it waits to be recorded; later calls go without theirs (counted as
  `llm_content_overflow` drops). A call outside a request carries it while
  the option is on.
- Base64 images, audio and files never leave the process: each becomes
  `[image 12 KB sha256:3f2a9c0d1e4b]` (size and the first 12 hex characters
  of the SHA-256 of the base64 text); a remote image URL becomes `[image]`.
- Emails and API keys (OpenAI-style `sk-`, Stripe `sk_live_`/`rk_test_`,
  AWS `AKIA`, Google `AIza`, GitHub, Slack, JWTs) become `[redacted]`, also
  right after a literal JSON escape such as `\n`; JSON tool arguments and
  tool results also get the `redactBodyFields` rules (built-ins included). A
  text that is JSON is redacted value by value (object keys included, and
  JSON inside string values up to three levels deep) and re-serialised
  compactly only when something changed.
- Each text and each tool call's arguments is capped at 64 KB, the whole call
  at 256 KB (UTF-8): the reply first, then the system prompt, then the other
  messages from the newest to the oldest, so the oldest turns are cut first.
  A cut string ends with `…[truncated]` and the message and the content are
  flagged `truncated`.
- Prompts and replies never appear in any SDK log line. A failure while
  reading them drops only `content`, never the call record or your call.

---

## Configuration reference

Option names are the Python SDK's, camelCased. Durations are in milliseconds
and carry an `Ms` suffix (`flushIntervalMs` for Python's `flush_interval`);
the `APILENS_*` environment variables keep the Python units (seconds). A row
marked **not in the JS SDK** exists in the Python SDK only; the workaround is
given where there is one.

### Client options

Passed to `new ApiLensClient({...})`, or alongside the middleware options to any
adapter (which builds the client for you).

| Option | Default | Description |
|-------|---------|-------------|
| `apiKey` | — (required) | Project-level API key. Also `APILENS_API_KEY`. |
| `projectSlug` | `""` | Optional. If set, the server validates the key belongs to it. |
| `baseUrl` | `https://ingest.apilens.ai/v1` | Ingest endpoint. |
| `environment` | `"production"` | Environment label (e.g. `production`, `staging`, `dev`). |
| `batchSize` | `200` | Records per POST (also the flush trigger). Backend max is 1000. |
| `maxBatchBytes` | `4 * 1024 * 1024` | Byte cap on one POST's JSON body (uncompressed). A batch is cut at `batchSize` records or `maxBatchBytes`, whichever comes first. Minimum 1 KB; keep it under the ingest edge's 16 MB limit. See [batch sizing](#reliability--performance). |
| `flushIntervalMs` | `3000` | Milliseconds between automatic flushes (minimum 50). |
| `flushMode` | `"background"` | `"background"`: timers flush every `flushIntervalMs`. `"inline"`: no timers; `client.flushInline()` sends what is queued, and the Hono adapter calls it at the end of each request. Hono defaults to `"auto"` (inline on an edge runtime). See [serverless](#serverless). |
| `timeoutMs` | `5000` | Per-request HTTP timeout, in milliseconds. |
| `maxQueueSize` | `10_000` | Record cap per queue; oldest records drop once full. |
| `maxQueueBytes` | `64 * 1024 * 1024` | Memory cap of each of the request, span, log and LLM call queues (estimated bytes); oldest records drop once exceeded. |
| `maxRetrySeconds` | `300` | How long a batch that failed with 408, 429, 5xx or a network error keeps being retried (full-jitter exponential backoff, or the server's `Retry-After`) before it is dropped as `retries_exhausted`. One batch retries at a time while the queues keep filling. |
| `maxRetries` | no cap | Optional cap on retry attempts per batch, on top of `maxRetrySeconds` (`0` never retries). Inline flush mode defaults to `3`. |
| `compress` | `true` | gzip each batch (level 5, `Content-Encoding: gzip`) off the request path; falls back to plain JSON if compression fails. `false` sends plain JSON. |
| `verifyTls` | — | **Not in the JS SDK**: the runtime's `fetch` always verifies certificates. |
| `caBundlePath` | — | **Not in the JS SDK**: on Node, set `NODE_EXTRA_CA_CERTS=/path/corp-root.pem`. See [network requirements](#network-requirements). |
| `proxyUrl` | — | **Not in the JS SDK**: pass a `fetchImpl` that goes through your proxy. See [network requirements](#network-requirements). |
| `enabled` | `true` | Master switch; `false` disables capture and the timers entirely. |
| `sendMetadata` | `true` | Report framework, versions, route templates and the effective capture config once per process start (`POST /v1/metadata`). Env `APILENS_SEND_METADATA=false` also turns it off. See [App metadata](#app-metadata). |
| `sendHeartbeat` | `true` | Send `POST /v1/heartbeat` on start, every `heartbeatIntervalMs` and on shutdown; its response carries the remote capture policy. Env `APILENS_SEND_HEARTBEAT=false` also turns it off. See [Heartbeat](#heartbeat). |
| `heartbeatIntervalMs` | `60000` | Milliseconds between heartbeats. Minimum 10 000 (ingest answers 429 to faster ones); a lower value throws. |
| `appId` | `APILENS_APP_ID` → `OTEL_SERVICE_NAME` → `""` | App the client sends records and heartbeats for (free-form name). Empty: everything (records, heartbeats, metadata) goes to the project's default app with `app_id: ""`. The adapters pass theirs through. |
| `captureLlmCalls` | `true` | Capture the calls the app makes to LLM providers (OpenAI, Azure OpenAI, Anthropic, Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, Ollama, ...) with their tokens, model, latency and the endpoint and consumer that made them. Read on `fetch` and `http`/`https`; never sampled; prompts and completions are read only with `captureLlmContent`. Env `APILENS_CAPTURE_LLM_CALLS`. See [AI calls](#ai-calls). |
| `captureDependencies` | `true` | Count every database statement and outbound HTTP call a request makes, per dependency (system, database or host, operation), and send the counts and time on the request record. Never sampled, so time per dependency is exact at any `sampleRate`. Needs `captureSpans`. Set on the middleware. |
| `keepSlowTraces` | `true` | A request slower than twice its endpoint's recent p95, and slower than 1 s, keeps its spans even when `sampleRate` dropped its detail. Its headers and bodies stay dropped. Set on the middleware. |
| `captureLlmContent` | `false` | Also send each LLM call's prompt messages and reply (chat-like calls only). Follows the request's sample decision; base64 media become size+hash markers, emails and API keys become `[redacted]`, tool arguments and results go through `redactBodyFields`, and text is capped at 64 KB per string and 256 KB per call. Per client. Env `APILENS_CAPTURE_LLM_CONTENT`. See [Prompt and reply content](#prompt-and-reply-content). |
| `llmHosts` | `undefined` | Extra hosts to read as LLM calls, e.g. `{ "llm-gateway.internal:4000": "litellm" }` for a gateway or a self-hosted model server. |
| `injectStreamUsage` | `false` | Ask OpenAI-compatible streamed chat calls sent with `fetch` for their usage chunk (`stream_options.include_usage`) so their tokens are exact, not estimated. Off by default: the extra final chunk has no `choices`. Env `APILENS_INJECT_STREAM_USAGE`. |
| `onStats` | `undefined` | `(stats) => void`, called after every flush with a [stats snapshot](#sdk-health--stats), e.g. to export to Prometheus or StatsD. A throw is logged at debug and ignored. |
| `retryBackoffBaseMs` / `retryBackoffMaxMs` | `250` / `5000` | Base and ceiling, in milliseconds, of the exponential retry backoff. |
| `maskLogRecord` | — | **Not in the JS SDK**: the auto error log carries only the error message and stack, with no request data. |
| `release` / `commit` | `""` | Deploy correlation stamped on every record. Empty auto-detects from `APILENS_RELEASE` / `APILENS_COMMIT` (also `GIT_COMMIT`, `SOURCE_VERSION`, `RENDER_GIT_COMMIT`, `VERCEL_GIT_COMMIT_SHA`, `HEROKU_SLUG_COMMIT`). |
| `userAgent` | `"apilens-js-sdk/<version>"` | `User-Agent` header the SDK sends to ingest. |
| `ingestPath` / `tracesPath` / `logsPath` / `llmCallsPath` | `"requests"` / `"traces"` / `"logs"` / `"llm-calls"` | Endpoint paths, relative to `baseUrl` (a leading `/` resolves from the host root, a full `https://` URL is used as-is). |
| `metadataPath` / `heartbeatPath` | `"metadata"` / `"heartbeat"` | Metadata and heartbeat endpoint paths, relative to `baseUrl`. |
| `captureResources` | `true` | Sample CPU, memory, the container's cgroup and runtime health (event loop, heap, GC, DB pools) and send them with every heartbeat. Env `APILENS_CAPTURE_RESOURCES=false` turns it off. See [Runtime resources](#runtime-resources). |
| `resourcesIntervalMs` | `15000` | Milliseconds between resource samples; minimum 15 000 (a lower value is raised to it). The remote policy can only lengthen it. |
| `captureProcessList` | `true` | Add the top 20 processes of the same container (pid, ppid, name, CPU, RSS; never command lines or environments) to the heartbeat. Linux only; off by itself on a host PID namespace. |

JS-only client options:

| Option | Default | Description |
|-------|---------|-------------|
| `fetchImpl` | global `fetch` | The `fetch` used for every ingest call (proxies, custom agents, tests). |
| `logger` | `console` | `{ debug, info, warn, error }` the SDK logs to. |
| `client` | — | Middleware option: an `ApiLensClient` you built, used instead of building one. |

### Capture profiles

`captureProfile` picks a whole capture posture in one greppable word. It sets
the *defaults* of the `requestLogging` flags below; any flag you set explicitly
(in code or with its own `APILENS_*` env var) wins over the preset.

| Profile | Headers | Request / response bodies | Validation errors | Body cap |
|---|---|---|---|---|
| `metadata` | off | off | — | — |
| `redacted` | on, sensitive values masked | on, [default masking](#security--privacy) | — | 16 KB |
| `full` (default) | on, sensitive values masked | on, [default masking](#security--privacy) | — | `maxPayloadBytes` (8 KB) |

Validation-error parsing is not in the JS SDK. Under every profile the base
record (method, route, status, latency, sizes, consumer, IP, user agent, trace
id) is sent, so dashboards and metrics stay exact, and the built-in masking
patterns always apply.

**Default posture.** Without a profile the SDK behaves as `full`. For a **first
production rollout we recommend `metadata`**; move to `redacted` once you have
checked what your payloads contain.

```js
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  captureProfile: "metadata",            // metadata | redacted | full
  requestLogging: { logResponseBody: true }, // an explicit flag wins over the preset
});
```

Env var: `APILENS_CAPTURE_PROFILE=metadata`. Precedence: explicit flag > the
flag's env var > `captureProfile` (code, then env) > default. Under `metadata`,
`requestLogging.capturePayloads: true` asks for both bodies. An unknown profile
name throws at startup.

### Middleware options

Accepted by every adapter (`useApiLens`, `apiLensFastify`, `ApiLensModule.forRoot`,
`apiLensKoa`, `apiLensHono` and their `instrument*` forms), alongside the client
options.

| Option | Default | Description |
|--------|---------|-------------|
| `appId` | client's | Which app the traffic belongs to (optional; see above). |
| `environment` | client's | Override the environment label per app (alias `env`). |
| `enableRequestLogging` | — | **Not in the JS SDK**: use `captureProfile: "metadata"` to keep only the base record. |
| `captureProfile` | unset (= `full`) | `"metadata"`, `"redacted"` or `"full"`; sets the defaults of the capture flags (see [capture profiles](#capture-profiles)). |
| `requestLogging.capturePayloads` | `true` | Capture request/response bodies (size-limited). |
| `requestLogging.captureHeaders` | `true` | Capture request/response headers (sensitive values redacted). |
| `requestLogging.logRequestBody` / `requestLogging.logResponseBody` | `true` | Toggle each body independently. |
| `requestLogging.maxPayloadBytes` | `8192` | Per-body capture cap; set `0` to disable body capture. |
| `captureValidationErrors` | — | **Not in the JS SDK**: validation responses are captured as ordinary bodies. |
| `captureLocals` | — | **Not in the JS SDK**: frame locals are a Python-only option; JS stack traces carry no local variables. |
| `captureContentTypes` | `DEFAULT_CAPTURE_CONTENT_TYPES` | Media-type globs whose bodies are captured (default `application/json`, `application/*+json`, `text/*`, `application/x-www-form-urlencoded`); replaces the defaults. Other bodies are never buffered and are stored as `[<content-type>, N bytes omitted]`. |
| `captureSpans` | `true` | Emit trace ids, spans and the error log for this app. |
| `captureDbSpans` | `true` | `pg`, `mysql2` and Prisma statements become `db` spans (needs `captureSpans`). |
| `captureLogs` | — | **Not in the JS SDK**: there is no logging-library handler; use `captureException(err)` to ship an error the app caught. |
| `serviceName` | `appId` | Service name shown on spans. |
| `getConsumer` | `undefined` | Optional resolver `(req, res) => consumer` (see [consumer attribution](#consumer-attribution)). |
| `maskRequestBody` / `maskResponseBody` | `undefined` | `(info, body: Buffer) => Buffer \| string \| null` callbacks on the captured (truncated) raw body; see [body mask callbacks](#body-mask-callbacks). |
| `flushOnShutdown` | `true` | Flush the queues and send the final heartbeat on `beforeExit`, `SIGTERM` and `SIGINT` (Node, background flush mode); the signal is raised again afterwards unless your app has its own listener (see [Deployment shapes](#deployment-shapes)). `APILENS_FLUSH_ON_SHUTDOWN=false` (env var) disables it. |
| `shutdownTimeoutMs` | `5000` | Upper bound, in milliseconds, on the shutdown flush (`handleShutdown` and the exit hooks). |
| `excludePaths` | `undefined` | Regexes (strings or `RegExp`) for paths to skip entirely (no record, span or log), e.g. `["^/health$"]`. Matched case-insensitively against the path without query string. `APILENS_EXCLUDE_PATHS` (comma-separated env var) adds to it. An invalid regex throws at startup. |
| `excludeUserAgents` | `undefined` | Regexes for `User-Agent` values to skip entirely, e.g. `["^uptimerobot"]`. Case-insensitive search. `APILENS_EXCLUDE_USER_AGENTS` (comma-separated env var) adds to it. |
| `defaultExclusions` | `true` | Skip the [built-in health/probe exclusions](#default-exclusions) (applied before `excludePaths`). `false` turns them off; your own `excludePaths` / `excludeUserAgents` still apply. |
| `sampleRate` | `1` | Fraction (0–1) of requests whose detail — headers, bodies, spans — is kept; failed requests are always kept. See [sampling](#sampling). A value outside the range throws at startup. |
| `sampleOnRequest` | `undefined` | `(info) => boolean \| number \| undefined` evaluated before the handler; overrides `sampleRate` per request. See [sampling](#sampling). |
| `sampleOnResponse` | `undefined` | `(info) => boolean \| number \| undefined` evaluated after the response; can drop a kept request's detail, never un-drop one. See [sampling](#sampling). |
| `continueTraceSampling` | `true` | When the caller sends `tracestate: apilens=r:<rate>` (an API Lens SDK upstream does), that rate decides this request's detail in place of `sampleRate`, so a trace is kept or dropped as a whole. `false` makes this service decide with its own `sampleRate`. See [sampling a whole trace](#sampling-a-whole-trace). |
| `routeResolver` | — | **Not in the JS SDK**: the template always comes from the framework route, else the heuristic. |
| `parametrizePaths` | `true` | Heuristic templating fallback (`/orders/123` → `/orders/{id}`) when no framework template is known. `APILENS_PARAMETRIZE_PATHS=false` (env var) disables it. |

Adapter-specific options: `routers` (Koa: `@koa/router` instances whose routes go
in the metadata report), `flushMode: "auto"` and `waitUntil` (Hono, see
[serverless](#serverless)).

### Sampling

Sampling never changes metrics. Every request still sends its base record
(method, path, status, latency, sizes, consumer, IP, user agent, trace id), so
traffic counts, error rates and latency percentiles stay exact. With
`sampleRate: 0.1`, about 90% of requests are sent with `sampled: false` and no
headers, bodies or spans. Their response bodies are never buffered.

Errors are never sampled: a request whose handler threw, or that answered 5xx,
is always sent with `sampled: true`, its spans and its error log, whatever the
sample rate, the callbacks or the remote policy decided (its response body is
missing when it was sampled out at request start, since it was not buffered).

`1` (the default) keeps everything, and `0` sends the base record only. A
sampled-out request still continues the caller's `traceparent` and propagates
it downstream.

#### Sampling a whole trace

The decision is not a random draw. It is a function of the trace id, the same
in every API Lens SDK: take the last 13 hex digits of the trace id as a
number `R`, and keep the request when `R < rate * 2^52`. So:

- the same trace gets the same answer in every service at the same rate;
- a service at a lower rate keeps a subset of what a higher rate keeps;
- about `rate` of all traces are kept, as before.

The service that starts a trace also tells the next one its rate. Every
outbound call that carries `traceparent` carries
`tracestate: apilens=r:<rate>` too (other vendors' members are kept, after
ours). A service that receives it decides with that rate in place of its own
`sampleRate`, and passes the same rate on, so a trace is kept or dropped as a
whole. Set `continueTraceSampling: false` (env
`APILENS_CONTINUE_TRACE_SAMPLING=false`) on a service that must use its own
`sampleRate` whatever its callers do; it then passes its own rate on.

The remote policy's `sample_rate` caps whichever rate applies: the request is
decided once, when it arrives, at `min(rate, remote sample_rate)`. The rate
passed downstream is the uncapped one.

The `traceparent` sent downstream ends `-01` when this request's detail was
kept when it arrived and `-00` when it was dropped. The flag of an incoming
`traceparent` is not used.

A request with no trace id (span capture off and no incoming `traceparent`)
is decided by a random draw.

Each span carries `sample_rate`, the probability its request's detail was
stored, so the dashboard can estimate totals from sampled spans. It is left
out when it is 1: with no sampling, for a failed request, for a slow request
kept as a [slow trace](#slow-requests-keep-their-spans), and when
`sampleOnRequest` returned `true`.

`sampleOnRequest` decides per request, at request start — before the handler
runs. It receives `{ method, path, query, userAgent, headers, clientIp }` (the
query and headers are unredacted since nothing has left the app yet) and returns:

- `true` / `false` — final: keep / drop this request's detail.
- a number — the probability of keeping it (clamped to 0–1).
- `undefined` / `null` — fall back to `sampleRate`.

```js
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  sampleRate: 0.1,
  sampleOnRequest: (info) => {
    if (info.path.startsWith("/admin")) return true;       // always keep
    if (info.userAgent.startsWith("kube-probe")) return false; // never keep detail
    return undefined;                                        // use sampleRate
  },
});
```

A callback that throws never reaches your handler: it is logged once and
treated as `undefined`.

`sampleOnResponse` runs after the response, once the route, status and
consumer are known. It receives:

| Field | Meaning |
|---|---|
| `route` | Endpoint the request is grouped under (route template, e.g. `/orders/{id}`) |
| `rawPath`, `method` | The exact URL (sensitive query values redacted) and method |
| `statusCode` | Response status |
| `responseTimeMs` | Latency, the same value the request record carries |
| `consumerId`, `consumerName`, `consumerGroup` | The resolved consumer (empty when none) |
| `sampled` | The request-stage decision (`sampleRate` / `sampleOnRequest`) |

It returns the same answers as `sampleOnRequest`; `undefined` keeps the
request-stage decision. It cannot bring back a request that was sampled out at
request stage (its headers and bodies were never captured). Keep the detail of
failed requests only:

```js
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  sampleOnResponse: (info) => info.statusCode >= 400,
});
```

### Default exclusions

Unless `defaultExclusions: false`, requests matching any of these are skipped
entirely (nothing buffered, no record, span or log), before `excludePaths` is
checked. All patterns are case-insensitive regexes, searched against the path
without the query string; the lists are the Python SDK's.

Paths (`DEFAULT_EXCLUDED_PATHS`):

```
/_?healthz?$
/_?health[-_]?checks?$
/_?heart[-_]?beats?$
/ping$
/ready$
/live$
/favicon(?:-[\w-]+)?\.(?:ico|png|svg)$
/apple-touch-icon(?:-[\w-]+)?\.png$
/robots\.txt$
/sitemap\.xml$
/manifest\.json$
/site\.webmanifest$
/service-worker\.js$
/sw\.js$
/\.well-known/
```

User agents (`DEFAULT_EXCLUDED_USER_AGENTS`):

```
health[-_ ]?check
microsoft-azure-application-lb
googlehc
kube-probe
```

`OPTIONS` requests are never captured.

### Environment variables

Every capture, masking, sampling and exclusion option can be set from the
environment, so a kill switch or a new redaction pattern never needs a code
change. The names and value syntax are the Python SDK's. Precedence:
**explicit option > env var > default** (the capture profile only fills flags
still unset after that).

Booleans accept `1`/`0`/`true`/`false` (also `yes`/`no`/`on`/`off`, any case).
Lists are comma-separated (`APILENS_REDACT_BODY_FIELDS=^password$,^ssn$`); a
regex that needs a literal comma must be passed as an array in code. Unset or
empty variables are ignored; an unparseable value throws an `Error` naming the
variable when the client or middleware is created. `loadEnvConfig()` returns
the parsed values and `resolveConfig(config)` the effective config.

| Variable | Option | Type | Default |
|---|---|---|---|
| `APILENS_API_KEY` | `apiKey` | string | — (required) |
| `APILENS_APP_ID` | `appId` | string | `OTEL_SERVICE_NAME`, else `""` (default app) |
| `APILENS_ENVIRONMENT` | `environment` | string | `"production"` |
| `APILENS_BASE_URL` | `baseUrl` | string | `https://ingest.apilens.ai/v1` |
| `APILENS_ENABLED` | `enabled` | bool | `true` |
| `APILENS_CAPTURE_PROFILE` | `captureProfile` | `metadata`, `redacted` or `full` | unset (= `full`) |
| `APILENS_CAPTURE_HEADERS` | `requestLogging.captureHeaders` | bool | `true` |
| `APILENS_CAPTURE_PAYLOADS` | `requestLogging.capturePayloads` | bool | `true` |
| `APILENS_LOG_REQUEST_BODY` | `requestLogging.logRequestBody` | bool | `true` |
| `APILENS_LOG_RESPONSE_BODY` | `requestLogging.logResponseBody` | bool | `true` |
| `APILENS_MAX_PAYLOAD_BYTES` | `requestLogging.maxPayloadBytes` | int | `8192` |
| `APILENS_CAPTURE_VALIDATION_ERRORS` | — | not read by the JS SDK | — |
| `APILENS_CAPTURE_LOCALS` | — | not read by the JS SDK (Python only) | — |
| `APILENS_CAPTURE_CONTENT_TYPES` | `captureContentTypes` | list | JSON, `+json`, `text/*`, form-encoded |
| `APILENS_REDACT_QUERY_PARAMS` | `redactQueryParams` | list | none (built-ins always apply) |
| `APILENS_REDACT_HEADERS` | `redactHeaders` | list | none (built-ins always apply) |
| `APILENS_REDACT_BODY_FIELDS` | `redactBodyFields` | list | none (built-ins always apply) |
| `APILENS_EXCLUDE_PATHS` | `excludePaths` | list, **added to** the code value | none |
| `APILENS_EXCLUDE_USER_AGENTS` | `excludeUserAgents` | list, **added to** the code value | none |
| `APILENS_DEFAULT_EXCLUSIONS` | `defaultExclusions` | bool | `true` |
| `APILENS_SAMPLE_RATE` | `sampleRate` | number 0–1 | `1` |
| `APILENS_CAPTURE_IP` | — | not read by the JS SDK (the client IP is always captured) | — |
| `APILENS_ANONYMIZE_IP` | — | not read by the JS SDK | — |
| `APILENS_CAPTURE_SPANS` | `captureSpans` | bool; `false` wins over code | `true` |
| `APILENS_CAPTURE_DB_SPANS` | — | not read by the JS SDK; set `captureDbSpans` in code | — |
| `APILENS_CAPTURE_LOGS` | — | not read by the JS SDK | — |
| `APILENS_BATCH_SIZE` | `batchSize` | int | `200` |
| `APILENS_FLUSH_INTERVAL` | `flushIntervalMs` | number, **seconds** | `3` (3000 ms) |
| `APILENS_MODE` | — | not read by the JS SDK; set `flushMode` in code | — |
| `APILENS_CAPTURE_RESOURCES` | `captureResources` | bool | `true` |
| `APILENS_RESOURCES_INTERVAL` | `resourcesIntervalMs` | number, **seconds** | `15` (15 000 ms, the minimum) |
| `APILENS_CAPTURE_PROCESS_LIST` | `captureProcessList` | bool | `true` |
| `APILENS_CAPTURE_LLM_CALLS` | `captureLlmCalls` | bool | `true` |
| `APILENS_CAPTURE_DEPENDENCIES` | `captureDependencies` | bool | `true` |
| `APILENS_KEEP_SLOW_TRACES` | `keepSlowTraces` | bool | `true` |
| `APILENS_CONTINUE_TRACE_SAMPLING` | `continueTraceSampling` | bool | `true` |
| `APILENS_CAPTURE_LLM_CONTENT` | `captureLlmContent` | bool | `false` |
| `APILENS_INJECT_STREAM_USAGE` | `injectStreamUsage` | bool | `false` |

Also read from the environment, with their own rules: `APILENS_RELEASE` /
`APILENS_COMMIT` (release stamping), `APILENS_PARAMETRIZE_PATHS=false` (wins
over code, see [endpoint grouping](#endpoint-grouping-path-templating)),
`APILENS_SEND_HEARTBEAT=false` and `APILENS_SEND_METADATA=false`.

**Local development:** point the SDK at a local ingest with
`APILENS_BASE_URL=http://localhost:<port>/v1` (or the `baseUrl` option).

---

## Manual capture

For non-HTTP workloads (batch jobs, workers, custom protocols) use the client
directly.

```js
import { ApiLensClient } from "apilens-js-sdk";

const client = new ApiLensClient({ apiKey: "apilens_xxx", appId: "orders-api" });

client.capture({
  method: "POST",
  path: "/internal/reconcile",
  status_code: 200,
  response_time_ms: 12.4,
});

await client.handleShutdown({ flush: true });
```

`ApiLensClient` is a per-process singleton: a second `new ApiLensClient()`
throws, and `ApiLensClient.getInstance()` returns the existing one.
`client.droppedCount` reports records shed under backpressure and
`client.dropCounts()` breaks that total down by reason (see
[Reliability & performance](#reliability--performance)). For manual records,
`serializeHeaders(headers, { maxBytes, redactor })` and `Redactor` (with
`redactQuery`, `redactBody` and `headerMatches`) apply the same masking the
middleware does.

---

## Reliability & performance

Sizing the queue and batches for your traffic, the memory math, shutdown,
serverless and proxies are covered end to end in the
[Delivery reference](https://apilens.ai/docs/sdk-reference/delivery).

- **Non-blocking.** Capture only enqueues; all I/O happens from timers off the
  request path. Ingest latency and outages never slow or fail your requests.
- **Bounded memory.** Queued records are capped both by count
  (`maxQueueSize`, 10,000 per queue) and by size (`maxQueueBytes`, 64 MB
  per queue for requests, spans and logs). Whichever limit is hit first,
  the oldest records are dropped rather than the queue growing without limit.
  A record's size is estimated as the length of its payload, header, path and
  user-agent strings (a span's or log's string fields and attributes) plus a
  fixed 512 B overhead.
- **Drop accounting.** `client.droppedCount` is the total; `client.dropCounts()`
  returns it by reason:

  | Reason | Meaning |
  |---|---|
  | `queue_full` | The queue reached `maxQueueSize`; the oldest record was dropped. |
  | `queue_bytes` | Queued bytes would exceed `maxQueueBytes`; the oldest record(s) were dropped. |
  | `non_retryable` | Ingest rejected the batch with a 4xx other than 408/429; it is not retried. |
  | `retries_exhausted` | The batch still failed (network, timeout, 408, 429, 5xx) after `maxRetrySeconds` (or `maxRetries`, when set). |
  | `shutdown` | Still queued when the shutdown flush reached `shutdownTimeoutMs`. |
  | `server_rejected` | Ingest stored the batch but left these records out (invalid record, app not allowed); see the `invalid` / `rejected` fields of its answer. |
  | `truncated` | Not a drop: one record was larger than `maxBatchBytes` on its own, so its payloads (then headers) were cut before sending; a span or log has its `payload` and `message` cut (head and tail kept), then its attributes. Not counted in `droppedCount`. |

  Every drop is also reported to APILens: the next heartbeat carries the drops
  since the previous one, per signal (`requests`, `spans`, `logs`) and reason,
  and **Ingest health** shows them as *Dropped by the SDK*. `server_rejected`
  and `truncated` are left out (ingest counts its own rejects).
  `client.signalDropCounts()` returns the per-signal counts.
- **Size-bounded batches.** A POST is cut at `batchSize` records or
  `maxBatchBytes` (default 4 MB, measured on the uncompressed JSON), whichever
  comes first, so a backlog of large records goes out as several requests
  instead of one oversized body that ingest would reject whole. A single record
  over the cap is truncated rather than dropped. With body capture on,
  `batchSize: 100` / `maxBatchBytes: 4 * 1024 * 1024` is a good starting point.
- **Resilient delivery.** 408, 429, 5xx, timeouts and network errors are
  retried for up to `maxRetrySeconds` (default 300 s) with full-jitter
  exponential backoff (a random wait between 0 and `250 ms × 2^attempt`,
  capped at 5 s), so a short ingest outage loses nothing and many workers do
  not retry in lockstep. One batch retries at a time; the queues keep filling
  (bounded) meanwhile. A `Retry-After` header takes precedence, capped at 60 s. Any other
  4xx drops the batch immediately and logs the response body at most once per
  status every 5 minutes; a 401 logs a single clear message.
- **Never throws into your app.** All SDK errors are caught and logged to
  `logger` (default `console`).

---

## SDK health & stats

`client.stats()` returns a snapshot of the delivery pipeline. It is cheap, so it
is fine to call from a health or metrics endpoint.

| Field | Meaning |
|---|---|
| `queuedRecords` | Records waiting in the request, span and log queues. |
| `queuedBytes` | Estimated size of those records (bounded by `maxQueueBytes`). |
| `sentBatches` / `sentRecords` | Batches and records ingest accepted (2xx), since start. |
| `queuedSpanBytes` / `queuedLogBytes` | Estimated size of the span and log queues (each bounded by `maxQueueBytes`). |
| `failedBatches` | Batches dropped after a non-retryable 4xx or after the retry window. |
| `dropCounts` | Records dropped, by reason (same keys as `client.dropCounts()`). |
| `droppedCount` | Sum of `dropCounts`, excluding `truncated` (those were still sent). |
| `lastError` | The most recent ingest failure; `null` until one happens. |
| `lastSuccessAt` | ISO 8601 time of the last accepted batch, or `null`. |

**Logging.** After every flush the client logs
`API Lens stats: queued=… sent=… failed=… dropped=…` at debug. When records were
dropped since the last report it logs the drop count at info instead, at most
once a minute.

**Exporting.** Pass `onStats` to push each snapshot to your metrics system. It
runs after every flush; keep it quick and non-blocking.

```js
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  onStats: (s) => {
    queuedGauge.set(s.queuedRecords);
    sentGauge.set(s.sentRecords);
    for (const [reason, count] of Object.entries(s.dropCounts)) droppedGauge.set({ reason }, count);
  },
});
```

The counters are cumulative, so export them as gauges, or as counters by sending
the difference from the previous snapshot.

**Rollout checklist.** After deploying, confirm `lastSuccessAt` advances and
`sentRecords` grows; `failedBatches` or `droppedCount` rising with a non-empty
`lastError` points at the cause (a 401 means a bad key; network errors mean
egress is blocked, see [Network requirements](#network-requirements)).

---

## App metadata

Once per process start, each adapter sends one report to `POST /v1/metadata`.
The dashboard uses it to list endpoints that have had no traffic yet and to
show the SDK config the app actually runs with.

- **When:** about 1 s after the middleware is created (or on the first inline
  flush), so routes registered later are included and startup is never
  blocked. Failures are retried a few times; anything else is logged once and
  dropped. Requests are never affected.
- **Routes:** discovered from the framework, spelled the same way as the
  endpoint grouping above, at most 2000. Express 4 includes routers mounted
  with `app.use("/prefix", router)`; Express 5 does not keep a router's mount
  path, so only routers mounted at `/` are. Koa reports the `routers` you pass.
- **Turn it off:** `sendMetadata: false`, or env `APILENS_SEND_METADATA=false`.

```json
{
  "app_id": "orders-api",
  "environment": "production",
  "framework": "express",
  "framework_version": "5.1.0",
  "node_version": "22.11.0",
  "sdk_version": "0.1.0",
  "routes": [{ "method": "GET", "path": "/orders/{id}" }],
  "config": { "capture_headers": true, "sample_rate": 1, "...": "..." }
}
```

`project_slug` is added when configured. `config` is the effective config:
built-in redaction patterns and exclusions are listed with yours, and callbacks
are reported as booleans only. **Never sent:** the API key (any field naming one
is stripped at any depth before the POST), the `fetchImpl` or the logger.

---

## Heartbeat

Every client sends `POST /v1/heartbeat`: once on start, then every
`heartbeatIntervalMs` (default 60 s), and once more with `"final": true` on
`handleShutdown`. APILens uses it for app status and uptime ("reporting" while
a heartbeat arrived in the last 5 minutes), and answers with the app's remote
capture policy.

- **Which apps:** each adapter registers its `appId` and environment with the
  client (`client.registerApp(appId, environment)` for manual use).
- **Body:** `app_id`, `environment`, `instance_id` (a UUID, new per process
  start), `sdk_name`, `sdk_version`, `runtime`, `pid`, `uptime_s`, `release`,
  `commit`, `stats` (the [`client.stats()`](#sdk-health--stats) snapshot),
  and `identity` / `resources` (see [Runtime resources](#runtime-resources)).
  Never the API key.
- **Policy:** the response's `policy` (set per app in the dashboard) is applied
  to every record from then on, so capture can be turned down without a deploy.
  `client.remotePolicy` returns the policy in force. It can only make capture
  *narrower* than your local config:
  - `enabled: false` stops all records, spans and logs for the app (heartbeats continue);
  - `sample_rate` samples out more requests (base record still sent). It
    caps the rate the request is decided at, in the one decision made from
    the trace id;
  - `keep_slow_traces: false` stops slow requests keeping their spans;
    `true` never turns on what `keepSlowTraces: false` turned off;
  - `slow_trace_ms` (1000 to 600000) raises the 1 s floor under which a
    request is never slow, never lowers it;
  - `capture_headers` / `capture_request_body` / `capture_response_body`
    `false` turn those off; `true` never turns on what you disabled locally;
  - `max_payload_bytes` lowers your body cap, never raises it;
  - `resources` turns resource sampling or single collectors off and
    lengthens the sampling interval (see [Runtime resources](#runtime-resources)).

  A failed heartbeat keeps the previous policy.
- **Failures are silent:** heartbeats are never retried and never delay data
  delivery; `Retry-After` is honoured.
- **Turn it off:** `sendHeartbeat: false`, or env `APILENS_SEND_HEARTBEAT=false`.

---

## Runtime resources

Every heartbeat also carries where the process runs (`identity`) and what it
used since the previous heartbeat (`resources`, contract `v: 1`, see
[`apps/docs/ingest/heartbeat.mdx`](../../apps/docs/ingest/heartbeat.mdx)).
The SDK samples every `resourcesIntervalMs` (15 s) from an unref'd timer, so a
script still exits by itself, and sends `{min, avg, max, last}` per value.
Anything it cannot measure is left out, never sent as `0`.

| Block | What | Where |
|---|---|---|
| `process.cpu` | `cores_used` (can exceed 1) and `pct_of_limit` (of the cgroup quota, cpuset or affinity, else the host's CPUs) | `process.cpuUsage()` deltas |
| `process.memory` | RSS every sample; PSS / USS every 60 s; threads and open fds | `process.memoryUsage.rss()`, `/proc/self` (Linux) |
| `container` | CPU usage, limit and throttling; memory current, working set, anon, file, swap, limit and OOM kills; the container id | cgroup v1 / v2 (Linux) |
| `runtime.node` | Event loop delay p50 / p99 / max (ms, reset every heartbeat), event loop utilization, heap used / total, external, array buffers (every 60 s), GC count and pause time | `perf_hooks` |
| `pools` | `pg.Pool` and mysql2 pools: connections in use, idle, max and callers waiting | found by the `pg` / `mysql2` hooks |
| `processes` | Top 20 processes of the same container by RSS: pid, ppid, name, CPU %, RSS. **Never** command lines, environments or working directories | `/proc` (Linux) |

`identity` is resolved once: hostname, container id, Kubernetes pod name, uid,
namespace and node (from Downward API env vars `POD_NAME`, `POD_NAMESPACE`,
`POD_UID`, `NODE_NAME`, then files, then the hostname, marked
`hostname_guess`), platform (`k8s`, `ecs`, `cloud_run`, `app_engine`,
`heroku`, `fly`, `lambda`, `vm`, `bare`), region and the process start time.
On ECS one metadata request (1 s timeout) adds the container id.

- **Where it runs:** the main thread of each Node, Bun or Deno process.
  `worker_threads` workers do not sample (the main thread already covers the
  process); each cluster / PM2 worker is its own process and samples itself.
  Edge runtimes (Cloudflare Workers, Vercel Edge) send `capabilities: []`.
- **Serverless:** in inline flush mode the SDK samples at the end of an
  invocation, in `flushInline()`. A clock jump of more than twice the interval
  (the runtime was frozen) is flagged `freeze_gap` and never averaged into CPU.
- **Cost and safety:** a sample costs well under 0.1 % of a core; the SDK
  measures it (`sampler_cost_us`) and samples less often when it is over.
  A collector that fails five times in a row is turned off; nothing is ever
  thrown into your app.
- **Policy:** the heartbeat response's `policy.resources` can turn sampling or
  single collectors off and lengthen the interval, never the reverse.
- **Turn it off:** `captureResources: false`, or env `APILENS_CAPTURE_RESOURCES=false`
  (no timer, no `resources`; `identity` is still sent, since it is tiny and the
  server needs it to infer restarts); `captureProcessList: false` keeps
  everything but the process list.

---

## Deployment shapes

The SDK delivers from timers, so whatever is still queued when a process exits
must be flushed first. On Node the client does this itself
(`flushOnShutdown`, default on): on `beforeExit`, `SIGTERM` and `SIGINT` it
flushes the queues and sends the final heartbeat, bounded by
`shutdownTimeoutMs` (default 5 s). It never swallows the signal: when no other
listener handles it, the signal is raised again after the flush and the
process exits as it would have. When your app has its own handler, that
handler decides when to exit, so flush from it before calling `process.exit`:

```js
process.on("SIGTERM", async () => {
  await server.close();
  await client.handleShutdown({ flush: true }); // also sends the final heartbeat
  process.exit(0);
});
```

The adapters expose the client as `app.apilensClient` (Express, Koa via
`app.context.apilensClient`), `APILENS_CLIENT` (NestJS, injectable), or
`ApiLensClient.getInstance()` anywhere.

**Multi-process servers (cluster, PM2, multiple containers).** Each process has
its own client and queue and must flush its own on exit. Processes killed with
`SIGKILL` or by the OOM killer lose up to one `flushIntervalMs` (3 s) of data.
In Kubernetes, `terminationGracePeriodSeconds` (default 30 s) must exceed your
app's own shutdown time plus the flush.

<a id="serverless"></a>
**Serverless and edge (Cloudflare Workers, Vercel Edge, AWS Lambda).** The
runtime freezes or kills the process between invocations, so timers may never
run. Use **inline mode**: `flushMode: "inline"` starts no timers, and
`client.flushInline()` sends the queued records, a due heartbeat and the
metadata report.

- The Hono adapter's default, `flushMode: "auto"`, is `"inline"` on an edge
  runtime: each request's records go out at the end of the request through
  `c.executionCtx.waitUntil()` (pass `waitUntil` yourself on runtimes that
  expose it elsewhere, such as `@vercel/functions`). Without a `waitUntil` the
  work finishes before the response is returned. On Node, Bun and Deno it is
  `"background"`.
- With another adapter or no adapter (a plain Lambda handler, a queue consumer,
  a script), set `flushMode: "inline"` and `await client.flushInline()` at the
  end of each invocation. It never throws for delivery failures (they are
  retried, then dropped and counted in `client.stats()`).

In inline mode `maxRetries` defaults to 3 rather than the 300 s retry window;
keep `timeoutMs` and `maxRetries` low there so a slow ingest cannot stretch an
invocation.

**Scripts and jobs.** `await client.handleShutdown({ flush: true })` before exit.

---

## Security & privacy

- **No implicit PII.** The SDK never reads auth headers or infers a consumer —
  identity is only what you pass to `setConsumer(...)` or `getConsumer`.
- **Redaction happens before queueing.** Header values, query values and body
  fields are redacted in the middleware before the record is queued, so raw
  values never sit in the in-memory queue.
- **Sensitive headers are redacted** before they leave the process:
  `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`,
  `api-key`, `x-auth-token`, `x-amz-security-token`, and `x-csrf-token` are
  replaced with `[redacted]`. Header JSON (lower-cased names, multi-value
  headers joined with `", "`) is capped at 8 KB; when it is larger, headers
  are dropped longest-value-first until it fits.
- **Default masking patterns always apply** (no configuration needed). Each
  regex is matched case-insensitively anywhere in the *name*; matched values
  are stored as `[redacted]`:

  | Applies to | Built-in patterns (`apilens-js-sdk` exports) |
  |---|---|
  | Query params (`DEFAULT_MASK_QUERY_PARAMS`) | `auth`, `api.?key`, `secret`, `token`, `password`, `pwd` |
  | Headers (`DEFAULT_MASK_HEADER_PATTERNS`) | `auth`, `api.?key`, `secret`, `token`, `cookie` |
  | JSON body fields (`DEFAULT_MASK_BODY_FIELDS`) | `password`, `pwd`, `token`, `secret`, `auth`, `card.?number`, `ccv`, `cvv`, `cvc`, `ssn` |

  So `/search?token=abc` is stored as `/search?token=[redacted]`. Body masking
  covers string, number, object and array values at any depth (a matching
  object is masked whole); booleans and `null` stay visible.
  `redactQueryParams`, `redactHeaders` and `redactBodyFields` add your own
  patterns (strings or `RegExp`; anchor them for an exact match) on top — they
  extend the defaults, never replace them. Patterns are compiled once per
  middleware, never per request, and an invalid regex throws at startup.

  ```js
  useApiLens(app, {
    apiKey: process.env.APILENS_API_KEY,
    appId: "orders-api",
    redactQueryParams: ["^session$"],
    redactHeaders: ["^x-tenant$"],
    redactBodyFields: [/^iban$/, "^dob$"],
  });
  ```
- <a id="body-mask-callbacks"></a>**Body mask callbacks** handle what field
  patterns can't (XML, free text, per-route rules). `maskRequestBody(info, body)`
  gets `{ method, path, rawPath, headers, contentType }` (`rawPath` with the
  query already redacted, `headers` lower-cased and unredacted) and
  `maskResponseBody(info, body)` gets `{ request, statusCode, headers,
  contentType }`, plus the captured bytes as a `Buffer`. Return the body to
  store (`Buffer` or string), or `null` to store `[masked]`. Order is fixed:
  callback → your regex field patterns → built-in defaults, so the defaults
  still apply to whatever the callback returns. Fail closed: a throw, or a
  return that is not a `Buffer`/string (a `Promise` included), stores the whole
  body as `[masked]` — never the raw body.

  ```js
  useApiLens(app, {
    apiKey: process.env.APILENS_API_KEY,
    appId: "orders-api",
    maskRequestBody: (info, body) => (info.path.startsWith("/kyc") ? null : body),
    maskResponseBody: (info, body) =>
      info.statusCode >= 400 ? body : Buffer.from(body.toString().replace(/\d{4,}/g, "####")),
  });
  ```
- **Only JSON, text and form-encoded bodies are captured.** Form-encoded bodies
  are masked field by field (`password=x` is stored as `password=[redacted]`).
  Multipart uploads, binary and untyped bodies are never buffered; they are
  stored as `[<content-type>, N bytes omitted]` and the mask callbacks do not
  run for them. Change the list with `captureContentTypes` (globs,
  case-insensitive, parameters ignored).
- **Bodies are size-limited** to `requestLogging.maxPayloadBytes` (8 KB
  default). Disable body capture entirely with `captureProfile: "metadata"`,
  `requestLogging.capturePayloads: false` or `maxPayloadBytes: 0`.
- **TLS always.** The runtime's `fetch` verifies the ingest certificate.

---

## Network requirements

The SDK makes **outbound HTTPS calls only**; it never listens on a port.

| | |
|---|---|
| Egress host | `ingest.apilens.ai` (or the host in your `baseUrl`) |
| Port / protocol | `443/tcp`, HTTPS (TLS 1.2+) |
| Requests | `POST /v1/requests`, `/v1/traces`, `/v1/logs` (gzip JSON batches), `/v1/heartbeat`, `/v1/metadata` |

**Proxy.** The SDK calls the runtime's `fetch`. To go through an egress proxy,
pass a `fetchImpl` that uses one, for example undici's `ProxyAgent`:

```js
import { fetch as undiciFetch, ProxyAgent } from "undici";

const dispatcher = new ProxyAgent("http://proxy.corp:3128");
useApiLens(app, {
  apiKey: process.env.APILENS_API_KEY,
  appId: "orders-api",
  fetchImpl: (url, init) => undiciFetch(url, { ...init, dispatcher }),
});
```

**Custom CA.** If a TLS-inspecting proxy re-signs traffic with a corporate root,
start Node with `NODE_EXTRA_CA_CERTS=/etc/ssl/certs/corp-root.pem`. Do not
disable certificate verification in production.

An unreachable proxy or a certificate error is treated as a network error: the
batch is retried with backoff, then dropped and counted under
`dropCounts().retries_exhausted`. Like every SDK error, it never throws into
your app.

---

## Troubleshooting

**Nothing appears in the dashboard.**
1. Confirm the `apiKey` is valid and belongs to the expected project.
2. Confirm `appId` matches an app slug in that project.
3. Confirm `baseUrl` is correct (default `https://ingest.apilens.ai/v1`).
4. Check `client.stats()`: `lastError` names the last ingest failure, and
   `sentRecords` should grow. Pass a `logger` (or watch `console`) for SDK logs.
5. Allow a few seconds for the batching interval before data shows up.
6. Make sure the path isn't a [default exclusion](#default-exclusions)
   (`/health`, `/ping`, ...) and the request isn't `OPTIONS`.

**`apiKey is required` at startup.** Pass it, or set `APILENS_API_KEY`.

**`ApiLensClient is already initialized`.** Only one client can exist per
process: instrument each app once, or pass `client: ApiLensClient.getInstance()`.

**`422 Unprocessable Entity` from ingest.** Check the record fields; `appId` itself
is free-form (an unseen name creates the app).

**`401 Unauthorized`.** The API key is missing, revoked, or not project-scoped.

**Request bodies are empty.** Register your body parser (`express.json()`,
`@koa/bodyparser`) and check the content type is in `captureContentTypes` and
no capture profile turned bodies off.

**Spans/traces are empty.** Ensure `APILENS_CAPTURE_SPANS` isn't `false`. Spans are captured automatically for the
request and for outbound `http`/`https`/`fetch` calls made while handling it.

**Data lost on deploys.** Call `client.handleShutdown({ flush: true })` from your
`SIGTERM` handler; see [Deployment shapes](#deployment-shapes).

---

## Development

```bash
pnpm install
pnpm -F apilens-js-sdk check   # tsc --noEmit
pnpm -F apilens-js-sdk test    # vitest
pnpm -F apilens-js-sdk build   # tsup → dist/
```

Tests live in `tests/`, one file per concern: `sanitize`, `redaction`,
`body-masking`, `sampling`, `exclusions`, `routes`, `env`, `client`,
`delivery`, `heartbeat`, `metadata`, `policy`, `release`, `tracing`, and one
`<framework>.e2e` file per adapter (`hono.edge` for the edge runtime).
`tests/contract.ts` checks the heartbeat and metadata bodies against the ingest
OpenAPI document, and `readme.test.ts` checks this README's option tables
against the Python SDK's.

---

## Support

- Documentation — https://apilens.ai/docs
- Email — hello@apilens.ai
- Issues — https://github.com/apilens/apilens/issues

MIT licensed.

# API Lens — Python SDK

[![PyPI version](https://img.shields.io/pypi/v/apilenss.svg)](https://pypi.org/project/apilenss/)
[![Python versions](https://img.shields.io/pypi/pyversions/apilenss.svg)](https://pypi.org/project/apilenss/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Drop-in observability for Python HTTP services. Add one middleware and API Lens
captures every request — endpoint, latency, status, payloads — attributes it to
the consumer who made it, and stitches it into a distributed trace, then streams
it to your dashboard from a background thread that never blocks your request path.

```python
from fastapi import FastAPI
from apilens.fastapi import ApiLensMiddleware

app = FastAPI()
app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api")
```

That is the whole setup. No agent, no sidecar, no code changes to your handlers.

---

## Table of contents

- [Install](#install)
- [The two values you need](#the-two-values-you-need)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Framework integrations](#framework-integrations)
  - [FastAPI](#fastapi) · [Django](#django) · [Flask](#flask) · [Starlette](#starlette) · [Other ASGI apps](#other-asgi-apps)
- [Consumer attribution](#consumer-attribution)
- [Request attributes](#request-attributes)
- [Distributed tracing](#distributed-tracing)
- [Releases](#releases)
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
- [OpenTelemetry interoperability](#opentelemetry-interoperability)
- [Troubleshooting](#troubleshooting)
- [Support](#support)

---

## Install

The distribution is `apilenss`; the import package is `apilens`.

```bash
pip install apilenss
```

Framework extras pull in the matching web framework if you don't already depend on it:

```bash
pip install 'apilenss[fastapi]'     # or [flask] / [django] / [starlette] / [litestar] / [blacksheep]
pip install 'apilenss[all]'         # everything
```

Runtime resources work without extra dependencies (they read `/proc` and the
cgroup files on Linux). The optional `resources` extra adds
[psutil](https://pypi.org/project/psutil/), which fills in process RSS, thread
and fd counts on macOS and other non-Linux systems:

```bash
pip install 'apilenss[resources]'
```

Requires Python 3.10+. The only hard dependencies are `opentelemetry-api` and
`opentelemetry-sdk`.

---

## The values you need

| Value | What it is | Where to find it |
|-------|-----------|------------------|
| `api_key` | **Project-level** key. One key works for every app in the project — the server derives the project from the key. | Project → API keys, in the [dashboard](https://app.apilens.ai). |
| `app_id` | *Optional.* Name of the app (service) you're instrumenting, e.g. `"orders-api"` or `"Orders API"` — the server normalizes it to a slug and creates apps it hasn't seen. Falls back to env `APILENS_APP_ID`, then `OTEL_SERVICE_NAME`; with none set, data goes to the project's default app. | Any name you choose, or the app's page in the dashboard. |

`project_slug` is **optional** — you only pass it if you want the SDK to assert
the key belongs to a specific project. `base_url` defaults to
`https://ingest.apilens.ai/v1`.

> Keep the API key out of source. Read it from the environment (`APILENS_API_KEY`)
> or your secrets manager.

---

## Quick start

```python
import os
from fastapi import FastAPI
from apilens.fastapi import ApiLensMiddleware

app = FastAPI()

app.add_middleware(
    ApiLensMiddleware,
    api_key=os.environ["APILENS_API_KEY"],
    app_id="orders-api",
    capture_profile="metadata",  # metadata | redacted | full
)
```

Deploy, send traffic, and requests appear in the dashboard within a few seconds.
`capture_profile="metadata"` sends no headers or bodies, the recommended first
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
                                 │  background daemon thread
                                 ▼  (batch of 200, or every 3s)
                    POST /requests  ·  POST /traces
                                 ▼
                        API Lens ingest ─▶ dashboard
```

1. **Capture is synchronous but trivial.** The middleware wraps the request,
   records method, path, status, latency, byte sizes, client IP, user-agent,
   consumer identity, and (optionally) payloads/headers, then hands the finished
   record to an in-memory queue. It does not touch the network on the request path.
2. **Delivery is asynchronous.** A background daemon thread drains the queue in
   batches (default 200 records, or every 3 seconds, whichever comes first) and
   POSTs them to the ingest endpoint with retries and exponential backoff.
3. **It fails safe.** If the ingest endpoint is unreachable the queue absorbs the
   backlog up to `max_queue_size` (default 10,000) records and `max_queue_bytes`
   (default 64 MB) and drops the **oldest** records once either is reached — your app keeps serving traffic regardless. Nothing the SDK
   does can raise into your handler.
4. **Requests and spans share the pipeline.** Request records go to `/requests`;
   [trace spans](#distributed-tracing) go to `/traces` on the same batching client.

The framework integrations flush the queue on graceful shutdown (ASGI lifespan
or `atexit`, bounded by `shutdown_timeout`); see
[Deployment shapes](#deployment-shapes). With a bare client, call
`client.shutdown(flush=True)` yourself.

---

## Endpoint grouping (path templating)

`GET /product/123` and `GET /product/324` are the **same endpoint**, so the SDK
groups them under the route template `GET /product/{id}` instead of exploding
into one endpoint per id. It does this the accurate way — by reading the
**matched route** from your framework:

| Framework | Source of the template |
| --- | --- |
| FastAPI / Starlette | matched `route.path` |
| Flask | `url_map` rule (`/product/<int:id>` → `/product/{id}`) |
| Django / django-ninja | `resolver_match.route` |
| Litestar | route handler path |
| BlackSheep | matched route pattern |

The **exact URL** (`/product/123`) is preserved separately and shown in the
request log — you lose nothing.

When no route matches (an unhandled URL, a raw ASGI app), the SDK falls back to
a conservative heuristic that parametrizes id-looking segments (integers,
UUIDs, ULIDs, long hashes) — e.g. `/product/123` → `/product/{id}`. Disable the
fallback with `parametrize_paths=False` on the middleware, or globally:

```bash
export APILENS_PARAMETRIZE_PATHS=false
```

---

## Framework integrations

| Framework | Module | Mechanism | Tracing |
|-----------|--------|-----------|:-------:|
| FastAPI | `apilens.fastapi` | ASGI middleware | ✅ |
| Starlette | `apilens.starlette` | ASGI middleware | ✅ |
| Django (DRF / Ninja) | `apilens.django` | Django middleware | ✅ |
| Flask | `apilens.flask` | WSGI middleware | ✅ |
| Litestar / BlackSheep / any ASGI | `apilens.client.middleware` | ASGI middleware | ✅ |

### FastAPI

```python
from fastapi import FastAPI
from apilens.fastapi import ApiLensMiddleware

app = FastAPI()
app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api")
```

The middleware constructs and owns the client. To tune it, pass extra keywords
(`base_url`, `env`, `verify_tls`, `log_request_body`, `log_response_body`,
`max_payload_bytes`, `get_consumer`) — see the [configuration reference](#configuration-reference).

### Django

Django REST Framework and Django Ninja both work through one middleware.

```python
# settings.py
MIDDLEWARE = [
    # ... your middleware ...
    "apilens.django.ApiLensDjangoMiddleware",
]

APILENS_API_KEY = os.environ["APILENS_API_KEY"]
APILENS_APP_ID  = "orders-api"
```

All other options are optional `APILENS_*` settings (see the
[Django settings table](#django-settings)).

### Flask

```python
from flask import Flask
from apilens import ApiLensClient, ApiLensConfig
from apilens.flask import instrument_flask

app = Flask(__name__)
client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
instrument_flask(app, client, app_id="orders-api")
```

### Starlette

```python
from starlette.applications import Starlette
from apilens import ApiLensClient, ApiLensConfig
from apilens.starlette import instrument_app

app = Starlette()
client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
instrument_app(app, client, app_id="orders-api")
```

### Other ASGI apps

**Litestar:**

```python
from litestar import Litestar
from apilens import ApiLensClient, ApiLensConfig, ApiLensPlugin

client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
app = Litestar(
    route_handlers=[...],
    plugins=[ApiLensPlugin(client=client, app_id="orders-api")],
)
```

**BlackSheep:**

```python
from blacksheep import Application
from apilens import ApiLensClient, ApiLensConfig
from apilens.blacksheep import instrument_app

client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
app = Application()
instrument_app(app, client, app_id="orders-api")
```

**Any other ASGI framework** — wrap the app with the generic middleware:

```python
from apilens import ApiLensClient, ApiLensConfig
from apilens.client.middleware import ApiLensASGIMiddleware

client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
app = ApiLensASGIMiddleware(app, client=client, app_id="orders-api")
```

---

## Consumer attribution

API Lens **never infers who the caller is.** It does not read your `Authorization`
header, decode JWTs, or inspect sessions. You attach the identity explicitly,
once your own auth has resolved it — so you decide exactly what identity (if any)
leaves your process.

Use `set_consumer(...)` (alias `track_consumer`). The `request` argument is
optional: omit it when you call from a lifecycle hook that runs before the
request object is in scope.

| Argument | Type | Notes |
|----------|------|-------|
| `identifier` | `str` | **Required.** Stable id — user id, email, API-key prefix, tenant id. |
| `name` | `str \| None` | Human-readable label shown in the dashboard. |
| `group` | `str \| None` | Team, plan tier, org, or role — used for grouping. |

**FastAPI / Starlette — dependency or per-request:**

```python
from fastapi import Depends, FastAPI, Request
from apilens.fastapi import ApiLensMiddleware, set_consumer

app = FastAPI()
app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api")

async def identify(request: Request):
    user = getattr(request.state, "user", None)   # set by YOUR auth
    if user:
        set_consumer(request, identifier=user.id, name=user.username, group=user.org)

@app.get("/orders")
async def list_orders(_: None = Depends(identify)):
    ...
```

**Flask — `before_request` (no request argument needed):**

```python
from flask import g
from apilens.flask import set_consumer

@app.before_request
def identify():
    if g.current_user:
        set_consumer(
            identifier=g.current_user["email"],
            name=g.current_user.get("name"),
            group=g.current_user.get("role"),
        )
```

**Django — centralized resolver in settings:**

```python
# settings.py
def get_consumer(request):
    if request.user.is_authenticated:
        return {
            "identifier": request.user.email,
            "name": request.user.get_full_name(),
            "group": getattr(request.user, "role", ""),
        }
    return None

APILENS_GET_CONSUMER = get_consumer          # or a dotted path: "myapp.consumers.get_consumer"
```

Or inline from a view — an explicit `set_consumer(...)` call always wins over the
resolver:

```python
from apilens.django import set_consumer

def my_view(request):
    if request.user.is_authenticated:
        set_consumer(request, identifier=request.user.email)
```

You can also pass a plain string, a dict, or your user object directly; the SDK
normalizes `id`/`identifier`, `name`/`username`, and `group`/`role` fields.

---

## Request attributes

Attach your own metadata to the request being handled — a tenant, a plan, a
feature flag — with `set_request_attribute(key, value)`. Call it anywhere in
the handler (or code it calls); the SDK picks the values up when the response
is captured:

```python
import apilens

@app.get("/orders")
async def list_orders(user=Depends(current_user)):
    apilens.set_request_attribute("tenant.id", user.tenant_id)
    apilens.set_request_attribute("beta", True)
    ...
```

Attributes are sent as the `attributes` JSON object on the request record,
added to the request's server span, and passed to `mask_request_body` /
`mask_response_body` callbacks as `info.attributes`. Values must be `str`,
`int`, `float` or `bool`. Each request holds at most **32** keys and string
values are capped at **256** characters; extra keys are dropped and long
values truncated, with a one-time warning on the `apilens` logger. Calling it
outside an instrumented request does nothing.

---

## Distributed tracing

Every instrumented request is automatically the root of a trace. With zero extra
code you get:

- a **root span** per request (`"GET /orders"`), timed and status-aware;
- **child spans for outbound HTTP** made with `requests` or `httpx`, with the W3C
  `traceparent` header injected so downstream services join the same trace;
- **cross-service stitching** — an inbound `traceparent` is continued, so a call
  chain across several of your services shows up as one waterfall in the dashboard.

Spans are captured **entirely automatically** — there is no manual span API.
A normal request shows its server span (plus any auto-instrumented outbound HTTP
spans) in the waterfall; nothing to wire up.

### Automatic error capture

When a request **raises an unhandled exception** or **returns a 5xx**, APILens
automatically records one ERROR message on that request's trace — with the
exception type, message, and full traceback — and marks the span as errored.
It shows up under **Trace messages** in the dashboard, lined up with the span.

```python
@app.get("/orders/{order_id}")
async def get_order(order_id: str):
    order = await db.fetch_order(order_id)   # if this raises, the trace
    return order                             # carries the exception + traceback
```

Nothing to call — a clean request has no trace messages; a failing one does.

### Logged exceptions

Exceptions your code handles and logs never reach the middleware, so the
middleware also installs `apilens.logging.ApiLensHandler` on the root logger at
level `ERROR`. `logger.exception(...)` (any record with `exc_info`) becomes an
`apilens.exception` log with the full exception, on the current request's
trace; other `ERROR`/`CRITICAL` records become plain error logs. Records logged
outside a request are shipped too, without a trace id. The SDK's own `apilens`
loggers are ignored, and an exception the middleware already reports is not
sent twice.

```python
try:
    charge(order)
except PaymentError:
    logger.exception("charge failed")   # full stack on this request's trace
```

`capture_logs` sets the lowest level shipped: `"errors"` (the default),
`"warning"`, `"info"` or `"debug"`; `"off"` turns it off (Django:
`APILENS_CAPTURE_LOGS = "info"`, env: `APILENS_CAPTURE_LOGS=info`). A record
must still pass its own logger's level. Inside a request each log carries the
request's span id (`request_span_id`), so the Logs page shows the request and
its payload next to the log. A record logged with arguments
(`logger.info("order %s paid", 42)`) keeps its format string as the message
template and the arguments as `message.parameter.<n>`; `extra=` fields become
attributes, numbers stay numbers.

### Database spans

While spans are on, every SQL statement run during a request becomes a child
`db` span with `db.system`, `db.operation` and `db.statement`, its duration and,
when it raised, `error.type`. Covered: SQLAlchemy (engine events), the Django
ORM (`connection.execute_wrapper`), psycopg 3 and asyncpg. The statement is
obfuscated before it leaves the app: every literal (strings, numbers,
comments) becomes `?` and it is capped at 2 KiB; bound parameters are never
read. Turn them off with `capture_db_spans=False` (Django:
`APILENS_CAPTURE_DB_SPANS = False`, env: `APILENS_CAPTURE_DB_SPANS=false`).

### Propagating the trace

`apilens.current_trace_id()`, `current_span_id()`, and `current_traceparent()`
return the active context (empty strings outside a request). Use
`current_traceparent()` if you propagate the trace across a boundary the SDK
doesn't patch (a message queue, a gRPC call, a manually built client). Send
`apilens.current_tracestate()` as the `tracestate` header next to it, so the
service on the other side samples the trace at the same rate.

### Turning tracing on and off

Tracing is on by default (with or without an `app_id`). Request analytics keep
working with tracing off — you just stop emitting spans (and the outbound-HTTP
auto-instrumentation). Exceptions are still captured: a failing request still
sends its exception log, carrying the trace id but no span id.

**Per integration** — pass `capture_spans=False`:

```python
# FastAPI
app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api", capture_spans=False)

# Flask / Starlette / Litestar / BlackSheep helpers all take capture_spans too
instrument_flask(app, client, app_id="orders-api", capture_spans=False)
```

```python
# Django — settings.py
APILENS_CAPTURE_SPANS = False
```

**Globally, without a code change** — set the environment variable (accepts
`0`/`false`/`no`/`off`). This is a kill-switch: it can only turn tracing **off**,
and it overrides any `capture_spans=True` in code, so ops can disable trace
ingestion for a whole process or fleet:

```bash
export APILENS_CAPTURE_SPANS=false
```

### Background jobs

Work that no request started can be the root of a trace of its own:

```python
import apilens

with apilens.job("nightly_digest"):
    summarise_everything()

@apilens.job("embed_documents")
def embed(batch): ...
```

The job gets a root `job` span named after it, over the spans recorded
inside. Inside a request the request stays the root. A Celery task is a job
root too, linked to the request that enqueued it.

---

## Releases

Every request, log and span carries a `release` and a `commit`. A release
shows up in APILens as soon as its first record arrives, with its health,
adoption and the issues it introduced. No extra call is needed.

Set the release in code, or leave it empty and let the SDK find it:

```python
from apilens.client import ApiLensConfig

ApiLensConfig(api_key="...", release="2026.12.14", commit="4f2a9c1")
```

### Release detection

When `release` / `commit` are not configured, the SDK reads them from the
environment, in this order:

| Order | Variable | Set by | Used for |
|---|---|---|---|
| 1 | `APILENS_RELEASE` | you | release |
| 2 | `APILENS_COMMIT` | you | commit, release |
| 3 | `GIT_COMMIT` | Jenkins, generic | commit, release |
| 4 | `SOURCE_VERSION` | Heroku buildpacks, AWS CodeBuild | commit, release |
| 5 | `RENDER_GIT_COMMIT` | Render | commit, release |
| 6 | `VERCEL_GIT_COMMIT_SHA` | Vercel | commit, release |
| 7 | `HEROKU_BUILD_COMMIT` | Heroku | commit, release |
| 8 | `HEROKU_SLUG_COMMIT` | Heroku (dyno metadata) | commit, release |
| 9 | `GITHUB_SHA` | GitHub Actions | commit, release |
| 10 | `RAILWAY_GIT_COMMIT_SHA` | Railway | commit, release |
| 11 | `CODEBUILD_RESOLVED_SOURCE_VERSION` | AWS CodeBuild | commit, release |
| 12 | `CIRCLE_SHA1` | CircleCI | commit, release |
| 13 | `CI_COMMIT_SHA` | GitLab CI | commit, release |
| 14 | `BITBUCKET_COMMIT` | Bitbucket Pipelines | commit, release |
| 15 | `COMMIT_REF` | Netlify | commit, release |
| 16 | `GAE_DEPLOYMENT_ID` | Google App Engine | release only |
| 17 | `K_REVISION` | Cloud Run, Knative | release only |
| 18 | `FLY_IMAGE_REF` | Fly.io | release only |

The first non-empty value wins. `commit` reads rows 2 to 15. `release` reads
row 1, then the same commit rows, then the platform deploy ids (rows 16 to 18,
used only when no commit SHA is set). So with nothing configured, a GitHub
Actions build reports its `GITHUB_SHA` as both release and commit. A value you
pass in code always wins over the environment.

To attach commits, a URL and exact deploy times to a release, run the
[`apilens/action-release`](../action-release) GitHub Action or call
`POST /v1/releases` from CI.

## Configuration reference

### `ApiLensConfig`

Passed to `ApiLensClient(ApiLensConfig(...))`, or expressed as keyword arguments /
`APILENS_*` settings by the framework helpers.

| Field | Default | Description |
|-------|---------|-------------|
| `api_key` | — (required) | Project-level API key. |
| `project_slug` | `""` | Optional. If set, the server validates the key belongs to it. |
| `base_url` | `https://ingest.apilens.ai/v1` | Ingest endpoint. |
| `environment` | `"production"` | Environment label (e.g. `production`, `staging`, `dev`). |
| `batch_size` | `200` | Records per POST (also the flush trigger). Backend max is 1000. |
| `max_batch_bytes` | `4 * 1024 * 1024` | Byte cap on one POST's JSON body (uncompressed). A batch is cut at `batch_size` records or `max_batch_bytes`, whichever comes first. Minimum 16 KB; keep it under the ingest edge's 16 MB limit. See [batch sizing](#reliability--performance). |
| `flush_interval` | `3.0` | Seconds between automatic flushes. |
| `mode` | `"thread"` | `"thread"`: a background daemon thread flushes every `flush_interval`. `"inline"`: no thread is started; `client.flush()` sends synchronously and the ASGI/WSGI middlewares call it right after each response is sent. Empty falls back to env `APILENS_MODE`, then `"thread"`. See [serverless](#serverless). |
| `timeout` | `5.0` | Per-request HTTP timeout, in seconds. |
| `max_queue_size` | `10_000` | Record cap per queue; oldest records drop once full. |
| `max_queue_bytes` | `64 * 1024 * 1024` | Memory cap shared by the request, span and log queues (estimated bytes); oldest records drop once exceeded. |
| `max_retry_seconds` | `300.0` | How long a batch that failed with 408, 429, 5xx or a network error keeps being retried (it goes back to the front of its queue; full-jitter exponential backoff, or the server's `Retry-After`) before it is dropped as `retries_exhausted`. |
| `max_retries` | `None` | Deprecated alias of `max_retry_seconds`: when set, the window is the longest wait that many backoff retries used to take (`0` never retries). |
| `compress` | `True` | gzip each batch (level 5, `Content-Encoding: gzip`) on the background flush thread; falls back to plain JSON if compression fails. `False` sends plain JSON. |
| `verify_tls` | `True` | Verify the ingest server's TLS certificate. |
| `ca_bundle_path` | `""` | Custom CA bundle (PEM) for TLS verification; replaces the system trust store. |
| `proxy_url` | `""` | Egress proxy for ingest traffic, e.g. `http://proxy.corp:3128` or `http://user:pass@proxy.corp:3128`. Falls back to env `APILENS_PROXY`, then `HTTPS_PROXY` / `HTTP_PROXY`. See [network requirements](#network-requirements). |
| `enabled` | `True` | Master switch; `False` disables capture and the worker entirely. |
| `send_metadata` | `True` | Report framework, versions, route templates and the effective capture config once per process start (`POST /v1/metadata`). Env `APILENS_SEND_METADATA=false` also turns it off. See [App metadata](#app-metadata). |
| `send_heartbeat` | `True` | Send `POST /v1/heartbeat` on start, every `heartbeat_interval` and on shutdown; its response carries the remote capture policy. Env `APILENS_SEND_HEARTBEAT=false` also turns it off. See [Heartbeat](#heartbeat). |
| `heartbeat_interval` | `60.0` | Seconds between heartbeats. Minimum 10 (ingest answers 429 to faster ones). |
| `app_id` | `""` | App to send heartbeats for when the client is used without a middleware (middlewares register their own `app_id`). |
| `capture_resources` | `True` | Sample runtime resources (process CPU and memory, container cgroup CPU/memory/limits, GC, DB pools, the container's top processes) on a daemon thread and send them in each heartbeat's `resources` block. Env `APILENS_CAPTURE_RESOURCES`. The remote policy can only narrow it. See [Runtime resources](#runtime-resources). |
| `resources_interval` | `15.0` | Seconds between resource samples (minimum 15). A remote `min_interval_s` can lengthen it, never shorten it. Env `APILENS_RESOURCES_INTERVAL`. |
| `capture_process_list` | `True` | Include the top 20 processes of the SDK's own container by RSS (`pid`, `ppid`, `comm`, CPU, RSS; never command lines or environments), every 60 s, Linux only. Env `APILENS_CAPTURE_PROCESS_LIST`. |
| `capture_dependencies` | `True` | Count every database statement and outbound HTTP call a request makes, per dependency (system, database or host, operation), and send the counts and time on the request record. Never sampled, so time per dependency is exact at any `sample_rate`. Needs `capture_spans`. |
| `keep_slow_traces` | `True` | A request slower than twice its endpoint's recent p95, and slower than 1 s, keeps its spans even when `sample_rate` dropped its detail. Its headers and bodies stay dropped. |
| `on_stats` | `None` | `(ClientStats) -> None`, called on the flush thread every `flush_interval` with a stats snapshot, e.g. to export to Prometheus or StatsD. Exceptions are logged at DEBUG and ignored. See [SDK health & stats](#sdk-health--stats). |
| `retry_backoff_base` / `retry_backoff_max` | `0.25` / `5.0` | Base and ceiling, in seconds, of the exponential retry backoff. |
| `mask_log_record` | `None` | `(LogRecord) -> LogRecord \| None` applied to every log record (auto error-trace logs) before it is queued: edit and return it, or return `None` to drop it. Built-in `key=value` masking runs afterwards; a callback that raises drops the record. |
| `release` / `commit` | `""` | Release and commit stamped on every record. Empty auto-detects from `APILENS_RELEASE` / `APILENS_COMMIT`, then the commit SHA your CI or platform sets. See [Release detection](#release-detection). |
| `user_agent` | `"apilenss/<version>"` | `User-Agent` header the SDK sends to ingest. |
| `ingest_path` / `spans_path` / `logs_path` | `"/requests"` / `"/traces"` / `"/logs"` | Endpoint paths, relative to `base_url`. |
| `metadata_path` / `heartbeat_path` | `"/metadata"` / `"/heartbeat"` | Metadata and heartbeat endpoint paths, relative to `base_url`. |

### Capture profiles

`capture_profile` picks a whole capture posture in one greppable word. It sets
the *defaults* of the capture flags below; any flag you set explicitly (as a
keyword argument, its own `APILENS_*` env var or Django setting) wins over the
preset.

| Profile | Headers | Request / response bodies | Validation errors | Body cap |
|---|---|---|---|---|
| `metadata` | off | off | off | — |
| `redacted` | on, sensitive values masked | on, [default masking](#security--privacy) | on | 16 KB |
| `full` (default) | on, sensitive values masked | on, [default masking](#security--privacy) | on | 64 KB |

Under every profile the base record (method, route, status, latency, sizes,
consumer, IP, user agent, trace id) is sent, so dashboards and metrics stay
exact, and the built-in masking patterns always apply.

**Default posture.** Without a profile the SDK behaves as `full`, unchanged for
backwards compatibility. For a **first production rollout we recommend
`metadata`**; move to `redacted` once you have checked what your payloads
contain.

```python
app.add_middleware(
    ApiLensMiddleware,
    api_key=os.environ["APILENS_API_KEY"],
    app_id="orders-api",
    capture_profile="metadata",   # metadata | redacted | full
    log_response_body=True,       # an explicit flag wins over the preset
)
```

Env var: `APILENS_CAPTURE_PROFILE=metadata`; Django: `APILENS_CAPTURE_PROFILE =
"metadata"`. Precedence: explicit flag > the flag's env var / Django setting >
`capture_profile` > default. An unknown profile name raises `ValueError` at
startup.

### Middleware options

Accepted by `ApiLensASGIMiddleware` / `ApiLensWSGIMiddleware`, and by the
`ApiLensMiddleware` / `instrument_*` helpers.

| Option | Default | Description |
|--------|---------|-------------|
| `app_id` | `""` | Which app the traffic belongs to (free-form name). Fallback: `APILENS_APP_ID` → `OTEL_SERVICE_NAME` → the project's default app. The choice is logged once at INFO, e.g. `APILens: app "orders-api" (from APILENS_APP_ID)`. |
| `environment` | client's | Override the environment label per app. |
| `enable_request_logging` | `True` | Master switch for header and body capture; `False` keeps only the base record. |
| `capture_profile` | `None` (= `full`) | `"metadata"`, `"redacted"` or `"full"`; sets the defaults of the capture flags (see [capture profiles](#capture-profiles)). |
| `capture_payloads` | `True` | Capture request/response bodies (size-limited). |
| `capture_headers` | `True` | Capture request/response headers (sensitive values redacted). |
| `log_request_body` / `log_response_body` | `True` | Toggle each body independently. |
| `max_payload_bytes` | `65536` | Per-body capture cap; set `0` to disable body capture. |
| `capture_validation_errors` | `True` | Parse 400/422 framework validation responses into `validation_errors` (`loc`, `msg`, `type` only). ASGI and Django. |
| `capture_locals` | `False` | Add a `Locals:` section per frame to exception traces: innermost 10 frames, up to 20 names each, `repr` capped at 256 chars, sensitive names and `key=value` pairs masked. Modules, functions and classes are skipped. Always off under the `metadata` and `redacted` profiles. Python only. |
| `capture_source_context` | `True` | Add a `Context:` section per frame to exception traces: up to 5 source lines before and after the line that ran, for the innermost 10 frames, each line capped at 200 chars and masked like log text. Always off under the `metadata` and `redacted` profiles. Python only. |
| `capture_content_types` | `DEFAULT_CAPTURE_CONTENT_TYPES` | Media-type globs whose bodies are captured (default `application/json`, `application/*+json`, `text/*`, `application/x-www-form-urlencoded`); replaces the defaults. Other bodies are never buffered and are stored as `[<content-type>, N bytes omitted]`. |
| `capture_spans` | `True` | Emit trace spans for this app. |
| `capture_db_spans` | `True` | Database statements become `db` spans (needs `capture_spans`). |
| `capture_logs` | `"errors"` | Lowest level of log records shipped (with `logger.exception` stacks): `"errors"`, `"warning"`, `"info"`, `"debug"`; `"off"` disables. |
| `service_name` | `app_id` | Service name shown on spans. |
| `get_consumer` | `None` | Optional resolver callback (see [consumer attribution](#consumer-attribution)). |
| `mask_request_body` / `mask_response_body` | `None` | `(info, body: bytes) -> bytes \| None` callbacks on the captured (truncated) raw body; see [body mask callbacks](#security--privacy). |
| `flush_on_shutdown` | `True` | Flush the queue on ASGI lifespan shutdown / process exit (see [Deployment shapes](#deployment-shapes)). `APILENS_FLUSH_ON_SHUTDOWN=false` (env var) disables it. |
| `shutdown_timeout` | `5.0` | Upper bound, in seconds, on how long the shutdown flush may block. |
| `exclude_paths` | `None` | Regexes for paths to skip entirely (no record, span or log), e.g. `[r"^/health$"]`. Matched case-insensitively against the path without query string. `APILENS_EXCLUDE_PATHS` (comma-separated env var) adds to it. An invalid regex raises at startup. |
| `exclude_user_agents` | `None` | Regexes for `User-Agent` values to skip entirely, e.g. `[r"^uptimerobot"]`. Case-insensitive `re.search`. `APILENS_EXCLUDE_USER_AGENTS` (comma-separated env var) adds to it. |
| `default_exclusions` | `True` | Skip the [built-in health/probe exclusions](#default-exclusions) (applied before `exclude_paths`). `False` turns them off; your own `exclude_paths` / `exclude_user_agents` still apply. |
| `sample_rate` | `1.0` | Fraction (0.0–1.0) of requests whose detail — headers, bodies, spans, auto error log — is kept. Failed requests (exception or 5xx) are always kept. See [sampling](#sampling). A value outside the range raises at startup. |
| `sample_on_request` | `None` | `(RequestInfo) -> bool \| float \| None` evaluated before the handler; overrides `sample_rate` per request. See [sampling](#sampling). |
| `sample_on_response` | `None` | `(ResponseInfo) -> bool \| float \| None` evaluated after the response; can drop a kept request's detail, never un-drop one, and never drops a failed request. See [sampling](#sampling). |
| `continue_trace_sampling` | `True` | When the caller sent its sample rate (`tracestate: apilens=r:<rate>`), decide with that rate instead of `sample_rate`, so every service keeps or drops the same traces. `False`: always decide with this service's own `sample_rate`. |
| `route_resolver` | `None` | `(scope_or_environ) -> str \| None` returning the route template for a request; overrides the framework template. See [endpoint grouping](#endpoint-grouping-path-templating). |
| `parametrize_paths` | `True` | Heuristic templating fallback (`/orders/123` → `/orders/{id}`) when no framework template is known. `APILENS_PARAMETRIZE_PATHS=false` (env var) disables it. |

### Sampling

Sampling never changes metrics. Every request still sends its base record
(method, path, status, latency, sizes, consumer, IP, user agent, trace id), so
traffic counts, error rates and latency percentiles stay exact. With
`sample_rate=0.1`, about 90% of requests are sent with `sampled=false` and no
headers, bodies, spans or error log. Their request bodies are never buffered.

Errors are never sampled. A request whose handler raised, or that answered
5xx, is always kept with its spans and exception log, whatever `sample_rate`,
`sample_on_request` or `sample_on_response` decided. If it had been sampled out
at request start it is sent with the headers and response body your settings
allow (its request body was not buffered). Only a remote `enabled=false`
policy turns this off.

`1.0` (the default) sends exactly what earlier SDK versions sent, and `0.0`
sends the base record only. A sampled-out request still continues the
caller's `traceparent` and propagates it downstream.

The decision is made from the trace id, not a random draw, so every service
that sees the same trace at the same rate makes the same choice and a trace is
kept or dropped as a whole. The service that starts a trace sends its rate on
outbound calls (`tracestate: apilens=r:<rate>`, next to `traceparent`), and a
service that receives it decides with that rate instead of its own
`sample_rate`, then passes it on. Set `continue_trace_sampling=False` to
always decide with the local `sample_rate`. The remote policy still caps the
rate each service decides at. The outbound `traceparent` ends in `-01` when
this request's detail was kept at request start and `-00` when it was not.

Each span carries the `sample_rate` its request was kept at, when that is
below 1, so the server can estimate totals from sampled spans. It is 1 (not
sent) for a failed request, for a slow request kept by `keep_slow_traces`,
and when sampling is off. A probability returned by `sample_on_request` or
`sample_on_response` is also decided from the trace id.

The remote policy can turn `keep_slow_traces` off and raise the 1 s slow
floor (`slow_trace_ms`); it can never turn slow keeping on or lower the floor.

`sample_on_request` decides per request, at request start — before the handler
runs and before any body is buffered. It receives an `apilens.RequestInfo`
(`method`, `path`, `query`, `user_agent`, `headers`, `client_ip`; the query and
headers are unredacted since nothing has left the app yet) and returns:

- `True` / `False` — final: keep / drop this request's detail.
- a float — the probability of keeping it (clamped to 0.0–1.0).
- `None` — fall back to `sample_rate`.

```python
def sample(info):
    if info.path.startswith("/admin"):
        return True          # always keep
    if info.user_agent.startswith("kube-probe"):
        return False         # never keep detail
    return None              # use sample_rate

app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api",
                   sample_rate=0.1, sample_on_request=sample)
```

An exception raised by the callback never reaches your handler: it is logged
once (logger `apilens`) and treated as `None`. As with `sample_rate`, a
sampled-out request still sends its base record.

`sample_on_response` runs after the response, once the route, status and
consumer are known. It receives an `apilens.ResponseInfo`:

| Field | Meaning |
|---|---|
| `route` | Endpoint the request is grouped under (route template, e.g. `/orders/{id}`) |
| `raw_path`, `method`, `path` | The exact URL (sensitive query values redacted), method and path |
| `status_code`, `headers` | Response status and headers (lower-cased names) |
| `response_time_ms` | Latency, the same value the request record carries |
| `consumer_id`, `consumer_name`, `consumer_group` | The resolved consumer (empty when none) |
| `attributes` | Custom attributes set with `apilens.set_request_attribute` |
| `sampled` | The request-stage decision (`sample_rate` / `sample_on_request`) |
| `request` | The `RequestInfo` (query, request headers, client IP) |

It returns the same answers as `sample_on_request`: `True` / `False` keep or
drop the detail, a float is the probability of keeping it, and `None` keeps the
request-stage decision. It cannot bring back a request that was sampled out at
request stage (its headers and bodies were never captured): for those it still
runs, with `sampled=False`, but the request stays out. Exceptions are logged
once and treated as `None`. Child spans of a request are held until it answers.
It is not consulted for failed requests (an exception or a 5xx): those are
always kept.

Keep the detail of failed requests only:

```python
def sample(info):
    return info.status_code >= 400

app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api",
                   sample_on_response=sample)
```

Drop internal consumers and keep 10% of the free tier (the tier set by your
handler with `apilens.set_request_attribute("tenant.tier", ...)`):

```python
def sample(info):
    if info.consumer_group == "internal":
        return False         # never keep detail
    if info.attributes.get("tenant.tier") == "free":
        return 0.1           # keep 10%
    return None              # keep the request-stage decision

app.add_middleware(ApiLensMiddleware, api_key="apilens_xxx", app_id="orders-api",
                   sample_on_response=sample)
```

### Default exclusions

Unless `default_exclusions=False` (Django: `APILENS_DEFAULT_EXCLUSIONS = False`), requests matching any of these are skipped entirely (no record, span or log), before `exclude_paths` is checked. All patterns are case-insensitive `re.search` regexes; paths are matched without the query string.

Paths (`DEFAULT_EXCLUDED_PATHS` in `apilens/client/_exclusions.py`):

```
/_?healthz?$
/_?health[\-_]?checks?$
/_?heart[\-_]?beats?$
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
health[\-_ ]?check
microsoft-azure-application-lb
googlehc
kube-probe
```

### Environment variables

Every capture, masking, sampling and exclusion option can be set from the
environment, on every framework, so a kill switch or a new redaction pattern
never needs a code change. Precedence: **explicit keyword argument > env var >
default**. Django reads the same names from settings first: a Django setting
wins over the env var, the env var over the default.

Booleans accept `1`/`0`/`true`/`false` (also `yes`/`no`/`on`/`off`, any case).
Lists are comma-separated (`APILENS_REDACT_BODY_FIELDS=^password$,^ssn$`); a
regex that needs a literal comma must be passed as a list in code. Unset or
empty variables are ignored; an unparseable value raises `ValueError` naming
the variable at startup. `apilens.client._env.load_env_config()` returns the
parsed values as a dict.

| Variable | Option | Type | Default |
|---|---|---|---|
| `APILENS_API_KEY` | `api_key` | string | — (required) |
| `APILENS_APP_ID` | `app_id` | string | `""` |
| `APILENS_ENVIRONMENT` | `environment` | string | `"production"` |
| `APILENS_BASE_URL` | `base_url` | string | `https://ingest.apilens.ai/v1` |
| `APILENS_ENABLED` | `enabled` | bool | `true` |
| `APILENS_CAPTURE_PROFILE` | `capture_profile` | `metadata`, `redacted` or `full` | none (= `full`) |
| `APILENS_CAPTURE_HEADERS` | `capture_headers` | bool | `true` |
| `APILENS_CAPTURE_PAYLOADS` | `capture_payloads` | bool | `true` |
| `APILENS_LOG_REQUEST_BODY` | `log_request_body` | bool | `true` |
| `APILENS_LOG_RESPONSE_BODY` | `log_response_body` | bool | `true` |
| `APILENS_MAX_PAYLOAD_BYTES` | `max_payload_bytes` | int | `65536` |
| `APILENS_CAPTURE_VALIDATION_ERRORS` | `capture_validation_errors` | bool | `true` |
| `APILENS_CAPTURE_LOCALS` | `capture_locals` | bool | `false` |
| `APILENS_CAPTURE_SOURCE_CONTEXT` | `capture_source_context` | bool | `true` |
| `APILENS_CAPTURE_CONTENT_TYPES` | `capture_content_types` | list | JSON, `+json`, `text/*`, form-encoded |
| `APILENS_REDACT_QUERY_PARAMS` | `redact_query_params` | list | none |
| `APILENS_REDACT_HEADERS` | `redact_headers` | list | none |
| `APILENS_REDACT_BODY_FIELDS` | `redact_body_fields` | list | none |
| `APILENS_EXCLUDE_PATHS` | `exclude_paths` | list, **added to** the code value | none |
| `APILENS_EXCLUDE_USER_AGENTS` | `exclude_user_agents` | list, **added to** the code value | none |
| `APILENS_DEFAULT_EXCLUSIONS` | `default_exclusions` | bool | `true` |
| `APILENS_SAMPLE_RATE` | `sample_rate` | float 0.0–1.0 | `1.0` |
| `APILENS_CAPTURE_IP` | `capture_ip` | bool; `false` wins over code | `true` |
| `APILENS_ANONYMIZE_IP` | `anonymize_ip` | bool; `true` wins over code | `false` |
| `APILENS_CAPTURE_SPANS` | `capture_spans` | bool; `false` wins over code | `true` |
| `APILENS_CAPTURE_DB_SPANS` | `capture_db_spans` | bool | `true` |
| `APILENS_CAPTURE_LOGS` | `capture_logs` | `errors`, `warning`, `info`, `debug` or `off` | `errors` |
| `APILENS_BATCH_SIZE` | `batch_size` | int | `200` |
| `APILENS_FLUSH_INTERVAL` | `flush_interval` | float (seconds) | `3.0` |
| `APILENS_MODE` | `mode` | `thread` or `inline` | `thread` |
| `APILENS_CAPTURE_RESOURCES` | `capture_resources` | bool | `true` |
| `APILENS_RESOURCES_INTERVAL` | `resources_interval` | float (seconds, minimum 15) | `15.0` |
| `APILENS_CAPTURE_PROCESS_LIST` | `capture_process_list` | bool | `true` |
| `APILENS_CAPTURE_DEPENDENCIES` | `capture_dependencies` | bool | `true` |
| `APILENS_KEEP_SLOW_TRACES` | `keep_slow_traces` | bool | `true` |
| `APILENS_CONTINUE_TRACE_SAMPLING` | `continue_trace_sampling` | bool | `true` |

`APILENS_EXCLUDE_PATHS` / `APILENS_EXCLUDE_USER_AGENTS` add to the patterns
passed in code. `APILENS_CAPTURE_SPANS=false`, `APILENS_CAPTURE_IP=false` and
`APILENS_ANONYMIZE_IP=true` are kill switches: they win over code, but only in
the direction that captures less.

### Django settings

Each setting below falls back to the environment variable of the same name;
the setting wins when both are set.

| Setting | Default | Description |
|---------|---------|-------------|
| `APILENS_API_KEY` | — (required) | Project-level API key. |
| `APILENS_APP_ID` | `""` | App name (optional; falls back to `OTEL_SERVICE_NAME`, then the default app). |
| `APILENS_PROJECT_SLUG` | `""` | Optional project assertion. |
| `APILENS_BASE_URL` | `https://ingest.apilens.ai/v1` | Ingest endpoint. |
| `APILENS_ENVIRONMENT` | `"production"` | Environment label. |
| `APILENS_BATCH_SIZE` | `200` | Records per POST. |
| `APILENS_FLUSH_INTERVAL` | `3.0` | Seconds between flushes. |
| `APILENS_MAX_PAYLOAD_BYTES` | `65536` | Body capture cap; `0` disables bodies. |
| `APILENS_ENABLED` | `True` | Master switch for the client (`False` sends nothing). |
| `APILENS_CAPTURE_PROFILE` | `None` (= `full`) | `"metadata"`, `"redacted"` or `"full"`; defaults for the capture settings below (see [capture profiles](#capture-profiles)). |
| `APILENS_CAPTURE_HEADERS` | `True` | Capture headers (redacted). |
| `APILENS_CAPTURE_PAYLOADS` | `True` | Capture request/response bodies. |
| `APILENS_LOG_REQUEST_BODY` / `APILENS_LOG_RESPONSE_BODY` | `True` | Toggle each body independently. |
| `APILENS_CAPTURE_VALIDATION_ERRORS` | `True` | Parse Django Ninja 422 responses into `validation_errors`. |
| `APILENS_CAPTURE_LOCALS` | `False` | Frame locals in exception traces (masked, capped). Ignored under the `metadata` and `redacted` profiles. |
| `APILENS_CAPTURE_SOURCE_CONTEXT` | `True` | Source lines around each frame in exception traces. Ignored under the `metadata` and `redacted` profiles. |
| `APILENS_REDACT_QUERY_PARAMS` / `APILENS_REDACT_HEADERS` / `APILENS_REDACT_BODY_FIELDS` | `[]` | Redaction regexes (list, or comma-separated in the env var). |
| `APILENS_CAPTURE_IP` / `APILENS_ANONYMIZE_IP` | `True` / `False` | Client IP privacy. |
| `APILENS_CAPTURE_SPANS` | `True` | Emit trace spans. |
| `APILENS_CAPTURE_LOGS` | `"errors"` | Lowest level of log records shipped (`"errors"`, `"warning"`, `"info"`, `"debug"`); `"off"` disables. |
| `APILENS_SERVICE_NAME` | `APILENS_APP_ID` | Service name on spans. |
| `APILENS_GET_CONSUMER` | `None` | Consumer resolver (callable or dotted path). |
| `APILENS_MASK_REQUEST_BODY` / `APILENS_MASK_RESPONSE_BODY` | `None` | Body mask callbacks (callable or dotted path). An unimportable path raises at startup. |
| `APILENS_CAPTURE_CONTENT_TYPES` | JSON, `+json`, `text/*`, form-encoded | Media-type globs whose bodies are captured (a list or comma-separated string); replaces the defaults. |
| `APILENS_EXCLUDE_PATHS` | `None` | Paths to skip entirely: a list of regexes or a comma-separated string. The env var of the same name adds to it. |
| `APILENS_EXCLUDE_USER_AGENTS` | `None` | User agents to skip entirely: a list of regexes or a comma-separated string. The env var of the same name adds to it. |
| `APILENS_DEFAULT_EXCLUSIONS` | `True` | `False` turns off the [built-in health/probe exclusions](#default-exclusions). |
| `APILENS_SAMPLE_RATE` | `1.0` | Fraction of requests whose detail is kept; metrics always count every request (see [sampling](#sampling)). |
| `APILENS_SAMPLE_ON_REQUEST` | `None` | Per-request sampling callback (callable or dotted path), see [sampling](#sampling). An unimportable path raises at startup. |
| `APILENS_SAMPLE_ON_RESPONSE` | `None` | Response-stage sampling callback (callable or dotted path), see [sampling](#sampling). An unimportable path raises at startup. |
| `APILENS_FLUSH_ON_SHUTDOWN` | `True` | Flush the queue from `atexit` when the process exits. The env var of the same name set to `false` also disables it. |
| `APILENS_SHUTDOWN_TIMEOUT` | `5.0` | Upper bound, in seconds, on the shutdown flush. |
| `APILENS_CAPTURE_RESOURCES` | `True` | Sample runtime resources into the heartbeat (see [Runtime resources](#runtime-resources)). |
| `APILENS_RESOURCES_INTERVAL` | `15.0` | Seconds between resource samples (minimum 15). |
| `APILENS_CAPTURE_PROCESS_LIST` | `True` | Include the container's top 20 processes (no command lines). |

**Local development:** point the SDK at a local ingest with
`APILENS_BASE_URL=http://localhost:8000/api/v1` (or the `base_url` kwarg), and set
`verify_tls=False` if you're using a self-signed certificate.

---

## Manual capture

For non-HTTP workloads (batch jobs, workers, custom protocols) use the client
directly. It is safe to share one client across threads.

```python
from apilens import ApiLensClient, ApiLensConfig

with ApiLensClient(ApiLensConfig(api_key="apilens_xxx")) as client:
    client.capture(
        app_id="orders-api",
        method="POST",
        path="/internal/reconcile",
        status_code=200,
        response_time_ms=painstaking_ms,
    )
    # flushed on context exit
```

The context manager flushes on exit; otherwise call `client.shutdown(flush=True)`
before your process ends. `client.dropped_count` reports records shed under
backpressure and `client.drop_counts()` breaks that total down by reason (see
[Reliability & performance](#reliability--performance)).

---

## Reliability & performance

Sizing the queue and batches for your traffic, the memory math, shutdown,
serverless and proxies are covered end to end in the
[Delivery reference](https://apilens.ai/docs/sdk-reference/delivery).

- **Non-blocking.** Capture only enqueues; all I/O happens on a background daemon
  thread. Ingest latency and outages never slow or fail your requests.
- **Bounded memory.** Queued records are capped both by count
  (`max_queue_size`, 10,000 per queue) and by size (`max_queue_bytes`, 64 MB
  shared by the request, span and log queues). Whichever limit is hit first,
  the oldest records are dropped rather than the queue growing without limit.
  A record's size is estimated as the length of its payload, header, path and
  user-agent strings (message/payload/attributes for logs and spans) plus a
  fixed 512 B overhead.

  Why both: with body capture on, a request record can carry up to
  `max_payload_bytes` (64 KB) on *each* side plus up to 8 KB of header JSON per
  side, so a count cap alone allows 10,000 × (2 × 64 KB + 2 × 8 KB + 512 B) ≈
  **1.5 GB per worker**. The byte cap holds that at 64 MB: about 450 such
  worst-case records, or ~120,000
  records without bodies (512 B + a short path each) — at that point the count
  cap binds first. Size it as `workers × max_queue_bytes` for the process
  group's worst case; lower it for many-worker deployments, raise it if you
  expect long ingest outages and have the headroom.
- **Drop accounting.** `client.dropped_count` is the total; `client.drop_counts()`
  returns it by reason:

  | Reason | Meaning |
  |---|---|
  | `queue_full` | The queue reached `max_queue_size`; the oldest record was dropped. |
  | `queue_bytes` | Queued bytes would exceed `max_queue_bytes`; the oldest record(s) were dropped (or a single record larger than the whole budget was shed). |
  | `non_retryable` | Ingest rejected the batch with a 4xx other than 408/429; it is not retried. |
  | `retries_exhausted` | The batch still failed (network, timeout, 408, 429, 5xx) `max_retry_seconds` after its first failed attempt. |
  | `invalid` | Ingest accepted the batch but refused these records (partial accept); they are not retried. |
  | `shutdown` | Still queued when the client shut down. |
  | `truncated` | Not a drop: one record was larger than `max_batch_bytes` on its own, so its payloads (then headers, message, attributes) were cut in the middle, keeping the head and the tail around `…[N chars truncated]…`, before sending. Not counted in `dropped_count`. |

  Every drop except `truncated` and `invalid` (which ingest already counts) is
  reported to ingest in the next heartbeat, per signal and reason, and shows as
  **Dropped by the SDK** in Ingest health.
- **Size-bounded batches.** A POST is cut at `batch_size` records or
  `max_batch_bytes` (default 4 MB, measured on the uncompressed JSON, which is
  what the ingest edge limits to 16 MB), whichever comes first, so a backlog of
  large records goes out as several requests instead of one oversized body that
  ingest would reject whole. A single record over the cap is truncated rather
  than dropped. Recommended values with body capture on: **`batch_size=100`,
  `max_batch_bytes=4 * 1024 * 1024`** (100 records / 4 MB). Worst-case records
  (two 64 KB bodies plus headers, ~145 KB each) then go out about 28 per
  request, well under the edge limit and cheap to retry; typical records with
  small bodies still fill the 100-record batch. Without bodies the defaults
  (200 records / 4 MB) rarely reach the byte cap.
- **Resilient delivery.** 408, 429, 5xx, timeouts and network errors put the
  batch back at the front of its queue and retry it for up to
  `max_retry_seconds` (default 300) with full-jitter exponential backoff (a random wait between
  0 and `0.25s × 2^attempt`, capped at 5s), so many workers do not retry in
  lockstep. A `Retry-After` header (seconds or HTTP date) takes precedence, capped
  at 60s. Any other 4xx drops the batch immediately and logs the response body at
  most once per status every 5 minutes; a 401 logs a single message pointing at
  [Troubleshooting](https://apilens.ai/docs/support/troubleshooting).
- **Never raises into your app.** All SDK errors are caught and logged under the
  `apilens` logger — enable it (`logging.getLogger("apilens")`) while debugging.
- **Graceful shutdown.** The framework integrations drain the queue when the
  app shuts down, never blocking longer than `shutdown_timeout`; see
  [Deployment shapes](#deployment-shapes).

---

## SDK health & stats

`client.stats()` returns a `ClientStats` snapshot of the delivery pipeline. It is
thread-safe and cheap (one short hold of the lock the capture path already uses),
so it is fine to call from a health or metrics endpoint.

| Field | Meaning |
|---|---|
| `queued_records` | Records waiting in the request, span and log queues. |
| `queued_bytes` | Estimated size of those records (bounded by `max_queue_bytes`). |
| `sent_batches` / `sent_records` | Batches and records ingest accepted (2xx), since start. |
| `failed_batches` | Batches dropped after a non-retryable 4xx or after `max_retry_seconds`. |
| `drop_counts` | Records dropped, by reason (same keys as `client.drop_counts()`). |
| `dropped` | Sum of `drop_counts`, excluding `truncated` (those were still sent). |
| `last_error` | The most recent ingest failure (including retried attempts); empty until one happens. |
| `last_success_at` | UTC `datetime` of the last accepted batch, or `None`. |

`stats.to_dict()` gives a JSON-ready form and `stats.summary()` a one-line string.

**Logging.** With the `apilens` logger at DEBUG, the flush thread logs
`API Lens stats: queued=… sent=… failed_batches=… dropped=… last_success=…` every
`flush_interval`. When records were dropped since the last report it logs the same
line at INFO instead, at most once a minute, so drops show up with default logging
without flooding it.

**Exporting.** Pass `on_stats` to push each snapshot to your metrics system. It runs
on the background flush thread every `flush_interval`; keep it quick and non-blocking.

```python
from prometheus_client import Gauge

from apilens import ApiLensClient, ApiLensConfig, ClientStats

queued = Gauge("apilens_queued_records", "Records waiting to be sent")
sent = Gauge("apilens_sent_records", "Records accepted by ingest")
failed = Gauge("apilens_failed_batches", "Batches dropped after failing")
dropped = Gauge("apilens_dropped_records", "Records dropped", ["reason"])

def export(stats: ClientStats) -> None:
    queued.set(stats.queued_records)
    sent.set(stats.sent_records)
    failed.set(stats.failed_batches)
    for reason, count in stats.drop_counts.items():
        dropped.labels(reason).set(count)

client = ApiLensClient(ApiLensConfig(api_key="...", on_stats=export))
```

With StatsD the callback is the same shape (`statsd.gauge("apilens.queued_records",
stats.queued_records)` and so on). The counters are cumulative, so export them as
gauges, or as counters by sending the difference from the previous snapshot.

**Rollout checklist.** After deploying, confirm `last_success_at` advances and
`sent_records` grows; `failed_batches` or `dropped` rising with a non-empty
`last_error` points at the cause (a 401 means a bad key; network errors mean egress
is blocked, see [Network requirements](#network-requirements)).

---

## App metadata

Once per process start, each middleware (FastAPI, Starlette, Flask, Django,
Litestar, BlackSheep, plain ASGI/WSGI) sends one report to `POST /v1/metadata`.
The dashboard uses it to list endpoints that have had no traffic yet and to
show the SDK config the app actually runs with.

- **When:** about 1 s after the middleware is built, from a daemon thread, so
  routes registered later are included and startup is never blocked. Only the
  first middleware per app and environment in a process sends; a forked
  worker sends its own. Failures (408, 429, 5xx, network) are retried up to 3
  times; anything else is logged once and dropped. Requests are never affected.
- **Routes:** discovered from the framework (route table, `url_map` or
  URLconf), spelled the same way as the endpoint grouping above, at most 2000.
  Django function views, which accept any method, are reported as `*`.
- **Turn it off:** `send_metadata=False` on `ApiLensConfig`, or env
  `APILENS_SEND_METADATA=false`.

```json
{
  "app_id": "orders-api",
  "environment": "production",
  "framework": "fastapi",
  "framework_version": "0.115.0",
  "python_version": "3.13.1",
  "sdk_version": "0.5.0",
  "routes": [{"method": "GET", "path": "/orders/{order_id}"}],
  "config": {
    "capture_headers": true, "capture_request_body": true, "capture_response_body": true,
    "max_payload_bytes": 65536, "capture_spans": true,
    "capture_ip": true, "anonymize_ip": false,
    "redact_query_params": ["...built-ins", "^card_number$"],
    "redact_headers": ["...built-ins"],
    "redact_body_fields": ["...built-ins", "^ssn$"],
    "default_exclusions": true,
    "exclude_paths": ["...built-ins", "^/internal/"],
    "exclude_user_agents": ["...built-ins"],
    "sample_rate": 1.0, "parametrize_paths": true,
    "batch_size": 200, "flush_interval": 3.0, "max_queue_size": 10000,
    "max_queue_bytes": 67108864, "max_batch_bytes": 4194304, "max_retry_seconds": 300.0,
    "compress": true, "proxy": false, "custom_ca": false, "verify_tls": true,
    "callbacks": {"mask_request_body": true, "mask_response_body": false,
                  "mask_log_record": false, "get_consumer": false, "on_stats": false}
  }
}
```

`project_slug` is added when configured. `config` is the effective config:
built-in redaction patterns and exclusions are listed with yours, and env
overrides (`APILENS_CAPTURE_IP`, `APILENS_ANONYMIZE_IP`,
`APILENS_PARAMETRIZE_PATHS`, `APILENS_EXCLUDE_PATHS`...) are applied.

**Never sent:** the API key (it only travels in the `X-API-Key` header), the
proxy URL (it may hold credentials, so only `proxy: true/false`), the CA bundle
path, and anything about a callback beyond whether it is set: no names, no
source. Before posting, the SDK also removes any field named like an API key
(`api_key`, `apiKey`, `api-key`) at any depth.

---

## Heartbeat

Every process with an app sends `POST /v1/heartbeat` from the background flush
thread: once on start, then every `heartbeat_interval` seconds (default 60),
and once more with `"final": true` on shutdown. APILens uses it for app
status and uptime ("reporting" while a heartbeat arrived in the last 5
minutes), and answers with the app's remote capture policy.

- **Which apps:** each framework middleware registers its `app_id` and
  environment with the client; a client used without a middleware sends for
  `ApiLensConfig.app_id`, or call `client.register_app("orders-api")`.
- **Body:** `app_id`, `environment`, `instance_id` (a UUID, new per process
  start and per forked worker), `sdk_name`, `sdk_version`, `runtime`
  (`python 3.13.1`), `pid`, `uptime_s`, `release`, `commit`, and
  `stats` (the [`client.stats()`](#sdk-health--stats) snapshot), plus `identity`
  and `resources` (see [Runtime resources](#runtime-resources)). Never the API key.
- **Policy:** the response's `policy` (set per app in the dashboard) is
  applied to every request from then on, so capture can be turned down
  without a deploy. `client.policy("orders-api")` returns the immutable
  `Policy` in force (`client.remote_policy` the raw object). It can only make
  capture *narrower* than your local config:
  - `enabled: false` stops all records, spans and logs for the app;
  - `sample_rate` caps your `sample_rate` (the lower of the two wins, and it
    also thins out `sample_on_request` keep verdicts);
  - `capture_headers` / `capture_request_body` / `capture_response_body`
    `false` turn those off; `true` never turns on what you disabled locally;
  - `max_payload_bytes` lowers your body cap, never raises it.

  Local `enabled=False` cannot be overridden remotely. A failed heartbeat
  keeps the last known policy; each change is logged once at INFO.
- **Failures are silent:** no retries; 401/403/422 are logged once at WARNING,
  everything else at DEBUG; 429/503 wait for `Retry-After`. Data delivery is
  never affected.
- **Turn it off:** `send_heartbeat=False` on `ApiLensConfig`, or env
  `APILENS_SEND_HEARTBEAT=false`.

The full contract is in the ingest docs (`apps/docs/content/(docs)/(api)/ingest/heartbeat.mdx`).

---

## Runtime resources

Every heartbeat also says where the process runs (`identity`) and how much CPU
and memory it and its container used since the previous heartbeat
(`resources`). The SDK samples every `resources_interval` seconds (default 15)
on a daemon thread and each heartbeat sends the window's `{min, avg, max,
last}` per value. Request records carry the process's `instance_id`, so
latency and errors can be split per instance next to its resources.

| Block | What | Source |
|---|---|---|
| `process.cpu` | Cores busy (`cores_used`, can exceed 1) and `pct_of_limit` of the effective limit (cgroup quota, CPU affinity, cpuset, else host cores) | `time.process_time()` deltas |
| `process.memory` | RSS; PSS and USS every 60 s on Linux | psutil, else `/proc/self/statm`; `/proc/self/smaps_rollup` |
| `process.threads` / `fds` | OS threads, open file descriptors | psutil or `/proc/self` |
| `container` | cgroup CPU, limit and throttling; memory current, working set, anon, file, swap, limit and OOM kills | cgroup v1 or v2, nested limits resolved |
| `runtime.python` | GC collections, collected, uncollectable and pause time per generation; Python threads; `gil_enabled` | `gc.get_stats()`, `gc.callbacks` |
| `pools` | SQLAlchemy `QueuePool` (used, idle, max, waiters) and Django open connections per alias | discovered once the app uses them |
| `processes` | Top 20 processes of the SDK's own container by RSS: `pid`, `ppid`, `comm`, CPU %, RSS | `/proc/<pid>/stat`, `comm`, `cgroup` (Linux) |

- **Never 0 for unknown.** A value the SDK cannot measure is left out (null),
  never sent as `0`. On macOS without psutil there is no current RSS (the peak
  `ru_maxrss` is never reported as current) and no container block at all.
- **psutil is optional.** `pip install 'apilenss[resources]'` adds it; on Linux
  `/proc` covers everything without it.
- **Containers.** Every worker of a container sends the same `container`
  numbers with its `container_id`; APILens keeps one series per container and
  never adds the workers' RSS together.
- **Process list privacy.** Only `/proc/<pid>/stat`, `comm` and `cgroup` are
  read: never `cmdline`, `environ` or `cwd`, so a `--password=...` argument
  never leaves the host. Only processes in the SDK's own cgroup are listed,
  and the list turns itself off (flag `host_pid_namespace`) when the process
  sees the host's PID namespace. `capture_process_list=False` turns it off.
- **Safety.** Each collector is isolated: its errors are counted and it is
  turned off after 5 failures in a row. The thread is a daemon, a real OS
  thread under gevent/eventlet, restarted in forked children, and measures its
  own cost (`sampler_cost_us`): above 0.1 % of one core it skips PSS and the
  process list (flag `sampler_backoff`).
- **Remote policy.** The heartbeat's `policy.resources` can turn sampling off
  (`enabled: false`), lengthen the interval (`min_interval_s`) or turn
  collectors off (`disabled_collectors`: `process.cpu`, `process.memory`,
  `process.pss`, `container.cpu`, `container.memory`, `runtime`, `pools`,
  `processes`). It never turns on what local config turned off.
- **Turn it off:** `capture_resources=False` (env
  `APILENS_CAPTURE_RESOURCES=false`, Django setting of the same name): no
  thread is started and heartbeats carry no `resources` block. `identity` is
  still sent: it is tiny and the server needs it to infer restarts.

**gunicorn `--preload`.** The app is imported once in the master and workers
are forked from it, sharing its pages copy-on-write. Each worker's RSS counts
those shared pages in full, so adding workers' RSS overstates memory; PSS
splits shared pages between the processes sharing them, which is why a
preloaded worker shows PSS well under its RSS. Each worker gets its own
`instance_id` and its own sampler (restarted after the fork); the container
block (cgroup memory) is the number to watch for the whole container.

```bash
gunicorn app:app --preload --workers 4   # each worker: pss < rss
```

**Celery.** The prefork pool forks worker processes: each is its own instance
with its own sampler, started when it first records a request or heartbeat.
Tasks that never use the SDK client send nothing.

**Serverless (Lambda, Cloud Run) and `mode="inline"`.** There is no sampler
thread: the SDK samples at the end of an invocation (on `flush()`) when one is
due and sends it with that flush's heartbeat; the window is flagged
`serverless`. When the wall clock jumps over twice the interval between two
samples (the runtime froze the process between invocations) the window is
flagged `freeze_gap` and CPU is re-baselined instead of reported diluted.

**Django `runserver`.** The autoreloader's watcher parent never samples; only
the child that serves requests (`RUN_MAIN=true`) does.

The wire contract is in the ingest docs (`apps/docs/content/(docs)/(api)/ingest/heartbeat.mdx`,
"Runtime resources").

---

## Deployment shapes

The SDK delivers from a background thread, so whatever is still queued when a
process exits is lost unless it is flushed first. The integrations do that for
you, once per client, bounded by `shutdown_timeout` (default **5 s**) so a slow
or unreachable ingest never holds up a deploy:

| Integration | Hook | Notes |
|---|---|---|
| FastAPI / Starlette / any ASGI app | ASGI `lifespan` shutdown event | Flushes after your own shutdown handlers and before the server is told shutdown is complete. `atexit` is registered too, for servers that run with lifespan off. |
| Django (WSGI or ASGI) | `atexit` | Django has no lifespan hook. `APILENS_FLUSH_ON_SHUTDOWN` / `APILENS_SHUTDOWN_TIMEOUT` settings. |
| Flask / any WSGI app | `atexit` | |

Each hook flushes at most once per client; if the deadline passes, the leftovers
are dropped and the process exits on time. Set `flush_on_shutdown=False` (or the
`APILENS_FLUSH_ON_SHUTDOWN=false` env var, which wins over code) to turn the hooks
off and call `client.shutdown(flush=True)` yourself.

**Multi-worker servers (gunicorn, uvicorn `--workers`, uwsgi).** Each worker
process has its own client and queue and flushes its own on exit. gunicorn sends
`SIGTERM` to workers on restart, `--max-requests` recycling and shutdown; a worker
that exits normally runs `atexit` (sync/gthread workers) or the lifespan shutdown
(`uvicorn.workers.UvicornWorker`). Keep gunicorn's `--graceful-timeout` (default
30 s) above `shutdown_timeout`, or the worker is `SIGKILL`ed mid-flush. Workers
killed by `SIGKILL`, the OOM killer or `--timeout` expiry run no hooks and lose
up to one `flush_interval` (3 s) of data. With uwsgi, enable `--enable-threads`
(the delivery thread needs it) and avoid `--skip-atexit`.

<a id="serverless"></a>
**Serverless (AWS Lambda, Cloud Run, Cloud Functions).** The runtime freezes or
kills the process between invocations, so a background thread may never get to
run and `atexit` / lifespan are not reliable. Use **inline mode**:
`mode="inline"` (or env `APILENS_MODE=inline`) starts no thread, and records are
delivered by a synchronous `client.flush()`:

- The ASGI middleware (FastAPI, Starlette, Litestar, BlackSheep, any ASGI app)
  calls it after the final response body has been sent, on a worker thread so
  the event loop is not blocked. The WSGI middleware (Flask) calls it once every
  response chunk has been handed to the server. The client already has its
  response; only the invocation stays open while the batch goes out.
- Without a middleware (a plain Lambda handler, a queue consumer, a script),
  call `client.flush()` at the end of each invocation.
- `flush()` also sends any heartbeat that is due, which the flush thread does in
  thread mode. It never raises for delivery failures (they are retried, then
  dropped and counted in `client.stats()`).

FastAPI on AWS Lambda with [Mangum](https://mangum.fastapiexpert.com/):

```python
from fastapi import FastAPI
from mangum import Mangum
from apilens.fastapi import ApiLensMiddleware

app = FastAPI()
app.add_middleware(
    ApiLensMiddleware,
    api_key="apilens_xxx",
    app_id="orders-api",
    mode="inline",          # or APILENS_MODE=inline in the function's env
)

@app.get("/orders/{order_id}")
async def get_order(order_id: int):
    return {"id": order_id}

handler = Mangum(app, lifespan="off")
```

Mangum hands the response to Lambda when the ASGI app returns, so on Lambda the
flush adds the ingest round-trip to the invocation: that is the last point at
which the runtime is guaranteed to run it. Keep `timeout` (per-POST HTTP
timeout) low so a slow ingest cannot stretch an invocation.
The Django middleware does not flush inline: call `client.flush()` yourself, for
example from a `request_finished` signal.

**CronJobs and scripts.** Use the client as a context manager
(`with ApiLensClient(...) as client:`) or call `client.shutdown(flush=True)` before
exit. In Kubernetes, `terminationGracePeriodSeconds` (default 30 s) must exceed
`shutdown_timeout` plus your app's own shutdown time.

---

## Security & privacy

- **No implicit PII.** The SDK never reads auth headers or infers a consumer —
  identity is only what you pass to `set_consumer(...)`.
- **Sensitive headers are redacted** before they leave the process:
  `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`,
  `api-key`, `x-auth-token`, `x-amz-security-token`, and `x-csrf-token` are
  replaced with `[redacted]`. Header JSON is capped at 8 KB.
- **Default masking patterns always apply** (no configuration needed). Each
  regex is matched case-insensitively (`re.search`) against the *name*; matched
  values are stored as `[redacted]`:

  | Applies to | Built-in patterns (`apilens.client._sanitize`) |
  |---|---|
  | Query params (`DEFAULT_MASK_QUERY_PARAMS`) | `auth`, `api.?key`, `secret`, `token`, `password`, `pwd` |
  | Headers (`DEFAULT_MASK_HEADER_PATTERNS`) | `auth`, `api.?key`, `secret`, `token`, `cookie` |
  | JSON body fields (`DEFAULT_MASK_BODY_FIELDS`) | `password`, `pwd`, `token`, `secret`, `auth`, `card.?number`, `ccv`, `cvv`, `cvc`, `ssn` |

  So `/search?token=abc` is stored as `/search?token=[redacted]`. Body masking
  covers string **and** number values (plus nested objects/arrays under a
  matching name); booleans and `null` stay visible. `redact_query_params`,
  `redact_headers` and `redact_body_fields` (Django: `APILENS_REDACT_*`) add
  your own patterns on top — they extend the defaults, never replace them.
  Patterns are compiled once per middleware, never per request.
- **Body mask callbacks** handle what field patterns can't (form-encoded, XML,
  free text). `mask_request_body(info, body)` gets an `apilens.RequestInfo`
  (`method`, `path`, `raw_path`, `headers`, `content_type`) and
  `mask_response_body(info, body)` an `apilens.ResponseInfo` (`request`,
  `status_code`, `headers`, `content_type`), plus the captured bytes. Return
  the bytes to store, or `None` to store `[masked]`. Order is fixed: callback →
  your regex field patterns → built-in defaults, so the defaults still apply
  to whatever the callback returns. If the callback raises, the whole body is
  stored as `[masked]` — never the raw body.

  ```python
  def mask_request_body(info, body: bytes) -> bytes | None:
      if info.content_type.startswith("application/x-www-form-urlencoded"):
          return None  # drop form posts entirely
      return body

  app.add_middleware(ApiLensMiddleware, api_key="...", app_id="...",
                     mask_request_body=mask_request_body)
  # Django: APILENS_MASK_REQUEST_BODY = "myapp.apilens.mask_request_body"
  ```
- **Only JSON, text and form-encoded bodies are captured.** Form-encoded bodies
  are masked field by field (`password=x` is stored as `password=[redacted]`).
  Multipart uploads, binary and untyped bodies are never buffered; they are
  stored as `[<content-type>, N bytes omitted]`. Change the list with
  `capture_content_types` (Django: `APILENS_CAPTURE_CONTENT_TYPES`).
- **Bodies are size-limited** to `max_payload_bytes` (64 KB default). Disable body
  capture entirely with `capture_payloads=False` (or `max_payload_bytes=0`, or
  `APILENS_MAX_PAYLOAD_BYTES=0` on Django).
- **TLS by default.** Certificates are verified unless you set `verify_tls=False`
  (intended for local development only).

---

## Network requirements

The SDK makes **outbound HTTPS calls only**; it never listens on a port.

| | |
|---|---|
| Egress host | `ingest.apilens.ai` (or the host in your `base_url`) |
| Port / protocol | `443/tcp`, HTTPS (TLS 1.2+) |
| Requests | `POST /v1/requests`, `/v1/traces`, `/v1/logs` (gzip JSON batches) from a background thread |

**Proxy.** Precedence, first match wins:

1. `proxy_url` on `ApiLensConfig`.
2. `APILENS_PROXY` env var (handy for Django and the framework helpers, which
   build the config for you).
3. The standard `HTTPS_PROXY` / `HTTP_PROXY` env vars (urllib's defaults).

`NO_PROXY` is honoured in every case. `https` ingest is tunnelled through the
proxy with `CONNECT`, so TLS stays end-to-end and the proxy never sees the API
key or payloads. Proxy credentials go in the URL
(`http://user:pass@proxy.corp:3128`) and are sent as `Proxy-Authorization: Basic`.

```bash
export APILENS_PROXY=http://proxy.corp:3128
```

**Custom CA.** If a TLS-inspecting proxy re-signs traffic with a corporate root,
point `ca_bundle_path` at a PEM bundle containing that root. It replaces the
system trust store for ingest calls, so include any public roots you still need.
Do not reach for `verify_tls=False` in production.

```python
ApiLensConfig(
    api_key="apilens_xxx",
    proxy_url="http://proxy.corp:3128",
    ca_bundle_path="/etc/ssl/certs/corp-root.pem",
)
```

An unreachable proxy or a certificate error is treated as a network error: the
batch is retried with backoff, then dropped and counted under
`drop_counts()["retries_exhausted"]`. Like every SDK error, it never raises into
your app; turn on the `apilens` logger to see it.

---

## OpenTelemetry interoperability

Already running OpenTelemetry? Attach the API Lens exporter to your existing
tracer provider and your OTel spans flow into API Lens as both request records
and a full trace waterfall — no double instrumentation.

```python
from apilens import ApiLensClient, ApiLensConfig, install_apilens_exporter

client = ApiLensClient(ApiLensConfig(api_key="apilens_xxx"))
install_apilens_exporter(
    client,
    app_id="orders-api",
    service_name="orders-api",
    environment="production",
)
```

The exporter reads standard HTTP semantic-convention attributes, so no
API-Lens-specific span attributes are required.

---

## Troubleshooting

**Nothing appears in the dashboard.**
1. Confirm the `api_key` is valid and belongs to the expected project.
2. Confirm `app_id` matches an app slug in that project.
3. Confirm `base_url` is correct (default `https://ingest.apilens.ai/v1`).
4. Enable SDK logging: `logging.getLogger("apilens").setLevel(logging.DEBUG)`.
5. Allow a few seconds for the batching interval before data shows up.

**`422 Unprocessable Entity` from ingest.** `app_id` is missing or doesn't match an
app in the key's project. Set it to the app slug from the dashboard.

**`401 Unauthorized`.** The API key is missing, revoked, or not project-scoped.

**Spans/traces are empty.** Ensure an `app_id` is set (spans require it) and, on
Django, that `APILENS_CAPTURE_SPANS` isn't `False`. Spans are captured
automatically for the request and for outbound `requests`/`httpx` calls.

---

## Support

- 📖 Documentation — https://apilens.ai/docs
- 📧 Email — hello@apilens.ai
- 🐛 Issues — https://github.com/apilens/apilens/issues

MIT licensed.

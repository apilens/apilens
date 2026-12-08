"""APILens example app: FastAPI + the Python SDK (apilenss).

The same endpoint set exists in examples/express and examples/spring so the
e2e, failure-drill and benchmark tasks can drive all three SDKs alike:

    GET  /health          liveness (excluded from capture by the SDK defaults)
    GET  /orders/{id}     JSON response, templated path
    POST /orders          JSON body; 201, or 422 with validation errors
    POST /login           application/x-www-form-urlencoded body
    POST /upload          multipart/form-data (file + description)
    GET  /boom            unhandled exception -> 500
    GET  /boom/chained    unhandled exception with a 3-level cause chain -> 500
    GET  /boom/deep       unhandled exception 60 frames deep -> 500
    GET  /boom/handled    exception turned into a 500 by an exception_handler
    GET  /boom/logged     exception caught and logged (logger.exception) -> 200
    GET  /outbound        outbound HTTP call to EXAMPLE_OUTBOUND_URL
    GET  /leak?mb=N       keep N MiB (default 16, at most 64 per call) allocated
                          in this process for good: drives memory and OOM kills
    GET  /burn?ms=N       spin one core for N ms (default 200, at most 5000)
    POST /summarize       an LLM call (OpenAI chat completions) answered by an
                          in-process fake provider: AI tokens and cost per
                          endpoint and consumer with no provider key
    GET  /reports/orders  an N+1 query: one SELECT for 25 orders, then one
                          SELECT per order for its items (SQLAlchemy on an
                          in-memory SQLite database)
    GET  /slow?ms=N       sleeps N ms (default 1200, at most 5000)
    GET  /outbound/slow   a slow outbound HTTP call: this app calling its own
                          /slow at EXAMPLE_SELF_URL

Configuration is environment only:

    EXAMPLE_POSTURE   off | metadata | redacted | full (default full).
                      `off` does not install the middleware at all (the
                      benchmark baseline); the others are the SDK
                      capture_profile presets.
    EXAMPLE_SELF_URL  where this app reaches itself, for /outbound/slow
                      (default http://127.0.0.1:8000, the port it listens on
                      in its container).
    APILENS_*         read by the SDK itself (APILENS_API_KEY, APILENS_APP_ID,
                      APILENS_BASE_URL, APILENS_ENVIRONMENT, APILENS_SAMPLE_RATE,
                      APILENS_REDACT_*, APILENS_EXCLUDE_*, ...).
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from typing import Annotated

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import create_engine, text
from sqlalchemy.pool import StaticPool

POSTURES = ("off", "metadata", "redacted", "full")

posture = os.environ.get("EXAMPLE_POSTURE", "full").strip().lower() or "full"
if posture not in POSTURES:
    raise SystemExit(
        f"EXAMPLE_POSTURE must be one of {', '.join(POSTURES)}, got {posture!r}"
    )

outbound_url = os.environ.get("EXAMPLE_OUTBOUND_URL", "").strip()
self_url = (os.environ.get("EXAMPLE_SELF_URL", "").strip() or "http://127.0.0.1:8000").rstrip("/")

app = FastAPI(title="APILens FastAPI example")
logger = logging.getLogger("example")

# Consumer attribution, the way a real API does it: each caller is a user who
# sends a personal access token as `Authorization: Bearer <token>`. The app looks
# the token up and hands the SDK who called: the user (id, name) and, as the
# group, the company the user belongs to. The token itself never reaches APILens:
# the SDKs redact `authorization` by default. A missing or unknown token is an
# anonymous caller. The same users exist in examples/fastapi, examples/express
# and examples/spring.
USERS: dict[str, dict[str, str]] = {
    "demo_tok_priya": {"id": "usr_1f3a9c", "name": "Priya Shah", "group": "Acme Corp"},
    "demo_tok_daniel": {"id": "usr_2b7e41", "name": "Daniel Okafor", "group": "Acme Corp"},
    "demo_tok_mei": {"id": "usr_3c9d02", "name": "Mei Lin", "group": "Acme Corp"},
    "demo_tok_lucas": {"id": "usr_4a1f77", "name": "Lucas Moreau", "group": "Acme Corp"},
    "demo_tok_sofia": {"id": "usr_5e6b13", "name": "Sofia Rossi", "group": "Globex Logistics"},
    "demo_tok_arjun": {"id": "usr_6d2c58", "name": "Arjun Mehta", "group": "Globex Logistics"},
    "demo_tok_hana": {"id": "usr_7f8a90", "name": "Hana Kim", "group": "Globex Logistics"},
    "demo_tok_omar": {"id": "usr_8b3e26", "name": "Omar Haddad", "group": "Initech"},
    "demo_tok_emma": {"id": "usr_9c4f31", "name": "Emma Schulz", "group": "Initech"},
    "demo_tok_kenji": {"id": "usr_a15d84", "name": "Kenji Watanabe", "group": "Umbrella Health"},
    "demo_tok_ana": {"id": "usr_b26e95", "name": "Ana Silva", "group": "Umbrella Health"},
    "demo_tok_noah": {"id": "usr_c37fa6", "name": "Noah Williams", "group": "Umbrella Health"},
}


def consumer_from_token(_scope, headers: dict[str, str]) -> dict[str, str] | None:
    scheme, _, token = headers.get("authorization", "").partition(" ")
    return USERS.get(token.strip()) if scheme.lower() == "bearer" else None


if posture != "off":
    from apilens.fastapi import ApiLensGatewayMiddleware

    # api_key, app_id, base_url, environment and every capture option come
    # from APILENS_* env vars; the posture picks the capture profile.
    app.add_middleware(
        ApiLensGatewayMiddleware,
        capture_profile=posture,
        get_consumer=consumer_from_token,
    )


class OrderIn(BaseModel):
    item: str = Field(min_length=1)
    quantity: int = Field(gt=0)
    email: str | None = None
    card_number: str | None = None


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "posture": posture}


@app.get("/orders/{order_id}")
def get_order(order_id: int) -> dict[str, object]:
    return {"id": order_id, "item": "widget", "quantity": 2, "status": "shipped"}


@app.post("/orders", status_code=201)
def create_order(order: OrderIn) -> dict[str, object]:
    return {
        "id": 1001,
        "item": order.item,
        "quantity": order.quantity,
        "status": "created",
    }


@app.post("/login")
def login(
    username: Annotated[str, Form()],
    password: Annotated[str, Form()],
) -> dict[str, object]:
    return {
        "username": username,
        "token": "example-session-token",
        "password_length": len(password),
    }


@app.post("/upload")
async def upload(
    file: Annotated[UploadFile, File()],
    description: Annotated[str, Form()] = "",
) -> dict[str, object]:
    data = await file.read()
    return {"filename": file.filename, "size": len(data), "description": description}


@app.get("/boom")
def boom() -> None:
    raise RuntimeError("example failure: /boom always raises")


class HandledFailure(Exception):
    """Raised by /boom/handled; the exception_handler below answers 500."""


@app.exception_handler(HandledFailure)
async def handled_failure(_request: Request, exc: HandledFailure) -> JSONResponse:
    return JSONResponse(status_code=500, content={"detail": str(exc)})


def _read_config() -> None:
    raise KeyError("example failure: config key 'db_url' is missing")


def _connect() -> None:
    try:
        _read_config()
    except KeyError as exc:
        raise ConnectionError("example failure: cannot connect to the database") from exc


def _load_order() -> None:
    try:
        _connect()
    except ConnectionError as exc:
        raise RuntimeError("example failure: cannot load order 42") from exc


def _recurse(depth: int) -> None:
    if depth <= 1:
        raise ValueError("example failure: raised 60 frames deep")
    _recurse(depth - 1)


@app.get("/boom/chained")
def boom_chained() -> None:
    # RuntimeError <- ConnectionError <- KeyError
    _load_order()


@app.get("/boom/deep")
def boom_deep() -> None:
    _recurse(60)


@app.get("/boom/handled")
def boom_handled() -> None:
    raise HandledFailure("example failure: handled by an exception_handler")


@app.get("/boom/logged")
def boom_logged() -> dict[str, object]:
    try:
        _load_order()
    except RuntimeError:
        logger.exception("example failure: /boom/logged caught and logged it")
    return {"status": "ok", "logged": True}


@app.get("/outbound")
async def outbound() -> dict[str, object]:
    if not outbound_url:
        raise HTTPException(status_code=503, detail="EXAMPLE_OUTBOUND_URL is not set")
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(outbound_url)
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=502, detail=f"outbound call failed: {exc}"
        ) from exc
    return {"url": outbound_url, "status": resp.status_code}


# AI calls (ADR 0011): the SDK reads calls to LLM providers on the HTTP client.
# The "provider" here is an in-process fake behind httpx.MockTransport, so the
# call goes to https://api.openai.com/v1/chat/completions without a key or a
# network: the SDK records its model, tokens and latency against
# POST /summarize and the calling consumer, as it would a real one.
def _fake_openai(request: httpx.Request) -> httpx.Response:
    import json

    body = json.loads(request.content or b"{}")
    words = sum(len(str(m.get("content", "")).split()) for m in body.get("messages", []))
    prompt = 40 + words * 2
    completion = 60
    return httpx.Response(200, json={
        "id": f"chatcmpl-example-{time.time_ns()}",
        "object": "chat.completion",
        "model": "gpt-4o-mini-2024-07-18",
        "choices": [{"index": 0, "finish_reason": "stop",
                     "message": {"role": "assistant", "content": "A short summary."}}],
        "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion,
                  "prompt_tokens_details": {"cached_tokens": 32 if prompt > 64 else 0}},
    })


class SummarizeIn(BaseModel):
    text: str = Field(min_length=1, max_length=20_000)


@app.post("/summarize")
async def summarize(payload: SummarizeIn) -> dict[str, object]:
    async with httpx.AsyncClient(transport=httpx.MockTransport(_fake_openai)) as llm:
        resp = await llm.post(
            "https://api.openai.com/v1/chat/completions",
            json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": payload.text}]},
        )
    data = resp.json()
    return {"summary": data["choices"][0]["message"]["content"], "model": data["model"]}


# Runtime-resources drivers (M7): memory that is never freed and CPU spent on
# purpose, so the resource charts, the OOM-kill and restart detection and the
# limits have something to show (examples/README.md, test/kind).
MIB = 1024 * 1024
PAGE = 4096
_leaked: list[bytearray] = []


@app.get("/leak")
def leak(mb: Annotated[int, Query(ge=1, le=64)] = 16) -> dict[str, object]:
    block = bytearray(mb * MIB)
    # bytearray(n) is calloc'd: touch every page so it is resident (RSS).
    block[::PAGE] = b"\x01" * len(range(0, len(block), PAGE))
    _leaked.append(block)
    return {"leaked_mb": sum(len(b) for b in _leaked) // MIB, "pid": os.getpid()}


@app.get("/burn")
def burn(ms: Annotated[int, Query(ge=1, le=5000)] = 200) -> dict[str, object]:
    # A sync endpoint runs in the threadpool: it burns CPU without blocking
    # the event loop's other requests (they still share the GIL).
    end = time.perf_counter() + ms / 1000
    spins = 0
    while time.perf_counter() < end:
        spins += 1
    return {"burned_ms": ms, "spins": spins, "pid": os.getpid()}


# Dependencies (ADR 0012): the SDK counts every database statement and outbound
# HTTP call a request makes and sends the counts on the request record, which
# is never sampled. These two endpoints give the Traces view's Dependencies tab
# something worth reading: a query in a loop, and a slow call to another
# service.
#
# The database is SQLite in memory, through SQLAlchemy (one of the drivers the
# SDK reads statements from). One connection is shared by the threadpool, so
# the lock keeps one request's statements together.
ORDER_COUNT = 25
_db = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
_db_lock = threading.Lock()

with _db.begin() as _conn:
    _conn.execute(text("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL)"))
    _conn.execute(text("CREATE TABLE order_items (order_id INTEGER NOT NULL, sku TEXT NOT NULL, quantity INTEGER NOT NULL)"))
    _conn.execute(
        text("INSERT INTO orders (id, customer) VALUES (:id, :customer)"),
        [{"id": i, "customer": f"customer-{i % 5}"} for i in range(1, ORDER_COUNT + 1)],
    )
    _conn.execute(
        text("INSERT INTO order_items (order_id, sku, quantity) VALUES (:order_id, :sku, :quantity)"),
        [
            {"order_id": i, "sku": f"sku-{n}", "quantity": n + 1}
            for i in range(1, ORDER_COUNT + 1)
            for n in range(i % 3 + 1)
        ],
    )


@app.get("/reports/orders")
def orders_report() -> dict[str, object]:
    # The N+1: 1 statement for the orders, then 1 per order for its items, 26
    # in all. APILens shows it as `SELECT sqlite` at 26 calls per request. The
    # fix is one statement with a JOIN (or `WHERE order_id IN (...)`).
    with _db_lock, _db.connect() as conn:
        orders = conn.execute(text("SELECT id, customer FROM orders ORDER BY id")).all()
        report = []
        for order_id, customer in orders:
            items = conn.execute(
                text("SELECT sku, quantity FROM order_items WHERE order_id = :order_id"),
                {"order_id": order_id},
            ).all()
            report.append({"id": order_id, "customer": customer, "items": sum(q for _sku, q in items)})
    return {"orders": report, "queries": 1 + len(orders)}


@app.get("/slow")
async def slow(ms: Annotated[int, Query(ge=1, le=5000)] = 1200) -> dict[str, object]:
    await asyncio.sleep(ms / 1000)
    return {"slept_ms": ms}


@app.get("/outbound/slow")
async def outbound_slow(ms: Annotated[int, Query(ge=1, le=5000)] = 1200) -> dict[str, object]:
    # A slow dependency: nearly all of this request's time is one outbound GET.
    # The call goes to this same app, never to another host, and carries the
    # trace on `traceparent`, so /slow shows as a second request of the trace.
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(f"{self_url}/slow", params={"ms": ms})
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"outbound call failed: {exc}") from exc
    return {"url": f"{self_url}/slow", "status": resp.status_code, "slept_ms": ms}

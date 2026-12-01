"""Attribution of LLM calls: which request, endpoint, consumer or job made them.

A call made during a request is held on the request's trace until the
middleware captures the request (``stamp_request``): only then are the
endpoint template and the consumer known, so a ``set_consumer()`` after the
LLM call still counts (spec B2). A call that finishes after that is stamped
straight away and flagged ``after_response`` when the response was already
sent (a background task, spec B6). Outside a request a call belongs to the
current ``job()`` (spec B1), or to what a queued task carried over from the
request that enqueued it (``propagated``, spec B4), else to nothing.

A request keeps at most :data:`MAX_LLM_CALLS_PER_REQUEST` calls; the rest are
summed into one overflow row per model so no tokens are lost (spec D1).
"""

from __future__ import annotations

import contextlib
import contextvars
import functools
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ..models import LlmCallRecord
from ..trace import current_request_trace, on_request_end

if TYPE_CHECKING:
    from ..client import ApiLensClient

MAX_LLM_CALLS_PER_REQUEST = 500

_TOKEN_FIELDS = (
    "input_tokens",
    "cache_read_tokens",
    "cache_write_5m_tokens",
    "cache_write_1h_tokens",
    "output_tokens",
    "reasoning_tokens",
    "audio_in_tokens",
    "audio_out_tokens",
    "image_in_tokens",
)


@dataclass(slots=True)
class _Recorder:
    client: ApiLensClient
    app_id: str
    environment: str


_recorder: _Recorder | None = None
_recorder_lock = threading.Lock()


def set_recorder(client: ApiLensClient, *, app_id: str = "", environment: str | None = None) -> None:
    global _recorder
    with _recorder_lock:
        _recorder = _Recorder(client, app_id, environment or getattr(client.config, "environment", ""))
    on_request_end(_flush_unstamped)


def recorder() -> _Recorder | None:
    return _recorder


# ── Context set by the app or by integrations ─────────────────────────────

_job_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_job", default="")
_conversation_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_conversation", default="")
_agent_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_agent", default="")
# What a queued task inherited from the request that enqueued it.
_propagated_ctx: contextvars.ContextVar[dict[str, str] | None] = contextvars.ContextVar(
    "apilens_llm_propagated", default=None
)


class job:
    """Attribute the LLM calls made inside to a background job.

    Use it as a context manager or a decorator::

        with apilens.job("nightly_digest"):
            summarise_everything()

        @apilens.job("embed_documents")
        def embed(batch): ...

    The job shows as "Background · nightly_digest" next to the endpoints.
    Inside a request the request still wins: its endpoint is what made the call.
    """

    def __init__(self, name: str) -> None:
        self.name = (name or "").strip()[:256]
        self._tokens: list[contextvars.Token] = []

    def __enter__(self) -> job:
        self._tokens.append(_job_ctx.set(self.name))
        return self

    def __exit__(self, *exc: object) -> None:
        _job_ctx.reset(self._tokens.pop())

    def __call__(self, fn: Callable) -> Callable:
        name = self.name

        if _is_coroutine(fn):

            @functools.wraps(fn)
            async def run_async(*args: Any, **kwargs: Any) -> Any:
                with job(name):
                    return await fn(*args, **kwargs)

            return run_async

        @functools.wraps(fn)
        def run(*args: Any, **kwargs: Any) -> Any:
            with job(name):
                return fn(*args, **kwargs)

        return run


def _is_coroutine(fn: Callable) -> bool:
    import inspect

    return inspect.iscoroutinefunction(fn)


def set_conversation(conversation_id: str) -> None:
    """Group the LLM calls of the current request or task into one
    conversation (a chat session, an agent run), across requests."""
    _conversation_ctx.set((conversation_id or "").strip()[:256])


def set_agent(name: str) -> None:
    """Name the agent making the LLM calls in the current request or task."""
    _agent_ctx.set((name or "").strip()[:128])


@contextlib.contextmanager
def propagated(attribution: dict[str, str] | None) -> Iterator[None]:
    """Run with the attribution a queued task carried over (integrations)."""
    token = _propagated_ctx.set(attribution or None)
    try:
        yield
    finally:
        _propagated_ctx.reset(token)


def propagation_snapshot() -> dict[str, str]:
    """What to carry into a task enqueued from here: the consumer of the
    current request, the trace, the conversation."""
    from ..middleware import _consumer_ctx

    out: dict[str, str] = {}
    trace = current_request_trace()
    if trace is not None and not trace.ended:
        out["trace_id"] = trace.trace_id
    consumer = _consumer_ctx.get() or {}
    for key in ("consumer_id", "consumer_name", "consumer_group"):
        if consumer.get(key):
            out[key] = str(consumer[key])
    prev = _propagated_ctx.get() or {}
    for key, value in prev.items():
        out.setdefault(key, value)
    if _conversation_ctx.get():
        out["conversation_id"] = _conversation_ctx.get()
    return out


# ── Per-request buffer ────────────────────────────────────────────────────


@dataclass(slots=True)
class _Buffer:
    lock: threading.Lock = field(default_factory=threading.Lock)
    held: list[LlmCallRecord] = field(default_factory=list)
    count: int = 0
    # (provider, model, operation, service_tier) -> summed overflow record.
    overflow: dict[tuple[str, str, str, str], LlmCallRecord] = field(default_factory=dict)
    # Set once the request is captured: what later calls are stamped with.
    stamp: dict[str, Any] | None = None


def _buffer(trace) -> _Buffer:
    buf = trace.llm
    if buf is None:
        # Two threads of one request may race here; the loser's buffer is
        # discarded before anything is appended to it.
        with _recorder_lock:
            if trace.llm is None:
                trace.llm = _Buffer()
            buf = trace.llm
    return buf


def dispatch(record: LlmCallRecord) -> None:
    """Route one finished call: hold it for its request, or send it."""
    rec = _recorder
    if rec is None:
        return
    record.conversation_id = record.conversation_id or _conversation_ctx.get()
    record.agent_name = record.agent_name or _agent_ctx.get()
    trace = current_request_trace()
    if trace is not None:
        record.trace_id = record.trace_id or trace.trace_id
        # Finished after the response went out (a background task): not part
        # of the request's latency, still of its cost.
        record.after_response = record.after_response or trace.response_sent
        buf = _buffer(trace)
        with buf.lock:
            stamp = buf.stamp
            if stamp is None and not trace.ended:
                buf.count += 1
                if buf.count > MAX_LLM_CALLS_PER_REQUEST:
                    _add_overflow(buf, record)
                else:
                    buf.held.append(record)
                return
        if stamp is not None:
            _apply_stamp(record, stamp)
            record.after_response = record.after_response or trace.response_sent or trace.ended
            _send(rec.client, record)
            return
        # The request ended without being captured (an excluded path).
        _attribute_outside(record)
        _send(rec.client, record, app_id=rec.app_id, environment=rec.environment)
        return
    _attribute_outside(record)
    _send(rec.client, record, app_id=rec.app_id, environment=rec.environment)


def _attribute_outside(record: LlmCallRecord) -> None:
    name = _job_ctx.get()
    carried = _propagated_ctx.get()
    if carried:
        record.attribution = "propagated"
        record.trace_id = record.trace_id or carried.get("trace_id", "")
        record.consumer_id = carried.get("consumer_id", "")
        record.consumer_name = carried.get("consumer_name", "")
        record.consumer_group = carried.get("consumer_group", "")
        record.method = carried.get("method", "")
        record.path = carried.get("path", "")
        record.conversation_id = record.conversation_id or carried.get("conversation_id", "")
        record.job_name = name
    elif name:
        record.attribution = "job"
        record.job_name = name
    else:
        record.attribution = "none"


def _add_overflow(buf: _Buffer, record: LlmCallRecord) -> None:
    key = (record.provider, record.response_model or record.request_model, record.operation, record.service_tier)
    agg = buf.overflow.get(key)
    if agg is None:
        buf.overflow[key] = record
        record.response_id = ""
        record.finish_reason = "overflow"
        record.tool_calls = None
        record.ttft_ms = None
        return
    for name in _TOKEN_FIELDS:
        setattr(agg, name, getattr(agg, name) + getattr(record, name))
    agg.units += record.units
    if record.provider_cost_usd is not None:
        agg.provider_cost_usd = (agg.provider_cost_usd or 0.0) + record.provider_cost_usd
    agg.duration_ms += record.duration_ms
    agg.usage_estimated = agg.usage_estimated or record.usage_estimated
    if record.status == "error":
        agg.status = "error"


def stamp_request(
    client: ApiLensClient,
    *,
    method: str,
    path: str,
    app_id: str,
    environment: str | None,
    consumer_id: str = "",
    consumer_name: str = "",
    consumer_group: str = "",
) -> None:
    """The request was captured: send its held calls with its endpoint and
    consumer, and stamp the calls still to come."""
    trace = current_request_trace()
    if trace is None:
        return
    stamp = {
        "attribution": "request",
        "method": (method or "").upper(),
        "path": path or "",
        "app_id": app_id,
        "environment": environment or getattr(client.config, "environment", ""),
        "consumer_id": consumer_id or "",
        "consumer_name": consumer_name or "",
        "consumer_group": consumer_group or "",
        "client": client,
    }
    buf = _buffer(trace)
    with buf.lock:
        buf.stamp = stamp
        held, buf.held = buf.held, []
        overflow, buf.overflow = list(buf.overflow.values()), {}
    for record in (*held, *overflow):
        _apply_stamp(record, stamp)
        _send(client, record)


def _apply_stamp(record: LlmCallRecord, stamp: dict[str, Any]) -> None:
    for key in ("attribution", "method", "path", "consumer_id", "consumer_name", "consumer_group"):
        setattr(record, key, stamp[key])
    record.app_id = record.app_id or stamp["app_id"]
    record.environment = record.environment or stamp["environment"]


def _flush_unstamped(trace) -> None:
    """End-of-request hook: calls of a request that was never captured go
    out unattributed rather than being lost."""
    buf = trace.llm
    rec = _recorder
    if buf is None or rec is None:
        return
    with buf.lock:
        if buf.stamp is not None:
            return
        held, buf.held = buf.held, []
        overflow, buf.overflow = list(buf.overflow.values()), {}
        buf.stamp = {
            "attribution": "none", "method": "", "path": "", "app_id": rec.app_id,
            "environment": rec.environment, "consumer_id": "", "consumer_name": "", "consumer_group": "",
            "client": rec.client,
        }
    for record in (*held, *overflow):
        record.attribution = "none"
        _send(rec.client, record, app_id=rec.app_id, environment=rec.environment)


def _send(client: ApiLensClient, record: LlmCallRecord, *, app_id: str = "", environment: str = "") -> None:
    if not record.app_id:
        record.app_id = app_id
    if not record.environment:
        record.environment = environment or getattr(client.config, "environment", "")
    if not record.project_slug:
        record.project_slug = getattr(client.config, "project_slug", "")
    try:
        client.capture_llm_call(record)
    except Exception:  # pragma: no cover - telemetry must never break the app
        pass

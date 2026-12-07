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

import collections
import contextlib
import contextvars
import functools
import inspect
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from .._sanitize import Redactor
from ..models import LlmCallRecord
from ..trace import current_request_trace, detail_sampled, on_request_end
from . import _content

if TYPE_CHECKING:
    from ..client import ApiLensClient

MAX_LLM_CALLS_PER_REQUEST = 500
# Prompt/reply content held per request until it is stamped (text and tool
# arguments, UTF-8 bytes); the content of later calls is dropped
# (``llm_content_overflow``), their records still go.
MAX_HELD_CONTENT_BYTES = 1024 * 1024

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
    # Prompt/reply capture (``capture_llm_content``) and the body-field rules
    # its tool arguments and results go through.
    capture_content: bool = False
    redactor: Redactor | None = None


_recorder: _Recorder | None = None
_recorder_lock = threading.Lock()


def set_recorder(
    client: ApiLensClient,
    *,
    app_id: str = "",
    environment: str | None = None,
    capture_content: bool = False,
    redactor: Redactor | None = None,
) -> None:
    global _recorder
    with _recorder_lock:
        _recorder = _Recorder(client, app_id, environment or getattr(client.config, "environment", ""),
                              capture_content, redactor)
    on_request_end(_flush_unstamped)


def recorder() -> _Recorder | None:
    return _recorder


def capture_content() -> bool:
    rec = _recorder
    return rec is not None and rec.capture_content


def redactor() -> Redactor | None:
    rec = _recorder
    return rec.redactor if rec is not None else None


# ── Context set by the app or by integrations ─────────────────────────────

_job_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_job", default="")
_conversation_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_conversation", default="")
_agent_ctx: contextvars.ContextVar[str] = contextvars.ContextVar("apilens_llm_agent", default="")
# What a queued task inherited from the request that enqueued it.
_propagated_ctx: contextvars.ContextVar[dict[str, str] | None] = contextvars.ContextVar(
    "apilens_llm_propagated", default=None
)


def _begin_job(name: str, enqueued_by: str = "") -> Any:
    try:
        from ..jobs import begin_job

        return begin_job(name, enqueued_by=enqueued_by)
    except Exception:  # pragma: no cover - telemetry must never break the job
        return None


def _end_job(handle: Any, failed: bool = False) -> None:
    if handle is None:
        return
    try:
        from ..jobs import end_job

        end_job(handle, failed=failed)
    except Exception:  # pragma: no cover
        pass


class job:
    """Attribute the LLM calls made inside to a background job.

    Use it as a context manager or a decorator::

        with apilens.job("nightly_digest"):
            summarise_everything()

        @apilens.job("embed_documents")
        def embed(batch): ...

    The job shows as "Background · nightly_digest" next to the endpoints.
    Outside a request it is also the root of a trace of its own: a ``job``
    span named after it, over the spans recorded inside (see ``client.jobs``).
    Inside a request the request still wins: its endpoint is what made the call.
    """

    def __init__(self, name: str) -> None:
        self.name = (name or "").strip()[:256]
        self._tokens: list[tuple[contextvars.Token, Any]] = []

    def __enter__(self) -> job:
        token = _job_ctx.set(self.name)
        # Outside a request the job is the root of its own trace (``jobs``).
        self._tokens.append((token, _begin_job(self.name)))
        return self

    def __exit__(self, exc_type: object = None, *exc: object) -> None:
        token, handle = self._tokens.pop()
        _end_job(handle, failed=exc_type is not None)
        _job_ctx.reset(token)

    def __call__(self, fn: Callable) -> Callable:
        name = self.name

        if inspect.iscoroutinefunction(fn):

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
    # Ids only: names and groups (often an email, a company) stay out of the
    # broker's message headers.
    consumer = _consumer_ctx.get() or {}
    if consumer.get("consumer_id"):
        out["consumer_id"] = str(consumer["consumer_id"])
    prev = _propagated_ctx.get() or {}
    for key, value in prev.items():
        out.setdefault(key, value)
    if _conversation_ctx.get():
        out["conversation_id"] = _conversation_ctx.get()
    return clean_propagated(out)


PROPAGATED_KEYS = ("trace_id", "consumer_id", "conversation_id")


def clean_propagated(raw: Any) -> dict[str, str]:
    """Only the known keys, as short strings (a header from the broker is
    not trusted)."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for key in PROPAGATED_KEYS:
        value = raw.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()[:256]
    return out


# ── Per-request buffer ────────────────────────────────────────────────────


@dataclass(slots=True)
class _Buffer:
    lock: threading.Lock = field(default_factory=threading.Lock)
    held: list[tuple[LlmCallRecord, Origin]] = field(default_factory=list)
    count: int = 0
    # price key -> (summed overflow record, origin of its first call).
    overflow: dict[tuple, tuple[LlmCallRecord, Origin]] = field(default_factory=dict)
    # Overflow keys whose folded calls mixed a gateway cost with none.
    cost_mixed: set = field(default_factory=set)
    # Set once the request is captured: what later calls are stamped with.
    stamp: dict[str, Any] | None = None
    # Content bytes of the held calls (bounded by MAX_HELD_CONTENT_BYTES).
    content_bytes: int = 0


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


@dataclass(slots=True)
class Origin:
    """Where a call started: its request trace and attribution context,
    captured when the call begins so a call finished elsewhere (a stream
    read later, or collected unread) is still attributed to what made it."""

    trace: Any = None
    job: str = ""
    conversation: str = ""
    agent: str = ""
    propagated: dict[str, str] | None = None
    # The request's sample decision when the call began (content follows it, D3).
    sampled: bool = True


# The request trace carried into a thread pool for LLM attribution only
# (``_propagation``): unlike the request trace itself it does not turn the
# pool's outbound HTTP calls into spans or add ``traceparent`` to them.
_llm_trace_ctx: contextvars.ContextVar[Any] = contextvars.ContextVar("apilens_llm_trace", default=None)


def capture_origin() -> Origin:
    return Origin(
        trace=current_request_trace() or _llm_trace_ctx.get(),
        job=_job_ctx.get(),
        conversation=_conversation_ctx.get(),
        agent=_agent_ctx.get(),
        propagated=_propagated_ctx.get(),
        sampled=detail_sampled(),
    )


# Calls whose stream the app dropped unread, finished later by the flush
# thread: a garbage-collector finalizer may run on any thread, holding any
# lock, so it only appends here (deque.append is atomic) and never takes an
# SDK lock itself.
_abandoned: collections.deque = collections.deque()


def abandon(call: Any) -> None:
    """GC finalizer target: queue an unread call for :func:`drain_abandoned`."""
    _abandoned.append(call)


def drain_abandoned() -> None:
    """Finish the calls whose streams were collected unread (flush thread)."""
    while True:
        try:
            call = _abandoned.popleft()
        except IndexError:
            return
        try:
            call.finish(reason="not_consumed")
        except Exception:  # pragma: no cover - telemetry must never break the app
            pass


def dispatch(record: LlmCallRecord, origin: Origin | None = None) -> None:
    """Route one finished call: hold it for its request, or send it."""
    rec = _recorder
    if rec is None:
        return
    origin = origin or capture_origin()
    record.conversation_id = record.conversation_id or origin.conversation
    record.agent_name = record.agent_name or origin.agent
    trace = origin.trace
    if trace is not None:
        record.trace_id = record.trace_id or trace.trace_id
        # Finished after the response went out (a background task): not part
        # of the request's latency, still of its cost.
        record.after_response = record.after_response or trace.response_sent
        buf = _buffer(trace)
        dropped = False
        with buf.lock:
            stamp = buf.stamp
            held = stamp is None and not trace.ended
            if held:
                dropped = _hold(buf, record, origin)
        if held:
            count = getattr(rec.client, "count_llm_content_drops", None) if dropped else None
            if count is not None:
                count(rec.app_id)
            return
        if stamp is not None and stamp["attribution"] == "request":
            _apply_stamp(record, stamp)
            record.after_response = record.after_response or trace.response_sent or trace.ended
            _send(rec.client, record)
            return
        # A queued task is its own job trace, but its calls keep pointing at
        # the request that enqueued it.
        carried = (origin.propagated or {}).get("trace_id", "")
        if carried and stamp is not None and stamp.get("job") and record.trace_id == trace.trace_id:
            record.trace_id = carried
    # Outside a request, or its request was never captured (an excluded path).
    _attribute_outside(record, origin)
    _send(rec.client, record, app_id=rec.app_id, environment=rec.environment)


def _hold(buf: _Buffer, record: LlmCallRecord, origin: Origin) -> bool:
    """Hold one call for its request (``buf.lock`` held); True when its
    content was dropped to keep the request under MAX_HELD_CONTENT_BYTES."""
    buf.count += 1
    if buf.count > MAX_LLM_CALLS_PER_REQUEST:
        _add_overflow(buf, record, origin)
        return False
    dropped = False
    if record.content is not None:
        size = _content.content_bytes(record.content)
        dropped = buf.content_bytes + size > MAX_HELD_CONTENT_BYTES
        if dropped:
            record.content = None
        else:
            buf.content_bytes += size
    buf.held.append((record, origin))
    return dropped


def _attribute_outside(record: LlmCallRecord, origin: Origin) -> None:
    if not origin.sampled:
        record.content = None
    carried = origin.propagated
    if carried:
        record.attribution = "propagated"
        record.trace_id = record.trace_id or carried.get("trace_id", "")
        record.consumer_id = carried.get("consumer_id", "")
        record.conversation_id = record.conversation_id or carried.get("conversation_id", "")
        record.job_name = origin.job
    elif origin.job:
        record.attribution = "job"
        record.job_name = origin.job
    else:
        record.attribution = "none"


def _add_overflow(buf: _Buffer, record: LlmCallRecord, origin: Origin) -> None:
    # Keyed by everything a row's price depends on, unit kind included, so a
    # summed row never carries units of two kinds (or units without a kind).
    key = (record.provider, record.response_model or record.request_model, record.operation,
           record.service_tier, record.unit_kind)
    entry = buf.overflow.get(key)
    if entry is None:
        buf.overflow[key] = (record, origin)
        record.response_id = ""
        record.content = None
        record.finish_reason = "overflow"
        record.tool_calls = None
        record.ttft_ms = None
        return
    agg = entry[0]
    for name in _TOKEN_FIELDS:
        setattr(agg, name, getattr(agg, name) + getattr(record, name))
    agg.units += record.units
    # A gateway cost holds only while every folded call reported one: a row
    # mixing priced and unreported calls would otherwise claim the partial
    # sum as the whole cost. Unknown, it is priced from the tokens instead.
    if key in buf.cost_mixed or (agg.provider_cost_usd is None) != (record.provider_cost_usd is None):
        buf.cost_mixed.add(key)
        agg.provider_cost_usd = None
    elif record.provider_cost_usd is not None:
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
    sampled: bool = True,
) -> None:
    """The request was captured: send its held calls with its endpoint and
    consumer, and stamp the calls still to come. ``sampled`` is the request's
    final sample decision: a call of a sampled-out request is sent without
    its prompt and reply (spec D3).

    The ASGI middleware reaches this from ``capture_response`` while the
    trace is open; the WSGI and Django middlewares end the trace before they
    capture the request, so they call it themselves just before that (and
    the later call from ``capture_response`` finds no trace and does nothing)."""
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
        "sampled": bool(sampled),
    }
    buf = _buffer(trace)
    with buf.lock:
        buf.stamp = stamp
        held, buf.held = buf.held, []
        overflow, buf.overflow = list(buf.overflow.values()), {}
    for record, _origin in (*held, *overflow):
        _apply_stamp(record, stamp)
        _send(client, record)


def _apply_stamp(record: LlmCallRecord, stamp: dict[str, Any]) -> None:
    for key in ("attribution", "method", "path", "consumer_id", "consumer_name", "consumer_group"):
        setattr(record, key, stamp[key])
    record.app_id = record.app_id or stamp["app_id"]
    record.environment = record.environment or stamp["environment"]
    if not stamp["sampled"]:
        record.content = None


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
        # Later calls of this request go out as if made outside one.
        buf.stamp = {"attribution": "none"}
    for record, origin in (*held, *overflow):
        _attribute_outside(record, origin)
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

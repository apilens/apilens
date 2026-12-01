"""Span capture — what happened *inside* a request.

Spans are captured entirely automatically; there is no manual span API. The
middleware records a root ``server`` span per request, and outbound HTTP calls
made with ``requests`` or ``httpx`` become child ``http`` spans (with
``traceparent`` propagation downstream) when the middleware is installed with
``capture_spans=True``. Database statements become child ``db`` spans
(see :mod:`.db_spans`) unless ``capture_db_spans=False``. A request records
at most ``MAX_SPANS_PER_REQUEST`` (2,000) child spans; the rest are dropped
and counted as ``span_cap`` (``drop_counts()`` and the heartbeat).

When a request fails — an unhandled exception or a 5xx response — the
middleware also emits one ERROR log correlated to the trace (see
:func:`record_error_log`), so the failing request carries its message. ERROR
records the app logs itself (``logger.exception(...)``) reach ``/v1/logs``
through the logging handler (see :mod:`.log_handler`).
"""

from __future__ import annotations

import contextvars
import os
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

from ._exception import MAX_EXCEPTION_MESSAGE, MAX_EXCEPTION_PAYLOAD, truncate_head_tail
from .models import LogRecord, SpanRecord
from .trace import (
    current_span_budget,
    current_span_id,
    current_trace_id,
    detail_sampled,
    generate_span_id,
)

if TYPE_CHECKING:
    from .client import ApiLensClient

_MAX_ATTRIBUTES = 32
_MAX_ATTRIBUTE_VALUE_CHARS = 512
# Attributes allowed past the default cap: the obfuscated SQL of a db span.
_LONG_ATTRIBUTE_CHARS = {"db.statement": 2048}

_FALSEY = {"0", "false", "no", "off", "disabled", ""}


def env_spans_enabled() -> bool:
    """Global trace kill-switch via the ``APILENS_CAPTURE_SPANS`` env var.

    Returns ``True`` (tracing allowed) unless the variable is explicitly set to
    a falsey value (``0``/``false``/``no``/``off``). This lets ops disable trace
    ingestion for a whole process without a code change; it can only turn spans
    OFF — a per-integration ``capture_spans=True`` never overrides an env
    ``APILENS_CAPTURE_SPANS=false``.
    """
    raw = os.getenv("APILENS_CAPTURE_SPANS")
    if raw is None:
        return True
    return raw.strip().lower() not in _FALSEY


class _SpanRecorder:
    """Where captured spans and error logs are sent; set by the middleware."""

    def __init__(self, client: "ApiLensClient", *, app_id: str, environment: str, service_name: str) -> None:
        self.client = client
        self.app_id = app_id
        self.environment = environment
        self.service_name = service_name


_recorder: _SpanRecorder | None = None
_recorder_lock = threading.Lock()


def configure_spans(
    client: "ApiLensClient",
    *,
    app_id: str,
    environment: str | None = None,
    service_name: str = "",
    instrument_http: bool = True,
    instrument_db: bool = True,
) -> None:
    """Register the destination for spans (called by the middlewares).

    ``instrument_db`` (the ``capture_db_spans`` option) turns database spans
    on or off process-wide (see :mod:`.db_spans`)."""
    global _recorder
    with _recorder_lock:
        _recorder = _SpanRecorder(
            client,
            app_id=app_id,
            environment=environment or client.config.environment,
            service_name=service_name,
        )
    if instrument_http:
        instrument_outbound_http()
    from .db_spans import set_db_spans_enabled

    set_db_spans_enabled(instrument_db)


def _clean_attributes(attributes: dict[str, Any] | None) -> dict[str, str]:
    if not attributes:
        return {}
    output: dict[str, str] = {}
    for key, value in attributes.items():
        if len(output) >= _MAX_ATTRIBUTES:
            break
        clean_key = str(key or "").strip()
        if not clean_key or isinstance(value, (dict, list, tuple, set)):
            continue
        limit = _LONG_ATTRIBUTE_CHARS.get(clean_key, _MAX_ATTRIBUTE_VALUE_CHARS)
        output[clean_key] = str(value if value is not None else "")[:limit]
    return output


class _HeldSpans:
    """Child spans recorded while a request awaits ``sample_on_response``.

    ``keep`` is None while the decision is pending; a span finishing later (a
    background thread outliving the request) follows the decision. ``capped``
    counts the spans over the per-request cap: reported as ``span_cap`` drops
    only if the request is kept (a sampled-out request's spans were never due).
    """

    __slots__ = ("spans", "capped", "keep", "lock")

    def __init__(self) -> None:
        self.spans: list[SpanRecord] = []
        self.capped = 0
        self.keep: bool | None = None
        self.lock = threading.Lock()


_held_spans_ctx: contextvars.ContextVar[_HeldSpans | None] = contextvars.ContextVar(
    "apilens_held_spans", default=None
)


def hold_child_spans() -> contextvars.Token:
    """Hold the current request's child spans until :func:`release_child_spans`
    (used while the request's detail may still be kept or dropped: a pending
    ``sample_on_response``, or a sampled-out request that may yet fail)."""
    return _held_spans_ctx.set(_HeldSpans())


def release_child_spans(token: contextvars.Token | None, keep: bool) -> None:
    """Send (``keep``) or discard the spans held since :func:`hold_child_spans`."""
    if token is None:
        return
    held = _held_spans_ctx.get()
    _held_spans_ctx.reset(token)
    if held is None:
        return
    with held.lock:
        held.keep = bool(keep)
        spans, held.spans = held.spans, []
        capped, held.capped = held.capped, 0
    recorder = _recorder
    if keep and recorder is not None:
        for span in spans:
            recorder.client.capture_span(span)
        if capped:
            recorder.client.count_span_cap_drops(recorder.app_id, capped)


def record_span(
    *,
    name: str,
    kind: str,
    trace_id: str,
    span_id: str,
    parent_span_id: str,
    duration_ms: float,
    status: str = "ok",
    status_code: int = 0,
    attributes: dict[str, Any] | None = None,
    end_time: datetime | None = None,
) -> None:
    """Queue one finished span (no-op when spans are not configured)."""
    recorder = _recorder
    if recorder is None or not trace_id or not span_id:
        return
    held = _held_spans_ctx.get()
    # Child spans of a sampled-out request are dropped (the outbound patches
    # still propagate traceparent before this point), unless they are held:
    # a request that fails is kept whatever sampling said, so its child spans
    # wait for that verdict.
    if held is None and not detail_sampled():
        return
    # Per-request span cap (D8): the request's own server span is exempt.
    budget = current_span_budget()
    if budget is not None and span_id != current_span_id() and not budget.take():
        if held is not None:
            with held.lock:
                if held.keep is None:
                    held.capped += 1
                    return
                if not held.keep:
                    return
        recorder.client.count_span_cap_drops(recorder.app_id)
        return
    ended = end_time or datetime.now(tz=timezone.utc)
    record = SpanRecord(
        timestamp=ended - timedelta(milliseconds=max(duration_ms, 0.0)),
        environment=recorder.environment,
        trace_id=trace_id,
        span_id=span_id,
        parent_span_id=parent_span_id,
        name=(name or "")[:256],
        kind=(kind or "internal").lower()[:16],
        service_name=recorder.service_name,
        duration_ms=max(float(duration_ms or 0.0), 0.0),
        status="error" if status == "error" else "ok",
        status_code=int(status_code or 0),
        project_slug=recorder.client.config.project_slug,
        app_id=recorder.app_id,
        attributes=_clean_attributes(attributes),
    )
    if held is not None:
        with held.lock:
            if held.keep is None:
                held.spans.append(record)
                return
            if not held.keep:
                return
    recorder.client.capture_span(record)


_REPORTED_ATTR = "__apilens_reported__"


def mark_exception_reported(exc: BaseException) -> None:
    """Flag ``exc`` as already shipped (or about to be, by the middleware), so
    the logging handler does not send it a second time when a framework or
    server logs it again."""
    try:
        setattr(exc, _REPORTED_ATTR, True)
    except Exception:
        pass


def exception_reported(exc: BaseException) -> bool:
    """True once :func:`mark_exception_reported` has flagged ``exc``."""
    return getattr(exc, _REPORTED_ATTR, False) is True


def record_error_log(
    *,
    trace_id: str,
    span_id: str,
    level: str,
    message: str,
    method: str = "",
    path: str = "",
    status_code: int = 0,
    consumer: dict[str, str] | None = None,
    payload: str = "",
    attributes: dict[str, str] | None = None,
    logger_name: str = "apilens",
    client: "ApiLensClient | None" = None,
    app_id: str = "",
    environment: str | None = None,
) -> None:
    """Queue one ERROR log correlated to a trace.

    Called by the middlewares when a request raises or returns 5xx, so the
    failing request's trace carries its message. Not a public logging API.

    ``client`` (with ``app_id`` and ``environment``) sends the log without a
    span recorder, so the exception is captured even with span capture off;
    without it the log goes to the configured recorder (no-op when none).
    """
    if client is None:
        recorder = _recorder
        if recorder is None:
            return
        client, app_id, environment = recorder.client, recorder.app_id, recorder.environment
    if not trace_id:
        return
    consumer = consumer or {}
    client.capture_log(
        LogRecord(
            timestamp=datetime.now(tz=timezone.utc),
            environment=environment or client.config.environment,
            level=(level or "ERROR").upper(),
            message=truncate_head_tail(message or "", MAX_EXCEPTION_MESSAGE),
            logger_name=logger_name or "apilens",
            endpoint_method=(method or "").upper(),
            endpoint_path=path or "",
            status_code=int(status_code or 0),
            consumer_id=str(consumer.get("consumer_id") or ""),
            consumer_name=str(consumer.get("consumer_name") or ""),
            consumer_group=str(consumer.get("consumer_group") or ""),
            trace_id=trace_id,
            span_id=span_id,
            project_slug=client.config.project_slug,
            app_id=app_id,
            payload=truncate_head_tail(payload or "", MAX_EXCEPTION_PAYLOAD),
            attributes=dict(attributes) if attributes else None,
        )
    )


# ── Outbound HTTP auto-instrumentation ──────────────────────────────────────

_http_instrumented = False
_http_lock = threading.Lock()


def _finish_http_span(
    *,
    method: str,
    url: str,
    trace_id: str,
    span_id: str,
    parent: str,
    started: float,
    status_code: int,
    error: bool,
) -> None:
    record_span(
        name=f"{method.upper()} {url}",
        kind="http",
        trace_id=trace_id,
        span_id=span_id,
        parent_span_id=parent,
        duration_ms=(time.perf_counter() - started) * 1000.0,
        status="error" if error or status_code >= 500 else "ok",
        status_code=status_code,
        attributes={"http.url": url, "http.method": method.upper()},
    )


def _strip_url(url: str) -> str:
    # Drop query string and userinfo — span names must not leak secrets.
    text = str(url)
    q = text.find("?")
    if q != -1:
        text = text[:q]
    if "@" in text:
        scheme, _, rest = text.partition("://")
        if rest and "@" in rest.split("/", 1)[0]:
            rest = rest.split("@", 1)[1]
            text = f"{scheme}://{rest}"
    return text[:512]


def instrument_outbound_http() -> None:
    """Patch ``requests``, ``httpx`` and ``httpx2`` (when installed) so outbound calls
    made during a request become child ``http`` spans and carry a
    ``traceparent`` header downstream. Idempotent; never raises."""
    global _http_instrumented
    with _http_lock:
        if _http_instrumented:
            return
        _http_instrumented = True

    try:
        _patch_requests()
    except Exception:
        pass
    _patch_httpx()


def _skips_own_ingest(url: str) -> bool:
    # Never trace the SDK's own telemetry uploads.
    return url.endswith(("/requests", "/traces", "/logs", "/llm-calls"))


def _outbound_ids(url: str) -> tuple[str, str, str, bool]:
    """``(trace_id, parent span, new span id, record a span)`` for one send."""
    trace_id = current_trace_id()
    traced = bool(trace_id) and _recorder is not None and not _skips_own_ingest(url)
    if not traced:
        return trace_id, "", "", False
    return trace_id, current_span_id(), generate_span_id(), traced


# Set while an outer requests send that is an LLM call runs, so its redirect
# hops (which re-enter Session.send) are not counted as more calls.
_in_requests_send: contextvars.ContextVar[bool] = contextvars.ContextVar("apilens_in_requests_send", default=False)


def _patch_requests() -> None:
    try:
        from requests.sessions import Session
    except ImportError:
        return

    from .llm import _http as llm_http

    original = Session.send

    def send(self, request, **kwargs):
        url = _strip_url(request.url or "")
        trace_id, parent, span_id, traced = _outbound_ids(url)
        # Redirect hops re-enter send(); only the outermost send is the LLM call.
        outer = not _in_requests_send.get()
        call = None
        if outer and llm_http.enabled():
            call = llm_http.requests_begin(request, trace_id, span_id if traced else "")
        if not traced and call is None:
            return original(self, request, **kwargs)
        if traced:
            request.headers.setdefault("traceparent", f"00-{trace_id}-{span_id}-01")
        method = request.method or "GET"
        started = time.perf_counter()
        guard = _in_requests_send.set(True) if call is not None else None
        try:
            response = original(self, request, **kwargs)
        except BaseException as exc:
            if traced:
                _finish_http_span(
                    method=method, url=url, trace_id=trace_id, span_id=span_id,
                    parent=parent, started=started, status_code=0, error=True,
                )
            if call is not None:
                call.finish(error=exc)
            raise
        finally:
            if guard is not None:
                _in_requests_send.reset(guard)
        if traced:
            _finish_http_span(
                method=method, url=url, trace_id=trace_id, span_id=span_id,
                parent=parent, started=started, status_code=int(response.status_code or 0), error=False,
            )
        if call is not None:
            llm_http.requests_after(call, response, stream=bool(kwargs.get("stream", getattr(self, "stream", False))))
        return response

    Session.send = send


def _patch_httpx() -> None:
    # httpx and its successor httpx2 (current OpenAI and Anthropic SDKs).
    import importlib

    for name in ("httpx", "httpx2"):
        try:
            module = importlib.import_module(name)
        except Exception:  # absent, or broken: never fail the app's startup
            continue
        try:
            _patch_httpx_module(module)
        except Exception:
            pass


def _patch_httpx_module(httpx) -> None:
    from .llm import _http as llm_http

    original_sync = httpx.Client.send

    def send(self, request, **kwargs):
        url = _strip_url(str(request.url))
        trace_id, parent, span_id, traced = _outbound_ids(url)
        call = None
        if llm_http.enabled():
            call, request = llm_http.httpx_begin(request, trace_id, span_id if traced else "")
        if not traced and call is None:
            return original_sync(self, request, **kwargs)
        if traced:
            request.headers.setdefault("traceparent", f"00-{trace_id}-{span_id}-01")
        method = request.method or "GET"
        started = time.perf_counter()
        try:
            response = original_sync(self, request, **kwargs)
        except BaseException as exc:
            if traced:
                _finish_http_span(
                    method=method, url=url, trace_id=trace_id, span_id=span_id,
                    parent=parent, started=started, status_code=0, error=True,
                )
            if call is not None:
                call.finish(error=exc)
            raise
        if traced:
            _finish_http_span(
                method=method, url=url, trace_id=trace_id, span_id=span_id,
                parent=parent, started=started, status_code=int(response.status_code or 0), error=False,
            )
        if call is not None:
            llm_http.httpx_after(call, response, stream=bool(kwargs.get("stream")), module=httpx.__name__)
        return response

    httpx.Client.send = send

    original_async = httpx.AsyncClient.send

    async def send_async(self, request, **kwargs):
        url = _strip_url(str(request.url))
        trace_id, parent, span_id, traced = _outbound_ids(url)
        call = None
        if llm_http.enabled():
            call, request = llm_http.httpx_begin(request, trace_id, span_id if traced else "")
        if not traced and call is None:
            return await original_async(self, request, **kwargs)
        if traced:
            request.headers.setdefault("traceparent", f"00-{trace_id}-{span_id}-01")
        method = request.method or "GET"
        started = time.perf_counter()
        try:
            response = await original_async(self, request, **kwargs)
        except BaseException as exc:
            if traced:
                _finish_http_span(
                    method=method, url=url, trace_id=trace_id, span_id=span_id,
                    parent=parent, started=started, status_code=0, error=True,
                )
            if call is not None:
                call.finish(error=exc)
            raise
        if traced:
            _finish_http_span(
                method=method, url=url, trace_id=trace_id, span_id=span_id,
                parent=parent, started=started, status_code=int(response.status_code or 0), error=False,
            )
        if call is not None:
            llm_http.httpx_after(call, response, stream=bool(kwargs.get("stream")), is_async=True,
                                 module=httpx.__name__)
        return response

    httpx.AsyncClient.send = send_async

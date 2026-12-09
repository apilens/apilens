from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import logging
import time
from collections.abc import Awaitable, Callable
from types import MappingProxyType
from typing import Any

from ._attributes import (
    begin_request_attributes,
    current_request_attributes,
    end_request_attributes,
    set_request_attribute,  # noqa: F401 - re-exported for framework modules
    span_attributes,
)
from ._capture import (
    CaptureContext,
    _detect_base_url_from_environ,
    _detect_base_url_from_headers,
    _extract_ip,
    _extract_user_agent,
    _headers_to_dict,
    _normalize_path,
    _to_int,
    capture_response,
)
from ._app import resolve_and_log_app_id
from ._env import env_defaults
from ._exception import describe_exception
from ._profile import CaptureProfile, effective_capture_locals, normalize_profile
from ._exclusions import RequestExcluder
from .log_handler import CaptureLogs, install_log_handler, normalize_capture_logs
from ._metadata import start_asgi_metadata, start_wsgi_metadata
from ._policy import ALLOW_ALL, Policy, policy_for
from ._routes import resolve_endpoint_path
from ._sampling import RequestSampler, ResponseSampler, SampleOnRequest, SampleOnResponse, decide_request
from ._sanitize import (
    BodyMasker,
    ContentTypeFilter,
    Redactor,
    RequestInfo,
    ResponseInfo,
    capture_body,
    lower_headers,
    serialize_headers,
)
from ._shutdown import (
    DEFAULT_SHUTDOWN_TIMEOUT,
    env_flush_on_shutdown,
    register_atexit,
    revive_client,
    shutdown_client_async,
)
from ._validation import (
    MAX_VALIDATION_BODY_BYTES,
    is_validation_response,
    parse_validation_errors,
)
from .client import ApiLensClient
from .llm import instrument_llm_calls
from .llm import stamp_request as stamp_llm_calls
from .spans import (
    configure_spans,
    env_spans_enabled,
    finish_request_detail,
    hold_child_spans,
    mark_exception_reported,
    record_error_log,
    record_span,
)
from .trace import (
    mark_response_sent,
    begin_request_trace,
    end_request_trace,
    reset_detail_sampled,
    set_detail_sampled,
)


logger = logging.getLogger("apilens")


def _is_inline(client: Any) -> bool:
    # getattr: duck-typed clients (test doubles, wrappers) default to thread mode.
    return getattr(client, "inline", False) is True


def _flush_inline(client: ApiLensClient) -> None:
    """Inline (serverless) mode: deliver the queue now that the response has
    been sent. Never raises into the application."""
    try:
        client.flush()
    except Exception:  # pragma: no cover - flush() already swallows delivery errors
        logger.debug("API Lens inline flush failed", exc_info=True)


async def _flush_inline_async(client: ApiLensClient) -> None:
    """Async variant: the blocking HTTP POST runs on a worker thread so other
    requests on the event loop are not held up."""
    try:
        await asyncio.to_thread(client.flush)
    except Exception:  # pragma: no cover
        logger.debug("API Lens inline flush failed", exc_info=True)


def _error_message(
    exc: BaseException | None,
    status_code: int,
    method: str,
    path: str,
    *,
    capture_locals: bool = False,
    redactor: Redactor | None = None,
) -> tuple[str, str, dict[str, str] | None]:
    """Build (message, payload, attributes) for the auto error log.

    For an exception the message is ``module.QualName: msg`` and ``payload``
    the full traceback with every chained cause and ``ExceptionGroup``
    sub-exception (head+tail capped, see :mod:`._exception`); attributes carry
    ``exception.type``, ``exception.message`` and ``exception.chain_depth``.
    ``payload`` is empty for a plain 5xx response that didn't raise.
    ``capture_locals`` adds each innermost frame's masked locals.
    """
    if exc is not None:
        return describe_exception(exc, capture_locals=capture_locals, redactor=redactor)
    return f"HTTP {status_code} on {method} {path}", "", None


def _maybe_record_error(
    *,
    exc: BaseException | None,
    status_code: int,
    trace_id: str,
    span_id: str,
    method: str,
    path: str,
    consumer: dict[str, str] | None,
    client: ApiLensClient | None = None,
    app_id: str = "",
    environment: str | None = None,
    capture_locals: bool = False,
    redactor: Redactor | None = None,
) -> None:
    """Emit one ERROR log when the request raised or returned 5xx.

    Errors are never sampled and do not depend on span capture: the
    middlewares call this for every failing request, passing their own
    ``client`` so it works without a span recorder (``span_id`` is then
    empty, the log still carries the trace id).
    """
    if not _is_error(exc, status_code):
        return
    if exc is not None:
        # Frameworks and servers log the exception again after this; the
        # logging handler skips it.
        mark_exception_reported(exc)
    message, payload, attributes = _error_message(
        exc, status_code, method, path, capture_locals=capture_locals, redactor=redactor
    )
    record_error_log(
        trace_id=trace_id,
        span_id=span_id,
        level="ERROR",
        message=message,
        method=method,
        path=path,
        status_code=status_code,
        consumer=consumer,
        payload=payload,
        attributes=attributes,
        logger_name="apilens.exception" if exc is not None else "apilens.http",
        client=client,
        app_id=app_id,
        environment=environment,
    )


# A framework that turns an exception into a 5xx response itself (Flask's
# ``handle_exception``, a Starlette/FastAPI exception handler, Django's
# ``handler500``) never lets it reach the middleware, which would log a bare
# "HTTP 500". Its hook notes the exception in this per-request slot instead;
# the middleware logs it once, and only when nothing raised past it.
_handled_exc_ctx: contextvars.ContextVar[list[BaseException] | None] = contextvars.ContextVar(
    "apilens_handled_exc_ctx",
    default=None,
)


def note_handled_exception(exc: BaseException | None) -> None:
    """Record an exception the framework handled itself for the current
    request. A no-op outside a captured request. The slot holds one
    exception (the latest), so a request logs at most one."""
    slot = _handled_exc_ctx.get()
    if slot is None or exc is None:
        return
    slot[:] = [exc]


def _begin_handled_exceptions() -> tuple[list[BaseException], contextvars.Token]:
    # A mutable slot (not the value itself) so a hook running in a copied
    # context (a worker thread, a child task) still reaches this request.
    slot: list[BaseException] = []
    return slot, _handled_exc_ctx.set(slot)


def _end_handled_exceptions(token: contextvars.Token) -> None:
    try:
        _handled_exc_ctx.reset(token)
    except ValueError:  # finalized in another context (e.g. a GC'd WSGI iterator)
        _handled_exc_ctx.set(None)


def _request_exception(
    captured: BaseException | None, slot: list[BaseException], status_code: int
) -> BaseException | None:
    """The exception to log for a request: the one that raised past the
    middleware wins (no double reporting); else a framework-handled one when
    the response is a 5xx (a handler that answered 4xx is not an error)."""
    if captured is not None:
        return captured
    if slot and status_code >= 500:
        return slot[-1]
    return None


def _is_async_callable(fn: Any) -> bool:
    while isinstance(fn, functools.partial):
        fn = fn.func
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(getattr(fn, "__call__", None))


def _noting_handler(handler: Any) -> Any:
    """Wrap a Starlette exception handler so it notes the exception before
    rendering the response. Keeps the handler sync or async as it was."""
    if getattr(handler, "_apilens_noting", False):
        return handler
    if _is_async_callable(handler):

        async def async_wrapper(conn: Any, exc: BaseException) -> Any:
            note_handled_exception(exc)
            return await handler(conn, exc)

        wrapper: Any = async_wrapper
    else:

        def sync_wrapper(conn: Any, exc: BaseException) -> Any:
            note_handled_exception(exc)
            return handler(conn, exc)

        wrapper = sync_wrapper
    wrapper._apilens_noting = True
    return wrapper


def _wrap_starlette_exception_handlers(app: Any, max_depth: int = 32) -> None:
    """Find Starlette's ``ExceptionMiddleware`` below this middleware and wrap
    its handlers in place (Starlette reads the same dict on every request).
    Errors handled there (a FastAPI ``@app.exception_handler(ValueError)``
    answering 500) then keep their stack. ``Exception``/500 handlers live in
    ``ServerErrorMiddleware`` above us: those exceptions raise past the
    middleware and are captured directly."""
    node = app
    for _ in range(max_depth):
        if node is None:
            return
        handlers = getattr(node, "_exception_handlers", None)
        if isinstance(handlers, dict):
            for key, handler in list(handlers.items()):
                if callable(handler):
                    handlers[key] = _noting_handler(handler)
            return
        node = getattr(node, "app", None)


def _is_error(exc: BaseException | None, status_code: int) -> bool:
    """A request whose handler raised or that answered 5xx. Errors are never
    sampled out: such a request is always kept with its trace and exception."""
    return exc is not None or status_code >= 500

_consumer_ctx: contextvars.ContextVar[dict[str, str] | None] = contextvars.ContextVar(
    "apilens_consumer_ctx",
    default=None,
)

# Attribute used to stash the consumer on a framework request object
# (Starlette `request.state`, Django/Flask `request`).
_CONSUMER_ATTR = "_apilens_consumer"

_EMPTY_CONSUMER = {"consumer_id": "", "consumer_name": "", "consumer_group": ""}


def _wsgi_request_headers(environ: dict[str, Any]) -> dict[str, str]:
    """Reconstruct request headers from a WSGI environ (HTTP_* + CONTENT_*)."""
    out: dict[str, str] = {}
    for key, value in environ.items():
        if key.startswith("HTTP_"):
            name = key[5:].replace("_", "-").lower()
        elif key in ("CONTENT_TYPE", "CONTENT_LENGTH"):
            name = key.replace("_", "-").lower()
        else:
            continue
        if value is not None:
            out[name] = str(value)
    return out


def normalize_consumer(value: Any) -> dict[str, str]:
    """
    Coerce a user-supplied consumer into the standard 3-key dict.

    Accepts:
        - a plain string  -> treated as consumer_id
        - a mapping       -> keys id/identifier/consumer_id, name/consumer_name,
                             group/consumer_group
        - an object       -> attributes id/identifier, name, group / username
        - None            -> empty consumer

    Nothing is inferred automatically; this only reshapes what the caller passes.
    """
    if value is None:
        return dict(_EMPTY_CONSUMER)
    if isinstance(value, str):
        return {"consumer_id": value.strip(), "consumer_name": "", "consumer_group": ""}
    if isinstance(value, dict):
        get = value.get
        cid = get("id") or get("identifier") or get("consumer_id") or ""
        cname = get("name") or get("username") or get("consumer_name") or ""
        cgroup = get("group") or get("consumer_group") or ""
    else:
        cid = (
            getattr(value, "id", None)
            or getattr(value, "identifier", None)
            or getattr(value, "consumer_id", None)
            or ""
        )
        cname = (
            getattr(value, "name", None)
            or getattr(value, "username", None)
            or getattr(value, "consumer_name", None)
            or ""
        )
        cgroup = getattr(value, "group", None) or getattr(value, "consumer_group", None) or ""
    return {
        "consumer_id": str(cid or "").strip(),
        "consumer_name": str(cname or "").strip(),
        "consumer_group": str(cgroup or "").strip(),
    }


def _store_consumer(request: Any | None, payload: dict[str, str]) -> None:
    """Stash the consumer on the contextvar and (best-effort) on the request."""
    _consumer_ctx.set(payload)
    if request is None:
        return
    state = getattr(request, "state", None)
    if state is not None:
        try:
            setattr(state, _CONSUMER_ATTR, payload)
        except Exception:
            pass
    # Django HttpRequest / Flask request have no `.state`; stash on the object.
    try:
        setattr(request, _CONSUMER_ATTR, payload)
    except Exception:
        pass


def _read_consumer(request: Any | None = None) -> dict[str, str]:
    """Resolve the consumer from the request object, then the contextvar."""
    if request is not None:
        state = getattr(request, "state", None)
        stored = getattr(state, _CONSUMER_ATTR, None) if state is not None else None
        if not isinstance(stored, dict):
            stored = getattr(request, _CONSUMER_ATTR, None)
        if isinstance(stored, dict):
            return stored
    ctx_value = _consumer_ctx.get()
    return ctx_value if isinstance(ctx_value, dict) else dict(_EMPTY_CONSUMER)


def _apply_consumer(ctx: Any, consumer: dict[str, str]) -> None:
    ctx.consumer_id = str(consumer.get("consumer_id") or "")
    ctx.consumer_name = str(consumer.get("consumer_name") or "")
    ctx.consumer_group = str(consumer.get("consumer_group") or "")


def _response_info(
    ctx: Any,
    request_info: RequestInfo,
    *,
    status_code: int,
    headers: dict[str, str],
    attributes: dict,
    response_time_ms: float,
    sampled: bool,
) -> ResponseInfo:
    """The ResponseInfo for ``sample_on_response`` / ``mask_response_body``,
    once ``ctx`` carries the route template and the resolved consumer."""
    return ResponseInfo(
        request=request_info,
        status_code=status_code,
        headers=lower_headers(headers),
        attributes=attributes,
        route=ctx.path,
        response_time_ms=max(response_time_ms, 0.0),
        consumer_id=ctx.consumer_id,
        consumer_name=ctx.consumer_name,
        consumer_group=ctx.consumer_group,
        sampled=sampled,
    )


def track_consumer(
    request: Any | None = None,
    *,
    identifier: str,
    name: str | None = None,
    group: str | None = None,
) -> None:
    """
    Attach a consumer identity to the current request.

    Call this from your own code once you have resolved who the caller is
    (e.g. after auth). APILens never infers the consumer automatically —
    whatever you pass here is exactly what is reported.

    ``request`` is optional. Omit it (or pass ``None``) when calling from a
    hook that runs before the framework request object is available, such as
    Flask's ``@app.before_request``. The identity is stored on a contextvar
    and picked up by the middleware at response time::

        # Flask — called without request arg from before_request
        from flask import g
        from apilens.flask import set_consumer

        @app.before_request
        def identify_consumer():
            if g.current_user:
                set_consumer(
                    identifier=g.current_user["email"],
                    name=g.current_user.get("name"),
                    group=g.current_user.get("role"),
                )

        # FastAPI — pass the Request object from a dependency
        from fastapi import Depends, Request
        from apilens.fastapi import set_consumer

        async def consumer_dep(request: Request):
            user = getattr(request.state, "user", None)
            if user:
                set_consumer(request, identifier=user.id, name=user.username)

        @app.get("/orders")
        async def list_orders(_=Depends(consumer_dep)):
            ...

        # Django — call from a view or set APILENS_GET_CONSUMER in settings
        from apilens.django import set_consumer

        def my_view(request):
            if request.user.is_authenticated:
                set_consumer(request, identifier=request.user.email)
    """
    payload = {
        "consumer_id": str(identifier or "").strip(),
        "consumer_name": str(name or "").strip(),
        "consumer_group": str(group or "").strip(),
    }
    _store_consumer(request, payload)


def set_consumer(
    request: Any | None = None,
    *,
    identifier: str,
    name: str | None = None,
    group: str | None = None,
) -> None:
    """
    Attach a consumer identity to the current request.

    Alias for :func:`track_consumer`. Preferred name when following the
    ``before_request`` / dependency-injection pattern used in Flask, FastAPI,
    Django, and Starlette.

    ``request`` is optional — omit it when calling from a hook where the
    framework request object is not yet available (e.g. Flask's
    ``@app.before_request``). The value is stored on a contextvar and picked
    up by the middleware at response time.

    Example (Flask)::

        from flask import g
        from apilens.flask import set_consumer

        @app.before_request
        def identify_consumer():
            if g.current_user:
                set_consumer(
                    identifier=g.current_user["email"],
                    name=g.current_user.get("name"),
                    group=g.current_user.get("role"),
                )
    """
    track_consumer(request, identifier=identifier, name=name, group=group)


class ApiLensASGIMiddleware:
    """Generic ASGI middleware for HTTP request capture."""

    @env_defaults  # options not passed are read from APILENS_* env vars
    def __init__(
        self,
        app,
        client: ApiLensClient,
        *,
        project_slug: str = "",
        app_id: str = "",
        environment: str | None = None,
        capture_profile: CaptureProfile | None = None,
        enable_request_logging: bool = True,
        log_request_body: bool = True,
        log_response_body: bool = True,
        capture_payloads: bool = True,
        capture_headers: bool = True,
        capture_validation_errors: bool = True,
        capture_locals: bool = False,
        capture_spans: bool = True,
        capture_db_spans: bool = True,
        capture_logs: CaptureLogs = "errors",
        service_name: str = "",
        max_payload_bytes: int = 65536,
        redact_query_params: list[str] | None = None,
        redact_headers: list[str] | None = None,
        redact_body_fields: list[str] | None = None,
        mask_request_body: BodyMasker | None = None,
        mask_response_body: BodyMasker | None = None,
        capture_content_types: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        exclude_user_agents: list[str] | None = None,
        default_exclusions: bool = True,
        sample_rate: float = 1.0,
        sample_on_request: SampleOnRequest | None = None,
        sample_on_response: SampleOnResponse | None = None,
        continue_trace_sampling: bool = True,
        get_consumer: Callable[..., Any] | None = None,
        route_resolver: Callable[[dict], str | None] | None = None,
        parametrize_paths: bool = True,
        flush_on_shutdown: bool = True,
        shutdown_timeout: float = DEFAULT_SHUTDOWN_TIMEOUT,
    ) -> None:
        self.app = app
        self.client = client
        self.project_slug = project_slug
        # Optional: code > APILENS_APP_ID > OTEL_SERVICE_NAME > "" (the
        # project's default app). Free-form; the server slugifies it.
        self.app_id = app_id = resolve_and_log_app_id(app_id)
        self.environment = environment
        # ``capture_profile`` ("metadata" | "redacted" | "full") already set the
        # defaults of the capture flags below (see ``_profile``); flags passed
        # explicitly won over it. Kept for reporting.
        self.capture_profile = normalize_profile(capture_profile)
        self.enable_request_logging = enable_request_logging
        # Parse 400/422 validation error bodies into ``validation_errors``.
        self.capture_validation_errors = capture_validation_errors
        # Opt-in frame locals in exception traces (innermost 10 frames, 20
        # names, 256 chars each, masked). Forced off under the ``metadata``
        # and ``redacted`` profiles.
        self.capture_locals = effective_capture_locals(capture_locals, self.capture_profile)
        self.log_request_body = log_request_body
        self.log_response_body = log_response_body
        self.capture_payloads = capture_payloads and enable_request_logging
        self.capture_headers = capture_headers and enable_request_logging
        self.max_payload_bytes = max(0, int(max_payload_bytes))
        # PII redaction: regexes matched (case-insensitive) against query
        # parameter / header / JSON body field NAMES; matched values become
        # ``[redacted]`` before anything leaves the app. Anchor for exact
        # matches (r"^card_number$"). Built-in SENSITIVE_HEADERS always apply.
        self.redactor = Redactor(
            query_params=redact_query_params or (),
            headers=redact_headers or (),
            body_fields=redact_body_fields or (),
        )
        # Body mask callbacks ``(RequestInfo | ResponseInfo, bytes) -> bytes |
        # None`` run on the truncated raw bytes BEFORE the regex field masking
        # above (which, with its built-ins, still applies to their output).
        # ``None`` or an exception stores the whole body as ``[masked]``.
        self.mask_request_body = mask_request_body
        self.mask_response_body = mask_response_body
        # Bodies are captured only for these media types (default JSON,
        # ``+json``, ``text/*`` and form-encoded; globs, case-insensitive).
        # Any other body (multipart, binary) is never buffered and is stored
        # as ``[<content-type>, N bytes omitted]``. Form-encoded bodies are
        # masked field by field like a query string.
        self.content_types = ContentTypeFilter(capture_content_types)
        # Regexes (case-insensitive, matched against the path without query
        # string) whose requests bypass capture entirely — no record, span or
        # log. Compiled once here; APILENS_EXCLUDE_PATHS adds to them.
        # ``exclude_user_agents`` does the same for the User-Agent header
        # (APILENS_EXCLUDE_USER_AGENTS adds to it). Built-in health/probe
        # exclusions apply first unless ``default_exclusions=False``.
        self.excluder = RequestExcluder(
            exclude_paths, exclude_user_agents, default_exclusions=default_exclusions
        )
        # Fraction of requests (0.0-1.0) whose detail is kept. A sampled-out
        # request still sends its base record (so metrics stay exact) with
        # ``sampled=False`` and no headers, bodies, spans or error log. A
        # request that raised or answered 5xx is always kept (errors are never
        # sampled).
        # ``sample_on_request(RequestInfo) -> bool | float | None`` decides per
        # request before the app runs: a bool is final, a float is a keep
        # probability, ``None`` (or an exception, logged once) uses the rate.
        self.sampler = RequestSampler(sample_rate, sample_on_request)
        # ``sample_on_response(ResponseInfo) -> bool | float | None`` runs after
        # the response (route, status, latency, consumer, attributes known) and
        # can drop a kept request's detail; it never un-drops one. ``None`` (or
        # an exception, logged once) keeps the request-stage decision. Child
        # spans are held until it has answered.
        self.response_sampler = ResponseSampler(sample_on_response)
        # Follow the sample rate of the service that started the trace
        # (``tracestate: apilens=r:<rate>``) instead of ``sample_rate``, so a
        # trace is kept or dropped as a whole (ADR 0018). False: this service
        # always decides with its own rate. Env APILENS_CONTINUE_TRACE_SAMPLING.
        self.continue_trace_sampling = bool(continue_trace_sampling)
        # Framework hook that maps a matched request scope to its route template
        # (``/product/{id}``). Runs after the app handled the request, when
        # routing has resolved. Heuristic fallback applies when it returns None.
        self.route_resolver = route_resolver
        self.parametrize_paths = parametrize_paths
        # Optional callback to centralize consumer extraction, e.g.
        #   get_consumer=lambda scope, headers: headers.get("x-user")
        # Return a str, dict, object or None. Never invoked automatically
        # against auth state — it only runs the resolver you provide.
        self.get_consumer = get_consumer
        # Without an app_id spans carry an empty one, like requests and logs.
        # APILENS_CAPTURE_SPANS=false is a global kill-switch (env wins over code).
        self.capture_spans = capture_spans and env_spans_enabled()
        # Database statements become child ``db`` spans while spans are on.
        self.capture_db_spans = bool(capture_db_spans) and self.capture_spans
        if self.capture_spans:
            configure_spans(
                client,
                app_id=app_id,
                environment=environment,
                service_name=service_name or app_id,
                instrument_db=self.capture_db_spans,
                sample_rate=self.sampler.rate,
            )
        # Calls to LLM providers are captured with their tokens and cost
        # (``capture_llm_calls`` on the client config, default on).
        instrument_llm_calls(client, app_id=app_id, environment=environment, redactor=self.redactor)
        # Records the app logs at the capture_logs level and above (ERROR by
        # default) become logs on the current trace via a root-logger handler;
        # "off" leaves logging alone.
        self.capture_logs = normalize_capture_logs(capture_logs)
        if self.capture_logs != "off":
            install_log_handler(
                client,
                app_id=app_id,
                environment=environment,
                link_spans=self.capture_spans,
                capture_logs=self.capture_logs,
            )
        # Graceful shutdown: flush on the ASGI ``lifespan`` shutdown event, with
        # an ``atexit`` fallback for servers that never send one. Bounded by
        # ``shutdown_timeout`` seconds. APILENS_FLUSH_ON_SHUTDOWN=false disables.
        self.shutdown_timeout = shutdown_timeout
        self.flush_on_shutdown = flush_on_shutdown and env_flush_on_shutdown()
        if self.flush_on_shutdown:
            register_atexit(client, shutdown_timeout)
        # App metadata (POST /v1/metadata): framework, versions, route
        # templates and the effective config above, once per process, sent
        # from a background thread. ``__call__`` hands it ``scope["app"]``.
        self._metadata_hint = start_asgi_metadata(self)
        try:
            _wrap_starlette_exception_handlers(app)
        except Exception:  # pragma: no cover - best effort, never break the app
            logger.debug("API Lens could not wrap exception handlers", exc_info=True)

    async def _lifespan(self, scope, receive, send) -> None:
        """Pass the lifespan protocol through, draining the queue on shutdown.

        The flush runs after the app's own shutdown handlers (so anything they
        log is delivered) and before the server is told shutdown is complete.
        """
        shutting_down = False
        flushed = False

        async def flush() -> None:
            nonlocal flushed
            if not flushed:
                flushed = True
                await shutdown_client_async(self.client, self.shutdown_timeout)

        async def wrapped_receive():
            nonlocal shutting_down
            message = await receive()
            if message.get("type") == "lifespan.startup":
                revive_client(self.client)
            elif message.get("type") == "lifespan.shutdown":
                shutting_down = True
            return message

        async def wrapped_send(message: dict[str, Any]) -> None:
            if message.get("type") in ("lifespan.shutdown.complete", "lifespan.shutdown.failed"):
                await flush()
            await send(message)

        try:
            await self.app(scope, wrapped_receive, wrapped_send)
        finally:
            # The app raised (or returned) mid-shutdown without completing it.
            if shutting_down:
                await flush()

    def _excluded(self, scope) -> bool:
        user_agent = None
        if self.excluder.checks_user_agent:
            for key, value in scope.get("headers") or ():
                if key.lower() == b"user-agent":
                    user_agent = value.decode("latin-1")
                    break
        return self.excluder.matches(scope.get("path"), user_agent)

    async def __call__(self, scope, receive, send) -> None:
        hint = getattr(self, "_metadata_hint", None)
        if hint is not None and hint.waiting:
            hint.note(scope.get("app"))
        if scope.get("type") == "lifespan" and self.flush_on_shutdown:
            await self._lifespan(scope, receive, send)
            return
        if scope.get("type") != "http" or self._excluded(scope):
            await self.app(scope, receive, send)
            return
        # Remote capture policy from the last heartbeat (narrows, never widens
        # the options above). Disabled: no record, span or log at all.
        policy = policy_for(self.client, self.app_id)
        if not policy.enabled:
            await self.app(scope, receive, send)
            return
        max_payload_bytes = policy.cap_payload_bytes(self.max_payload_bytes)

        headers = _headers_to_dict(scope.get("headers", []))
        path = _normalize_path(scope.get("path", "/"))
        # raw_path keeps the exact request URL incl. query string (with any
        # matching parameter values redacted); `path` stays query-free for
        # endpoint-template resolution.
        query = (scope.get("query_string") or b"").decode("latin-1")
        raw_path = f"{path}?{self.redactor.redact_query(query)}" if query else path
        method = (scope.get("method") or "GET").upper()
        client_ip = _extract_ip(headers, fallback=(scope.get("client") or ("", 0))[0] or "")
        trace_id, span_id, parent_span_id, trace_token = begin_request_trace(headers.get("traceparent"))
        # Sampled out: base record only. Trace context above still propagates.
        # Decided before the app runs, so a sampled-out body is never buffered.
        sampled, detail_rate = decide_request(
            self.sampler,
            lambda: RequestInfo(
                method=method,
                path=path,
                raw_path=raw_path,
                headers=MappingProxyType(lower_headers(headers)),
                query=query,
                client_ip=client_ip,
            ),
            cap=policy.sample_rate,
            trace_id=trace_id,
            tracestate=headers.get("tracestate"),
            continued=bool(parent_span_id),
            continue_trace_sampling=self.continue_trace_sampling,
        )
        sampled_token = set_detail_sampled(sampled)
        # Child spans are held until the response: only then is it known
        # whether the request's detail is kept (sample_on_response, an error,
        # a slow response) and which endpoint and consumer they belong to.
        held_spans_token = hold_child_spans()
        # What the posture allows; ``sampled`` then decides what is buffered.
        allow_headers = self.capture_headers and policy.capture_headers
        allow_response_body = (
            self.capture_payloads and self.log_response_body and policy.capture_response_body and max_payload_bytes > 0
        )
        capture_headers = allow_headers and sampled
        capture_payloads = self.capture_payloads and sampled
        capture_request_body = (
            capture_payloads and self.log_request_body and policy.capture_request_body and max_payload_bytes > 0
        )
        capture_response_body = allow_response_body and sampled
        request_content_type = headers.get("content-type", "")
        # Only bodies of a captured content type are buffered at all; for the
        # rest just the byte count is kept for the omitted-body placeholder.
        buffer_request_body = capture_request_body and self.content_types.allows(request_content_type)
        buffer_response_body = False

        request_payload_chunks: list[bytes] = []
        request_payload_len = 0
        request_body_size = 0

        ctx = CaptureContext(
            method=method,
            path=path,
            raw_path=raw_path,
            project_slug=self.project_slug or self.client.config.project_slug,
            app_id=self.app_id,
            request_size=_to_int(headers.get("content-length"), 0),
            ip_address=client_ip,
            user_agent=_extract_user_agent(headers),
            base_url=_detect_base_url_from_headers(headers, default_scheme=scope.get("scheme", "https")),
            request_headers=serialize_headers(headers, redactor=self.redactor) if capture_headers else "",
            trace_id=trace_id,
            span_id=span_id,
            sampled=sampled,
        )

        started_at = time.perf_counter()
        status_code = 500
        response_size = 0
        response_payload_chunks: list[bytes] = []
        response_payload_len = 0
        response_headers_json = ""
        response_headers: dict[str, str] = {}
        # A validation error response (422/400 JSON) is buffered separately so
        # its field errors are parsed even when the response body itself is
        # not captured or the request's detail was sampled out.
        buffer_validation_body = False
        validation_chunks: list[bytes] = []
        validation_len = 0
        token = _consumer_ctx.set(None)
        attributes_token = begin_request_attributes()

        async def wrapped_receive():
            nonlocal request_payload_len, request_body_size
            message = await receive()
            if capture_request_body and message.get("type") == "http.request":
                body = message.get("body") or b""
                request_body_size += len(body)
                if buffer_request_body and body and request_payload_len < max_payload_bytes:
                    remaining = max_payload_bytes - request_payload_len
                    part = body[:remaining]
                    request_payload_chunks.append(part)
                    request_payload_len += len(part)
            return message

        async def wrapped_send(message: dict[str, Any]) -> None:
            nonlocal status_code, response_size, response_payload_len, response_headers_json, response_headers
            nonlocal buffer_response_body, buffer_validation_body, validation_len
            msg_type = message.get("type")
            if msg_type == "http.response.start":
                status_code = int(message.get("status") or 500)
                response_headers = _headers_to_dict(message.get("headers") or [])
                # A 5xx is always kept (errors are never sampled), so its body
                # is buffered even when the request was sampled out.
                buffer_response_body = (
                    capture_response_body or (allow_response_body and status_code >= 500)
                ) and self.content_types.allows(response_headers.get("content-type"))
                buffer_validation_body = self.capture_validation_errors and is_validation_response(
                    status_code, response_headers.get("content-type")
                )
                if capture_headers:
                    response_headers_json = serialize_headers(response_headers, redactor=self.redactor)
            elif msg_type == "http.response.body":
                body = message.get("body") or b""
                response_size += len(body)
                if buffer_validation_body and body:
                    if validation_len + len(body) > MAX_VALIDATION_BODY_BYTES:
                        # Truncated JSON would not parse; stop buffering.
                        buffer_validation_body = False
                        validation_chunks.clear()
                    else:
                        validation_chunks.append(body)
                        validation_len += len(body)
                if buffer_response_body and response_payload_len < max_payload_bytes:
                    remaining = max_payload_bytes - response_payload_len
                    part = body[:remaining]
                    response_payload_chunks.append(part)
                    response_payload_len += len(part)
            await send(message)
            if msg_type == "http.response.body" and not message.get("more_body", False):
                mark_response_sent()

        captured_exc: BaseException | None = None
        handled_exc, handled_token = _begin_handled_exceptions()
        try:
            await self.app(scope, wrapped_receive, wrapped_send)
        except BaseException as exc:
            captured_exc = exc
            raise
        finally:
            _end_handled_exceptions(handled_token)
            # The exception to log: one that raised past us, else one the
            # framework rendered as a 5xx itself (exception handlers).
            error_exc = _request_exception(captured_exc, handled_exc, status_code)
            # Routing has resolved now, so ask the framework for the matched
            # route template and group under it. raw_path keeps the real URL.
            if self.route_resolver is not None:
                try:
                    template = self.route_resolver(scope)
                except Exception:
                    template = None
            else:
                template = None
            ctx.path = resolve_endpoint_path(template, path, self.parametrize_paths)
            consumer = dict(_read_consumer())
            scope_state = scope.get("state")
            if isinstance(scope_state, dict):
                state_consumer = scope_state.get(_CONSUMER_ATTR)
                if isinstance(state_consumer, dict):
                    consumer = {**consumer, **state_consumer}
            if self.get_consumer is not None and not consumer.get("consumer_id"):
                try:
                    resolved = self.get_consumer(scope, headers)
                except Exception:
                    resolved = None
                if resolved is not None:
                    consumer = normalize_consumer(resolved)
            _apply_consumer(ctx, consumer)
            attributes = current_request_attributes()
            ctx.attributes = attributes
            request_info = RequestInfo(
                method=ctx.method,
                path=path,
                raw_path=raw_path,
                headers=lower_headers(headers),
                attributes=attributes,
                query=query,
                client_ip=client_ip,
            )
            response_time_ms = (time.perf_counter() - started_at) * 1000.0
            response_info = _response_info(
                ctx,
                request_info,
                status_code=status_code,
                headers=response_headers,
                attributes=attributes,
                response_time_ms=response_time_ms,
                sampled=sampled,
            )
            is_error = _is_error(error_exc, status_code)
            # Errors are never sampled: a failing request is kept whatever
            # sample_rate or sample_on_response said.
            kept, detail_rate = (
                (True, 1.0)
                if is_error
                else self.response_sampler.decide_with_rate(sampled, lambda: response_info, trace_id, detail_rate)
            )
            # Its dependency summary goes on the request record either way;
            # its spans are kept with it, or when it was slow.
            keep_spans, span_stamp = finish_request_detail(
                held_spans_token,
                ctx,
                kept=kept,
                sampled=sampled,
                response_time_ms=response_time_ms,
                failed=is_error,
                rate=detail_rate,
                policy=policy,
            )
            reset_detail_sampled(sampled_token)
            if not kept:
                # Dropped after the response: base record only, as if it had
                # been sampled out at request start.
                ctx.sampled = False
                ctx.request_headers = ""
                response_headers_json = ""
                capture_request_body = capture_response_body = False
            elif not sampled:
                # Sampled out at request start but failed: keep it with the
                # headers and response body the posture allows. Its request
                # body was never buffered.
                ctx.sampled = True
                if allow_headers:
                    ctx.request_headers = serialize_headers(headers, redactor=self.redactor)
                    response_headers_json = serialize_headers(response_headers, redactor=self.redactor)
                capture_response_body = allow_response_body
            request_payload = (
                capture_body(
                    b"".join(request_payload_chunks),
                    size=max(request_body_size, ctx.request_size),
                    content_type=request_content_type,
                    content_types=self.content_types,
                    redactor=self.redactor,
                    masker=self.mask_request_body,
                    info=request_info,
                )
                if capture_request_body
                else ""
            )
            response_payload = (
                capture_body(
                    b"".join(response_payload_chunks),
                    size=response_size,
                    content_type=response_headers.get("content-type"),
                    content_types=self.content_types,
                    redactor=self.redactor,
                    masker=self.mask_response_body,
                    info=response_info,
                )
                if capture_response_body
                else ""
            )
            ctx.request_payload = request_payload
            if buffer_validation_body and validation_chunks:
                ctx.validation_errors = parse_validation_errors(
                    status_code,
                    b"".join(validation_chunks),
                    response_headers.get("content-type"),
                    self.redactor,
                )
            capture_response(
                self.client,
                ctx,
                status_code=status_code,
                response_size=response_size,
                started_at=started_at,
                environment=self.environment,
                response_payload=response_payload,
                response_headers=response_headers_json,
                response_time_ms=response_time_ms,
            )
            if self.capture_spans and keep_spans:
                record_span(
                    stamp=span_stamp,
                    name=f"{ctx.method} {ctx.path}",
                    kind="server",
                    trace_id=trace_id,
                    span_id=span_id,
                    parent_span_id=parent_span_id,
                    duration_ms=(time.perf_counter() - started_at) * 1000.0,
                    status="error" if is_error else "ok",
                    status_code=status_code,
                    attributes=span_attributes(attributes),
                )
            # The exception log does not depend on span capture.
            _maybe_record_error(
                exc=error_exc,
                status_code=status_code,
                trace_id=trace_id,
                span_id=span_id if self.capture_spans else "",
                method=ctx.method,
                path=ctx.path,
                consumer=consumer,
                client=self.client,
                app_id=self.app_id,
                environment=self.environment,
                capture_locals=getattr(self, "capture_locals", False),
                redactor=self.redactor,
            )
            _consumer_ctx.reset(token)
            end_request_attributes(attributes_token)
            end_request_trace(trace_token)
            # Inline (serverless) mode: the response has been sent by now, so
            # deliver this request's records before the runtime can freeze the
            # process. A cancelled request skips it (the task is being torn down).
            if _is_inline(self.client) and not isinstance(captured_exc, asyncio.CancelledError):
                await _flush_inline_async(self.client)


class ApiLensWSGIMiddleware:
    """WSGI wrapper for Flask and other WSGI applications."""

    @env_defaults  # options not passed are read from APILENS_* env vars
    def __init__(
        self,
        app: Callable,
        client: ApiLensClient,
        *,
        project_slug: str = "",
        app_id: str = "",
        environment: str | None = None,
        capture_profile: CaptureProfile | None = None,
        enable_request_logging: bool = True,
        log_request_body: bool = True,
        log_response_body: bool = True,
        capture_payloads: bool = True,
        capture_headers: bool = True,
        capture_locals: bool = False,
        capture_spans: bool = True,
        capture_db_spans: bool = True,
        capture_logs: CaptureLogs = "errors",
        service_name: str = "",
        max_payload_bytes: int = 65536,
        redact_query_params: list[str] | None = None,
        redact_headers: list[str] | None = None,
        redact_body_fields: list[str] | None = None,
        mask_request_body: BodyMasker | None = None,
        mask_response_body: BodyMasker | None = None,
        capture_content_types: list[str] | None = None,
        exclude_paths: list[str] | None = None,
        exclude_user_agents: list[str] | None = None,
        default_exclusions: bool = True,
        sample_rate: float = 1.0,
        sample_on_request: SampleOnRequest | None = None,
        sample_on_response: SampleOnResponse | None = None,
        continue_trace_sampling: bool = True,
        get_consumer: Callable[..., Any] | None = None,
        route_resolver: Callable[[dict], str | None] | None = None,
        parametrize_paths: bool = True,
        flush_on_shutdown: bool = True,
        shutdown_timeout: float = DEFAULT_SHUTDOWN_TIMEOUT,
    ) -> None:
        self.app = app
        self.client = client
        self.project_slug = project_slug
        # Optional: code > APILENS_APP_ID > OTEL_SERVICE_NAME > "" (the
        # project's default app). Free-form; the server slugifies it.
        self.app_id = app_id = resolve_and_log_app_id(app_id)
        self.environment = environment
        self.capture_profile = normalize_profile(capture_profile)
        # Opt-in frame locals in exception traces; off under ``metadata`` /
        # ``redacted`` (same as the ASGI middleware).
        self.capture_locals = effective_capture_locals(capture_locals, self.capture_profile)
        self.enable_request_logging = enable_request_logging
        self.log_request_body = log_request_body
        self.log_response_body = log_response_body
        self.capture_payloads = capture_payloads and enable_request_logging
        self.capture_headers = capture_headers and enable_request_logging
        self.max_payload_bytes = max(0, int(max_payload_bytes))
        # PII redaction — same semantics as the ASGI middleware (regexes on
        # names; values become ``[redacted]`` before anything leaves the app).
        self.redactor = Redactor(
            query_params=redact_query_params or (),
            headers=redact_headers or (),
            body_fields=redact_body_fields or (),
        )
        # Body mask callbacks — same semantics as the ASGI middleware.
        self.mask_request_body = mask_request_body
        self.mask_response_body = mask_response_body
        # Content-type aware body capture — same semantics as ASGI.
        self.content_types = ContentTypeFilter(capture_content_types)
        # Excluded paths / user agents (plus the built-in defaults) bypass
        # capture entirely — same semantics as ASGI.
        self.excluder = RequestExcluder(
            exclude_paths, exclude_user_agents, default_exclusions=default_exclusions
        )
        # Request-detail sampling (``sample_rate`` + ``sample_on_request`` +
        # ``sample_on_response``) — same semantics as the ASGI middleware.
        self.sampler = RequestSampler(sample_rate, sample_on_request)
        self.response_sampler = ResponseSampler(sample_on_response)
        # Follow the sample rate of the service that started the trace
        # (``tracestate: apilens=r:<rate>``) instead of ``sample_rate``, so a
        # trace is kept or dropped as a whole (ADR 0018). False: this service
        # always decides with its own rate. Env APILENS_CONTINUE_TRACE_SAMPLING.
        self.continue_trace_sampling = bool(continue_trace_sampling)
        # Framework hook that maps a WSGI environ to its route template. Runs
        # after the app handled the request. Heuristic fallback when None.
        self.route_resolver = route_resolver
        self.parametrize_paths = parametrize_paths
        # Optional callback to centralize consumer extraction, e.g.
        #   get_consumer=lambda environ: environ.get("HTTP_X_USER")
        # Return a str, dict, object or None. Prefer calling track_consumer()
        # inside your view when you have the framework request object.
        self.get_consumer = get_consumer
        # Without an app_id spans carry an empty one, like requests and logs.
        # APILENS_CAPTURE_SPANS=false is a global kill-switch (env wins over code).
        self.capture_spans = capture_spans and env_spans_enabled()
        # Database statements become child ``db`` spans while spans are on.
        self.capture_db_spans = bool(capture_db_spans) and self.capture_spans
        if self.capture_spans:
            configure_spans(
                client,
                app_id=app_id,
                environment=environment,
                service_name=service_name or app_id,
                instrument_db=self.capture_db_spans,
                sample_rate=self.sampler.rate,
            )
        # Calls to LLM providers are captured with their tokens and cost
        # (``capture_llm_calls`` on the client config, default on).
        instrument_llm_calls(client, app_id=app_id, environment=environment, redactor=self.redactor)
        # Records the app logs at the capture_logs level and above (ERROR by
        # default) become logs on the current trace via a root-logger handler;
        # "off" leaves logging alone.
        self.capture_logs = normalize_capture_logs(capture_logs)
        if self.capture_logs != "off":
            install_log_handler(
                client,
                app_id=app_id,
                environment=environment,
                link_spans=self.capture_spans,
                capture_logs=self.capture_logs,
            )
        # Graceful shutdown: WSGI has no lifespan, so flush from ``atexit``
        # (gunicorn/uwsgi workers exit normally on SIGTERM), bounded by
        # ``shutdown_timeout`` seconds. APILENS_FLUSH_ON_SHUTDOWN=false disables.
        self.shutdown_timeout = shutdown_timeout
        self.flush_on_shutdown = flush_on_shutdown and env_flush_on_shutdown()
        if self.flush_on_shutdown:
            register_atexit(client, shutdown_timeout)
        # App metadata (POST /v1/metadata), once per process, off-thread.
        start_wsgi_metadata(self)

    def __call__(self, environ: dict[str, Any], start_response: Callable) -> Any:
        # Excluded requests go straight to the app: no wrapping, no body buffering.
        user_agent = environ.get("HTTP_USER_AGENT") if self.excluder.checks_user_agent else None
        if self.excluder.matches(environ.get("PATH_INFO"), user_agent):
            return self.app(environ, start_response)
        # Remote capture policy from the last heartbeat (narrows, never widens
        # the options above). Disabled: no record, span or log at all.
        policy = policy_for(self.client, self.app_id)
        if not policy.enabled:
            return self.app(environ, start_response)
        return self._capture(environ, start_response, policy)

    def _capture(self, environ: dict[str, Any], start_response: Callable, policy: Policy = ALLOW_ALL) -> Any:
        max_payload_bytes = policy.cap_payload_bytes(self.max_payload_bytes)
        started_at = time.perf_counter()
        consumer_token = _consumer_ctx.set(None)
        attributes_token = begin_request_attributes()
        trace_id, span_id, parent_span_id, trace_token = begin_request_trace(environ.get("HTTP_TRACEPARENT"))

        clean_path = _normalize_path(environ.get("PATH_INFO") or "/")
        query = environ.get("QUERY_STRING")
        path = f"{clean_path}?{self.redactor.redact_query(query)}" if query else clean_path

        xff = (environ.get("HTTP_X_FORWARDED_FOR") or "").strip()
        if xff:
            ip_address = xff.split(",", 1)[0].strip()
        else:
            ip_address = (environ.get("HTTP_X_REAL_IP") or "").strip() or (environ.get("REMOTE_ADDR") or "")

        method = (environ.get("REQUEST_METHOD") or "GET").upper()
        request_headers = _wsgi_request_headers(environ)
        # Sampled out: base record only. Trace context above still propagates.
        # Decided before the body is read, so a sampled-out body never is.
        sampled, detail_rate = decide_request(
            self.sampler,
            lambda: RequestInfo(
                method=method,
                path=clean_path,
                raw_path=path,
                headers=MappingProxyType(dict(request_headers)),
                query=query or "",
                client_ip=ip_address,
            ),
            cap=policy.sample_rate,
            trace_id=trace_id,
            tracestate=environ.get("HTTP_TRACESTATE"),
            continued=bool(parent_span_id),
            continue_trace_sampling=self.continue_trace_sampling,
        )
        sampled_token = set_detail_sampled(sampled)
        # Child spans are held until the response: only then is it known
        # whether the request's detail is kept (sample_on_response, an error,
        # a slow response) and which endpoint and consumer they belong to.
        held_spans_token = hold_child_spans()
        # What the posture allows; ``sampled`` then decides what is buffered.
        allow_headers = self.capture_headers and policy.capture_headers
        allow_response_body = (
            self.capture_payloads and self.log_response_body and policy.capture_response_body and max_payload_bytes > 0
        )
        capture_headers = allow_headers and sampled
        capture_payloads = self.capture_payloads and sampled
        request_content_type = environ.get("CONTENT_TYPE") or ""
        capture_request_body = (
            capture_payloads and self.log_request_body and policy.capture_request_body and max_payload_bytes > 0
        )
        capture_response_body = allow_response_body and sampled
        buffer_response_body = False
        # Captured raw here; masked after the app ran, so the mask callback
        # sees the attributes the handler set (``set_request_attribute``).
        # Bodies of a non-captured content type (multipart, binary) are never
        # read here; the app gets the untouched stream.
        request_body = b""
        if capture_request_body and self.content_types.allows(request_content_type):
            stream = environ.get("wsgi.input")
            if stream is not None and hasattr(stream, "read"):
                body = stream.read(max_payload_bytes)
                request_body = body or b""
                # Reset stream so app can consume the same bytes.
                try:
                    import io

                    environ["wsgi.input"] = io.BytesIO(body + stream.read())
                except Exception:
                    pass

        request_headers_json = (
            serialize_headers(request_headers, redactor=self.redactor)
            if capture_headers
            else ""
        )

        ctx = CaptureContext(
            method=method,
            path=path,
            raw_path=path,
            project_slug=self.project_slug or self.client.config.project_slug,
            app_id=self.app_id,
            request_size=_to_int(environ.get("CONTENT_LENGTH"), 0),
            ip_address=ip_address,
            user_agent=(environ.get("HTTP_USER_AGENT") or "").strip(),
            request_headers=request_headers_json,
            base_url=_detect_base_url_from_environ(environ),
            trace_id=trace_id,
            span_id=span_id,
            sampled=sampled,
        )

        status_code = 500
        response_size = 0
        response_payload_chunks: list[bytes] = []
        response_payload_len = 0
        response_headers_json = ""
        response_headers: dict[str, str] = {}

        def wrapped_start_response(status: str, headers: list[tuple[str, str]], exc_info=None):
            nonlocal status_code, response_headers_json, response_headers, buffer_response_body
            status_code = _to_int(status.split(" ", 1)[0], 500)
            response_headers = {str(k): str(v) for k, v in (headers or [])}
            # A 5xx is always kept (errors are never sampled), so its body is
            # buffered even when the request was sampled out.
            buffer_response_body = (
                capture_response_body or (allow_response_body and status_code >= 500)
            ) and self.content_types.allows(lower_headers(response_headers).get("content-type"))
            if capture_headers:
                response_headers_json = serialize_headers(response_headers, redactor=self.redactor)
            return start_response(status, headers, exc_info)

        result = None
        captured_exc: BaseException | None = None
        handled_exc, handled_token = _begin_handled_exceptions()
        try:
            result = self.app(environ, wrapped_start_response)
            for chunk in result:
                response_size += len(chunk or b"")
                if buffer_response_body and response_payload_len < max_payload_bytes:
                    piece = chunk or b""
                    remaining = max_payload_bytes - response_payload_len
                    part = piece[:remaining]
                    response_payload_chunks.append(part)
                    response_payload_len += len(part)
                yield chunk
        except BaseException as exc:
            captured_exc = exc
            raise
        finally:
            close = getattr(result, "close", None)
            if callable(close):
                close()
            _end_handled_exceptions(handled_token)
            # The exception to log: one that raised past us, else one the
            # framework rendered as a 5xx itself (Flask's handle_exception).
            error_exc = _request_exception(captured_exc, handled_exc, status_code)
            # Group under the matched route template; raw_path keeps the real
            # URL (query string included) for the request log.
            if self.route_resolver is not None:
                try:
                    template = self.route_resolver(environ)
                except Exception:
                    template = None
            else:
                template = None
            ctx.path = resolve_endpoint_path(template, clean_path, self.parametrize_paths)
            consumer = dict(_read_consumer())
            if self.get_consumer is not None and not consumer.get("consumer_id"):
                try:
                    resolved = self.get_consumer(environ)
                except Exception:
                    resolved = None
                if resolved is not None:
                    consumer = normalize_consumer(resolved)
            _apply_consumer(ctx, consumer)
            attributes = current_request_attributes()
            ctx.attributes = attributes
            request_info = RequestInfo(
                method=ctx.method,
                path=clean_path,
                raw_path=path,
                headers=request_headers,
                attributes=attributes,
                query=query or "",
                client_ip=ip_address,
            )
            response_time_ms = (time.perf_counter() - started_at) * 1000.0
            response_info = _response_info(
                ctx,
                request_info,
                status_code=status_code,
                headers=response_headers,
                attributes=attributes,
                response_time_ms=response_time_ms,
                sampled=sampled,
            )
            is_error = _is_error(error_exc, status_code)
            # Errors are never sampled: a failing request is kept whatever
            # sample_rate or sample_on_response said.
            kept, detail_rate = (
                (True, 1.0)
                if is_error
                else self.response_sampler.decide_with_rate(sampled, lambda: response_info, trace_id, detail_rate)
            )
            # Its dependency summary goes on the request record either way;
            # its spans are kept with it, or when it was slow.
            keep_spans, span_stamp = finish_request_detail(
                held_spans_token,
                ctx,
                kept=kept,
                sampled=sampled,
                response_time_ms=response_time_ms,
                failed=is_error,
                rate=detail_rate,
                policy=policy,
            )
            if not kept:
                # Dropped after the response: base record only, as if it had
                # been sampled out at request start.
                ctx.sampled = False
                ctx.request_headers = ""
                response_headers_json = ""
                capture_request_body = capture_response_body = False
            elif not sampled:
                # Sampled out at request start but failed: keep it with the
                # headers and response body the posture allows. Its request
                # body was never read.
                ctx.sampled = True
                if allow_headers:
                    ctx.request_headers = serialize_headers(request_headers, redactor=self.redactor)
                    response_headers_json = serialize_headers(response_headers, redactor=self.redactor)
                capture_response_body = allow_response_body
            # Endpoint, consumer and sample decision are final here, and the
            # trace ends before the request is captured below: send its LLM calls now.
            stamp_llm_calls(
                self.client,
                method=ctx.method,
                path=ctx.path,
                app_id=ctx.app_id,
                environment=self.environment,
                consumer_id=ctx.consumer_id,
                consumer_name=ctx.consumer_name,
                consumer_group=ctx.consumer_group,
                sampled=ctx.sampled,
            )
            _consumer_ctx.reset(consumer_token)
            end_request_attributes(attributes_token)
            reset_detail_sampled(sampled_token)
            end_request_trace(trace_token)
            if self.capture_spans and keep_spans:
                record_span(
                    stamp=span_stamp,
                    name=f"{ctx.method} {ctx.path}",
                    kind="server",
                    trace_id=trace_id,
                    span_id=span_id,
                    parent_span_id=parent_span_id,
                    duration_ms=(time.perf_counter() - started_at) * 1000.0,
                    status="error" if is_error else "ok",
                    status_code=status_code,
                    attributes=span_attributes(attributes),
                )
            # The exception log does not depend on span capture.
            _maybe_record_error(
                exc=error_exc,
                status_code=status_code,
                trace_id=trace_id,
                span_id=span_id if self.capture_spans else "",
                method=ctx.method,
                path=ctx.path,
                consumer=consumer,
                client=self.client,
                app_id=self.app_id,
                environment=self.environment,
                capture_locals=getattr(self, "capture_locals", False),
                redactor=self.redactor,
            )
            ctx.request_payload = (
                capture_body(
                    request_body,
                    size=max(len(request_body), ctx.request_size),
                    content_type=request_content_type,
                    content_types=self.content_types,
                    redactor=self.redactor,
                    masker=self.mask_request_body,
                    info=request_info,
                )
                if capture_request_body
                else ""
            )
            response_payload = (
                capture_body(
                    b"".join(response_payload_chunks),
                    size=response_size,
                    content_type=lower_headers(response_headers).get("content-type"),
                    content_types=self.content_types,
                    redactor=self.redactor,
                    masker=self.mask_response_body,
                    info=response_info,
                )
                if capture_response_body
                else ""
            )
            capture_response(
                self.client,
                ctx,
                status_code=status_code,
                response_size=response_size,
                started_at=started_at,
                environment=self.environment,
                response_payload=response_payload,
                response_headers=response_headers_json,
                response_time_ms=response_time_ms,
            )
            # Inline (serverless) mode: every chunk has been handed to the
            # server by now, so deliver this request's records before the
            # runtime can freeze the process.
            if _is_inline(self.client):
                _flush_inline(self.client)

from __future__ import annotations

import sys
import time
from dataclasses import replace
from types import MappingProxyType
from typing import Any

from .client._attributes import (
    begin_request_attributes,
    current_request_attributes,
    end_request_attributes,
    set_request_attribute,
    span_attributes,
)
from .client._app import resolve_and_log_app_id
from .client._env import load_env_config
from .client._capture import CaptureContext, _normalize_path, _to_int, capture_response
from .client._exclusions import RequestExcluder
from .client._metadata import start_django_metadata
from .client._routes import django_route_template, resolve_endpoint_path
from .client._policy import policy_for
from .client._sampling import RequestSampler, ResponseSampler, decide_request
from .client._sanitize import (
    ContentTypeFilter,
    Redactor,
    RequestInfo,
    capture_body,
    lower_headers,
    serialize_headers,
)
from .client import ApiLensClient, ApiLensConfig
from .client.middleware import (
    _apply_consumer,
    _consumer_ctx,
    _is_error,
    _maybe_record_error,
    _read_consumer,
    _response_info,
    normalize_consumer,
    set_consumer,
    track_consumer,
)
from .client._shutdown import DEFAULT_SHUTDOWN_TIMEOUT, env_flush_on_shutdown, register_atexit
from .client._profile import effective_capture_locals, normalize_profile, profile_defaults
from .client._validation import MAX_VALIDATION_BODY_BYTES, parse_validation_errors
from .client.log_handler import install_log_handler, normalize_capture_logs
from .client.spans import (
    configure_spans,
    env_spans_enabled,
    finish_request_detail,
    hold_child_spans,
    mark_exception_reported,
    record_span,
)
from .client.llm import instrument_llm_calls
from .client.llm import stamp_request as stamp_llm_calls
from .client.trace import (
    begin_request_trace,
    end_request_trace,
    reset_detail_sampled,
    set_detail_sampled,
)

_client_singleton: ApiLensClient | None = None


def _note_django_exception(sender: Any = None, request: Any = None, **_: Any) -> None:
    """``got_request_exception`` receiver. Django sends it from inside the
    ``except`` that turns an exception into a 500 (``handler500``), including
    exceptions ``process_exception`` never sees (raised in a middleware below
    this one, or a view exception another middleware's ``process_exception``
    answered first). Stash it on the request like ``process_exception`` does;
    the first one stashed wins, so a request logs one exception."""
    exc = sys.exc_info()[1]
    if request is None or exc is None or getattr(request, "_apilens_exc", None) is not None:
        return
    try:
        setattr(request, "_apilens_exc", exc)
    except Exception:
        pass


def _connect_django_signals() -> None:
    from django.core.signals import got_request_exception

    got_request_exception.connect(_note_django_exception, dispatch_uid="apilens.got_request_exception")

_MISSING = object()


def _setting(settings: Any, name: str, default: Any = None, env: dict[str, Any] | None = None) -> Any:
    """``APILENS_<NAME>``: the Django setting when defined, else the env var of
    the same name (parsed by ``load_env_config``), else ``default``."""
    value = getattr(settings, f"APILENS_{name}", _MISSING)
    if value is not _MISSING:
        return value
    env = load_env_config() if env is None else env
    return env.get(name.lower(), default)


def _resolve_get_consumer(settings: Any):
    """Read APILENS_GET_CONSUMER from settings; accept a callable or dotted path."""
    target = getattr(settings, "APILENS_GET_CONSUMER", None)
    if target is None:
        return None
    if callable(target):
        return target
    if isinstance(target, str):
        try:
            from django.utils.module_loading import import_string

            return import_string(target)
        except Exception:
            return None
    return None


def _resolve_body_masker(settings: Any, name: str):
    """Read a body-mask setting; accept a callable or its dotted import path.

    Unlike the consumer resolver this fails loudly: silently ignoring a
    privacy callback that can't be imported would ship unmasked bodies.
    """
    target = getattr(settings, name, None)
    if target is None or target == "":
        return None
    if callable(target):
        return target
    if isinstance(target, str):
        from django.utils.module_loading import import_string

        try:
            fn = import_string(target)
        except ImportError as exc:
            raise RuntimeError(f"{name}: cannot import {target!r}") from exc
        if not callable(fn):
            raise RuntimeError(f"{name}: {target!r} is not callable")
        return fn
    raise RuntimeError(f"{name} must be a callable or a dotted import path")


def _get_client_from_settings() -> ApiLensClient:
    global _client_singleton
    if _client_singleton is not None:
        return _client_singleton

    try:
        from django.conf import settings
    except Exception as exc:  # pragma: no cover
        raise RuntimeError("Django settings are not available") from exc

    env = load_env_config()
    api_key = _setting(settings, "API_KEY", "", env)
    if not api_key:
        raise RuntimeError("APILENS_API_KEY is required (Django setting or environment variable)")
    # Optional: the project-level API key identifies the project server-side.
    project_slug = getattr(settings, "APILENS_PROJECT_SLUG", "")

    cfg = ApiLensConfig(
        api_key=api_key,
        project_slug=project_slug,
        base_url=_setting(settings, "BASE_URL", "https://ingest.apilens.ai/v1", env),
        environment=_setting(settings, "ENVIRONMENT", "production", env),
        release=str(getattr(settings, "APILENS_RELEASE", "") or ""),
        commit=str(getattr(settings, "APILENS_COMMIT", "") or ""),
        batch_size=int(_setting(settings, "BATCH_SIZE", 200, env)),
        flush_interval=float(_setting(settings, "FLUSH_INTERVAL", 3.0, env)),
        enabled=bool(_setting(settings, "ENABLED", True, env)),
        capture_ip=bool(_setting(settings, "CAPTURE_IP", True, env)),
        anonymize_ip=bool(_setting(settings, "ANONYMIZE_IP", False, env)),
        mask_log_record=_resolve_body_masker(settings, "APILENS_MASK_LOG_RECORD"),
        capture_resources=bool(_setting(settings, "CAPTURE_RESOURCES", True, env)),
        resources_interval=float(_setting(settings, "RESOURCES_INTERVAL", 15.0, env)),
        capture_process_list=bool(_setting(settings, "CAPTURE_PROCESS_LIST", True, env)),
        capture_llm_content=bool(_setting(settings, "CAPTURE_LLM_CONTENT", False, env)),
    )
    _client_singleton = ApiLensClient(cfg)
    return _client_singleton


class ApiLensDjangoMiddleware:
    """Django middleware for DRF + Django Ninja.

    **Setup** — add to ``MIDDLEWARE`` and set the API key (``APILENS_APP_ID`` is optional)::

        # settings.py
        MIDDLEWARE = [
            # ... other middleware ...
            "apilens.django.ApiLensDjangoMiddleware",
        ]
        APILENS_API_KEY = "apilens_xxx"   # project-level key from the dashboard
        APILENS_APP_ID  = "my-django-app" # optional app name (else env APILENS_APP_ID /
                                          # OTEL_SERVICE_NAME, else the default app)

    **Identifying consumers** — two options:

    Option A — ``APILENS_GET_CONSUMER`` setting (runs centrally on every
    request; accepts a callable or its dotted import path)::

        # settings.py
        def get_consumer(request):
            if request.user.is_authenticated:
                return {
                    "identifier": request.user.email,       # required: stable id
                    "name": request.user.get_full_name(),    # optional
                    "group": getattr(request.user, "role", ""),  # optional
                }
            return None

        APILENS_GET_CONSUMER = get_consumer
        # or use the dotted path:
        # APILENS_GET_CONSUMER = "myapp.consumers.get_consumer"

    Option B — call :func:`set_consumer` directly from a view or DRF
    serializer (an explicit call always wins over the setting)::

        from apilens.django import set_consumer

        def my_view(request):
            if request.user.is_authenticated:
                set_consumer(
                    request,
                    identifier=request.user.email,
                    name=request.user.get_full_name(),
                )
            ...
    """

    def __init__(self, get_response):
        from django.conf import settings

        _connect_django_signals()
        # Every APILENS_* setting falls back to the env var of the same name
        # (settings win over env vars, env vars over the defaults).
        env = load_env_config()
        self.get_response = get_response
        self.client = _get_client_from_settings()
        self.project_slug = getattr(settings, "APILENS_PROJECT_SLUG", "")
        # Optional: setting > APILENS_APP_ID > OTEL_SERVICE_NAME > "" (the
        # project's default app). Free-form; the server slugifies it.
        self.app_id = resolve_and_log_app_id(
            getattr(settings, "APILENS_APP_ID", "") or "", source="APILENS_APP_ID setting"
        )
        self.environment = _setting(settings, "ENVIRONMENT", None, env)
        # APILENS_CAPTURE_PROFILE ("metadata" | "redacted" | "full") sets the
        # defaults of the capture flags below; each flag's own setting or env
        # var still wins over it (see ``client._profile``).
        self.capture_profile = normalize_profile(
            _setting(settings, "CAPTURE_PROFILE", None, env), name="APILENS_CAPTURE_PROFILE"
        )
        preset = profile_defaults(self.capture_profile)
        self.max_payload_bytes = max(
            0, int(_setting(settings, "MAX_PAYLOAD_BYTES", preset.get("max_payload_bytes", 65536), env))
        )
        self.capture_headers = bool(_setting(settings, "CAPTURE_HEADERS", preset.get("capture_headers", True), env))
        # Body capture toggles: APILENS_CAPTURE_PAYLOADS gates both bodies,
        # APILENS_LOG_REQUEST_BODY / APILENS_LOG_RESPONSE_BODY each one.
        self.capture_payloads = bool(_setting(settings, "CAPTURE_PAYLOADS", True, env))
        self.log_request_body = bool(_setting(settings, "LOG_REQUEST_BODY", preset.get("log_request_body", True), env))
        self.log_response_body = bool(
            _setting(settings, "LOG_RESPONSE_BODY", preset.get("log_response_body", True), env)
        )
        # Parse Django Ninja 422 bodies into ``validation_errors``.
        self.capture_validation_errors = bool(
            _setting(settings, "CAPTURE_VALIDATION_ERRORS", preset.get("capture_validation_errors", True), env)
        )
        # Opt-in frame locals in exception traces (innermost 10 frames, 20
        # names, 256 chars each, masked). Forced off under the ``metadata``
        # and ``redacted`` profiles.
        self.capture_locals = effective_capture_locals(
            _setting(settings, "CAPTURE_LOCALS", False, env), self.capture_profile
        )
        # PII redaction — regexes matched (case-insensitive) against query
        # parameter / header / JSON body field names; matched values are stored
        # as ``[redacted]``. Built-in sensitive headers always apply.
        self.redactor = Redactor(
            query_params=list(_setting(settings, "REDACT_QUERY_PARAMS", [], env) or []),
            headers=list(_setting(settings, "REDACT_HEADERS", [], env) or []),
            body_fields=list(_setting(settings, "REDACT_BODY_FIELDS", [], env) or []),
        )
        # Body mask callbacks ``(RequestInfo | ResponseInfo, bytes) -> bytes |
        # None`` (a callable or its dotted path). They run on the truncated raw
        # body before the regex field masking; ``None`` or an exception stores
        # the whole body as ``[masked]``.
        self.mask_request_body = _resolve_body_masker(settings, "APILENS_MASK_REQUEST_BODY")
        self.mask_response_body = _resolve_body_masker(settings, "APILENS_MASK_RESPONSE_BODY")
        # Bodies are captured only for these media types (a list of globs or
        # a comma-separated string; default JSON, ``+json``, ``text/*`` and
        # form-encoded). Any other body (multipart, binary) is never read and
        # is stored as ``[<content-type>, N bytes omitted]``.
        self.content_types = ContentTypeFilter(_setting(settings, "CAPTURE_CONTENT_TYPES", None, env) or None)
        # Paths whose requests bypass capture entirely (health checks, probes).
        # A list of regexes or a comma-separated string; matched
        # case-insensitively against the path without query string. The
        # APILENS_EXCLUDE_PATHS env var adds to the setting.
        # APILENS_EXCLUDE_USER_AGENTS does the same for the User-Agent header.
        # Built-in health/probe exclusions apply first unless
        # APILENS_DEFAULT_EXCLUSIONS = False.
        self.excluder = RequestExcluder(
            getattr(settings, "APILENS_EXCLUDE_PATHS", None) or None,
            getattr(settings, "APILENS_EXCLUDE_USER_AGENTS", None) or None,
            default_exclusions=bool(_setting(settings, "DEFAULT_EXCLUSIONS", True, env)),
        )
        # APILENS_SAMPLE_RATE (0.0-1.0): fraction of requests whose detail is
        # kept. Sampled-out requests still send the base record (metrics stay
        # exact) with no headers, bodies, spans or error log. A request that
        # raised or answered 5xx is always kept (errors are never sampled).
        # APILENS_SAMPLE_ON_REQUEST (a callable or its dotted path)
        # ``(RequestInfo) -> bool | float | None`` decides per request before
        # the view runs and the body is read: a bool is final, a float is a
        # keep probability, ``None`` (or an exception, logged once) uses the rate.
        self.sampler = RequestSampler(
            _setting(settings, "SAMPLE_RATE", 1.0, env),
            _resolve_body_masker(settings, "APILENS_SAMPLE_ON_REQUEST"),
        )
        # APILENS_SAMPLE_ON_RESPONSE (a callable or its dotted path)
        # ``(ResponseInfo) -> bool | float | None`` runs after the view with the
        # route, status, latency, consumer and attributes; it can drop a kept
        # request's detail but never un-drop one. ``None`` (or an exception,
        # logged once) keeps the request-stage decision.
        self.response_sampler = ResponseSampler(_resolve_body_masker(settings, "APILENS_SAMPLE_ON_RESPONSE"))
        # APILENS_CONTINUE_TRACE_SAMPLING (default True): follow the sample
        # rate of the service that started the trace (``tracestate:
        # apilens=r:<rate>``) instead of APILENS_SAMPLE_RATE, so a trace is
        # kept or dropped as a whole (ADR 0018).
        self.continue_trace_sampling = bool(_setting(settings, "CONTINUE_TRACE_SAMPLING", True, env))
        # Heuristic path parametrization when the URL resolver gives no route
        # (env APILENS_PARAMETRIZE_PATHS wins over this setting).
        self.parametrize_paths = bool(getattr(settings, "APILENS_PARAMETRIZE_PATHS", True))
        # Optional resolver, e.g. APILENS_GET_CONSUMER = lambda request: request.user.username
        # Nothing is inferred automatically; it only runs the resolver you provide.
        self.get_consumer = _resolve_get_consumer(settings)
        # APILENS_CAPTURE_SPANS also works as an env kill-switch (env wins over the setting).
        self.capture_spans = bool(_setting(settings, "CAPTURE_SPANS", True, env)) and env_spans_enabled()
        # APILENS_CAPTURE_DB_SPANS (default True): ORM / driver statements
        # become child ``db`` spans while spans are on.
        self.capture_db_spans = bool(_setting(settings, "CAPTURE_DB_SPANS", True, env)) and self.capture_spans
        if self.capture_spans:
            configure_spans(
                self.client,
                app_id=self.app_id,
                environment=self.environment,
                service_name=getattr(settings, "APILENS_SERVICE_NAME", "") or self.app_id,
                instrument_db=self.capture_db_spans,
                sample_rate=self.sampler.rate,
            )
        # Calls to LLM providers are captured with their tokens and cost
        # (``capture_llm_calls`` on the client config, default on).
        instrument_llm_calls(self.client, app_id=self.app_id, environment=self.environment, redactor=self.redactor)
        # APILENS_CAPTURE_LOGS ("errors" default, "warning", "info", "debug",
        # "off"): records the app logs at that level and above become logs on
        # the current trace.
        self.capture_logs = normalize_capture_logs(
            _setting(settings, "CAPTURE_LOGS", "errors", env), name="APILENS_CAPTURE_LOGS"
        )
        if self.capture_logs != "off":
            install_log_handler(
                self.client,
                app_id=self.app_id,
                environment=self.environment,
                link_spans=self.capture_spans,
                capture_logs=self.capture_logs,
            )
        # Graceful shutdown: Django has no lifespan hook (and request_finished
        # never fires for the last batch), so flush from ``atexit`` — gunicorn
        # / uwsgi / runserver workers exit normally on SIGTERM. Bounded by
        # APILENS_SHUTDOWN_TIMEOUT seconds; APILENS_FLUSH_ON_SHUTDOWN = False
        # (setting or env var) turns it off.
        self.shutdown_timeout = float(getattr(settings, "APILENS_SHUTDOWN_TIMEOUT", DEFAULT_SHUTDOWN_TIMEOUT))
        self.flush_on_shutdown = (
            bool(getattr(settings, "APILENS_FLUSH_ON_SHUTDOWN", True)) and env_flush_on_shutdown()
        )
        if self.flush_on_shutdown:
            register_atexit(self.client, self.shutdown_timeout)
        # App metadata (POST /v1/metadata): framework, versions, URLconf route
        # templates and the effective config, once per process, off-thread.
        start_django_metadata(self)

    def process_exception(self, request, exception):
        """Django calls this when a view raises — stash it so ``__call__``'s
        finally can log the exception (with traceback) against the trace."""
        # Reported by ``__call__``; django.request logs it again afterwards.
        mark_exception_reported(exception)
        try:
            setattr(request, "_apilens_exc", exception)
        except Exception:
            pass
        return None

    def __call__(self, request):
        user_agent = request.META.get("HTTP_USER_AGENT") if self.excluder.checks_user_agent else None
        if self.excluder.matches(getattr(request, "path", "/"), user_agent):
            return self.get_response(request)
        # Remote capture policy from the last heartbeat (narrows, never widens
        # the settings above). Disabled: no record, span or log at all.
        policy = policy_for(self.client, self.app_id)
        if not policy.enabled:
            return self.get_response(request)
        max_payload_bytes = policy.cap_payload_bytes(self.max_payload_bytes)
        started_at = time.perf_counter()
        response = None
        status_code = 500
        response_size = 0
        consumer_token = _consumer_ctx.set(None)
        attributes_token = begin_request_attributes()
        trace_id, span_id, parent_span_id, trace_token = begin_request_trace(request.META.get("HTTP_TRACEPARENT"))

        xff = (request.META.get("HTTP_X_FORWARDED_FOR") or "").strip()
        if xff:
            ip_address = xff.split(",", 1)[0].strip()
        else:
            ip_address = (request.META.get("HTTP_X_REAL_IP") or "").strip() or (request.META.get("REMOTE_ADDR") or "")

        try:
            base_url = f"{request.scheme}://{request.get_host()}"
        except Exception:
            base_url = ""

        clean_path = _normalize_path(getattr(request, "path", "/") or "/")
        # raw_path keeps the exact URL incl. query string (with any matching
        # parameter values redacted); clean_path drives template resolution.
        query = request.META.get("QUERY_STRING") or ""
        raw_path = f"{clean_path}?{self.redactor.redact_query(query)}" if query else clean_path
        method = (request.method or "GET").upper()
        try:
            request_headers = dict(request.headers.items())
        except Exception:
            request_headers = {}
        # Sampled out: base record only. Trace context above still propagates.
        # Decided before the body is read, so a sampled-out body never is.
        sampled, detail_rate = decide_request(
            self.sampler,
            lambda: RequestInfo(
                method=method,
                path=clean_path,
                raw_path=raw_path,
                headers=MappingProxyType(lower_headers(request_headers)),
                query=query,
                client_ip=ip_address,
            ),
            cap=policy.sample_rate,
            trace_id=trace_id,
            tracestate=request.META.get("HTTP_TRACESTATE"),
            continued=bool(parent_span_id),
            continue_trace_sampling=self.continue_trace_sampling,
        )
        sampled_token = set_detail_sampled(sampled)
        # Child spans are held until the response: only then is it known
        # whether the request's detail is kept (sample_on_response, an error,
        # a slow response) and which endpoint and consumer they belong to.
        held_spans_token = hold_child_spans()
        allow_headers = self.capture_headers and policy.capture_headers
        capture_headers = allow_headers and sampled
        ctx = CaptureContext(
            method=method,
            path=clean_path,
            raw_path=raw_path,
            project_slug=self.project_slug or self.client.config.project_slug,
            app_id=self.app_id,
            request_size=_to_int(request.META.get("CONTENT_LENGTH"), 0),
            ip_address=ip_address,
            user_agent=(request.META.get("HTTP_USER_AGENT") or "").strip(),
            base_url=base_url,
            trace_id=trace_id,
            span_id=span_id,
            sampled=sampled,
        )
        if capture_headers:
            try:
                ctx.request_headers = serialize_headers(request_headers, redactor=self.redactor)
            except Exception:
                ctx.request_headers = ""
        # Read now (before the view consumes the stream); masked after the
        # view ran, so the mask callback sees ``set_request_attribute`` values.
        request_body = b""
        request_content_type = request.META.get("CONTENT_TYPE") or ""
        allow_bodies = max_payload_bytes > 0 and self.capture_payloads
        allow_request_body = allow_bodies and self.log_request_body and policy.capture_request_body
        allow_response_body = allow_bodies and self.log_response_body and policy.capture_response_body
        capture_request_body = allow_request_body and sampled
        capture_response_body = allow_response_body and sampled
        if capture_request_body and self.content_types.allows(request_content_type):
            try:
                request_body = request.body[:max_payload_bytes]
            except Exception:
                request_body = b""
        request_info = RequestInfo(
            method=ctx.method,
            path=clean_path,
            raw_path=raw_path,
            headers=lower_headers(request_headers),
            query=query,
            client_ip=ip_address,
        )

        response_headers = ""
        response_header_map: dict = {}
        response_content = b""
        attributes: dict = {}
        try:
            response = self.get_response(request)
            attributes = current_request_attributes()
            request_info = replace(request_info, attributes=attributes)
            status_code = int(getattr(response, "status_code", 500) or 500)
            response_content = getattr(response, "content", b"") or b""
            response_size = len(response_content)
            try:
                response_header_map = dict(response.items())
            except Exception:
                response_header_map = {}
            # Django Ninja's 422 field errors, parsed whether or not the body
            # itself is captured or the request's detail was sampled out.
            if self.capture_validation_errors:
                ctx.validation_errors = parse_validation_errors(
                    status_code,
                    response_content[:MAX_VALIDATION_BODY_BYTES],
                    lower_headers(response_header_map).get("content-type"),
                    self.redactor,
                )
            return response
        finally:
            # resolver_match is populated once the request has been routed, so
            # group under the URLconf route template; raw_path keeps the URL.
            ctx.path = resolve_endpoint_path(
                django_route_template(request), clean_path, self.parametrize_paths
            )
            consumer = dict(_read_consumer(request))
            if self.get_consumer is not None and not consumer.get("consumer_id"):
                try:
                    resolved = self.get_consumer(request)
                except Exception:
                    resolved = None
                if resolved is not None:
                    consumer = normalize_consumer(resolved)
            _apply_consumer(ctx, consumer)
            if response is None:
                # The view raised: collect what it set before failing.
                attributes = current_request_attributes()
                request_info = replace(request_info, attributes=attributes)
            ctx.attributes = attributes
            response_time_ms = (time.perf_counter() - started_at) * 1000.0
            response_info = _response_info(
                ctx,
                request_info,
                status_code=status_code,
                headers=response_header_map,
                attributes=attributes,
                response_time_ms=response_time_ms,
                sampled=sampled,
            )
            captured_exc = getattr(request, "_apilens_exc", None)
            is_error = _is_error(captured_exc, status_code)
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
                capture_request_body = capture_response_body = False
            elif not sampled:
                # Sampled out at request start but failed: keep it with the
                # headers and bodies the posture allows.
                ctx.sampled = True
                capture_headers = allow_headers
                if allow_headers:
                    try:
                        ctx.request_headers = serialize_headers(request_headers, redactor=self.redactor)
                    except Exception:
                        ctx.request_headers = ""
                capture_response_body = allow_response_body
                capture_request_body = allow_request_body
                if allow_request_body and self.content_types.allows(request_content_type):
                    try:
                        # Raises if the view read the stream without caching it.
                        request_body = request.body[:max_payload_bytes]
                    except Exception:
                        request_body = b""
            response_payload = ""
            if response is not None and capture_response_body:
                try:
                    response_payload = capture_body(
                        response_content[:max_payload_bytes],
                        size=response_size,
                        content_type=response_info.content_type,
                        content_types=self.content_types,
                        redactor=self.redactor,
                        masker=self.mask_response_body,
                        info=response_info,
                    )
                except Exception:
                    response_payload = ""
            if response is not None and capture_headers and kept:
                try:
                    response_headers = serialize_headers(response_header_map, redactor=self.redactor)
                except Exception:
                    response_headers = ""
            try:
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
            except Exception:
                ctx.request_payload = ""
            # Endpoint and consumer are final here, and the trace ends before
            # the request is captured below: send its LLM calls now.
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
                exc=captured_exc,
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
            capture_response(
                self.client,
                ctx,
                status_code=status_code,
                response_size=response_size,
                started_at=started_at,
                response_payload=response_payload,
                response_headers=response_headers,
                response_time_ms=response_time_ms,
            )


def instrument_app(app: Any, client: ApiLensClient | None = None, *, environment: str | None = None) -> Any:
    """Optional helper to install Django middleware programmatically.

    Usually prefer adding `apilens.django.ApiLensDjangoMiddleware` to MIDDLEWARE.
    """
    # Programmatic install is intentionally lightweight; framework users should
    # configure middleware in settings for deterministic ordering.
    return app


__all__ = [
    "ApiLensDjangoMiddleware",
    "instrument_app",
    "track_consumer",
    "set_consumer",
    "set_request_attribute",
]

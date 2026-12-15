"""Logging integration: ship log records (and logged exceptions) to APILens.

Handled exceptions an app logs (``logger.exception(...)``) never reach the
middleware, so :class:`ApiLensHandler` picks them up from the ``logging``
module. The middlewares install one on the root logger when they start, at
the level ``capture_logs`` names: ``"errors"`` (the default, ERROR and
above), ``"warning"``, ``"info"`` or ``"debug"``; ``"off"`` disables it. A
record must still pass its own logger's level: the handler never changes
the app's logging configuration.

* A record with ``exc_info`` becomes an ``apilens.exception`` log with the
  full exception payload (qualified type, every frame and chained cause,
  head+tail capped, see :mod:`._exception`).
* Any other record becomes a plain log of its level.
* Inside a request the log carries the request's ``trace_id`` (and its span
  id when spans are captured), read from contextvars, and
  ``request_span_id``: the span id of the request row, which the dashboard
  uses to show the request (and its payload) next to the log. Outside a
  request it is still shipped, with neither.
* A record logged with arguments (``logger.info("order %s", 42)``) keeps
  its format string as ``message_template`` and the arguments as
  ``message.parameter.<n>`` attributes (``<name>`` for a mapping). Fields
  passed with ``extra=`` become attributes. The file, line and function
  are sent as the code location.
* Records from the SDK's own ``apilens`` loggers are ignored, and a record
  logged while the handler is already emitting is dropped, so the handler
  never recurses.
* An exception the middleware already reports for a failing request is not
  shipped twice (frameworks and servers log it again after the fact).
"""

from __future__ import annotations

import contextvars
import logging
import threading
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Literal

from ._exception import MAX_EXCEPTION_MESSAGE, describe_exception, truncate_head_tail
from ._sanitize import MAX_LOG_ATTRIBUTE_ITEMS, MAX_LOG_ATTRIBUTE_TEXT, mask_log_value
from .models import LogRecord
from .spans import exception_reported, mark_exception_reported
from .trace import current_span_id, current_trace_id

if TYPE_CHECKING:
    from .client import ApiLensClient

CaptureLogs = Literal["off", "errors", "warning", "info", "debug"]

CAPTURE_LOGS_MODES = ("off", "errors", "warning", "info", "debug")

# The handler level of each mode.
CAPTURE_LOGS_LEVELS = {"errors": logging.ERROR, "warning": logging.WARNING, "info": logging.INFO, "debug": logging.DEBUG}

_MODE_ALIASES = {"error": "errors", "warn": "warning"}

ORIGIN = "auto.log.stdlib"

# Attributes every LogRecord has; anything else on a record came from ``extra=``.
_STANDARD_ATTRS = frozenset(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime", "taskName"}

# Bounds on what a record adds: attributes from ``extra=`` and parameters.
MAX_EXTRA_ATTRIBUTES = MAX_LOG_ATTRIBUTE_ITEMS
MAX_ATTRIBUTE_TEXT = MAX_LOG_ATTRIBUTE_TEXT

_SDK_LOGGER = "apilens"

# Set while this context is inside ``emit`` (recursion guard).
_emitting: contextvars.ContextVar[bool] = contextvars.ContextVar("apilens_log_emitting", default=False)


def normalize_capture_logs(value: object, *, name: str = "capture_logs") -> str:
    """One of ``"off"``, ``"errors"``, ``"warning"``, ``"info"``, ``"debug"``
    (booleans map to ``"errors"`` / ``"off"``; ``"error"`` and ``"warn"`` are
    accepted)."""
    if value is True:
        return "errors"
    if value is False or value is None:
        return "off"
    raw = str(value).strip().lower()
    raw = _MODE_ALIASES.get(raw, raw)
    if raw in CAPTURE_LOGS_MODES:
        return raw
    if raw in {"1", "true", "yes", "on"}:
        return "errors"
    if raw in {"0", "false", "no", "none", "disabled"}:
        return "off"
    raise ValueError(f"{name}: expected one of {', '.join(CAPTURE_LOGS_MODES)}, got {value!r}")


def _is_sdk_logger(name: str) -> bool:
    return name == _SDK_LOGGER or name.startswith(_SDK_LOGGER + ".")


def _attribute_value(value: object) -> object:
    """A JSON value for an attribute: numbers, booleans and short text as
    they are, mappings and lists as a bounded copy the SDK owns with
    sensitive keys masked at every level (see
    :func:`~apilens.client._sanitize.mask_log_value`; the app may keep
    mutating its own object after the call), anything else as its (bounded)
    ``str``."""
    if isinstance(value, bool) or isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        return value[:MAX_ATTRIBUTE_TEXT]
    if isinstance(value, (dict, list, tuple)):
        return mask_log_value(value)
    try:
        return str(value)[:MAX_ATTRIBUTE_TEXT]
    except Exception:
        return "<unprintable>"


def _record_attributes(record: logging.LogRecord) -> tuple[str, dict[str, object]]:
    """The template and the attributes a record carries: its parameters and
    its ``extra=`` fields."""
    attrs: dict[str, object] = {}
    template = ""
    args = record.args
    if args and isinstance(record.msg, str):
        template = record.msg
        if isinstance(args, dict):
            for k, v in list(args.items())[:MAX_EXTRA_ATTRIBUTES]:
                attrs[f"message.parameter.{k}"] = _attribute_value(v)
        elif isinstance(args, tuple):
            for i, v in enumerate(args[:MAX_EXTRA_ATTRIBUTES]):
                attrs[f"message.parameter.{i}"] = _attribute_value(v)
    extras = 0
    for k, v in record.__dict__.items():
        if k in _STANDARD_ATTRS or k.startswith("_"):
            continue
        if extras >= MAX_EXTRA_ATTRIBUTES:
            break
        attrs[k] = _attribute_value(v)
        extras += 1
    return template, attrs


class ApiLensHandler(logging.Handler):
    """``logging.Handler`` that ships log records to APILens ``/v1/logs``.

    Usually installed for you by the middleware; to attach it by hand::

        logging.getLogger().addHandler(ApiLensHandler(client, app_id="orders"))
    """

    def __init__(
        self,
        client: ApiLensClient,
        *,
        app_id: str = "",
        environment: str | None = None,
        link_spans: bool = True,
        level: int = logging.ERROR,
    ) -> None:
        super().__init__(level=level)
        self.client = client
        self.app_id = app_id
        self.environment = environment
        # The span id is only linked when the request's server span is
        # captured; otherwise the log carries the trace id alone.
        self.link_spans = link_spans

    def emit(self, record: logging.LogRecord) -> None:
        if _is_sdk_logger(record.name) or _emitting.get():
            return
        token = _emitting.set(True)
        try:
            log = self._build(record)
            if log is not None:
                self.client.capture_log(log)
        except Exception:
            # Never raise into the application's logging call.
            pass
        finally:
            _emitting.reset(token)

    def _build(self, record: logging.LogRecord) -> LogRecord | None:
        exc = None
        if record.exc_info and isinstance(record.exc_info, tuple):
            exc = record.exc_info[1]
        if exc is not None and exception_reported(exc):
            return None
        try:
            text = record.getMessage()
        except Exception:
            text = str(record.msg)
        trace_id = current_trace_id()
        request_span_id = current_span_id() if trace_id else ""
        span_id = request_span_id if self.link_spans else ""
        client = self.client
        template, extra = _record_attributes(record)
        attributes: dict[str, object] | None
        if exc is not None:
            message, payload, described = describe_exception(exc)
            attributes = {**extra, **described}
            attributes["log.logger"] = record.name
            if text:
                attributes["log.message"] = truncate_head_tail(text, MAX_EXCEPTION_MESSAGE)
            mark_exception_reported(exc)
            logger_name = "apilens.exception"
        else:
            message, payload, attributes = text, "", extra or None
            logger_name = record.name or "root"
        return LogRecord(
            timestamp=datetime.fromtimestamp(record.created, tz=timezone.utc),
            environment=self.environment or client.config.environment,
            level=(record.levelname or "ERROR").upper(),
            message=truncate_head_tail(message or "", MAX_EXCEPTION_MESSAGE),
            logger_name=logger_name,
            trace_id=trace_id,
            span_id=span_id,
            project_slug=client.config.project_slug,
            app_id=self.app_id,
            payload=payload,
            attributes=attributes,
            message_template=template,
            origin=ORIGIN,
            request_span_id=request_span_id,
            code={"file": record.pathname or "", "line": int(record.lineno or 0), "function": record.funcName or ""},
        )


_installed: ApiLensHandler | None = None
_install_lock = threading.Lock()


def install_log_handler(
    client: ApiLensClient,
    *,
    app_id: str = "",
    environment: str | None = None,
    link_spans: bool = True,
    capture_logs: str = "errors",
) -> ApiLensHandler:
    """Attach the process-wide :class:`ApiLensHandler` to the root logger at
    the level of ``capture_logs`` (ERROR for ``"errors"``; idempotent: a
    later call retargets the same handler)."""
    global _installed
    level = CAPTURE_LOGS_LEVELS.get(normalize_capture_logs(capture_logs), logging.ERROR)
    with _install_lock:
        handler = _installed
        if handler is None:
            handler = ApiLensHandler(client, app_id=app_id, environment=environment, link_spans=link_spans, level=level)
            _installed = handler
        else:
            handler.client = client
            handler.app_id = app_id
            handler.environment = environment
            handler.link_spans = link_spans
            handler.setLevel(level)
        root = logging.getLogger()
        if handler not in root.handlers:
            root.addHandler(handler)
        return handler


def uninstall_log_handler() -> None:
    """Remove the handler installed by :func:`install_log_handler`."""
    global _installed
    with _install_lock:
        if _installed is not None:
            logging.getLogger().removeHandler(_installed)
            _installed = None


__all__ = [
    "CAPTURE_LOGS_LEVELS",
    "ApiLensHandler",
    "CaptureLogs",
    "install_log_handler",
    "normalize_capture_logs",
    "uninstall_log_handler",
]

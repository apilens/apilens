"""Application logs (ADR 0025): ``capture_logs`` levels below ERROR, and what
each log carries: the request it was written in, its template and
parameters, ``extra=`` fields and its code location."""

from __future__ import annotations

import asyncio
import logging

import pytest
from conftest import StubClient

from apilens.client.log_handler import normalize_capture_logs
from apilens.client.middleware import ApiLensASGIMiddleware
from apilens.client.models import LogRecord
from apilens.logging import ApiLensHandler, uninstall_log_handler

app_logger = logging.getLogger("tests.levels")


@pytest.fixture(autouse=True)
def _clean_handler():
    uninstall_log_handler()
    level = app_logger.level
    app_logger.setLevel(logging.DEBUG)
    yield
    app_logger.setLevel(level)
    uninstall_log_handler()


def _run(mw) -> None:
    scope = {"type": "http", "method": "POST", "path": "/orders", "query_string": b"", "headers": [], "client": ("203.0.113.42", 1)}

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        return None

    asyncio.run(mw(scope, receive, send))


def _app(handler):
    async def app(scope, receive, send):
        handler()
        await send({"type": "http.response.start", "status": 201, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    return app


def _log_all() -> None:
    app_logger.debug("cache miss for %s", "order:42")
    app_logger.info("order %(order_id)s created", {"order_id": 42}, extra={"tenant": "acme", "items": 3})
    app_logger.warning("stock low")


@pytest.mark.parametrize(
    ("mode", "levels"),
    [("errors", []), ("warning", ["WARNING"]), ("info", ["INFO", "WARNING"]), ("debug", ["DEBUG", "INFO", "WARNING"])],
)
def test_capture_logs_level(mode: str, levels: list[str]) -> None:
    client = StubClient()
    _run(ApiLensASGIMiddleware(_app(_log_all), client, app_id="orders", capture_logs=mode))
    assert [log.level for log in client.logs] == levels


def test_log_carries_request_template_extra_and_code() -> None:
    client = StubClient()
    _run(ApiLensASGIMiddleware(_app(_log_all), client, app_id="orders", capture_logs="info", capture_spans=False))

    info = next(log for log in client.logs if log.level == "INFO")
    request = client.records[0]
    assert info.message == "order 42 created"
    assert info.message_template == "order %(order_id)s created"
    assert info.attributes["message.parameter.order_id"] == 42
    assert info.attributes["tenant"] == "acme" and info.attributes["items"] == 3
    assert info.origin == "auto.log.stdlib"
    assert info.logger_name == "tests.levels"
    # The request link does not depend on span capture.
    assert info.span_id == ""
    assert info.trace_id == request["trace_id"] and info.request_span_id == request["span_id"]
    assert info.code["file"].endswith("test_log_levels.py") and info.code["function"] == "_log_all" and info.code["line"] > 0

    wire = info.to_wire()
    assert wire["attributes"]["items"] == 3 and wire["request_span_id"] == request["span_id"]
    assert wire["message_template"] == "order %(order_id)s created" and wire["code"]["function"] == "_log_all"


def test_log_outside_request_has_no_request_link() -> None:
    client = StubClient()
    handler = ApiLensHandler(client, app_id="worker", level=logging.INFO)
    app_logger.addHandler(handler)
    try:
        app_logger.info("tick %d", 7)
    finally:
        app_logger.removeHandler(handler)
    (log,) = client.logs
    assert log.trace_id == "" and log.request_span_id == "" and log.attributes == {"message.parameter.0": 7}


def test_unserialisable_extra_is_text() -> None:
    class Thing:
        def __str__(self) -> str:
            return "thing"

    client = StubClient()
    handler = ApiLensHandler(client, level=logging.INFO)
    app_logger.addHandler(handler)
    try:
        app_logger.info("x", extra={"obj": Thing(), "nested": {"a": {"b": 1}}, "long": "y" * 5000})
    finally:
        app_logger.removeHandler(handler)
    attrs = client.logs[0].attributes
    assert attrs["obj"] == "thing" and attrs["nested"] == {"a": {"b": 1}} and len(attrs["long"]) == 512


@pytest.mark.parametrize(
    ("raw", "want"),
    [("INFO", "info"), ("warn", "warning"), ("error", "errors"), (True, "errors"), (None, "off"), ("debug", "debug")],
)
def test_normalize_capture_logs(raw: object, want: str) -> None:
    assert normalize_capture_logs(raw) == want


def test_normalize_capture_logs_rejects_unknown() -> None:
    with pytest.raises(ValueError):
        normalize_capture_logs("loud")


def test_wire_attribute_values() -> None:
    from datetime import datetime, timezone

    rec = LogRecord(
        timestamp=datetime(2026, 12, 9, tzinfo=timezone.utc), environment="test", level="info", message="m", trace_id="",
        attributes={"n": 1, "f": 1.5, "b": False, "s": "x", "none": None, "d": {"k": "v"}},
    )
    wire = rec.to_wire()
    assert wire["attributes"] == {"n": 1, "f": 1.5, "b": False, "s": "x", "none": "", "d": {"k": "v"}}
    assert "code" not in wire

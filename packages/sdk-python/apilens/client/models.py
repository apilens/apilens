from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from .._version import __version__

# Tool names kept per LLM call (the ingest edge keeps as many).
MAX_TOOL_CALLS = 32


@dataclass(slots=True)
class RequestRecord:
    timestamp: datetime
    environment: str
    method: str
    path: str
    status_code: int
    response_time_ms: float
    # Exact request path for the log; ``path`` is the grouping template.
    raw_path: str = ""
    project_slug: str = ""
    app_id: str = ""  # Required by backend API
    request_size: int = 0
    response_size: int = 0
    ip_address: str = ""
    user_agent: str = ""
    consumer_id: str = ""
    consumer_name: str = ""
    consumer_group: str = ""
    request_payload: str = ""
    response_payload: str = ""
    request_headers: str = ""
    response_headers: str = ""
    base_url: str = ""
    trace_id: str = ""
    span_id: str = ""
    # Deploy correlation; empty fields inherit the client config at capture time.
    release: str = ""
    commit: str = ""
    # False when ``sample_rate`` dropped this request's detail (headers,
    # bodies, spans, logs). The base record is always sent so metrics stay
    # exact; only the request-log detail is sampled.
    sampled: bool = True
    # Custom metadata from ``set_request_attribute`` (str/int/float/bool
    # values). Sent as a JSON object; omitted when empty.
    attributes: dict[str, str | int | float | bool] | None = None
    # Field errors parsed from a framework validation response (FastAPI /
    # Django Ninja 422, Litestar 400): ``[{loc, msg, type}]``, at most 20,
    # ``loc`` dotted. Sent only when non-empty.
    validation_errors: list[dict[str, str]] | None = None
    # The SDK process that served the request (its heartbeat ``instance_id``,
    # new per process start and per forked worker), so latency, throughput
    # and errors can be split per instance. Stamped by the client.
    instance_id: str = ""
    # What the request called, per dependency (``deps.DepSummary.to_wire``):
    # every database and outbound HTTP call, counted before sampling.
    deps: list[dict[str, object]] | None = None

    def to_wire(self) -> dict[str, object]:
        ts = self.timestamp
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        else:
            ts = ts.astimezone(timezone.utc)

        iso = ts.isoformat().replace("+00:00", "Z")
        path = self.path or "/"
        if not path.startswith("/"):
            path = f"/{path}"
        raw_path = self.raw_path or path
        if not raw_path.startswith("/"):
            raw_path = f"/{raw_path}"

        wire: dict[str, object] = {
            "project_slug": self.project_slug or "",
            "app_id": self.app_id or "",
            "timestamp": iso,
            "environment": self.environment,
            "method": (self.method or "GET").upper(),
            "path": path,
            "raw_path": raw_path,
            "status_code": int(self.status_code),
            "response_time_ms": float(self.response_time_ms),
            "request_size": int(self.request_size or 0),
            "response_size": int(self.response_size or 0),
            "ip_address": self.ip_address or "",
            "user_agent": self.user_agent or "",
            "consumer_id": self.consumer_id or "",
            "consumer_name": self.consumer_name or "",
            "consumer_group": self.consumer_group or "",
            "request_payload": self.request_payload or "",
            "response_payload": self.response_payload or "",
            "request_headers": self.request_headers or "",
            "response_headers": self.response_headers or "",
            "base_url": self.base_url or "",
            "trace_id": self.trace_id or "",
            "span_id": self.span_id or "",
            "release": self.release or "",
            "commit": self.commit or "",
        }
        # Only sent when False: ingest reads an absent flag as sampled in, so
        # sampled-in records stay byte-identical to SDKs without sampling.
        if not self.sampled:
            wire["sampled"] = False
        if self.instance_id:
            wire["instance_id"] = self.instance_id
        if self.deps:
            wire["deps"] = self.deps
        if self.attributes:
            wire["attributes"] = dict(self.attributes)
        if self.validation_errors:
            wire["validation_errors"] = [
                {"loc": str(e.get("loc") or ""), "msg": str(e.get("msg") or ""), "type": str(e.get("type") or "")}
                for e in self.validation_errors[:20]
            ]
        return wire


def _iso_utc(ts: datetime) -> str:
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    else:
        ts = ts.astimezone(timezone.utc)
    return ts.isoformat().replace("+00:00", "Z")


@dataclass(slots=True)
class SpanEvent:
    """One timestamped event of a span (e.g. OTel's ``exception`` event)."""

    timestamp: datetime
    name: str
    attributes: dict[str, str] | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "timestamp": _iso_utc(self.timestamp),
            "name": self.name or "",
            "attributes": {str(k): str(v) for k, v in (self.attributes or {}).items()},
        }


@dataclass(slots=True)
class SpanRecord:
    """One span of a distributed trace (the unit sent to /v1/traces)."""

    timestamp: datetime  # span start, UTC
    environment: str
    trace_id: str
    span_id: str
    name: str
    parent_span_id: str = ""
    kind: str = "internal"  # server | client | http | db | internal | ...
    service_name: str = ""
    duration_ms: float = 0.0
    status: str = "ok"  # ok | error
    status_code: int = 0
    project_slug: str = ""
    app_id: str = ""
    attributes: dict[str, str] | None = None
    release: str = ""
    commit: str = ""
    # Why the span failed (the OTel status description).
    status_message: str = ""
    # Timestamped span events (e.g. OTel's ``exception`` event).
    events: list[SpanEvent] | None = None
    # The request this span ran under: its endpoint and consumer, stamped
    # when the request ends. ``attribution`` is "request" (or "" for a span
    # sent without one, which then carries none of the four).
    attribution: str = ""
    root_method: str = ""
    root_path: str = ""
    consumer_id: str = ""
    consumer_group: str = ""
    # The probability that this request's detail was stored (ADR 0018), in
    # (0, 1]; ingest weighs the span by its inverse. Sent only when not 1.
    sample_rate: float = 1.0

    def to_wire(self) -> dict[str, object]:
        wire = self._base_wire()
        if 0.0 < self.sample_rate < 1.0:
            wire["sample_rate"] = float(self.sample_rate)
        if self.attribution:
            wire["attribution"] = self.attribution
            wire["root_method"] = self.root_method
            wire["root_path"] = self.root_path
            wire["consumer_id"] = self.consumer_id
            wire["consumer_group"] = self.consumer_group
        if self.status_message:
            wire["status_message"] = self.status_message
        if self.events:
            wire["events"] = [event.to_wire() for event in self.events]
        return wire

    def _base_wire(self) -> dict[str, object]:
        return {
            "project_slug": self.project_slug or "",
            "app_id": self.app_id or "",
            "timestamp": _iso_utc(self.timestamp),
            "environment": self.environment,
            "trace_id": self.trace_id,
            "span_id": self.span_id,
            "parent_span_id": self.parent_span_id or "",
            "name": self.name or "",
            "kind": (self.kind or "internal").lower(),
            "service_name": self.service_name or "",
            "duration_ms": float(self.duration_ms or 0.0),
            "status": (self.status or "ok").lower(),
            "status_code": int(self.status_code or 0),
            "attributes": {str(k): str(v) for k, v in (self.attributes or {}).items()},
            "release": self.release or "",
            "commit": self.commit or "",
        }


@dataclass(slots=True)
class LogRecord:
    """One log line correlated to a trace (the unit sent to /v1/logs).

    APILens emits these automatically for errors (an unhandled exception or a
    5xx response), and the logging handler sends the app's own log records
    at the level ``capture_logs`` names. ``request_span_id`` links a log to
    the request it was written in.
    """

    timestamp: datetime
    environment: str
    level: str
    message: str
    trace_id: str
    span_id: str = ""
    logger_name: str = ""
    endpoint_method: str = ""
    endpoint_path: str = ""
    status_code: int = 0
    consumer_id: str = ""
    consumer_name: str = ""
    consumer_group: str = ""
    project_slug: str = ""
    app_id: str = ""
    payload: str = ""
    attributes: dict[str, object] | None = None
    release: str = ""
    commit: str = ""
    message_template: str = ""
    origin: str = ""
    request_span_id: str = ""
    code: dict[str, object] | None = None

    def to_wire(self) -> dict[str, object]:
        return {
            "project_slug": self.project_slug or "",
            "app_id": self.app_id or "",
            "timestamp": _iso_utc(self.timestamp),
            "environment": self.environment,
            "level": (self.level or "INFO").upper(),
            "message": self.message or "",
            "logger_name": self.logger_name or "",
            "endpoint_method": (self.endpoint_method or "").upper(),
            "endpoint_path": self.endpoint_path or "",
            "status_code": int(self.status_code or 0),
            "consumer_id": self.consumer_id or "",
            "consumer_name": self.consumer_name or "",
            "consumer_group": self.consumer_group or "",
            "trace_id": self.trace_id or "",
            "span_id": self.span_id or "",
            "payload": self.payload or "",
            "attributes": {str(k): _wire_attribute(v) for k, v in (self.attributes or {}).items()},
            "release": self.release or "",
            "commit": self.commit or "",
            "message_template": self.message_template or "",
            "origin": self.origin or "",
            "request_span_id": self.request_span_id or "",
            **({"code": self.code} if self.code else {}),
        }


def _wire_attribute(value: object) -> object:
    """Numbers, booleans, mappings and lists go as JSON values (ingest keeps
    numbers typed and flattens mappings); anything else as text."""
    if value is None:
        return ""
    if isinstance(value, (bool, int, float, dict, list)):
        return value
    return str(value)


@dataclass(slots=True)
class LlmCallRecord:
    """One call the app made to an LLM provider (``POST /v1/llm-calls``).

    Token buckets never overlap: ``input_tokens`` excludes cache reads and
    writes, ``output_tokens`` excludes reasoning (ADR 0011). Never sampled:
    the SDK sends every call so tokens and cost per endpoint stay exact.
    """

    timestamp: datetime
    environment: str
    provider: str
    request_model: str = ""
    response_model: str = ""
    operation: str = "chat"
    project_slug: str = ""
    app_id: str = ""
    trace_id: str = ""
    span_id: str = ""
    response_id: str = ""
    attribution: str = ""
    method: str = ""
    path: str = ""
    consumer_id: str = ""
    consumer_name: str = ""
    consumer_group: str = ""
    job_name: str = ""
    service_tier: str = ""
    input_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_5m_tokens: int = 0
    cache_write_1h_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    audio_in_tokens: int = 0
    audio_out_tokens: int = 0
    image_in_tokens: int = 0
    units: float = 0.0
    unit_kind: str = ""
    provider_cost_usd: float | None = None
    status: str = "ok"
    error_type: str = ""
    finish_reason: str = ""
    attempt: int = 1
    streaming: bool = False
    usage_estimated: bool = False
    after_response: bool = False
    duration_ms: float = 0.0
    ttft_ms: float | None = None
    agent_name: str = ""
    conversation_id: str = ""
    tool_calls: list[str] | None = None
    capture_layer: str = "http"
    # Prompt and reply (opt-in ``capture_llm_content``, P8.2): ``{"messages",
    # "reply", "truncated"}``, already redacted and capped; None when off,
    # sampled out or the call carries no chat content.
    content: dict | None = None
    release: str = ""
    # Unused on the wire; the client stamps release/commit on every record.
    commit: str = ""

    def to_wire(self) -> dict[str, object]:
        ts = self.timestamp
        ts = ts.replace(tzinfo=timezone.utc) if ts.tzinfo is None else ts.astimezone(timezone.utc)
        wire: dict[str, object] = {
            "project_slug": self.project_slug or "",
            "app_id": self.app_id or "",
            "timestamp": ts.isoformat().replace("+00:00", "Z"),
            "environment": self.environment,
            "provider": self.provider,
            "request_model": self.request_model,
            "response_model": self.response_model,
            "operation": self.operation,
            "usage": {
                "input": int(self.input_tokens),
                "cache_read": int(self.cache_read_tokens),
                "cache_write_5m": int(self.cache_write_5m_tokens),
                "cache_write_1h": int(self.cache_write_1h_tokens),
                "output": int(self.output_tokens),
                "reasoning": int(self.reasoning_tokens),
                "audio_in": int(self.audio_in_tokens),
                "audio_out": int(self.audio_out_tokens),
                "image_in": int(self.image_in_tokens),
            },
            "status": self.status,
            "attempt": int(self.attempt or 1),
            "streaming": bool(self.streaming),
            "usage_estimated": bool(self.usage_estimated),
            "after_response": bool(self.after_response),
            "duration_ms": max(float(self.duration_ms), 0.0),
            "capture_layer": self.capture_layer,
            "sdk": f"apilenss/{__version__}",
        }
        optional = {
            "trace_id": self.trace_id,
            "span_id": self.span_id,
            "response_id": self.response_id,
            "attribution": self.attribution,
            "method": self.method,
            "path": self.path,
            "consumer_id": self.consumer_id,
            "consumer_name": self.consumer_name,
            "consumer_group": self.consumer_group,
            "job_name": self.job_name,
            "service_tier": self.service_tier,
            "error_type": self.error_type,
            "finish_reason": self.finish_reason,
            "agent_name": self.agent_name,
            "conversation_id": self.conversation_id,
            "release": self.release,
        }
        for key, value in optional.items():
            if value:
                wire[key] = value
        if self.units:
            wire["units"] = float(self.units)
            wire["unit_kind"] = self.unit_kind
        if self.provider_cost_usd is not None:
            wire["provider_cost_usd"] = float(self.provider_cost_usd)
        if self.ttft_ms is not None:
            wire["ttft_ms"] = max(float(self.ttft_ms), 0.0)
        if self.tool_calls:
            wire["tool_calls"] = list(self.tool_calls)[:MAX_TOOL_CALLS]
        if self.content is not None:
            wire["content"] = self.content
        return wire

"""One LLM call from request to finished record.

:class:`LlmCall` is created when an outbound request is recognised as an
LLM call, fed the response (a whole body, or stream chunks as the app reads
them) and finished exactly once: at the end of the body, when the app closes
or abandons a stream, or when the request raises. Every method swallows its
own errors: a parser bug must cost a record, never the app's call (spec A19).
"""

from __future__ import annotations

import json
import logging
import math
import threading
import time
from datetime import datetime, timezone
from typing import Any

from ..models import LlmCallRecord
from . import _content, _context, _providers
from ._providers import RequestInfo, Target, Usage

logger = logging.getLogger("apilens")

# Largest body read for usage; a bigger one is recorded without it.
MAX_BODY_BYTES = 8 * 1024 * 1024
# Characters per token when a stream reports no usage (a rough, documented
# estimate; such records are flagged ``usage_estimated``).
CHARS_PER_TOKEN = 4

_STREAM_TYPES = ("text/event-stream", "application/x-ndjson", "application/jsonl")


class LlmCall:
    __slots__ = (
        "_buf",
        "_done",
        "_line",
        "_line_size",
        "_lock",
        "_mode",
        "_saw_end",
        "_size",
        "_sse_data",
        "_sse_event",
        "_too_big",
        "attempt",
        "content",
        "content_messages",
        "content_truncated",
        "cost_header",
        "origin",
        "request",
        "span_id",
        "started",
        "started_wall",
        "status_code",
        "streaming",
        "target",
        "trace_id",
        "ttft_ms",
        "usage",
    )

    def __init__(self, target: Target, request: RequestInfo, *, trace_id: str = "", span_id: str = "", attempt: int = 1) -> None:
        self.target = target
        self.request = request
        self.trace_id = trace_id
        self.span_id = span_id
        self.attempt = max(int(attempt or 1), 1)
        self.started = time.perf_counter()
        self.started_wall = datetime.now(tz=timezone.utc)
        self.status_code = 0
        self.usage = Usage()
        self.ttft_ms: float | None = None
        self.streaming = request.stream
        self._buf: list[bytes] = []
        self._size = 0
        self._mode = "json"
        self._done = False
        self._lock = threading.Lock()
        self._sse_event = ""
        self._sse_data: list[str] = []
        # The partial line so far, as pieces: joined once its newline arrives,
        # so a long line split over many chunks is not re-copied per chunk.
        self._line: list[bytes] = []
        self._line_size = 0
        self._too_big = False
        self.cost_header: float | None = None
        # The stream said it was done ([DONE], a finish reason): a close
        # after that is the SDK finishing up, not an abort.
        self._saw_end = False
        # Prompt/reply capture (opt-in, :meth:`enable_content`): the reply as it
        # arrives and the request's messages, read when the call starts so no
        # raw request bytes are held for it.
        self.content: _content.Reply | None = None
        self.content_messages: list[dict] | None = None
        self.content_truncated = False
        # What made the call, captured now: the call may finish on another
        # thread or after its request (a stream read later, or collected unread).
        self.origin = _context.capture_origin()

    def enable_content(self, body: bytes | None = None, *, messages: list[dict] | None = None) -> None:
        """Capture this call's prompt and reply too: ``messages`` already read
        (Bedrock's params) or the request ``body``, parsed now. A body with no
        chat content (not JSON, a completion-style call) leaves it off."""
        if messages is None:
            if not body:
                return
            if len(body) > MAX_BODY_BYTES:
                messages, self.content_truncated = [], True
            else:
                messages = _content.request_messages(self.target.api, json.loads(body))
                if messages is None:
                    return
        self.content_messages = messages
        self.content = _content.Reply(self.target.api)

    def content_step(self, step: Any, *args: Any) -> Any:
        """Run one content step: a failure drops only ``content``, never the
        record or the app's call (spec A19)."""
        try:
            return step(*args)
        except Exception:  # noqa: BLE001 - never logged: the error may quote a prompt
            self.content = None
            return None

    # ── response headers ──────────────────────────────────────────────

    def on_response(self, status_code: int, headers: Any) -> None:
        try:
            self.status_code = int(status_code or 0)
            ctype = str(_header(headers, "content-type") or "").lower()
            if any(t in ctype for t in _STREAM_TYPES):
                self._mode = "sse" if "event-stream" in ctype else "ndjson"
                self.streaming = True
            cost = _header(headers, "x-litellm-response-cost")
            if cost:
                value = float(cost)
                if value >= 0 and math.isfinite(value):
                    self.cost_header = value
        except Exception:
            pass

    # ── body ──────────────────────────────────────────────────────────

    def feed(self, chunk: bytes | str) -> None:
        """A chunk of the response body, as the app reads it."""
        if self._done or not chunk:
            return
        try:
            if isinstance(chunk, str):
                chunk = chunk.encode("utf-8")
            if self.ttft_ms is None and self._mode == "json" and self.streaming:
                self._mark_output()
            if self._mode == "json" or self.status_code >= 400:
                if self._size + len(chunk) > MAX_BODY_BYTES:
                    self._too_big = True
                    self._buf.clear()
                    return
                self._buf.append(chunk)
                self._size += len(chunk)
                return
            self._feed_lines(chunk)
        except Exception:
            logger.debug("apilens: LLM response parse failed", exc_info=True)

    def _feed_lines(self, chunk: bytes) -> None:
        while chunk:
            nl = chunk.find(b"\n")
            if nl == -1:
                if self._line_size + len(chunk) <= MAX_BODY_BYTES:
                    self._line.append(chunk)
                    self._line_size += len(chunk)
                return
            raw = b"".join(self._line) + chunk[:nl] if self._line else chunk[:nl]
            self._line, self._line_size = [], 0
            chunk = chunk[nl + 1 :]
            self._line_done(raw.rstrip(b"\r").decode("utf-8", "replace"))

    def _line_done(self, line: str) -> None:
        if self._mode == "ndjson":
            if line.strip():
                self._event("", line)
            return
        if not line:
            if self._sse_data:
                self._event(self._sse_event, "\n".join(self._sse_data))
            self._sse_event, self._sse_data = "", []
        elif line.startswith("data:"):
            self._sse_data.append(line[5:].lstrip(" "))
        elif line.startswith("event:"):
            self._sse_event = line[6:].strip()

    def _event(self, name: str, text: str) -> None:
        if text.strip() == "[DONE]":
            self._saw_end = True
            return
        try:
            data = json.loads(text)
        except ValueError:
            return
        if _providers.feed_event(self.usage, self.target.api, name, data):
            self._mark_output()
        self.feed_content(name, data)

    def feed_content(self, name: str, data: Any) -> None:
        """One streamed event for the reply; a failure drops only ``content``."""
        if self.content is not None:
            self.content_step(self.content.event, name, data)

    def _mark_output(self) -> None:
        if self.ttft_ms is None:
            self.ttft_ms = (time.perf_counter() - self.started) * 1000.0

    # ── finishing ─────────────────────────────────────────────────────

    def finish(self, *, error: BaseException | None = None, reason: str = "") -> None:
        """Build the record and route it; idempotent."""
        with self._lock:
            if self._done:
                return
            self._done = True
        if reason == "aborted" and (self._saw_end or (self.usage.finish_reason and self.usage.has_usage)):
            reason = ""
        try:
            record = self._record(error, reason)
        except Exception:
            logger.debug("apilens: LLM call record failed", exc_info=True)
            return
        _context.dispatch(record, self.origin)

    def _record(self, error: BaseException | None, reason: str) -> LlmCallRecord:
        u = self.usage
        body = b"".join(self._buf) if self._buf else b""
        self._buf = []  # parsed below; not held any longer
        if self._mode != "json" and (self._line or self._sse_data):
            # A last NDJSON line or SSE event without its trailing newline.
            self._feed_lines(b"\n\n")
        data: Any = None
        if self.status_code >= 400:
            u.error_type = u.error_type or _providers.error_type(self.status_code, body)
        elif body and not self._too_big:
            try:
                data = json.loads(body)
                u = self.usage = _providers.parse_body(self.target.api, data)
            except ValueError:
                pass
        elapsed = (time.perf_counter() - self.started) * 1000.0
        record = LlmCallRecord(
            timestamp=self.started_wall,
            environment="",
            provider=self.target.provider,
            request_model=self.request.model or _default_model(self.target, u),
            response_model=u.response_model,
            operation=self.target.operation,
            trace_id=self.trace_id,
            span_id=self.span_id,
            response_id=u.response_id,
            service_tier=u.service_tier or self.request.service_tier,
            input_tokens=u.input,
            cache_read_tokens=u.cache_read,
            cache_write_5m_tokens=u.cache_write_5m,
            cache_write_1h_tokens=u.cache_write_1h,
            output_tokens=u.output,
            reasoning_tokens=u.reasoning,
            audio_in_tokens=u.audio_in,
            audio_out_tokens=u.audio_out,
            image_in_tokens=u.image_in,
            units=u.units,
            unit_kind=u.unit_kind,
            provider_cost_usd=u.provider_cost_usd if u.provider_cost_usd is not None else self.cost_header,
            finish_reason=(reason or u.finish_reason or "")[:128],
            attempt=self.attempt,
            streaming=self.streaming,
            duration_ms=elapsed,
            ttft_ms=self.ttft_ms if self.streaming else None,
            tool_calls=list(u.tool_calls) or None,
        )
        if error is not None:
            record.status = "error"
            record.error_type = type(error).__name__[:128]
        elif self.status_code >= 400 or u.error_type:
            record.status = "error"
            record.error_type = u.error_type
        if self.streaming and not u.has_usage and self.status_code < 400:
            # The stream ended without a usage report (no include_usage, or it
            # was cut off): estimate from the text so cost is not silently 0.
            record.usage_estimated = True
            record.output_tokens = max(record.output_tokens, -(-u.output_chars // CHARS_PER_TOKEN))
            if not record.input_tokens:
                record.input_tokens = -(-self.request.prompt_chars // CHARS_PER_TOKEN)
        if self.content is not None:
            record.content = self.content_step(self._build_content, data, record.status == "error")
        return record

    def _build_content(self, data: Any, failed: bool) -> dict | None:
        reply, messages = self.content, self.content_messages
        self.content = self.content_messages = None
        if data is not None and not failed:
            reply.body(data)
        return _content.build(messages, None if failed else reply.message(), _context.redactor(),
                              truncated=self.content_truncated)


def _header(headers: Any, name: str) -> str:
    if headers is None:
        return ""
    try:
        return headers.get(name) or ""
    except Exception:
        return ""


def _default_model(target: Target, usage: Usage) -> str:
    """A model for a call that named none (ingest needs one): OpenAI's images
    API defaults to dall-e-2; anything else, whose response named no model
    either, is recorded as unknown (and stays unpriced)."""
    if usage.response_model:
        return ""
    if target.api == _providers.OPENAI_IMAGES:
        return "dall-e-2"
    return "unknown"

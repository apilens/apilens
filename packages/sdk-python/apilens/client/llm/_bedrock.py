"""LLM capture for Amazon Bedrock (``boto3`` ``bedrock-runtime``).

Bedrock goes through botocore, not httpx, so it is read at the botocore
client: ``Converse`` and ``ConverseStream`` report usage in their response;
``InvokeModel`` (any model family) reports token counts in the
``x-amzn-bedrock-*-token-count`` headers; ``InvokeModelWithResponseStream``
in the ``amazon-bedrock-invocationMetrics`` of its last chunk (spec A20).
"""

from __future__ import annotations

import json
import threading
import weakref
from typing import Any

from ..trace import current_trace_id, generate_span_id
from . import _content, _context, _http, _providers
from ._call import LlmCall
from ._providers import RequestInfo, Target, Usage, _add_tool

_OPERATIONS = {
    "Converse": "chat",
    "ConverseStream": "chat",
    "InvokeModel": "chat",
    "InvokeModelWithResponseStream": "chat",
}

_patched = False
_lock = threading.Lock()


def instrument() -> None:
    """Patch botocore's client (when installed). Idempotent; never raises."""
    global _patched
    with _lock:
        if _patched:
            return
        _patched = True
    try:
        from botocore.client import BaseClient
    except ImportError:
        return
    original = BaseClient._make_api_call

    def _make_api_call(self, operation_name, api_params):
        if not _http.enabled() or operation_name not in _OPERATIONS:
            return original(self, operation_name, api_params)
        try:
            if self._service_model.service_name != "bedrock-runtime":
                return original(self, operation_name, api_params)
        except Exception:
            return original(self, operation_name, api_params)
        call = _begin(operation_name, api_params)
        try:
            response = original(self, operation_name, api_params)
        except BaseException as exc:
            if call is not None:
                _fail(call, exc)
            raise
        if call is not None:
            _after(call, operation_name, response)
        return response

    BaseClient._make_api_call = _make_api_call


def _begin(operation: str, params: Any) -> LlmCall | None:
    try:
        model = str((params or {}).get("modelId") or "")
        streaming = operation.endswith("Stream")
        target = Target(provider="bedrock", api="bedrock", operation=_OPERATIONS[operation])
        trace_id = current_trace_id()
        call = LlmCall(target, RequestInfo(model=model, stream=streaming, prompt_chars=_text_chars(params)),
                       trace_id=trace_id, span_id=generate_span_id() if trace_id else "")
    except Exception:
        return None
    if operation.startswith("Converse") and _context.capture_content() and call.origin.sampled:
        # Read now: the app may change its message list while the call runs.
        call.content_step(lambda: call.enable_content(messages=_content.bedrock_messages(params)))
    return call


def _text_chars(params: Any) -> int:
    """The characters of the prompt's text parts, for estimating input tokens when a stream
    reports none. Images and documents are not text: counting their bytes would estimate
    millions of tokens. Never raises; a shape it cannot walk counts 0."""
    try:
        total = 0
        for block in (params or {}).get("system") or []:
            if isinstance(block, dict) and isinstance(block.get("text"), str):
                total += len(block["text"])
        for message in (params or {}).get("messages") or []:
            for block in (message.get("content") if isinstance(message, dict) else None) or []:
                if isinstance(block, dict) and isinstance(block.get("text"), str):
                    total += len(block["text"])
        return total
    except Exception:
        return 0


def _fail(call: LlmCall, exc: BaseException) -> None:
    try:
        code = _error_code(getattr(exc, "response", {}).get("Error", {}).get("Code", ""))
        if code:
            call.usage.error_type = code
            call.status_code = int(getattr(exc, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode") or 400)
            call.finish()
            return
    except Exception:
        pass
    call.finish(error=exc)


def _error_code(raw: Any) -> str:
    """AWS's error code (``ns#ThrottlingException:http://...`` cut to its name), or "" when it is not code-like."""
    name = str(raw or "").split("#")[-1].split(":")[0]
    return name if _providers.ERROR_CODE_RE.match(name) else ""


def converse_usage(u: Usage, usage: dict) -> None:
    """Bedrock's ``inputTokens`` excludes cache reads and writes."""
    if not isinstance(usage, dict) or not usage:
        return
    u.has_usage = True
    u.input = int(usage.get("inputTokens") or 0)
    u.output = int(usage.get("outputTokens") or 0)
    u.cache_read = int(usage.get("cacheReadInputTokens") or 0)
    u.cache_write_5m = int(usage.get("cacheWriteInputTokens") or 0)


def _after(call: LlmCall, operation: str, response: Any) -> None:
    try:
        meta = (response or {}).get("ResponseMetadata") or {}
        call.status_code = int(meta.get("HTTPStatusCode") or 200)
        call.usage.response_id = str(meta.get("RequestId") or "")
        if operation == "Converse":
            if call.content is not None:
                call.content_step(call.content.body, response)
            converse_usage(call.usage, response.get("usage"))
            call.usage.finish_reason = str(response.get("stopReason") or "")
            for block in ((response.get("output") or {}).get("message") or {}).get("content") or []:
                _add_tool(call.usage, ((block or {}).get("toolUse") or {}).get("name"))
            call.finish()
        elif operation == "InvokeModel":
            headers = meta.get("HTTPHeaders") or {}
            if "x-amzn-bedrock-input-token-count" in headers:
                call.usage.has_usage = True
                call.usage.input = int(headers.get("x-amzn-bedrock-input-token-count") or 0)
                call.usage.output = int(headers.get("x-amzn-bedrock-output-token-count") or 0)
            call.finish()
        elif operation == "ConverseStream":
            response["stream"] = _Stream(response["stream"], call, _feed_converse)
        else:
            response["body"] = _Stream(response["body"], call, _feed_invoke)
    except Exception:
        call.finish()


def _feed_converse(call: LlmCall, event: Any) -> None:
    if not isinstance(event, dict):
        return
    call.feed_content("", event)
    if "contentBlockDelta" in event:
        call._mark_output()
        # Counted so a stream cut off before its metadata event still gets estimated tokens.
        text = (((event["contentBlockDelta"] or {}).get("delta") or {}).get("text")) or ""
        if isinstance(text, str):
            call.usage.output_chars += len(text)
    start = (event.get("contentBlockStart") or {}).get("start") or {}
    _add_tool(call.usage, (start.get("toolUse") or {}).get("name"))
    if "messageStop" in event:
        call.usage.finish_reason = str(event["messageStop"].get("stopReason") or "")
    if "metadata" in event:
        converse_usage(call.usage, event["metadata"].get("usage"))


def _feed_invoke(call: LlmCall, event: Any) -> None:
    raw = ((event or {}).get("chunk") or {}).get("bytes") if isinstance(event, dict) else None
    if not raw:
        return
    call._mark_output()
    try:
        data = json.loads(raw)
    except ValueError:
        return
    metrics = data.get("amazon-bedrock-invocationMetrics") if isinstance(data, dict) else None
    if isinstance(metrics, dict):
        call.usage.has_usage = True
        call.usage.input = int(metrics.get("inputTokenCount") or 0)
        call.usage.output = int(metrics.get("outputTokenCount") or 0)
    if isinstance(data, dict):
        reason = data.get("stop_reason") or (data.get("delta") or {}).get("stop_reason")
        if reason:
            call.usage.finish_reason = str(reason)


class _Stream:
    """Iterates a botocore event stream for the app, reading each event."""

    def __init__(self, inner: Any, call: LlmCall, feed) -> None:
        self._inner = inner
        self._call = call
        self._feed = feed
        weakref.finalize(self, _context.abandon, call).atexit = False  # never locks in GC

    def __iter__(self):
        completed = False
        try:
            for event in self._inner:
                try:
                    self._feed(self._call, event)
                except Exception:
                    pass
                yield event
            completed = True
        finally:
            self._call.finish(reason="" if completed else "aborted")

    def close(self) -> None:
        try:
            self._inner.close()
        finally:
            self._call.finish(reason="aborted")

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


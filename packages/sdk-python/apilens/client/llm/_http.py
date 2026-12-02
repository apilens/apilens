"""LLM capture on the outbound HTTP clients (``httpx``, ``httpx2`` and ``requests``).

The OpenAI, Anthropic, Mistral and Google GenAI SDKs, LiteLLM and the agent
frameworks built on them all send through ``httpx`` or its successor
``httpx2`` (current OpenAI and Anthropic SDKs), or ``requests``, so
reading the call at this layer covers them whatever their version. The span
patches in :mod:`..spans` call these hooks around every send; a call to a
host that is not an LLM provider costs one dict lookup.

A streamed response is wrapped so its chunks are read as the app reads them;
the call finishes when the stream ends, is closed, or is garbage-collected
unread (``not_consumed``).
"""

from __future__ import annotations

import json
import weakref
from typing import Any

from . import _content, _context, _providers
from ._call import LlmCall

_settings: dict[str, Any] = {"enabled": False, "hosts": {}, "inject_stream_usage": False}


def configure(*, enabled: bool, hosts: dict[str, str] | None = None, inject_stream_usage: bool = False) -> None:
    _settings["enabled"] = bool(enabled)
    _settings["hosts"] = {str(k).lower(): str(v).lower() for k, v in (hosts or {}).items() if k and v}
    _settings["inject_stream_usage"] = bool(inject_stream_usage)


def enabled() -> bool:
    return _settings["enabled"]


def _begin(host: str, path: str, headers: Any, body: bytes | None, trace_id: str, span_id: str) -> LlmCall | None:
    target = _providers.match(host, path, _settings["hosts"])
    if target is None:
        return None
    info = _providers.parse_request(target, body)
    attempt = 1
    try:
        attempt = int(headers.get("x-stainless-retry-count") or 0) + 1
    except Exception:
        pass
    call = LlmCall(target, info, trace_id=trace_id, span_id=span_id, attempt=attempt)
    # Not for a request already sampled out: its content would be dropped (D3).
    if body and target.api in _content.CHAT_APIS and _context.capture_content() and call.origin.sampled:
        call.content_step(call.enable_content, bytes(body))
    return call


# ── httpx ─────────────────────────────────────────────────────────────────


def httpx_begin(request: Any, trace_id: str, span_id: str) -> tuple[LlmCall | None, Any]:
    """The call for ``request`` (None when not an LLM call) and the request
    to send (rebuilt when ``inject_stream_usage`` asks for a usage chunk)."""
    if not _settings["enabled"]:
        return None, request
    try:
        try:
            body = request.content
        except Exception:  # a streamed request body: no model or stream flag
            body = None
        url = request.url
        host = f"{url.host}:{url.port}" if url.port else url.host
        call = _begin(host, url.path, request.headers, body, trace_id, span_id)
        if call is not None and _settings["inject_stream_usage"]:
            request = _inject_usage(call, request, body)
        return call, request
    except Exception:
        return None, request


def _inject_usage(call: LlmCall, request: Any, body: bytes | None) -> Any:
    """Ask an OpenAI-compatible stream for its usage chunk (opt-in, spec A1:
    the extra chunk has no ``choices``, which breaks code indexing ``choices[0]``)."""
    if call.target.api != _providers.OPENAI_CHAT or not call.request.stream or call.request.include_usage or not body:
        return request
    data = json.loads(body)
    opts = data.get("stream_options") if isinstance(data.get("stream_options"), dict) else {}
    data["stream_options"] = {**opts, "include_usage": True}
    headers = [(k, v) for k, v in request.headers.multi_items() if k.lower() != "content-length"]
    # The client's own Request class (httpx or httpx2), never another library's.
    new = type(request)(request.method, request.url, headers=headers,
                        content=json.dumps(data, separators=(",", ":")).encode("utf-8"),
                        extensions=request.extensions)
    call.request.include_usage = True
    return new


def httpx_after(call: LlmCall, response: Any, *, stream: bool, is_async: bool = False, module: str = "httpx") -> None:
    """The response arrived: read its body now, or wrap its stream."""
    try:
        call.on_response(response.status_code, response.headers)
        # A body read in full before the app got it (not streamed, or an
        # in-memory response) is read now; only a live stream is wrapped.
        if not stream or getattr(response, "_content", None) is not None:
            call.feed(response.content)
            call.finish()
            return
        _wrap_httpx_stream(call, response, is_async, module)
    except Exception:
        call.finish()


def _wrap_httpx_stream(call: LlmCall, response: Any, is_async: bool, module: str) -> None:
    # By the client, not the stream type: httpx's in-memory ByteStream is both;
    # by the patched package, not the response's class, which may be the app's.
    sync_cls, async_cls = _stream_classes(module)
    inner = response.stream
    wrapper: Any = async_cls(inner, call) if is_async else sync_cls(inner, call)
    response.stream = wrapper
    _finalize_unread(wrapper, call)


def _finalize_unread(owner: Any, call: LlmCall) -> None:
    """Finish ``call`` as ``not_consumed`` once ``owner`` is collected unread.
    The finalizer runs inside the garbage collector, on any thread and under
    any lock, so it only queues the call (``_context.abandon``); the flush
    thread finishes it."""
    weakref.finalize(owner, _context.abandon, call).atexit = False


_STREAM_CLASSES: dict[str, tuple[type, type]] = {}


def _stream_classes(module_name: str) -> tuple[type, type]:
    """Stream wrappers subclassing ``module_name``'s byte streams (``httpx``
    or ``httpx2``: each checks ``isinstance`` against its own classes)."""
    cached = _STREAM_CLASSES.get(module_name)
    if cached is not None:
        return cached
    import importlib

    mod = importlib.import_module(module_name)

    class SyncStream(mod.SyncByteStream):
        def __init__(self, inner: Any, call: LlmCall) -> None:
            self._inner = inner
            self._call = call

        def __iter__(self):
            completed = False
            try:
                for chunk in self._inner:
                    self._call.feed(chunk)
                    yield chunk
                completed = True
            except GeneratorExit:
                self._call.finish(reason="aborted")
                raise
            except BaseException as exc:
                self._call.finish(error=exc)
                raise
            finally:
                if completed:
                    self._call.finish()

        def close(self) -> None:
            try:
                self._inner.close()
            finally:
                self._call.finish(reason="aborted")

    class AsyncStream(mod.AsyncByteStream):
        def __init__(self, inner: Any, call: LlmCall) -> None:
            self._inner = inner
            self._call = call

        async def __aiter__(self):
            completed = False
            try:
                async for chunk in self._inner:
                    self._call.feed(chunk)
                    yield chunk
                completed = True
            except GeneratorExit:
                self._call.finish(reason="aborted")
                raise
            except BaseException as exc:
                self._call.finish(error=exc)
                raise
            finally:
                if completed:
                    self._call.finish()

        async def aclose(self) -> None:
            try:
                await self._inner.aclose()
            finally:
                self._call.finish(reason="aborted")

    _STREAM_CLASSES[module_name] = (SyncStream, AsyncStream)
    return SyncStream, AsyncStream


# ── requests ──────────────────────────────────────────────────────────────


def requests_begin(request: Any, trace_id: str, span_id: str) -> LlmCall | None:
    if not _settings["enabled"]:
        return None
    try:
        from urllib.parse import urlsplit

        parts = urlsplit(request.url or "")
        body = request.body
        if isinstance(body, str):
            body = body.encode("utf-8")
        if not isinstance(body, (bytes, bytearray)):
            body = None
        return _begin(parts.netloc, parts.path, request.headers, body, trace_id, span_id)
    except Exception:
        return None


def requests_after(call: LlmCall, response: Any, *, stream: bool) -> None:
    try:
        call.on_response(response.status_code, response.headers)
        if not stream:
            call.feed(response.content)
            call.finish()
            return
        # Through a weak reference: a closure holding the bound method would
        # keep the response (and its buffered body) alive until a GC pass.
        ref = weakref.ref(response)
        cls_iter = type(response).iter_content

        def iter_content(*args: Any, **kwargs: Any):
            completed = False
            resp = ref()
            if resp is None:
                return
            try:
                for chunk in cls_iter(resp, *args, **kwargs):
                    call.feed(chunk)
                    yield chunk
                completed = True
            finally:
                call.finish(reason="" if completed else "aborted")

        response.iter_content = iter_content
        _finalize_unread(response, call)
    except Exception:
        call.finish()

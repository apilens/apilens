"""LLM call capture (ADR 0011): provider parsing, the real OpenAI and
Anthropic SDKs, streaming, failure safety and the client queue.

No test talks to a provider: responses come from ``httpx.MockTransport``
serving the golden cases in ``test/fixtures/llm/cases.json``.
"""

from __future__ import annotations

import asyncio
import gc
import io
import json
from datetime import timezone
from pathlib import Path

import httpx
import pytest
from conftest import StubClient

from apilens.client.llm import _context, _http, _providers, instrument_llm_calls
from apilens.client.models import LlmCallRecord

CASES = json.loads((Path(__file__).resolve().parents[3] / "test" / "fixtures" / "llm" / "cases.json").read_text())["cases"]
BUCKETS = ("input", "cache_read", "cache_write_5m", "cache_write_1h", "output", "reasoning", "audio_in", "audio_out", "image_in")
FIELD = {"input": "input_tokens", "cache_read": "cache_read_tokens", "cache_write_5m": "cache_write_5m_tokens",
         "cache_write_1h": "cache_write_1h_tokens", "output": "output_tokens", "reasoning": "reasoning_tokens",
         "audio_in": "audio_in_tokens", "audio_out": "audio_out_tokens", "image_in": "image_in_tokens"}


@pytest.fixture
def stub():
    client = StubClient()
    instrument_llm_calls(client, app_id="svc")
    yield client
    _http.configure(enabled=False)


def _body(case: dict) -> bytes:
    if "sse" in case:
        return ("\n\n".join(case["sse"]) + "\n\n").encode()
    if "ndjson" in case:
        return ("\n".join(case["ndjson"]) + "\n").encode()
    return json.dumps(case["body"]).encode()


def _chunks(data: bytes, size: int = 7) -> list[bytes]:
    # Small chunks, split mid-line, as a network delivers a stream.
    return [data[i:i + size] for i in range(0, len(data), size)]


def _transport(case: dict, headers: dict | None = None, *, is_async: bool = False, module=httpx):
    """A transport serving ``case``; a stream comes as a live, chunked body
    (an iterator), never pre-read."""
    body = _body(case)
    hdrs = {"content-type": case["content_type"], **(headers or {})}
    streamed = case["content_type"] != "application/json"

    if is_async:
        async def ahandler(request):
            if not streamed:
                return module.Response(case["status"], headers=hdrs, content=body)

            async def gen():
                for chunk in _chunks(body):
                    yield chunk

            return module.Response(case["status"], headers=hdrs, content=gen())

        return module.MockTransport(ahandler)

    def handler(request):
        if not streamed:
            return module.Response(case["status"], headers=hdrs, content=body)
        return module.Response(case["status"], headers=hdrs, content=iter(_chunks(body)))

    return module.MockTransport(handler)


def _check(record: LlmCallRecord, expect: dict) -> None:
    for key, want in expect.items():
        if key == "usage":
            for bucket in BUCKETS:
                assert getattr(record, FIELD[bucket]) == want.get(bucket, 0), (bucket, record)
        elif key == "usage_min":
            for bucket, low in want.items():
                assert getattr(record, FIELD[bucket]) >= low, (bucket, record)
        elif key == "has_ttft":
            assert (record.ttft_ms is not None) == want, record
        else:
            assert getattr(record, key) == want, (key, record)


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_golden_sync(stub, case):
    url = f"http://{case['host']}{case['path']}"
    with httpx.Client(transport=_transport(case)) as http:
        if case["request"].get("stream") or case["content_type"] != "application/json":
            with http.stream("POST", url, json=case["request"]) as response:
                for _ in response.iter_bytes():
                    pass
        else:
            http.post(url, json=case["request"])
    assert len(stub.llm_calls) == 1
    record = stub.llm_calls[0]
    assert record.attribution == "none" and record.app_id == "svc" and record.environment == "test"
    assert record.duration_ms >= 0
    _check(record, case["expect"])


@pytest.mark.parametrize("case", [c for c in CASES if c["content_type"] != "application/json"][:3], ids=lambda c: c["name"])
def test_golden_async_streams(stub, case):
    async def run() -> None:
        async with httpx.AsyncClient(transport=_transport(case, is_async=True)) as http:
            async with http.stream("POST", f"http://{case['host']}{case['path']}", json=case["request"]) as response:
                async for _ in response.aiter_bytes():
                    pass

    asyncio.run(run())
    assert len(stub.llm_calls) == 1
    _check(stub.llm_calls[0], case["expect"])


def test_not_an_llm_call(stub):
    case = {"status": 200, "content_type": "application/json", "body": {"ok": True}}
    with httpx.Client(transport=_transport(case)) as http:
        http.post("http://api.example.com/v1/chat/completions", json={})
        http.get("http://api.openai.com/v1/models")
    assert stub.llm_calls == []


def test_off_when_disabled():
    client = StubClient(capture_llm_calls=False)
    _http.configure(enabled=False)
    instrument_llm_calls(client)
    with httpx.Client(transport=_transport(CASES[0])) as http:
        http.post("http://api.openai.com/v1/chat/completions", json=CASES[0]["request"])
    assert client.llm_calls == []


def test_extra_host_and_gateway_cost_header():
    client = StubClient(llm_hosts={"llm-gw.internal:4000": "litellm"})
    instrument_llm_calls(client)
    try:
        case = dict(CASES[0])
        with httpx.Client(transport=_transport(case, {"x-litellm-response-cost": "0.0042"})) as http:
            http.post("http://llm-gw.internal:4000/v1/chat/completions", json=case["request"])
        record = client.llm_calls[0]
        assert record.provider == "litellm" and record.provider_cost_usd == 0.0042
    finally:
        _http.configure(enabled=False)


def test_connection_error_is_recorded_and_raised(stub):
    def handler(request):
        raise httpx.ConnectError("refused")

    with httpx.Client(transport=httpx.MockTransport(handler)) as http, pytest.raises(httpx.ConnectError):
        http.post("http://api.anthropic.com/v1/messages", json={"model": "claude-sonnet-4-5"})
    record = stub.llm_calls[0]
    assert record.status == "error" and record.error_type == "ConnectError" and record.request_model == "claude-sonnet-4-5"


def test_aborted_stream(stub):
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    with httpx.Client(transport=_transport(case)) as http:
        with http.stream("POST", f"http://{case['host']}{case['path']}", json=case["request"]) as response:
            read = 0
            for chunk in response.iter_raw():
                read += len(chunk)
                if read > 400:  # past message_start, before the end: the app stops reading
                    break
    record = stub.llm_calls[0]
    assert record.finish_reason == "aborted" and record.streaming and record.input_tokens == 25


def test_unread_stream_finishes_when_collected(stub):
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    http = httpx.Client(transport=_transport(case))
    response = http.send(http.build_request("POST", f"http://{case['host']}{case['path']}", json=case["request"]), stream=True)
    del response
    gc.collect()
    # The GC finalizer only queues the call (it may run under any lock);
    # the flush thread finishes it.
    assert stub.llm_calls == []
    _context.drain_abandoned()
    assert stub.llm_calls and stub.llm_calls[0].finish_reason in ("not_consumed", "aborted")
    http.close()


def test_collected_stream_never_takes_a_client_lock(stub):
    """Regression: a stream collected while another thread holds the
    client's lock must not run the capture path from inside the GC."""
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    calls: list[str] = []
    stub.capture_llm_call = lambda record: calls.append("captured")
    http = httpx.Client(transport=_transport(case))
    response = http.send(http.build_request("POST", f"http://{case['host']}{case['path']}", json=case["request"]), stream=True)
    del response
    gc.collect()
    assert calls == []
    http.close()


def test_parser_failure_never_breaks_the_call(stub, monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("parser bug")

    monkeypatch.setattr(_providers, "parse_body", boom)
    monkeypatch.setattr(_providers, "feed_event", boom)
    with httpx.Client(transport=_transport(CASES[0])) as http:
        response = http.post("http://api.openai.com/v1/chat/completions", json=CASES[0]["request"])
    assert response.status_code == 200 and response.json()["id"] == "chatcmpl-AbC1"
    stream_case = CASES[1]
    with httpx.Client(transport=_transport(stream_case)) as http:
        with http.stream("POST", "http://api.openai.com/v1/chat/completions", json=stream_case["request"]) as r:
            assert b"[DONE]" in b"".join(r.iter_bytes())


def test_retry_count_header_is_the_attempt(stub):
    with httpx.Client(transport=_transport(CASES[0])) as http:
        http.post("http://api.openai.com/v1/chat/completions", json=CASES[0]["request"],
                  headers={"x-stainless-retry-count": "2"})
    assert stub.llm_calls[0].attempt == 3


def test_inject_stream_usage_is_opt_in():
    seen: list[dict] = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=b"data: [DONE]\n\n")

    for inject in (False, True):
        client = StubClient(inject_stream_usage=inject)
        instrument_llm_calls(client)
        with httpx.Client(transport=httpx.MockTransport(handler)) as http:
            with http.stream("POST", "http://api.openai.com/v1/chat/completions",
                             json={"model": "gpt-4o", "stream": True, "messages": []}) as r:
                r.read()
    _http.configure(enabled=False)
    assert "stream_options" not in seen[0]
    assert seen[1]["stream_options"] == {"include_usage": True}


# ── The real SDKs ───────────────────────────────────────────────────────


def _sdk_httpx(sdk):
    """The HTTP package the installed SDK sends through: ``httpx2`` for
    current OpenAI and Anthropic SDKs, ``httpx`` for older ones."""
    import importlib

    base = importlib.import_module(sdk.__name__ + "._base_client")
    return getattr(base, "httpx2", None) or base.httpx


def test_openai_sdk(stub):
    openai = pytest.importorskip("openai")
    case = CASES[0]
    hx = _sdk_httpx(openai)
    client = openai.OpenAI(api_key="sk-test", base_url="http://api.openai.com/v1", http_client=hx.Client(transport=_transport(case, module=hx)))
    completion = client.chat.completions.create(model="o4-mini", messages=[{"role": "user", "content": "hi"}])
    assert completion.id == "chatcmpl-AbC1"
    _check(stub.llm_calls[0], case["expect"])


def test_openai_sdk_stream(stub):
    openai = pytest.importorskip("openai")
    case = CASES[1]
    hx = _sdk_httpx(openai)
    client = openai.OpenAI(api_key="sk-test", base_url="http://api.openai.com/v1", http_client=hx.Client(transport=_transport(case, module=hx)))
    stream = client.chat.completions.create(model="gpt-4o", messages=[], stream=True, stream_options={"include_usage": True})
    text = "".join((chunk.choices[0].delta.content or "") for chunk in stream if chunk.choices)
    assert text == "Hello"
    _check(stub.llm_calls[0], case["expect"])


def test_openai_sdk_async(stub):
    openai = pytest.importorskip("openai")
    case = CASES[0]

    async def run():
        hx = _sdk_httpx(openai)
        client = openai.AsyncOpenAI(api_key="sk-test", base_url="http://api.openai.com/v1",
                                    http_client=hx.AsyncClient(transport=_transport(case, is_async=True, module=hx)))
        return await client.chat.completions.create(model="o4-mini", messages=[])

    assert asyncio.run(run()).id == "chatcmpl-AbC1"
    _check(stub.llm_calls[0], case["expect"])


def test_anthropic_sdk_stream(stub):
    anthropic = pytest.importorskip("anthropic")
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    hx = _sdk_httpx(anthropic)
    client = anthropic.Anthropic(api_key="sk-ant-test", base_url="http://api.anthropic.com",
                                 http_client=hx.Client(transport=_transport(case, module=hx)))
    with client.messages.stream(model="claude-haiku-4-5", max_tokens=10, messages=[]) as stream:
        assert stream.get_final_text() == "Hello"
    _check(stub.llm_calls[0], case["expect"])


def test_anthropic_sdk_error_and_retries(stub):
    anthropic = pytest.importorskip("anthropic")
    case = next(c for c in CASES if c["name"] == "anthropic overloaded")
    hx = _sdk_httpx(anthropic)
    client = anthropic.Anthropic(api_key="sk-ant-test", base_url="http://api.anthropic.com", max_retries=1,
                                 http_client=hx.Client(transport=_transport(case, {"retry-after-ms": "1"}, module=hx)))
    with pytest.raises(anthropic.APIStatusError):
        client.messages.create(model="claude-sonnet-4-5", max_tokens=10, messages=[])
    # One row per HTTP attempt (spec A4).
    assert [r.attempt for r in stub.llm_calls] == [1, 2]
    assert all(r.error_type == "overloaded_error" for r in stub.llm_calls)


# ── Client queue ────────────────────────────────────────────────────────


def test_client_queues_and_sends_llm_calls(monkeypatch):
    from apilens.client.client import ApiLensClient, ApiLensConfig

    client = ApiLensClient(ApiLensConfig(api_key="k", base_url="http://ingest.test/v1"), start_worker=False)
    sent: list[tuple[str, dict]] = []
    monkeypatch.setattr(client, "_post_body", lambda path, body, read_response=False: sent.append((path, json.loads(body))) or b"{}")
    client.capture_llm_call(LlmCallRecord(timestamp=_now(), environment="production", provider="openai",
                                          request_model="gpt-4o", input_tokens=5, provider_cost_usd=0.0))
    assert client.stats().queued_records == 1
    client.flush()
    path, body = sent[0]
    wire = body["llm_calls"][0]
    assert path == "/llm-calls" and wire["provider"] == "openai" and wire["usage"]["input"] == 5
    # A gateway's zero cost is sent (known), unlike an absent one.
    assert wire["provider_cost_usd"] == 0.0


def test_memory_pressure_drops_other_queues_first():
    from apilens.client.client import ApiLensClient, ApiLensConfig
    from apilens.client.models import LogRecord

    client = ApiLensClient(ApiLensConfig(api_key="k", max_queue_bytes=4096), start_worker=False)
    client.capture_llm_call(LlmCallRecord(timestamp=_now(), environment="p", provider="openai", request_model="m"))
    for _ in range(20):
        client.capture_log(LogRecord(timestamp=_now(), environment="p", level="ERROR", message="x" * 300, trace_id=""))
    assert len(client._llm_queue) == 1


def _now():
    from datetime import datetime

    return datetime.now(tz=timezone.utc)


def test_wire_omits_empty_optionals():
    wire = LlmCallRecord(timestamp=_now(), environment="p", provider="openai").to_wire()
    assert "provider_cost_usd" not in wire and "units" not in wire and "ttft_ms" not in wire and "trace_id" not in wire
    assert set(wire["usage"]) == set(BUCKETS)


def test_dispatch_without_recorder_is_a_no_op(monkeypatch):
    monkeypatch.setattr(_context, "_recorder", None)
    _context.dispatch(LlmCallRecord(timestamp=_now(), environment="", provider="openai"))


# ── requests ────────────────────────────────────────────────────────────


def _requests_session(case: dict, *, redirect_from: str = ""):
    requests = pytest.importorskip("requests")
    from requests.adapters import BaseAdapter
    from urllib3.response import HTTPResponse

    body = _body(case)

    class Adapter(BaseAdapter):
        def send(self, request, stream=False, **kwargs):
            response = requests.Response()
            response.request = request
            response.url = request.url
            if redirect_from and request.url.endswith(redirect_from):
                response.status_code = 307
                response.headers["location"] = request.url.replace(redirect_from, case["path"])
                response.raw = HTTPResponse(body=io.BytesIO(b""), preload_content=False)
                return response
            response.status_code = case["status"]
            response.headers["content-type"] = case["content_type"]
            response.raw = HTTPResponse(body=io.BytesIO(body), preload_content=False)
            return response

        def close(self) -> None:
            pass

    session = requests.Session()
    session.mount("http://", Adapter())
    return session


def test_requests_library(stub):
    case = CASES[0]
    _requests_session(case).post(f"http://{case['host']}{case['path']}", json=case["request"])
    _check(stub.llm_calls[0], case["expect"])


def test_requests_stream_and_abort(stub):
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    session = _requests_session(case)
    url = f"http://{case['host']}{case['path']}"
    with session.post(url, json=case["request"], stream=True) as r:
        for _ in r.iter_lines():
            pass
    _check(stub.llm_calls[0], case["expect"])
    with session.post(url, json=case["request"], stream=True) as r:
        for _ in r.iter_content(64):
            break
    assert stub.llm_calls[1].finish_reason == "aborted"


def test_requests_session_level_stream_is_not_read_eagerly(stub):
    case = next(c for c in CASES if c["name"] == "anthropic stream")
    session = _requests_session(case)
    session.stream = True
    request = session.prepare_request(__import__("requests").Request("POST", f"http://{case['host']}{case['path']}", json=case["request"]))
    response = session.send(request)
    assert stub.llm_calls == []  # still streaming: nothing read on the app's behalf
    b"".join(response.iter_content(32))
    assert stub.llm_calls[0].streaming


def test_requests_redirect_is_one_call(stub):
    case = CASES[0]
    _requests_session(case, redirect_from="/v1/old").post(f"http://{case['host']}/v1/old", json=case["request"])
    assert len(stub.llm_calls) == 1


# ── Review regressions ──────────────────────────────────────────────────


def test_free_form_error_messages_are_never_sent():
    body = json.dumps({"error": "model 'x' not found for prompt 'secret plan'"}).encode()
    assert _providers.error_type(404, body) == "http_404"
    body = json.dumps({"error": {"type": "invalid request: the prompt was 'secret plan'"}}).encode()
    assert _providers.error_type(400, body) == "http_400"
    assert _providers.error_type(429, json.dumps({"error": {"type": "rate_limit_error"}}).encode()) == "rate_limit_error"


def test_missing_model_gets_a_placeholder(stub):
    case = {"status": 200, "content_type": "application/json", "body": {"data": [{"url": "x"}]}}
    with httpx.Client(transport=_transport(case)) as http:
        http.post("http://api.openai.com/v1/images/generations", json={"prompt": "a cat"})
        http.post("http://api.openai.com/v1/chat/completions", content=b"not json")
    images, other = stub.llm_calls
    assert images.request_model == "dall-e-2" and images.units == 1 and images.unit_kind == "image"
    assert other.request_model == "unknown"


def test_large_body_reads_model_from_its_head(stub):
    big = {"model": "gpt-4o", "stream": False, "messages": [{"role": "user", "content": "x" * (2 * 1024 * 1024)}]}
    with httpx.Client(transport=_transport(CASES[0])) as http:
        http.post("http://api.openai.com/v1/chat/completions", json=big)
    assert stub.llm_calls[0].request_model == "gpt-4o"


def test_llm_only_queue_respects_the_byte_cap():
    from apilens.client.client import ApiLensClient, ApiLensConfig

    client = ApiLensClient(ApiLensConfig(api_key="k", max_queue_bytes=4096), start_worker=False)
    for i in range(200):
        client.capture_llm_call(LlmCallRecord(timestamp=_now(), environment="p", provider="openai",
                                              request_model="m", conversation_id=f"c{i}" * 10))
    assert client.queued_bytes <= 4096
    assert client.drop_counts()["queue_bytes"] > 0


def test_old_server_without_llm_calls_pauses_capture_then_asks_again(monkeypatch):
    from apilens.client import client as client_mod
    from apilens.client.client import ApiLensClient, ApiLensConfig, _NonRetryableIngestError

    client = ApiLensClient(ApiLensConfig(api_key="k"), start_worker=False)
    clock = [1000.0]
    monkeypatch.setattr(client_mod.time, "monotonic", lambda: clock[0])
    answers = {"llm": 404}
    posted = []

    def post(path, body, read_response=False):
        if path == "/llm-calls":
            if answers["llm"] == 404:
                raise _NonRetryableIngestError("not found", status=404, body="")
            posted.append(body)
        return b"{}"

    monkeypatch.setattr(client, "_post_body", post)
    record = LlmCallRecord(timestamp=_now(), environment="p", provider="openai", request_model="m")
    client.capture_llm_call(record)
    client.flush()
    # Paused: nothing is queued while the server says it has no /llm-calls.
    client.capture_llm_call(record)
    assert len(client._llm_queue) == 0
    # A 404 may be a proxy mid-deploy: after the pause the SDK asks again.
    clock[0] += client_mod.LLM_UNSUPPORTED_PAUSE_S + 1
    answers["llm"] = 200
    client.capture_llm_call(record)
    client.flush()
    assert len(posted) == 1

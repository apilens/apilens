"""Which request, endpoint, consumer or job an LLM call is attributed to
(ADR 0011, spec section B), through the real FastAPI and Flask integrations."""


import concurrent.futures
import json
from pathlib import Path

import httpx
import pytest
from conftest import StubClient

from apilens.client._policy import ALLOW_ALL
from apilens.client.llm import _context, _http, _propagation, job, set_conversation
from apilens.client.llm._context import MAX_LLM_CALLS_PER_REQUEST
from apilens.client.middleware import set_consumer

CASE = json.loads((Path(__file__).resolve().parents[3] / "test" / "fixtures" / "llm" / "cases.json").read_text())["cases"][0]


class Client(StubClient):
    def policy(self, app_id: str = ""):
        return ALLOW_ALL

    def register_app(self, *args, **kwargs) -> None:
        pass


def _llm_http() -> httpx.Client:
    def handler(request):
        return httpx.Response(200, headers={"content-type": "application/json"}, content=json.dumps(CASE["body"]).encode())

    return httpx.Client(transport=httpx.MockTransport(handler))


def _call_llm(http: httpx.Client | None = None) -> None:
    (http or _llm_http()).post("https://api.openai.com/v1/chat/completions", json=CASE["request"])


@pytest.fixture(autouse=True)
def _reset():
    yield
    _http.configure(enabled=False)


def _fastapi(client: Client):
    fastapi = pytest.importorskip("fastapi")
    from fastapi import BackgroundTasks
    from starlette.testclient import TestClient

    from apilens.fastapi import instrument_fastapi

    app = fastapi.FastAPI()

    @app.post("/summarize/{doc_id}")
    async def summarize(doc_id: str):
        _call_llm()
        # The consumer is known only after the call (spec B2).
        set_consumer(identifier="acme", name="Acme", group="enterprise")
        return {"ok": True}

    @app.post("/later")
    def later(tasks: BackgroundTasks):
        tasks.add_task(_call_llm)
        return {"ok": True}

    @app.post("/pool")
    def pool():
        with concurrent.futures.ThreadPoolExecutor(2) as ex:
            list(ex.map(lambda _: _call_llm(), range(2)))
        return {"ok": True}

    @app.post("/chat")
    def chat():
        set_conversation("conv-42")
        _call_llm()
        return {"ok": True}

    @app.post("/loop")
    def loop():
        http = _llm_http()
        for _ in range(MAX_LLM_CALLS_PER_REQUEST + 7):
            _call_llm(http)
        return {"ok": True}

    @app.get("/health")
    def health():
        _call_llm()
        return {"ok": True}

    instrument_fastapi(app, client, app_id="shop", flush_on_shutdown=False)
    return TestClient(app)


def test_request_attribution_with_late_consumer():
    client = Client()
    with _fastapi(client) as tc:
        assert tc.post("/summarize/42").status_code == 200
    [record] = client.llm_calls
    req = client.records[0]
    assert record.attribution == "request"
    assert (record.method, record.path) == ("POST", "/summarize/{doc_id}")
    assert (record.consumer_id, record.consumer_name, record.consumer_group) == ("acme", "Acme", "enterprise")
    assert record.app_id == "shop" and record.environment == "test"
    # Linked to the request and to its outbound span (spec: the two-way jump).
    assert record.trace_id == req["trace_id"] and record.span_id
    assert any(s.span_id == record.span_id and s.kind == "http" for s in client.spans)
    assert not record.after_response and record.input_tokens == 200


def test_background_task_is_after_response():
    client = Client()
    with _fastapi(client) as tc:
        tc.post("/later")
    [record] = client.llm_calls
    assert record.attribution == "request" and record.path == "/later" and record.after_response


def test_thread_pool_keeps_the_request():
    client = Client()
    with _fastapi(client) as tc:
        tc.post("/pool")
    assert len(client.llm_calls) == 2
    assert all(r.attribution == "request" and r.path == "/pool" for r in client.llm_calls)


def test_conversation_id():
    client = Client()
    with _fastapi(client) as tc:
        tc.post("/chat")
    assert client.llm_calls[0].conversation_id == "conv-42"


def test_runaway_loop_is_capped_without_losing_tokens():
    client = Client()
    with _fastapi(client) as tc:
        tc.post("/loop")
    rows = client.llm_calls
    overflow = [r for r in rows if r.finish_reason == "overflow"]
    assert len(rows) == MAX_LLM_CALLS_PER_REQUEST + 1 and len(overflow) == 1
    total = sum(r.input_tokens for r in rows)
    assert total == (MAX_LLM_CALLS_PER_REQUEST + 7) * 200
    assert overflow[0].path == "/loop" and overflow[0].response_id == ""


def test_excluded_request_is_unattributed():
    client = Client()
    with _fastapi(client) as tc:
        tc.get("/health")  # excluded by default
    [record] = client.llm_calls
    assert record.attribution == "none" and record.path == "" and client.records == []


def test_job_outside_a_request():
    client = Client()
    from apilens.client.llm import instrument_llm_calls

    instrument_llm_calls(client, app_id="worker")

    @job("embed_docs")
    def embed():
        _call_llm()

    embed()
    with job("nightly_digest"):
        _call_llm()
    _call_llm()
    assert [(r.attribution, r.job_name) for r in client.llm_calls] == [
        ("job", "embed_docs"), ("job", "nightly_digest"), ("none", "")]
    assert all(r.app_id == "worker" for r in client.llm_calls)


def test_flask_request_attribution():
    flask = pytest.importorskip("flask")
    from apilens.flask import instrument_flask

    client = Client()
    app = flask.Flask(__name__)

    @app.post("/ask/<int:qid>")
    def ask(qid: int):
        set_consumer(identifier="globex")
        _call_llm()
        return {"ok": True}

    instrument_flask(app, client, app_id="shop", flush_on_shutdown=False)
    assert app.test_client().post("/ask/7").status_code == 200
    [record] = client.llm_calls
    assert record.attribution == "request" and record.path == "/ask/{qid}" and record.consumer_id == "globex"


# ── Celery (signals driven by hand: Celery is not a dev dependency) ───────


def test_celery_carries_the_consumer_to_the_worker():
    client = Client()
    from apilens.client.llm import instrument_llm_calls

    instrument_llm_calls(client, app_id="worker")
    headers: dict = {}
    with _context.propagated({"consumer_id": "acme", "trace_id": "a" * 32}):
        _propagation._on_publish(headers=headers)

    class Task:
        name = "tasks.summarise"

        class request:
            pass

    Task.request.apilens_attribution = headers["apilens_attribution"]
    _propagation._on_prerun(task_id="t1", task=Task)
    try:
        _call_llm()
    finally:
        _propagation._on_postrun(task_id="t1")
    _call_llm()
    first, second = client.llm_calls
    assert (first.attribution, first.job_name, first.consumer_id, first.trace_id) == ("propagated", "tasks.summarise", "acme", "a" * 32)
    assert second.attribution == "none"


# ── Bedrock through botocore ──────────────────────────────────────────────


def test_bedrock_converse():
    boto3 = pytest.importorskip("boto3")
    from botocore.stub import Stubber

    from apilens.client.llm import instrument_llm_calls

    client = Client()
    instrument_llm_calls(client, app_id="svc")
    bedrock = boto3.client("bedrock-runtime", region_name="us-east-1", aws_access_key_id="x", aws_secret_access_key="y")
    with Stubber(bedrock) as stub:
        stub.add_response("converse", {
            "output": {"message": {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t", "name": "lookup", "input": {}}}]}},
            "stopReason": "tool_use",
            "usage": {"inputTokens": 30, "outputTokens": 12, "totalTokens": 60, "cacheReadInputTokens": 18},
            "metrics": {"latencyMs": 100},
        })
        stub.add_client_error("converse", service_error_code="ThrottlingException", http_status_code=429)
        bedrock.converse(modelId="us.anthropic.claude-sonnet-4-5-v1:0", messages=[])
        with pytest.raises(Exception):
            bedrock.converse(modelId="us.anthropic.claude-sonnet-4-5-v1:0", messages=[])
    ok, throttled = client.llm_calls
    assert (ok.provider, ok.request_model, ok.input_tokens, ok.cache_read_tokens, ok.output_tokens) == (
        "bedrock", "us.anthropic.claude-sonnet-4-5-v1:0", 30, 18, 12)
    assert ok.finish_reason == "tool_use" and ok.tool_calls == ["lookup"]
    assert throttled.status == "error" and throttled.error_type == "ThrottlingException"


urlpatterns: list = []


def test_django_request_attribution(monkeypatch):
    django = pytest.importorskip("django")
    from django.conf import settings

    if not settings.configured:
        settings.configure(DEBUG=False, ALLOWED_HOSTS=["*"], ROOT_URLCONF=__name__,
                           APILENS_API_KEY="apilens_test", APILENS_APP_ID="orders-api")
        django.setup()
    from django.http import HttpResponse
    from django.test import RequestFactory

    import apilens.django as apilens_django

    client = Client()
    monkeypatch.setattr(apilens_django, "_client_singleton", client)

    def view(request):
        _call_llm()
        set_consumer(identifier="initech")
        return HttpResponse("ok")

    mw = apilens_django.ApiLensDjangoMiddleware(view)
    assert mw(RequestFactory().post("/orders/42/summary")).status_code == 200
    [record] = client.llm_calls
    assert record.attribution == "request" and record.method == "POST"
    assert record.path == "/orders/{id}/summary" and record.consumer_id == "initech"


# ── Review regressions ──────────────────────────────────────────────────


def test_stream_read_after_its_request_ended_keeps_the_request():
    """A stream begun in a request and read after it ended (a Django
    StreamingHttpResponse) is attributed to that request, not to nothing or
    to whatever runs on the reading thread."""
    from apilens.client.llm import instrument_llm_calls
    from apilens.client.trace import begin_request_trace, end_request_trace

    client = Client()
    instrument_llm_calls(client, app_id="svc")
    body = ("\n\n".join([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"claude-x","usage":{"input_tokens":9}}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
    ]) + "\n\n").encode()
    http = httpx.Client(transport=httpx.MockTransport(
        lambda r: httpx.Response(200, headers={"content-type": "text/event-stream"}, content=iter([body]))))
    _trace_id, _span, _parent, token = begin_request_trace(None)
    response = http.send(http.build_request("POST", "https://api.anthropic.com/v1/messages", json={"model": "claude-x"}), stream=True)
    _context.stamp_request(client, method="POST", path="/chat/stream", app_id="svc", environment="test", consumer_id="acme")
    end_request_trace(token)
    for _ in response.iter_bytes():
        pass
    [record] = client.llm_calls
    assert (record.attribution, record.path, record.consumer_id) == ("request", "/chat/stream", "acme")
    assert record.after_response and record.output_tokens == 4


def test_thread_pool_does_not_trace_the_pools_other_calls():
    seen: list[httpx.Headers] = []

    def handler(request):
        seen.append(request.headers)
        return httpx.Response(200, json={"ok": True})

    def other_call():
        httpx.Client(transport=httpx.MockTransport(handler)).get("https://partner.example.com/x")

    fastapi = pytest.importorskip("fastapi")
    from starlette.testclient import TestClient

    from apilens.fastapi import instrument_fastapi

    client = Client()
    app = fastapi.FastAPI()

    @app.post("/mixed")
    def mixed():
        with concurrent.futures.ThreadPoolExecutor(1) as ex:
            ex.submit(other_call).result()
            ex.submit(_call_llm).result()
        return {"ok": True}

    instrument_fastapi(app, client, app_id="shop", flush_on_shutdown=False)
    with TestClient(app) as tc:
        tc.post("/mixed")
    assert "traceparent" not in seen[0]
    assert [r.path for r in client.llm_calls] == ["/mixed"]


def test_celery_header_carries_ids_only_and_is_cleaned():
    from apilens.client.llm import instrument_llm_calls

    client = Client()
    instrument_llm_calls(client, app_id="worker")
    from apilens.client.middleware import _consumer_ctx

    token = _consumer_ctx.set({"consumer_id": "u1", "consumer_name": "ada@example.com", "consumer_group": "Acme"})
    headers: dict = {}
    try:
        _propagation._on_publish(headers=headers)
    finally:
        _consumer_ctx.reset(token)
    assert json.loads(headers["apilens_attribution"]) == {"consumer_id": "u1"}

    class Task:
        name = "t"

        class request:
            apilens_attribution = json.dumps({"consumer_id": "u2", "method": "DELETE", "path": "/admin", "x": 1})

    _propagation._on_prerun(task_id="t2", task=Task)
    try:
        _call_llm()
    finally:
        _propagation._on_postrun(task_id="t2")
    record = client.llm_calls[-1]
    assert (record.attribution, record.consumer_id, record.method, record.path) == ("propagated", "u2", "", "")


def test_celery_header_not_written_while_capture_is_off():
    from apilens.client.llm import instrument_llm_calls

    instrument_llm_calls(Client(enabled=False), app_id="worker")
    headers: dict = {}
    with _context.propagated({"consumer_id": "u1"}):
        _propagation._on_publish(headers=headers)
    assert headers == {}


def test_overflow_rows_keep_their_unit_kind():
    from apilens.client.llm._context import Origin, _Buffer, _add_overflow
    from apilens.client.models import LlmCallRecord
    from datetime import datetime, timezone

    buf = _Buffer()
    now = datetime.now(tz=timezone.utc)
    chat = LlmCallRecord(timestamp=now, environment="", provider="anthropic", request_model="m", input_tokens=5)
    search = LlmCallRecord(timestamp=now, environment="", provider="anthropic", request_model="m", input_tokens=5,
                           units=2, unit_kind="web_search_call")
    for record in (chat, search):
        _add_overflow(buf, record, Origin())
    rows = [entry[0] for entry in buf.overflow.values()]
    assert all((r.units > 0) == bool(r.unit_kind) for r in rows) and len(rows) == 2


def test_overflow_row_drops_a_partial_gateway_cost():
    from datetime import datetime, timezone

    from apilens.client.llm._context import Origin, _add_overflow, _Buffer
    from apilens.client.models import LlmCallRecord

    buf = _Buffer()
    now = datetime.now(tz=timezone.utc)
    mk = lambda cost: LlmCallRecord(timestamp=now, environment="", provider="openrouter", request_model="m",
                                    input_tokens=5, provider_cost_usd=cost)
    for cost in (0.01, None, 0.02):
        _add_overflow(buf, mk(cost), Origin())
    [(row, _origin)] = buf.overflow.values()
    assert row.provider_cost_usd is None and row.input_tokens == 15


# ── Bedrock golden cases (test/fixtures/llm/cases.json "bedrock_cases"), parsed by botocore ──

BEDROCK_CASES = json.loads((Path(__file__).resolve().parents[3] / "test" / "fixtures" / "llm" / "cases.json").read_text())["bedrock_cases"]


def _eventstream(frames: list) -> bytes:
    """The frames as an application/vnd.amazon.eventstream body (string headers only)."""
    import binascii
    import struct

    out = b""
    for f in frames:
        headers = b""
        for name, value in f["headers"].items():
            n, v = name.encode(), str(value).encode()
            headers += struct.pack(">B", len(n)) + n + b"\x07" + struct.pack(">H", len(v)) + v
        payload = json.dumps(f["payload"]).encode()
        total = 12 + len(headers) + len(payload) + 4
        prelude = struct.pack(">II", total, len(headers))
        prelude += struct.pack(">I", binascii.crc32(prelude) & 0xFFFFFFFF)
        msg = prelude + headers + payload
        out += msg + struct.pack(">I", binascii.crc32(msg) & 0xFFFFFFFF)
    return out


@pytest.mark.parametrize("case", BEDROCK_CASES, ids=[c["name"] for c in BEDROCK_CASES])
def test_bedrock_golden_cases(case):
    boto3 = pytest.importorskip("boto3")
    from botocore.awsrequest import AWSResponse
    from botocore.exceptions import ClientError
    from test_llm_calls import _check

    from apilens.client.llm import instrument_llm_calls

    client = Client()
    instrument_llm_calls(client, app_id="svc")
    bedrock = boto3.client("bedrock-runtime", region_name="us-east-1", aws_access_key_id="x", aws_secret_access_key="y")
    stream = "eventstream" in case
    body = _eventstream(case["eventstream"]) if stream else json.dumps(case["body"]).encode()

    class Raw:
        def __init__(self, data: bytes) -> None:
            self._data = data

        def stream(self, *a, **k):
            yield self._data

        def read(self, *a, **k):
            data, self._data = self._data, b""
            return data

        def close(self) -> None:
            self._data = b""

    def send(request, **_):
        headers = {"content-type": case["content_type"], **case.get("response_headers", {})}
        return AWSResponse(request.url, case["status"], headers, Raw(body))

    bedrock.meta.events.register("before-send.bedrock-runtime.*", send)
    model = case["path"].split("/model/")[1].split("/")[0].replace("%3A", ":")
    if stream:
        response = bedrock.converse_stream(modelId=model, messages=case["request"]["messages"])
        events = iter(response["stream"])
        for _ in case["eventstream"]:
            next(events)
        if case.get("abort"):
            response["stream"].close()
    else:
        with pytest.raises(ClientError):
            bedrock.converse(modelId=model, messages=case["request"]["messages"])
    assert len(client.llm_calls) == 1
    record = client.llm_calls[0]
    expect = dict(case["expect"])
    usage = expect.pop("usage_includes", None)
    _check(record, expect)
    for bucket, want in (usage or {}).items():
        assert getattr(record, f"{bucket}_tokens") == want, (bucket, record)


def test_bedrock_error_codes_are_cut_to_their_name():
    from apilens.client.llm._bedrock import _error_code

    assert _error_code("com.amazon.coral.availability#ThrottlingException:http://internal.amazon.com/coral/") == "ThrottlingException"
    assert _error_code("ValidationException") == "ValidationException"
    assert _error_code("Malformed input: the prompt quoted here") == ""
    assert _error_code(None) == ""


def test_bedrock_input_estimate_counts_text_only():
    from apilens.client.llm import _bedrock

    image = {"image": {"format": "png", "source": {"bytes": b"\x89PNG" * 250_000}}}
    params = {
        "modelId": "amazon.nova-lite-v1:0",
        "system": [{"text": "be brief"}],
        "messages": [{"role": "user", "content": [{"text": "describe this"}, image]}],
    }
    call = _bedrock._begin("ConverseStream", params)
    # Only the text parts, never the image's megabyte.
    assert call is not None and call.request.prompt_chars == len("be brief") + len("describe this")
    # A structure that cannot be walked still starts the call.
    loop: list = []
    loop.append(loop)
    assert _bedrock._begin("Converse", {"modelId": "m", "messages": loop}) is not None

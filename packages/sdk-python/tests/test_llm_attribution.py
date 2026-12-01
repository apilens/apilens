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

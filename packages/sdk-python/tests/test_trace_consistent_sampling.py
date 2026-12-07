"""Span weights and trace-consistent sampling (ADR 0018).

The detail decision comes from the trace id, the trace's rate travels in
``tracestate`` (``apilens=r:<rate>``), the outgoing ``traceparent`` flag is
truthful, and every span carries the ``sample_rate`` its request was kept at.
The remote policy can also turn slow keeping off and raise the slow floor.
"""

from __future__ import annotations

import asyncio
import io
import json
import random
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

import apilens
from apilens.client import db_spans, deps, spans
from apilens.client._policy import ALLOW_ALL, DISABLED, Policy, parse_policy
from apilens.client._sampling import (
    DetailSampler,
    RequestSampler,
    ResponseSampler,
    build_tracestate,
    format_rate,
    parse_tracestate_rate,
    trace_sampled,
)
from apilens.client.deps import SlowTracker
from apilens.client.middleware import ApiLensASGIMiddleware, ApiLensWSGIMiddleware
from apilens.client.models import SpanRecord
from apilens.client.trace import current_traceparent, current_tracestate

httpx = pytest.importorskip("httpx")

FIXTURE = Path(__file__).parents[3] / "test" / "fixtures" / "sampling" / "decisions.json"
CASES = json.loads(FIXTURE.read_text())

# R is the last 13 hex digits: LOW is kept at any rate above 2**-52, HIGH at
# no rate below 1, MID (R = 2**51) only at a rate above 0.5.
LOW = "a" * 19 + "0" * 12 + "1"
MID = "a" * 19 + "8" + "0" * 12
HIGH = "a" * 19 + "f" * 13


def _parent(trace_id: str, flag: str = "01") -> str:
    return f"00-{trace_id}-{'b' * 16}-{flag}"


# ── The shared fixture ──────────────────────────────────────────────────────


def test_fixture_is_not_empty():
    assert len(CASES["decisions"]) > 100
    assert CASES["tracestate"]["parse"] and CASES["tracestate"]["build"]


@pytest.mark.parametrize("case", CASES["decisions"], ids=lambda c: f"{c['trace_id'][-13:]}@{c['rate']}")
def test_fixture_decisions(case):
    assert trace_sampled(case["trace_id"], case["rate"]) is case["keep"]


@pytest.mark.parametrize("case", CASES["tracestate"]["parse"], ids=lambda c: repr(c["header"]))
def test_fixture_tracestate_parse(case):
    assert parse_tracestate_rate(case["header"]) == case["rate"]


@pytest.mark.parametrize("case", CASES["tracestate"]["build"], ids=lambda c: c["header"])
def test_fixture_tracestate_build(case):
    assert build_tracestate(case["rate"], case.get("existing", "")) == case["header"]


def test_trace_sampled_edges():
    assert trace_sampled(HIGH, 1.0) and trace_sampled("", 1.0)
    assert not trace_sampled(LOW, 0.0) and not trace_sampled(LOW, float("nan"))
    assert trace_sampled(LOW, 1e-9) and not trace_sampled(HIGH, 0.999999)
    assert not trace_sampled(MID, 0.5) and trace_sampled(MID, 0.51)
    assert not trace_sampled("not-hex", 0.5)  # an unusable id is kept only at 1


def test_format_rate_never_uses_exponent():
    assert format_rate(1e-7) == "0"
    assert format_rate(0.000001) == "0.000001"
    assert format_rate(1) == "1" and format_rate(0.5) == "0.5"


# ── Samplers ────────────────────────────────────────────────────────────────


class _Exploding:
    def random(self):
        raise AssertionError("no random draw may decide a request that has a trace id")


def test_samplers_decide_by_trace_id_without_drawing():
    sampler = DetailSampler(0.3, rng=_Exploding())
    for _ in range(200):
        trace_id = f"{random.getrandbits(128):032x}"
        assert sampler.decide(None, 1.0, trace_id) is trace_sampled(trace_id, 0.3)
    assert sampler.decide_with_rate(None, 0.1, LOW) == (True, 0.1)  # the cap narrows
    assert sampler.decide_with_rate(None, 1.0, MID, 0.9) == (True, 0.9)  # the caller's rate replaces ours
    assert sampler.decide_with_rate(None, 0.25, MID, 0.9) == (False, 0.25)


def test_request_callback_verdicts_and_their_rates():
    def info():
        return None

    keep = RequestSampler(0.0, lambda _i: True, rng=_Exploding())
    assert keep.decide_with_rate(info, 1.0, HIGH) == (True, 1.0)
    # The keep is decided again at the remote cap, by the trace id.
    assert keep.decide_with_rate(info, 0.25, LOW) == (True, 0.25)
    assert keep.decide_with_rate(info, 0.25, MID) == (False, 0.25)
    drop = RequestSampler(1.0, lambda _i: False, rng=_Exploding())
    assert drop.decide_with_rate(info, 1.0, LOW) == (False, 1.0)
    number = RequestSampler(1.0, lambda _i: 0.6, rng=_Exploding())
    assert number.decide_with_rate(info, 1.0, MID) == (True, 0.6)
    assert number.decide_with_rate(info, 0.4, MID) == (False, 0.4)
    defer = RequestSampler(0.6, lambda _i: None, rng=_Exploding())
    assert defer.decide_with_rate(info, 1.0, MID) == (True, 0.6)


def test_response_callback_number_is_decided_by_trace_id():
    def info():
        return None

    sampler = ResponseSampler(lambda _i: 0.6, rng=_Exploding())
    assert sampler.decide_with_rate(True, info, MID, 1.0) == (True, 0.6)
    assert sampler.decide_with_rate(True, info, HIGH, 1.0) == (False, 0.6)
    assert sampler.decide_with_rate(True, info, MID, 0.55) == (True, 0.55)
    assert sampler.decide_with_rate(False, info, LOW, 0.5)[0] is False  # never un-drops
    assert ResponseSampler(lambda _i: True).decide_with_rate(True, info, HIGH, 0.2) == (True, 0.2)
    assert ResponseSampler(lambda _i: False).decide_with_rate(True, info, LOW, 0.2)[0] is False


# ── Requests through the three middlewares ──────────────────────────────────


class Client:
    def __init__(self, policy: Policy = ALLOW_ALL, **config) -> None:
        self.config = SimpleNamespace(project_slug="", environment="test", **config)
        self.current = policy
        self.records: list[dict] = []
        self.spans: list[SpanRecord] = []
        self.logs: list = []
        self.llm_calls: list = []

    def policy(self, app_id: str = "") -> Policy:
        return self.current

    def capture(self, **kwargs) -> None:
        self.records.append(kwargs)

    def capture_span(self, record) -> None:
        self.spans.append(record)

    def capture_log(self, record) -> None:
        self.logs.append(record)

    def capture_llm_call(self, record) -> None:
        self.llm_calls.append(record)


@pytest.fixture(autouse=True)
def _reset(monkeypatch):
    for name in ("APILENS_SAMPLE_RATE", "APILENS_CONTINUE_TRACE_SAMPLING", "APILENS_CAPTURE_SPANS"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(spans, "_recorder", None)
    monkeypatch.setattr(deps, "slow_tracker", SlowTracker())
    monkeypatch.setattr(spans, "slow_tracker", deps.slow_tracker)
    yield
    db_spans.set_db_spans_enabled(False)
    deps.set_dependencies_enabled(True)
    spans._recorder = None


def outbound(headers: dict | None = None) -> dict:
    """A real outbound httpx call through the SDK's patch; the headers the
    downstream service received."""
    seen: dict = {}

    def downstream(request):
        seen.update(request.headers)
        return httpx.Response(200)

    with httpx.Client(transport=httpx.MockTransport(downstream)) as http:
        http.get("https://downstream.example.com/x", headers=headers or {})
    return seen


def _wsgi(client, handler, headers, status, options):
    def app(environ, start_response):
        handler()
        start_response(f"{status} X", [("Content-Type", "application/json")])
        return [b"{}"]

    mw = ApiLensWSGIMiddleware(app, client, app_id="orders", capture_logs="off", **options)
    environ = {
        "REQUEST_METHOD": "GET",
        "PATH_INFO": "/orders/7",
        "QUERY_STRING": "",
        "SERVER_NAME": "example.com",
        "SERVER_PORT": "80",
        "HTTP_HOST": "example.com",
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(b""),
    }
    for name, value in headers.items():
        environ["HTTP_" + name.upper()] = value
    b"".join(mw(environ, lambda status, headers, exc_info=None: None))


def _asgi(client, handler, headers, status, options):
    async def app(scope, receive, send):
        handler()
        await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": b"{}"})

    mw = ApiLensASGIMiddleware(app, client, app_id="orders", capture_logs="off", **options)
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/orders/7",
        "query_string": b"",
        "headers": [(k.encode(), v.encode()) for k, v in headers.items()],
        "client": ("203.0.113.42", 50000),
    }

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        pass

    asyncio.run(mw(scope, receive, send))


urlpatterns: list = []
_DJANGO_OPTIONS = ("sample_rate", "sample_on_request", "sample_on_response", "continue_trace_sampling")


def _django(client, handler, headers, status, options, monkeypatch):
    django = pytest.importorskip("django")
    from django.conf import settings
    from django.http import HttpResponse
    from django.test import RequestFactory

    if not settings.configured:
        settings.configure(
            DEBUG=False,
            ALLOWED_HOSTS=["*"],
            ROOT_URLCONF=__name__,
            APILENS_API_KEY="apilens_test",
            APILENS_APP_ID="orders-api",
        )
        django.setup()

    import apilens.django as apilens_django

    monkeypatch.setattr(apilens_django, "_client_singleton", client)
    for name in _DJANGO_OPTIONS:  # each request starts from the defaults
        monkeypatch.delattr(settings, "APILENS_" + name.upper(), raising=False)
    for name, value in options.items():
        monkeypatch.setattr(settings, "APILENS_" + name.upper(), value, raising=False)

    def view(request):
        handler()
        return HttpResponse("{}", status=status, content_type="application/json")

    mw = apilens_django.ApiLensDjangoMiddleware(view)
    mw(RequestFactory().get("/orders/7", **{"HTTP_" + k.upper(): v for k, v in headers.items()}))


@pytest.fixture(params=["asgi", "wsgi", "django"])
def drive(request, monkeypatch):
    """``drive(client, handler=None, trace_id=None, tracestate=None, status=200,
    **options)`` runs one request and returns its record."""
    kind = request.param

    def run(client, handler=None, *, trace_id=None, flag="01", tracestate=None, status=200, **options):
        assert set(options) <= set(_DJANGO_OPTIONS)
        headers = {}
        if trace_id:
            headers["traceparent"] = _parent(trace_id, flag)
        if tracestate is not None:
            headers["tracestate"] = tracestate
        handler = handler or (lambda: None)
        if kind == "django":
            _django(client, handler, headers, status, options, monkeypatch)
        elif kind == "asgi":
            _asgi(client, handler, headers, status, options)
        else:
            _wsgi(client, handler, headers, status, options)
        return client.records[-1]

    return run


def test_same_trace_id_gets_the_same_decision(drive):
    client = Client()
    for trace_id, keep in ((LOW, True), (HIGH, False), (MID, False)):
        first = drive(client, trace_id=trace_id, sample_rate=0.3)
        second = drive(client, trace_id=trace_id, sample_rate=0.3)
        assert first["trace_id"] == second["trace_id"] == trace_id
        assert first["sampled"] is second["sampled"] is keep


def test_a_new_trace_is_decided_by_its_own_id(drive):
    client = Client()
    for _ in range(40):
        record = drive(client, sample_rate=0.5)
        assert record["sampled"] is trace_sampled(record["trace_id"], 0.5)
    assert {r["sampled"] for r in client.records} == {True, False}


def test_incoming_rate_overrides_the_local_rate_and_is_passed_on(drive):
    client = Client()
    seen: list = []

    def handler():
        seen.append((current_tracestate(), outbound()))

    # Locally everything is kept; the caller's 0.25 drops MID.
    record = drive(client, handler, trace_id=MID, tracestate="vendor=x, apilens=r:0.25", sample_rate=1.0)
    assert record["sampled"] is False
    # Locally nothing is kept; the caller's rate of 1 keeps it.
    record = drive(client, handler, trace_id=HIGH, tracestate="apilens=r:1", sample_rate=0.0)
    assert record["sampled"] is True

    (state, sent), (state_kept, sent_kept) = seen
    assert state == sent["tracestate"] == "apilens=r:0.25"
    assert sent["traceparent"].startswith(f"00-{MID}-") and sent["traceparent"].endswith("-00")
    assert state_kept == sent_kept["tracestate"] == "apilens=r:1"
    assert sent_kept["traceparent"].endswith("-01")


def test_unusable_incoming_rate_is_ignored(drive):
    client = Client()
    for tracestate in ("apilens=r:1.5", "apilens=r:abc", "vendor=apilens=r:0", ""):
        assert drive(client, trace_id=MID, tracestate=tracestate, sample_rate=1.0)["sampled"] is True
    # Without a traceparent there is no trace to continue: the member is not followed.
    assert drive(client, tracestate="apilens=r:0", sample_rate=1.0)["sampled"] is True


def test_continue_trace_sampling_off_uses_the_local_rate(drive):
    client = Client()
    seen: list = []

    def handler():
        seen.append(outbound())

    record = drive(
        client, handler, trace_id=MID, tracestate="apilens=r:0.25", sample_rate=1.0, continue_trace_sampling=False
    )
    assert record["sampled"] is True
    assert seen[0]["tracestate"] == "apilens=r:1"  # this service's rate is what travels on
    assert seen[0]["traceparent"].endswith("-01")


def test_remote_cap_narrows_the_incoming_rate_but_not_what_is_passed_on(drive):
    client = Client(Policy(sample_rate=0.25))
    seen: list = []

    def handler():
        seen.append(outbound())

    # The caller's 0.9 would keep MID; the remote cap of 0.25 drops it.
    record = drive(client, handler, trace_id=MID, tracestate="apilens=r:0.9", sample_rate=1.0)
    assert record["sampled"] is False
    assert seen[0]["tracestate"] == "apilens=r:0.9"
    # LOW is kept at the cap, and its spans say so.
    record = drive(client, handler, trace_id=LOW, tracestate="apilens=r:0.9", sample_rate=1.0)
    assert record["sampled"] is True
    assert client.spans and {s.sample_rate for s in client.spans} == {0.25}
    # The cap never raises the rate.
    client.current = Policy(sample_rate=1.0)
    assert drive(client, trace_id=MID, tracestate="apilens=r:0.25", sample_rate=1.0)["sampled"] is False


def test_outgoing_flag_is_00_for_a_dropped_request(drive):
    client = Client()
    seen: list = []

    def handler():
        seen.append((current_traceparent(), outbound()))

    assert drive(client, handler, trace_id=HIGH, sample_rate=0.5)["sampled"] is False
    assert drive(client, handler, trace_id=LOW, sample_rate=0.5)["sampled"] is True
    (own_dropped, sent_dropped), (own_kept, sent_kept) = seen
    assert own_dropped.endswith("-00") and sent_dropped["traceparent"].endswith("-00")
    assert own_kept.endswith("-01") and sent_kept["traceparent"].endswith("-01")
    # The rate still travels with a dropped request, so the callee drops it too.
    assert sent_dropped["tracestate"] == sent_kept["tracestate"] == "apilens=r:0.5"


def test_incoming_flag_is_not_used(drive):
    client = Client()
    # A caller's 00 does not drop a trace this service's rate keeps, and its
    # 01 does not keep one the rate drops.
    assert drive(client, trace_id=LOW, flag="00", sample_rate=0.5)["sampled"] is True
    assert drive(client, trace_id=HIGH, flag="01", sample_rate=0.5)["sampled"] is False


def test_outbound_tracestate_keeps_the_callers_other_members(drive):
    client = Client()
    seen: list = []

    def handler():
        seen.append(outbound({"tracestate": "vendor=x, apilens=r:0.9, other=y"}))
        seen.append(outbound({"traceparent": "00-" + "1" * 32 + "-" + "2" * 16 + "-01", "tracestate": "vendor=x"}))

    drive(client, handler, trace_id=LOW, sample_rate=0.5)
    assert seen[0]["tracestate"] == "apilens=r:0.5,vendor=x,other=y"
    # A traceparent the app set itself is left alone, with its tracestate.
    assert seen[1]["traceparent"].startswith("00-" + "1" * 32) and seen[1]["tracestate"] == "vendor=x"


# ── sample_rate on spans ────────────────────────────────────────────────────


def _rates(client) -> set:
    assert {s.kind for s in client.spans} == {"server", "http"}, "the root span and its child"
    return {s.sample_rate for s in client.spans}


def test_spans_carry_the_rate_the_trace_was_decided_at(drive):
    client = Client()
    drive(client, outbound, trace_id=LOW, sample_rate=0.5)
    assert _rates(client) == {0.5}
    assert all(s.to_wire()["sample_rate"] == 0.5 for s in client.spans)


def test_sample_rate_is_not_sent_when_it_is_1(drive):
    client = Client()
    drive(client, outbound, trace_id=LOW, sample_rate=1.0)
    assert _rates(client) == {1.0}
    assert all("sample_rate" not in s.to_wire() for s in client.spans)


def test_spans_follow_the_incoming_rate(drive):
    client = Client()
    drive(client, outbound, trace_id=LOW, tracestate="apilens=r:0.1", sample_rate=1.0)
    assert _rates(client) == {0.1}


@pytest.mark.parametrize("trace_id", [LOW, HIGH], ids=["sampled", "sampled-out"])
def test_failed_request_spans_have_rate_1(drive, trace_id):
    client = Client()
    record = drive(client, outbound, trace_id=trace_id, sample_rate=0.5, status=500)
    assert record["sampled"] is True
    assert _rates(client) == {1.0}
    assert all("sample_rate" not in s.to_wire() for s in client.spans)


@pytest.mark.parametrize("trace_id", [LOW, HIGH], ids=["sampled", "sampled-out"])
def test_slow_request_spans_have_rate_1_when_slow_traces_are_kept(drive, monkeypatch, trace_id):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)  # every request is slow
    client = Client()
    drive(client, outbound, trace_id=trace_id, sample_rate=0.5)
    assert _rates(client) == {1.0}


def test_slow_request_keeps_its_rate_when_slow_traces_are_not_kept(drive, monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = Client(keep_slow_traces=False)
    drive(client, outbound, trace_id=LOW, sample_rate=0.5)
    assert _rates(client) == {0.5}
    client.spans.clear()
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5)
    assert client.spans == []


def test_callback_verdict_gives_rate_1(drive):
    client = Client()
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5, sample_on_request=lambda info: True)
    assert _rates(client) == {1.0}
    client.spans.clear()
    drive(client, outbound, trace_id=LOW, sample_rate=0.5, sample_on_response=lambda info: True)
    assert _rates(client) == {0.5}  # the response callback confirmed a keep made at 0.5
    client.spans.clear()
    drive(client, outbound, trace_id=LOW, sample_rate=0.5, sample_on_request=lambda info: False)
    assert client.spans == []


def test_callback_probability_is_the_rate(drive):
    client = Client()
    record = drive(client, outbound, trace_id=MID, sample_rate=1.0, sample_on_request=lambda info: 0.6)
    assert record["sampled"] is True and _rates(client) == {0.6}
    assert drive(client, trace_id=MID, sample_rate=1.0, sample_on_request=lambda info: 0.4)["sampled"] is False
    client.spans.clear()
    record = drive(client, outbound, trace_id=MID, sample_rate=1.0, sample_on_response=lambda info: 0.6)
    assert record["sampled"] is True and _rates(client) == {0.6}
    assert drive(client, trace_id=HIGH, sample_rate=1.0, sample_on_response=lambda info: 0.6)["sampled"] is False


def test_span_record_wire_field():
    def span(**fields):
        return SpanRecord(
            timestamp=datetime(2026, 1, 1, tzinfo=timezone.utc), trace_id=LOW, span_id="c" * 16, parent_span_id="", name="x",
            kind="server", environment="test", **fields,
        )

    assert "sample_rate" not in span().to_wire()
    assert span(sample_rate=0.25).to_wire()["sample_rate"] == 0.25


# ── Jobs ────────────────────────────────────────────────────────────────────


def test_job_spans_are_always_kept_and_send_the_local_rate():
    client = Client()
    spans.configure_spans(client, app_id="worker", instrument_db=False, sample_rate=0.2)
    with apilens.job("nightly"):
        own, sent = current_traceparent(), outbound()
    assert own.endswith("-01") and sent["traceparent"].endswith("-01")
    assert sent["tracestate"] == "apilens=r:0.2"
    assert {s.kind for s in client.spans} == {"job", "http"}
    assert all(s.sample_rate == 1.0 and "sample_rate" not in s.to_wire() for s in client.spans)


def test_no_tracestate_outside_a_request():
    assert current_tracestate() == "" and current_tracestate("vendor=x") == "vendor=x"
    assert "tracestate" not in outbound() and "traceparent" not in outbound()


# ── Remote slow settings ────────────────────────────────────────────────────


def test_policy_parses_slow_settings():
    assert (ALLOW_ALL.keep_slow_traces, ALLOW_ALL.slow_trace_ms) == (True, None)
    assert DISABLED.keep_slow_traces is False
    policy = parse_policy({"keep_slow_traces": False, "slow_trace_ms": 5000})
    assert (policy.keep_slow_traces, policy.slow_trace_ms) == (False, 5000)
    assert policy.to_dict()["keep_slow_traces"] is False and policy.to_dict()["slow_trace_ms"] == 5000
    assert parse_policy({"slow_trace_ms": None}) == ALLOW_ALL
    assert parse_policy({"slow_trace_ms": 1000}).slow_trace_ms == 1000
    assert parse_policy({"slow_trace_ms": 600000}).slow_trace_ms == 600000


@pytest.mark.parametrize("value", [999, 600001, -1, 0, "5000", True, 1500.5, float("nan"), float("inf"), [], {}])
def test_malformed_slow_trace_ms_narrows_nothing(value):
    assert parse_policy({"slow_trace_ms": value}).slow_trace_ms is None


@pytest.mark.parametrize("value", [True, None, "false", 0, "no", []])
def test_only_an_explicit_false_turns_slow_keeping_off(value):
    assert parse_policy({"keep_slow_traces": value}).keep_slow_traces is True


def test_slow_tracker_floor_can_only_be_raised():
    tracker = SlowTracker()
    assert tracker.observe("GET", "/a", 1500.0) is True
    assert tracker.observe("GET", "/b", 1500.0, 2000) is False
    assert tracker.observe("GET", "/c", 2500.0, 2000) is True
    assert tracker.observe("GET", "/d", 900.0, 500) is False  # never below the 1 s floor
    assert tracker.observe("GET", "/e", 1500.0, 500) is True
    assert tracker.observe("GET", "/f", 1500.0, None) is True


def test_remote_policy_turns_slow_keeping_off(drive, monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = Client()
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5)
    assert client.spans  # kept because it was slow
    client.spans.clear()
    client.current = Policy(keep_slow_traces=False)
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5)
    assert client.spans == []
    # Off remotely, a sampled slow request keeps the rate it was decided at.
    drive(client, outbound, trace_id=LOW, sample_rate=0.5)
    assert _rates(client) == {0.5}


def test_remote_policy_cannot_turn_slow_keeping_on(drive, monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = Client(Policy(keep_slow_traces=True), keep_slow_traces=False)
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5)
    assert client.spans == []


def test_remote_slow_trace_ms_raises_the_floor(drive, monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = Client(Policy(slow_trace_ms=60000))
    drive(client, outbound, trace_id=HIGH, sample_rate=0.5)
    assert client.spans == []  # a fast request is not slow against a 60 s floor
    drive(client, outbound, trace_id=LOW, sample_rate=0.5)
    assert _rates(client) == {0.5}

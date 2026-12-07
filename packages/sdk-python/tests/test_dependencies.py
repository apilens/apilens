"""Dependency summary, span attribution and slow-request span keeping (ADR 0012)."""

import io
import json
import time
from pathlib import Path

import pytest

from apilens.client import db_spans, deps, spans
from apilens.client.deps import MAX_DEP_GROUPS, DepSummary, SlowTracker
from apilens.client.middleware import ApiLensWSGIMiddleware, track_consumer
from apilens.client.models import RequestRecord, SpanRecord

from conftest import StubClient

GOLDEN = Path(__file__).parent / "data" / "deps_golden.json"
INGEST_GOLDEN = Path(__file__).parents[3] / "internal" / "ingest" / "testdata" / "deps_golden.json"


@pytest.fixture(autouse=True)
def reset(monkeypatch):
    monkeypatch.setattr(spans, "_recorder", None)
    monkeypatch.setattr(deps, "slow_tracker", SlowTracker())
    monkeypatch.setattr(spans, "slow_tracker", deps.slow_tracker)
    yield
    db_spans.set_db_spans_enabled(False)
    deps.set_dependencies_enabled(True)
    spans._recorder = None


def _query(statement="SELECT 1", system="postgresql", target="shop", error=None):
    db_spans.finish_db_span(db_spans.start_db_span(system, statement, target), error)


def _http(method="POST", url="https://api.stripe.com/v1/charges", status=200, dependency=True):
    spans._finish_http_span(
        method=method, url=url, trace_id=spans.current_trace_id(), span_id=spans.generate_span_id(),
        parent=spans.current_span_id(), started=time.perf_counter(), status_code=status, error=False,
        dependency=dependency,
    )


def _request(client, handler, path="/orders/7", status="200 OK", **options):
    """One WSGI request whose app runs ``handler``; returns the request record."""

    def app(environ, start_response):
        handler()
        start_response(status, [("Content-Type", "application/json")])
        return [b"{}"]

    options.setdefault("capture_logs", "off")
    mw = ApiLensWSGIMiddleware(app, client, app_id="orders", **options)
    environ = {
        "REQUEST_METHOD": "GET",
        "PATH_INFO": path,
        "QUERY_STRING": "",
        "SERVER_NAME": "example.com",
        "SERVER_PORT": "80",
        "HTTP_HOST": "example.com",
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(b""),
    }
    b"".join(mw(environ, lambda status, headers, exc_info=None: None))
    return client.records[-1]


def _groups(record):
    return {(d["kind"], d["system"], d["target"], d["operation"]): d for d in record["deps"] or []}


# ── Identity ────────────────────────────────────────────────────────────────


def test_golden_table_is_the_ingest_one():
    if not INGEST_GOLDEN.exists():
        pytest.skip("not in the monorepo")
    assert json.loads(GOLDEN.read_text()) == json.loads(INGEST_GOLDEN.read_text())


@pytest.mark.parametrize("case", json.loads(GOLDEN.read_text())["groups"], ids=lambda c: "|".join(c["in"]) or "empty")
def test_identity_matches_ingest(case):
    kind, system, target, operation = case["in"]
    summary = DepSummary()
    summary.add(kind, system, target, operation, 1.0, False)
    (group,) = summary.to_wire()
    assert [group["kind"], group["system"], group["target"], group["operation"]] == case["out"]


# ── Summary ─────────────────────────────────────────────────────────────────


def test_every_call_is_counted_when_the_request_is_sampled_out():
    client = StubClient()

    def handler():
        for _ in range(3):
            _query("SELECT * FROM orders WHERE id = 7")
        _query("INSERT INTO audit VALUES (1)", error=RuntimeError("boom"))
        _http()
        _http(status=503)
        _http("GET", "http://billing.internal:8080/pay?token=abc")

    record = _request(client, handler, sample_rate=0.0)

    assert record["sampled"] is False
    assert client.spans == []
    groups = _groups(record)
    assert set(groups) == {
        ("db", "postgresql", "shop", "SELECT"),
        ("db", "postgresql", "shop", "INSERT"),
        ("http", "http", "api.stripe.com", "POST"),
        ("http", "http", "billing.internal:8080", "GET"),
    }
    select = groups[("db", "postgresql", "shop", "SELECT")]
    assert (select["calls"], select["errors"]) == (3, 0)
    assert 0 <= select["max_ms"] <= select["total_ms"]
    assert groups[("db", "postgresql", "shop", "INSERT")]["errors"] == 1
    stripe = groups[("http", "http", "api.stripe.com", "POST")]
    assert (stripe["calls"], stripe["errors"]) == (2, 1)


def test_request_without_calls_sends_no_deps():
    record = _request(StubClient(), lambda: None)
    assert record["deps"] is None
    wire = RequestRecord(
        timestamp=spans.datetime.now(tz=spans.timezone.utc), environment="test", method="GET", path="/", status_code=200,
        response_time_ms=1.0,
    ).to_wire()
    assert "deps" not in wire


def test_llm_calls_are_not_dependencies():
    record = _request(StubClient(), lambda: _http(url="https://api.openai.com/v1/chat/completions", dependency=False))
    assert record["deps"] is None


def test_capture_dependencies_off():
    client = StubClient(capture_dependencies=False)
    record = _request(client, lambda: (_query(), _http()))
    assert record["deps"] is None
    assert {s.kind for s in client.spans} == {"db", "http", "server"}


def test_summary_folds_past_the_cap_and_keeps_totals():
    summary = DepSummary()
    for i in range(80):
        summary.add("db", "postgresql", f"tenant_{i}", "SELECT", float(i + 1), i % 10 == 0)
    for i in range(5):
        summary.add("http", "", f"svc-{i}.internal", "GET", 0.001, False)

    wire = summary.to_wire()

    assert len(wire) <= MAX_DEP_GROUPS
    by_kind = {}
    for group in wire:
        totals = by_kind.setdefault(group["kind"], [0, 0.0, 0])
        totals[0] += group["calls"]
        totals[1] += group["total_ms"]
        totals[2] += group["errors"]
    assert by_kind["db"] == [80, pytest.approx(sum(range(1, 81))), 8]
    assert by_kind["http"][0] == 5
    other = [g for g in wire if g["system"] == "other"]
    assert {g["kind"] for g in other} == {"db", "http"}
    # The largest groups keep their names.
    assert any(g["target"] == "tenant_79" for g in wire)


def test_summary_bounds_groups_while_the_request_runs(monkeypatch):
    monkeypatch.setattr(deps, "_MAX_LIVE_GROUPS", 3)
    summary = DepSummary()
    for i in range(10):
        summary.add("db", "postgresql", f"t{i}", "SELECT", 1.0, False)
    groups = {(g["system"], g["target"]): g["calls"] for g in summary.to_wire()}
    assert groups == {("postgresql", "t0"): 1, ("postgresql", "t1"): 1, ("postgresql", "t2"): 1, ("other", ""): 7}


# ── Span attribution ────────────────────────────────────────────────────────


def test_spans_carry_the_request_endpoint_and_consumer():
    client = StubClient()

    def handler():
        track_consumer(identifier="acme", group="enterprise")
        _query()
        _http()

    _request(client, handler, route_resolver=lambda environ: "/orders/{id}")

    assert {s.kind for s in client.spans} == {"db", "http", "server"}
    for span in client.spans:
        wire = span.to_wire()
        assert wire["attribution"] == "request"
        assert (wire["root_method"], wire["root_path"]) == ("GET", "/orders/{id}")
        assert (wire["consumer_id"], wire["consumer_group"]) == ("acme", "enterprise")
    db = next(s for s in client.spans if s.kind == "db")
    assert db.attributes["db.name"] == "shop"


def test_span_without_a_request_sends_no_attribution():
    wire = SpanRecord(
        timestamp=spans.datetime.now(tz=spans.timezone.utc), environment="test", trace_id="a" * 32, span_id="b" * 16,
        name="job",
    ).to_wire()
    assert "attribution" not in wire and "root_path" not in wire


# ── Slow requests keep their spans ──────────────────────────────────────────


def test_slow_tracker_uses_twice_the_recent_p95_over_the_floor():
    tracker = SlowTracker()
    # No history: only the 1 s floor decides.
    assert tracker.observe("GET", "/a", 900.0) is False
    assert tracker.observe("GET", "/b", 1500.0) is True
    # An endpoint that always takes ~2 s: 3 s is normal for it, 5 s is not.
    for _ in range(30):
        tracker.observe("GET", "/slow", 2000.0)
    assert tracker.observe("GET", "/slow", 3000.0) is False
    assert tracker.observe("GET", "/slow", 5000.0) is True
    # A fast endpoint is never slow below the floor, however fast it usually is.
    for _ in range(30):
        tracker.observe("GET", "/fast", 5.0)
    assert tracker.observe("GET", "/fast", 500.0) is False
    assert tracker.observe("GET", "/fast", 1200.0) is True


def test_slow_tracker_bounds_endpoints(monkeypatch):
    monkeypatch.setattr(deps, "_SLOW_MAX_ENDPOINTS", 2)
    tracker = SlowTracker()
    for path in ("/a", "/b", "/c", "/d"):
        tracker.observe("GET", path, 1.0)
    assert len(tracker._recent) == 2
    assert tracker.observe("GET", "/z", 1001.0) is True


def test_slow_sampled_out_request_keeps_its_spans(monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = StubClient()
    record = _request(client, lambda: (_query(), _http()), sample_rate=0.0)

    # Spans only: the record stays sampled out, so no headers or bodies.
    assert record["sampled"] is False
    assert record["request_headers"] == ""
    assert sorted(s.kind for s in client.spans) == ["db", "http", "server"]
    assert all(s.root_path == record["path"] for s in client.spans)


def test_fast_sampled_out_request_drops_its_spans():
    client = StubClient()
    _request(client, lambda: (_query(), _http()), sample_rate=0.0)
    assert client.spans == []


def test_keep_slow_traces_off(monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = StubClient(keep_slow_traces=False)
    record = _request(client, lambda: _query(), sample_rate=0.0)
    assert client.spans == []
    assert record["deps"]


def test_slow_does_not_override_sample_on_response(monkeypatch):
    monkeypatch.setattr(deps, "SLOW_FLOOR_MS", 0.0)
    client = StubClient()
    record = _request(client, lambda: _query(), sample_on_response=lambda info: False)
    assert record["sampled"] is False
    assert client.spans == []
    assert record["deps"]

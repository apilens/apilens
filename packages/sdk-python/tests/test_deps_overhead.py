"""Overhead of the dependency summary (ADR 0012, plan P2.7): 2,000 calls in one request.

A request that makes 2,000 database and HTTP calls (a bad N+1, a batch job
behind an endpoint) must still get an exact summary, at most
``MAX_DEP_GROUPS`` groups, for a cost nobody can measure next to the calls
themselves.

The time bounds are deliberately loose so they cannot flake on a busy CI
runner. Measured on a laptop (CPython 3.10, three runs): 2.2 to 2.8 ms for
2,000 ``DepSummary.add`` calls plus ``to_wire``, and 20 to 22 ms for a whole
request that makes 2,000 calls through the real database and HTTP hooks with
its detail sampled out (90 ms for the first such request of a process, which
also installs the hooks). The bounds below are about 180x and 90x those, and
22x the first-request figure.
"""

from __future__ import annotations

import io
import time
from collections import defaultdict

import pytest

from apilens.client import db_spans, deps, spans
from apilens.client.deps import MAX_DEP_GROUPS, DepSummary, SlowTracker
from apilens.client.middleware import ApiLensWSGIMiddleware

from conftest import StubClient

CALLS = 2000
# Seconds. See the module docstring for the measured numbers.
AGGREGATION_BOUND_S = 0.5
REQUEST_BOUND_S = 2.0

_VERBS = ("SELECT", "INSERT", "UPDATE", "DELETE")
_METHODS = ("GET", "POST", "PUT")


def _few_groups() -> list[tuple[str, str, str, str]]:
    """36 dependencies: 6 databases x 4 verbs, 4 hosts x 3 methods."""
    groups = [("db", "postgresql", f"shop_{d}", verb) for d in range(6) for verb in _VERBS]
    groups += [("http", "http", f"svc-{h}.internal", method) for h in range(4) for method in _METHODS]
    return groups


def _many_groups() -> list[tuple[str, str, str, str]]:
    """120 dependencies, more than a request may send: 90 tenant databases, 30 hosts."""
    groups = [("db", "postgresql", f"tenant_{t}", "SELECT") for t in range(90)]
    groups += [("http", "http", f"svc-{h}.internal", "GET") for h in range(30)]
    return groups


def _calls(groups: list[tuple[str, str, str, str]]) -> list[tuple[tuple[str, str, str, str], float, bool]]:
    """2,000 calls spread over ``groups``. Durations are multiples of 0.25 ms,
    so every sum is exact in floating point and the totals can be compared
    with ``==``."""
    return [(groups[i % len(groups)], (i % 7 + 1) * 0.25, i % 50 == 0) for i in range(CALLS)]


def _expected(calls) -> dict[tuple[str, str, str, str], list]:
    want: dict[tuple[str, str, str, str], list] = defaultdict(lambda: [0, 0.0, 0.0, 0])
    for key, ms, error in calls:
        group = want[key]
        group[0] += 1
        group[1] += ms
        group[2] = max(group[2], ms)
        group[3] += int(error)
    return want


def _aggregate(calls) -> tuple[list[dict[str, object]], float]:
    """Feed ``calls`` to one request's summary; the wire groups and the seconds it took."""
    summary = DepSummary()
    started = time.perf_counter()
    for (kind, system, target, operation), ms, error in calls:
        summary.add(kind, system, target, operation, ms, error)
    wire = summary.to_wire()
    return wire, time.perf_counter() - started


def _by_kind(wire) -> dict[str, list]:
    totals: dict[str, list] = defaultdict(lambda: [0, 0.0, 0.0, 0])
    for group in wire:
        kind = totals[group["kind"]]
        kind[0] += group["calls"]
        kind[1] += group["total_ms"]
        kind[2] = max(kind[2], group["max_ms"])
        kind[3] += group["errors"]
    return dict(totals)


def _expected_by_kind(calls) -> dict[str, list]:
    totals: dict[str, list] = defaultdict(lambda: [0, 0.0, 0.0, 0])
    for (kind, _system, _target, _operation), ms, error in calls:
        group = totals[kind]
        group[0] += 1
        group[1] += ms
        group[2] = max(group[2], ms)
        group[3] += int(error)
    return dict(totals)


def test_2000_calls_in_a_few_dozen_groups_are_exact_and_cheap():
    calls = _calls(_few_groups())

    wire, seconds = _aggregate(calls)

    want = _expected(calls)
    assert len(wire) == len(want) == 36
    got = {(g["kind"], g["system"], g["target"], g["operation"]): [g["calls"], g["total_ms"], g["max_ms"], g["errors"]] for g in wire}
    assert got == dict(want)
    assert sum(g["calls"] for g in wire) == CALLS
    assert sum(g["errors"] for g in wire) == CALLS // 50
    assert seconds < AGGREGATION_BOUND_S, f"2,000 calls took {seconds * 1000:.1f} ms to summarise"


def test_2000_calls_in_more_groups_than_the_cap_fold_and_stay_exact():
    calls = _calls(_many_groups())

    wire, seconds = _aggregate(calls)

    assert len(wire) <= MAX_DEP_GROUPS
    # Folding loses names, never calls, time or failures of a kind.
    assert _by_kind(wire) == _expected_by_kind(calls)
    assert sum(g["calls"] for g in wire) == CALLS
    folded = [g for g in wire if g["system"] == "other"]
    assert {g["kind"] for g in folded} <= {"db", "http"} and folded
    assert all(g["target"] == "" and g["operation"] == "" for g in folded)
    assert seconds < AGGREGATION_BOUND_S, f"2,000 calls took {seconds * 1000:.1f} ms to summarise and fold"


@pytest.fixture
def hooks(monkeypatch):
    monkeypatch.setattr(spans, "_recorder", None)
    monkeypatch.setattr(deps, "slow_tracker", SlowTracker())
    monkeypatch.setattr(spans, "slow_tracker", deps.slow_tracker)
    yield
    db_spans.set_db_spans_enabled(False)
    deps.set_dependencies_enabled(True)
    spans._recorder = None


def _request(client, handler, **options) -> tuple[dict, float]:
    """One WSGI request whose app runs ``handler``; its record and the seconds it took."""

    def app(environ, start_response):
        handler()
        start_response("200 OK", [("Content-Type", "application/json")])
        return [b"{}"]

    options.setdefault("capture_logs", "off")
    mw = ApiLensWSGIMiddleware(app, client, app_id="orders", **options)
    environ = {
        "REQUEST_METHOD": "GET",
        "PATH_INFO": "/reports/orders",
        "QUERY_STRING": "",
        "SERVER_NAME": "example.com",
        "SERVER_PORT": "80",
        "HTTP_HOST": "example.com",
        "wsgi.url_scheme": "http",
        "wsgi.input": io.BytesIO(b""),
    }
    started = time.perf_counter()
    b"".join(mw(environ, lambda status, headers, exc_info=None: None))
    return client.records[-1], time.perf_counter() - started


@pytest.mark.parametrize("groups", [_few_groups(), _many_groups()], ids=["36 groups", "120 groups"])
def test_one_request_making_2000_calls_through_the_hooks(hooks, groups):
    """The same load through the hooks an app's calls go through (statement
    obfuscation, span bookkeeping, the summary), with the request's detail
    sampled out: no span is sent, every call is counted."""
    calls = _calls(groups)
    client = StubClient()

    def handler():
        for (kind, system, target, operation), _ms, error in calls:
            if kind == "db":
                span = db_spans.start_db_span(system, f"{operation} /* a statement */ FROM orders WHERE id = 7", target)
                db_spans.finish_db_span(span, RuntimeError("boom") if error else None)
            else:
                spans._finish_http_span(
                    method=operation, url=f"https://{target}/v1/items/7?token=abc", trace_id=spans.current_trace_id(),
                    span_id=spans.generate_span_id(), parent=spans.current_span_id(), started=time.perf_counter(),
                    status_code=503 if error else 200, error=False,
                )

    record, seconds = _request(client, handler, sample_rate=0.0)

    assert record["sampled"] is False
    assert client.spans == []
    wire = record["deps"]
    assert len(wire) <= MAX_DEP_GROUPS
    want = _expected_by_kind(calls)
    got = _by_kind(wire)
    # Durations here are real clock time, so only the counts are known up front.
    assert {kind: (t[0], t[3]) for kind, t in got.items()} == {kind: (t[0], t[3]) for kind, t in want.items()}
    assert sum(g["calls"] for g in wire) == CALLS
    for group in wire:
        assert 0 <= group["max_ms"] <= group["total_ms"]
        # Never a statement, a path or a query string.
        assert group["operation"] in {"", *_VERBS, *_METHODS}
        assert "/" not in group["target"] and "?" not in group["target"]
    assert seconds < REQUEST_BOUND_S, f"a request making 2,000 calls took {seconds * 1000:.1f} ms in the SDK"

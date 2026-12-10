"""Background jobs as trace roots (plan P8.4): ``apilens.job`` and a Celery
task open a trace of their own, its root span and the spans under it are
stamped ``attribution="job"`` with the job's name, and no request record is
ever captured for it."""

from __future__ import annotations

import asyncio

import pytest
from conftest import StubClient

import apilens
from apilens.client import spans
from apilens.client import jobs
from apilens.client.trace import (
    begin_request_trace,
    current_span_id,
    current_trace_id,
    end_request_trace,
    generate_span_id,
)


@pytest.fixture
def client(monkeypatch):
    client = StubClient()
    monkeypatch.setattr(spans, "_recorder", None)
    spans.configure_spans(client, app_id="worker", instrument_http=False, instrument_db=False)
    yield client
    spans._recorder = None


def _child(name: str = "SELECT 1") -> None:
    spans.record_span(
        name=name, kind="db", trace_id=current_trace_id(), span_id=generate_span_id(),
        parent_span_id=current_span_id(), duration_ms=1.0,
    )


def _stamp(span) -> tuple:
    return (span.attribution, span.root_method, span.root_path, span.consumer_id, span.consumer_group)


def test_job_is_the_root_of_its_own_trace(client):
    assert current_trace_id() == ""
    with apilens.job("nightly_digest"):
        trace_id, root_id = current_trace_id(), current_span_id()
        assert trace_id and root_id
        _child()
        _child()
    assert current_trace_id() == ""

    first, second, root = client.spans  # children go out as they finish, the root last
    assert (root.kind, root.name, root.parent_span_id, root.span_id) == ("job", "nightly_digest", "", root_id)
    assert root.status == "ok" and root.app_id == "worker"
    assert root.attributes == {"apilens.job.name": "nightly_digest"}
    for span in client.spans:
        assert span.trace_id == trace_id
        assert _stamp(span) == ("job", "", "nightly_digest", "", "")
    assert first.parent_span_id == second.parent_span_id == root_id
    # A job never makes a request record.
    assert client.records == []


def test_job_decorator_sync_and_async(client):
    @apilens.job("embed_docs")
    def embed():
        _child()
        return 7

    @apilens.job("embed_async")
    async def embed_async():
        _child()
        return 8

    assert embed() == 7
    assert asyncio.run(embed_async()) == 8
    assert [(s.kind, s.root_path, s.attribution) for s in client.spans] == [
        ("db", "embed_docs", "job"), ("job", "embed_docs", "job"),
        ("db", "embed_async", "job"), ("job", "embed_async", "job"),
    ]
    # Two runs, two traces.
    assert client.spans[0].trace_id != client.spans[2].trace_id
    assert client.records == []


def test_failed_job_root_is_an_error(client):
    with pytest.raises(RuntimeError), apilens.job("import_orders"):
        _child()
        raise RuntimeError("boom")
    child, root = client.spans
    assert (root.kind, root.status, child.status) == ("job", "error", "ok")
    assert current_trace_id() == ""


def test_nested_job_belongs_to_the_outer_one(client):
    with apilens.job("outer"):
        trace_id = current_trace_id()
        with apilens.job("inner"):
            assert current_trace_id() == trace_id
            _child()
        assert current_trace_id() == trace_id
    assert [(s.kind, s.root_path) for s in client.spans] == [("db", "outer"), ("job", "outer")]


def test_job_inside_a_request_stays_in_the_request(client):
    trace_id, span_id, _parent, token = begin_request_trace(None)
    try:
        with apilens.job("recalculate"):
            assert (current_trace_id(), current_span_id()) == (trace_id, span_id)
            _child()
    finally:
        end_request_trace(token)
    # No job root, and the request's child span is not stamped as a job's.
    assert [(s.kind, s.attribution) for s in client.spans] == [("db", "")]


def test_job_without_spans_configured_changes_nothing(monkeypatch):
    monkeypatch.setattr(spans, "_recorder", None)
    with apilens.job("nightly_digest"):
        assert current_trace_id() == ""


class _Task:
    name = "tasks.summarise"

    class request:
        pass


def test_celery_task_is_a_job_root(client):
    jobs._on_prerun(task_id="t1", task=_Task)
    try:
        trace_id = current_trace_id()
        assert trace_id
        _child()
    finally:
        jobs._on_postrun(task_id="t1", state="SUCCESS")
    assert current_trace_id() == ""
    child, root = client.spans
    assert (root.kind, root.name, root.status, root.trace_id) == ("job", "tasks.summarise", "ok", trace_id)
    assert _stamp(child) == _stamp(root) == ("job", "", "tasks.summarise", "", "")
    assert client.records == []

    jobs._on_prerun(task_id="t2", task=_Task)
    jobs._on_postrun(task_id="t2", state="FAILURE")
    assert client.spans[-1].status == "error"
    assert not jobs._task_jobs


def test_celery_task_enqueued_by_a_request_links_back(client):
    class Task(_Task):
        class request:
            apilens_attribution = {"trace_id": "a" * 32, "consumer_id": "acme"}

    jobs._on_prerun(task_id="t3", task=Task)
    try:
        job_trace = current_trace_id()
        _child()
    finally:
        jobs._on_postrun(task_id="t3")
    root = client.spans[-1]
    assert root.kind == "job" and root.trace_id == job_trace != "a" * 32
    # Whatever else the task recorded is the job's too.
    assert all(_stamp(s) == ("job", "", "tasks.summarise", "", "") for s in client.spans)
    assert root.attributes["apilens.job.enqueued_by_trace"] == "a" * 32


def test_celery_publish_carries_the_request_trace(client):
    headers: dict = {}
    jobs._on_publish(headers=headers)
    assert headers == {}  # outside a request nothing is carried
    trace_id, _span, _parent, token = begin_request_trace(None)
    try:
        jobs._on_publish(headers=headers)
    finally:
        end_request_trace(token)
    assert headers == {jobs._HEADER: '{"trace_id": "%s"}' % trace_id}

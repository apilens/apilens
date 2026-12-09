"""Background jobs as trace roots.

A request has a root ``server`` span and its spans carry the request's
endpoint. Work that no request made (``apilens.job("nightly_digest")``, a
Celery task) gets the same shape: a root span of kind ``job`` named after the
job, with every span recorded under it stamped ``attribution="job"`` and the
job's name as ``root_path``. The trace is listed with the traces; no request
record is ever sent for it, so it is not in the request log or its metrics.

Inside a request the request stays the root: a job started there is part of
that request's trace. A job inside a job belongs to the outer one. A job's
child spans share the per-request cap (``MAX_SPANS_PER_REQUEST``). A job is
not sampled: its spans are always sent, with a ``sample_rate`` of 1.
"""

from __future__ import annotations

import contextvars
import functools
import inspect
import json
import threading
import time
from collections.abc import Callable
from typing import Any

from . import spans
from .trace import _live_trace, begin_request_trace, current_request_trace, end_request_trace, set_trace_sampling

JOB_KIND = "job"
MAX_JOB_NAME_CHARS = 256


class _Job:
    __slots__ = ("name", "trace_id", "span_id", "stamp", "attributes", "started", "trace_token", "stamp_token")

    name: str
    trace_id: str
    span_id: str
    stamp: dict[str, str]
    attributes: dict[str, str]
    started: float
    trace_token: contextvars.Token
    stamp_token: contextvars.Token


def job_stamp(name: str) -> dict[str, str]:
    """What a job's spans are stamped with."""
    return {
        "attribution": "job",
        "root_method": "",
        "root_path": name,
        "consumer_id": "",
        "consumer_group": "",
    }


def begin_job(name: str, *, enqueued_by: str = "") -> _Job | None:
    """Start a job trace; None when nothing was started (spans are off, the
    name is empty, or a request or another job is already the root here).

    ``enqueued_by`` is the trace id of the request that queued the job, kept
    on the root span as ``apilens.job.enqueued_by_trace``."""
    name = (name or "").strip()[:MAX_JOB_NAME_CHARS]
    if not name or spans._recorder is None or _live_trace() is not None:
        return None
    job = _Job()
    job.name = name
    job.stamp = job_stamp(name)
    job.attributes = {"apilens.job.name": name}
    if enqueued_by:
        job.attributes["apilens.job.enqueued_by_trace"] = enqueued_by[:64]
    job.started = time.perf_counter()
    job.trace_id, job.span_id, _parent, job.trace_token = begin_request_trace(None)
    # A job's spans are always kept (nothing samples it), so its outbound
    # calls say ``01``; the services it calls sample at this service's rate.
    set_trace_sampling(True, getattr(spans._recorder, "sample_rate", None))
    job.stamp_token = spans.stamp_child_spans(job.stamp)
    return job


def end_job(job: _Job | None, *, failed: bool = False) -> None:
    """Record the job's root span and close its trace."""
    if job is None:
        return
    try:
        spans.record_span(
            name=job.name,
            kind=JOB_KIND,
            trace_id=job.trace_id,
            span_id=job.span_id,
            parent_span_id="",
            duration_ms=(time.perf_counter() - job.started) * 1000.0,
            status="error" if failed else "ok",
            attributes=job.attributes,
            stamp=job.stamp,
        )
    except Exception:  # pragma: no cover - telemetry must never break the job
        pass
    for reset, token in ((spans.unstamp_child_spans, job.stamp_token), (end_request_trace, job.trace_token)):
        try:
            reset(token)
        except ValueError:  # ended in another context than it began in
            pass


class job:
    """Run code as a background job: the root of a trace of its own.

    Use it as a context manager or a decorator::

        with apilens.job("nightly_digest"):
            summarise_everything()

        @apilens.job("embed_documents")
        def embed(batch): ...

    Outside a request it is the root of a trace: a ``job`` span named after
    it, over the spans recorded inside. Inside a request the request stays
    the root.
    """

    def __init__(self, name: str) -> None:
        self.name = (name or "").strip()[:MAX_JOB_NAME_CHARS]
        self._handles: list[_Job | None] = []

    def __enter__(self) -> job:
        self._handles.append(_begin_job_safe(self.name))
        return self

    def __exit__(self, exc_type: object = None, *exc: object) -> None:
        end_job(self._handles.pop(), failed=exc_type is not None)

    def __call__(self, fn: Callable) -> Callable:
        name = self.name

        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def run_async(*args: Any, **kwargs: Any) -> Any:
                with job(name):
                    return await fn(*args, **kwargs)

            return run_async

        @functools.wraps(fn)
        def run(*args: Any, **kwargs: Any) -> Any:
            with job(name):
                return fn(*args, **kwargs)

        return run


def _begin_job_safe(name: str, enqueued_by: str = "") -> _Job | None:
    try:
        return begin_job(name, enqueued_by=enqueued_by)
    except Exception:  # pragma: no cover - telemetry must never break the job
        return None


# ── Celery: a task is a job root, linked to the request that enqueued it ──

_HEADER = "apilens_attribution"
_celery_connected = False
_celery_lock = threading.Lock()
_task_jobs: dict[str, _Job] = {}


def instrument_celery() -> None:
    """Connect to Celery's task signals when Celery is installed."""
    global _celery_connected
    with _celery_lock:
        if _celery_connected:
            return
        _celery_connected = True
    try:
        from celery import signals
    except ImportError:
        return
    signals.before_task_publish.connect(_on_publish, weak=False)
    signals.task_prerun.connect(_on_prerun, weak=False)
    signals.task_postrun.connect(_on_postrun, weak=False)


def _on_publish(sender: Any = None, headers: dict | None = None, **_: Any) -> None:
    try:
        recorder = spans._recorder
        config = getattr(recorder.client, "config", None) if recorder is not None else None
        # Nothing goes into the broker while capture is off.
        if config is None or not getattr(config, "enabled", True):
            return
        trace = current_request_trace()
        if trace is not None and not trace.ended and isinstance(headers, dict):
            headers[_HEADER] = json.dumps({"trace_id": trace.trace_id})
    except Exception:
        pass


def _on_prerun(task_id: str = "", task: Any = None, **_: Any) -> None:
    try:
        request = getattr(task, "request", None)
        raw = getattr(request, _HEADER, None)
        if raw is None:
            raw = (getattr(request, "headers", None) or {}).get(_HEADER)
        carried = (json.loads(raw) if isinstance(raw, str) else raw) if raw else {}
        enqueued_by = carried.get("trace_id", "") if isinstance(carried, dict) else ""
        if not isinstance(enqueued_by, str) or not enqueued_by.isalnum():
            enqueued_by = ""
        # Outside a request (an eager task runs inside one) the task is the
        # root of its own trace.
        handle = _begin_job_safe(getattr(task, "name", "") or "", enqueued_by)
        if handle is not None:
            _task_jobs[task_id] = handle
    except Exception:
        pass


def _on_postrun(task_id: str = "", state: Any = None, **_: Any) -> None:
    end_job(_task_jobs.pop(task_id, None), failed=str(state or "").upper() == "FAILURE")

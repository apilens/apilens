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
import time

from . import spans
from .trace import _live_trace, begin_request_trace, end_request_trace, set_trace_sampling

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
    _send_llm_calls_at_once()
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


def _send_llm_calls_at_once() -> None:
    """LLM calls made in a request are held until its endpoint is known. A
    job has nothing to wait for (and may run for hours): its calls go out as
    they finish, attributed to the job as before, now with its trace id."""
    try:
        from .llm import _context
    except Exception:  # pragma: no cover - the LLM capture is optional
        return
    trace = _live_trace()
    if trace is None:
        return
    buf = _context._buffer(trace)
    with buf.lock:
        if buf.stamp is None:
            buf.stamp = {"attribution": "none", "job": True}

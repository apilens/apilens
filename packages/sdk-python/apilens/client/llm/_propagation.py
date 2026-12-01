"""Carry attribution to where LLM calls actually run.

* Thread pools (spec B3): ``ThreadPoolExecutor.submit`` does not copy
  context variables, so a call made in a pool worker would lose its request.
  The patch carries only APILens's own context (the request trace, its sample
  decision, job, conversation, agent and inherited attribution) into the
  task and restores the worker afterwards; the app's own context variables
  are left alone. Opt out with ``APILENS_PROPAGATE_THREAD_CONTEXT=false``.
* Celery (spec B1, B4): a task enqueued during a request carries the
  consumer, trace and conversation in its headers; in the worker its LLM
  calls are attributed to the task (``job_name``) and to what it carried
  (``propagated``).
"""

from __future__ import annotations

import contextvars
import functools
import json
import os
import threading
from typing import Any

from ..trace import _detail_sampled_ctx, _trace_ctx
from . import _context

_HEADER = "apilens_attribution"

_threads_patched = False
_celery_connected = False
_lock = threading.Lock()


def _carried_vars() -> tuple[contextvars.ContextVar, ...]:
    return (
        _trace_ctx,
        _detail_sampled_ctx,
        _context._job_ctx,
        _context._conversation_ctx,
        _context._agent_ctx,
        _context._propagated_ctx,
    )


def _snapshot() -> list[tuple[contextvars.ContextVar, Any]]:
    return [(var, var.get()) for var in _carried_vars()]


def _run_with(snapshot: list[tuple[contextvars.ContextVar, Any]], fn, args, kwargs):
    tokens = [(var, var.set(value)) for var, value in snapshot]
    try:
        return fn(*args, **kwargs)
    finally:
        for var, token in reversed(tokens):
            try:
                var.reset(token)
            except ValueError:  # pragma: no cover - a different context
                pass


def instrument_threads() -> None:
    global _threads_patched
    if (os.getenv("APILENS_PROPAGATE_THREAD_CONTEXT") or "").strip().lower() in ("0", "false", "no", "off"):
        return
    with _lock:
        if _threads_patched:
            return
        _threads_patched = True
    try:
        from concurrent.futures import ThreadPoolExecutor
    except ImportError:  # pragma: no cover
        return
    original = ThreadPoolExecutor.submit

    @functools.wraps(original)
    def submit(self, fn, /, *args, **kwargs):
        snapshot = _snapshot()
        trace = snapshot[0][1]
        # Nothing to carry outside a request, job or task: submit untouched.
        if trace is None and not any(value for _var, value in snapshot[2:]):
            return original(self, fn, *args, **kwargs)
        return original(self, _run_with, snapshot, fn, args, kwargs)

    ThreadPoolExecutor.submit = submit


def instrument_celery() -> None:
    """Connect to Celery's task signals when Celery is installed."""
    global _celery_connected
    with _lock:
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
        snap = _context.propagation_snapshot()
        if snap and isinstance(headers, dict):
            headers[_HEADER] = json.dumps(snap)
    except Exception:
        pass


_task_tokens: dict[str, list] = {}


def _on_prerun(task_id: str = "", task: Any = None, **_: Any) -> None:
    try:
        carried = None
        request = getattr(task, "request", None)
        raw = getattr(request, _HEADER, None)
        if raw is None:
            raw = (getattr(request, "headers", None) or {}).get(_HEADER)
        if raw:
            carried = json.loads(raw) if isinstance(raw, str) else dict(raw)
        name = getattr(task, "name", "") or ""
        tokens = [
            (_context._job_ctx, _context._job_ctx.set(name)),
            (_context._propagated_ctx, _context._propagated_ctx.set(carried or None)),
        ]
        _task_tokens[task_id] = tokens
    except Exception:
        pass


def _on_postrun(task_id: str = "", **_: Any) -> None:
    for var, token in reversed(_task_tokens.pop(task_id, [])):
        try:
            var.reset(token)
        except ValueError:
            pass

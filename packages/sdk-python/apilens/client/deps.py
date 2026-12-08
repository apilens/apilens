"""Dependency summary — what a request called, counted exactly.

Every database statement and outbound HTTP call a request makes is counted
here, per dependency ``(kind, system, target, operation)``, before the
sampling decision. The groups ride on the request record as ``deps`` (see
``RequestRecord``), and request records are never sampled, so "this endpoint
spends 70% of its time in Postgres" is exact at any ``sample_rate``. The
spans of the same calls are the examples behind those numbers and follow
sampling as before.

A request sends at most ``MAX_DEP_GROUPS`` groups; the smallest are folded
into one ``other`` group per kind, which keeps calls and time per kind exact.
LLM calls are not dependencies (they have their own records). Off with
``capture_dependencies=False`` (env ``APILENS_CAPTURE_DEPENDENCIES=false``).

The names are normalised the way ingest normalises them
(``internal/ingest/deps.go``; the shared table is
``tests/data/deps_golden.json``), so two spellings of one dependency are one
group here too.
"""

from __future__ import annotations

import math
import re
import threading

from .trace import _live_trace, current_request_trace

MAX_DEP_GROUPS = 50
# Largest groups that survive a fold; the rest become one group per kind.
_FOLD_KEEP = MAX_DEP_GROUPS - 5
# Distinct groups tracked while a request runs; later ones go straight to
# their kind's ``other`` group.
_MAX_LIVE_GROUPS = 500

_KINDS = {"db", "http", "cache", "queue"}
_SYSTEM_ALIASES = {
    "postgres": "postgresql",
    "pg": "postgresql",
    "psycopg": "postgresql",
    "psycopg2": "postgresql",
    "asyncpg": "postgresql",
    "mysql2": "mysql",
    "pymysql": "mysql",
    "mongo": "mongodb",
    "sqlserver": "mssql",
    "microsoft.sql_server": "mssql",
    "oracle.db": "oracle",
    "aws.dynamodb": "dynamodb",
    "sqlite3": "sqlite",
    "https": "http",
}
_HTTP_METHODS = {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "QUERY"}
_SYSTEM_BAD = re.compile(r"[^a-z0-9._-]")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_OPERATION_END = re.compile(r"[ \t\r\n(]")
_OPERATION_OK = re.compile(r"[A-Z_]+\Z")

_enabled = True


def set_dependencies_enabled(enabled: bool) -> None:
    """Turn the dependency summary on or off process-wide."""
    global _enabled
    _enabled = bool(enabled)


def dep_kind(value: str) -> str:
    kind = str(value or "").strip().lower()
    return kind if kind in _KINDS else "other"


def dep_system(kind: str, value: str) -> str:
    if kind == "http":
        return "http"
    system = str(value or "").strip().lower()
    if system in _SYSTEM_ALIASES:
        return _SYSTEM_ALIASES[system]
    if not system:
        return "unknown"
    return _SYSTEM_BAD.sub("_", system)[:64]


def _http_host(value: str) -> str:
    scheme = ""
    if "://" in value:
        scheme, _, value = value.partition("://")
        scheme = scheme.lower()
    value = re.split(r"[/?#]", value, maxsplit=1)[0]
    value = value.rsplit("@", 1)[-1].lower()
    host, port = value, ""
    if value.startswith("["):
        end = value.find("]")
        if value[end + 1 : end + 2] == ":":
            host, port = value[: end + 1], value[end + 2 :]
    elif value.count(":") == 1:
        host, _, port = value.partition(":")
    if host.endswith("."):
        host = host[:-1]
    if not port or (port == "80" and scheme != "https") or (port == "443" and scheme != "http"):
        return host
    return f"{host}:{port}"


def dep_target(kind: str, value: str) -> str:
    target = str(value or "").strip()
    if kind == "http":
        return _http_host(target)[:255]
    return _CONTROL.sub("", target)[:255]


def dep_operation(kind: str, value: str) -> str:
    operation = str(value or "").strip().upper()
    if not operation:
        return ""
    if kind == "http":
        return operation if operation in _HTTP_METHODS else "OTHER"
    operation = _OPERATION_END.split(operation, maxsplit=1)[0]
    if not operation or len(operation) > 32 or not _OPERATION_OK.match(operation):
        return "OTHER"
    return operation


class DepSummary:
    """The dependency groups of one request. Thread-safe: a request's calls
    may finish on worker threads."""

    __slots__ = ("groups", "lock")

    def __init__(self) -> None:
        # (kind, system, target, operation) -> [calls, total_ms, max_ms, errors]
        self.groups: dict[tuple[str, str, str, str], list] = {}
        self.lock = threading.Lock()

    def add(self, kind: str, system: str, target: str, operation: str, duration_ms: float, error: bool) -> None:
        kind = dep_kind(kind)
        key = (kind, dep_system(kind, system), dep_target(kind, target), dep_operation(kind, operation))
        ms = float(duration_ms or 0.0)
        if not math.isfinite(ms) or ms < 0.0:
            ms = 0.0
        with self.lock:
            group = self.groups.get(key)
            if group is None:
                if len(self.groups) >= _MAX_LIVE_GROUPS:
                    key = (kind, "other", "", "")
                    group = self.groups.get(key)
                if group is None:
                    group = self.groups[key] = [0, 0.0, 0.0, 0]
            group[0] += 1
            group[1] += ms
            if ms > group[2]:
                group[2] = ms
            if error:
                group[3] += 1

    def to_wire(self) -> list[dict[str, object]]:
        """The groups as sent in ``deps``, folded to :data:`MAX_DEP_GROUPS`."""
        with self.lock:
            items = [(key, list(value)) for key, value in self.groups.items()]
        if len(items) > MAX_DEP_GROUPS:
            items.sort(key=lambda item: item[1][1], reverse=True)
            kept = dict(items[:_FOLD_KEEP])
            for (kind, _system, _target, _operation), value in items[_FOLD_KEEP:]:
                rest = kept.setdefault((kind, "other", "", ""), [0, 0.0, 0.0, 0])
                rest[0] += value[0]
                rest[1] += value[1]
                rest[2] = max(rest[2], value[2])
                rest[3] += value[3]
            items = list(kept.items())
        return [
            {
                "kind": kind,
                "system": system,
                "target": target,
                "operation": operation,
                "calls": calls,
                "total_ms": round(total_ms, 3),
                "max_ms": round(max_ms, 3),
                "errors": errors,
            }
            for (kind, system, target, operation), (calls, total_ms, max_ms, errors) in items
        ]


def record_dependency(
    kind: str,
    *,
    system: str = "",
    target: str = "",
    operation: str = "",
    duration_ms: float = 0.0,
    error: bool = False,
) -> None:
    """Count one call against the request being handled (no-op outside one)."""
    if not _enabled:
        return
    trace = _live_trace()
    if trace is None:
        return
    summary = trace.deps
    if summary is None:
        with _create_lock:
            summary = trace.deps
            if summary is None:
                summary = trace.deps = DepSummary()
    summary.add(kind, system, target, operation, duration_ms, error)


_create_lock = threading.Lock()


def request_dependencies() -> list[dict[str, object]] | None:
    """The current request's dependency groups (None when it made no calls)."""
    trace = current_request_trace()
    summary = trace.deps if trace is not None else None
    if summary is None:
        return None
    return summary.to_wire() or None


# ── Slow requests keep their spans ──────────────────────────────────────────

SLOW_FLOOR_MS = 1000.0
_SLOW_FACTOR = 2.0
_SLOW_WINDOW = 100
# Fewer samples than this say nothing about an endpoint's p95: the floor decides.
_SLOW_MIN_SAMPLES = 20
_SLOW_MAX_ENDPOINTS = 2000


class SlowTracker:
    """Recent latency per endpoint, to tell a slow request from a normal one.

    A request is slow when it took longer than twice the endpoint's recent
    p95 (its last ``_SLOW_WINDOW`` requests) and longer than
    :data:`SLOW_FLOOR_MS` (or the higher ``floor_ms`` of the remote policy's
    ``slow_trace_ms``). The request being judged is added after the
    verdict, so it is compared with what came before it.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # endpoint -> [ring of durations, next write index]
        self._recent: dict[tuple[str, str], list] = {}

    def observe(self, method: str, path: str, duration_ms: float, floor_ms: float | None = None) -> bool:
        """Record one finished request; True when it was slow. ``floor_ms``
        can only raise the floor."""
        floor_ms = SLOW_FLOOR_MS if floor_ms is None else max(SLOW_FLOOR_MS, floor_ms)
        key = (method, path)
        with self._lock:
            entry = self._recent.get(key)
            if entry is None:
                if len(self._recent) >= _SLOW_MAX_ENDPOINTS:
                    return duration_ms > floor_ms
                entry = self._recent[key] = [[], 0]
            ring = entry[0]
            threshold = floor_ms
            if len(ring) >= _SLOW_MIN_SAMPLES:
                ordered = sorted(ring)
                p95 = ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))]
                threshold = max(threshold, _SLOW_FACTOR * p95)
            if len(ring) < _SLOW_WINDOW:
                ring.append(duration_ms)
            else:
                ring[entry[1]] = duration_ms
                entry[1] = (entry[1] + 1) % _SLOW_WINDOW
        return duration_ms > threshold


slow_tracker = SlowTracker()

__all__ = [
    "MAX_DEP_GROUPS",
    "SLOW_FLOOR_MS",
    "DepSummary",
    "SlowTracker",
    "dep_kind",
    "dep_operation",
    "dep_system",
    "dep_target",
    "record_dependency",
    "request_dependencies",
    "set_dependencies_enabled",
    "slow_tracker",
]

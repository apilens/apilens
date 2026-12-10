"""Remote capture policy, received on every heartbeat (``POST /v1/heartbeat``).

The dashboard stores one policy per app (kill switch, sample rate, which
parts of a request are captured, a body cap) and ingest answers it on each
heartbeat, so capture can be turned down without a deploy. The client keeps
the last one per app as an immutable :class:`Policy`; the middlewares read
it on every request.

Remote can only make capture *narrower* than the local configuration: it can
disable capture, lower the sample rate, turn headers or bodies off, lower
the body cap, turn slow-trace keeping off and raise the slow floor. It can never turn on something the local config turned off,
and a locally disabled client (``enabled=False``) stays disabled. A failed or
unusable heartbeat keeps the last known policy.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any


#: Collector names the remote ``policy.resources.disabled_collectors`` may list.
RESOURCE_COLLECTORS = frozenset(
    {
        "process.cpu",
        "process.memory",
        "process.pss",
        "container.cpu",
        "container.memory",
        "runtime",
        "pools",
        "processes",
    }
)


@dataclass(frozen=True, slots=True)
class ResourcesPolicy:
    """The ``policy.resources`` part: runtime resources sampling (M7).

    It only narrows the local ``capture_resources`` / ``resources_interval``:
    ``enabled=False`` stops sampling, ``min_interval_s`` lengthens the
    interval (the effective one is ``max(local, min_interval_s)``) and
    ``disabled_collectors`` turns collectors off. Absent: no restriction."""

    enabled: bool = True
    min_interval_s: float = 0.0
    disabled_collectors: frozenset[str] = frozenset()

    def to_dict(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "min_interval_s": self.min_interval_s,
            "disabled_collectors": sorted(self.disabled_collectors),
        }


NO_RESOURCES_RESTRICTION = ResourcesPolicy()


@dataclass(frozen=True, slots=True)
class Policy:
    """One app's capture policy. Every field only ever narrows local config."""

    # False: send nothing for the app (no records, spans or logs).
    enabled: bool = True
    # Upper bound on the fraction of requests whose detail is kept (0.0-1.0).
    sample_rate: float = 1.0
    capture_headers: bool = True
    capture_request_body: bool = True
    capture_response_body: bool = True
    # Upper bound on each captured body, in bytes; ``None`` means no remote cap.
    max_payload_bytes: int | None = None
    resources: ResourcesPolicy = NO_RESOURCES_RESTRICTION
    # False: a slow request no longer keeps its spans when sampling dropped
    # its detail (it can only turn the local ``keep_slow_traces`` off).
    keep_slow_traces: bool = True
    # Raises the 1 s floor a request must exceed to count as slow
    # (1000-600000 ms); ``None`` means no remote floor.
    slow_trace_ms: int | None = None

    def cap_sample_rate(self, local: float) -> float:
        """The effective sample rate: the lower of ``local`` and the remote rate."""
        return min(local, self.sample_rate)

    def cap_payload_bytes(self, local: int) -> int:
        """The effective body cap: the lower of ``local`` and the remote cap."""
        if self.max_payload_bytes is None:
            return local
        return min(local, self.max_payload_bytes)

    def to_dict(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "sample_rate": self.sample_rate,
            "capture_headers": self.capture_headers,
            "capture_request_body": self.capture_request_body,
            "capture_response_body": self.capture_response_body,
            "max_payload_bytes": self.max_payload_bytes,
            "resources": self.resources.to_dict(),
            "keep_slow_traces": self.keep_slow_traces,
            "slow_trace_ms": self.slow_trace_ms,
        }


# No remote restriction: what an app captures before its first heartbeat.
ALLOW_ALL = Policy()
# Local ``enabled=False``: nothing remote can turn it back on.
DISABLED = Policy(
    enabled=False,
    sample_rate=0.0,
    capture_headers=False,
    capture_request_body=False,
    capture_response_body=False,
    max_payload_bytes=0,
    resources=ResourcesPolicy(enabled=False),
    keep_slow_traces=False,
)


def _flag(value: Any) -> bool:
    # Only an explicit JSON ``false`` narrows; a missing or malformed field
    # leaves that part of capture to the local config.
    return value is not False


def _rate(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or math.isnan(value):
        return 1.0
    return min(1.0, max(0.0, float(value)))


def _cap(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return max(0, int(value))


def _slow_ms(value: Any) -> int | None:
    # Outside 1000-600000 (or not a whole number) is malformed: no remote floor.
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    if value != int(value) or not 1000 <= value <= 600000:
        return None
    return int(value)


def _interval(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return 0.0
    return max(0.0, float(value))


def parse_resources_policy(data: Any) -> ResourcesPolicy:
    """The ``policy.resources`` object; anything unusable (absent, not an
    object, unknown collector names) imposes no restriction."""
    if not isinstance(data, dict):
        return NO_RESOURCES_RESTRICTION
    names = data.get("disabled_collectors")
    disabled = frozenset(
        n for n in (names if isinstance(names, list) else []) if isinstance(n, str) and n in RESOURCE_COLLECTORS
    )
    return ResourcesPolicy(
        enabled=_flag(data.get("enabled")),
        min_interval_s=_interval(data.get("min_interval_s")),
        disabled_collectors=disabled,
    )


def parse_policy(data: Any) -> Policy | None:
    """The :class:`Policy` in a heartbeat response's ``policy`` object, or
    ``None`` when it is not an object (the caller keeps the previous one).
    Unusable fields impose no remote restriction."""
    if not isinstance(data, dict):
        return None
    return Policy(
        enabled=_flag(data.get("enabled")),
        sample_rate=_rate(data.get("sample_rate", 1.0)),
        capture_headers=_flag(data.get("capture_headers")),
        capture_request_body=_flag(data.get("capture_request_body")),
        capture_response_body=_flag(data.get("capture_response_body")),
        max_payload_bytes=_cap(data.get("max_payload_bytes")),
        resources=parse_resources_policy(data.get("resources")),
        keep_slow_traces=_flag(data.get("keep_slow_traces")),
        slow_trace_ms=_slow_ms(data.get("slow_trace_ms")),
    )


def policy_for(client: Any, app_id: str) -> Policy:
    """``client.policy(app_id)``, or no restriction for a client without one
    (test doubles, custom clients). Never raises on the request path."""
    getter = getattr(client, "policy", None)
    if getter is None:
        return ALLOW_ALL
    try:
        policy = getter(app_id)
    except Exception:
        return ALLOW_ALL
    return policy if isinstance(policy, Policy) else ALLOW_ALL

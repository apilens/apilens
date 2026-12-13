"""Request-detail sampling (``sample_rate`` and ``sample_on_request``).

Sampling never changes metrics: every request still sends its base record
(method, path, status, latency, sizes, consumer, trace id), because traffic
counts and error rates are derived from those records. A request that is
sampled *out* only loses its detail — headers, bodies, spans and the auto
error-trace log — and carries ``sampled=False`` on the wire.

Errors are never sampled: the middlewares keep a request whose handler raised
or that answered 5xx whatever these samplers decide (only a remote
``enabled=false`` policy turns capture off).

The rate-based decision is a function of the trace id (ADR 0018, see
:func:`trace_sampled`), the same in every APILens SDK: services with the same
rate keep exactly the same traces. The service that starts a trace sends its
rate downstream as ``tracestate: apilens=r:<rate>``; a service that receives
it decides with that rate in place of its local one and passes it on (unless
``continue_trace_sampling`` is off). The remote policy still only narrows.
Trace context is propagated downstream for sampled-out requests too, with a
``traceparent`` flag of ``00``.

``sample_on_request`` (see :class:`RequestSampler`) overrides the rate per
request at request start, before any body is buffered. ``sample_on_response``
(see :class:`ResponseSampler`) can then drop a kept request's detail after the
response, once route, status, latency and consumer are known; it can never
keep a request that was already sampled out.
"""

from __future__ import annotations

import logging
import math
import random
from collections.abc import Callable
from typing import Any, Union

from .trace import set_trace_sampling

logger = logging.getLogger("apilens")

_rng = random.Random()

# ``(RequestInfo) -> bool | float | None``: True/False keep/drop the detail
# outright, a number is a keep probability, None defers to ``sample_rate``.
SampleOnRequest = Callable[[Any], Union[bool, float, None]]

# ``(ResponseInfo) -> bool | float | None``: same answers as
# ``SampleOnRequest``; None keeps the request-stage decision.
SampleOnResponse = Callable[[Any], Union[bool, float, None]]

_UNUSABLE = object()

# R is the last 13 hex digits of the trace id: 52 bits, exact in a double.
_R_DIGITS = 13
_R_SPAN = float(1 << 52)
_TRACESTATE_KEY = "apilens"


def trace_sampled(trace_id: str, rate: float) -> bool:
    """The trace-consistent decision: keep when ``R < rate * 2**52``, where
    ``R`` is the last 13 hex digits of ``trace_id``. A rate of 1 or more
    always keeps, 0 or less (or NaN) never does. An unusable trace id is
    kept only at a rate of 1 or more."""
    if rate >= 1.0:
        return True
    if not rate > 0.0:
        return False
    try:
        r = int(trace_id[-_R_DIGITS:], 16)
    except (TypeError, ValueError):
        return False
    return r < rate * _R_SPAN


def format_rate(rate: float) -> str:
    """``rate`` for the ``apilens=r:`` member: at most 6 decimals, no trailing
    zeros or dot, never exponent notation."""
    text = f"{float(rate):.6f}".rstrip("0").rstrip(".")
    return text or "0"


def parse_tracestate_rate(header: str | None) -> float | None:
    """The rate in an incoming ``tracestate`` header's ``apilens=r:<rate>``
    member, or None when there is no usable one (absent, not a finite number
    within 0-1)."""
    if not header:
        return None
    for member in header.split(","):
        key, sep, value = member.strip().partition("=")
        if not sep or key != _TRACESTATE_KEY:
            continue
        if not value.startswith("r:"):
            return None
        text = value[2:]
        if not text or text.strip("0123456789.eE+-"):
            return None  # float() would also take "nan", "inf", "0_5", " 1"
        try:
            rate = float(text)
        except ValueError:
            return None
        if not math.isfinite(rate) or rate < 0.0 or rate > 1.0:
            return None
        return rate
    return None


def build_tracestate(rate: float, existing: str | None = "") -> str:
    """The ``tracestate`` to send: ``apilens=r:<rate>`` first, replacing any
    ``apilens`` member of ``existing``, whose other members keep their order."""
    members = [f"{_TRACESTATE_KEY}=r:{format_rate(rate)}"]
    for member in (existing or "").split(","):
        member = member.strip()
        if member and member.partition("=")[0] != _TRACESTATE_KEY:
            members.append(member)
    return ",".join(members)


def _verdict(value: Any) -> Any:
    """Turn a callback's answer into a keep probability (True is 1.0, False
    is 0.0, a number is clamped to 0.0-1.0), None (defer) or ``_UNUSABLE``."""
    if value is None:
        return None
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)) and not math.isnan(value):
        return min(1.0, max(0.0, float(value)))
    return _UNUSABLE


def _keep(rate: float, trace_id: str, draw: Callable[[], float]) -> bool:
    """Keep at ``rate``: by the trace id when there is one, so every service
    and every stage gives one trace one answer. Without one (a sampler used
    outside a request) it is a plain draw."""
    if rate >= 1.0:
        return True
    if not rate > 0.0:
        return False
    if trace_id:
        return trace_sampled(trace_id, rate)
    return draw() < rate


def validate_sample_rate(rate: float) -> float:
    """Return ``rate`` as a float, raising ``ValueError`` unless 0.0 <= rate <= 1.0."""
    if isinstance(rate, bool):
        raise ValueError(f"sample_rate must be a number between 0.0 and 1.0, got {rate!r}")
    try:
        value = float(rate)
    except (TypeError, ValueError):
        raise ValueError(f"sample_rate must be a number between 0.0 and 1.0, got {rate!r}") from None
    if math.isnan(value) or value < 0.0 or value > 1.0:
        raise ValueError(f"sample_rate must be between 0.0 and 1.0, got {rate!r}")
    return value


class DetailSampler:
    """Per-request decision: keep this request's detail or not.

    ``1.0`` and ``0.0`` are exact. Anything in between is decided by the
    request's trace id (:func:`trace_sampled`), so the same trace gets the
    same answer in every service. Only a call without a trace id draws from
    a ``random.Random``.
    """

    __slots__ = ("rate", "_random")

    def __init__(self, rate: float = 1.0, *, rng: random.Random | None = None) -> None:
        self.rate = validate_sample_rate(rate)
        self._random = (rng or _rng).random

    def sample(self, cap: float = 1.0, trace_id: str = "", rate: float | None = None) -> bool:
        """Keep at ``rate`` (default: this sampler's), never above ``cap``
        (the remote capture policy's sample rate, which can only lower it)."""
        return self.decide_with_rate(None, cap, trace_id, rate)[0]

    def decide(
        self, info: Callable[[], Any] | None, cap: float = 1.0, trace_id: str = "", rate: float | None = None
    ) -> bool:
        """Sample one request; see :meth:`decide_with_rate`."""
        return self.decide_with_rate(info, cap, trace_id, rate)[0]

    def decide_with_rate(
        self, info: Callable[[], Any] | None, cap: float = 1.0, trace_id: str = "", rate: float | None = None
    ) -> tuple[bool, float]:
        """``(keep, rate decided at)`` for one request.

        ``rate`` is the trace's rate received from the caller, used in place
        of this sampler's own; ``cap`` is the remote policy's rate. The rate
        decided at, ``min(rate, cap)``, is what the request's spans carry as
        ``sample_rate``. ``info`` is unused without a callback."""
        effective = min(self.rate if rate is None else rate, cap)
        return _keep(effective, trace_id, self._random), effective


class RequestSampler(DetailSampler):
    """:class:`DetailSampler` plus the optional ``sample_on_request`` callback.

    The callback runs at request start, before any body is buffered, with a
    :class:`~apilens.RequestInfo` (method, path, query, user agent, headers,
    client IP). Its answer decides the request:

    * ``True`` / ``False`` — final: keep / drop the detail.
    * a number: probability of keeping (clamped to 0.0-1.0), decided by the
      trace id like ``sample_rate``.
    * ``None`` — fall back to ``sample_rate``.

    An exception (or an unusable return value) never reaches the handler: it
    is logged once per sampler and treated as ``None``.
    """

    __slots__ = ("callback", "_warned")

    def __init__(
        self,
        rate: float = 1.0,
        callback: SampleOnRequest | None = None,
        *,
        rng: random.Random | None = None,
    ) -> None:
        super().__init__(rate, rng=rng)
        if callback is not None and not callable(callback):
            raise TypeError(f"sample_on_request must be callable, got {type(callback).__name__}")
        self.callback = callback
        self._warned = False

    def decide_with_rate(
        self, info: Callable[[], Any] | None, cap: float = 1.0, trace_id: str = "", rate: float | None = None
    ) -> tuple[bool, float]:
        """``(keep, rate decided at)`` for one request. ``info`` builds its
        RequestInfo; it is only called when a callback is configured, so the
        default path stays free.

        ``cap`` is the remote capture policy's sample rate. It only narrows:
        the rate becomes ``min(rate, cap)``, and a callback's keep verdict is
        kept at ``cap``, by the trace id. ``cap <= 0`` drops every request's
        detail without asking the callback.

        The rate decided at is 1.0 when the callback's own True / False
        decided, and the probability the detail had of being kept otherwise
        (``min(rate, cap)``, the callback's number or ``cap``)."""
        callback = self.callback
        if callback is None or info is None:
            return super().decide_with_rate(info, cap, trace_id, rate)
        if cap <= 0.0:
            return False, 0.0
        try:
            verdict = callback(info())
        except Exception:
            self._warn("apilens: sample_on_request raised; falling back to sample_rate", exc_info=True)
            return super().decide_with_rate(info, cap, trace_id, rate)
        probability = _verdict(verdict)
        if probability is None:
            return super().decide_with_rate(info, cap, trace_id, rate)
        if probability is not _UNUSABLE:
            if probability <= 0.0:
                return False, 1.0
            effective = min(probability, cap)
            return _keep(effective, trace_id, self._random), effective
        self._warn(
            "apilens: sample_on_request returned %r (expected bool, float or None); "
            "falling back to sample_rate",
            verdict,
        )
        return super().decide_with_rate(info, cap, trace_id, rate)

    def _warn(self, message: str, *args: Any, exc_info: bool = False) -> None:
        if self._warned:
            return
        self._warned = True
        logger.warning(message, *args, exc_info=exc_info)


class ResponseSampler:
    """The optional ``sample_on_response`` callback, run after the response.

    It receives a :class:`~apilens.ResponseInfo` (route template, raw path,
    status code, latency, consumer, custom attributes and ``sampled``, the
    request-stage decision) and answers like ``sample_on_request``:

    * ``True`` / ``False`` — keep / drop the detail.
    * a number: probability of keeping (clamped to 0.0-1.0), decided by the
      trace id: it keeps a subset of what the request stage kept.
    * ``None`` — keep the request-stage decision.

    A request sampled out at request stage stays out whatever the callback
    answers: its headers and bodies were never captured. An exception (or an
    unusable return value) is logged once and treated as ``None``.
    """

    __slots__ = ("callback", "_random", "_warned")

    def __init__(self, callback: SampleOnResponse | None = None, *, rng: random.Random | None = None) -> None:
        if callback is not None and not callable(callback):
            raise TypeError(f"sample_on_response must be callable, got {type(callback).__name__}")
        self.callback = callback
        self._random = (rng or _rng).random
        self._warned = False

    def defers(self, sampled: bool) -> bool:
        """Whether a request with this request-stage decision still awaits the
        callback (so its child spans must be held until :meth:`decide`)."""
        return sampled and self.callback is not None

    def decide(self, sampled: bool, info: Callable[[], Any], trace_id: str = "") -> bool:
        """Final decision for one request; see :meth:`decide_with_rate`."""
        return self.decide_with_rate(sampled, info, trace_id)[0]

    def decide_with_rate(
        self, sampled: bool, info: Callable[[], Any], trace_id: str = "", rate: float = 1.0
    ) -> tuple[bool, float]:
        """``(keep, rate decided at)`` for one request. ``info`` builds its
        ResponseInfo; it is only called when a callback is configured. The
        callback also runs for requests sampled out at request stage
        (``info.sampled`` is False), but its answer cannot bring their detail
        back.

        ``rate`` is the rate the request stage decided at; a number from the
        callback lowers it to ``min(rate, number)``."""
        callback = self.callback
        if callback is None:
            return sampled, rate
        try:
            verdict = callback(info())
        except Exception:
            self._warn("apilens: sample_on_response raised; keeping the request-stage decision", exc_info=True)
            return sampled, rate
        if not sampled:
            return False, rate  # never un-drop: its headers and bodies were not captured
        probability = _verdict(verdict)
        if probability is None:
            return sampled, rate
        if probability is _UNUSABLE:
            self._warn(
                "apilens: sample_on_response returned %r (expected bool, float or None); "
                "keeping the request-stage decision",
                verdict,
            )
            return sampled, rate
        if probability >= 1.0:
            return True, rate
        if probability <= 0.0:
            return False, rate
        return _keep(probability, trace_id, self._random), min(rate, probability)

    def _warn(self, message: str, *args: Any, exc_info: bool = False) -> None:
        if self._warned:
            return
        self._warned = True
        logger.warning(message, *args, exc_info=exc_info)


def decide_request(
    sampler: DetailSampler,
    info: Callable[[], Any],
    *,
    cap: float,
    trace_id: str,
    tracestate: str | None = None,
    continued: bool = False,
    continue_trace_sampling: bool = True,
) -> tuple[bool, float]:
    """The request-start decision of one request, for the middlewares.

    Returns ``(sampled, rate decided at)`` and records on the request's trace
    what outbound calls send: the ``traceparent`` flag (``sampled``) and the
    trace's rate. That rate is the caller's (``apilens=r:`` in ``tracestate``)
    when the request continues a trace (``continued``) and
    ``continue_trace_sampling`` is on, else this service's ``sample_rate``.
    ``cap`` (the remote policy) narrows the decision, never the rate sent."""
    incoming = parse_tracestate_rate(tracestate) if continued and continue_trace_sampling else None
    decide = getattr(sampler, "decide_with_rate", None)
    if decide is not None:
        sampled, rate = decide(info, cap, trace_id, incoming)
    else:  # a custom sampler with only ``decide(info, cap)``
        sampled, rate = bool(sampler.decide(info, cap)), 1.0
    local = getattr(sampler, "rate", 1.0)
    set_trace_sampling(sampled, local if incoming is None else incoming)
    return sampled, rate

"""LLM call capture (ADR 0011).

Calls the app makes to an LLM provider (OpenAI, Azure OpenAI, Anthropic,
Gemini, Vertex, Bedrock, Mistral, Groq, OpenRouter, a LiteLLM proxy, Ollama,
...) are read on the outbound HTTP client (and botocore for Bedrock) and sent
to ``POST /v1/llm-calls`` with their tokens, model, latency and the endpoint
and consumer of the request that made them. The framework middlewares turn
this on; code outside a web request (a worker, a script) calls
:func:`instrument_llm_calls` itself. Prompts and completions are read only
with the opt-in ``capture_llm_content`` (redacted and capped, ``_content``).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from .._sanitize import Redactor
from ._context import job, set_agent, set_conversation, stamp_request

if TYPE_CHECKING:
    from ..client import ApiLensClient

__all__ = ["instrument_llm_calls", "job", "set_agent", "set_conversation", "stamp_request"]


def instrument_llm_calls(
    client: ApiLensClient, *, app_id: str = "", environment: str | None = None, redactor: Redactor | None = None
) -> None:
    """Capture the LLM calls this process makes, sent with ``client``.

    Idempotent; the framework middlewares call it. A no-op when the client
    config's ``capture_llm_calls`` is off (env ``APILENS_CAPTURE_LLM_CALLS=false``).
    ``redactor`` (the middleware's) carries the ``redact_body_fields`` rules
    applied to tool arguments when ``capture_llm_content`` is on.
    """
    config = getattr(client, "config", None)
    if config is None or not getattr(config, "capture_llm_calls", True):
        return
    from ..spans import instrument_outbound_http
    from . import _bedrock, _context, _http, _propagation

    _context.set_recorder(
        client,
        app_id=app_id or getattr(config, "app_id", ""),
        environment=environment or getattr(config, "environment", ""),
        capture_content=bool(getattr(config, "capture_llm_content", False)),
        redactor=redactor or Redactor(),
    )
    _http.configure(
        enabled=True,
        hosts=getattr(config, "llm_hosts", None) or {},
        inject_stream_usage=getattr(config, "inject_stream_usage", False),
    )
    instrument_outbound_http()
    _bedrock.instrument()
    _propagation.instrument_threads()
    _propagation.instrument_celery()

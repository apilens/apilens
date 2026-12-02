"""Which outbound calls are LLM calls, and how to read their usage.

Each provider API has a parser turning a response (a JSON body, or the
events of a stream) into a :class:`Usage` with non-overlapping token
buckets (ADR 0011): ``input`` excludes cache reads and writes, ``output``
excludes reasoning. Providers disagree on totals: OpenAI's ``prompt_tokens``
includes cached tokens, Anthropic's ``input_tokens`` does not, Gemini counts
thinking tokens apart from candidates. The golden table in
``test/fixtures/llm`` pins these rules for every SDK.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

from ..models import MAX_TOOL_CALLS

# Host -> provider. A host not listed is not an LLM call unless the app adds
# it with ``llm_hosts`` (a gateway, a self-hosted model server).
_HOSTS: dict[str, str] = {
    "api.openai.com": "openai",
    "api.anthropic.com": "anthropic",
    "generativelanguage.googleapis.com": "gemini",
    "aiplatform.googleapis.com": "vertex_ai",
    "api.mistral.ai": "mistral",
    "openrouter.ai": "openrouter",
    "api.groq.com": "groq",
    "api.together.xyz": "together_ai",
    "api.together.ai": "together_ai",
    "api.deepseek.com": "deepseek",
    "api.x.ai": "xai",
    "api.fireworks.ai": "fireworks_ai",
    "api.cohere.com": "cohere",
    "api.cohere.ai": "cohere",
    "api.perplexity.ai": "perplexity",
    "api.cerebras.ai": "cerebras",
    "api.deepinfra.com": "deepinfra",
}
_HOST_SUFFIXES: tuple[tuple[str, str], ...] = (
    (".openai.azure.com", "azure"),
    (".services.ai.azure.com", "azure"),
    ("-aiplatform.googleapis.com", "vertex_ai"),
)

# API shapes, by path.
OPENAI_CHAT = "openai_chat"
OPENAI_COMPLETIONS = "openai_completions"
OPENAI_RESPONSES = "openai_responses"
OPENAI_EMBEDDINGS = "openai_embeddings"
OPENAI_IMAGES = "openai_images"
ANTHROPIC_MESSAGES = "anthropic_messages"
GEMINI = "gemini"
GEMINI_EMBED = "gemini_embed"
OLLAMA = "ollama"
COHERE_CHAT = "cohere_chat"

_OPERATIONS = {
    OPENAI_CHAT: "chat",
    OPENAI_COMPLETIONS: "text_completion",
    OPENAI_RESPONSES: "responses",
    OPENAI_EMBEDDINGS: "embeddings",
    OPENAI_IMAGES: "image_generation",
    ANTHROPIC_MESSAGES: "chat",
    GEMINI: "generate_content",
    GEMINI_EMBED: "embeddings",
    OLLAMA: "chat",
    COHERE_CHAT: "chat",
}

_FULL_PARSE_BYTES = 1024 * 1024
_MODEL_RE = re.compile(r'"model"\s*:\s*"([^"]{1,200})"')
_STREAM_RE = re.compile(r'"stream"\s*:\s*true')
# What an error type may look like (a code, not a message that could quote the request).
ERROR_CODE_RE = _ERROR_CODE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_GEMINI_MODEL_RE = re.compile(r"/models/([^/:]+):(\w+)")
_AZURE_DEPLOYMENT_RE = re.compile(r"/deployments/([^/]+)/")


@dataclass(slots=True)
class Target:
    """An outbound call recognised as an LLM call."""

    provider: str
    api: str
    operation: str
    # Model named by the URL (Gemini, Vertex, an Azure deployment); the body
    # may name it too.
    url_model: str = ""
    streaming_url: bool = False


def match(host: str, path: str, extra_hosts: dict[str, str] | None = None) -> Target | None:
    """The LLM target of ``host`` + ``path``, or None when it is not one."""
    host = (host or "").lower()
    bare = host.split(":", 1)[0]
    provider = ""
    if extra_hosts:
        provider = extra_hosts.get(host) or extra_hosts.get(bare) or ""
    if not provider:
        provider = _HOSTS.get(bare, "")
    if not provider:
        for suffix, name in _HOST_SUFFIXES:
            if bare.endswith(suffix):
                provider = name
                break
    if not provider and bare in ("localhost", "127.0.0.1") and host.endswith(":11434"):
        provider = "ollama"
    if not provider:
        return None
    api = _api_for_path(path)
    if not api:
        return None
    target = Target(provider=provider, api=api, operation=_OPERATIONS[api])
    if api in (GEMINI, GEMINI_EMBED):
        m = _GEMINI_MODEL_RE.search(path)
        if m:
            target.url_model = m.group(1)
            target.streaming_url = m.group(2).startswith("stream")
    elif api == ANTHROPIC_MESSAGES:
        m = _GEMINI_MODEL_RE.search(path)  # Vertex: .../models/claude-x:streamRawPredict
        if m:
            target.url_model = m.group(1)
            target.streaming_url = m.group(2).startswith("stream")
    m = _AZURE_DEPLOYMENT_RE.search(path)
    if m:
        target.url_model = m.group(1)
    return target


def _api_for_path(path: str) -> str:
    p = (path or "").split("?", 1)[0].rstrip("/")
    if p.endswith("/chat/completions"):
        return OPENAI_CHAT
    if p.endswith("/completions"):
        return OPENAI_COMPLETIONS
    if p.endswith("/responses"):
        return OPENAI_RESPONSES
    if p.endswith("/embeddings"):
        return OPENAI_EMBEDDINGS
    if p.endswith("/images/generations"):
        return OPENAI_IMAGES
    if p.endswith("/messages") or ":rawpredict" in p.lower() or ":streamrawpredict" in p.lower():
        return ANTHROPIC_MESSAGES
    if ":generateContent" in p or ":streamGenerateContent" in p:
        return GEMINI
    if ":embedContent" in p or ":batchEmbedContents" in p:
        return GEMINI_EMBED
    if p.endswith("/api/chat") or p.endswith("/api/generate"):
        return OLLAMA
    if p.endswith("/v2/chat"):
        return COHERE_CHAT
    return ""


@dataclass(slots=True)
class RequestInfo:
    model: str = ""
    stream: bool = False
    service_tier: str = ""
    include_usage: bool = False
    # The request body's size, standing in for the prompt's when a stream
    # reports no usage (re-encoding a multi-MB prompt to count it is not worth it).
    prompt_chars: int = 0


def parse_request(target: Target, body: bytes | None) -> RequestInfo:
    """What the request body says: model, stream, service tier."""
    info = RequestInfo(model=target.url_model, stream=target.streaming_url)
    if not body:
        return info
    info.prompt_chars = len(body)
    if len(body) > _FULL_PARSE_BYTES:
        # A large (multimodal) body is not parsed: model and stream flag are
        # read from its head, where SDKs put them, without decoding the rest.
        head = body[:8192].decode("utf-8", "replace")
        m = _MODEL_RE.search(head)
        if m and not info.model:
            info.model = m.group(1)
        info.stream = info.stream or bool(_STREAM_RE.search(head))
        return info
    try:
        data = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return info
    if not isinstance(data, dict):
        return info
    model = data.get("model")
    if isinstance(model, str) and model:
        info.model = model
    if data.get("stream") is True:
        info.stream = True
    tier = data.get("service_tier")
    if isinstance(tier, str):
        info.service_tier = tier
    opts = data.get("stream_options")
    if isinstance(opts, dict) and opts.get("include_usage") is True:
        info.include_usage = True
    return info


@dataclass(slots=True)
class Usage:
    """What a response said about one call."""

    response_model: str = ""
    response_id: str = ""
    input: int = 0
    cache_read: int = 0
    cache_write_5m: int = 0
    cache_write_1h: int = 0
    output: int = 0
    reasoning: int = 0
    audio_in: int = 0
    audio_out: int = 0
    image_in: int = 0
    units: float = 0.0
    unit_kind: str = ""
    finish_reason: str = ""
    service_tier: str = ""
    provider_cost_usd: float | None = None
    tool_calls: list[str] = field(default_factory=list)
    error_type: str = ""
    # False when the response carried no usage (an aborted stream, a
    # provider that omits it): the buckets are then an estimate or zero.
    has_usage: bool = False
    # Text produced, counted when a stream reports no usage.
    output_chars: int = 0


def _int(value: Any) -> int:
    try:
        n = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return max(0, n)


def _str(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _add_tool(u: Usage, name: Any) -> None:
    if isinstance(name, str) and name and name not in u.tool_calls and len(u.tool_calls) < MAX_TOOL_CALLS:
        u.tool_calls.append(name)


# ── OpenAI and OpenAI-compatible (Azure, Groq, Mistral, OpenRouter, ...) ──


def openai_chat_usage(u: Usage, usage: dict) -> None:
    """``prompt_tokens`` includes cached and audio input; ``completion_tokens``
    includes reasoning and audio output."""
    if not usage:
        return
    u.has_usage = True
    prompt = _int(usage.get("prompt_tokens") or usage.get("input_tokens"))
    completion = _int(usage.get("completion_tokens") or usage.get("output_tokens"))
    pd = _dict(usage.get("prompt_tokens_details") or usage.get("input_tokens_details"))
    cd = _dict(usage.get("completion_tokens_details") or usage.get("output_tokens_details"))
    u.cache_read = min(_int(pd.get("cached_tokens")), prompt)
    u.audio_in = min(_int(pd.get("audio_tokens")), prompt - u.cache_read)
    u.input = prompt - u.cache_read - u.audio_in
    u.reasoning = min(_int(cd.get("reasoning_tokens")), completion)
    u.audio_out = min(_int(cd.get("audio_tokens")), completion - u.reasoning)
    u.output = completion - u.reasoning - u.audio_out
    # OpenRouter reports what it charged.
    cost = usage.get("cost")
    if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0:
        u.provider_cost_usd = float(cost)


def _openai_common(u: Usage, data: dict) -> None:
    u.response_id = _str(data.get("id")) or u.response_id
    u.response_model = _str(data.get("model")) or u.response_model
    u.service_tier = _str(data.get("service_tier")) or u.service_tier


def parse_openai_chat(u: Usage, data: dict) -> None:
    _openai_common(u, data)
    for choice in _list(data.get("choices")):
        choice = _dict(choice)
        u.finish_reason = _str(choice.get("finish_reason")) or u.finish_reason
        message = _dict(choice.get("message") or choice.get("delta"))
        content = message.get("content") if message else choice.get("text")
        if isinstance(content, str):
            u.output_chars += len(content)
        for call in _list(message.get("tool_calls")):
            _add_tool(u, _dict(_dict(call).get("function")).get("name"))
    openai_chat_usage(u, _dict(data.get("usage")))


def parse_openai_responses(u: Usage, data: dict) -> None:
    _openai_common(u, data)
    status = _str(data.get("status"))
    if status:
        u.finish_reason = status
    searches = 0
    for item in _list(data.get("output")):
        item = _dict(item)
        kind = _str(item.get("type"))
        if kind == "function_call":
            _add_tool(u, item.get("name"))
        elif kind == "web_search_call":
            searches += 1
    if searches:
        u.units, u.unit_kind = float(searches), "web_search_call"
    openai_chat_usage(u, _dict(data.get("usage")))


def parse_openai_embeddings(u: Usage, data: dict) -> None:
    _openai_common(u, data)
    usage = _dict(data.get("usage"))
    if usage:
        u.has_usage = True
        u.input = _int(usage.get("prompt_tokens") or usage.get("total_tokens"))


def parse_openai_images(u: Usage, data: dict) -> None:
    images = len(_list(data.get("data")))
    usage = _dict(data.get("usage"))
    if usage:  # gpt-image models bill tokens
        openai_chat_usage(u, usage)
        details = _dict(usage.get("input_tokens_details"))
        u.image_in = min(_int(details.get("image_tokens")), u.input)
        u.input -= u.image_in
    elif images:
        u.has_usage = True
        u.units, u.unit_kind = float(images), "image"


# ── Anthropic (direct, Bedrock and Vertex share the shape) ─────────────────


def anthropic_usage(u: Usage, usage: dict) -> None:
    """``input_tokens`` already excludes cache reads and writes."""
    if not usage:
        return
    u.has_usage = True
    if "input_tokens" in usage:
        u.input = _int(usage.get("input_tokens"))
    if "cache_read_input_tokens" in usage:
        u.cache_read = _int(usage.get("cache_read_input_tokens"))
    creation = _dict(usage.get("cache_creation"))
    if creation:
        u.cache_write_5m = _int(creation.get("ephemeral_5m_input_tokens"))
        u.cache_write_1h = _int(creation.get("ephemeral_1h_input_tokens"))
    elif "cache_creation_input_tokens" in usage:
        u.cache_write_5m = _int(usage.get("cache_creation_input_tokens"))
    if "output_tokens" in usage:
        u.output = _int(usage.get("output_tokens"))
    searches = _int(_dict(usage.get("server_tool_use")).get("web_search_requests"))
    if searches:
        u.units, u.unit_kind = float(searches), "web_search_call"
    u.service_tier = _str(usage.get("service_tier")) or u.service_tier


def parse_anthropic_message(u: Usage, data: dict) -> None:
    u.response_id = _str(data.get("id")) or u.response_id
    u.response_model = _str(data.get("model")) or u.response_model
    u.finish_reason = _str(data.get("stop_reason")) or u.finish_reason
    for block in _list(data.get("content")):
        block = _dict(block)
        if block.get("type") in ("tool_use", "server_tool_use"):
            _add_tool(u, block.get("name"))
        text = block.get("text")
        if isinstance(text, str):
            u.output_chars += len(text)
    anthropic_usage(u, _dict(data.get("usage")))


def feed_anthropic_event(u: Usage, event: dict) -> bool:
    """One stream event; True when it carried generated output."""
    kind = event.get("type")
    if kind == "message_start":
        parse_anthropic_message(u, _dict(event.get("message")))
    elif kind == "message_delta":
        u.finish_reason = _str(_dict(event.get("delta")).get("stop_reason")) or u.finish_reason
        anthropic_usage(u, _dict(event.get("usage")))
    elif kind == "content_block_start":
        block = _dict(event.get("content_block"))
        if block.get("type") in ("tool_use", "server_tool_use"):
            _add_tool(u, block.get("name"))
    elif kind == "content_block_delta":
        delta = _dict(event.get("delta"))
        for key in ("text", "thinking", "partial_json"):
            text = delta.get(key)
            if isinstance(text, str):
                u.output_chars += len(text)
        return True
    elif kind == "error":
        u.error_type = _str(_dict(event.get("error")).get("type")) or "stream_error"
    return False


# ── Gemini (AI Studio and Vertex) ──────────────────────────────────────────


def gemini_usage(u: Usage, usage: dict) -> None:
    """``promptTokenCount`` includes cached content; thinking tokens are
    reported apart from candidates."""
    if not usage:
        return
    u.has_usage = True
    prompt = _int(usage.get("promptTokenCount")) + _int(usage.get("toolUsePromptTokenCount"))
    u.cache_read = min(_int(usage.get("cachedContentTokenCount")), prompt)
    u.input = prompt - u.cache_read
    u.output = _int(usage.get("candidatesTokenCount"))
    u.reasoning = _int(usage.get("thoughtsTokenCount"))


def parse_gemini(u: Usage, data: dict) -> bool:
    """One response or stream chunk (usage is cumulative); True when it
    carried generated output."""
    u.response_id = _str(data.get("responseId")) or u.response_id
    u.response_model = _str(data.get("modelVersion")) or u.response_model
    produced = False
    for cand in _list(data.get("candidates")):
        cand = _dict(cand)
        u.finish_reason = _str(cand.get("finishReason")) or u.finish_reason
        for part in _list(_dict(cand.get("content")).get("parts")):
            part = _dict(part)
            call = _dict(part.get("functionCall"))
            if call:
                _add_tool(u, call.get("name"))
                produced = True
            text = part.get("text")
            if isinstance(text, str) and text:
                u.output_chars += len(text)
                produced = True
    gemini_usage(u, _dict(data.get("usageMetadata")))
    return produced


def parse_gemini_embed(u: Usage, data: dict) -> None:
    # The embedding APIs return no token counts; the call is recorded unpriced.
    u.has_usage = False


# ── Others ────────────────────────────────────────────────────────────────


def parse_ollama(u: Usage, data: dict) -> bool:
    u.response_model = _str(data.get("model")) or u.response_model
    message = _dict(data.get("message"))
    text = message.get("content") if message else data.get("response")
    produced = isinstance(text, str) and bool(text)
    if produced:
        u.output_chars += len(text)
    for call in _list(message.get("tool_calls")):
        _add_tool(u, _dict(_dict(call).get("function")).get("name"))
    if data.get("done"):
        u.finish_reason = _str(data.get("done_reason")) or "stop"
        if "prompt_eval_count" in data or "eval_count" in data:
            u.has_usage = True
            u.input = _int(data.get("prompt_eval_count"))
            u.output = _int(data.get("eval_count"))
    return produced


def parse_cohere_chat(u: Usage, data: dict) -> None:
    u.response_id = _str(data.get("id")) or u.response_id
    u.finish_reason = _str(data.get("finish_reason")) or u.finish_reason
    for call in _list(_dict(data.get("message")).get("tool_calls")):
        _add_tool(u, _dict(_dict(call).get("function")).get("name"))
    billed = _dict(_dict(data.get("usage")).get("billed_units"))
    if billed:
        u.has_usage = True
        u.input = _int(billed.get("input_tokens"))
        u.output = _int(billed.get("output_tokens"))


def parse_body(api: str, data: Any) -> Usage:
    """Usage of a complete (non-streamed) response body."""
    u = Usage()
    if isinstance(data, list):  # Gemini's non-SSE stream is a JSON array
        for chunk in data:
            if isinstance(chunk, dict):
                _parse_one(u, api, chunk)
        return u
    if isinstance(data, dict):
        _parse_one(u, api, data)
    return u


def _parse_one(u: Usage, api: str, data: dict) -> bool:
    """Apply one body or chunk; True when it carried generated output."""
    if api in (OPENAI_CHAT, OPENAI_COMPLETIONS):
        before = u.output_chars
        parse_openai_chat(u, data)
        return u.output_chars > before or bool(u.tool_calls)
    if api == OPENAI_RESPONSES:
        parse_openai_responses(u, data)
    elif api == OPENAI_EMBEDDINGS:
        parse_openai_embeddings(u, data)
    elif api == OPENAI_IMAGES:
        parse_openai_images(u, data)
    elif api == ANTHROPIC_MESSAGES:
        parse_anthropic_message(u, data)
    elif api == GEMINI:
        return parse_gemini(u, data)
    elif api == GEMINI_EMBED:
        parse_gemini_embed(u, data)
    elif api == OLLAMA:
        return parse_ollama(u, data)
    elif api == COHERE_CHAT:
        parse_cohere_chat(u, data)
    return False


def feed_event(u: Usage, api: str, event_name: str, data: Any) -> bool:
    """Apply one streamed event (SSE ``data`` or an NDJSON line); True when
    it carried generated output (time to first token)."""
    if not isinstance(data, dict):
        return False
    if api == ANTHROPIC_MESSAGES:
        return feed_anthropic_event(u, data)
    if api == OPENAI_RESPONSES:
        kind = _str(data.get("type")) or event_name
        if kind in ("response.completed", "response.incomplete", "response.failed", "response.created"):
            parse_openai_responses(u, _dict(data.get("response")))
        elif kind == "response.output_text.delta":
            delta = data.get("delta")
            if isinstance(delta, str):
                u.output_chars += len(delta)
            return True
        elif kind == "response.output_item.added":
            item = _dict(data.get("item"))
            if item.get("type") == "function_call":
                _add_tool(u, item.get("name"))
                return True
        elif kind == "error":
            u.error_type = _str(data.get("code")) or "stream_error"
        return False
    if "error" in data and api in (OPENAI_CHAT, OPENAI_COMPLETIONS) and not data.get("choices"):
        u.error_type = _str(_dict(data.get("error")).get("type")) or "stream_error"
        return False
    return _parse_one(u, api, data)


def error_type(status: int, body: bytes | None) -> str:
    """The provider's error type from an error response, else one by status."""
    if body:
        try:
            data = json.loads(body[:64 * 1024])
        except (ValueError, UnicodeDecodeError):
            data = None
        if isinstance(data, list) and data:
            data = data[0]
        err = _dict(data).get("error") if isinstance(data, dict) else None
        if isinstance(err, dict):
            name = _str(err.get("type")) or _str(err.get("code")) or _str(err.get("status"))
            if _ERROR_CODE_RE.match(name):
                return name
        # A free-form error message may quote the request: never sent.
    if status == 429:
        return "rate_limit_error"
    if status >= 500:
        return "server_error"
    return f"http_{status}"

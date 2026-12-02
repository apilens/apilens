"""LLM prompt/reply content capture (P8.2, opt-in ``capture_llm_content``).

The golden ``content_cases`` in ``test/fixtures/llm/cases.json`` pin the
exact ``content`` member every SDK sends; no test talks to a provider.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import logging
import re
from pathlib import Path

import httpx
import pytest
from conftest import StubClient
from test_llm_calls import _transport

from apilens.client import ApiLensConfig
from apilens.client._policy import ALLOW_ALL
from apilens.client._sanitize import Redactor
from apilens.client.llm import _content, _http, instrument_llm_calls
from apilens.client.middleware import ApiLensASGIMiddleware, ApiLensWSGIMiddleware


def _expand(value):
    """Fixture shorthand: ``{"$repeat": s, "times": n}`` and ``{"$concat": [...]}``."""
    if isinstance(value, dict):
        if "$repeat" in value:
            return value["$repeat"] * value["times"]
        if "$concat" in value:
            return "".join(_expand(part) for part in value["$concat"])
        return {k: _expand(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_expand(v) for v in value]
    return value


CASES = json.loads((Path(__file__).resolve().parents[3] / "test" / "fixtures" / "llm" / "cases.json").read_text())
CONTENT_CASES = _expand(CASES["content_cases"])
CHAT = CASES["cases"][0]


@pytest.fixture(autouse=True)
def _reset():
    yield
    _http.configure(enabled=False)


def _client(**config) -> StubClient:
    client = StubClient(capture_llm_content=True, **config)
    instrument_llm_calls(client, app_id="svc")
    return client


def _run(case: dict, *, request: dict | None = None) -> None:
    url = f"http://{case['host']}{case['path']}"
    body = request if request is not None else case["request"]
    with httpx.Client(transport=_transport(case)) as http:
        if case["content_type"] != "application/json":
            with http.stream("POST", url, json=body) as response:
                for _ in response.iter_bytes():
                    pass
        else:
            http.post(url, json=body)


def _chat(text: str, **extra) -> dict:
    return {"model": "gpt-4o", "messages": [{"role": "user", "content": text, **extra}]}


@pytest.mark.parametrize("case", CONTENT_CASES, ids=[c["name"] for c in CONTENT_CASES])
def test_golden_content(case):
    client = _client()
    _run(case)
    [record] = client.llm_calls
    assert record.content == case["expect_content"]
    wire = record.to_wire()
    assert wire.get("content") == case["expect_content"]
    assert json.loads(json.dumps(wire)).get("content") == case["expect_content"]


@pytest.mark.parametrize("case", [c for c in CONTENT_CASES if c["content_type"] != "application/json"],
                         ids=lambda c: c["name"])
def test_golden_content_async_stream(case):
    client = _client()

    async def run() -> None:
        url = f"http://{case['host']}{case['path']}"
        async with httpx.AsyncClient(transport=_transport(case, is_async=True)) as http, \
                http.stream("POST", url, json=case["request"]) as r:
            async for _ in r.aiter_bytes():
                pass

    asyncio.run(run())
    assert client.llm_calls[0].content == case["expect_content"]


def test_off_by_default():
    client = StubClient()
    instrument_llm_calls(client, app_id="svc")
    _run(CHAT)
    [record] = client.llm_calls
    assert record.content is None and "content" not in record.to_wire()


@pytest.mark.parametrize(("raw", "on"), [("true", True), ("1", True), ("yes", True), ("false", False)])
def test_env_var(monkeypatch, raw, on):
    monkeypatch.setenv("APILENS_CAPTURE_LLM_CONTENT", raw)
    assert ApiLensConfig(api_key="k").capture_llm_content is on
    # An explicit option wins over the env var.
    assert ApiLensConfig(api_key="k", capture_llm_content=not on).capture_llm_content is (not on)


def test_env_var_turns_capture_on(monkeypatch):
    monkeypatch.setenv("APILENS_CAPTURE_LLM_CONTENT", "true")
    config = ApiLensConfig(api_key="k")
    client = StubClient(capture_llm_content=config.capture_llm_content)
    instrument_llm_calls(client)
    _run(CHAT)
    assert client.llm_calls[0].content["messages"]


# ── Sampling (D3): the call is always sent, its content only when sampled in ──


class _Client(StubClient):
    def policy(self, app_id: str = ""):
        return ALLOW_ALL

    def register_app(self, *args, **kwargs) -> None:
        pass


def _llm(request: dict | None = None, calls: int = 1) -> None:
    def handler(request):
        return httpx.Response(200, headers={"content-type": "application/json"}, content=json.dumps(CHAT["body"]).encode())

    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        for _ in range(calls):
            http.post("https://api.openai.com/v1/chat/completions", json=request or CHAT["request"])


def _asgi(client, status: int, work=_llm, **options) -> None:
    async def app(scope, receive, send):
        work()
        await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"text/plain")]})
        await send({"type": "http.response.body", "body": b"ok"})

    mw = ApiLensASGIMiddleware(app, client, app_id="shop", capture_spans=False, **options)

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        pass

    asyncio.run(mw({"type": "http", "method": "GET", "path": "/ask", "query_string": b"", "headers": [],
                    "client": ("203.0.113.1", 5)}, receive, send))


def _wsgi(client, status: int, work=_llm, **options) -> None:
    def app(environ, start_response):
        work()
        start_response(f"{status} X", [("Content-Type", "text/plain")])
        return [b"ok"]

    mw = ApiLensWSGIMiddleware(app, client, app_id="shop", capture_spans=False, **options)
    environ = {"REQUEST_METHOD": "GET", "PATH_INFO": "/ask", "QUERY_STRING": "", "REMOTE_ADDR": "203.0.113.1",
               "SERVER_NAME": "x", "SERVER_PORT": "80", "wsgi.url_scheme": "http", "wsgi.input": io.BytesIO(b"")}
    b"".join(mw(environ, lambda *a, **k: None))


@pytest.mark.parametrize("serve", [_asgi, _wsgi], ids=["asgi", "wsgi"])
# Content is never built for a request sampled out when it started: a later
# error keeps the request (and its spans) but cannot bring the prompt back.
@pytest.mark.parametrize(("rate", "status", "kept"), [(1.0, 200, True), (0.0, 200, False), (0.0, 500, False)])
def test_content_follows_the_sample_decision(serve, rate, status, kept):
    client = _Client(capture_llm_content=True)
    serve(client, status, sample_rate=rate)
    [record] = client.llm_calls  # the call itself is never sampled
    assert record.attribution == "request" and record.input_tokens == 200
    assert (record.content is not None) is kept


@pytest.mark.parametrize("serve", [_asgi, _wsgi], ids=["asgi", "wsgi"])
def test_sampled_out_request_builds_no_content(serve, monkeypatch):
    built: list[str] = []
    monkeypatch.setattr(_content, "request_messages", lambda *a: built.append("request") or [])
    monkeypatch.setattr(_content.Reply, "body", lambda *a: built.append("reply"))
    client = _Client(capture_llm_content=True)
    serve(client, 500, sample_rate=0.0)
    assert built == [] and client.llm_calls[0].content is None


def test_request_body_is_parsed_when_the_call_starts(monkeypatch):
    """The raw request bytes are not held for content until the call ends."""
    parsed: list[int] = []
    seen_at_send: list[int] = []
    real = _content.request_messages
    monkeypatch.setattr(_content, "request_messages", lambda *a: parsed.append(1) or real(*a))
    client = _client()

    def handler(request):
        seen_at_send.append(len(parsed))
        return httpx.Response(200, headers={"content-type": "application/json"}, content=json.dumps(CHAT["body"]).encode())

    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        http.post("https://api.openai.com/v1/chat/completions", json=CHAT["request"])
    assert seen_at_send == [1] and client.llm_calls[0].content["messages"]


class _DropClient(_Client):
    def __init__(self, **config) -> None:
        super().__init__(**config)
        self.content_drops: list[tuple[str, int]] = []

    def count_llm_content_drops(self, app_id: str, count: int = 1) -> None:
        self.content_drops.append((app_id, count))


@pytest.mark.parametrize("serve", [_asgi, _wsgi], ids=["asgi", "wsgi"])
def test_held_content_is_bounded_per_request(serve):
    # Each call holds about 256 KiB of content (four capped messages); 1 MiB fits three.
    big = {"model": "gpt-4o", "messages": [{"role": "user", "content": "x" * 70_000} for _ in range(4)]}
    client = _DropClient(capture_llm_content=True)
    serve(client, 200, work=lambda: _llm(big, calls=6), sample_rate=1.0)
    assert len(client.llm_calls) == 6  # the calls always go
    kept = [r.content is not None for r in client.llm_calls]
    assert kept == [True, True, True, False, False, False]
    assert sum(n for _, n in client.content_drops) == 3 and client.content_drops[0][0] == "shop"


def test_held_content_drops_reach_the_client_counters():
    from apilens.client.client import ApiLensClient

    client = ApiLensClient(ApiLensConfig(api_key="k", send_heartbeat=False, send_metadata=False), start_worker=False)
    client.count_llm_content_drops("shop", 2)
    assert client.drop_counts()["llm_content_overflow"] == 2 and client.dropped_count == 0


@pytest.mark.parametrize("sampled", [True, False])
def test_unrecorded_request_keeps_content_only_when_sampled_in(sampled):
    """A request that is never stamped (excluded, capture failed) flushes its
    calls when it ends; their content follows the request-time decision."""
    from apilens.client.trace import (
        begin_request_trace,
        end_request_trace,
        reset_detail_sampled,
        set_detail_sampled,
    )

    client = _client()
    *_, token = begin_request_trace(None)
    sampled_token = set_detail_sampled(sampled)
    try:
        _llm()
    finally:
        reset_detail_sampled(sampled_token)
        end_request_trace(token)
    [record] = client.llm_calls
    assert record.attribution == "none" and (record.content is not None) is sampled


def test_stamp_without_a_decision_keeps_content():
    from apilens.client.llm import stamp_request
    from apilens.client.trace import begin_request_trace, end_request_trace

    client = _client()
    *_, token = begin_request_trace(None)
    try:
        _llm()
        stamp_request(client, method="GET", path="/x", app_id="svc", environment="test")
    finally:
        end_request_trace(token)
    [record] = client.llm_calls
    assert record.attribution == "request" and record.content is not None


# ── Caps, markers and redaction ──────────────────────────────────────────


def test_per_string_cap():
    client = _client()
    _run(CHAT, request=_chat("a" * 70_000))
    content = client.llm_calls[0].content
    msg = content["messages"][0]
    assert msg["text"] == "a" * 65536 + "…[truncated]" and msg["truncated"] is True
    assert content["truncated"] is True
    assert "truncated" not in content["reply"]


def test_per_call_cap_keeps_reply_system_and_newest():
    messages = [{"role": "system", "text": "s" * 6}] + [{"role": "user", "text": c * 65536} for c in "abcde"]
    built = _content.build(messages, {"role": "assistant", "text": "r" * 10}, None)
    texts = [m["text"] for m in built["messages"]]
    # Reply (10) and system (6) first, then e, d, c whole: 65520 left for b, none for a.
    assert texts[0] == "s" * 6
    assert texts[3:] == ["c" * 65536, "d" * 65536, "e" * 65536]
    assert texts[2] == "b" * 65520 + "…[truncated]"
    assert texts[1] == "…[truncated]"
    assert [m.get("truncated", False) for m in built["messages"]] == [False, True, True, False, False, False]
    assert built["reply"] == {"role": "assistant", "text": "r" * 10} and built["truncated"] is True


def test_first_message_counts_as_system_only_when_it_is_one():
    messages = [{"role": "user", "text": "u" * 65536}] + [{"role": "user", "text": c * 65536} for c in "abcd"]
    texts = [m["text"] for m in _content.build(messages, None, None)["messages"]]
    assert texts[0] == "…[truncated]" and texts[1:] == [c * 65536 for c in "abcd"]


def test_cut_never_splits_a_code_point():
    # "é" is 2 bytes: 65535 bytes of "a" then "é" straddles the 65536 limit.
    built = _content.build([{"role": "user", "text": "a" * 65535 + "é" * 3}], None, None)
    text = built["messages"][0]["text"]
    assert text == "a" * 65535 + "…[truncated]"
    text.encode("utf-8")
    built = _content.build([{"role": "user", "text": "€" * 30000}], None, None)  # 3 bytes each
    assert built["messages"][0]["text"] == "€" * 21845 + "…[truncated]"


@pytest.mark.parametrize("size", [1, 2, 3, 1024 * 3 // 4 * 4, 1366, 1368, 4000])
def test_media_marker_math(size):
    b64 = "A" * size
    kb = max(1, -(-((size * 3) // 4) // 1024))
    h = hashlib.sha256(b64.encode()).hexdigest()[:12]
    assert _content.media("image", b64) == f"[image {kb} KB sha256:{h}]"
    assert _content.media("image", "data:image/png;base64," + b64) == f"[image {kb} KB sha256:{h}]"


def test_media_marker_from_raw_bytes():
    raw = bytes(range(256)) * 5
    b64 = base64.b64encode(raw).decode()
    assert _content.media("file", raw) == _content.media("file", b64) == (
        f"[file 2 KB sha256:{hashlib.sha256(b64.encode()).hexdigest()[:12]}]")


def test_remote_media_keeps_no_url():
    client = _client()
    request = {"model": "gpt-4o", "messages": [{"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": "https://cdn.example/x.png?sig=SECRET"}},
        {"type": "input_audio", "input_audio": {"data": "UklGRg==", "format": "wav"}},
        {"type": "file", "file": {"file_id": "file-1"}},
    ]}]}
    _run(CHAT, request=request)
    text = client.llm_calls[0].content["messages"][0]["text"]
    assert text.split("\n")[0] == "[image]" and text.split("\n")[1].startswith("[audio 1 KB sha256:")
    assert text.split("\n")[2] == "[file]" and "SECRET" not in text


def test_user_body_field_patterns_apply_to_tool_arguments():
    client = StubClient(capture_llm_content=True)
    instrument_llm_calls(client, redactor=Redactor(body_fields=[r"^account_no$"]))
    request = {"model": "gpt-4o", "messages": [
        {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "type": "function", "function": {
            "name": "pay", "arguments": '{"account_no": "12345678", "amount": 5}'}}]},
        {"role": "tool", "tool_call_id": "c1", "content": '{"account_no":"12345678","ok":true}'},
        {"role": "user", "content": "my account_no is 12345678, key AKIAABCDEFGHIJKLMNOP"},
    ]}
    _run(CHAT, request=request)
    messages = client.llm_calls[0].content["messages"]
    assert messages[0]["tool_calls"][0]["arguments"] == '{"account_no":"[redacted]","amount":5}'
    assert messages[1]["text"] == '{"account_no":"[redacted]","ok":true}'
    # Plain text gets only the regex (not the field rules).
    assert messages[2]["text"] == "my account_no is 12345678, key [redacted]"


def test_json_texts_are_redacted_value_by_value():
    built = _content.build([
        # A JSON string, an array and an object in plain (non-tool) messages: values
        # are decoded so a key right after an escape is found; no body-field rules.
        {"role": "user", "text": '"line\\nsk-proj-abcdefghijklmnop1234"'},
        {"role": "user", "text": '["a\\tghp_abcdefghijklmnopqrstuvwx1234", 1, null]'},
        {"role": "assistant", "text": '{"password": "hunter2", "k": "x\\u000aAKIAABCDEFGHIJKLMNOP"}'},
        # Untouched JSON keeps its bytes; numbers and plain text are left as they are.
        {"role": "user", "text": '{ "a" : 1 }'},
        {"role": "user", "text": "42"},
        {"role": "tool", "text": '{"password": "hunter2", "ctl": "\\u0001"}'},
    ], None, Redactor())
    texts = [m["text"] for m in built["messages"]]
    assert texts == [
        '"line\\n[redacted]"',
        '["a\\t[redacted]",1,null]',
        '{"password":"hunter2","k":"x\\n[redacted]"}',
        '{ "a" : 1 }',
        "42",
        '{"password":"[redacted]","ctl":"\\u0001"}',
    ]


def test_secret_regex():
    text = ("a@b.co sk-ant-api03-abcdefghijklmnop ghp_abcdefghijklmnopqrstuvwxyz "
            "xoxb-1234567890-abc eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl keep sk-short")
    want = "[redacted] [redacted] [redacted] [redacted] [redacted] keep sk-short"
    assert _content.SECRET_RE.sub("[redacted]", text) == want
    assert _content.redact_secrets(text) == want


def test_secret_regex_is_ascii():
    # \b next to a non-ASCII letter behaves as in JS, Java and RE2: é is not a word character.
    assert _content.redact_secrets("éAKIAABCDEFGHIJKLMNOP") == "é[redacted]"
    assert _content.redact_secrets("AKIAABCDEFGHIJKLMNOPé") == "[redacted]é"
    assert _content.redact_secrets("ésk-abcdefghijklmnop12") == "é[redacted]"
    assert _content.redact_secrets("xAKIAABCDEFGHIJKLMNOP") == "xAKIAABCDEFGHIJKLMNOP"


# The contract's pattern and escape rule, written out independently of the SDK.
_CONTRACT_SECRET = re.compile(
    r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}"
    r"|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}"
    r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
    re.ASCII,
)
_CONTRACT_ESCAPE = re.compile(r"\\(?:[nrtbf]|u[0-9A-Fa-f]{4})")


def _contract_scan(text: str) -> str:
    view = _CONTRACT_ESCAPE.sub(lambda m: " " * len(m.group()), text)
    out, last = [], 0
    for m in _CONTRACT_SECRET.finditer(view):
        out += [text[last:m.start()], "[redacted]"]
        last = m.end()
    return "".join(out) + text[last:]


_PIECES = ["a", "Z", "9", "_", "-", ".", "@", "%", "+", "sk-", "pk-", "rk-", "AKIA", "ghp_", "xoxb-", "eyJ",
           "sk_live_", "rk_test_", "pk_", "AIza", "\\n", "\\u000A", "\\u00", "\\", "\\\\", "\\x",
           "co", "é", " ", "ABCDEFGH", "abcdefgh12"]


@pytest.mark.parametrize("seed", range(4))
def test_linear_redaction_equals_the_regex(seed):
    import random

    rnd = random.Random(seed)
    for _ in range(1500):
        text = "".join(rnd.choice(_PIECES) for _ in range(rnd.randint(0, 60)))
        want = _contract_scan(text)
        assert _content.redact_secrets(text) == want, text
        # The long-token scanner, forced on every token whatever its length.
        assert _content.redact_secrets(text, short=0) == want, text
    for _ in range(40):  # long tokens, where the scanner is the one used
        text = "".join(rnd.choice(_PIECES[:-3]) for _ in range(rnd.randint(200, 600)))
        assert _content.redact_secrets(text) == _contract_scan(text), text


def test_a_json_escape_is_a_word_boundary():
    assert _content.redact_secrets("done\\nsk-proj-abcdefghijklmnop1234") == "done\\n[redacted]"
    assert _content.redact_secrets("x\\u000AAKIAABCDEFGHIJKLMNOP") == "x\\u000A[redacted]"
    assert _content.redact_secrets("t\\tghp_abcdefghijklmnopqrstuvwx1234") == "t\\t[redacted]"
    # Not an escape: the backslash alone is a boundary already, "\\q" is not one.
    assert _content.redact_secrets("a\\qsk-proj-abcdefghijklmnop1234") == "a\\qsk-proj-abcdefghijklmnop1234"


def test_stripe_and_google_keys():
    text = "sk_live_abcdefghij1234 rk_test_ZYXWVUTSRQ9876 pk_live_short AIzaSyA1234567890abcdefghijklmnopqrstuv!"
    assert _content.redact_secrets(text) == "[redacted] [redacted] pk_live_short [redacted]!"
    assert _content.redact_secrets("AIza" + "b" * 34) == "AIza" + "b" * 34  # 35 needed


def test_json_walk_scans_keys_and_nested_json():
    built = _content.build([
        {"role": "user", "text": '{"jane@example.com": 1}'},
        # JSON inside a string is decoded and walked (body-field rules too, for tool results).
        {"role": "tool", "text": '{"t": "{\\"token\\": \\"abc\\", \\"n\\": \\"y\\\\nsk-proj-abcdefghijklmnop1234\\"}"}'},
        # Unchanged nested JSON keeps its bytes, and so does the whole text.
        {"role": "tool", "text": '{"t": "{ \\"a\\" : 1 }"}'},
        # A string that looks like JSON but is not is scanned as text.
        {"role": "user", "text": '["{not json sk-proj-abcdefghijklmnop1234"]'},
    ], None, Redactor())
    assert [m["text"] for m in built["messages"]] == [
        '{"[redacted]":1}',
        '{"t":"{\\"token\\":\\"[redacted]\\",\\"n\\":\\"y\\\\n[redacted]\\"}"}',
        '{"t": "{ \\"a\\" : 1 }"}',
        '["{not json [redacted]"]',
    ]


def test_nested_json_is_decoded_three_levels_deep():
    def wrap(value, times):
        for _ in range(times):
            value = json.dumps({"v": value})
        return value

    secret = "x\\nsk-proj-abcdefghijklmnop1234"  # raw backslash-n: still a boundary at any depth
    for levels in (1, 2, 3, 4):
        text = wrap(secret, levels)
        out = _content.build([{"role": "user", "text": text}], None, None)["messages"][0]["text"]
        assert "sk-proj" not in out, levels


@pytest.mark.parametrize("text", [
    "a" * 1_000_000,
    "-eyJ" * 250_000,
    "-eyJ" * 250_000 + ".",
    "-eyJ" * 125_000 + "." + "x" * 300_000 + ".",
    "a" * 500_000 + "@" + "b" * 500_000,
    "a@" * 300_000,
    "sk-a-" * 200_000,
], ids=lambda t: f"{t[:6]}..{len(t)}")
def test_redaction_is_linear(text):
    import time

    started = time.perf_counter()
    _content.redact_secrets(text)
    assert time.perf_counter() - started < 0.5


# ── Failure safety and logging ────────────────────────────────────────────


def test_a_content_failure_drops_only_content(monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("content bug")

    client = _client()
    monkeypatch.setattr(_content, "build", boom)
    _run(CHAT)
    stream = next(c for c in CONTENT_CASES if c["content_type"] == "text/event-stream")
    monkeypatch.setattr(_content.Reply, "event", boom)
    _run(stream)
    first, second = client.llm_calls
    assert first.content is None and first.input_tokens == 200 and first.status == "ok"
    assert second.content is None and second.output_tokens > 0


def test_unparseable_request_body_sends_no_content():
    client = _client()
    with httpx.Client(transport=_transport(CHAT)) as http:
        http.post("http://api.openai.com/v1/chat/completions", content=b"{not json")
    [record] = client.llm_calls
    assert record.content is None and record.status == "ok"


def test_nothing_is_logged(caplog, monkeypatch):
    caplog.set_level(logging.DEBUG)
    client = _client()
    secret = "the-launch-code-is-4711"
    for case in CONTENT_CASES:
        _run(case)
    _run(CHAT, request=_chat(secret))
    monkeypatch.setattr(_content, "build", lambda *a, **k: (_ for _ in ()).throw(ValueError(secret)))
    _run(CHAT, request=_chat(secret))
    assert len(client.llm_calls) == len(CONTENT_CASES) + 2
    assert secret not in caplog.text and "Transcribe" not in caplog.text and "Paris" not in caplog.text


def test_queue_size_counts_content():
    from apilens.client.client import estimate_record_bytes

    client = _client()
    _run(CHAT, request=_chat("x" * 5000))
    assert estimate_record_bytes(client.llm_calls[0]) >= 5000


# ── Shapes the golden cases do not cover ─────────────────────────────────


def _reply(api: str, events: list) -> dict | None:
    reply = _content.Reply(api)
    for event in events:
        reply.event("", event)
    return reply.message()


def test_anthropic_stream_tool_input_is_compact_json():
    assert _reply("anthropic_messages", [
        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "hmm"}},
        {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "Let me look"}},
        {"type": "content_block_start", "index": 2,
         "content_block": {"type": "tool_use", "id": "tu_1", "name": "find", "input": {}}},
        {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": '{"q": '}},
        {"type": "content_block_delta", "index": 2, "delta": {"type": "input_json_delta", "partial_json": '"é"}'}},
    ]) == {"role": "assistant", "text": "Let me look",
           "tool_calls": [{"id": "tu_1", "name": "find", "arguments": '{"q":"é"}'}]}


def test_gemini_stream_concatenates_chunks():
    def chunk(text):
        return {"candidates": [{"content": {"role": "model", "parts": [{"text": text}]}}]}

    call = {"candidates": [{"content": {"parts": [{"functionCall": {"name": "f", "args": {"a": 1}}}]}}]}
    assert _reply("gemini", [chunk("Bon"), chunk("jour"), call]) == {
        "role": "assistant", "text": "Bonjour", "tool_calls": [{"id": "", "name": "f", "arguments": '{"a":1}'}]}


def test_responses_input_items():
    messages = _content.request_messages("openai_responses", {"input": [
        {"role": "developer", "content": "rules"},
        {"role": "user", "content": [{"type": "input_text", "text": "look"},
                                     {"type": "input_image", "image_url": "https://x/y.png"}]},
        {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "c1", "output": "done"},
        {"type": "reasoning", "summary": []},
    ]})
    assert messages == [
        {"role": "system", "text": "rules"},
        {"role": "user", "text": "look\n[image]"},
        {"role": "assistant", "text": "", "tool_calls": [{"id": "c1", "name": "f", "arguments": "{}"}]},
        {"role": "tool", "text": "done", "tool_call_id": "c1"},
    ]


def test_anthropic_tool_results_come_before_the_users_text():
    messages = _content.request_messages("anthropic_messages", {"messages": [{"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "a", "content": [{"type": "text", "text": "r1"}]},
        {"type": "tool_result", "tool_use_id": "b", "content": "r2"},
        {"type": "text", "text": "and now?"},
    ]}]})
    assert [(m["role"], m["text"], m.get("tool_call_id")) for m in messages] == [
        ("tool", "r1", "a"), ("tool", "r2", "b"), ("user", "and now?", None)]


def test_bedrock_converse_content():
    boto3 = pytest.importorskip("boto3")
    from botocore.stub import Stubber

    client = _Client(capture_llm_content=True)
    instrument_llm_calls(client, app_id="svc")
    bedrock = boto3.client("bedrock-runtime", region_name="us-east-1", aws_access_key_id="x", aws_secret_access_key="y")
    image = bytes(range(256)) * 4  # 1024 bytes -> 1368 base64 chars -> 1026 bytes -> 2 KB
    messages = [
        {"role": "user", "content": [{"text": "what is this? ops@acme.io"},
                                     {"image": {"format": "png", "source": {"bytes": image}}}]},
        {"role": "assistant", "content": [{"toolUse": {"toolUseId": "t1", "name": "lookup", "input": {"id": 7}}}]},
        {"role": "user", "content": [{"toolResult": {"toolUseId": "t1", "content": [{"json": {"token": "abc"}}]}}]},
    ]
    with Stubber(bedrock) as stub:
        stub.add_response("converse", {
            "output": {"message": {"role": "assistant", "content": [{"text": "A gradient."}]}},
            "stopReason": "end_turn", "usage": {"inputTokens": 3, "outputTokens": 2, "totalTokens": 5},
            "metrics": {"latencyMs": 1},
        })
        bedrock.converse(modelId="m", system=[{"text": "Be brief."}], messages=messages)
    b64 = base64.b64encode(image).decode()
    marker = f"[image 2 KB sha256:{hashlib.sha256(b64.encode()).hexdigest()[:12]}]"
    assert client.llm_calls[0].content == {"messages": [
        {"role": "system", "text": "Be brief."},
        {"role": "user", "text": f"what is this? [redacted]\n{marker}"},
        {"role": "assistant", "text": "", "tool_calls": [{"id": "t1", "name": "lookup", "arguments": '{"id":7}'}]},
        {"role": "tool", "text": '{"token":"[redacted]"}', "tool_call_id": "t1"},
    ], "reply": {"role": "assistant", "text": "A gradient."}, "truncated": False}


def test_bedrock_converse_stream_reply():
    assert _reply("bedrock", [
        {"messageStart": {"role": "assistant"}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "Hi "}}},
        {"contentBlockDelta": {"contentBlockIndex": 0, "delta": {"text": "there"}}},
        {"contentBlockStart": {"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "t", "name": "f"}}}},
        {"contentBlockDelta": {"contentBlockIndex": 1, "delta": {"toolUse": {"input": '{"a": 1}'}}}},
    ]) == {"role": "assistant", "text": "Hi there", "tool_calls": [{"id": "t", "name": "f", "arguments": '{"a":1}'}]}

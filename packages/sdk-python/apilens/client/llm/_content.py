"""Prompt and reply content of an LLM call (P8.2, opt-in ``capture_llm_content``).

Normalises a provider's request messages and reply into one shape (the
``content`` member of a call record): base64 media become markers, text is
redacted (body-field rules on JSON, then a regex for emails and API keys)
and capped. The shared contract and ``content_cases`` in
``test/fixtures/llm/cases.json`` pin the exact output for every SDK.

Nothing here logs: prompts and replies must never reach a log line.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any

from .._sanitize import REDACTED, Redactor
from . import _providers as p

MAX_STRING_BYTES = 65536
MAX_CALL_BYTES = 262144
TRUNCATED = "…[truncated]"
# A streamed block keeps growing past the per-string cap only to be cut:
# stop collecting once it holds more characters (hence bytes) than the cap.
_COLLECT_CHARS = MAX_STRING_BYTES + 16

# The contract's redaction regex. ASCII so ``\b`` treats a non-ASCII letter as
# JS, Java and RE2 do. It backtracks quadratically on long runs (no ``@``
# after a long local part, repeated ``-eyJ``), so :func:`redact_secrets`
# applies it only to short tokens and scans long ones in linear time.
SECRET_RE = re.compile(
    r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}"
    r"|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}"
    r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
    re.ASCII,
)
# A JSON escape (``\n``, ``\u000a``, ...) is a word boundary: the pattern runs
# on a view of the text with each escape blanked to as many spaces.
_ESCAPE_RE = re.compile(r"\\(?:[nrtbf]|u[0-9A-Fa-f]{4})")
# Every character a match can hold. The characters around such a token are
# never ASCII word characters, so a match never crosses a token edge and
# ``\b`` sees the same thing inside the token as in the whole text.
_TOKEN_RE = re.compile(r"[A-Za-z0-9._%+@-]+")
_SHORT_TOKEN = 128
_KEYS = r"sk-|pk-|rk-|(?:sk|pk|rk)_(?:live|test)_|AKIA|AIza|gh[pousr]_|xox[abprs]-"
_PREFIX_RE = re.compile(rf"\b(?:{_KEYS}|eyJ)", re.ASCII)
_PREFIX_NO_JWT_RE = re.compile(rf"\b(?:{_KEYS})", re.ASCII)
_K = re.compile(r"[A-Za-z0-9_-]*")
_ALNUM = re.compile(r"[A-Za-z0-9]*")
_XOX = re.compile(r"[A-Za-z0-9-]*")
_DOMAIN = re.compile(r"[A-Za-z0-9.-]*")
_ALPHA = re.compile(r"[A-Za-z]*")
_AKIA_TAIL = re.compile(r"[0-9A-Z]{16}(?![A-Za-z0-9_])")


def redact_secrets(text: str, short: int = _SHORT_TOKEN) -> str:
    """Each ``SECRET_RE`` match in the escape-blanked view of ``text`` becomes
    ``[redacted]``, in linear time: tokens up to ``short`` characters go
    through the regex, longer ones through :func:`_scan`."""
    view = _ESCAPE_RE.sub(lambda m: " " * len(m.group()), text) if "\\" in text else text
    out: list[str] = []
    last = 0
    for tok in _TOKEN_RE.finditer(view):
        token, base = tok.group(), tok.start()
        if len(token) <= short:
            spans = ((m.start(), m.end()) for m in SECRET_RE.finditer(token))
        else:
            spans = ((a, b) for a, b, hit in _scan(token) if hit)
        for a, b in spans:
            out += (text[last:base + a], REDACTED)
            last = base + b
    out.append(text[last:])
    return "".join(out)


class _Runs:
    """End of the run of ``pattern`` starting at a position, remembered so
    candidates inside one run share a single scan."""

    __slots__ = ("end", "pattern", "start", "text")

    def __init__(self, text: str, pattern: re.Pattern) -> None:
        self.text, self.pattern, self.start, self.end = text, pattern, -1, -1

    def __call__(self, i: int) -> int:
        if not (self.start <= i <= self.end):
            self.start, self.end = i, self.pattern.match(self.text, i).end()
        return self.end


def _scan(t: str):
    """Spans ``(start, end, is_match)`` of one long token, as ``SECRET_RE``
    (leftmost match, alternatives in order) would find them."""
    n = len(t)
    # Emails, by their '@': the local part is the run back to the previous '@'
    # (any start in it reaches this '@'); the domain is the longest
    # ``[A-Za-z0-9.-]+\.[A-Za-z]{2,}`` after it.
    emails = []
    at = t.find("@")
    while at != -1:
        local = t.rfind("@", 0, at) + 1
        k = _DOMAIN.match(t, at + 1).end()
        for dot in range(k - 1, at + 1, -1):
            if t[dot] == "." and dot + 2 < n and t[dot + 1:dot + 3].isalpha():  # the token is ASCII
                if local < at:
                    emails.append((local, at, _ALPHA.match(t, dot + 1).end()))
                break
        at = t.find("@", at + 1)
    # One cache per run kind (and per JWT segment), so no lookup evicts another's.
    runs = tuple(_Runs(t, pattern) for pattern in (_K, _ALNUM, _XOX, _K, _K))
    prefixes = (_PREFIX_RE if "." in t else _PREFIX_NO_JWT_RE).finditer(t)
    prefix = next(prefixes, None)
    e = pos = 0
    while True:
        while e < len(emails) and emails[e][1] <= pos:
            e += 1
        while prefix is not None and prefix.start() < pos:
            prefix = next(prefixes, None)
        email_at = max(pos, emails[e][0]) if e < len(emails) else n
        if prefix is None and email_at >= n:
            break
        if prefix is None or email_at <= prefix.start():
            start, end = email_at, emails[e][2]
        else:
            start, end = prefix.start(), _key_end(t, prefix, runs)
            if end < 0:
                prefix = next(prefixes, None)
                continue
        if start > pos:
            yield pos, start, False
        yield start, end, True
        pos = end
    if pos < n:
        yield pos, n, False


def _key_end(t: str, m: re.Match, runs: tuple[_Runs, ...]) -> int:
    """End of the key match at prefix ``m``, or -1."""
    k_run, alnum_run, xox_run, seg2_run, seg3_run = runs
    q = m.end()
    head = m.group()
    if head[0] in "spr" and head[2] == "-":
        end = k_run(q)
        return end if end - q >= 16 else -1
    if head[0] in "spr":  # Stripe: sk_live_, rk_test_, ...
        end = alnum_run(q)
        return end if end - q >= 10 else -1
    if head == "AKIA":
        return q + 16 if _AKIA_TAIL.match(t, q) else -1
    if head == "AIza":
        return q + 35 if k_run(q) - q >= 35 else -1
    if head[0] == "g":
        end = alnum_run(q)
        return end if end - q >= 20 else -1
    if head[0] == "x":
        end = xox_run(q)
        return end if end - q >= 10 else -1
    a = k_run(q)  # eyJ: three dot-separated segments of 8+
    if a - q < 8 or a >= len(t) or t[a] != ".":
        return -1
    b = seg2_run(a + 1)
    if b - a - 1 < 8 or b >= len(t) or t[b] != ".":
        return -1
    c = seg3_run(b + 1)
    return c if c - b - 1 >= 8 else -1

# APIs whose calls carry chat content (Bedrock Converse is handled by ``_bedrock``).
CHAT_APIS = frozenset({p.OPENAI_CHAT, p.OPENAI_RESPONSES, p.ANTHROPIC_MESSAGES, p.GEMINI, p.OLLAMA, p.COHERE_CHAT})
_ROLES = {"system": "system", "developer": "system", "user": "user", "assistant": "assistant", "model": "assistant",
          "tool": "tool", "function": "tool"}

_d, _l, _s = p._dict, p._list, p._str


def compact(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def media(kind: str, payload: Any) -> str:
    """``[<kind> <KB> KB sha256:<h12>]`` for a base64 payload (or data URL, or raw bytes)."""
    if isinstance(payload, (bytes, bytearray)):
        b64 = base64.b64encode(bytes(payload)).decode("ascii")
    else:
        b64 = str(payload or "")
        if b64.startswith("data:") and "," in b64:
            b64 = b64.split(",", 1)[1]
    kb = max(1, ((len(b64) * 3) // 4 + 1023) // 1024)
    return f"[{kind} {kb} KB sha256:{hashlib.sha256(b64.encode('ascii', 'replace')).hexdigest()[:12]}]"


def _url_media(kind: str, url: Any) -> str:
    url = _s(url)
    return media(kind, url) if url.startswith("data:") else f"[{kind}]"


def _msg(role: str, parts: list[str] | None = None, **extra: Any) -> dict:
    return {"role": role, "text": "\n".join(parts or []), **extra}


def _call(name: Any, arguments: Any, call_id: Any = "") -> dict:
    return {"id": _s(call_id), "name": _s(name), "arguments": compact(arguments if arguments is not None else {})}


# ── Requests ──────────────────────────────────────────────────────────────


def request_messages(api: str, data: Any) -> list[dict] | None:
    """The input messages of a request body; None when the call carries no chat content."""
    if not isinstance(data, dict):
        return None
    if api in (p.OPENAI_CHAT, p.COHERE_CHAT) or (api == p.OLLAMA and "messages" in data):
        return [m for raw in _l(data.get("messages")) if (m := _openai_message(_d(raw)))]
    if api == p.OPENAI_RESPONSES:
        return _responses_input(data)
    if api == p.ANTHROPIC_MESSAGES:
        return _anthropic_request(data)
    if api == p.GEMINI:
        return _gemini_request(data)
    return None


def _openai_parts(content: Any) -> list[str]:
    if isinstance(content, str):
        return [content]
    out: list[str] = []
    for part in _l(content):
        part = _d(part)
        kind = part.get("type")
        if kind in ("text", "input_text", "output_text"):
            out.append(_s(part.get("text")))
        elif kind == "image_url":
            out.append(_url_media("image", _d(part.get("image_url")).get("url") or part.get("image_url")))
        elif kind == "input_image":
            out.append(_url_media("image", part.get("image_url")))
        elif kind == "input_audio":
            out.append(media("audio", _d(part.get("input_audio")).get("data")))
        elif kind in ("file", "input_file"):
            f = _d(part.get("file")) or part
            data = _s(f.get("file_data"))
            out.append(media("file", data) if data else "[file]")
    return out


def _openai_message(m: dict) -> dict | None:
    role = _ROLES.get(_s(m.get("role")))
    if not role:
        return None
    parts = _openai_parts(m.get("content"))
    parts += [media("image", img) for img in _l(m.get("images"))]  # Ollama
    msg = _msg(role, parts)
    name = _s(m.get("name")) or _s(m.get("tool_name"))
    if name:
        msg["name"] = name
    if _s(m.get("tool_call_id")):
        msg["tool_call_id"] = m["tool_call_id"]
    calls = [_call(_d(c.get("function")).get("name"), _d(c.get("function")).get("arguments"), c.get("id"))
             for c in map(_d, _l(m.get("tool_calls")))]
    if calls:
        msg["tool_calls"] = calls
    return msg


def _responses_input(data: dict) -> list[dict]:
    out = []
    if _s(data.get("instructions")):
        out.append(_msg("system", [data["instructions"]]))
    raw = data.get("input")
    if isinstance(raw, str):
        out.append(_msg("user", [raw]))
    for item in map(_d, _l(raw)):
        kind = item.get("type")
        if kind == "function_call":
            out.append(_msg("assistant", tool_calls=[_call(item.get("name"), item.get("arguments"), item.get("call_id"))]))
        elif kind == "function_call_output":
            output = item.get("output")
            parts = [output] if isinstance(output, str) else _openai_parts(output)
            out.append(_msg("tool", parts, tool_call_id=_s(item.get("call_id"))))
        elif kind in (None, "message") and _ROLES.get(_s(item.get("role"))):
            out.append(_msg(_ROLES[item["role"]], _openai_parts(item.get("content"))))
    return out


def _anthropic_parts(content: Any, msg: dict, tools: list[dict]) -> list[str]:
    """Text and media of Anthropic blocks; tool_use goes to ``msg``, tool_result to ``tools``."""
    if isinstance(content, str):
        return [content]
    parts: list[str] = []
    for block in map(_d, _l(content)):
        kind = block.get("type")
        source = _d(block.get("source"))
        if kind == "text":
            parts.append(_s(block.get("text")))
        elif kind in ("image", "document"):
            marker = "image" if kind == "image" else "file"
            parts.append(media(marker, source.get("data")) if source.get("type") == "base64" else f"[{marker}]")
        elif kind == "tool_use":
            msg.setdefault("tool_calls", []).append(_call(block.get("name"), block.get("input"), block.get("id")))
        elif kind == "tool_result":
            inner: dict = {}
            tools.append(_msg("tool", _anthropic_parts(block.get("content"), inner, tools),
                              tool_call_id=_s(block.get("tool_use_id"))))
    return parts


def _anthropic_request(data: dict) -> list[dict]:
    out = []
    system = data.get("system")
    if system:
        out.append(_msg("system", _anthropic_parts(system, {}, [])))
    for m in map(_d, _l(data.get("messages"))):
        role = "assistant" if m.get("role") == "assistant" else "user"
        _emit(out, role, lambda msg, tools, m=m: _anthropic_parts(m.get("content"), msg, tools))
    return out


def _emit(out: list[dict], role: str, read) -> None:
    """One provider message: its tool results first, then the message itself
    unless it held only tool results."""
    msg: dict = {}
    tools: list[dict] = []
    parts = read(msg, tools)
    out.extend(tools)
    if parts or msg.get("tool_calls") or not tools:
        out.append(_msg(role, parts, **msg))


def _gemini_parts(parts_in: Any, msg: dict, tools: list[dict]) -> list[str]:
    parts: list[str] = []
    for part in map(_d, _l(parts_in)):
        if part.get("thought") is True:
            continue
        if isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif part.get("inlineData"):
            blob = _d(part["inlineData"])
            mime = _s(blob.get("mimeType"))
            kind = "image" if mime.startswith("image/") else "audio" if mime.startswith("audio/") else "file"
            parts.append(media(kind, blob.get("data")))
        elif part.get("fileData"):
            parts.append("[file]")
        elif part.get("functionCall"):
            call = _d(part["functionCall"])
            msg.setdefault("tool_calls", []).append(_call(call.get("name"), call.get("args")))
        elif part.get("functionResponse"):
            resp = _d(part["functionResponse"])
            tool = _msg("tool", [compact(resp.get("response", {}))])
            if _s(resp.get("name")):
                tool["name"] = resp["name"]
            tools.append(tool)
    return parts


def _gemini_request(data: dict) -> list[dict]:
    out = []
    system = _d(data.get("systemInstruction") or data.get("system_instruction"))
    if system:
        out.append(_msg("system", _gemini_parts(system.get("parts"), {}, [])))
    for c in map(_d, _l(data.get("contents"))):
        role = "assistant" if c.get("role") == "model" else "user"
        _emit(out, role, lambda msg, tools, c=c: _gemini_parts(c.get("parts"), msg, tools))
    return out


def bedrock_messages(params: Any) -> list[dict]:
    """Converse ``system`` + ``messages`` (boto3 params: image bytes are raw)."""
    params = _d(params)
    out = []
    system = [_s(b.get("text")) for b in map(_d, _l(params.get("system"))) if "text" in b]
    if system:
        out.append(_msg("system", system))
    for m in map(_d, _l(params.get("messages"))):
        role = "assistant" if m.get("role") == "assistant" else "user"
        _emit(out, role, lambda msg, tools, m=m: _bedrock_parts(m.get("content"), msg, tools))
    return out


def _bedrock_parts(blocks: Any, msg: dict, tools: list[dict]) -> list[str]:
    parts: list[str] = []
    for block in map(_d, _l(blocks)):
        if "text" in block:
            parts.append(_s(block["text"]))
        elif "json" in block:
            parts.append(compact(block["json"]))
        elif "image" in block or "document" in block:
            kind = "image" if "image" in block else "file"
            raw = _d(_d(block.get("image") or block.get("document")).get("source")).get("bytes")
            parts.append(media(kind, raw) if raw else f"[{kind}]")
        elif "toolUse" in block:
            use = _d(block["toolUse"])
            msg.setdefault("tool_calls", []).append(_call(use.get("name"), use.get("input"), use.get("toolUseId")))
        elif "toolResult" in block:
            res = _d(block["toolResult"])
            tools.append(_msg("tool", _bedrock_parts(res.get("content"), {}, tools), tool_call_id=_s(res.get("toolUseId"))))
    return parts


# ── Replies ───────────────────────────────────────────────────────────────


class Reply:
    """The model's answer, from a whole body or accumulated over stream events."""

    __slots__ = ("api", "blocks", "final", "seen")

    def __init__(self, api: str) -> None:
        self.api = api
        # Stream blocks by index: {"text": [...], "id", "name", "args": [...], "n": chars}.
        self.blocks: dict[Any, dict] = {}
        self.final: dict | None = None  # a whole reply (a body, a completed Responses event)
        self.seen = False

    def _block(self, key: Any) -> dict:
        return self.blocks.setdefault(key, {"text": [], "id": "", "name": "", "args": [], "n": 0, "tool": False})

    def _add(self, key: Any, field: str, piece: Any) -> None:
        if isinstance(piece, str) and piece:
            b = self._block(key)
            self.seen = True
            if b["n"] <= _COLLECT_CHARS:
                b[field].append(piece)
                b["n"] += len(piece)

    def _tool(self, key: Any, call_id: Any = "", name: Any = "") -> None:
        b = self._block(key)
        b["tool"] = self.seen = True
        b["id"] = b["id"] or _s(call_id)
        b["name"] = b["name"] or _s(name)

    def body(self, data: Any) -> None:
        """A whole (non-streamed) response body."""
        if isinstance(data, list):  # Gemini's non-SSE stream: a JSON array of chunks
            for chunk in data:
                self.event("", chunk)
            return
        data = _d(data)
        api = self.api
        if api in (p.OPENAI_CHAT, p.OLLAMA):
            choices = _l(data.get("choices"))
            if choices or "message" in data:
                m = _d(_d(choices[0]).get("message")) if choices else _d(data.get("message"))
                self.final = _openai_message({**m, "role": "assistant"})
        elif api == p.COHERE_CHAT and "message" in data:
            self.final = _openai_message({**_d(data["message"]), "role": "assistant"})
        elif api == p.OPENAI_RESPONSES:
            self.final = _responses_reply(data)
        elif api == p.ANTHROPIC_MESSAGES:
            msg: dict = {}
            self.final = _msg("assistant", _anthropic_parts(data.get("content"), msg, []), **msg)
        elif api == p.GEMINI:
            self.event("", data)
        elif api == "bedrock":
            msg = {}
            parts = _bedrock_parts(_d(_d(data.get("output")).get("message")).get("content"), msg, [])
            self.final = _msg("assistant", parts, **msg)

    def event(self, name: str, data: Any) -> None:
        """One streamed event (SSE ``data``, an NDJSON line, a Bedrock event)."""
        data = _d(data)
        api = self.api
        if api == p.OPENAI_CHAT:
            for choice in map(_d, _l(data.get("choices"))[:1]):
                delta = _d(choice.get("delta"))
                self._add(0, "text", delta.get("content"))
                for tc in map(_d, _l(delta.get("tool_calls"))):
                    key = ("tool", tc.get("index", 0))
                    fn = _d(tc.get("function"))
                    self._tool(key, tc.get("id"), fn.get("name"))
                    self._add(key, "args", fn.get("arguments"))
        elif api == p.OPENAI_RESPONSES:
            kind = _s(data.get("type")) or name
            if kind in ("response.completed", "response.incomplete"):
                self.final = _responses_reply(_d(data.get("response")))
            elif kind == "response.output_text.delta":
                self._add(0, "text", data.get("delta"))
        elif api == p.ANTHROPIC_MESSAGES:
            kind = data.get("type")
            idx = data.get("index", 0)
            if kind == "content_block_start":
                block = _d(data.get("content_block"))
                if block.get("type") == "tool_use":
                    self._tool(idx, block.get("id"), block.get("name"))
                elif block.get("type") == "text":
                    self._add(idx, "text", block.get("text"))
                    self._block(idx)
            elif kind == "content_block_delta":
                delta = _d(data.get("delta"))
                if delta.get("type") == "text_delta":
                    self._add(idx, "text", delta.get("text"))
                elif delta.get("type") == "input_json_delta":
                    self._add(idx, "args", delta.get("partial_json"))
        elif api == p.GEMINI:
            for cand in map(_d, _l(data.get("candidates"))[:1]):
                msg: dict = {}
                parts = _gemini_parts(_d(cand.get("content")).get("parts"), msg, [])
                if parts:
                    self._add(0, "text", "\n".join(parts))
                    self._block(0)
                for call in msg.get("tool_calls", ()):
                    key = ("tool", len(self.blocks))
                    self._tool(key, "", call["name"])
                    self._add(key, "args", call["arguments"])
        elif api == p.OLLAMA:
            m = _d(data.get("message"))
            self._add(0, "text", m.get("content"))
            for tc in map(_d, _l(m.get("tool_calls"))):
                fn = _d(tc.get("function"))
                key = ("tool", len(self.blocks))
                self._tool(key, tc.get("id"), fn.get("name"))
                self._add(key, "args", compact(fn.get("arguments", {})))
        elif api == p.COHERE_CHAT:
            kind = data.get("type")
            m = _d(_d(data.get("delta")).get("message"))
            if kind == "content-delta":
                self._add(0, "text", _d(m.get("content")).get("text"))
            elif kind in ("tool-call-start", "tool-call-delta"):
                tc = _d(m.get("tool_calls"))
                key = ("tool", data.get("index", 0))
                fn = _d(tc.get("function"))
                if kind == "tool-call-start":
                    self._tool(key, tc.get("id"), fn.get("name"))
                self._add(key, "args", fn.get("arguments"))
        elif api == "bedrock":
            if "contentBlockStart" in data:
                ev = _d(data["contentBlockStart"])
                use = _d(_d(ev.get("start")).get("toolUse"))
                if use:
                    self._tool(ev.get("contentBlockIndex", 0), use.get("toolUseId"), use.get("name"))
            elif "contentBlockDelta" in data:
                ev = _d(data["contentBlockDelta"])
                delta = _d(ev.get("delta"))
                idx = ev.get("contentBlockIndex", 0)
                self._add(idx, "text", delta.get("text"))
                self._add(idx, "args", _d(delta.get("toolUse")).get("input"))

    def message(self) -> dict | None:
        if self.final is not None:
            return self.final
        if not self.seen and not self.blocks:
            return None
        texts, calls = [], []
        for b in self.blocks.values():
            if b["tool"]:
                args = "".join(b["args"])
                if self.api in (p.ANTHROPIC_MESSAGES, "bedrock"):
                    args = _recompact(args)
                calls.append({"id": b["id"], "name": b["name"], "arguments": args})
            elif b["text"] or self.api in (p.ANTHROPIC_MESSAGES, p.GEMINI):
                texts.append("".join(b["text"]))
        sep = "\n" if self.api in (p.ANTHROPIC_MESSAGES, "bedrock") else ""
        msg = {"role": "assistant", "text": sep.join(texts)}
        if calls:
            msg["tool_calls"] = calls
        return msg


def _recompact(args: str) -> str:
    """Streamed tool input JSON, compact as a whole body would give it."""
    if not args:
        return "{}"
    try:
        return compact(json.loads(args))
    except ValueError:
        return args


def _responses_reply(data: dict) -> dict | None:
    texts: list[str] = []
    calls = []
    found = False
    for item in map(_d, _l(data.get("output"))):
        if item.get("type") == "message":
            found = True
            texts.append("\n".join(_s(c.get("text")) for c in map(_d, _l(item.get("content")))
                                   if c.get("type") == "output_text"))
        elif item.get("type") == "function_call":
            found = True
            calls.append(_call(item.get("name"), item.get("arguments"), item.get("call_id")))
    if not found:
        return None
    msg = _msg("assistant", texts)
    if calls:
        msg["tool_calls"] = calls
    return msg


# ── Redaction, caps and the wire shape ────────────────────────────────────


_MAX_NESTED_JSON = 3


def _redact(text: str, redactor: Redactor | None, *, body: bool) -> str:
    """A text that is JSON (an object, an array or a string) is redacted value
    by value at depth 1 (:func:`_walk`) and re-serialised compactly only when
    something changed; any other text gets the escape-aware secret scan.
    ``body``: tool arguments and results, whose objects also get the
    body-field rules."""
    fields = redactor.body_fields if body and redactor is not None else None
    if text.lstrip()[:1] in ("{", "[", '"'):
        try:
            data = json.loads(text)
        except (ValueError, RecursionError):
            data = None
        else:
            new = _text_value(data, fields, 1) if isinstance(data, str) else _walk(data, fields, 1)
            if new == data:
                return text
            return json.dumps(new, separators=(",", ":"), ensure_ascii=False)
    return redact_secrets(text)


def _walk(node: Any, fields: re.Pattern | None, depth: int) -> Any:
    """``node`` redacted: keys and string values scanned, body-field rules
    (``fields``) checked against the original keys."""
    if isinstance(node, dict):
        out = {}
        for key, value in node.items():
            masked = fields is not None and value is not None and not isinstance(value, bool) and fields.search(key)
            out[redact_secrets(key)] = REDACTED if masked else _walk(value, fields, depth)
        return out
    if isinstance(node, list):
        return [_walk(v, fields, depth) for v in node]
    if isinstance(node, str):
        return _text_value(node, fields, depth)
    return node


def _text_value(s: str, fields: re.Pattern | None, depth: int) -> str:
    """A decoded string: JSON inside it (an object or array, up to depth 3) is
    walked and put back compactly when it changed; anything else is scanned."""
    if depth < _MAX_NESTED_JSON and s.lstrip()[:1] in ("{", "["):
        try:
            inner = json.loads(s)
        except (ValueError, RecursionError):
            pass
        else:
            new = _walk(inner, fields, depth + 1)
            return s if new == inner else json.dumps(new, separators=(",", ":"), ensure_ascii=False)
    return redact_secrets(s)


def content_bytes(content: dict | None) -> int:
    """UTF-8 bytes of the text and tool arguments in a ``content`` member."""
    if not content:
        return 0
    total = 0
    for m in (*content.get("messages", ()), content.get("reply") or {}):
        total += len(m.get("text", "").encode("utf-8"))
        total += sum(len(c.get("arguments", "").encode("utf-8")) for c in m.get("tool_calls", ()))
    return total


class _Budget:
    __slots__ = ("cut_any", "left")

    def __init__(self) -> None:
        self.left = MAX_CALL_BYTES
        self.cut_any = False

    def cut(self, s: str) -> tuple[str, bool]:
        limit = min(MAX_STRING_BYTES, self.left)
        raw = s.encode("utf-8")
        if len(raw) <= limit:
            self.left -= len(raw)
            return s, False
        kept = raw[:limit].decode("utf-8", "ignore")
        self.left -= len(kept.encode("utf-8"))
        self.cut_any = True
        return kept + TRUNCATED, True


def _finish_message(m: dict, redactor: Redactor | None, budget: _Budget) -> dict:
    """Redact and cap one message; the wire shape with empty members left out."""
    text, cut = budget.cut(_redact(m.get("text", ""), redactor, body=m.get("role") == "tool"))
    out: dict[str, Any] = {"role": m.get("role", "user"), "text": text}
    for key in ("name", "tool_call_id"):
        if m.get(key):
            out[key] = m[key]
    calls = []
    for c in m.get("tool_calls") or ():
        args, c_cut = budget.cut(_redact(c.get("arguments", ""), redactor, body=True))
        cut = cut or c_cut
        call = {"id": c["id"]} if c.get("id") else {}
        calls.append({**call, "name": c.get("name", ""), "arguments": args})
    if calls:
        out["tool_calls"] = calls
    if cut:
        out["truncated"] = True
    return out


def build(messages: list[dict] | None, reply: dict | None, redactor: Redactor | None, *, truncated: bool = False) -> dict:
    """The ``content`` member. The call budget is spent on the reply, then the
    system prompt (a first ``system`` message), then the other messages from
    the newest to the oldest, so the oldest turns are cut first; the messages
    keep their order."""
    budget = _Budget()
    wire_reply = _finish_message(reply, redactor, budget) if reply is not None else None
    messages = list(messages or ())
    order = list(range(len(messages) - 1, -1, -1))
    if messages and messages[0].get("role") == "system":
        order = [0, *order[:-1]]
    wire_messages: list[dict] = [{}] * len(messages)
    for i in order:
        wire_messages[i] = _finish_message(messages[i], redactor, budget)
    return {"messages": wire_messages, "reply": wire_reply, "truncated": truncated or budget.cut_any}

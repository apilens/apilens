"""Source lines around each frame in exception traces.

``capture_source_context`` (env / Django ``APILENS_CAPTURE_SOURCE_CONTEXT``) is
on by default in the middlewares. The innermost 10 frames of every exception in
the chain get a ``Context:`` section before any ``Locals:``: up to 5 lines
before and after the line that ran, numbered, that line marked with ``>``, each
masked like log text and capped at 200 chars. The ``metadata`` and ``redacted``
profiles force it off.
"""

from __future__ import annotations

import re

from apilens.client._exception import CONTEXT_LINES, MAX_CONTEXT_LINE, describe_exception, format_exception_full
from apilens.client._profile import effective_capture_source_context
from apilens.client.middleware import ApiLensASGIMiddleware, ApiLensWSGIMiddleware
from tests.test_capture_locals import FakeClient


def _boom() -> None:
    value = 41  # a line before
    value += 1
    raise ValueError(f"bad value {value}")  # the line that ran


def _raised() -> BaseException:
    try:
        _boom()
    except ValueError as exc:
        return exc
    raise AssertionError("did not raise")


def _context_blocks(text: str) -> list[list[str]]:
    blocks: list[list[str]] = []
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line == "    Context:":
            block: list[str] = []
            for row in lines[i + 1 :]:
                if not re.match(r"^    [> ] +\d+ \| ", row):
                    break
                block.append(row)
            blocks.append(block)
    return blocks


def test_off_unless_asked() -> None:
    assert "Context:" not in format_exception_full(_raised())


def test_lines_around_the_line_that_ran_with_it_marked() -> None:
    text = format_exception_full(_raised(), capture_source_context=True)
    blocks = _context_blocks(text)
    assert blocks, text
    inner = blocks[-1]
    marked = [row for row in inner if row.startswith("    > ")]
    assert len(marked) == 1
    assert 'raise ValueError(f"bad value {value}")' in marked[0]
    assert any("value = 41" in row for row in inner)
    assert len(inner) <= 2 * CONTEXT_LINES + 1
    # Numbers are real line numbers and run in order.
    numbers = [int(re.match(r"^    [> ] +(\d+) \| ", row).group(1)) for row in inner]
    assert numbers == sorted(numbers) and numbers == list(range(numbers[0], numbers[0] + len(numbers)))


def test_context_comes_before_locals() -> None:
    text = format_exception_full(_raised(), capture_source_context=True, capture_locals=True)
    inner = text[text.rindex("    Context:") :]
    assert "    Locals:" in inner
    assert inner.index("    Context:") < inner.index("    Locals:")


def test_long_lines_are_capped(tmp_path) -> None:
    path = tmp_path / "long_module.py"
    path.write_text("def f():\n    x = '" + "a" * 500 + "'\n    raise RuntimeError('x')\n")
    scope: dict = {}
    exec(compile(path.read_text(), str(path), "exec"), scope)
    try:
        scope["f"]()
    except RuntimeError as exc:
        text = format_exception_full(exc, capture_source_context=True)
    rows = _context_blocks(text)[-1]
    assert rows and all(len(row.split(" | ", 1)[1]) <= MAX_CONTEXT_LINE for row in rows)
    assert any(row.endswith("…") for row in rows)


def test_secrets_in_source_are_masked(tmp_path) -> None:
    path = tmp_path / "secret_module.py"
    path.write_text("def f():\n    password = 'hunter2'\n    raise RuntimeError('x')\n")
    scope: dict = {}
    exec(compile(path.read_text(), str(path), "exec"), scope)
    try:
        scope["f"]()
    except RuntimeError as exc:
        text = format_exception_full(exc, capture_source_context=True)
    # The module's own frame: its source line is masked (the test's frame holds the literal on purpose).
    inner = text[text.index("secret_module.py") :]
    assert "password = '[redacted]'" in inner
    assert "hunter2" not in inner


def test_unreadable_source_adds_nothing() -> None:
    scope: dict = {}
    exec(compile("def f():\n    raise RuntimeError('x')\n", "<no file>", "exec"), scope)
    try:
        scope["f"]()
    except RuntimeError as exc:
        text = format_exception_full(exc, capture_source_context=True)
    assert "Context:" not in text[text.index('File "<no file>"') :]


def test_describe_exception_carries_it() -> None:
    _, payload, _ = describe_exception(_raised(), capture_source_context=True)
    assert "    Context:" in payload


def test_profiles_force_it_off() -> None:
    assert effective_capture_source_context(True, None) is True
    assert effective_capture_source_context(True, "full") is True
    assert effective_capture_source_context(True, "metadata") is False
    assert effective_capture_source_context(True, "redacted") is False
    assert effective_capture_source_context(False, "full") is False


def test_middlewares_have_it_on_by_default() -> None:
    async def app(scope, receive, send):  # pragma: no cover - never called
        pass

    def wsgi(environ, start_response):  # pragma: no cover - never called
        return []

    def asgi(**kwargs):
        return ApiLensASGIMiddleware(app, FakeClient(), flush_on_shutdown=False, capture_spans=False, **kwargs)

    assert asgi().capture_source_context is True
    assert ApiLensWSGIMiddleware(wsgi, FakeClient(), flush_on_shutdown=False).capture_source_context is True
    assert asgi(capture_profile="metadata").capture_source_context is False
    assert asgi(capture_source_context=False).capture_source_context is False

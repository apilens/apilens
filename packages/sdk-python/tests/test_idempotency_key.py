"""Idempotent ingest: every batch POST carries ``Idempotency-Key``.

One random key per batch, reused on every retry of that batch (so a retry
after a lost response is not stored twice), a fresh key for the next batch,
and ingest's 409 ``idempotency_conflict`` (first attempt still in flight) is
retried like a 503, honouring Retry-After.
"""

from __future__ import annotations

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from apilens.client import ApiLensClient, ApiLensConfig

KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
OK = (200, {}, b"{}")
CONFLICT = (409, {"Retry-After": "1"}, b'{"error":"idempotency_conflict"}')
UNAVAILABLE = (503, {}, b"")


class _FakeIngest:
    """Answers each POST with the next scripted ``(status, headers, body)`` and
    records ``(path, Idempotency-Key, decoded body)`` per hit."""

    def __init__(self, script: list) -> None:
        self.script = list(script)
        self.hits: list[tuple[str, str | None, dict]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                idx = min(len(outer.hits), len(outer.script) - 1)
                outer.hits.append(
                    (self.path, self.headers.get("Idempotency-Key"), json.loads(raw or b"{}"))
                )
                status, headers, body = outer.script[idx]
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_a):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def keys(self) -> list[str | None]:
        return [key for _path, key, _body in self.hits]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def fake_ingest():
    servers: list[_FakeIngest] = []

    def make(*script) -> _FakeIngest:
        s = _FakeIngest(list(script))
        servers.append(s)
        return s

    yield make
    for s in servers:
        s.close()


def _client(server: _FakeIngest, **overrides) -> tuple[ApiLensClient, list[float]]:
    cfg = dict(api_key="test-key", base_url=server.base_url, timeout=2.0, compress=False)
    cfg.update(overrides)
    client = ApiLensClient(ApiLensConfig(**cfg), start_worker=False)
    sleeps: list[float] = []
    client._sleep = sleeps.append  # type: ignore[method-assign]
    return client, sleeps


def _capture(client: ApiLensClient, start: int, n: int = 2) -> None:
    for i in range(start, start + n):
        client.capture(method="GET", path=f"/r/{i}", status_code=200, response_time_ms=1.0)


def _retry_now(client: ApiLensClient) -> None:
    """Skip the backoff so the next flush retries at once."""
    for qid in client._retry_at:
        client._retry_at[qid] = 0.0


def _paths(body: dict) -> list[str]:
    return [r["path"] for r in body["requests"]]


def test_every_batch_carries_a_valid_idempotency_key(fake_ingest):
    server = fake_ingest(OK)
    client, _ = _client(server)
    _capture(client, 0)
    assert client.flush_once() == 2
    [(path, key, _body)] = server.hits
    assert path.endswith("/requests")
    assert key is not None and KEY_RE.match(key)


def test_retries_of_one_batch_reuse_its_key(fake_ingest):
    server = fake_ingest(UNAVAILABLE, UNAVAILABLE, OK)
    client, _ = _client(server)
    _capture(client, 0)
    client.flush_once()
    _retry_now(client)
    client.flush_once()
    _retry_now(client)
    assert client.flush_once() == 2
    keys = server.keys()
    assert len(keys) == 3
    assert len(set(keys)) == 1
    assert all(_paths(body) == ["/r/0", "/r/1"] for _p, _k, body in server.hits)


def test_separate_batches_get_different_keys(fake_ingest):
    server = fake_ingest(OK)
    client, _ = _client(server)
    _capture(client, 0)
    client.flush_once()
    _capture(client, 2)
    client.flush_once()
    keys = server.keys()
    assert len(keys) == 2 and keys[0] != keys[1]


def test_a_retry_never_adds_newer_records_under_the_old_key(fake_ingest):
    server = fake_ingest(UNAVAILABLE, OK)
    client, _ = _client(server)
    _capture(client, 0)
    client.flush_once()  # fails: /r/0 and /r/1 go back with their key
    _capture(client, 2)  # newer records queued behind them
    _retry_now(client)
    client.flush_all()
    first, retry, fresh = server.hits
    assert retry[1] == first[1]
    assert _paths(retry[2]) == ["/r/0", "/r/1"]
    assert fresh[1] != first[1]
    assert _paths(fresh[2]) == ["/r/2", "/r/3"]


def test_409_idempotency_conflict_is_retried_after_retry_after(fake_ingest):
    server = fake_ingest(CONFLICT, OK)
    client, _ = _client(server)
    _capture(client, 0)
    client.flush_once()
    assert client.drop_counts()["non_retryable"] == 0
    # Held for the server's Retry-After (1 s), then re-sent with the same key.
    wait = client._retry_at[id(client._queue)] - time.monotonic()
    assert 0.5 < wait <= 1.0
    assert client.flush_once() == 0  # still waiting
    _retry_now(client)
    assert client.flush_once() == 2
    keys = server.keys()
    assert len(keys) == 2 and keys[0] == keys[1]
    assert client.stats().sent_records == 2
    assert client.drop_counts()["non_retryable"] == 0


def test_other_409s_are_still_not_retried(fake_ingest):
    server = fake_ingest((409, {}, b'{"error":"something_else"}'))
    client, _ = _client(server)
    _capture(client, 0)
    client.flush_once()
    assert len(server.hits) == 1
    assert client.drop_counts()["non_retryable"] == 2


def test_spans_and_logs_batches_carry_keys(fake_ingest):
    from datetime import datetime, timezone

    from apilens.client.models import LogRecord

    server = fake_ingest(OK)
    client, _ = _client(server)
    client.capture_log(
        LogRecord(
            timestamp=datetime.now(tz=timezone.utc),
            environment="test",
            level="INFO",
            message="hello",
            trace_id="0" * 32,
            app_id="a",
        )
    )
    client.flush_once()
    [(path, key, _body)] = server.hits
    assert path.endswith("/logs")
    assert key and KEY_RE.match(key)

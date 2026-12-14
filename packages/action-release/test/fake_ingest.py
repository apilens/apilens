"""A stand-in for the ingest edge, for test/release_test.sh.

Serves GET /v1/releases/latest from the JSON in $STATE_DIR/latest (status in
$STATE_DIR/latest_status, default 404) and answers POST /v1/releases with
$STATE_DIR/post_status (default 202). Every request is appended to
$STATE_DIR/requests.jsonl. Writes its port to $STATE_DIR/port.
"""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

STATE = sys.argv[1]


def read(name, default):
    try:
        with open(os.path.join(STATE, name), encoding="utf-8") as fh:
            return fh.read().strip() or default
    except FileNotFoundError:
        return default


class Handler(BaseHTTPRequestHandler):
    def _record(self, body):
        parts = urlsplit(self.path)
        entry = {
            "method": self.command,
            "path": parts.path,
            "query": {k: v[0] for k, v in parse_qs(parts.query, keep_blank_values=True).items()},
            "api_key": self.headers.get("X-API-Key"),
            "content_type": self.headers.get("Content-Type"),
            "body": json.loads(body) if body else None,
        }
        with open(os.path.join(STATE, "requests.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
        return parts.path

    def _reply(self, status, body=b""):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self._record(None)
        if path == "/v1/releases/latest":
            status = int(read("latest_status", "404"))
            self._reply(status, read("latest", "{}").encode() if status == 200 else b'{"error":"not_found"}')
        else:
            self._reply(404)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        path = self._record(self.rfile.read(length).decode("utf-8"))
        if path == "/v1/releases":
            self._reply(int(read("post_status", "202")), b'{"ok":true}')
        else:
            self._reply(404)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(os.path.join(STATE, "port.tmp"), "w") as fh:
    fh.write(str(server.server_address[1]))
os.replace(os.path.join(STATE, "port.tmp"), os.path.join(STATE, "port"))
server.serve_forever()

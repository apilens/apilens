#!/usr/bin/env python3
"""Heartbeat sidecar for Mira AI on the sandbox server (172.16.12.186).

Mira's packaged binary bundles apilenss 0.3.0, which predates heartbeats, and
Mira's code and build are not to be changed for APILens. This sidecar runs
next to it instead: every SAMPLE_S it samples the Mira process from /proc
(CPU, RSS, threads, open files), and every BEAT_S, while the process is alive
and its port accepts a connection, it sends POST /v1/heartbeat for app
mira-ai with the process's pid, uptime and resources (contract v1). When Mira
stops, the heartbeats stop and APILens shows it stale, then silent.

It never sends an HTTP request to Mira (a TCP connect is the health check),
so Mira's own traffic numbers are untouched. Standard library only.

Config (environment, all optional):
  MIRA_MATCH        process command line to look for   (default "motadata-mira ai")
  MIRA_PORT         port Mira listens on                (default 8000)
  MIRA_CONFIG       Mira's config with the apilens.* keys
                    (default /motadata/motadata/config/agentic-ai.json)
  APILENS_URL       heartbeat URL (default: apilens.base.url from MIRA_CONFIG + /heartbeat)
  APILENS_APP / APILENS_ENVIRONMENT  default: apilens.app.id / apilens.environment from MIRA_CONFIG
"""

from __future__ import annotations

import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request

VERSION = "0.1.0"
SAMPLE_S = 5
BEAT_S = 30
MATCH = os.environ.get("MIRA_MATCH", "motadata-mira ai")
PORT = int(os.environ.get("MIRA_PORT", "8000"))
CONFIG = os.environ.get("MIRA_CONFIG", "/motadata/motadata/config/agentic-ai.json")
COMMIT_FILE = "/motadata/motadata/MIRA_DEPLOYED_COMMIT"
CLK = os.sysconf("SC_CLK_TCK")
PAGE = os.sysconf("SC_PAGE_SIZE")
CORES = os.cpu_count() or 1


def log(msg: str) -> None:
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), msg, flush=True)


def read(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def settings() -> dict:
    cfg = json.loads(read(CONFIG) or "{}")
    base = os.environ.get("APILENS_URL") or (cfg.get("apilens.base.url", "http://localhost:8090/v1").rstrip("/") + "/heartbeat")
    return {
        "url": base,
        "key": cfg.get("apilens.api.key", ""),
        "app": os.environ.get("APILENS_APP") or cfg.get("apilens.app.id", "mira-ai"),
        "env": os.environ.get("APILENS_ENVIRONMENT") or cfg.get("apilens.environment", "production"),
    }


def find_pid() -> int | None:
    """The Mira process: the matching one with the most RSS (a PyInstaller
    onefile binary runs as a small bootloader parent and the real child)."""
    best, best_rss = None, -1
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        cmd = (read(f"/proc/{d}/cmdline") or "").replace("\0", " ").strip()
        if MATCH not in cmd:
            continue
        statm = (read(f"/proc/{d}/statm") or "0 0").split()
        rss = int(statm[1]) if len(statm) > 1 else 0
        if rss > best_rss:
            best, best_rss = int(d), rss
    return best


def stat(pid: int) -> tuple[float, float] | None:
    """(cpu seconds used, start time in seconds since boot) of pid."""
    raw = read(f"/proc/{pid}/stat")
    if not raw:
        return None
    fields = raw[raw.rfind(")") + 2 :].split()
    utime, stime, start = int(fields[11]), int(fields[12]), int(fields[19])
    return (utime + stime) / CLK, start / CLK


def boot_time() -> float:
    for line in (read("/proc/stat") or "").splitlines():
        if line.startswith("btime "):
            return float(line.split()[1])
    return time.time()


def port_open() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=2):
            return True
    except OSError:
        return False


def gauge(vals: list[float]) -> dict | None:
    if not vals:
        return None
    return {"min": min(vals), "avg": sum(vals) / len(vals), "max": max(vals), "last": vals[-1]}


class Window:
    """Samples of one heartbeat window."""

    def __init__(self) -> None:
        self.cores: list[float] = []
        self.rss: list[float] = []
        self.threads: list[float] = []
        self.fds: list[float] = []
        self.prev: tuple[float, float] | None = None  # (cpu seconds, wall time)

    def sample(self, pid: int) -> None:
        st = stat(pid)
        if not st:
            return
        now = time.monotonic()
        if self.prev:
            dt = now - self.prev[1]
            if dt > 0:
                self.cores.append(max(0.0, (st[0] - self.prev[0]) / dt))
        self.prev = (st[0], now)
        statm = (read(f"/proc/{pid}/statm") or "0 0").split()
        self.rss.append(float(int(statm[1]) * PAGE))
        for line in (read(f"/proc/{pid}/status") or "").splitlines():
            if line.startswith("Threads:"):
                self.threads.append(float(line.split()[1]))
        try:
            self.fds.append(float(len(os.listdir(f"/proc/{pid}/fd"))))
        except OSError:
            pass

    def resources(self, window_s: float) -> dict:
        cores = gauge(self.cores)
        pct = gauge([c / CORES * 100 for c in self.cores])
        out = {
            "v": 1,
            "window_s": window_s,
            "n": len(self.rss),
            "capabilities": ["process.cpu", "process.memory"],
            "limit_source": "host",
            "process": {"memory": {"rss": gauge(self.rss)}},
        }
        if cores:
            out["process"]["cpu"] = {"cores_used": cores, "pct_of_limit": pct}
        if self.threads:
            out["process"]["threads"] = gauge(self.threads)
        if self.fds:
            out["process"]["fds"] = gauge(self.fds)
        return out

    def reset(self) -> None:
        self.cores, self.rss, self.threads, self.fds = [], [], [], []


def send(cfg: dict, body: dict) -> int:
    req = urllib.request.Request(
        cfg["url"],
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Content-Type": "application/json", "X-API-Key": cfg["key"], "User-Agent": f"apilens-mira-sidecar/{VERSION}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError:
        return 0


def main() -> int:
    cfg = settings()
    if not cfg["key"]:
        log(f"no apilens.api.key in {CONFIG}; nothing to do")
        return 1
    log(f"watching '{MATCH}' (port {PORT}) for app {cfg['app']}/{cfg['env']}, heartbeat {cfg['url']}")
    btime, host = boot_time(), socket.gethostname()
    win, last_beat, state = Window(), time.monotonic(), ""
    while True:
        pid = find_pid()
        if pid is None or not port_open():
            if state != "down":
                log("Mira is not running (or not accepting connections); not sending heartbeats")
                state = "down"
            win = Window()
            time.sleep(SAMPLE_S)
            continue
        win.sample(pid)
        if time.monotonic() - last_beat >= BEAT_S:
            window_s, last_beat = time.monotonic() - last_beat, time.monotonic()
            st = stat(pid)
            started = btime + st[1] if st else None
            # MIRA_DEPLOYED_COMMIT starts with the commit, then a note: keep the commit.
            commit = ((read(COMMIT_FILE) or "").split() or [""])[0][:40]
            body = {
                "app_id": cfg["app"],
                "environment": cfg["env"],
                "instance_id": f"mira-{host}-{pid}-{int(started or 0)}",
                "sdk_name": "apilens-mira-sidecar",
                "sdk_version": VERSION,
                "runtime": "python (motadata-mira binary)",
                "pid": pid,
                "uptime_s": max(0.0, time.time() - started) if started else None,
                "identity": {"hostname": host, "platform": "vm"},
                "resources": win.resources(round(window_s, 1)),
            }
            if commit:
                body["commit"] = commit
            code = send(cfg, body)
            now_state = f"up:{code}"
            if now_state != state:
                log(f"Mira pid {pid}: heartbeat answered {code}")
                state = now_state
            win.reset()
        time.sleep(SAMPLE_S)


if __name__ == "__main__":
    sys.exit(main())

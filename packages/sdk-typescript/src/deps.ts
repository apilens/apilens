/**
 * Dependency summary: what a request called, counted exactly. Port of the
 * Python SDK's `apilens.client.deps`.
 *
 * Every database statement and outbound HTTP call a request makes is counted
 * here, per dependency `(kind, system, target, operation)`, before the
 * sampling decision. The groups ride on the request record as `deps`, and
 * request records are never sampled, so "this endpoint spends 70% of its
 * time in Postgres" is exact at any `sampleRate`. The spans of the same
 * calls are the examples behind those numbers and follow sampling as before.
 *
 * A request sends at most `MAX_DEP_GROUPS` groups; the smallest are folded
 * into one `other` group per kind, which keeps calls and time per kind
 * exact. LLM calls are not dependencies (they have their own records). Off
 * with `captureDependencies: false` (env `APILENS_CAPTURE_DEPENDENCIES=false`).
 *
 * The names are normalised the way ingest normalises them
 * (`internal/ingest/deps.go`; the shared table is
 * `tests/data/deps_golden.json`), so two spellings of one dependency are one
 * group here too.
 */

import type { ApiLensDependency } from "./types.js";

export const MAX_DEP_GROUPS = 50;
/** Largest groups that survive a fold; the rest become one group per kind. */
const FOLD_KEEP = MAX_DEP_GROUPS - 5;
/**
 * Distinct groups tracked while a request runs; later ones go straight to
 * their kind's `other` group.
 */
export const MAX_LIVE_DEP_GROUPS = 500;

const KINDS = new Set(["db", "http", "cache", "queue"]);
const SYSTEM_ALIASES: Readonly<Record<string, string>> = {
  postgres: "postgresql",
  pg: "postgresql",
  psycopg: "postgresql",
  psycopg2: "postgresql",
  asyncpg: "postgresql",
  mysql2: "mysql",
  pymysql: "mysql",
  mongo: "mongodb",
  sqlserver: "mssql",
  "microsoft.sql_server": "mssql",
  "oracle.db": "oracle",
  "aws.dynamodb": "dynamodb",
  sqlite3: "sqlite",
  https: "http",
};
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT", "QUERY"]);
const SYSTEM_BAD = /[^a-z0-9._-]/g;
const CONTROL = /[\x00-\x1f\x7f]/g;
const OPERATION_END = /[ \t\r\n(]/;
const OPERATION_OK = /^[A-Z_]+$/;

export function depKind(value: string): string {
  const kind = String(value || "").trim().toLowerCase();
  return KINDS.has(kind) ? kind : "other";
}

export function depSystem(kind: string, value: string): string {
  if (kind === "http") {
    return "http";
  }
  const system = String(value || "").trim().toLowerCase();
  if (Object.hasOwn(SYSTEM_ALIASES, system)) {
    return SYSTEM_ALIASES[system];
  }
  if (!system) {
    return "unknown";
  }
  return system.replace(SYSTEM_BAD, "_").slice(0, 64);
}

/** Host of a URL (or `host:port`), without scheme, credentials, path or default port. */
function httpHost(input: string): string {
  let value = input;
  let scheme = "";
  const at = value.indexOf("://");
  if (at !== -1) {
    scheme = value.slice(0, at).toLowerCase();
    value = value.slice(at + 3);
  }
  const end = value.search(/[/?#]/);
  if (end !== -1) {
    value = value.slice(0, end);
  }
  value = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
  let host = value;
  let port = "";
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close !== -1 && value[close + 1] === ":") {
      host = value.slice(0, close + 1);
      port = value.slice(close + 2);
    }
  } else if (value.split(":").length === 2) {
    [host, port] = value.split(":");
  }
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (!port || (port === "80" && scheme !== "https") || (port === "443" && scheme !== "http")) {
    return host;
  }
  return `${host}:${port}`;
}

export function depTarget(kind: string, value: string): string {
  const target = String(value || "").trim();
  if (kind === "http") {
    return httpHost(target).slice(0, 255);
  }
  return target.replace(CONTROL, "").slice(0, 255);
}

export function depOperation(kind: string, value: string): string {
  let operation = String(value || "").trim().toUpperCase();
  if (!operation) {
    return "";
  }
  if (kind === "http") {
    return HTTP_METHODS.has(operation) ? operation : "OTHER";
  }
  operation = operation.split(OPERATION_END, 1)[0];
  if (!operation || operation.length > 32 || !OPERATION_OK.test(operation)) {
    return "OTHER";
  }
  return operation;
}

/** One finished call, as the instrumentation reports it. */
export type DependencyCall = {
  kind: string;
  system?: string;
  target?: string;
  operation?: string;
  durationMs: number;
  error: boolean;
};

type Group = {
  kind: string;
  system: string;
  target: string;
  operation: string;
  calls: number;
  totalMs: number;
  maxMs: number;
  errors: number;
};

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** The dependency groups of one request. */
export class DepSummary {
  private readonly groups = new Map<string, Group>();

  /** Distinct groups counted so far. */
  get size(): number {
    return this.groups.size;
  }

  add(call: DependencyCall): void {
    const kind = depKind(call.kind);
    let group: Group | undefined = {
      kind,
      system: depSystem(kind, call.system || ""),
      target: depTarget(kind, call.target || ""),
      operation: depOperation(kind, call.operation || ""),
      calls: 0,
      totalMs: 0,
      maxMs: 0,
      errors: 0,
    };
    let key = [group.kind, group.system, group.target, group.operation].join("\0");
    let ms = Number(call.durationMs) || 0;
    if (!Number.isFinite(ms) || ms < 0) {
      ms = 0;
    }
    const existing = this.groups.get(key);
    if (existing) {
      group = existing;
    } else {
      if (this.groups.size >= MAX_LIVE_DEP_GROUPS) {
        key = [kind, "other", "", ""].join("\0");
        group = this.groups.get(key) ?? { ...group, system: "other", target: "", operation: "" };
      }
      this.groups.set(key, group);
    }
    group.calls += 1;
    group.totalMs += ms;
    if (ms > group.maxMs) {
      group.maxMs = ms;
    }
    if (call.error) {
      group.errors += 1;
    }
  }

  /** The groups as sent in `deps`, folded to `MAX_DEP_GROUPS`. */
  toWire(): ApiLensDependency[] {
    let items = [...this.groups.values()];
    if (items.length > MAX_DEP_GROUPS) {
      // Stable sort: equal totals keep the order they were first seen in.
      items.sort((a, b) => b.totalMs - a.totalMs);
      const kept = new Map<string, Group>();
      for (const group of items.slice(0, FOLD_KEEP)) {
        kept.set([group.kind, group.system, group.target, group.operation].join("\0"), { ...group });
      }
      for (const group of items.slice(FOLD_KEEP)) {
        const key = [group.kind, "other", "", ""].join("\0");
        let rest = kept.get(key);
        if (!rest) {
          rest = { kind: group.kind, system: "other", target: "", operation: "", calls: 0, totalMs: 0, maxMs: 0, errors: 0 };
          kept.set(key, rest);
        }
        rest.calls += group.calls;
        rest.totalMs += group.totalMs;
        rest.maxMs = Math.max(rest.maxMs, group.maxMs);
        rest.errors += group.errors;
      }
      items = [...kept.values()];
    }
    return items.map((group) => ({
      kind: group.kind,
      system: group.system,
      target: group.target,
      operation: group.operation,
      calls: group.calls,
      total_ms: round3(group.totalMs),
      max_ms: round3(group.maxMs),
      errors: group.errors,
    }));
  }
}

// ── Slow requests keep their spans ──────────────────────────────────────────

export const SLOW_FLOOR_MS = 1000;
const SLOW_FACTOR = 2;
const SLOW_WINDOW = 100;
/** Fewer samples than this say nothing about an endpoint's p95: the floor decides. */
const SLOW_MIN_SAMPLES = 20;
export const SLOW_MAX_ENDPOINTS = 2000;

/**
 * Recent latency per endpoint, to tell a slow request from a normal one.
 *
 * A request is slow when it took longer than twice the endpoint's recent p95
 * (its last 100 requests) and longer than the floor (`SLOW_FLOOR_MS`). The
 * request being judged is added after the verdict, so it is compared with
 * what came before it.
 */
export class SlowTracker {
  private readonly recent = new Map<string, { ring: number[]; next: number }>();

  /** Requests at or under this are never slow. */
  floorMs: number = SLOW_FLOOR_MS;

  /** Endpoints tracked. */
  get size(): number {
    return this.recent.size;
  }

  /**
   * Record one finished request; true when it was slow. `floorMs` (the
   * remote policy's `slow_trace_ms`) can raise the floor, never lower it.
   */
  observe(method: string, path: string, durationMs: number, floorMs?: number | null): boolean {
    const floor = typeof floorMs === "number" && floorMs > this.floorMs ? floorMs : this.floorMs;
    const key = `${method}\0${path}`;
    let entry = this.recent.get(key);
    if (!entry) {
      if (this.recent.size >= SLOW_MAX_ENDPOINTS) {
        return durationMs > floor;
      }
      entry = { ring: [], next: 0 };
      this.recent.set(key, entry);
    }
    const ring = entry.ring;
    let threshold = floor;
    if (ring.length >= SLOW_MIN_SAMPLES) {
      const ordered = [...ring].sort((a, b) => a - b);
      const p95 = ordered[Math.min(ordered.length - 1, Math.floor(ordered.length * 0.95))];
      threshold = Math.max(threshold, SLOW_FACTOR * p95);
    }
    if (ring.length < SLOW_WINDOW) {
      ring.push(durationMs);
    } else {
      ring[entry.next] = durationMs;
      entry.next = (entry.next + 1) % SLOW_WINDOW;
    }
    return durationMs > threshold;
  }
}

/** The process's tracker: endpoints are the same whichever middleware serves them. */
export const slowTracker = new SlowTracker();

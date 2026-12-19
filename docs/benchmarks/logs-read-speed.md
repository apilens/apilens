# Logs read speed at 10M rows (2026-12-19)

Does the `api_logs` sort key `(project_id, app_id, toStartOfHour(timestamp), level, timestamp)` serve the Logs page fast enough for a Cloud INFO default? This is the answer to open question 2 of [the logs plan](../superpowers/plans/2026-12-09-logs.md). Like [m1.md](m1.md), it is a **smoke baseline from one dev machine, not a capacity number**.

## Target (provisional)

No target was set. This one is an assumption and **needs confirming**: p95 under 1 s for each of the four gated reads, on 10M logs over 24 h. The gated reads are marked `*` below.

## Setup

| | |
|---|---|
| Host | 8 vCPU, 30 GB RAM Linux desktop; ClickHouse (testcontainers, 26.8.33.10) and the Go harness shared it with other work |
| Data | 10,000,000 `api_logs` rows over 23 h 50 min ending a minute before the run, one project and app; 2,000,000 `api_requests` rows, one per trace (5 logs per trace) |
| Level mix | 0.8% ERROR, 0.2% CRITICAL, 4% WARNING, 70% INFO, 20% DEBUG, 5% TRACE; `severity_number` set on every row |
| Links | each log carries `trace_id`, `request_span_id` and a UUIDv7 `log_id`; its request exists in `api_requests` |
| On disk | 0.53 GiB for `api_logs` after `OPTIMIZE FINAL` (synthetic messages compress well; real ones are larger) |
| Client | the real query handlers over HTTP (`/api/v1/logs`, `/logs/{id}`, `/logs/timeline`, `/logs/facets`, `/traces/{id}`) with a project read key |
| Runs | 1 cold run (mark and uncompressed caches dropped; the OS page cache is not) then 20 timed runs. Trace and log-detail reads use a different trace each run |

## Results

p95 is the 19th of 20 sorted warm runs, so with 20 runs it equals the maximum.

| Read | Cold ms | p50 ms | p95 ms | Rows read | MiB read |
|---|---|---|---|---|---|
| List, newest first, all levels (limit 200) * | 100 | 97 | 434 | 10,031,117 | 112.5 |
| List, page 2 (cursor) | 405 | 92 | 193 | 10,031,117 | 109.4 |
| List, level >= info | 129 | 99 | 256 | 9,671,512 | 105.6 |
| List, level >= warning * | 77 | 82 | 182 | 7,722,740 | 83.2 |
| List, level = error | 73 | 42 | 58 | 401,137 | 20.8 |
| Trace lookup, `GET /traces/{id}` * | 92 | 58 | 102 | 3,808 | 0.3 |
| Trace lookup, logs filter `trace_id` | 45 | 44 | 70 | 32,768 | 4.0 |
| Request lookup, `GET /logs/{id}` (log and its request) * | 68 | 36 | 136 | 10,096 | 0.4 |
| Timeline, 24 h | 256 | 153 | 340 | 10,000,000 | 238.4 |
| Facets, level | 123 | 106 | 149 | 10,000,000 | 238.4 |

Rows and MiB read are from `system.query_log` for the last SELECT the handler ran.

## Verdict

**Pass** against the provisional target: all four gated reads are under 1 s at p95 (434, 182, 102 and 136 ms).

## Reading the numbers

- The newest-first list does not use the sort key. `ORDER BY timestamp DESC, log_id DESC, cityHash64(...)` is not the key's order, so ClickHouse reads every row of the 24 h window (10M rows, about 110 MiB) and keeps the top 201. It is fast because the scan is parallel and the columns are small. The cost is linear in volume: 200k rows took about 50 ms in a smoke run, 10M about 100 ms at p50.
- The level filter does not narrow the scan for `>=` (it uses `severity_number`, not the key's `level`). `level = error` does (0.4M rows read).
- Trace and request lookups use the bloom filters and touch a few thousand rows.
- The Logs page issues several reads per render, and the timeline and facets each scan the whole day (about 240 MiB). They were not gated, but they are the slowest reads (p95 340 and 149 ms).

## Limits

- One project, one app, one 24 h window. A busy multi-tenant table has the same per-project cost only if the key prunes other projects, which it does by leading with `project_id`.
- Warm OS page cache: the whole table fits in RAM. A cold disk is slower.
- Synthetic data compresses better than real messages and attributes.
- `api_spans` was empty, so the trace read does not include span cost.
- If the target is confirmed lower, or volume per project grows past this, the named follow-up is a projection ordered by `(project_id, app_id, timestamp)` (plan, "Open question for P1"). This ticket does not add it.

## Reproduce

```sh
APILENS_LOGBENCH_ROWS=10000000 go test -count=1 -tags=integration -timeout 60m \
  -run TestLogsReadSpeed -v ./internal/query/
```

`APILENS_LOGBENCH_RUNS` (default 20) and `APILENS_LOGBENCH_TARGET_MS` (default 1000) tune it. Without `APILENS_LOGBENCH_ROWS` the test skips, so `task test:integration` does not run it. It needs Docker, takes about 4 minutes at 10M rows, and removes its containers afterwards. The harness is `internal/query/logs_bench_integration_test.go`; it fails when a gated read's p95 misses the target.

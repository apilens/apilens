# 0028 — One trace is read in parts: a summary, light spans, one span in full and a search

**Context.** `GET /api/v1/traces/{trace_id}` answers a whole trace: up to 10,000 spans with every attribute and event, and up to 2,000 logs with their payloads. It has no way to answer less. A trace page needs very little of that at once: the header first, then the bars of the waterfall, then the details of the one span a person opens. Sending everything makes the page wait for data nobody looks at, and the answer has no size limit beyond its row limits. One log payload alone can be 64 KiB.

Large-trace viewers in public tracing tools settle on the same split: a small summary, a light tree, and details on request. The approach follows them; no code of theirs was copied or translated.

**Decision.**

- **Four reads, each for one moment of the page:**
  - `GET /api/v1/traces/{trace_id}/summary`: real counts, times, services, requests, what the trace is, and its performance findings. The numbers mean the same as in the traces list.
  - `GET /api/v1/traces/{trace_id}/spans`: the oldest 10,000 spans and 2,000 logs, without attributes, events or payloads.
  - `GET /api/v1/traces/{trace_id}/spans/{span_id}`: one span with everything stored for it. `GET /api/v1/logs/{id}` already does this for a log.
  - `GET /api/v1/traces/{trace_id}/search`: the ids of the spans that match a text, and how many match in all.
- **The whole-trace read stays as it is.** Scripts and other API users may depend on it, and the request detail shares its query code. A parameter that changes its shape was rejected: one operation with several answers is harder to document and to use safely.
- **A start time is a hint.** `api_spans` is ordered by trace, but `api_requests` and `api_logs` find a trace through a bloom filter, so knowing the day saves work. A trace can start before the request that links to it, so a day on each side is read. When nothing is found there, every stored day is read once more, so a wrong hint costs time and does not hide a trace. A trace longer than a day is answered in part when hinted. The summary, the light trace and the search say so with `range_limited`, which is true whenever only the days around the hint were read: whether the trace has more is not checked, because that would cost the read the hint saves.
- **An exception is looked for in two places.** The SDKs write it as an `apilens.exception` log that names the span of the request or job. OpenTelemetry data also has it as an `exception` event on the span that failed. The light trace's `has_exception` and the search read both. Stack traces are not searched, because their file names and code lines match too much.
- **Ingest, storage and the SDKs do not change.** The SDKs already hold a request's spans until it ends and send them in batches, and ADR 0018 decided against a span buffer.
- **The reads are hand-written, on `chsql.Scope`.** The query engine (ADR 0027) has no traces dataset yet. When it gets one, they can move.

**Measured** on 28 December 2026 with `TestTraceReadsMeasurements`, without the race detector, on an Apple M5 with ClickHouse in Docker. Beside each trace, the project held 1,000,000 other requests and 1,000,000 other logs over 30 days. Every trace had 2,000 logs with a 4 KB payload. Times are the median and the slowest of 20 reads in a row over local HTTP, without a hint. The search was measured again on 29 December 2026, after it became one query.

| Read | 500 spans | 2,000 spans | 10,000 spans | Target |
|---|---|---|---|---|
| Summary | 8 / 30 ms | 7 / 8 ms | 7 / 9 ms | 1 s |
| Light trace | 11 / 23 ms, 1.2 MB | 11 / 14 ms, 1.5 MB | 17 / 18 ms, 3.5 MB | 2 s at 500, 5 s and 5 MB at 10,000 |
| One span | 2 / 3 ms | 2 / 3 ms | 3 / 5 ms | 1 s |
| Search | 9 / 20 ms | 9 / 11 ms | 11 / 23 ms | 1 s |
| Whole trace, for comparison | 35 / 67 ms, 8.7 MB | 39 / 65 ms, 9.3 MB | 58 / 88 ms, 12.4 MB | – |

A hint made the summary and the search a few milliseconds faster and changed the others little. These are warm reads by one caller on one machine. They say the shape is right, not what a busy install will see.

**Not included.** Loading the deeper levels of a very large trace on request: the measurements do not call for it. Naming the child span an SDK exception was raised in: the SDKs do not send it.

**Revisit if** a light trace near the limits takes more than 5 seconds or 5 MB on a real install; if reads without a hint slow down as a project keeps more requests and logs; or if a traces dataset joins the query engine.

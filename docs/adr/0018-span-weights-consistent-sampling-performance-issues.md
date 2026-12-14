# 0018 — Span sampling weights, trace-consistent sampling and performance issues

**Context.** ADR 0012 made spans the one trace primitive and kept the exact numbers on the never-sampled request row. Three gaps were left, and established tracing platforms have an answer for each.

- Stored spans cannot be aggregated honestly. A span says nothing about how many calls it stands for, so there is no p95 per dependency call or per span name: the `api_deps_*` rollups hold only the average and the maximum.
- Each SDK decides to keep a request's detail with its own random draw. A trace that crosses three services is kept in one and dropped in the others, and the `traceparent` flag always says `01`.
- An N+1 query is a badge computed in the browser from `calls_per_request >= 10`. Nothing records it, nobody is told, and it cannot be resolved or ignored.

Those platforms solve these with a sampling weight on every stored item and extrapolated queries, a sampling decision seeded by the trace id under the rules of the service that started the trace, and detectors that run on the assembled trace and write issues. It also runs Relay, Kafka, a Redis span buffer and one table for every item type. Those exist for its scale and are not adopted: APILens stays one Go binary, and the request row stays the source of exact numbers.

ADR numbers 0013 to 0017 are referenced from code on other branches, so this one is 0018.

**Decision.**

*Sampling weight.*
- Every span record carries `sample_rate`, a number in (0, 1]: the probability that this request's detail was stored. Absent means 1.
  - A request that failed (raised, or answered 5xx) is always kept, so its spans carry 1.
  - A slow request carries 1 when slow traces are kept (ADR 0012), because it is kept whatever the draw.
  - A request a sampling callback said to keep carries 1, or the remote rate when that narrowed it. A callback that answered with a probability carries that probability.
  - Every other request carries the rate its trace was decided at.
- Ingest stores `sampling_weight = 1 / sample_rate` on `api_spans` (`Float64`, default 1). A rate that is missing, not finite, not positive or above 1 is stored as weight 1; the weight is capped at 10 000.
- OTLP spans carry weight 1 unless their `tracestate` has the OpenTelemetry `ot=th:` threshold, which is converted to a weight.
- Aggregates over stored spans are estimates and say so. Count is `sum(w)`, a sum is `sum(w * x)`, quantiles are weighted. Every such result carries:
  - `samples`, the stored spans behind it;
  - `margin`, the 95% half-width of the count, `1.96 * sqrt(sum(w * w - w))` (Horvitz–Thompson);
  - `reliability`: `exact` when every weight is 1, `low` when there are fewer than 30 samples or the margin is more than a quarter of the estimate, `high` otherwise.
- Estimates never replace an exact number. Calls, errors and time per dependency still come from the request rows; spans add what the rows cannot hold, the per-call quantiles and per-span-name numbers.
- `api_traces` keeps counting stored spans unweighted: it is an index of what is stored.

*Trace-consistent sampling.*
- The decision is a function of the trace id, the same in every SDK: `R` is the last 13 hex digits of the trace id (52 bits, exact in a double), and the trace is kept when `R < rate * 2^52`. A rate of 1 or more always keeps, 0 or less never does. `test/fixtures/sampling/decisions.json` is the contract.
- So services with the same rate keep exactly the same traces, and a service with a lower rate keeps a subset of what a higher one keeps.
- The service that starts a trace sets its rate. Outbound calls carry `tracestate: apilens=r:<rate>`, and a service that receives it decides with that rate in place of its local one, and passes it on unchanged.
- The remote policy only narrows, as before: the rate used is `min(rate, remote sample_rate)`. One rate set for a project in the capture policy is therefore the simplest way to keep whole traces.
- The incoming `traceparent` sampled flag is not used. Browsers and third parties send `01` at rates the API owner did not choose; the `apilens` member is only sent by an APILens SDK. `continue_trace_sampling` (default on) turns the member off for a service that must not follow its callers.
- The outgoing `traceparent` flag tells the truth: `01` when the request's detail was kept at request start, `00` otherwise.
- Failed and slow requests are still kept whatever the draw, per service. Request records are never sampled.
- The capture policy gains `keep_slow_traces` (default true) and `slow_trace_ms` (optional, 1000 to 600000). They only narrow: the remote switch can turn slow keeping off, and the remote threshold can raise the 1 s floor, never lower it.

*Performance issues.*
- A periodic job reads stored traces behind a per-project watermark and runs three detectors:
  - `n_plus_one_query`: 10 or more database spans with the same normalised statement under one parent, taking 50 ms or more together;
  - `slow_query`: a database span of 1 s or more;
  - `repeated_http_call`: 10 or more outbound HTTP spans to the same host, method and path shape under one parent.
- Each finding is one row in ClickHouse `api_perf_issue_events` (trace, parent span, offender span, calls, time, the statement or URL shape). A materialized view counts them into `api_errors_1m` and `api_errors_1h` with `source = 'performance'`, so the existing upkeep job opens, regresses and auto-resolves the issue, and the Errors page lists it with the same triage.
- `issues.source` gains `performance`, and `issues.detector` names the detector. The fingerprint is the detector, the endpoint and the normalised statement or URL shape, per app.
- Detection sees stored traces only. Occurrences count findings in stored traces, not in all traffic, and the page says so. Failed and slow requests are always stored, so the slow cases are the ones seen.
- Performance issues do not fire the existing error alerts. Thresholds are constants for now.

**Consequences.**
- A dependency shows p50, p95 and p99 per call with a reliability label, and it is unbiased even though slow and failed requests are over-represented in what is stored.
- SDKs older than this ADR send no `sample_rate`: their spans weigh 1 and their estimates read low at a sample rate below 1. The label cannot detect that.
- Whole traces across services need the same remote cap on every app. Different caps give nested, not identical, sets.
- A caller can add `apilens=r:1` to raise detail capture for its own requests, bounded by the remote rate. The option turns it off.
- A performance issue for an endpoint that is only fast and healthy appears only when its traces are sampled.
- A trace arriving after the detector's watermark passed is not examined.

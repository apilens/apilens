# Architecture decision records

Short records of decisions that shape v2. Each one states the context, the
decision, and what would make us revisit it. New ADRs are proposed in a PR
(see GOVERNANCE.md) and numbered sequentially.

| # | Decision | Status |
|---|---|---|
| [0001](0001-single-binary-role-targets.md) | One Go binary with role targets; split by workload, not by feature | Accepted |
| [0002](0002-open-source-only.md) | Open-source, self-hostable dependencies only | Accepted |
| [0003](0003-ingest-compat-otlp-pluggable-sink.md) | Ingest: v1 wire compatibility, OTLP, pluggable sink | Accepted |
| [0004](0004-clickhouse-telemetry-model.md) | ClickHouse telemetry model and tenant isolation | Accepted |
| [0005](0005-identity-built-in.md) | Identity built into the Go codebase, deployed as its own role | Accepted (M2) |
| [0006](0006-authorization-spicedb.md) | Authorization with SpiceDB and a transactional outbox | Accepted (M2) |
| [0007](0007-ai-ml-python-service.md) | AI/ML as a separate Python service with bring-your-own LLM | Withdrawn (2026-12-09) |
| [0008](0008-background-jobs.md) | Background jobs with River (Go) and DBOS (Python) | Accepted (M2–M4) |
| [0009](0009-project-access.md) | Project access: Admin/Editor/Viewer roles, per-project default access, highest grant wins | Accepted (M4) |
| [0010](0010-runtime-resources.md) | Runtime resources: in-process sampling shipped in the heartbeat, container dedupe, edge-inferred restarts/OOMKills | Accepted (M7) |
| [0011](0011-llm-call-observability.md) | LLM call observability: never-sampled call rows on /v1/llm-calls, non-overlapping token buckets, cost priced at query time from a vendored catalog | Withdrawn (2026-12-09, AI module removed) |
| [0012](0012-trace-first-observability.md) | Trace-first observability: spans as the one trace primitive, a never-sampled dependency summary on the request row, the api_traces index | Accepted |
| [0018](0018-span-weights-consistent-sampling-performance-issues.md) | Span sampling weights with extrapolated aggregates, trace-consistent sampling seeded by the trace id, performance issues detected on stored traces | Accepted |
| [0019](0019-real-user-monitoring.md) | Real user monitoring: sessions, views, web vitals, fetch calls and browser errors sent with a public write-only browser key, linked to API requests by trace id | Accepted |
| [0020](0020-session-replay.md) | Session replay: opt-in DOM recording in a separate SDK bundle, masked by default, stored as numbered segments under the RUM session id and played next to the session's events | Accepted |
| [0021](0021-replay-payloads-object-store.md) | Replay payloads: an optional S3-compatible object store for the recorder events, one object per segment, with ClickHouse as the default and the row naming where its payload is | Accepted |
| [0022](0022-replay-clicks-console-network.md) | Session replay: clicks, opt-in console output and opt-in per-URL network details as custom events inside the recording, read by the player with no new storage | Accepted |
| [0023](0023-replay-server-side-scrubbing.md) | Session replay: the ingest role replaces card numbers, tokens and operator-defined patterns in a segment's strings with asterisks before it is stored | Accepted |
| [0024](0024-replay-search.md) | Session replay: clicks and console lines copied out of each segment at ingest into array columns on its row, so the list can find a recording by what was clicked or printed and open it at that moment | Accepted |
| [0025](0025-application-logs.md) | Application logs: every level in `api_logs`, stamped with the API request they ran in, read next to that request's headers and bodies from `api_requests` | Proposed |
| [0026](0026-releases.md) | Releases: created from the data that names them, judged by request health and traffic adoption, ordered by a project setting, tied to issues, incidents and commits | Proposed |
| [0027](0027-unified-query-engine.md) | One query engine: a registry of datasets, one versioned query document with two filter syntaxes, a printer that guards every scan, one tagged executor; the query API and MCP read through it | Accepted |
| [0028](0028-trace-reads-in-parts.md) | One trace is read in parts: a summary, light spans and logs, one span in full, and a search inside the trace; the whole-trace read stays | Accepted |

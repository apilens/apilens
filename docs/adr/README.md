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
| [0007](0007-ai-ml-python-service.md) | AI/ML as a separate Python service with bring-your-own LLM | Accepted (M4) |
| [0008](0008-background-jobs.md) | Background jobs with River (Go) and DBOS (Python) | Accepted (M2–M4) |
| [0009](0009-project-access.md) | Project access: Admin/Editor/Viewer roles, per-project default access, highest grant wins | Accepted (M4) |
| [0010](0010-runtime-resources.md) | Runtime resources: in-process sampling shipped in the heartbeat, container dedupe, edge-inferred restarts/OOMKills | Accepted (M7) |
| [0011](0011-llm-call-observability.md) | LLM call observability: never-sampled call rows on /v1/llm-calls, non-overlapping token buckets, cost priced at query time from a vendored catalog | Accepted |
| [0012](0012-incident-and-issue-are-separate.md) | Incident (operational episode) and Issue (fingerprinted fault) are separate domain objects | Proposed |
| [0013](0013-not-a-paging-tool.md) | APILens detects and explains incidents; paging is handed off, no on-call | Proposed |
| [0014](0014-incident-evidence-is-frozen.md) | Incident evidence is captured while open, frozen at resolve and kept 400 days | Proposed |
| [0015](0015-alerts-group-into-incidents.md) | Alerts (one source's breach) group into Incidents by cause, then same app within 10 min; notifications follow the Incident | Proposed |
| [0016](0016-detectors-are-a-separate-alert-source.md) | Detectors are a separate Alert source evaluated in Go over ClickHouse rollups, not rows in alert_rules | Proposed |
| [0017](0017-issue-fingerprint-at-ingest.md) | Issue fingerprints computed at ingest; Issue state in Postgres, one Issue per app across environments | Proposed |

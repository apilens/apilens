# 0014 — Incident evidence is captured and frozen, not linked live

**Context.** Raw requests, spans and logs are deleted after 90 days, and per-minute metrics after 30. An Incident that only pointed at live telemetry would lose its explanation once the requests it was about expire. GitHub issues and future AI root-cause runs also need an input that doesn't change after the fact.

**Decision.** An Incident's Evidence is captured when the Incident opens, refreshed while it stays open, and frozen when it resolves. Evidence is:
- request samples: the first, the latest and the worst
- their traces
- the Breakdowns
- the metric curve around the Incident

Incidents and their Evidence are kept for 400 days, independent of how long raw telemetry is kept. The project's current redaction deny list is re-applied at capture time, so frozen Evidence is never less redacted than the stored telemetry.

**Rejected.**
- **Live links only:** cheap, but they break at 90 days, and their numbers shift as late data arrives.
- **Copying every failing request:** unbounded storage for no explanatory gain over representative samples.

**Revisit if** Evidence storage grows enough to matter next to request storage, or if raw retention is raised past 400 days.

# 0012 — Incident and Issue are separate domain objects

**Context.** Sentry's core object is the issue: one per error fingerprint. Two real cases don't fit a single object:
- A disk-full outage answered hundreds of thousands of requests with `412 "Insufficient disk space"` across four endpoints for 60 hours. No exception was ever raised, so there was no defect to fingerprint.
- A recurring exception that fires a few times a day is a defect, not an outage, until it spikes.

**Decision.** We model two objects.
- An **Incident** is a time-bounded episode of degraded service: detected, notified, recovered, with an impact. It is the operational unit.
- An **Issue** is a fingerprinted fault with occurrences. A fix resolves it and it can regress. It is the defect unit.
- An Incident links to the Issues that caused it, and an Issue whose rate escalates opens an Incident.

**Rejected.**
- **Issue only (Sentry's model):** it cannot represent outages without an exception, or an episode's start, recovery and impact.
- **Incident only:** it loses long-lived defect tracking, regressions after a fix, and the per-fault history that GitHub issues and fix PRs need.

**Revisit if** users consistently treat the two as one thing, or most Incidents turn out to map to exactly one Issue.

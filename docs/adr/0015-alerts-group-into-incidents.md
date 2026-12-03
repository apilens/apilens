# 0015 — Alerts group into Incidents; notifications follow the Incident

**Context.** Migration 00016 made an `alert_events` row "one per incident": one breach of one rule. Real outages trip many sources at once. A disk-full outage on one app hit four endpoints and would also trip error burn, latency regression and the health check. One row per breach means several "incidents" and several pages for a single episode.

**Decision.** There are two levels.
- An **Alert** is one source's breach. The source is an Alert rule, a Detector, a health check or an uptime monitor. Alerts are what `alert_events` rows become, and the existing state machine keeps producing them.
- An **Incident** is a new object that groups Alerts, scoped to one project and one environment. An Alert joins an open Incident in this order:
  1. It has the same cause, meaning the same Issue Fingerprint.
  2. Otherwise, it is on the same app and environment and starts within 10 minutes of the Incident.

  Grouping across apps waits for trace-based blame.

Notifications fire on Incident changes only: opened, Severity raised, resolved, reopened. An Alert that joins an open Incident adds a timeline entry and nothing else. Webhooks send `incident.opened|updated|resolved` with the Alerts nested inside, replacing `alert.*`.

**Rejected.**
- **Keep one incident per breach:** noisy, and it splits one cause across many records.
- **Group by time only, across a whole project:** merges unrelated failures in different apps.

**Revisit if** users often split or merge Incidents by hand. That would mean the grouping rule is wrong.

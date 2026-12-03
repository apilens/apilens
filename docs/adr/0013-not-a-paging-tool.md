# 0013 — APILens detects and explains incidents; it does not page

**Context.** Incident tools such as PagerDuty, incident.io and Rootly own on-call: rotations, escalation policies, commander roles and status pages. Our edge is different. We see every request, consumer, payload and trace, so we can detect an API incident and explain it.

**Decision.** APILens is where API Incidents are detected, explained and resolved. It does not run on-call. There are no rotations, escalation policies or incident roles. Paging is handed off through notification channels and webhooks to the tools teams already use.

**Rejected.**
- **Building on-call in:** it duplicates mature tools that our users already pay for, and it pulls effort away from detection and evidence, which only we can do.

**Revisit if** a meaningful share of users have no paging tool and ask us to page them directly.

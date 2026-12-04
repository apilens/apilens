# Spec: Incidents, Issues and built-in detection

Status: Draft, for review. Decisions are recorded in `GLOSSARY.md` and ADRs 0012–0017. Terms in **bold capitals** (Incident, Alert, Issue, Detector, …) are glossary terms and carry exactly that meaning.

## Problem Statement

Teams send every request, Consumer, trace and exception to APILens, but they only find out their API degraded when someone happens to look at a chart.

On one live deployment, a production backend answered hundreds of thousands of requests with `412 "Insufficient disk space"` across four endpoints for roughly 60 hours. Nobody was told:
- The app was labelled "Healthy", because health only counts 5xx.
- Apdex stayed at 1.00.
- The seven-day chart made the outage look like two short spikes.

The Incidents, Errors, Deploys and Alert channels pages all say "Coming soon". The alert engine behind them exists, but it treats every single rule breach as an "incident" and notifies once per breach. It knows nothing about Consumers, causes, impact or evidence.

Tools like Sentry group exceptions into issues. They do not see outages that raise no exception, such as a server-caused 4xx. They have no per-request payloads, no per-Consumer impact and no API-level view of who was hurt and why.

## Solution

APILens detects API degradation on its own, groups everything about one episode into a single **Incident**, and explains it with evidence only APILens has.

**Built-in detection**
- Built-in **Detectors** are on for every project from the first request:
  - error burn
  - client error burst
  - latency regression
  - traffic drop
  - New **Issue**
  - Issue escalation
  - health check failing
- A **Learning period** protects new apps until they have enough history for a **Baseline**.
- **Alert rules** written by users keep working.

**Grouping into Incidents**
- Every breach of a Detector, Alert rule, health check or uptime monitor is an **Alert**.
- Alerts with the same **Cause**, or on the same app and environment within ten minutes, form one Incident.

**What an Incident shows and does**
- A **Severity** computed from its **Impact**.
- Its **Affected consumers**, including **Anonymous traffic**.
- **Breakdowns** of what changed.
- Frozen **Evidence**: redacted failing requests, their traces and the metric curve.
- Its Cause: the Issue that explains most of the failures, including a **Server-caused client error** read straight from the response body.
- It resolves itself once traffic has recovered and stayed clean.
- Teams are notified when it opens, gets worse, resolves or reopens, never per Alert.

**Issues and the Errors page**
- The Errors page opens with Issues fingerprinted from exceptions, 5xx responses and server-caused 4xx. Each Issue has occurrences, regressions and simple triage.

**Ready for what comes next**
- Every Incident and Issue can carry **External links**.
- Every Incident carries frozen Evidence.
- The next features (GitHub issue sync, an MCP tool, AI root-cause analysis and fix PRs) attach to these without redesign.

## User Stories

### Detection out of the box

1. As a developer who just installed an SDK, I want APILens to start watching my API without any setup, so that I'm protected before I've written a single rule.
2. As a developer, I want a rising server-failure rate on an endpoint to open an Incident, so that I hear about outages before my users tell me.
3. As a developer, I want a burst of 4xx responses that is far above an endpoint's normal 4xx rate to open an Incident, so that broken clients and contract changes are caught even when the server raised no exception.
4. As a developer, I want a 4xx whose response message shows the server was at fault (for example "Insufficient disk space") to count as a server failure, so that outages that return client codes are not misread as client mistakes.
5. As a developer, I want APILens to suggest that an error response looks server-caused, and let me confirm or reject that once, so that the classification is right and stays right.
6. As a developer, I want a sustained rise in an endpoint's p95 latency against its Baseline to open an Incident, so that slowdowns are caught before they turn into timeouts.
7. As a developer, I want a sharp drop in traffic, or an app that normally reports going silent, to open an Incident, so that I learn about outages that produce no errors at all.
8. As a developer, I want a never-seen-before fault to open an Incident once it has happened enough times to be real, so that new bugs surface the day they ship.
9. As a developer, I want an existing Issue whose rate jumps well above its usual hourly volume to open an Incident, so that a known low-level bug that suddenly explodes gets attention.
10. As a developer, I want a failing health check to raise an Alert that joins the same Incident as the errors it causes, so that I see one story, not two.
11. As a developer, I want an app that has missed its heartbeats to raise an uptime Alert that joins Incidents like any other, so that "the app is down" sits next to its symptoms.
12. As a developer of a new app, I want only fixed-threshold detection during its first day, so that a few early requests don't trigger false anomalies.
13. As a developer of an app with weekly patterns, I want Baselines to compare the same hour of the week once there is enough history, so that Monday-morning peaks don't look like anomalies.
14. As a developer of a low-traffic endpoint, I want its failures judged together with the rest of the app until it has enough volume, so that one failure out of three requests doesn't page me as a 33% outage.
15. As an admin, I want to set each Detector's Sensitivity to Low, Medium or High, so that I can trade missed problems against noise without tuning statistics.
16. As an admin, I want to override a Detector's settings for one app, so that a noisy batch service doesn't force looser settings on everything else.
17. As an admin, I want to permanently exclude an endpoint, an app or a status code from a Detector, so that scanner 404s and probe endpoints never open Incidents.
18. As an admin, I want to Mute a Detector or Alert rule for a duration or a maintenance window, so that planned work doesn't notify anyone.
19. As a developer, I want Incidents that happen during a Mute to still be recorded and labelled as muted, so that history and Issue counts stay honest.
20. As a developer, I want traffic-drop and uptime Alerts held back while APILens's own ingest is rejecting or lagging, so that APILens never blames my app for its own outage.
21. As a developer, I want the Incidents page to say openly when APILens ingest is degraded, so that I know why detection might be quiet.
22. As an admin, I want my existing Alert rules on all 23 metrics (request, resource and AI) to keep working, so that the new model doesn't take anything away.

### One Incident per episode

23. As an on-call developer, I want all the Alerts caused by the same fault grouped into one Incident, even across endpoints, so that a disk-full outage on four endpoints is one Incident, not four.
24. As an on-call developer, I want Alerts from different Detectors on the same app and environment that start within ten minutes of each other grouped together, so that the error burst, the slowdown and the failing health check of one outage stay together.
25. As a developer, I want production and staging problems never merged into one Incident, so that a staging experiment doesn't look like a production outage.
26. As a developer, I want each Incident to have a short reference such as `INC-42`, so that I can mention it in chat, commits and tickets.
27. As a developer, I want each Incident to get a readable title generated from its Cause or Detector, for example "412 Insufficient disk space on backend · 4 endpoints", so that the list explains itself.
28. As a developer, I want to edit an Incident's title, so that the record reads the way my team talks about it.

### Lifecycle

29. As a developer, I want an Incident to resolve itself after its Alerts have stayed clear for ten minutes, so that I don't have to close outages by hand.
30. As a developer, I want to acknowledge an Incident, so that my team knows someone is on it.
31. As a developer, I want to resolve an Incident by hand, so that I can close it when I know it's fixed.
32. As a developer, I want to reopen a resolved Incident, so that I can correct an early close.
33. As a developer, I want an Incident to reopen automatically if its Cause fires again within 30 minutes of resolving, so that a flapping problem stays one Incident.
34. As a developer, I want a problem that comes back after that window to open a new Incident linked as a Recurrence of the old one, so that I can see that it keeps coming back.
35. As a developer, I want to assign an Incident to one teammate, so that ownership is explicit.
36. As a developer, I want to comment on an Incident, so that findings stay with the record.
37. As a developer, I want a Timeline that lists everything that happened to the Incident, with who or what did it, so that I can reconstruct the episode afterwards.
38. As a developer, I want Timeline entries never to be editable, so that the record can be trusted.

### Severity

39. As a developer, I want each Incident's Severity (Critical, High, Medium or Low) computed from its Impact, so that urgency reflects how many people and requests were hurt.
40. As a developer, I want Severity to rise on its own as Impact grows, so that an Incident that spreads gets more attention.
41. As a developer, I want Severity never lowered automatically, so that the record keeps how bad it got.
42. As a developer, I want to override Severity, after which it stops changing on its own, so that human judgement wins.
43. As a developer, I want Incidents in non-production environments capped at Medium, so that staging never outranks production.

### Impact, Breakdowns and Evidence

44. As a developer, I want each Incident to list its Affected consumers, with request and failure counts and first and last affected time, so that I know which customers to talk to.
45. As a developer, I want requests without a Consumer counted together as Anonymous traffic, so that impact is complete without guessing identities.
46. As a developer, I want to see what share of the failures came from Anonymous traffic, so that I'm nudged to report Consumers from my SDK.
47. As a developer, I want each Incident to show the endpoints it affected, with failing share and latency, so that I know where to look.
48. As a developer, I want Breakdowns that rank which endpoint, status code, response message, Consumer, consumer group, release and app instance explain the failures, so that "what changed" is answered without me searching.
49. As a developer, I want each Incident to keep redacted samples of its failing requests (the first, the latest and the worst), so that I can see the payloads and headers that failed.
50. As a developer, I want each sampled request's trace kept with it, so that I can see which span failed or was slow.
51. As a developer, I want the Incident's metric curve kept around its start and end, so that I can see its shape after the per-minute data has expired.
52. As a developer, I want Evidence captured while the Incident is open and frozen when it resolves, so that the explanation never shifts or disappears.
53. As a developer, I want Incidents and their Evidence kept for 400 days, so that I can look back at last year's outages after raw requests are gone.
54. As a privacy-conscious admin, I want the project's current redaction rules re-applied when Evidence is captured, so that frozen Evidence is never less redacted than live data.
55. As a developer, I want links from an Incident to Explore, the Errors page, the endpoint and the app, filtered to the Incident's window, so that I can dig further in one click.

### Issues and the Errors page

56. As a developer, I want every exception grouped into an Issue by its Fingerprint, so that one bug is one row, not thousands.
57. As a developer, I want 5xx and server-caused 4xx responses grouped into Issues by status and normalized response message, so that faults without exceptions are tracked too.
58. As a developer, I want ordinary client 4xx (bad tokens, scanner 404s) not to create Issues, so that the Errors page holds only real faults.
59. As a developer, I want response messages that differ only in ids, numbers, emails or quoted values grouped together, so that "User 123 not found" and "User 456 not found" are one Issue.
60. As a developer, I want the response message read from the common error fields of JSON bodies, or the first line of other bodies, so that most APIs are fingerprinted without configuration.
61. As a developer, I want one Issue per app across environments, with occurrence counts per environment, so that the same bug in staging and production is triaged once.
62. As a developer, I want each Issue to show first seen, last seen, occurrences over time, affected Consumers and sample events, so that I can judge how bad it is.
63. As a developer, I want to resolve an Issue, so that I can mark a fix.
64. As a developer, I want a resolved Issue that happens again to return to Unresolved and be marked as a Regression, so that a broken fix is obvious.
65. As a developer, I want to ignore an Issue, so that a fault we've decided not to fix stops bothering us.
66. As a developer, I want an Issue with no occurrences for 14 days to resolve itself, so that the list doesn't fill with dead faults.
67. As a developer, I want an Incident's Cause set to the Issue that explains at least half of its failures, and Issues that explain at least a tenth listed as Related issues, so that I go straight from outage to defect.
68. As a developer, I want to change an Incident's Cause, so that I can correct the attribution.
69. As a developer, I want Issues kept for the life of the project even after their occurrences age out, so that a regression a year later is recognised as the same Issue.
70. As a developer, I want to see from an Issue which Incidents it caused or contributed to, so that I understand a defect's operational cost.

### Notifications

71. As an on-call developer, I want one notification when an Incident opens, not one per Alert, so that an outage doesn't flood my channels.
72. As an on-call developer, I want a notification when an Incident's Severity rises, at most once every 15 minutes, so that I learn it's getting worse without spam.
73. As an on-call developer, I want a notification when an Incident resolves or reopens, so that I know when to stand down or step back in.
74. As an on-call developer, I want no repeat reminders for an Incident that stays open, so that APILens never acts like a pager.
75. As an on-call developer, I want each notification to show the title, Severity, state, duration, an Impact line, the top Breakdown and a link to the Incident, so that I can triage from the notification itself.
76. As an admin, I want Detector Incidents sent to all of the project's Notification channels, and Alert-rule Incidents to that rule's channels, so that routing follows the setup I already have.
77. As an admin, I want non-production environments not to notify by default, with a per-environment switch, so that staging stays quiet unless I ask.
78. As an integrator, I want signed webhooks for `incident.opened`, `incident.updated` and `incident.resolved`, carrying the Incident with its Alerts, so that my paging or chat tools get structured data.
79. As an integrator, I want PagerDuty, incident.io or Opsgenie fed from the webhook or the email channel, so that paging stays in the tool my team already uses.
80. As an admin, I want to manage Notification channels (email, Slack, Microsoft Teams, webhook) with a test send, so that I can trust they work before an outage.

### Access and configuration

81. As an editor, I want to acknowledge, resolve, reopen, assign, comment on, retitle, re-rank and re-attribute Incidents, so that I can work an outage without admin rights.
82. As an editor, I want to resolve, ignore and mark Issues as server-caused, so that I can triage faults.
83. As an admin, I want to be the only one who can change Alert rules, Detector settings, Mutes, Exclusions and Notification channels, so that alerting can't be silenced by accident.
84. As a viewer, I want to read Incidents, Issues and Evidence, so that I can follow along without changing anything.

### API and what comes next

85. As an integrator, I want to list and read Incidents, Alerts, Issues and Evidence through the REST API, including with the project's read key, so that I can build reports and automations.
86. As an integrator, I want to acknowledge, resolve and comment on Incidents through the API with a user token, so that chat-ops bots can act.
87. As a developer, I want to attach a link (for example a GitHub issue URL) to an Incident or an Issue, so that the record points to where the fix is tracked.
88. As a future GitHub integration, I want External links to hold the provider, external id, URL, remote state and sync state, so that automatic two-way sync fits without schema changes.
89. As a future AI investigator, I want each Incident's frozen Evidence available as one structured bundle, so that root-cause analysis and fix PRs work from the same facts a person sees.

### Existing data

90. As a user of the hidden alert engine, I want my past alert events kept as Alerts, each with its own Incident, so that history survives the new model.
91. As a user with health checks and uptime monitors, I want their breaches to appear in Incidents, so that the feed is complete. Today they are missing from it.

## Implementation Decisions

### Domain model (ADRs 0012, 0015)

- **Alert** is the existing alert-event record. It now has a source kind (Alert rule, Detector, health check, uptime monitor), the Detector key when the source is a Detector, the scope it fired on (app, environment, optional endpoint, optional status class, optional Fingerprint), the observed and Baseline values, and the Incident it belongs to.
  - The existing per-source state machine (ok → pending → triggered → resolving) and its idempotent, row-locked recording stay as they are.
  - The rule "at most one open Alert per source and scope" stays.
- **Incident** is a new Postgres record holding:
  - project, environment and the apps it covers
  - a per-project sequential reference number
  - title, plus whether a person edited it
  - state: `open`, `acknowledged` or `resolved`
  - Severity, plus whether a person overrode it
  - milestone timestamps: started, acknowledged, resolved, last reopened
  - reopen count
  - the Incident it is a Recurrence of
  - assignee
  - Cause Issue
  - whether it opened under a Mute
  - a cached Impact summary: Affected consumer count, anonymous share, endpoints, peak failing share
- **Incident–Issue link** holds a role (`cause` or `related`) and whether a person set it.
- **Timeline entry** is an append-only record:
  - kinds: opened, Alert joined, Alert resolved, Severity changed, state changed, assignee changed, comment, notification sent (per channel), Mute active, Cause changed, title changed, reopened, Recurrence linked
  - an actor: a user, the system, or a Detector or rule
  - a structured payload
- **Evidence snapshot** is one versioned structured document per Incident:
  - Breakdowns
  - request samples (first, latest, worst) with redacted payloads and headers
  - their traces
  - the metric curve
  - Affected consumers
  - linked Issue summaries
  - It carries a capture time, a frozen flag, and the redaction version applied.
- **External link** is provider-neutral and attaches to an Incident or an Issue. It holds provider, external id, URL, title, remote state, remote state reason, sync state and last sync time, and allows many links per item. v1 only supports links pasted by hand.

### Grouping (ADR 0015)

When an Alert triggers, it is attached to an Incident by these rules, in order:
1. Open Incident in the same project and environment whose Cause or Related issues include the Alert's Fingerprint.
2. Open Incident in the same project, environment and app that started within the last ten minutes, or that has an Alert which triggered within the last ten minutes.
3. Incident with the same cause key that resolved less than 30 minutes ago: it is reopened.
4. Otherwise a new Incident. If a resolved Incident with the same cause key exists, the new one is linked as its Recurrence.

Never across environments. Never across apps in v1.

### Lifecycle

- **Auto-resolve:** an Incident resolves when all of its Alerts have been clear for ten consecutive minutes.
- **Manual actions:** acknowledge, resolve and reopen. Each writes a Timeline entry.
- **Resolving while an Alert still fires:** allowed. The Incident stays resolved, and the Timeline notes which Alerts were still firing.
- **No ignored state:** silencing is done through Mutes and Exclusions on the Detector or rule.

### Severity

- **Inputs:** failing share, Affected consumers (identified, plus Anonymous traffic counted as one), endpoints affected, duration, and the environment's production flag.
- **Rules:** computed when the Incident opens and re-computed on each evaluation. It only ever rises automatically, a person's override freezes it, and non-production is capped at Medium.
- **Initial calibration, to be tuned against the replay tests:**

  | Severity | Condition |
  |---|---|
  | Critical | production and (failing share ≥ 50% or ≥ 25 Affected consumers or the app is down) |
  | High | failing share ≥ 20% or ≥ 5 Affected consumers |
  | Medium | everything else |
  | Low | latency-only Incidents with no failing share |

### Detectors (ADR 0016)

- **Where they run:** a new Detector component inside the alerts engine, run by the same once-a-minute River evaluation job as Alert rules. Statistics are computed in ClickHouse over the per-minute and hourly rollups.
- **Settings:** stored per project with per-app overrides: enabled, Sensitivity, Exclusions (app, endpoint, status code). Mutes are a separate record: Detector or rule, optional app or endpoint narrowing, start, end.
- **Evaluation:** evaluated per app, environment and endpoint.
  - An endpoint with fewer than 20 requests or 5 failures in the window counts only toward the app-level view.
  - The window is minute-aligned and excludes the current minute, as today.
- **Baselines and the Learning period:**
  - During an app's first 24 hours, only the fixed-threshold Detectors run: error burn, New Issue, health check failing, uptime.
  - From 24 hours on, Baseline Detectors use the trailing 24 hours.
  - From three weeks on, they use the same hour of the week over up to six weeks, with a robust median/MAD.
- **Sensitivity levels:** Low, Medium and High map to robust z-score thresholds of 4, 3 and 2.5, and required ratios to the Baseline of 3×, 2× and 1.5×. Users never see the raw numbers.
  - Tuned by the 30-day false-positive replay (ticket 26): the Client error burst significance is 1e-10, 1e-8 and 1e-6 for Low, Medium and High. Traffic drop uses 1e-8 and, during the first three weeks, compares against the same window yesterday (±30 min) at half weight instead of the 24-hour mean.
- **The seven Detectors:**
  - **Error burn:** server failures (5xx plus server-caused 4xx) against a hidden 99.5% target. It triggers when both windows of a pair exceed the burn factor: 1 h and 5 min at 14.4×, or 6 h and 30 min at 6×.
  - **Client error burst:** other 4xx. A one-sided binomial test of the observed count against the Baseline 4xx rate, which also requires the Sensitivity ratio and at least 10 such responses. 429 is included, and its Breakdown names the throttled Consumers.
  - **Latency regression:** p95 at or above the Sensitivity ratio of the Baseline for three consecutive evaluations.
  - **Traffic drop:** request count below the Baseline by the Sensitivity threshold, when at least 10 requests were expected. It also fires when an app that normally reports goes silent for five minutes. No data is treated as no data, never as zero.
  - **New Issue:** a first-seen Fingerprint that reaches five occurrences or persists for two minutes.
  - **Issue escalation:** Sentry's published hourly limit.
    - Recomputed daily from the previous week's hourly counts.
    - For Issues seven days or older, the limit is the larger of:
      - a spike limit: weighted average + min(max((avg + 5·std) / avg, 5), 8) · avg, where the weighted average is hourly volume weighted by day of week;
      - a bursty limit: max hourly volume · min(max(2, 5·e^(−0.65·cv)), 5), where cv is the coefficient of variation.
    - For Issues younger than seven days it is ten times their maximum hourly volume.
  - **Health check failing and uptime:** the existing checks, now raising Alerts that join Incidents.
- **Ingest trouble:** when the ingest edge reports rejections or lag for the project in the window, Traffic drop and uptime Alerts are held back, and the Incidents page shows an "APILens ingest degraded" notice.

### Issues (ADRs 0012, 0017)

- **Fingerprint, computed at ingest and stored on the row with a fingerprint version:**
  - **Exceptions:** the existing algorithm, which uses type plus top in-app frame, or the normalized message when there is no in-app frame.
  - **Error responses:** status plus the normalized response message.
- **Response message extraction:**
  - JSON bodies: the first of `message`, `error.message`, `error` (when it is a string), `detail`, `title`, `errors[0].message`.
  - Other bodies: the first line, up to 200 characters.
  - No body: status only.
  - Normalization replaces numbers, UUIDs, hex ids, emails and quoted values with placeholders.
- **Which failures create Issues:** exceptions, 5xx responses and server-caused 4xx. Client 4xx never do.
- **Server-caused classification:** a built-in keyword list (disk, database, connection refused, timeout, out of memory, unavailable, internal) suggests server-caused for an error-response Issue. A suggested Fingerprint counts as server-caused until a person rejects it, so detection needs no human step. A person confirms or rejects it once, and that choice sticks for the Fingerprint. A rejected Fingerprint is an ordinary client error again; its Issue is kept as ignored so the choice is remembered. AI classification comes later.
- **Issue record (Postgres):**
  - project, app, Fingerprint and fingerprint version
  - source kind (exception or response)
  - title
  - status: `unresolved`, `resolved` or `ignored`
  - a regressed flag
  - server-caused (suggested, confirmed or rejected)
  - first and last seen
  - counts per environment
  - resolved time, and who resolved it
- **Upkeep:** a once-a-minute job upserts Issues and counts from ClickHouse, marks Regressions, and auto-resolves Issues idle for 14 days.
- **Retention:** Issues are kept for the life of the project. Occurrences age out with telemetry: 90 days raw, 400 days hourly.
- **Cause linking:**
  - When an Incident opens and on each Evidence refresh, the Fingerprint Breakdown over the Incident's failing requests sets the Cause (at least 50% of failures) and the Related issues (10–50%).
  - A person's choice of Cause wins.

### Impact, Breakdowns and Evidence (ADR 0014)

- **Data source:** Breakdowns and Impact read raw request rows bounded to the Incident's window and scope, because the rollups carry no Consumer or release columns.
- **Degraded response:** for a latency-only Incident, a response slower than the Alert's threshold. It makes its Consumer an Affected consumer.
- **Breakdown dimensions:** endpoint, status code, response message, Consumer, consumer group, release, app instance. Each value is ranked by its share of the failures against its share of Baseline traffic.
- **Capture cadence:** Evidence is captured when the Incident opens, refreshed every five minutes while it stays open, and frozen at resolve.
- **Retention:** 400 days.
- **Redaction:** the project's current deny list is re-applied at capture time.

### Notifications

- **What notifies:** only Incident changes trigger notifications: opened, Severity raised (at most once per 15 minutes per Incident), resolved, reopened. An Alert that joins or resolves inside an Incident adds a Timeline entry and sends nothing.
- **Routing:**
  - A Detector Incident goes to all of the project's Notification channels.
  - An Alert-rule Incident goes to that rule's channels.
  - A mixed Incident goes to all of those channels together.
  - Non-production environments don't notify unless the environment's switch is on.
  - Incidents opened under a Mute don't notify.
- **Delivery:** the existing per-channel delivery jobs, with their retries and HMAC signing.
- **Webhooks:** the types become `incident.opened`, `incident.updated` and `incident.resolved`, replacing `alert.*`. The payload carries the Incident (reference, title, state, Severity, environment, apps, timestamps, the Impact summary, the top Breakdown, the URL) and its Alerts. `uptime.*` and `health_check.*` types are retired the same way.
- **Templates:** email, Slack and Teams render the same content: title, Severity, state, duration, the Impact line, the top Breakdown and the deep link.

### Query API

- **Read endpoints** (view access or the project read key):
  - Incidents list, filterable by state, Severity, environment, app and range.
  - Incident detail, including Alerts, Timeline, Impact, Breakdowns, Evidence, linked Issues and External links.
  - Issues list and Issue detail.
  - An open-Incident count for the navigation badge.
- **Respond actions** (new `respond_incidents` permission): acknowledge, resolve, reopen, assign, comment, edit title, set Severity, set Cause, Issue resolve and ignore, mark an Issue server-caused, add or remove an External link.
- **Configuration** (existing `manage_alerts` permission): Alert rules and Notification channels as today, plus Detector settings, Exclusions, Mutes and the per-environment notification switch.

### Authorization

- SpiceDB gains `respond_incidents`, granted to Editor and above on the project.
- `manage_alerts` keeps its current definition (Admin, or org manage).

### Console

- **Incidents list:** open first, then by Severity and start time.
- **Incident detail:** header, Impact, Breakdowns, Evidence samples with traces, metric curve with Alert bands, linked Issues, Timeline, actions.
- **Errors page:** Issues list and Issue detail.
- **Project settings:**
  - **Detectors:** Sensitivity, overrides, Exclusions, Mutes.
  - **Notification channels:** restored from before the Coming-soon change.
  - **Alert-rule editor with preview:** restored from before the Coming-soon change.
- **Phase switches:** each build phase is released by its own switch, the way the current "Coming soon" switch for Incidents works. A page or section stays "Coming soon" until its phase ships.

### Migration

- Existing alert events become Alerts, each with its own Incident: Severity Medium, no Evidence, state copied.
- Existing health-check and uptime events are included.
- Only new Alerts are grouped.

### Build phases

1. **Alert/Incident model:**
   - the Incident record, the migration and notifications per Incident
   - Incidents list and detail with Timeline
   - acknowledge, resolve, reopen and assign
   - the Alert rules, health checks and uptime monitors that already exist
   - restored channels UI and rule editor
2. **Issues:**
   - Fingerprints at ingest, Issue records and the Errors page
   - New Issue and Issue escalation Detectors
   - server-caused classification and Cause linking
3. **Baseline Detectors:**
   - error burn, client error burst, latency regression, traffic drop
   - Learning period, Sensitivity, Exclusions, Mutes
   - ingest-trouble holdback
4. **Explanation:**
   - Impact, Affected consumers, Breakdowns
   - frozen Evidence
   - Severity from Impact
   - External links (by hand)

## Testing Decisions

- **What a good test is:** it drives the feature the way production does and checks only what the product exposes: Incidents, Alerts, Issues, Evidence, Timeline and deliveries as the query API returns them. It never checks internal tables, intermediate structs or the order of calls. Tests read like the scenario they guard: "four endpoints fail with the same message for three days".
- **Primary seam: the alerts engine, integration level.**
  - Real Postgres and ClickHouse, using the existing migrated-database and seed helpers.
  - Each test writes requests and exceptions into ClickHouse at controlled timestamps.
  - It calls the evaluator's existing run-due entry point once per simulated minute, with the clock passed in (the entry point already takes `now`).
  - It reads results through the query layer.
  - It captures notifications with the existing delivery test harness.
  - Prior art: the alerts engine's evaluate, state and notify integration tests, and the query layer's alerts API integration test.
  - This seam covers grouping, reopen and Recurrence, auto-resolve, Severity, the Learning period, each Detector, Exclusions and Mutes, the ingest-trouble holdback, server-caused classification, Issue creation, Regression and auto-resolve, Cause linking, Breakdowns, Evidence freezing and redaction, and notification fan-out and throttling.
- **Acceptance test (synthesized fixture, never real customer payloads):**
  - **Shape:** a replay shaped like a real disk-full outage. Four endpoints, about 60 hours of `412` with `"Insufficient disk space"`, one identified Consumer plus Anonymous traffic, and normal traffic before and after.
  - **It must produce exactly one Incident:**
    - Cause: that message's Issue, marked server-caused.
    - Opened within five minutes of the outage start.
    - All four endpoints listed.
    - Affected consumers: the identified Consumer and Anonymous traffic.
    - Auto-resolved within ten clean minutes of recovery.
    - Exactly one opened and one resolved notification.
- **False-positive budget:** a 30-day replay of ordinary traffic with daily and weekly seasonality, plus low-volume endpoints, must produce at most one Incident per app per week at Medium Sensitivity.
- **Table-driven unit tests:** for the response-message extractor and normalizer only, because their input space (field order, nesting, non-JSON bodies, placeholders) is too wide to cover economically through the engine. The existing state-machine unit tests stay.
- **Console:** fake-backend Playwright specs for the Incidents list and detail, the Errors page, Detector settings, the restored channels UI and the rule editor. The stale alerts, incident-links and incident-metric specs are rewritten for the new routes. Prior art: the existing fake-backend specs, such as those for health checks and errors.
- **One black-box smoke test** in the end-to-end suite: an example app produces a failure burst, it goes through the real ingest, and an Incident appears through the API.

## Out of Scope

- Paging and on-call: rotations, escalation policies, commander roles, reminders, status pages, postmortems (ADR 0013).
- User-defined SLOs and error-budget pages. Error burn uses a hidden 99.5% target.
- Automatic GitHub integration: the GitHub App, automatic issue creation, two-way sync, suspect commits, CODEOWNERS assignment.
- The MCP `get_incident` tool. It comes right after v1.
- AI root-cause analysis, AI server-caused classification and fix PRs.
- v1.1 items:
  - grouping across apps using traces, and blaming downstream dependencies
  - AI-call Detectors (spend, LLM latency and errors)
  - a per-Consumer anomaly Detector
  - a traffic surge Detector
  - Breakdowns by allowlisted header values and by AI model or provider
- Later items:
  - payload-shape drift and breaking-change detection
  - conditional Issue ignores
  - "resolved in next release"
  - merging and splitting Incidents by hand
  - per-app custom response-message field paths

## Further Notes

- **Reverses an earlier decision:** this work undoes the Nov 23 decision that turned Incidents, Errors and Alert channels into "Coming soon". The owner of that decision should agree before Phase 1 ships.
- **Data quality issues to fix before Phases 3 and 4.** These were seen on the live instance and would weaken Fingerprints, Breakdowns and Evidence:
  - The same endpoint is reported under two route templates (`{id}` and `:id`).
  - The Python sidecar does not template UUID path segments.
  - OpenTelemetry Java requests report 0-byte sizes even when a body was captured.
  - Span offsets in the trace timeline all show the root's duration.
  - Java spans are not named by route.
- **Health and Apdex:** app health still ignores 4xx and server-caused failures, and Apdex ignores errors. Once Incidents exist, app health should reflect open Incidents.
- **Stale docs:** the docs still point to "Incidents → Rules", and the e2e-fake specs still target removed routes. Both are fixed in Phase 1.
- **Background:** these decisions draw on a review of Sentry, APM platforms (Datadog, New Relic, Honeycomb, Grafana), incident-response tools (PagerDuty, incident.io, Rootly, FireHydrant) and API-observability peers (Moesif, Monoscope, Treblle, Apitally).

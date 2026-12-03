# Product Requirements Document: Incidents, Issues and built-in detection

> **Source of truth for decisions:** [`docs/specs/incidents.md`](../../docs/specs/incidents.md), [`GLOSSARY.md`](../../GLOSSARY.md) and ADRs 0012–0017. This document restates them as testable requirements and traces each one to the spec's user stories (**S#**) and the local tickets in `.scratch/incidents/issues/` (**T#**). Where this document and the spec disagree, the spec wins until it is amended.
>
> **Not greenfield.** It is constrained by the existing codebase on `feat/incidents` (based on `origin/main-sandbox`): the Go single binary (`internal/alerts`, `internal/query`, `internal/ingest`), Postgres and ClickHouse migrations, SpiceDB, River jobs, and the Next.js console in `apps/ui`.
>
> Glossary terms are capitalised (Incident, Alert, Issue, Detector, Baseline, …) and carry exactly their glossary meaning.

## 1. Overview

**Product**: APILens Incidents, Issues and built-in detection (a feature set of APILens)
**Type**: Web application feature: Go backend (ingest edge, alerts engine, query API) plus the Next.js console (`apps/ui`)
**Objective**: Detect API degradation with no setup, group everything about one episode into a single Incident, and explain it with Evidence only APILens has (per-request payloads, Consumers and traces), so teams hear about outages from APILens, not from their users.
**Target Users**: Developers who run APIs instrumented with an APILens SDK or OpenTelemetry, their on-call rotation, project admins who own alerting, and integrators who wire APILens into paging and chat tools.

### Why

On one live deployment a production backend answered hundreds of thousands of requests with `412 "Insufficient disk space"` across four endpoints for about 60 hours. Nobody was told: app health only counts 5xx, Apdex stayed at 1.00, and the seven-day chart showed two short spikes.

### Starting point

| Area | Today on `main-sandbox` | After v1 |
|---|---|---|
| Alert rules | 23 metrics (12 request, 7 resource, 4 AI), threshold state machine `ok → pending → triggered → resolving`, one `alert_events` row and one notification per breach | Rules unchanged. Each breach is an **Alert**; Alerts group into **Incidents**; notifications follow the Incident |
| Health checks, uptime | Own event kinds and own webhook types (`health_check.*`, `uptime.*`); missing from the Incidents feed | Alerts that join Incidents like any other |
| Incidents page | "Coming soon"; the API feed groups events by rule (`GET …/incidents`) | Real Incidents with Timeline, Impact, Evidence |
| Errors page | "Coming soon"; exception groups fingerprinted at read time (`internal/query/exception_groups.go`), nothing stored | Issues stored in Postgres, fingerprinted at ingest, from exceptions and error responses |
| Notification channels UI, rule editor | Removed from the console: rule editor and Incidents in `d2fb8ea1`, channels in `ad14f584`; the API still works | Restored |
| Built-in detection | None | Seven Detectors, on by default |
| Already shipped on this branch | T01 section switches (`63efea62`), T02 `respond_incidents` permission (`1bc143d1`) | |

## 2. Success Criteria

| Metric | Target | Verified by |
|---|---|---|
| Disk-full outage caught | The synthesized replay (four endpoints, ~60 h of `412 "Insufficient disk space"`, one Consumer plus Anonymous traffic) yields **exactly one** production Incident, opened **≤ 5 min** after the first failing minute, Cause = the 412 Issue marked server-caused by keyword suggestion with no human step, all four endpoints listed, auto-resolved **≤ 10 clean minutes** after recovery | T25 acceptance replay |
| One notification per episode | Each channel gets exactly **1** "opened" and **1** "resolved" delivery per Incident; "Severity raised" deliveries are **≥ 15 min** apart; an Alert joining an open Incident sends **0** | T06, T08, T23, T25 |
| Quiet on normal traffic | **≤ 1 Incident per app per week** at Medium Sensitivity on a 30-day replay with daily and weekly seasonality, low-volume endpoints and steady 4xx noise | T26 false-positive budget |
| Protected from the first request | A new project gets Error burn, New Issue, Issue escalation, health check and uptime from its first request; Baseline Detectors from hour 24 | T10, T14, T16 |
| Evaluation keeps its cadence | One `alerts.evaluate` run (Alert rules plus Detectors) finishes inside the job's existing **60 s** timeout (`EvaluateInterval`); the Detector cost for an app with 200 endpoints is measured and recorded | T10 |
| Evidence outlives telemetry | After an Incident resolves, deleting its raw requests, traces and rollups changes **nothing** in its detail or Evidence | T22 |
| Nothing taken away | Every existing rule on all 23 metrics keeps evaluating; **100%** of existing alert, health-check and uptime events become Alerts with one Incident each; running the migration twice changes nothing | T03, T05, T07 |
| Tenant isolation | **0** cross-project reads in query-layer tests (two projects, shared trace ids, read key and session) | T03, T11 |

## 3. User Personas

### On-call developer
- **Role**: Developer carrying the pager for one or more APIs this week.
- **Goal**: Learn about an outage before users do, see who is hurt and why from the notification, act, and stand down when it recovers.
- **Pain Point**: One outage fires many rules and floods channels; 4xx outages (server-caused) never fire; the chart hides how long it lasted.

### App developer (defect owner)
- **Role**: Developer who owns the code of an app.
- **Goal**: See each distinct fault once, know when a fix regressed, and go from an outage straight to the defect behind it.
- **Pain Point**: Thousands of identical exceptions; faults that raise no exception (error responses) are invisible; Sentry-style tools don't see server-caused 4xx or per-Consumer impact.

### Project admin
- **Role**: Project Admin (or org owner/admin): holds `manage_alerts`.
- **Goal**: Get useful detection with zero setup, then tune noise without learning statistics; route notifications to the team's tools.
- **Pain Point**: Writing thresholds for every endpoint; scanner 404s and batch jobs paging people; planned maintenance notifying everyone.

### Viewer / stakeholder
- **Role**: Project Viewer (support, product, management).
- **Goal**: Follow an Incident and its impact on customers without being able to change anything.
- **Pain Point**: No shared record of what happened and who was affected.

### Integrator
- **Role**: Engineer wiring APILens to PagerDuty, incident.io, Opsgenie, Slack bots or reports.
- **Goal**: Structured, signed webhooks per Incident; a REST API to read Incidents and Issues (read key) and act on them (user token).
- **Pain Point**: Per-breach payloads with no Incident identity; three different webhook type families.

### Self-hosting operator
- **Role**: Runs `apilens -target=all` or the Helm chart.
- **Goal**: Ship each phase to an install when it's ready, without rebuilding the console.
- **Pain Point**: Half-built sections showing to users.

### Future consumers (system personas)
- **GitHub sync, MCP `get_incident`, AI investigator**: need External links with remote and sync state, and each Incident's frozen Evidence as one structured bundle. v1 only prepares the shapes.

## 4. Core User Flows

### Main flow: an outage, end to end

1. Failing traffic reaches the ingest edge; each error response and exception is stored with its Fingerprint.
2. Within the next evaluation minutes, a Detector (or an Alert rule, health check or uptime monitor) triggers an **Alert**.
3. The Alert joins an open Incident (same Cause, or same app and environment within 10 min) or opens a new one, `INC-<n>`.
4. One "opened" notification goes to the routed Notification channels (not for a Mute, not for a non-production environment whose switch is off).
5. While open, every 5 min APILens refreshes Impact, Breakdowns, Cause and Evidence, and recomputes Severity; a rise notifies at most once per 15 min.
6. The on-call developer opens the deep link, reads Impact, the top Breakdown, the Cause and the samples, acknowledges, assigns and comments.
7. Traffic recovers; once every Alert has been clear for 10 min, the Incident resolves, Evidence freezes, and one "resolved" notification goes out.
8. If the same Cause fires again within 30 min, the Incident reopens; later, a new Incident opens linked as a Recurrence.

```mermaid
graph LR
    A[Failing requests] --> B[Ingest edge<br/>Fingerprint]
    B --> C[alerts.evaluate<br/>rules + Detectors]
    C -->|Alert triggers| D{Join open<br/>Incident?}
    D -->|same Cause or<br/>same app+env ≤10 min| E[Alert joined<br/>Timeline only]
    D -->|resolved ≤30 min,<br/>same cause key| F[Reopen<br/>notify reopened]
    D -->|no| G[Open INC-n<br/>notify opened]
    G --> H[Every 5 min: Impact,<br/>Breakdowns, Cause, Evidence,<br/>Severity]
    E --> H
    F --> H
    H -->|Severity rises| I[notify updated<br/>≤ once / 15 min]
    H -->|all Alerts clear 10 min| J[Resolve, freeze Evidence<br/>notify resolved]
```

### Secondary flow: triage on the Errors page

1. The developer opens **Errors**: Issues from exceptions, 5xx and server-caused 4xx, newest activity first.
2. Opens an Issue: occurrences over time, per-environment counts, Affected consumers, samples with stack trace and request, linked Incidents.
3. For a response Issue suggested as server-caused, confirms or rejects once.
4. Ships a fix and resolves the Issue; if it occurs again it returns to Unresolved with a Regression badge.
5. Ignores a fault the team won't fix; it keeps counting but leaves the default list.

```mermaid
graph LR
    A[Errors list] --> B[Issue detail]
    B -->|respond_incidents| C[Resolve]
    B -->|respond_incidents| D[Ignore]
    B -->|4xx suggested| E[Confirm / reject<br/>server-caused]
    C -->|occurs again| F[Unresolved + Regression]
    C -->|idle| G[stays Resolved]
    H[No occurrence 14 days] --> I[Auto-resolved by system]
```

### Secondary flow: admin tunes detection

1. Admin opens **Project settings → Detectors**: seven Detectors, each on, Medium, with "learning until …" for young apps.
2. Lowers one Detector to Low for a noisy batch app (per-app override).
3. Adds an Exclusion for a probe endpoint or status `404`.
4. Schedules a Mute for a maintenance window on an app; Incidents during it are recorded, labelled muted, and send nothing.

### Secondary flow: integrator

1. Admin creates a webhook Notification channel and sends a test.
2. The receiver verifies `X-APILens-Signature` and forwards `incident.opened` to the paging tool.
3. A chat-ops bot acknowledges and comments through the API with a user token; reports read Incidents with the project read key.

### Secondary flow: operator releases a phase

1. Operator sets `sections.incidents=true` (and later `sections.errors`, `sections.notification_channels`, `sections.detectors`) and restarts.
2. The console shows the section with no rebuild. With a switch off, the section stays "Coming soon" and Incidents are still recorded.

## 5. Design Style & Visual Identity

The console's look is already defined by `apps/ui/design/tokens.json` (compiled to `src/styles/tokens.css`). This feature adds **no new tokens, fonts or colours**; it maps its states onto existing ones.

> The project skill `aperture-ui` describes an `apps/console` built on Vibe (`@vibe/core`). That app does not exist on this branch; the incidents console work is in `apps/ui` and follows its tokens and components.

### Brand & Visual Identity
- **Personality**: a working tool. Borders, not shadows, separate surfaces (`shadow-frame` only on floating panels). Colour only where it carries meaning.
- **Primary colour**: `accent` (light `#5b4bff` Lens Indigo, dark `#5f5fc1`) for primary actions; `accent-ink` (`#4a3ae6` / `#a4aaf0`) for links and the `INC-n` reference.
- **Status colours**: `error` (`#c0362c` / `#df7f78`), `warn` (`#8a5a00` / `#e4b572`), `ok` (`#17703d` / `#78c598`), `info` (`#1d6fd1` / `#9198a8`), each with a `*-soft` background.
- **Severity and state mapping** (proposed; always text plus colour, never colour alone):

  | Value | Chip | Notes |
  |---|---|---|
  | Critical | `error` text on `error-soft` | The only Severity that uses `error` |
  | High | `warn` text on `warn-soft` | |
  | Medium | `info` text on `surface-2` | |
  | Low | `ink-muted` text on `surface-2` | |
  | Open / Acknowledged / Resolved | neutral `surface-2` chip with an icon | State never competes with Severity for colour |
  | Muted | neutral chip "Muted" | |
  | Regression (Issue) | `warn` chip | |
  | Server-caused suggested / confirmed | `info` chip "Server-caused?" / "Server-caused" | |

- **Environments**: existing `env-*` colour per environment (`environments.color`).
- **Charts**: `chart-error` for failures, `chart-neutral` for traffic, `chart-accent` for the Baseline line, `chart-muted` for Alert bands; gridlines `grid`.
- **Typography**: Geist for text, Geist Mono for data. `INC-42`, endpoints, status codes, Fingerprints, timestamps and every number use the mono `code`/`metric` styles.
- **Icons**: the existing `components/icons.tsx` and `nav-icons.tsx` sets; chosen by meaning.

### Component Design
Reuse what exists in `apps/ui/src/components`:
- **Page header and toolbar**: `page-header`, `page-toolbar` (filters), `range-picker`, `list-search`, `pagination`.
- **Tables**: list rows for Incidents and Issues; header cells, sortable where the API sorts.
- **Dialogs**: `confirm-dialog` for "Resolve while Alerts are still firing" and for removing an External link.
- **Code and payloads**: `code-block` for redacted payloads, headers and stack traces; `copy-value` for `INC-n` and Fingerprints.
- **Charts**: `components/charts` for the metric curve with Alert bands and the Issue occurrence sparkline.
- **States**: `states` for empty, loading and error.
- **Toasts / inline notices**: inline notice for "APILens ingest degraded" and for "Anonymous traffic is N% of failures".

### Motion & Animation
- No new motion. Loading uses the existing skeleton/loading states; Severity changes are not animated.

### Layout
- **Navigation**: Incidents and Errors stay in the project rail where they are today; the open-Incident badge already follows `sections.incidents` (T01).
- **List pages** use the full content width with `page-gutter`.
- **Incident detail**: header (reference, title, Severity, state, environment, duration, actions), then a main column (Impact, Breakdowns, metric curve, Evidence samples, Timeline) and a side column (assignee, Cause and Related issues, Alerts, External links, Recurrence links) at wide widths; one column below them (proposed).
- **Settings sections** (Notification channels, Detectors) use `page-narrow` (960 px).
- **Spacing**: `stack-gap` 16 px, `section-gap` 32 px, `card-pad` 16 px, `radius-card` 8 px, `control-h` 32 px.

### Accessibility
- Keyboard: every action reachable by Tab; menus and dialogs trap and return focus.
- Focus: the `ring` token (2 px, 2 px offset).
- Contrast: existing tokens meet 3:1 for controls (`border-strong`) and text contrast for `ink` on surfaces; Severity and state chips always carry their text label.
- Screen readers: tables use header cells; charts have a text summary (peak failing share, start, end); Timeline is an ordered list with actor and time.
- Checked with `@axe-core/playwright` in the fake-backend specs.

## 6. Page / Screen Structure

### 6.1 Page Structure

#### Feature Modules
1. Incidents (list, detail)
2. Alert rules (list, editor) inside the Incidents section
3. Errors (Issues list, Issue detail)
4. Project settings → Notification channels
5. Project settings → Detectors

#### Pages and switches

| Page | Route (`apps/ui`) | Switch | Phase |
|---|---|---|---|
| Incidents list | `/project/[project]/incidents` | `sections.incidents` | 1 |
| Incident detail | `/project/[project]/incidents/[ref]` | `sections.incidents` | 1 (grows to 4) |
| Alert rules | `/project/[project]/incidents/rules`, `…/rules/new`, `…/rules/[id]` | `sections.incidents` | 1 |
| Errors (Issues) | `/project/[project]/errors` | `sections.errors` | 2 |
| Issue detail | `/project/[project]/errors/[issue]` | `sections.errors` | 2 |
| Notification channels | `/project/[project]/settings/alerts` (section id kept, label "Notification channels") | `sections.notification_channels` | 1 |
| Detectors | `/project/[project]/settings/detectors` | `sections.detectors` | 3 |

### 6.2 Module Details

| Page/Screen | Module Name | Feature Description |
|---|---|---|
| Incidents list | Filters | State, Severity, environment, app, range |
| Incidents list | List | Open first, then Severity, then start time; reference, title, Severity, state, environment, apps, started, duration, Impact summary, muted label |
| Incidents list | Ingest notice | "APILens ingest degraded" while the holdback is active |
| Incident detail | Header | Reference, editable title, Severity (override), state, environment, apps, started/resolved, duration, reopen count, actions |
| Incident detail | Impact | Affected consumers with requests, failures, first and last affected; Anonymous traffic share and nudge; endpoints with failing share and p95; peak failing share |
| Incident detail | Breakdowns | Seven dimensions; over-represented values highlighted; "Mark server-caused" on response messages |
| Incident detail | Metric curve | Curve around start and end with Alert bands and Baseline |
| Incident detail | Evidence | First, latest and worst sample with redacted payloads and headers, and each trace's waterfall; capture time and version |
| Incident detail | Cause | Cause card and Related issues; change Cause |
| Incident detail | Alerts | Each Alert's source kind (rule, Detector, health check, uptime), scope, observed vs Baseline, state, link to rule/check/monitor |
| Incident detail | Timeline | Append-only entries with actor; comment box |
| Incident detail | Links | External links (add/remove), Recurrence links, deep links to Explore, Errors, endpoint, app |
| Alert rules | List / editor | All fields and 23 metrics; preview with threshold and would-have-fired marks; recent Incidents |
| Errors list | Filters | Status (default Unresolved), app, environment, range, source kind; sort by last seen or occurrences |
| Errors list | List | Title, app, sparkline, first and last seen, environments, Affected consumer count, Regression and server-caused chips |
| Issue detail | Overview | Occurrences over time, per-environment counts, Affected consumers, linked Incidents with role |
| Issue detail | Samples | Exception: stack trace and request; response: status, normalised message, one redacted raw example |
| Issue detail | Triage | Resolve, ignore, unresolve, un-ignore, confirm/reject server-caused, External links, history |
| Notification channels | Channels | List, create, edit, delete, test (admins); read-only for others |
| Notification channels | Environment switches | Per non-production environment: "Notify for this environment" |
| Detectors | Detector list | Seven Detectors: on/off, Sensitivity, "learning until …" per app |
| Detectors | Overrides | Per-app on/off and Sensitivity |
| Detectors | Exclusions | App, endpoint or status code per Detector |
| Detectors | Mutes | Detector or Alert rule, optional app/endpoint, duration or window |

### 6.3 UI Elements

| Page/Screen | Module Name | UI Elements |
|---|---|---|
| Incidents list | Toolbar | Range picker, state/Severity/environment/app selects, pagination |
| Incidents list | Row | Mono `INC-n`, title, Severity chip, state chip, environment chip, duration, Impact line ("38 consumers · 4 endpoints · 41% failing") |
| Incident detail | Header | Inline title editor, Severity select (with "set by a person" note), Acknowledge / Resolve / Reopen buttons, assignee picker (project members) |
| Incident detail | Impact | Consumer table, Anonymous traffic row, endpoint table, nudge notice |
| Incident detail | Breakdowns | Tabs per dimension; table of value, failure share, Baseline share, highlight |
| Incident detail | Evidence | Sample tabs (first, latest, worst); `code-block` payloads; trace waterfall |
| Incident detail | Timeline | Ordered list; actor avatar/name or "System"/Detector/rule; comment textarea |
| Incident detail | Links | URL plus optional title form; provider icon (GitHub or generic) |
| Errors list | Row | Sparkline, chips (Regression, Server-caused?, Ignored), counts in mono |
| Issue detail | Triage | Resolve / Ignore buttons, server-caused confirm/reject, resolver and time |
| Notification channels | Channel form | Type select, name, type-specific config (recipients, URL, secret), Test button with result |
| Detectors | Settings | Per-Detector toggle, Low/Medium/High segmented control, override table, exclusion form, mute form with start/end or duration |
| Every page | Permission gating | Action controls hidden when the capability (`respond_incidents`, `manage_alerts`) is absent |

### 6.4 Responsiveness / Platform Behavior

- **Desktop (≥ 1200 px)**: Incident detail in two columns.
- **Tablet and narrow desktop**: one column; side column content moves under the header.
- **Phone (< 860 px)**: `page-gutter` 16 px; list rows stack (title line, chips line, numbers line); tables scroll horizontally inside their card; actions collapse into a menu. Notifications deep-link here, so the detail header, Impact line and Acknowledge must work on a phone.
- **Keyboard**: list rows are links; Enter opens; actions in tab order after the title.

## 7. Functional Requirements

Priority: **Must** = in v1 scope of the spec. **Should** = in v1 but may slip without breaking the flow. Phase = the spec's build phase.

| ID | Feature | Description | Priority | Phase | Trace |
|---|---|---|---|---|---|
| FR1 | Section switches | The system SHALL release Incidents, Errors, Notification channels and Detectors by four server switches (`sections.*`), all off by default, read by the console at runtime; with a switch off the section shows "Coming soon" and Incidents are still recorded. | Must | 1 | T01 (done) |
| FR2 | Permission matrix | The system SHALL let view access (Viewer, read key) read everything; `respond_incidents` (Editor and above) act on Incidents, Issues and External links; `manage_alerts` (project Admin, org owner/admin) change Alert rules, Detector settings, Exclusions, Mutes, Notification channels and the per-environment switch. The read key SHALL never mutate. | Must | 1 | S81–86 · T02 (done), T09 |
| FR3 | Alert record | The system SHALL store every breach of an Alert rule, Detector, health check or uptime monitor as an Alert with source kind, Detector key, scope (app, environment, optional endpoint, status class, Fingerprint), observed and Baseline values, and its Incident; at most one open Alert per source and scope. | Must | 1 | S10, S11, S91 · T03, T07, T10 |
| FR4 | Rules unchanged | The system SHALL keep every existing Alert rule evaluating on all 23 metrics with its filters, schedule and notify/resolve delays. | Must | 1 | S22 · T03, T05 |
| FR5 | Migration | The system SHALL turn each existing alert, health-check and uptime event into an Alert with its own Incident (state copied, Severity Medium, no Evidence); re-running changes nothing; only new Alerts are grouped. | Must | 1 | S90, S91 · T03, T07 |
| FR6 | Reference | The system SHALL give each Incident a per-project sequential reference `INC-<n>` starting at 1, never reused, unique under concurrent openings. | Must | 1 | S26 · T03 |
| FR7 | Title | The system SHALL generate a title from the Cause or the Detector/rule and its scope (e.g. "412 Insufficient disk space on backend · 4 endpoints"); a person MAY edit it, and an edited title SHALL never be regenerated. | Must | 1 | S27, S28 · T03, T09, T15 |
| FR8 | Grouping | The system SHALL attach a triggering Alert by these rules in order: (1) open Incident in the same project and environment whose Cause or Related issues include the Alert's Fingerprint; (2) open Incident in the same project, environment and app that started, or has an Alert that triggered, within the last 10 min; (3) Incident with the same cause key resolved < 30 min ago, reopened; (4) a new Incident. Never across environments; never across apps in v1. | Must | 1–2 | S23–25 · T08, T15 |
| FR9 | Auto-resolve | The system SHALL resolve an open or acknowledged Incident when all its Alerts have been clear for 10 consecutive minutes. | Must | 1 | S29 · T08 |
| FR10 | Manual state | The system SHALL let a responder acknowledge, resolve and reopen an Incident; resolving while Alerts still fire is allowed, and the Timeline names the firing Alerts. | Must | 1 | S30–32 · T09 |
| FR11 | Reopen and Recurrence | The system SHALL reopen an Incident when its cause key fires within 30 min of resolving (reopen count +1, "reopened" notification); later, it SHALL open a new Incident linked as a Recurrence, shown on both. The cause key is the Cause Fingerprint when there is one, else the Alert's source and scope. | Must | 1–2 | S33, S34 · T08, T15 |
| FR12 | Assign and comment | The system SHALL let a responder assign one project member (or none) and add comments. Assigning a non-member is refused. | Must | 1 | S35, S36 · T09 |
| FR13 | Timeline | The system SHALL record an append-only Timeline per Incident with actor (user, system, Detector or rule) and structured payload, for: opened, Alert joined, Alert resolved, Severity changed, state changed, assignee changed, comment, notification sent / failed / not sent (per channel, with reason), Mute active, Cause changed, title changed, reopened, Recurrence linked, External link added / removed. No entry can be edited or deleted. | Must | 1 | S37, S38 · T03, T06, T09, T24 |
| FR14 | Severity computed | The system SHALL compute Severity on open and on every evaluation from failing share, Affected consumers (Anonymous traffic counts as one), endpoints affected, duration and the production flag, starting with the calibration in §7.4. | Must | 4 | S39, S40 · T23 |
| FR15 | Severity rules | Severity SHALL only rise automatically; a person's override SHALL freeze it; non-production SHALL be capped at Medium; every change SHALL be on the Timeline. | Must | 4 | S41–43 · T23 |
| FR16 | Incidents list | The system SHALL list Incidents filterable by state, Severity, environment, app and range, ordered open first, then Severity, then start time; serve an open-Incident count for the badge; and report whether the ingest-trouble holdback is active. | Must | 1 | S21, S26 · T03, T18, T23 |
| FR17 | Incident detail | The system SHALL show the header, Alerts (source kind, scope, observed vs Baseline, link to source), Impact, Breakdowns, Evidence, Cause and Related issues, Timeline, External links and Recurrence links, with actions shown only to permitted people. | Must | 1–4 | S37, S44–55 · T03, T07, T15, T20–22 |
| FR18 | Detectors on by default | The system SHALL run seven Detectors for every project when `sections.detectors` is on, per app, environment and endpoint, inside `alerts.evaluate`, over minute-aligned windows that exclude the current minute; minutes with no data are not zero. | Must | 3 | S1, S2 · T10 |
| FR19 | Endpoint minimum | An endpoint with fewer than 20 requests or 5 failures in the window SHALL count only toward the app-level view. | Must | 3 | S14 · T10 |
| FR20 | Learning period and Baselines | During an app's first 24 h only fixed-threshold Detectors SHALL run (Error burn, New Issue, Issue escalation, health check, uptime). From 24 h Baselines SHALL use the trailing 24 h; from 3 weeks, the same hour of the week over up to 6 weeks with robust median/MAD. The Detectors page SHALL show "learning until …". | Must | 3 | S12, S13 · T16 |
| FR21 | Error burn | The system SHALL alert when server failures (5xx plus server-caused 4xx) against a hidden 99.5% target burn above the factor in both windows of a pair: 1 h and 5 min at 14.4×, or 6 h and 30 min at 6×. | Must | 3 | S2, S4 · T10, T13 |
| FR22 | Client error burst | The system SHALL alert on non-server-caused 4xx (429 included) by a one-sided binomial test against the Baseline 4xx rate, also requiring the Sensitivity ratio and ≥ 10 such responses. | Must | 3 | S3 · T16 |
| FR23 | Latency regression | The system SHALL alert when p95 is at or above the Sensitivity ratio of the Baseline for 3 consecutive evaluations, and clear when it returns. | Must | 3 | S6 · T17 |
| FR24 | Traffic drop | The system SHALL alert when request count falls below the Baseline by the Sensitivity threshold while ≥ 10 requests were expected, or when an app that normally reports is silent for 5 min. | Must | 3 | S7 · T18 |
| FR25 | New Issue | The system SHALL alert when a first-seen Fingerprint reaches 5 occurrences or persists for 2 min. | Must | 2 | S8 · T14 |
| FR26 | Issue escalation | The system SHALL alert when an Issue's current hour exceeds its hourly limit, recomputed daily per §7.3. Ignored Issues and rejected Fingerprints never trigger New Issue or escalation. | Must | 2 | S9 · T14 |
| FR27 | Health check and uptime | Existing health checks (5 s timeout, one retry) and uptime monitors (3 missed heartbeats) SHALL raise Alerts that join Incidents. | Must | 1 | S10, S11 · T07 |
| FR28 | Sensitivity | Admins SHALL set each Detector's Sensitivity Low, Medium or High, mapping to robust z-score thresholds 4, 3, 2.5 and Baseline ratios 3×, 2×, 1.5×; raw numbers are never shown. | Must | 3 | S15 · T19 |
| FR29 | Per-app overrides | An app override of on/off and Sensitivity SHALL win over the project setting. | Must | 3 | S16 · T19 |
| FR30 | Exclusions | An Exclusion SHALL permanently keep an app, endpoint or status code out of one Detector, including its app-level view. | Must | 3 | S17 · T19 |
| FR31 | Mutes | Admins SHALL Mute a Detector or Alert rule for a duration or window, optionally narrowed to an app or endpoint. Incidents opened under a Mute SHALL be recorded, labelled muted, get a "Mute active" entry, and send nothing; Issue counts are unaffected. | Must | 3 | S18, S19 · T19 |
| FR32 | Ingest holdback | When the ingest edge reports rejections or lag for the project in the window, Traffic drop and uptime Alerts SHALL be held back and the Incidents page SHALL show "APILens ingest degraded"; both clear on recovery. | Must | 3 | S20, S21 · T18 |
| FR33 | Fingerprint at ingest | The system SHALL compute and store a Fingerprint with a fingerprint version on exception rows (type plus top in-app frame, else normalised message) and on error-response rows (status plus normalised response message), and backfill rows within retention so existing groups keep their identity. | Must | 2 | S56, S57 · T11, T13 |
| FR34 | Response message | The system SHALL extract the message from JSON bodies (first of `message`, `error.message`, `error` when a string, `detail`, `title`, `errors[0].message`), else the first line up to 200 characters, else nothing (status only), and normalise numbers, UUIDs, hex ids, emails and quoted values into placeholders. | Must | 2 | S59, S60 · T13 |
| FR35 | Issue creation | Exceptions, 5xx and server-caused 4xx SHALL create Issues; ordinary client 4xx never do. One Issue per app across environments, with per-environment counts. | Must | 2 | S58, S61 · T11, T13 |
| FR36 | Server-caused classification | A built-in keyword list (disk, database, connection refused, timeout, out of memory, unavailable, internal) SHALL suggest server-caused for a 4xx Fingerprint; a suggestion counts until rejected; a person confirms or rejects once and it sticks; a person MAY mark any 4xx Fingerprint server-caused; a rejected one is an ordinary client error from the next evaluation, never re-suggested, its Issue kept as ignored. | Must | 2 | S4, S5 · T13, T21 |
| FR37 | Issue upkeep | A once-a-minute job SHALL upsert Issues and per-environment counts and first/last seen from ClickHouse; listing Issues SHALL never re-hash raw logs. | Must | 2 | S62 · T11 |
| FR38 | Triage | Responders SHALL resolve, ignore, unresolve and un-ignore Issues; the Issue shows who and when. Ignored Issues keep counting and leave the default list. | Must | 2 | S63, S65 · T12 |
| FR39 | Regression | A resolved Issue that occurs again SHALL return to Unresolved with the Regression flag and time set. | Must | 2 | S64 · T12 |
| FR40 | Issue auto-resolve | An Issue with no occurrences for 14 days SHALL resolve with the system as resolver. | Must | 2 | S66 · T12 |
| FR41 | Issue retention | Issues SHALL be kept for the life of the project and keep their first-seen time after occurrences age out (raw 90 days, hourly 400 days). | Must | 2 | S69 · T11 |
| FR42 | Errors page | The console SHALL list and show Issues per §6.2, including linked Incidents with role. | Must | 2 | S62, S70 · T11, T13, T15 |
| FR43 | Cause and Related | On open and on every Evidence refresh, the Fingerprint Breakdown over the Incident's failing requests SHALL set the Cause (≥ 50% of failures) and Related issues (10–50%); a person's Cause SHALL win and never be overwritten. | Must | 2 | S67, S68 · T15 |
| FR44 | Impact | The system SHALL compute Affected consumers (requests, failures, first and last affected), Anonymous traffic as one bucket with its share, endpoints with failing share and p95, and peak failing share, from raw rows bounded to the window and scope; cache a summary refreshed every 5 min and final at resolve. For latency-only Incidents a degraded response is one slower than the Alert's threshold. | Must | 4 | S44–47 · T20 |
| FR45 | Breakdowns | The system SHALL rank values of endpoint, status code, response message, Consumer, consumer group, release and app instance by failure share against Baseline traffic share, refreshed every 5 min; a responder MAY mark a response message server-caused from it. | Must | 4 | S48 · T21 |
| FR46 | Evidence | The system SHALL capture one versioned Evidence snapshot per Incident (Breakdowns; first, latest and worst samples with redacted payloads and headers; their traces; the metric curve; Affected consumers; linked Issue summaries) on open and every 5 min, freeze it at resolve, start a new version on reopen keeping earlier ones, re-apply the project's current redaction rules and record the redaction version, keep it 400 days, and return the whole bundle in one call. | Must | 4 | S49–54, S89 · T22 |
| FR47 | Deep links | Incident detail SHALL link to Explore, Errors, the endpoint and the app, filtered to the Incident's window. | Must | 4 | S55 · T22 |
| FR48 | Notify on Incident changes | The system SHALL notify only when an Incident opens, its Severity rises (≤ once per 15 min per Incident), it resolves, or it reopens. Alerts joining or resolving inside an Incident SHALL send nothing. No reminders. | Must | 1 | S71–74 · T06, T08, T23 |
| FR49 | Routing | Detector Incidents SHALL go to all project channels, rule Incidents to the rule's channels, mixed Incidents to the union; muted Incidents and non-production environments whose switch is off SHALL send nothing (recorded on the Timeline). | Must | 1 | S76, S77 · T06, T10, T19 |
| FR50 | Content | Email, Slack and Teams SHALL show title, Severity, state, duration, the Impact line, the top Breakdown and the deep link. | Must | 1–4 | S75 · T06, T20, T21 |
| FR51 | Webhooks | Webhooks SHALL send `incident.opened`, `incident.updated` and `incident.resolved`, carrying the Incident and its Alerts, signed with the existing HMAC scheme; `alert.*`, `uptime.*` and `health_check.*` are no longer sent. | Must | 1 | S78, S79 · T06, T07 |
| FR52 | Delivery record | Delivery SHALL reuse the existing per-channel jobs and retries; every attempt SHALL be on the Timeline per channel as sent or failed. | Must | 1 | S37 · T06 |
| FR53 | Notification channels UI | Admins SHALL list, create, edit, delete and test email, Slack, Teams and webhook channels and set the per-environment switch; others see them read-only; the console never says "Alert channels". | Must | 1 | S80 · T04, T06 |
| FR54 | Alert-rule editor | Admins SHALL list, create, edit, enable, disable and delete rules with every field and all 23 metrics, see a preview with would-have-fired marks, and navigate rule ↔ Incidents. | Must | 1 | S22 · T05 |
| FR55 | Read API | The REST API SHALL list and read Incidents, Alerts, Issues and Evidence, and the open count, with view access or the project read key. | Must | 1–4 | S85 · T03, T11, T22 |
| FR56 | Respond API | The REST API SHALL accept respond actions with a user token and refuse them for the read key and for people without `respond_incidents`. | Must | 1 | S86 · T09 |
| FR57 | External links | Responders SHALL add (URL, optional title) and remove many links on an Incident or Issue; provider is GitHub when detected (external id `owner/repo#n`) else generic; remote state, reason, sync state and last sync time are stored empty in v1; only http(s) URLs are accepted. | Must | 4 | S87, S88 · T24 |

### 7.1 Detail: Incidents and grouping (FR6–FR13)

- **User value**: one record per episode with a shareable reference and an honest history.
- **Behaviour**:
  - Grouping runs when an Alert enters `triggered`, in the same transaction that opens the Alert, so an Alert is never left without an Incident.
  - "Within the last 10 minutes" is measured from the Alert's trigger time against the Incident's `started_at` and its latest Alert trigger time.
  - Auto-resolve counts from the moment the last firing Alert resolved; a new Alert joining resets it.
  - An acknowledged Incident still auto-resolves.
- **Edge cases**:
  - Two Alerts trigger in the same minute on the same app: both land in one Incident (row lock on the candidate Incident).
  - Staging and production breach together: two Incidents. Two apps breach together: two Incidents.
  - An Alert matches rule 1 for Incident A and rule 2 for Incident B: rule 1 wins.
  - Manual resolve while firing: stays resolved; later Alerts from those still-firing sources do not reopen it unless they resolve and trigger again (they are the same open Alert).
  - A rule or health check is deleted while its Alert is open: the Alert resolves with the system as actor (existing `ON DELETE` behaviour must not orphan the Incident; see architecture).
  - Concurrent openings never share a reference; two projects both start at `INC-1`.

### 7.2 Detail: Detectors (FR18–FR32)

- **User value**: protection without writing rules, and noise control without statistics.
- **Behaviour**: Detectors run only when `sections.detectors` is on; each Detector's Alert carries its key, scope, observed and Baseline values. Detector Alerts use the same `ok → pending → triggered → resolving` idea as rules, with Detector-specific triggers (e.g. 3 consecutive evaluations for latency).
- **Edge cases**:
  - Endpoints under the minimum still feed the app-level view; an endpoint with 3 requests and 1 failure never raises an endpoint Alert.
  - Traffic drop never fires for an endpoint that expects fewer than 10 requests in the window (a quiet endpoint with 2 requests/hour).
  - An app in its Learning period raises no Client error burst, Latency regression or Traffic drop Alerts, while Error burn still works.
  - Route-template duplicates (`{id}` vs `:id`) split an endpoint's volume; see Open Question 5.
  - With ingest degraded, Traffic drop and uptime Alerts are held back, not delayed: conditions that persist after recovery are evaluated normally.
  - Valkey not configured on a self-hosted install: no ingest signal, so no holdback (see Open Question 2).

### 7.3 Detail: Issue escalation limit (FR26)

- Recomputed once a day from the previous week's hourly counts.
- **Issues 7 days or older**: limit = max(spike, bursty), where
  - spike = weighted average + min(max((avg + 5·std) / avg, 5), 8) · avg, the weighted average being hourly volume weighted by day of week;
  - bursty = max hourly volume · min(max(2, 5·e^(−0.65·cv)), 5), cv the coefficient of variation.
- **Issues younger than 7 days**: 10 × their maximum hourly volume.
- **Edge cases**: a cron-like Issue at its usual burst raises nothing; a steady 10/hour Issue jumping to 200 in an hour raises an Alert.

### 7.4 Detail: Severity calibration (FR14, FR15)

| Severity | Condition |
|---|---|
| Critical | production and (failing share ≥ 50% or ≥ 25 Affected consumers or the app is down) |
| High | failing share ≥ 20% or ≥ 5 Affected consumers |
| Medium | everything else |
| Low | latency-only Incidents with no failing share |

- Starting calibration; T25 and T26 tune it and write changes back to the spec. Duration is an input that the starting table does not use yet.
- Until Phase 4 ships Impact, every Incident is Medium (T03).

### 7.5 Detail: Issues and server-caused (FR33–FR42)

- **Edge cases**:
  - "User 123 not found" and "User 456 not found" share a Fingerprint.
  - A burst of `401 "invalid token"` creates no Issue and counts as no server failure.
  - A response with no body fingerprints on status only.
  - An exception whose messages differ only in ids shares a Fingerprint; different top in-app frames don't.
  - Changing the algorithm bumps the fingerprint version; existing Issues keep their Fingerprints (ADR 0017).
  - Rejecting server-caused takes effect from the next evaluation; confirming survives later fingerprint refreshes.

### 7.6 Detail: Impact, Breakdowns, Evidence (FR43–FR47)

- **Edge cases**:
  - A Consumer with only successful requests is not affected.
  - Evenly spread failures highlight no Breakdown value.
  - A 429 burst from two Consumers puts them first in the Consumer Breakdown and in the notification.
  - A field added to the redaction deny list after ingest but before capture is redacted in Evidence.
  - A frozen version never changes; a reopen creates a new version.
  - The Impact query is measured on a 60-hour window (T20) because it reads raw rows.

### 7.7 Detail: Notifications (FR48–FR53)

- **Edge cases**:
  - A replayed or retried evaluation never notifies twice (unique jobs).
  - A failed delivery is retried as today (5 retries) and shows as failed on the Timeline.
  - A staging Incident with the switch off gets a "not notified: non-production" entry and delivers nothing.
  - A Mute that ends while an Incident is open does not send a late "opened"; new Incidents notify again.
  - A channel deleted while an Incident is open is simply absent from later deliveries.

## 8. Non-Functional Requirements

### Performance
- `alerts.evaluate` (rules plus Detectors plus Incident lifecycle) SHALL finish within its 60 s River timeout every minute; the Detector share is measured on an app with 200 endpoints (T10).
- Detection latency: an outage opens an Incident within 5 min of its first failing minute (T25).
- Impact and Breakdown queries read raw rows bounded by project, app, environment and the Incident's window; runtime on a 60 h window is measured and recorded (T20).
- Issue lists read Postgres plus the fingerprint rollups, never raw-log hashing (ADR 0017).
- Issue escalation limits are recomputed daily, not every minute (T14).

### Correctness and idempotency
- Alert recording keeps its row-locked, idempotent transaction; Incident attach, Timeline entries and notification jobs are written in the same transaction.
- Notification jobs are unique per Incident change, so retries and replays cannot double-send.
- References are allocated under a row lock: unique and gap-tolerant, never reused.

### Security and privacy
- Every ClickHouse query filters on the resolved project first (existing `tenantFilter`).
- Every endpoint goes through `authz.Guard`; SpiceDB unavailable answers 503 (fail closed).
- Notification channel configs stay sealed (`SealChannelConfig`); webhooks keep `X-APILens-Signature` HMAC and the SSRF-guarded client.
- Evidence re-applies the project's current privacy deny list (`internal/controlplane/privacy` `Redactor`) at capture and records the redaction version; Evidence is never less redacted than stored telemetry.
- External links accept http and https only.
- Test fixtures are synthesized; no real customer payloads (T25).

### Retention
- Incidents, Timeline and Evidence: 400 days, independent of telemetry retention (raw 90 days, 1-minute rollups 30 days, hourly 400 days).
- Issues: life of the project.
- Project purge removes all of it with the project.

### Accessibility
- §5 Accessibility; axe checks in the fake-backend Playwright specs.

### Operability
- Prometheus counters and histograms for Detector evaluations, Alerts raised per Detector, evaluation duration, Evidence capture duration and size, and notifications per Incident change (the notifier already exports a sent counter).
- Every Detector decision needed by T26 (Detector, scope, observed vs Baseline) is reconstructible from Alerts.

### Compatibility and rollout
- No new infrastructure: Postgres, ClickHouse and River are already required; Valkey stays optional as today (see Open Question 2 for the holdback without it).
- The committed OpenAPI spec (`api/openapi/apilens.v1.json`) is regenerated; CI's codegen drift check stays green.
- `GET /api/v1/projects/{project}/incidents` changes shape (events-by-rule → Incidents). Its only consumer is the console badge route, updated in T03.
- Webhook type families `alert.*`, `uptime.*`, `health_check.*` are retired (decided in ADR 0015); the webhook docs list the new types with an example.
- Phases ship behind `sections.*`; the owner of the Nov 23 "Coming soon" decision signs off before Phase 1 ships.

## 9. Out of Scope

- Paging and on-call: rotations, escalation policies, commander roles, reminders, status pages, postmortems (ADR 0013).
- User-defined SLOs and error-budget pages (Error burn uses a hidden 99.5% target).
- Automatic GitHub integration: the GitHub App, automatic issue creation, two-way sync, suspect commits, CODEOWNERS assignment.
- The MCP `get_incident` tool (right after v1).
- AI root-cause analysis, AI server-caused classification and fix PRs.
- v1.1: grouping across apps using traces and blaming downstream dependencies; AI-call Detectors (spend, LLM latency and errors); a per-Consumer anomaly Detector; a traffic surge Detector; Breakdowns by allowlisted header values and by AI model or provider.
- Later: payload-shape drift and breaking-change detection; conditional Issue ignores; "resolved in next release"; merging and splitting Incidents by hand; per-app custom response-message field paths.
- App health and Apdex changes (health still ignores 4xx and server-caused failures; reflecting open Incidents in health comes after v1).
- Deploys and Performance pages stay "Coming soon".

## 10. Open Questions

Each needs a decision before the named ticket starts. A recommendation is given for each.

1. **Manual reopen vs auto-resolve (T09).** A person reopens an Incident whose Alerts are all clear; FR9 would resolve it again 10 min later. *Recommendation:* a manually reopened Incident does not auto-resolve until an Alert joins it or a person resolves it.
2. **Ingest-trouble signal (T18).** The edge counts rejections per app per UTC day in Valkey (`apilens:ingest:stats:`) and globally in Prometheus; there is no per-project, per-minute signal and no lag signal. What exactly is "rejections or lag in the window", and what happens when Valkey is not configured? *Recommendation:* per-project per-minute Valkey counters of rejected records and 503 backpressure answers; any backpressure, or rejections above a share to be set by T18's tests, means degraded; no Valkey means no holdback.
3. **Evidence bounds (T22).** The spec does not size the metric curve ("around start and end"), the number of spans kept per sample trace, or a per-snapshot byte cap. *Recommendation:* decide caps in T22 from the disk-full replay's measured snapshot size, and record them in ADR 0014.
4. **Audit events for detection settings (T10, T19).** Alert rules and channels write `alert_rule.*` / `alert_channel.*` audit events today. Should Detector settings, Exclusions, Mutes and the per-environment switch? *Recommendation:* yes, as project-scoped audit kinds; respond actions stay on the Timeline only.
5. **Data-quality prerequisites (before Phases 3 and 4).** Five fixes from the spec (duplicate route templates `{id}`/`:id`, UUID segments in the Python sidecar, 0-byte sizes from OpenTelemetry Java, span offsets, Java span names) have no tickets in `.scratch/incidents/issues/`. Who owns them? *Recommendation:* ticket them as 27–31, blocking T16 and T21.
6. **Release sign-off (Phase 1).** Who is the owner of the Nov 23 decision, and when do they review? *Recommendation:* name them on T03 before it merges to the shared deploy.
7. **Non-production cap vs a person's override (T23).** The spec caps non-production at Medium and lets a person override Severity, but doesn't say which wins. *Recommendation:* the cap limits automatic changes only; a person may set any Severity, and the Timeline shows who did.

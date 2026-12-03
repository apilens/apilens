# Technical Architecture: Incidents, Issues and built-in detection

> Companion to [`incidents-requirements.md`](incidents-requirements.md) (FR numbers below refer to it). Decisions come from [`docs/specs/incidents.md`](../../docs/specs/incidents.md) and ADRs 0012–0017.
>
> **Constrained by the existing codebase** on `feat/incidents` (based on `origin/main-sandbox`). Every element is labelled:
> - **Exists**: in the code today, with its file.
> - **Decided**: settled by the spec, an ADR or a ticket.
> - **Proposed**: this document's design for something the spec leaves open; confirm it in the named ticket (and an ADR where noted) before building.
>
> Table, column, route and package names marked Proposed are provisional until their ticket lands.

## 1. Architecture Design

```mermaid
graph TD
    subgraph Clients
        SDK["SDKs / OpenTelemetry"]
        UI["Console: apps/ui (Next.js)"]
        INT["Integrators: read key, user token"]
        RCV["Channels: email, Slack, Teams, webhook"]
    end

    subgraph EdgeRole["edge role: internal/ingest, internal/pipeline"]
        AUTH["API key, validation, privacy mask (Exists)"]
        FPR["internal/fingerprint (Proposed)"]
        SIG["Ingest health per project-minute (Proposed)"]
    end

    subgraph CH["ClickHouse"]
        RAW["api_requests, api_logs, api_spans<br/>+ fingerprint columns (Decided, ADR 0017)"]
        R1["api_requests_1m / _1h (Exists)"]
        E1["api_errors_1m / _1h (Proposed)"]
    end

    subgraph WorkerRole["worker role: River jobs"]
        EVAL["alerts.evaluate, 1 min<br/>rule Evaluator (Exists) + Detector engine (Decided, ADR 0016)"]
        HCU["alerts.health_checks, alerts.uptime (Exists)"]
        INCM["Incident manager: grouping, lifecycle,<br/>Severity, Timeline (Decided, ADR 0015)"]
        CAP["incidents.capture: Impact, Breakdowns,<br/>Cause, Evidence (Decided, ADR 0014)"]
        ISS["issues.upkeep 1 min, issues.limits daily (Decided)"]
        NOT["alerts.notify / alerts.deliver (Exists, re-keyed)"]
        RET["incidents.retention daily (Proposed)"]
    end

    subgraph PGS["Postgres control plane"]
        PG[("alert_rules, alert_events = Alerts,<br/>incidents, incident_timeline, incident_issues,<br/>incident_evidence, issues, detector_*, mutes,<br/>external_links, notification_channels")]
    end

    subgraph QueryRole["query role: internal/query (Huma v2)"]
        API["/api/v1/projects/{project}/…"]
        GUARD["authz.Guard → SpiceDB: view, respond_incidents, manage_alerts"]
    end

    VK[("Valkey")]

    SDK --> AUTH --> FPR --> RAW
    AUTH --> SIG --> VK
    RAW --> R1
    RAW --> E1
    EVAL --> R1
    EVAL --> E1
    EVAL --> VK
    EVAL --> INCM
    HCU --> INCM
    INCM --> PG
    INCM --> NOT --> RCV
    CAP --> RAW
    CAP --> PG
    ISS --> E1
    ISS --> PG
    RET --> PG
    UI --> API
    INT --> API
    API --> GUARD
    API --> PG
    API --> RAW
```

### Package layout (Go)

| Package | Status | Responsibility | FRs |
|---|---|---|---|
| `internal/fingerprint` | Proposed | Pure functions, no imports beyond the standard library: exception Fingerprint, response-message extraction and normalisation, response Fingerprint, `Version`. Imported by `internal/pipeline` (ingest) and `internal/issues`. Home of the table-driven unit tests. | FR33, FR34 |
| `internal/alerts` | Exists | Rule `Evaluator` (`evaluate.go`), state machine `Step` (`state.go`), `HealthChecker`, `UptimeChecker`, `Notifier` (`notify.go`), `Poster` (`deliver.go`), templates (`notification.go`). Grows: Alert source kinds and scope, calls into `incidents` inside the Alert transaction, Incident notifications. | FR3–FR5, FR27, FR48–FR52 |
| `internal/alerts/detect` | Proposed | Detector interface, the seven Detectors, Baselines, Learning period, Sensitivity, settings resolution (project → app override → Exclusions → Mutes), `detector_state`. | FR18–FR32 |
| `internal/incidents` | Proposed | Incident domain: `Attach` (grouping), `Tick` (auto-resolve, Severity), manual actions, Timeline writer, references, cause key; capture job (Impact, Breakdowns, Cause linking, Evidence, redaction); retention job. Imports neither `alerts` nor `query`. | FR6–FR17, FR43–FR47 |
| `internal/issues` | Proposed | Issue store, `issues.upkeep` (minute), `issues.limits` (daily), regression, 14-day auto-resolve, server-caused keyword suggestion, backfill job. | FR25, FR26, FR35–FR41 |
| `internal/query` | Exists | Huma handlers. New files next to `alerts.go`: `incidents.go` (replaces today's events-by-rule feed), `issues.go`, `detectors.go`, `mutes.go`, `external_links.go`. | FR16, FR17, FR42, FR53–FR57 |
| `internal/controlplane/store` | Exists | sqlc queries (`queries/*.sql` → `db/*.sql.go`) for every new table. | all |
| `internal/migrations` | Exists | goose migrations: next free numbers are Postgres `00054`, ClickHouse `00012`. | all |
| `internal/retention` | Exists | Registers the new ClickHouse rollups as retention signals. | FR41 |

Import direction (enforced by `depguard`): `query → incidents, issues, alerts`; `alerts → incidents, alerts/detect`; `alerts/detect → issues` (server-caused set, Issue limits); `pipeline → fingerprint`; `incidents` and `issues` never import `alerts` or `query`.

## 2. Technology Description

- **Language**: Go 1.27 (toolchain 1.27.3), one binary, roles picked by `apilens -target=<role>` (Exists).
- **API framework**: Huma v2.39 over `net/http`; OpenAPI 3.1 committed at `api/openapi/apilens.v1.json` and checked for drift in CI (Exists).
- **Postgres**: pgx v5.11, sqlc-generated queries, goose v3.29 migrations (Exists).
- **ClickHouse**: clickhouse-go v2.49; tenant-first `ORDER BY`, `AggregatingMergeTree` rollups fed by materialized views (Exists).
- **Jobs**: River v0.51 (`riverpgxv5`), registered through `internal/platform/jobs` (`AddWorker`, periodic jobs with `RunOnStart`) (Exists).
- **Authorization**: SpiceDB via authzed-go v1.11, schema `authz/schema.zed`; `respond_incidents` added in T02 (Exists).
- **Cache/counters**: Valkey (valkey-go); ingest health counters already live there (`internal/ingest/stats.go`) (Exists).
- **Metrics**: Prometheus client 1.25 (Exists).
- **Console**: Next.js ^16.4, React ~19.2, zod ~4.6; vitest ~4.1 unit tests; Playwright ~1.64 with the fake-backend config (`playwright.fake.config.ts`) and `@axe-core/playwright` (Exists).
- **Integration tests**: testcontainers-go v0.44 with real Postgres and ClickHouse; the evaluator's `RunDue(ctx, now)` steps the clock (Exists).
- **New third-party dependencies**: none (Proposed). Statistics (binomial tail, median/MAD, robust z) are a few functions over `math`; Fingerprints use `crypto/sha256`.
- **Packaging**: `deploy/compose` and `deploy/helm/apilens`; the four `sections.*` switches are already documented there (T01).

## 3. Route / Endpoint Definitions

### 3.1 REST API (query role)

All paths are under `/api/v1/projects/{project}` (`{project}` is the slug that `authz.Guard` reads). **View** = session with `project.view` or the project read key. **Respond** = session or user bearer token with `respond_incidents`; never the read key. **Manage** = `manage_alerts`.

| Route | Method | Access | Purpose | Status | FR / Ticket |
|---|---|---|---|---|---|
| `/incidents` | GET | View | List Incidents (filters, cursor) plus the ingest-degraded flag | Exists as events-by-rule feed; **replaced** | FR16 · T03, T18 |
| `/incidents/open-count` | GET | View | Open-Incident count for the badge | Proposed | FR16 · T03 |
| `/incidents/{ref}` | GET | View | Detail: Alerts, Timeline (first page), Impact, Breakdowns, latest Evidence, Cause/Related, links | Proposed | FR17 · T03, T15, T20–22 |
| `/incidents/{ref}/timeline` | GET | View | Further Timeline pages (cursor on entry id) | Proposed | FR13 · T03 |
| `/incidents/{ref}/evidence` | GET | View | Whole Evidence bundle; `?version=n` for earlier versions | Proposed | FR46 · T22 |
| `/incidents/{ref}/acknowledge` | POST | Respond | Acknowledge | Proposed | FR10 · T09 |
| `/incidents/{ref}/resolve` | POST | Respond | Resolve by hand | Proposed | FR10 · T09 |
| `/incidents/{ref}/reopen` | POST | Respond | Reopen by hand | Proposed | FR10 · T09 |
| `/incidents/{ref}` | PATCH | Respond | Set `title`, `severity`, `assignee_id` (each change its own Timeline entry) | Proposed | FR7, FR12, FR15 · T09, T23 |
| `/incidents/{ref}/cause` | PUT | Respond | Set the Cause Issue | Proposed | FR43 · T15 |
| `/incidents/{ref}/comments` | POST | Respond | Add a comment | Proposed | FR12 · T09 |
| `/incidents/{ref}/links` | POST | Respond | Add an External link | Proposed | FR57 · T24 |
| `/incidents/{ref}/links/{id}` | DELETE | Respond | Remove an External link | Proposed | FR57 · T24 |
| `/alerts/events` | GET | View | List Alerts; gains source kind, scope, Baseline and Incident reference | Exists, extended | FR3 · T03 |
| `/issues` | GET | View | List Issues (status, app, environment, range, source; sort) | Proposed | FR42 · T11, T13 |
| `/issues/{issue}` | GET | View | Issue detail: series, per-environment counts, Affected consumers, samples, linked Incidents, links | Proposed | FR42 · T11, T15 |
| `/issues/{issue}/resolve` | POST | Respond | Resolve | Proposed | FR38 · T12 |
| `/issues/{issue}/ignore` | POST | Respond | Ignore | Proposed | FR38 · T12 |
| `/issues/{issue}/unresolve` | POST | Respond | Back to Unresolved (un-resolve and un-ignore) | Proposed | FR38 · T12 |
| `/issues/{issue}/server-caused` | PUT | Respond | Confirm or reject server-caused | Proposed | FR36 · T13 |
| `/issues/server-caused` | POST | Respond | Mark a 4xx Fingerprint server-caused when it has no Issue yet (from a Breakdown) | Proposed | FR36, FR45 · T13, T21 |
| `/issues/{issue}/links` | POST | Respond | Add an External link | Proposed | FR57 · T24 |
| `/issues/{issue}/links/{id}` | DELETE | Respond | Remove an External link | Proposed | FR57 · T24 |
| `/detectors` | GET | View | Detectors with project settings, app overrides, Exclusions, Learning period per app | Proposed | FR18–FR30 · T10, T16, T19 |
| `/detectors/{detector}` | PUT | Manage | Project setting: `enabled`, `sensitivity` | Proposed | FR28 · T10, T19 |
| `/detectors/{detector}/apps/{app}` | PUT, DELETE | Manage | App override | Proposed | FR29 · T19 |
| `/detectors/{detector}/exclusions` | POST | Manage | Add an Exclusion | Proposed | FR30 · T19 |
| `/detectors/{detector}/exclusions/{id}` | DELETE | Manage | Remove an Exclusion | Proposed | FR30 · T19 |
| `/mutes` | GET / POST | View / Manage | List / create Mutes | Proposed | FR31 · T19 |
| `/mutes/{id}` | DELETE | Manage | End a Mute early | Proposed | FR31 · T19 |
| `/alerts/environments/{environment}` | PUT | Manage | Per-environment notification switch | Proposed | FR49 · T06 |
| `/alerts/rules`, `/alerts/rules/{id}` | GET / POST / PUT / DELETE | View / Manage | Alert rules | Exists | FR4, FR54 · T05 |
| `/alerts/channels`, `/alerts/channels/{id}`, `…/test` | GET / POST / PUT / DELETE | View / Manage | Notification channels and test send | Exists | FR53 · T04 |

`{ref}` is the Incident's number (`42` for `INC-42`), unique per project (Proposed).

### 3.2 Console routes (`apps/ui`)

| Route | Kind | Purpose | Status |
|---|---|---|---|
| `/project/[project]/incidents` | page | Incidents list (switch `sections.incidents`) | Exists as "Coming soon"; replaced |
| `/project/[project]/incidents/[ref]` | page | Incident detail | Proposed (old `[rule]` page removed in `d2fb8ea1`) |
| `/project/[project]/incidents/rules`, `/rules/new`, `/rules/[id]` | pages | Alert rules list and editor with preview | Restored from `d2fb8ea1` |
| `/project/[project]/errors`, `/errors/[issue]` | pages | Issues list and detail (switch `sections.errors`) | Exists as "Coming soon"; replaced |
| `/project/[project]/settings/alerts` | settings section | Notification channels and per-environment switches (label "Notification channels") | Exists as section id `alerts` |
| `/project/[project]/settings/detectors` | settings section | Detectors (switch `sections.detectors`) | Proposed |
| `/api/projects/[project]/incidents` | Next route handler | Badge count; switches to `GET …/incidents/open-count` | Exists; changed |
| `incidents/actions.ts`, `errors/actions.ts`, `settings/channel-actions.ts` | server actions | Mutations as the signed-in user | Proposed; `channel-actions.ts` is restored from before `ad14f584`, which removed it |

## 4. API Definitions

All shapes are **provisional** until their ticket lands; field names follow the existing snake_case JSON of `internal/query`.

### List Incidents

```
GET /api/v1/projects/{project}/incidents
```

**Request (query):**

| Param Name | Type | Required | Description |
|---|---|---|---|
| state | string[] (`open`, `acknowledged`, `resolved`) | no | Default: all |
| severity | string[] (`critical`, `high`, `medium`, `low`) | no | |
| environment | string | no | Environment name |
| app | uuid | no | Incidents covering this app |
| from, to | RFC 3339 | no | Incidents active in the range |
| cursor | string | no | Opaque cursor from `next_cursor` |
| limit | int (1–100) | no | Page size |

**Response:**

| Param Name | Type | Description |
|---|---|---|
| incidents | IncidentSummary[] | Ordered: unresolved first, then Severity, then `started_at` desc |
| next_cursor | string \| null | |
| ingest_degraded | { active: bool, since: time \| null } | Holdback state for the notice (FR32) |

```json
{
  "incidents": [{
    "id": "6f9c…", "ref": 42, "reference": "INC-42",
    "title": "412 Insufficient disk space on backend · 4 endpoints",
    "state": "open", "severity": "critical", "muted": false,
    "environment": "production",
    "apps": [{"id": "1c2d…", "name": "backend"}],
    "started_at": "2026-12-01T09:14:00Z", "resolved_at": null, "reopen_count": 0,
    "impact": {"affected_consumers": 2, "anonymous_share": 0.31, "endpoint_count": 4, "peak_failing_share": 0.97},
    "assignee": null
  }],
  "next_cursor": null,
  "ingest_degraded": {"active": false, "since": null}
}
```

### Incident detail

```
GET /api/v1/projects/{project}/incidents/{ref}
```

**Response:** `IncidentSummary` plus:

| Param Name | Type | Description |
|---|---|---|
| title_edited, severity_overridden | bool | A person set them; generation/automation stops |
| acknowledged_at, last_reopened_at | time \| null | Milestones |
| recurrence_of, recurrences | {ref, title}[] | Recurrence links, both directions |
| alerts | Alert[] | `{id, source: {kind: rule\|detector\|health_check\|uptime, id, name, detector}, scope: {app_id, environment, endpoint, status_class, fingerprint}, state, value, baseline, started_at, ended_at}` |
| cause, related | IssueRef / IssueRef[] | `{id, title, fingerprint, failure_share, set_by_person}` |
| timeline | TimelineEntry[] | First page, oldest first; `timeline_next_cursor` |
| evidence | EvidenceBundle \| null | Latest version (Phase 4) |
| links | ExternalLink[] | |
| permissions | {respond: bool} | Lets the console hide actions without a second call |

### Respond actions

```
POST /api/v1/projects/{project}/incidents/{ref}/resolve
```

**Request:** empty body (comment is a separate call).
**Response:** the updated `IncidentSummary`.
**Errors (proposed):** 404 unknown reference; 403 without `respond_incidents` or with the read key; 409 `incident_state` for an impossible transition (acknowledge a resolved Incident, reopen an open one). Resolving while Alerts fire is **not** an error: the Timeline entry lists the firing Alert ids.

```
PATCH /api/v1/projects/{project}/incidents/{ref}
```

| Param Name | Type | Required | Description |
|---|---|---|---|
| title | string (1–256) | no | Sets `title_edited` |
| severity | enum | no | Sets `severity_overridden`. Whether the non-production cap also limits a person's choice is PRD Open Question 7 |
| assignee_id | uuid \| null | no | Must be a project member (`project_members` or default access), else 422 |

### List Issues

```
GET /api/v1/projects/{project}/issues?status=unresolved&app=…&environment=…&source=response&from=…&to=…&sort=last_seen
```

**Response:** `issues: IssueSummary[]`, `next_cursor`. Each `IssueSummary`: `{id, app, source, status_code, title, fingerprint, fingerprint_version, status, regressed, regressed_at, server_caused, first_seen, last_seen, occurrences, environments: [{name, occurrences}], affected_consumers, series: [{t, n}]}`. Counts and series in range come from `api_errors_1h` (`_1m` for ranges ≤ 24 h); `first_seen`/`last_seen` and lifetime counts from Postgres.

### Server-caused

```
PUT /api/v1/projects/{project}/issues/{issue}/server-caused
```

| Param Name | Type | Required | Description |
|---|---|---|---|
| state | `confirmed` \| `rejected` | yes | Rejecting also sets the Issue to `ignored`; applies from the next evaluation |

```
POST /api/v1/projects/{project}/issues/server-caused
{"app_id": "1c2d…", "fingerprint": "9f86d081884c7d65"}
```
Creates the response Issue as `confirmed` (422 when the Fingerprint is not a 4xx response Fingerprint of that app).

### Detector settings

```
PUT /api/v1/projects/{project}/detectors/{detector}
{"enabled": true, "sensitivity": "low"}
```
`{detector}` ∈ `error_burn`, `client_error_burst`, `latency_regression`, `traffic_drop`, `new_issue`, `issue_escalation`. Health check and uptime are listed by `GET /detectors` for completeness but configured on their own pages.

### Mute

```
POST /api/v1/projects/{project}/mutes
{"detector": "traffic_drop", "app_id": "1c2d…", "endpoint": null, "starts_at": "2026-12-05T22:00:00Z", "ends_at": "2026-12-06T02:00:00Z", "reason": "DB migration"}
```
Exactly one of `detector` and `rule_id`. A duration is sent as `starts_at = now`, `ends_at = now + d`.

### Webhook delivery (`incident.*`)

Headers unchanged (Exists, `deliver.go`): `X-APILens-Event`, `X-APILens-Delivery` (stable per delivery, kept on retries), `X-APILens-Timestamp`, `X-APILens-Signature`.

```json
{
  "type": "incident.updated",
  "change": "severity_raised",
  "project": "acme-api",
  "url": "https://apilens.example.com/project/acme-api/incidents/42",
  "incident": {
    "id": "6f9c…", "reference": "INC-42",
    "title": "412 Insufficient disk space on backend · 4 endpoints",
    "state": "open", "severity": "critical", "previous_severity": "high",
    "environment": "production", "apps": [{"id": "1c2d…", "name": "backend"}],
    "started_at": "2026-12-01T09:14:00Z", "acknowledged_at": null, "resolved_at": null,
    "reopen_count": 0,
    "impact": {"affected_consumers": 2, "anonymous_share": 0.31, "endpoint_count": 4, "peak_failing_share": 0.97},
    "top_breakdown": {"dimension": "response_message", "value": "Insufficient disk space", "failure_share": 1.0, "baseline_share": 0.0}
  },
  "alerts": [{
    "id": "a1…", "state": "triggered",
    "source": {"kind": "detector", "detector": "error_burn"},
    "scope": {"app_id": "1c2d…", "environment": "production", "endpoint": "POST /files", "status_class": null, "fingerprint": null},
    "value": 0.97, "baseline": 0.005, "started_at": "2026-12-01T09:14:00Z", "ended_at": null
  }]
}
```
`type` is `incident.opened`, `incident.updated` (`change`: `severity_raised` | `reopened`) or `incident.resolved` (Decided, ADR 0015); `change` and `previous_severity` are Proposed.

### Evidence bundle

```
GET /api/v1/projects/{project}/incidents/{ref}/evidence?version=2
```

| Param Name | Type | Description |
|---|---|---|
| version, schema_version | int | Bundle version per Incident; shape version |
| captured_at, frozen, redaction_version | time, bool, string | |
| window | {start, end} | Window the capture read |
| breakdowns | Breakdown[] | `{dimension, values: [{value, failures, failure_share, baseline_share, over_represented}]}` |
| samples | Sample[] (≤ 3) | `{role: first\|latest\|worst, request: {timestamp, method, path, raw_path, status_code, response_time_ms, consumer_id, release, instance, request_headers, request_payload, response_headers, response_payload}, trace: Span[]}`, all redacted |
| curve | {resolution_s, points: [{t, requests, failures, p95_ms}], alert_bands: [{alert_id, start, end}], baseline: [{t, value}]} | Metric curve around start and end |
| affected_consumers | {consumers: [{id, name, group, requests, failures, first_at, last_at}], anonymous: {requests, failures, share}} | |
| issues | IssueRef[] | Linked Issue summaries with role |

### 4.x Component / Widget Interfaces (`apps/ui`, TypeScript)

Types go in `apps/ui/src/lib/identity.ts` next to today's `AlertEvent` and the old `Incident` (which this replaces); pure helpers in `apps/ui/src/lib/incidents.ts` and `issues.ts` with vitest tests, following `lib/alerts.ts`.

```ts
export type Severity = "critical" | "high" | "medium" | "low";
export type IncidentState = "open" | "acknowledged" | "resolved";
export type AlertSourceKind = "rule" | "detector" | "health_check" | "uptime";
export type DetectorKey =
  | "error_burn" | "client_error_burst" | "latency_regression" | "traffic_drop"
  | "new_issue" | "issue_escalation";

export interface ImpactSummary {
  affected_consumers: number;
  anonymous_share: number;      // 0..1
  endpoint_count: number;
  peak_failing_share: number;   // 0..1
}

export interface IncidentSummary {
  id: string;
  ref: number;
  reference: string;            // "INC-42"
  title: string;
  state: IncidentState;
  severity: Severity;
  muted: boolean;
  environment: string;
  apps: { id: string; name: string }[];
  started_at: string;
  resolved_at: string | null;
  reopen_count: number;
  impact: ImpactSummary | null; // null until Phase 4
  assignee: { id: string; name: string } | null;
}

export interface IncidentListProps {
  project: string;
  incidents: IncidentSummary[];
  ingestDegraded: { active: boolean; since: string | null };
  nextCursor: string | null;
}

export interface SeverityChipProps { severity: Severity; overridden?: boolean }

export interface IncidentActionsProps {
  project: string;
  incident: Pick<IncidentSummary, "ref" | "state" | "severity" | "assignee" | "title">;
  canRespond: boolean;          // from the project's respond_incidents capability
  firingAlerts: number;         // > 0 shows the resolve-while-firing confirm dialog
}

export interface TimelineProps {
  entries: TimelineEntry[];
  nextCursor: string | null;
  onComment?: (body: string) => Promise<void>; // absent when the person cannot respond
}

export interface BreakdownTableProps {
  breakdown: Breakdown;
  canMarkServerCaused: boolean; // response_message dimension only
}

export interface EvidenceSampleProps { sample: EvidenceSample; redactionVersion: string }

export interface IssueTriageProps {
  project: string;
  issue: Pick<IssueSummary, "id" | "status" | "regressed" | "server_caused" | "source">;
  canRespond: boolean;
}

export interface DetectorSettingsProps {
  project: string;
  detectors: DetectorSetting[];
  canManage: boolean;           // manage_alerts
}
```

## 5. Processing Architecture

### 5.1 Ingest: Fingerprints (ADR 0017)

```mermaid
graph TD
    A[Validated record] --> B{Kind}
    B -->|request, status ≥ 400| C[Extract response message<br/>JSON fields → first line ≤ 200 chars → none]
    C --> D[Normalise: numbers, UUIDs, hex, emails, quoted values]
    D --> E["fingerprint = hex(sha256(v1 | status | message))[:16]"]
    B -->|log with exception| F[Type + top in-app frame,<br/>else normalised message]
    F --> G["fingerprint = hex(sha256(v1 | type | key))[:16]"]
    B -->|other| H[No fingerprint]
    E --> I[Row: fingerprint, fingerprint_version,<br/>error_message]
    G --> I
    I --> J[(api_requests / api_logs)]
    J -->|materialized views| K[(api_errors_1m / _1h)]
```

- The response message is extracted **after** the privacy mask (Exists) so redacted fields never reach `error_message`.
- Server-caused is **not** decided at ingest: it is a per-Fingerprint state in Postgres, applied at evaluation time, so a person's confirm/reject takes effect from the next evaluation without rewriting rows.

#### Sequence: storing an error response

```mermaid
sequenceDiagram
participant S as SDK
    participant Edge as Edge (internal/ingest)
    participant Pol as Privacy policy source
    participant FP as internal/fingerprint
    participant Sink as DirectSink (internal/pipeline)
    participant CH as ClickHouse
    participant VK as Valkey
    S->>Edge: POST request records (API key)
    Edge->>Edge: authenticate, decode, validate, limits
    alt quota reached or sink queue full
        Edge->>VK: count rejected or backpressure for project and minute (Proposed)
        Edge-->>S: 429 or 503 with Retry-After
    else accepted
        Edge->>Pol: Redactor(project, app)
        Pol-->>Edge: compiled deny list
        Edge->>Edge: mask query params, headers and body fields
        opt status ≥ 400
            Edge->>FP: ResponseMessage, Normalize, Response(status, message)
            FP-->>Edge: fingerprint, fingerprint_version, error_message
        end
        Edge->>Sink: SubmitRequests(rows)
        Edge-->>S: 2xx
        Sink->>CH: batched insert into api_requests
        CH->>CH: views update api_requests_1m/_1h and api_errors_1m/_1h
    end
```

- Exceptions take the same path through `SubmitLogs`, with `fingerprint.Exception(type, top in-app frame, normalised message)`.

### 5.2 Every minute: `alerts.evaluate`

```mermaid
sequenceDiagram
    participant R as River (alerts.evaluate, timeout 60 s)
    participant E as Evaluator.RunDue(now)
    participant D as detect.Engine
    participant CH as ClickHouse
    participant PG as Postgres (one tx per transition)
    participant I as incidents
    participant VK as Valkey
    R->>E: tick
    E->>CH: due rules: metric over window (Exists)
    E->>PG: recordEvaluation: lock rule state, Step()
    alt Step opens or resolves an Alert
        E->>I: Attach / AlertResolved (same tx)
        I->>PG: incident row, Timeline, alerts.notify job (same tx)
    end
    opt sections.detectors on
        E->>D: Run(now)
        D->>PG: settings, overrides, Exclusions, Mutes, server-caused set, Issue limits
        D->>VK: ingest health (Traffic drop, uptime holdback)
        D->>CH: per app/env/endpoint stats over 1m/1h rollups and api_errors_*
        D->>PG: detector_state Step per scope, open or resolve Alerts
        D->>I: Attach / AlertResolved (same tx)
    end
    E->>I: Tick(now): auto-resolve (10 clear min), Severity, deferred notifications
    I->>PG: transitions, Timeline, alerts.notify jobs
```

- **Windows**: minute-aligned, current minute excluded (Exists: `WindowAt`).
- **Detector queries**: one ClickHouse query per Detector per project, grouped by app, environment and endpoint, not one per endpoint (Proposed; T10 measures the cost on 200 endpoints).
- **Baselines**: trailing 24 h from `api_requests_1m` (30-day TTL); hour-of-week over up to 6 weeks from `api_requests_1h` (400-day TTL); robust median and MAD computed in SQL (`quantileExact` over hourly values) (Proposed).
- **Learning period**: an app's age is counted from `apps.first_seen_at` (Exists, 00027; NULL means no data yet); Baseline Detectors skip apps younger than 24 h.
- **Endpoint minimum**: endpoints under 20 requests or 5 failures are summed into the app-level scope (`scope_key = ''`).
- **Server failures** = `server_errors` from `api_requests_1m` + `sum(occurrences)` from `api_errors_1m` where `status_code` is 4xx and `fingerprint` ∈ the project's server-caused set (suggested or confirmed, not rejected), passed as a query parameter.
- **Ingest holdback**: the uptime job (`alerts.uptime`, Exists) reads the same signal before opening an Alert.

#### Sequence: health checks, uptime and the holdback

```mermaid
sequenceDiagram
participant R as River
    participant H as HealthChecker (alerts.health_checks)
    participant T as Checked URL
    participant U as UptimeChecker (alerts.uptime)
    participant VK as Valkey
    participant PG as Postgres
    participant I as incidents
    R->>H: every minute
    H->>T: GET url (5 s timeout, one retry)
    T-->>H: status, latency, body snippet
    H->>PG: recordHealthCheck: lock the check, HealthCheckStep
    opt the check went down or came back
        H->>I: Attach or AlertResolved (same tx)
    end
    R->>U: every minute
    U->>PG: app_instances.last_seen_at per app environment
    U->>VK: ingest health minutes for the project (Proposed)
    alt ingest degraded
        U->>U: hold back, open no uptime Alert this minute
    else 3 heartbeats missed
        U->>PG: recordUptime opens the Alert
        U->>I: Attach (same tx)
    end
```

### 5.3 Grouping (`incidents.Attach`)

```mermaid
graph TD
    A[Alert enters triggered] --> B{Open Incident, same project+env,<br/>Cause/Related include Alert's Fingerprint?}
    B -->|yes| J[Join: alert_events.incident_id,<br/>Timeline 'Alert joined', no notification]
    B -->|no| C{Open Incident, same project+env+app,<br/>started ≤ 10 min ago or last Alert ≤ 10 min ago?}
    C -->|yes| J
    C -->|no| D{Incident with same cause key<br/>resolved < 30 min ago?}
    D -->|yes| E[Reopen: state open, reopen_count+1,<br/>new Evidence version, notify 'reopened']
    D -->|no| F[New Incident: next ref, title,<br/>Severity Medium until Impact,<br/>muted if a Mute covers the source]
    F --> G{Earlier resolved Incident<br/>with same cause key?}
    G -->|yes| H[recurrence_of = latest one,<br/>Timeline 'Recurrence linked' on both]
    G -->|no| I[notify 'opened' unless muted or<br/>non-production with switch off]
    H --> I
```

- Candidate Incidents are locked `FOR UPDATE` in a fixed order, so two Alerts in the same minute land in one Incident.
- **Cause key** (Proposed): `fp:<fingerprint>` when the Incident has a Cause, else `src:<source kind>:<source id or detector>:<app>:<env>:<endpoint>`.

#### Sequence: the transaction that opens an Alert

```mermaid
sequenceDiagram
participant Src as Alert source (rule, Detector, check, monitor)
    participant PG as Postgres transaction
    participant I as incidents.Attach
    participant Q as River InsertTx
    Src->>PG: BEGIN, lock the source state row, Step() says triggered
    Src->>PG: INSERT alert_events with scope, value, baseline
    Src->>I: Attach(tx, alert)
    I->>PG: open Incidents of the project and environment, FOR UPDATE in id order
    alt rule 1 or rule 2 matches
        I->>PG: set alert incident_id, last_alert_at, clear_since NULL
        I->>PG: INSERT Timeline alert_joined
    else rule 3: same cause key resolved under 30 min ago
        I->>PG: state open, reopen_count + 1, last_reopened_at
        I->>PG: INSERT Timeline reopened and alert_joined
        I->>Q: alerts.notify (incident, reopened, entry id)
    else rule 4: no match
        I->>PG: UPDATE incident_refs SET last_ref + 1 RETURNING ref
        I->>PG: active Mute for the source? resolved Incident with the same cause key?
        I->>PG: INSERT incidents (ref, title, Severity medium, muted, recurrence_of)
        I->>PG: INSERT Timeline opened, alert_joined, and mute_active or recurrence_linked
        I->>Q: alerts.notify (incident, opened, entry id)
    end
    Src->>PG: COMMIT: Alert, Incident, Timeline and jobs together
```

### 5.4 Incident lifecycle

```mermaid
stateDiagram-v2
    [*] --> open: Alert opens Incident
    open --> acknowledged: person acknowledges
    open --> resolved: all Alerts clear 10 min / person resolves
    acknowledged --> resolved: all Alerts clear 10 min / person resolves
    resolved --> open: same cause key < 30 min / person reopens
    resolved --> [*]: 400 days later, retention deletes
```

- `clear_since` is set when the last firing Alert resolves and cleared when one joins; `Tick` resolves when `now − clear_since ≥ 10 min`.
- Whether a person's reopen of an Incident with no firing Alerts starts this countdown is PRD Open Question 1.
- Resolve freezes the current Evidence version (enqueues a final `incidents.capture` with `freeze=true`).
- Severity: `Tick` recomputes from the cached Impact and the Alerts' observed values; it writes only rises, never past Medium outside production, never when `severity_overridden`.

#### Sequence: auto-resolve, reopen and Recurrence

```mermaid
sequenceDiagram
participant A as Alert source
    participant I as incidents (Attach, Tick)
    participant PG as Postgres
    participant C as incidents.capture
    participant N as alerts.notify
    A->>I: the last firing Alert resolves at t
    I->>PG: Timeline alert_resolved, clear_since = t
    I->>PG: Tick at t+5 min: still clear, no change
    I->>PG: Tick at t+10 min: state resolved, Timeline state_changed
    I->>C: final capture, freeze Evidence version 1
    I->>N: resolved
    Note over A,N: the same cause key fires again
    alt within 30 min of resolving
        A->>I: Attach (rule 3)
        I->>PG: state open, reopen_count + 1, Timeline reopened
        I->>C: capture into Evidence version 2
        I->>N: reopened
    else later
        A->>I: Attach (rule 4)
        I->>PG: new Incident with recurrence_of, Timeline recurrence_linked on both
        I->>N: opened
    end
```

### 5.5 Every 5 minutes: `incidents.capture`

```mermaid
graph TD
    A[incidents.capture: on open, every 5 min while open, final on resolve] --> B[Window around started_at .. now or resolved_at<br/>lead and curve span: PRD Open Question 3]
    B --> C[Impact from raw api_requests bounded by project, app, env, endpoints, window]
    B --> D[Breakdowns: 7 dimensions, failure share vs Baseline traffic share]
    B --> E[Fingerprint breakdown → Cause ≥ 50%, Related 10–50%<br/>unless set by a person]
    B --> F[Samples: first, latest, worst failing request + spans of their traces]
    F --> G[Redactor compiled from current privacy_policies<br/>→ redaction_version]
    B --> H[Metric curve from api_requests_1m + Alert bands]
    C --> I[Write: incidents.impact_* columns]
    D --> J[Write: incident_evidence current version, frozen if resolving]
    E --> K[Write: incident_issues, regenerate title unless title_edited]
    G --> J
    H --> J
```

- Unique River job per Incident (`ByArgs` on `incident_id`), plus a periodic sweeper that enqueues it for open Incidents whose last capture is ≥ 5 min old (Proposed).
- Phases ship this incrementally: Cause linking (T15) runs before Impact (T20), Breakdowns (T21) and Evidence (T22) exist.

#### Sequence: one capture run

```mermaid
sequenceDiagram
participant R as River (incidents.capture, unique per Incident)
    participant C as Capture
    participant PG as Postgres
    participant CH as ClickHouse
    participant RD as privacy.Redactor
    R->>C: capture(incident, freeze)
    C->>PG: Incident, Alerts, scope, window, Cause set by a person
    par Impact
        C->>CH: raw api_requests in the window, per Consumer, Anonymous, endpoint
    and Breakdowns
        C->>CH: failure share per value of 7 dimensions, Baseline traffic share
    and Cause
        C->>CH: failures per fingerprint in the window
    and Samples
        C->>CH: first, latest and worst failing request, then api_spans of their traces
    and Curve
        C->>CH: api_requests_1m around start and end
    end
    C->>PG: current privacy_policies of the project and its apps
    C->>RD: Compile, then mask payloads and headers
    RD-->>C: redacted samples, redaction_version
    C->>PG: BEGIN
    C->>PG: Impact columns, title unless title_edited
    C->>PG: incident_issues unless set by a person, Timeline cause_changed when it changed
    C->>PG: incident_evidence current version, frozen when freeze is set
    C->>PG: COMMIT
```

### 5.6 Issues

```mermaid
graph LR
    A[issues.upkeep, every minute] --> B[Read closed minutes since watermark<br/>from api_errors_1m]
    B --> C[Upsert issues: 5xx, exceptions,<br/>4xx with keyword suggestion or confirmed]
    C --> D[Add per-environment counts,<br/>first/last seen]
    D --> E{Status resolved and<br/>new occurrence?}
    E -->|yes| F[Unresolved + regressed]
    A --> G[No occurrence for 14 days → resolved by system]
    H[issues.limits, daily] --> I[Previous week's hourly counts from api_errors_1h]
    I --> J[Spike / bursty / young-issue limit per Issue]
```

- **Watermark** per project (`issue_upkeep_state.synced_through`), advanced to the last closed minute minus a settle delay set in T11, so late rows are counted once (Proposed).
- **Backfill** (T11, T13): a one-shot `issues.backfill` job per project and day partition (Proposed, see decision D5).

#### Sequence: one Issue upkeep run

```mermaid
sequenceDiagram
participant R as River (issues.upkeep, every minute)
    participant U as Upkeep
    participant PG as Postgres
    participant CH as ClickHouse
    R->>U: run(now)
    U->>PG: synced_through per project
    U->>CH: api_errors_1m from the watermark to the last settled minute
    CH-->>U: occurrences per app, fingerprint, environment
    opt a fingerprint with no Issue yet
        U->>CH: one sample row for its title and error_message
    end
    U->>PG: BEGIN
    loop each fingerprint group
        alt 5xx, exception, or 4xx suggested or confirmed server-caused
            U->>PG: upsert issues, add issue_environment_counts, last_seen
            opt the Issue was resolved
                U->>PG: status unresolved, regressed, regressed_at
            end
        else ordinary 4xx
            U->>U: no Issue
        end
    end
    U->>PG: resolve Issues idle for 14 days (system), advance synced_through
    U->>PG: COMMIT
```

#### Sequence: confirming or rejecting server-caused

```mermaid
sequenceDiagram
actor P as Editor
    participant UI as Console server action
    participant Q as query role
    participant G as authz.Guard
    participant SDB as SpiceDB
    participant PG as Postgres
    participant E as alerts.evaluate
    P->>UI: Reject "Server-caused?" on an Issue
    UI->>Q: PUT issue server-caused, state rejected (session)
    Q->>G: RequireProject respond_incidents
    G->>SDB: check permission
    SDB-->>G: allowed
    Q->>PG: server_caused rejected, status ignored, by and at
    Q-->>UI: updated Issue
    E->>PG: next minute: server-caused set (suggested or confirmed only)
    Note over E: the rejected fingerprint no longer counts as a server failure in Error burn
```

### 5.7 Notifications

```mermaid
graph TD
    A[Incident change in a tx:<br/>opened, severity_raised, resolved, reopened] --> B[Timeline entry id N]
    B --> C["alerts.notify {incident_id, change, entry_id: N}<br/>unique by args"]
    C --> D{Muted? Non-production<br/>with switch off?}
    D -->|yes| E[Timeline: not notified, reason]
    D -->|no| F[Routing: rule channels ∪ all project channels<br/>if any Detector Alert]
    F --> G["alerts.deliver per channel {incident_id, channel_id, entry_id}<br/>5 retries, HMAC, guarded client"]
    G --> H[Timeline: notification sent / failed per channel]
```

- **Severity throttle** (Proposed): `Tick` sends `severity_raised` only if `severity_notified_at` is ≥ 15 min ago; otherwise it inserts one River job scheduled at `severity_notified_at + 15 min` (unique per Incident) that sends the then-current Severity if it is still above `severity_notified`.
- Email channels hand off to the existing `email.send` job, one per address (Exists); "sent" means handed off, as today.

#### Sequence: fan-out and delivery

```mermaid
sequenceDiagram
participant I as incidents (in a tx)
    participant N as alerts.notify
    participant PG as Postgres
    participant D as alerts.deliver
    participant M as email.send
    participant P as Poster (guarded client)
    participant Ch as Channel
    I->>PG: Timeline entry for the change
    I->>N: InsertTx notify (incident, change, entry id), unique by args
    N->>PG: Incident, Alerts, environment, Mutes
    alt muted, or non-production with the switch off
        N->>PG: Timeline notification skipped, with the reason
    else notify
        N->>PG: rule channels, plus every project channel if any Alert is from a Detector
        loop each channel
            N->>D: InsertTx deliver (incident, channel, entry id)
        end
    end
    D->>PG: open the sealed channel config
    alt email channel
        D->>M: one email.send job per address
        D->>PG: Timeline notification sent
    else Slack, Teams or webhook
        D->>P: Post(config, notification, delivery id)
        P->>Ch: POST, webhook signed with X-APILens-Signature
        alt 2xx
            Ch-->>P: ok
            D->>PG: Timeline notification sent
        else error or timeout
            Ch-->>P: failure
            D->>PG: Timeline notification failed, attempt n
            D->>D: River retries, up to 5
        end
    end
```

#### Sequence: Severity throttle

```mermaid
sequenceDiagram
participant T as incidents.Tick
    participant PG as Postgres
    participant R as River
    participant N as alerts.notify
    T->>PG: at t: medium to high, last Severity notification over 15 min ago
    T->>N: severity_raised (high), severity_notified_at = t
    T->>PG: at t+5 min: high to critical, last notification 5 min ago
    T->>R: schedule one severity job at t+15 min, unique per Incident
    R->>N: at t+15 min
    N->>PG: still critical, above severity_notified (high)
    N->>N: send severity_raised (critical), severity_notified_at = t+15 min
```

### 5.8 Request paths

#### Sequence: a respond action from the console

```mermaid
sequenceDiagram
actor U as Responder
    participant UI as Console page
    participant SA as Next server action (withSession)
    participant Q as query role (Huma)
    participant G as authz.Guard
    participant SDB as SpiceDB
    participant PG as Postgres
    U->>UI: Resolve INC-42
    opt Alerts still firing
        UI->>U: confirm dialog lists the firing Alerts
        U->>UI: confirm
    end
    UI->>SA: resolve(project, 42)
    SA->>Q: POST incidents/42/resolve (session token)
    Q->>G: RequireProject respond_incidents
    G->>SDB: check permission
    alt allowed
        Q->>PG: lock Incident, state resolved, Timeline state_changed with firing Alert ids
        Q->>PG: enqueue notify (resolved) and capture (freeze), COMMIT
        Q-->>SA: 200 with the updated Incident
        SA-->>UI: refresh the page
    else not permitted
        Q-->>SA: 403
    else SpiceDB unavailable
        Q-->>SA: 503, fail closed
    end
```

#### Sequence: reading with the project read key

```mermaid
sequenceDiagram
participant C as Integrator script
    participant Q as query role
    participant G as authz.Guard
    participant PG as Postgres
    participant VK as Valkey
    C->>Q: GET incidents?state=open (read key)
    Q->>G: the key's project, require view
    G-->>Q: project id
    Q->>PG: Incidents of that project only, ordered, with cursor
    Q->>VK: ingest health minutes for the project
    Q-->>C: incidents, next_cursor, ingest_degraded
```

- Respond routes accept only a session or a user token, so the read key gets 403 on every action.

## 6. Data Model

### 6.1 Model Definition

```mermaid
classDiagram
    class Incident {
        +uuid id
        +uuid project_id
        +int ref
        +string environment
        +List~uuid~ app_ids
        +string title
        +bool title_edited
        +State state
        +Severity severity
        +bool severity_overridden
        +string cause_key
        +uuid recurrence_of
        +uuid assignee_id
        +bool muted
        +time started_at
        +time resolved_at
        +int reopen_count
        +time clear_since
        +int affected_consumers
        +float anonymous_share
        +int endpoint_count
        +float peak_failing_share
    }
    class Alert {
        +uuid id
        +SourceKind kind
        +uuid rule_id
        +uuid health_check_id
        +string detector
        +uuid app_id
        +string environment
        +string endpoint
        +string status_class
        +string fingerprint
        +float value
        +float baseline
        +string state
        +time started_at
        +time ended_at
        +uuid incident_id
    }
    class TimelineEntry {
        +int64 id
        +uuid incident_id
        +time at
        +string kind
        +string actor_kind
        +uuid actor_user_id
        +string actor_label
        +json payload
    }
    class IncidentIssue {
        +uuid incident_id
        +uuid issue_id
        +string role
        +float failure_share
        +bool set_by_person
    }
    class EvidenceSnapshot {
        +uuid incident_id
        +int version
        +time captured_at
        +bool frozen
        +string redaction_version
        +json bundle
    }
    class Issue {
        +uuid id
        +uuid app_id
        +string fingerprint
        +int fingerprint_version
        +string source
        +string title
        +string status
        +bool regressed
        +string server_caused
        +time first_seen
        +time last_seen
        +float escalation_limit
    }
    class ExternalLink {
        +uuid id
        +string provider
        +string external_id
        +string url
        +string remote_state
        +string sync_state
    }
    class DetectorSetting {
        +uuid project_id
        +uuid app_id
        +string detector
        +bool enabled
        +string sensitivity
    }
    class Mute {
        +uuid id
        +string detector
        +uuid rule_id
        +uuid app_id
        +string endpoint
        +time starts_at
        +time ends_at
    }
    Incident "1" --> "*" Alert : groups
    Incident "1" --> "*" TimelineEntry : records
    Incident "1" --> "*" EvidenceSnapshot : versions
    Incident "1" --> "*" IncidentIssue
    Issue "1" --> "*" IncidentIssue
    Incident "1" --> "*" ExternalLink
    Issue "1" --> "*" ExternalLink
    Incident "0..1" --> "*" Incident : recurrence_of
```

### 6.2 Data Definitions (Go)

```go
package incidents // Proposed: internal/incidents

type State string

const (
	StateOpen         State = "open"
	StateAcknowledged State = "acknowledged"
	StateResolved     State = "resolved"
)

type Severity string

const (
	SeverityCritical Severity = "critical"
	SeverityHigh     Severity = "high"
	SeverityMedium   Severity = "medium"
	SeverityLow      Severity = "low"
)

// Decided (spec, ADRs 0014, 0015).
const (
	GroupWindow           = 10 * time.Minute
	AutoResolveAfter      = 10 * time.Minute
	ReopenWindow          = 30 * time.Minute
	SeverityNotifyEvery   = 15 * time.Minute
	EvidenceRefreshEvery  = 5 * time.Minute
	EvidenceRetention     = 400 * 24 * time.Hour
	CauseMinShare         = 0.50
	RelatedMinShare       = 0.10
	NonProductionSeverity = SeverityMedium // cap; whether it binds overrides: PRD Open Question 7
)

type Impact struct {
	AffectedConsumers int     // identified Consumers; Anonymous traffic counts as one in Severity
	AnonymousShare    float64 // 0..1 of failures
	EndpointCount     int
	PeakFailingShare  float64 // 0..1
}

type Incident struct {
	ID, ProjectID      uuid.UUID
	Ref                int32
	Environment        string
	AppIDs             []uuid.UUID
	Title              string
	TitleEdited        bool
	State              State
	Severity           Severity
	SeverityOverridden bool
	CauseKey           string
	RecurrenceOf       *uuid.UUID
	AssigneeID         *uuid.UUID
	Muted              bool
	StartedAt          time.Time
	AcknowledgedAt     *time.Time
	ResolvedAt         *time.Time
	LastReopenedAt     *time.Time
	ReopenCount        int32
	ClearSince         *time.Time
	Impact             *Impact // nil until Phase 4
}

type TimelineKind string

const (
	TLOpened             TimelineKind = "opened"
	TLAlertJoined        TimelineKind = "alert_joined"
	TLAlertResolved      TimelineKind = "alert_resolved"
	TLSeverityChanged    TimelineKind = "severity_changed"
	TLStateChanged       TimelineKind = "state_changed"
	TLAssigneeChanged    TimelineKind = "assignee_changed"
	TLComment            TimelineKind = "comment"
	TLNotification       TimelineKind = "notification"        // payload: channel, change, result sent|failed|skipped, reason
	TLMuteActive         TimelineKind = "mute_active"
	TLCauseChanged       TimelineKind = "cause_changed"
	TLTitleChanged       TimelineKind = "title_changed"
	TLReopened           TimelineKind = "reopened"
	TLRecurrenceLinked   TimelineKind = "recurrence_linked"
	TLExternalLinkAdded  TimelineKind = "external_link_added"
	TLExternalLinkRemoved TimelineKind = "external_link_removed"
)

type ActorKind string // "user" | "system" | "detector" | "rule" | "health_check" | "uptime"
```

```go
package detect // Proposed: internal/alerts/detect

type Key string

const (
	ErrorBurn         Key = "error_burn"
	ClientErrorBurst  Key = "client_error_burst"
	LatencyRegression Key = "latency_regression"
	TrafficDrop       Key = "traffic_drop"
	NewIssue          Key = "new_issue"
	IssueEscalation   Key = "issue_escalation"
	// Health check and uptime keep their own checkers in internal/alerts.
)

type Sensitivity string // "low" | "medium" | "high"; default "medium"

// Decided (spec): users never see these numbers.
var sensitivity = map[Sensitivity]struct{ Z, Ratio float64 }{
	"low":    {Z: 4, Ratio: 3},
	"medium": {Z: 3, Ratio: 2},
	"high":   {Z: 2.5, Ratio: 1.5},
}

const (
	LearningPeriod         = 24 * time.Hour
	HourOfWeekAfter        = 21 * 24 * time.Hour // 3 weeks
	HourOfWeekMaxWeeks     = 6
	EndpointMinRequests    = 20
	EndpointMinFailures    = 5
	ErrorBurnTarget        = 0.995
	ClientBurstMinCount    = 10
	LatencyConsecutive     = 3
	TrafficDropMinExpected = 10
	SilenceAfter           = 5 * time.Minute
	NewIssueOccurrences    = 5
	NewIssuePersist        = 2 * time.Minute
	YoungIssueAge          = 7 * 24 * time.Hour
	YoungIssueFactor       = 10
)

type BurnPair struct {
	Long, Short time.Duration
	Factor      float64
}

var ErrorBurnPairs = []BurnPair{
	{Long: time.Hour, Short: 5 * time.Minute, Factor: 14.4},
	{Long: 6 * time.Hour, Short: 30 * time.Minute, Factor: 6},
}

// Scope is where an Alert fired. Endpoint "" is the app-level view.
type Scope struct {
	AppID       uuid.UUID
	Environment string
	Endpoint    string // "METHOD /route/{template}"
	StatusClass string // "", "4xx", "5xx"
	Fingerprint string
}

type Detector interface {
	Key() Key
	NeedsBaseline() bool // false: runs during the Learning period
	Evaluate(ctx context.Context, in Input) ([]Finding, error)
}

type Finding struct {
	Scope    Scope
	Breached bool
	Value    float64
	Baseline *float64
}
```

```go
package fingerprint // Proposed: internal/fingerprint

const Version = 1

const MaxMessageLen = 200

// Response message fields, in order (Decided, spec).
var MessageFields = []string{"message", "error.message", "error", "detail", "title", "errors[0].message"}

// Built-in server-caused keywords (Decided, spec).
var ServerCausedKeywords = []string{
	"disk", "database", "connection refused", "timeout", "out of memory", "unavailable", "internal",
}

func ResponseMessage(contentType, body string) string        // "" when none
func Normalize(message string) string                         // placeholders
func Response(status int, normalized string) string            // 16 hex
func Exception(excType, topInAppFrame, normalized string) string // 16 hex
```

```go
package issues // Proposed: internal/issues

type Status string // "unresolved" | "resolved" | "ignored"
type Source string // "exception" | "response"
type ServerCaused string // "" | "suggested" | "confirmed" | "rejected"

const (
	IdleResolveAfter = 14 * 24 * time.Hour
)
```

### 6.3 Storage Strategy

#### Postgres (Proposed DDL; numbers assigned as tickets land, next free `00054`)

Matches the existing style: `uuid` keys, `text` enums with `CHECK`, `timestamptz`, constraint comments at the top of each file.

```sql
-- Phase 1 (T03, T06, T08, T09): incidents and Timeline.
CREATE TABLE incident_refs (
    project_id uuid    PRIMARY KEY REFERENCES projects (id),
    last_ref   integer NOT NULL DEFAULT 0 CHECK (last_ref >= 0)
);

CREATE TABLE incidents (
    id                   uuid PRIMARY KEY,
    project_id           uuid        NOT NULL REFERENCES projects (id),
    ref                  integer     NOT NULL CHECK (ref > 0),
    environment          text        NOT NULL CHECK (length(environment) BETWEEN 1 AND 64),
    app_ids              uuid[]      NOT NULL DEFAULT '{}',
    title                text        NOT NULL CHECK (length(title) BETWEEN 1 AND 256),
    title_edited         boolean     NOT NULL DEFAULT false,
    state                text        NOT NULL DEFAULT 'open'
                                     CHECK (state IN ('open', 'acknowledged', 'resolved')),
    severity             text        NOT NULL DEFAULT 'medium'
                                     CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    severity_overridden  boolean     NOT NULL DEFAULT false,
    severity_notified    text        CHECK (severity_notified IN ('critical', 'high', 'medium', 'low')),
    severity_notified_at timestamptz,
    cause_key            text        NOT NULL,
    recurrence_of        uuid        REFERENCES incidents (id) ON DELETE SET NULL,
    assignee_id          uuid        REFERENCES users (id) ON DELETE SET NULL,
    muted                boolean     NOT NULL DEFAULT false,
    started_at           timestamptz NOT NULL,
    acknowledged_at      timestamptz,
    resolved_at          timestamptz,
    last_reopened_at     timestamptz,
    reopen_count         integer     NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
    last_alert_at        timestamptz NOT NULL,
    clear_since          timestamptz,
    affected_consumers   integer,                -- Phase 4 Impact cache
    anonymous_share      float8 CHECK (anonymous_share BETWEEN 0 AND 1),
    endpoint_count       integer,
    peak_failing_share   float8 CHECK (peak_failing_share BETWEEN 0 AND 1),
    impact_at            timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT incidents_ref UNIQUE (project_id, ref),
    CONSTRAINT incidents_resolved CHECK ((state = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE INDEX incidents_unresolved ON incidents (project_id, environment) WHERE state <> 'resolved';
CREATE INDEX incidents_cause_resolved ON incidents (project_id, environment, cause_key, resolved_at DESC)
    WHERE state = 'resolved';
CREATE INDEX incidents_started ON incidents (project_id, started_at DESC);

CREATE TABLE incident_timeline (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id   uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    at            timestamptz NOT NULL DEFAULT now(),
    kind          text        NOT NULL,          -- TimelineKind; CHECK lists them
    actor_kind    text        NOT NULL CHECK (actor_kind IN
                  ('user', 'system', 'detector', 'rule', 'health_check', 'uptime')),
    actor_user_id uuid        REFERENCES users (id) ON DELETE SET NULL,
    actor_label   text        NOT NULL DEFAULT '', -- name at the time, as in audit_events
    payload       jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX incident_timeline_incident ON incident_timeline (incident_id, id);

-- Alerts: alert_events gains source kind 'detector', a stored scope and its Incident.
ALTER TABLE alert_events
    ADD COLUMN project_id      uuid REFERENCES projects (id),   -- backfilled from rule/monitor/check
    ADD COLUMN app_id          uuid REFERENCES apps (id),
    ADD COLUMN environment     text CHECK (length(environment) BETWEEN 1 AND 64),
    ADD COLUMN endpoint        text CHECK (length(endpoint) <= 512),
    ADD COLUMN status_class    text CHECK (status_class IN ('4xx', '5xx')),
    ADD COLUMN fingerprint     text,
    ADD COLUMN detector        text,
    ADD COLUMN baseline        float8,
    ADD COLUMN source_name     text NOT NULL DEFAULT '',        -- rule/check name at trigger time
    ADD COLUMN incident_id     uuid REFERENCES incidents (id);
-- kind gains 'detector'; alert_events_kind_scope gains its case (detector, project, app,
-- environment NOT NULL; rule_id, monitor_*, health_check_id NULL). rule_id and
-- health_check_id become ON DELETE SET NULL (decision D8).
CREATE UNIQUE INDEX alert_events_detector_open ON alert_events
    (project_id, detector, app_id, environment, coalesce(endpoint, ''), coalesce(fingerprint, ''))
    WHERE kind = 'detector' AND state = 'triggered';
CREATE INDEX alert_events_incident ON alert_events (incident_id);

ALTER TABLE environments
    ADD COLUMN notify_incidents boolean NOT NULL DEFAULT false; -- read only when is_production is false

-- Phase 2 (T11–T15): Issues and Cause links.
CREATE TABLE issues (
    id                  uuid PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id),
    app_id              uuid        NOT NULL REFERENCES apps (id),
    fingerprint         text        NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{16}$'),
    fingerprint_version smallint    NOT NULL,
    source              text        NOT NULL CHECK (source IN ('exception', 'response')),
    status_code         integer     CHECK (status_code BETWEEN 100 AND 599),
    title               text        NOT NULL,
    culprit             text        NOT NULL DEFAULT '', -- top in-app frame or normalised message
    status              text        NOT NULL DEFAULT 'unresolved'
                                    CHECK (status IN ('unresolved', 'resolved', 'ignored')),
    regressed           boolean     NOT NULL DEFAULT false,
    regressed_at        timestamptz,
    server_caused       text        CHECK (server_caused IN ('suggested', 'confirmed', 'rejected')),
    server_caused_by    uuid        REFERENCES users (id) ON DELETE SET NULL,
    server_caused_at    timestamptz,
    first_seen          timestamptz NOT NULL,
    last_seen           timestamptz NOT NULL,
    resolved_at         timestamptz,
    resolved_by         uuid        REFERENCES users (id) ON DELETE SET NULL, -- NULL + resolved_at = system
    ignored_at          timestamptz,
    ignored_by          uuid        REFERENCES users (id) ON DELETE SET NULL,
    escalation_limit    float8,
    escalation_limit_at timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT issues_identity UNIQUE (project_id, app_id, fingerprint_version, fingerprint),
    CONSTRAINT issues_server_caused_source CHECK (server_caused IS NULL OR source = 'response')
);
CREATE INDEX issues_list ON issues (project_id, status, last_seen DESC);

CREATE TABLE issue_environment_counts (
    issue_id    uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    environment text        NOT NULL,
    occurrences bigint      NOT NULL CHECK (occurrences >= 0),
    first_seen  timestamptz NOT NULL,
    last_seen   timestamptz NOT NULL,
    PRIMARY KEY (issue_id, environment)
);

CREATE TABLE issue_upkeep_state (
    project_id     uuid PRIMARY KEY REFERENCES projects (id),
    synced_through timestamptz NOT NULL
);

CREATE TABLE incident_issues (
    incident_id   uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    issue_id      uuid        NOT NULL REFERENCES issues (id) ON DELETE CASCADE,
    role          text        NOT NULL CHECK (role IN ('cause', 'related')),
    failure_share float8      NOT NULL CHECK (failure_share BETWEEN 0 AND 1),
    set_by_person boolean     NOT NULL DEFAULT false,
    set_by        uuid        REFERENCES users (id) ON DELETE SET NULL,
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (incident_id, issue_id)
);
CREATE UNIQUE INDEX incident_issues_one_cause ON incident_issues (incident_id) WHERE role = 'cause';
CREATE INDEX incident_issues_issue ON incident_issues (issue_id);

-- Phase 3 (T10, T16–T19): Detector settings, state, Exclusions, Mutes.
CREATE TABLE detector_settings (
    project_id  uuid        NOT NULL REFERENCES projects (id),
    app_id      uuid        REFERENCES apps (id) ON DELETE CASCADE, -- NULL: project row
    detector    text        NOT NULL,
    enabled     boolean     NOT NULL DEFAULT true,
    sensitivity text        NOT NULL DEFAULT 'medium' CHECK (sensitivity IN ('low', 'medium', 'high')),
    updated_by  uuid        REFERENCES users (id) ON DELETE SET NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT detector_settings_scope UNIQUE NULLS NOT DISTINCT (project_id, app_id, detector)
); -- no row: enabled, medium

CREATE TABLE detector_exclusions (
    id          uuid PRIMARY KEY,
    project_id  uuid        NOT NULL REFERENCES projects (id),
    detector    text        NOT NULL,
    app_id      uuid        REFERENCES apps (id) ON DELETE CASCADE,
    endpoint    text        CHECK (length(endpoint) <= 512),
    status_code integer     CHECK (status_code BETWEEN 100 AND 599),
    created_by  uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT detector_exclusions_target CHECK (num_nonnulls(app_id, endpoint, status_code) >= 1)
);

CREATE TABLE detector_state ( -- only scopes that are not ok; no row means ok
    project_id   uuid        NOT NULL REFERENCES projects (id),
    detector     text        NOT NULL,
    app_id       uuid        NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
    environment  text        NOT NULL,
    scope_key    text        NOT NULL, -- '' app-level, endpoint, or fingerprint
    status       text        NOT NULL CHECK (status IN ('pending', 'triggered', 'resolving')),
    status_since timestamptz NOT NULL,
    streak       integer     NOT NULL DEFAULT 0, -- consecutive breaching evaluations
    evaluated_at timestamptz NOT NULL,
    value        float8,
    baseline     float8,
    PRIMARY KEY (project_id, detector, app_id, environment, scope_key)
);

CREATE TABLE mutes (
    id         uuid PRIMARY KEY,
    project_id uuid        NOT NULL REFERENCES projects (id),
    detector   text,
    rule_id    uuid        REFERENCES alert_rules (id) ON DELETE CASCADE,
    app_id     uuid        REFERENCES apps (id) ON DELETE CASCADE,
    endpoint   text        CHECK (length(endpoint) <= 512),
    starts_at  timestamptz NOT NULL,
    ends_at    timestamptz NOT NULL,
    reason     text        NOT NULL DEFAULT '' CHECK (length(reason) <= 256),
    created_by uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT mutes_target CHECK ((detector IS NULL) <> (rule_id IS NULL)),
    CONSTRAINT mutes_window CHECK (ends_at > starts_at)
);
CREATE INDEX mutes_active ON mutes (project_id, ends_at);

-- Phase 4 (T22, T24): Evidence and External links.
CREATE TABLE incident_evidence (
    incident_id       uuid        NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
    version           integer     NOT NULL CHECK (version > 0),
    schema_version    smallint    NOT NULL,
    captured_at       timestamptz NOT NULL,
    frozen            boolean     NOT NULL DEFAULT false,
    redaction_version text        NOT NULL,
    window_start      timestamptz NOT NULL,
    window_end        timestamptz NOT NULL,
    bundle            jsonb       NOT NULL CHECK (jsonb_typeof(bundle) = 'object'),
    bundle_bytes      integer     NOT NULL,
    PRIMARY KEY (incident_id, version)
);

CREATE TABLE external_links (
    id                  uuid PRIMARY KEY,
    project_id          uuid        NOT NULL REFERENCES projects (id),
    incident_id         uuid        REFERENCES incidents (id) ON DELETE CASCADE,
    issue_id            uuid        REFERENCES issues (id) ON DELETE CASCADE,
    provider            text        NOT NULL CHECK (provider IN ('github', 'generic')),
    external_id         text        NOT NULL DEFAULT '', -- "owner/repo#123" for GitHub
    url                 text        NOT NULL CHECK (url ~ '^https?://' AND length(url) <= 2048),
    title               text        NOT NULL DEFAULT '' CHECK (length(title) <= 256),
    remote_state        text,       -- empty in v1
    remote_state_reason text,       -- empty in v1
    sync_state          text,       -- empty in v1
    last_synced_at      timestamptz,
    created_by          uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT external_links_target CHECK ((incident_id IS NULL) <> (issue_id IS NULL))
);
```

**Timeline payloads** (Proposed, one shape per kind): `alert_joined`/`alert_resolved` `{alert_id, source}`; `severity_changed` `{from, to, by: auto|person}`; `state_changed` `{from, to, firing_alert_ids?}`; `assignee_changed` `{from, to}`; `comment` `{body}`; `notification` `{channel_id, channel_name, change, result: sent|failed|skipped, reason?, attempt?}`; `mute_active` `{mute_id, ends_at}`; `cause_changed` `{from_issue_id, to_issue_id, by}`; `title_changed` `{from, to}`; `reopened` `{reopen_count, by}`; `recurrence_linked` `{other_incident_id, other_ref, direction}`; `external_link_*` `{link_id, url}`.

**Append-only**: sqlc defines only `INSERT` and `SELECT` for `incident_timeline`; no API edits or deletes entries; rows go only with their Incident (retention, project purge).

#### ClickHouse (Proposed; next free `00012`)

```sql
-- Fingerprints on the rows (ADR 0017). Empty for rows without one.
ALTER TABLE api_requests
    ADD COLUMN IF NOT EXISTS fingerprint         String DEFAULT '',
    ADD COLUMN IF NOT EXISTS fingerprint_version UInt8  DEFAULT 0,
    ADD COLUMN IF NOT EXISTS error_message       String DEFAULT '' CODEC(ZSTD(1)); -- normalised, status >= 400
ALTER TABLE api_logs
    ADD COLUMN IF NOT EXISTS fingerprint         String DEFAULT '',
    ADD COLUMN IF NOT EXISTS fingerprint_version UInt8  DEFAULT 0;

-- Error rollups by Fingerprint (decision D4).
CREATE TABLE IF NOT EXISTS api_errors_1m
(
    project_id   UUID,
    app_id       UUID,
    environment  LowCardinality(String),
    bucket       DateTime('UTC'),
    source       LowCardinality(String),   -- 'response' | 'exception'
    fingerprint  String,
    path         String,
    method       LowCardinality(String),
    status_code  UInt16,
    occurrences  SimpleAggregateFunction(sum, UInt64),
    consumers    AggregateFunction(uniq, String) -- '' (Anonymous traffic) counts as one value
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (project_id, app_id, environment, bucket, fingerprint, path, method, status_code)
TTL bucket + INTERVAL 30 DAY
SETTINGS ttl_only_drop_parts = 1;
-- api_errors_1h: same columns, PARTITION BY toYYYYMM(bucket), TTL 400 DAY.
-- Materialized views from api_requests (status_code >= 400 AND fingerprint != '')
-- and from api_logs (fingerprint != ''; path/method/status from endpoint_* columns).
```

#### Valkey (Proposed, T18)

- `apilens:ingest:health:<project id>:<unix minute>` hash `{rejected, backpressure}`, TTL 1 h, written by the edge next to the existing per-app daily counters (`apilens:ingest:stats:`). The evaluator reads the window's minutes. Thresholds: Open Question 2 of the PRD.

#### Migration strategy

| Step | When | How |
|---|---|---|
| Alerts and Incidents for existing events | T03 (rule events), T07 (uptime, health check) | Goose migration in one transaction: backfill `alert_events.project_id/app_id/environment/source_name` from the rule, monitor or check; insert one Incident per event (`ref` in `started_at` order per project, state copied, Severity `medium`, `cause_key` from source and scope), one `opened` and, if resolved, one `state_changed` Timeline entry with actor `system`; set `incident_refs.last_ref`. Guarded by `WHERE incident_id IS NULL`, so it is idempotent. |
| Fingerprint backfill | T11, T13 | `issues.backfill` River job per project and day partition within retention (decision D5); then seeds `api_errors_1m/_1h` for those days by `INSERT … SELECT`, because materialized views fire only on insert. |
| Issues from history | T11 | First `issues.upkeep` run per project starts its watermark at the oldest backfilled minute. |

#### Retention

| Data | Kept | Mechanism |
|---|---|---|
| `incidents`, `incident_timeline`, `incident_evidence`, `incident_issues`, Incident `external_links` | 400 days after `resolved_at` (Decided) | `incidents.retention` daily River job, batched deletes (pattern of `identity.audit_retention`) (Proposed) |
| `alert_events` of a deleted Incident | with the Incident | deleted by the same job (they are the Incident's Alerts) |
| `issues`, `issue_environment_counts`, Issue links | life of the project (Decided) | removed only by the project purge |
| `api_errors_1m` / `_1h` | 30 / 400 days like `api_requests_1m` / `_1h` | registered in `internal/retention` signals |
| Project purge | everything above | `controlplane.purge_deleted_projects` gains the new tables |

#### Indexes and constraints that carry rules

- `incidents_ref`: unique reference per project. `incident_refs` row lock: no duplicate under concurrency.
- `alert_events_open`, `alert_events_uptime_open`, `alert_events_health_check_open` (Exist) and `alert_events_detector_open` (Proposed): at most one open Alert per source and scope.
- `incident_issues_one_cause`: at most one Cause.
- `issues_identity`: one Issue per app, Fingerprint and version, across environments.
- `incidents_resolved`, `mutes_target`, `external_links_target`, `detector_exclusions_target`: shape invariants in the database, as `alert_events_kind_scope` does today.

## 7. Key Architectural Decisions

### D1 (Decided, ADRs 0012, 0015): Alerts stay in `alert_events`; Incident is a new object
- **Rationale**: the existing state machine and its idempotent, row-locked recording keep working unchanged; Incidents add grouping on top.
- **Trade-off**: `alert_events` grows columns for four source kinds.
- **Alternatives Considered**: a new `alerts` table (migration churn for no behaviour gain).

### D2 (Proposed): Attach to an Incident inside the Alert's transaction
- **Rationale**: `recordEvaluation`, `recordUptime` and `recordHealthCheck` already open and resolve Alerts in one transaction with the notify job. Attaching, writing the Timeline and enqueuing the Incident notification in that transaction means no Alert is ever without an Incident, and a replayed evaluation cannot double-open.
- **Trade-off**: the transaction locks candidate Incidents; contention is bounded to one project and environment.
- **Alternatives Considered**: an asynchronous grouping job (simpler transactions, but a window where Alerts are orphaned and notifications race).

### D3 (Decided, ADR 0016; table shape Proposed): Detectors are a separate source with their own state
- **Rationale**: Baselines, Learning periods and streaks don't fit `alert_rules`/`alert_rule_state`. `detector_state` keeps only scopes that are not ok, so a project with thousands of healthy endpoints writes nothing per minute.
- **Trade-off**: a second state store next to `alert_rule_state`.
- **Alternatives Considered**: one state row per scope per minute (write amplification), system-owned rule rows (rejected in ADR 0016).

### D4 (Proposed, record as ADR 0018 before T11): Error rollups by Fingerprint
- **Rationale**: Error burn must count server-caused 4xx, New Issue needs per-minute counts per Fingerprint, Issue escalation needs a week of hourly counts per Issue, and the Errors list needs counts, series and affected-consumer counts. `api_requests_1m/_1h` carry only status classes. `api_errors_1m/_1h` answer all of these without scanning raw rows, keeping `alerts.evaluate` inside 60 s.
- **Trade-off**: two more tables and materialized views; backfilled rows must seed them explicitly.
- **Alternatives Considered**: raw-row queries (too slow per minute over 6 h windows), adding a fingerprint column to `api_requests_1m` (multiplies its cardinality for every request, not just errors).

### D5 (Proposed, verify in T11): One Fingerprint hash in Go and ClickHouse
- **Rationale**: today's read-time grouping uses `cityHash64(exc_type, exc_key)`. ClickHouse's `cityHash64` is CityHash v1.0.2 with its own multi-argument combinator, and Google's upstream algorithm has since changed, so common Go ports do not reproduce it. Defining the Fingerprint as the first 16 hex digits of SHA-256 over a versioned canonical input (`v1` + separator + type + key) is computable identically by Go's `crypto/sha256` at ingest and by ClickHouse's `SHA256()` in the backfill mutation, so Issues don't split at the cutover. Nothing stores today's read-time values, so changing them costs nothing.
- **Trade-off**: SHA-256 is slower than CityHash (negligible at error-row volume); the response-message extractor needs a SQL twin for the backfill, held to parity by running T13's unit table through both.
- **Alternatives Considered**: a ClickHouse-compatible CityHash v1.0.2 port in Go (new dependency or vendored code to keep in sync); a Go backfill job that rewrites rows (row-level mutations at scale).

### D6 (Proposed, extends ADR 0014): Evidence as versioned `jsonb` in Postgres
- **Rationale**: Evidence is small and bounded (three samples, their traces, aggregates), read whole, kept 400 days independent of ClickHouse TTLs, and must be purged with the project. Postgres TOAST compresses it; `bundle_bytes` feeds the size metric ADR 0014 asks to watch.
- **Trade-off**: large bundles bloat Postgres if caps are loose (PRD Open Question 3).
- **Alternatives Considered**: a ClickHouse table with its own TTL (split purge logic, mutable rows are awkward); object storage (new dependency for self-hosters).

### D7 (Proposed): Notification jobs keyed by Incident change
- **Rationale**: today's `NotifyArgs{EventID, Kind}` is unique by args, which would swallow a second "reopened" or "severity_raised" for the same Incident. Keying by `{incident_id, change, entry_id}` (the Timeline entry that records the change) keeps exactly-once per change while allowing repeats, and `DeliveryID` stays stable across retries.
- **Trade-off**: `alerts.notify`/`alerts.deliver` args change shape; in-flight jobs at deploy time need a compatibility branch or a drain.
- **Alternatives Considered**: a counter per Incident in the args (works, but the Timeline entry already is that identity).

### D8 (Proposed, T03/T07): Deleting a rule or health check no longer deletes its Alerts
- **Rationale**: `alert_events.rule_id` and `health_check_id` are `ON DELETE CASCADE` today; with Incidents kept 400 days, deleting a rule would silently strip Alerts out of past Incidents. Switch to `ON DELETE SET NULL`, snapshot `source_name` on the Alert, relax `alert_events_kind_scope` to allow a NULL source id, and resolve any open Alert of the source (system actor) in the delete transaction.
- **Trade-off**: a constraint migration on a live table.
- **Alternatives Considered**: soft-deleting rules and checks (touches every rule query).

### D9 (Proposed): References from a per-project counter row
- **Rationale**: `UPDATE incident_refs SET last_ref = last_ref + 1 … RETURNING` inside the opening transaction serialises openings per project only; refs are never reused, even if a later step rolls back the Incident (a gap is acceptable, a duplicate is not).
- **Trade-off**: one hot row per project during a storm; openings are rare relative to Alert joins.
- **Alternatives Considered**: one Postgres sequence per project (DDL per project), `max(ref)+1` (races).

### D10 (Proposed): Severity throttle as a deferred River job
- **Rationale**: "at most once every 15 minutes" should still tell people the final Severity if it kept rising inside the window; a scheduled, unique job per Incident does that without a polling loop.
- **Trade-off**: one more scheduled job per escalating Incident.
- **Alternatives Considered**: drop rises inside the window (people miss "it got worse").

### D11 (Proposed, T18): Ingest health per project and minute in Valkey
- **Rationale**: the edge already writes per-app daily counters to Valkey; a per-minute, per-project hash is the cheapest signal the evaluator can read for the holdback, with no new store.
- **Trade-off**: installs run without Valkey today (it is optional); what the holdback does there is PRD Open Question 2 (recommended: no holdback).
- **Alternatives Considered**: Prometheus queries from the worker (no Prometheus client-side query path exists), a Postgres table (write load on the ingest path).

### D12 (Decided, T01): Phase switches
- **Rationale**: `sections.incidents|errors|notification_channels|detectors` (Exists in `internal/platform/config`) let each phase ship to the shared deploy dark; the server also reads `sections.detectors` to skip Detector evaluation.
- **Trade-off**: switch checks in console and engine until v1 is complete.
- **Alternatives Considered**: long-lived feature branch (merge risk across 26 tickets).

## 8. Traceability

| FR | Components | Storage | Routes |
|---|---|---|---|
| FR1 | `internal/platform/config` sections, console shell | — | user context (Exists) |
| FR2 | `authz/schema.zed`, `authz.Guard` | SpiceDB | every route |
| FR3–FR5 | `internal/alerts` record functions, migration | `alert_events` | `/alerts/events` |
| FR6–FR13 | `incidents.Attach`, `Tick`, actions, Timeline writer | `incidents`, `incident_refs`, `incident_timeline` | `/incidents/*` |
| FR14–FR15 | `incidents.Tick` Severity | `incidents.severity*` | `PATCH /incidents/{ref}` |
| FR16–FR17 | `internal/query/incidents.go`, console pages | all Incident tables | `/incidents`, `/incidents/{ref}` |
| FR18–FR24, FR28–FR31 | `internal/alerts/detect` | `detector_settings`, `detector_exclusions`, `detector_state`, `mutes`, rollups | `/detectors/*`, `/mutes/*` |
| FR25–FR26 | `detect` New Issue / escalation, `issues.limits` | `issues.escalation_limit`, `api_errors_*` | — |
| FR27 | `HealthChecker`, `UptimeChecker` (Exist) | `alert_events` | existing health check routes |
| FR32 | edge counter, `detect`, `UptimeChecker` | Valkey | `/incidents` `ingest_degraded` |
| FR33–FR34 | `internal/fingerprint`, `internal/pipeline`, backfill | ClickHouse columns | — |
| FR35–FR42 | `internal/issues`, `internal/query/issues.go`, Errors pages | `issues`, `issue_environment_counts`, `api_errors_*` | `/issues/*` |
| FR43–FR47 | `incidents.capture`, `privacy.Redactor` | `incident_issues`, `incident_evidence`, Impact columns | `/incidents/{ref}`, `/evidence`, `/cause` |
| FR48–FR52 | `Notifier` (Exists, re-keyed), templates | `notification_channels`, `environments.notify_incidents` | webhooks |
| FR53–FR54 | restored console pages | existing tables | `/alerts/rules`, `/alerts/channels`, `/alerts/environments/{env}` |
| FR55–FR57 | `internal/query` | `external_links` | read, respond and links routes |

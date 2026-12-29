# 0026 — Releases: found in the data, judged by the requests they serve, tied to the issues and incidents they cause

**Status.** Superseded (removed 2026-12-28; Releases being redesigned). The release registry, adoption, health and bad-release check, the GitHub connection and suspect commits, Issue resolution by release or commit, `projects.release_ordering`, the `/v1/releases` ingest endpoints, the `/api/v1/releases` reads and `packages/action-release` were removed from the codebase (migrations postgres 00092 and clickhouse 00027 drop their tables). The raw `release`, `commit` and `environment` attributes on telemetry rows, the release filter and the SDKs' release detection stay. This record is kept as history; nothing below describes current behaviour.

**Context.** APILens already knows a lot about releases. It does not show any of it.

- The Python, TypeScript and Java SDKs stamp `release` and `commit` on every request, log and span. The browser SDK stamps `release`. OTLP `service.version` maps to `release`.
- `POST /v1/deploys` writes `api_deploys`. The query API compares the hour before and after a deploy (`/api/v1/deploys/{id}/comparison`).
- Heartbeats carry `release` and `commit` onto `app_instances`.
- Incidents already break failures down by release.

What is missing:

- **No release is a thing you can open.** A release is a string on rows, and a deploy is a marker someone had to post.
- **Nothing says whether a release is healthy.** Nothing says whether it is serving most of the traffic yet.
- **Issues ignore releases.** They do not know the release they started in. "Fixed in the next release" cannot be said. A regression is decided by time only.
- **A bad release does not open an incident.** The site promises this: "When errors jump after a release, it opens an incident."
- **No commits.** There is no list of commits per release and no suspect commit for an issue.

Research behind the decision: the release models of the common error trackers and APM products (release and deploy objects, commit association from CI, session-based release health, adoption stages, resolve-in-release and regression rules, suspect commits by blame), deployment tracking by version tag with faulty-deployment detection, deploy markers and change tracking, and release markers derived from the first appearance of a version in telemetry.

**What is adopted:**

- **One release object.** A release is a version with first seen and last seen, a state per environment, deploys, commits and issues.
- **Three ways to record commits.** A CI step sends a release with its commits. A "previous head commit" gives the range. Commits can also come from a repository integration.
- **Issue resolution by release.** An issue can be resolved in the next release, in a named release or in a commit. A newer release that hits it again marks it regressed.
- **Adoption stages:** low adoption, adopted, replaced.
- **Compare with the previous release.** New error types, per-endpoint error and latency deltas, new endpoints.
- **Suspect commit.** The commit that last touched the top in-app frame.

**What is done differently:**

- **Releases belong to an app, not to the organization.** A release is `(project, app, version)`. Two apps can both ship `1.4.0`. No `package@` prefix is needed.
- **A release exists as soon as its data arrives.** The first record, heartbeat or deploy naming a version creates it. A CI step or `POST /v1/deploys` only adds commits, a URL and exact deploy times. No SDK has to make an extra call.
- **Health is measured on requests, not sessions.** APILens is for API servers, and a server-side "session" is a request. Every request row already has its status and exception.
  - Health means: error-free request rate (no 5xx, no unhandled exception), the 4xx and 5xx rates, p95, throughput and new issues.
  - A 5xx with no exception counts against health. Crash-centric health does not count it.
- **Adoption is the share of traffic and of instances.** It is measured on requests and on running instances, using heartbeats:
  - **Adopted:** the release serves at least 50% of its app's requests in that environment over the last 15 minutes, or it runs on the majority of live instances.
  - **Replaced:** it was adopted, and now serves under 5%.
  - **Low adoption:** otherwise. Rolling deploys and canaries are common on servers, so the threshold is a majority, not a 10% share.
- **Release order is a project setting, not a guess.** The setting is `time` (default, by first seen) or `semver`. It decides "next release" and regressions. A version that does not parse as semver falls back to time order under `semver`.
- **A bad release opens an incident.** After a release has served `min_requests` (default 200) or 15 minutes of traffic, it is compared with the previous adopted release of the same app and environment over the same length of traffic.
  - **Faulty when:** the 5xx rate rises by at least 1 point and at least doubles, or a new exception type appears with at least 10 events, or an endpoint that served before now fails at least 5% more.
  - **Then** an incident opens with the release as its suspected cause and the comparison as its evidence.
  - **Watch:** p95 up 50% and up 50 ms, without the other signals. This marks the release "watch" and opens nothing.

**Data.**

Postgres:

- **`releases`:**
  - **Key:** `id`, `project_id`, `app_id` (nullable: a project-wide deploy), `version` (max 128, the ingest limit).
  - **Parsed semver:** `semver_major/minor/patch` (nullable), `semver_prerelease`, `semver_build`.
  - **Commits:** `commit` (head sha), `previous_commit`, `commit_count`.
  - **Other:** `url`, `first_seen`, `last_seen`, `source` (`sdk` | `deploy` | `api`).
  - **Uniqueness:** unique on `(project_id, app_id, version)` with NULLS NOT DISTINCT.
- **`release_environments`:**
  - **Key:** `(release_id, environment)`.
  - **Columns:** `first_seen`, `last_seen`, `first_deploy_at`, `adopted_at`, `replaced_at`, `stage`, `health` (`unknown` | `healthy` | `watch` | `faulty`), `checked_at`, `incident_id`.
- **`release_commits`:**
  - **Key:** `(release_id, sha)`.
  - **Columns:** `position`, `repository`, `message`, `author_name`, `author_email`, `committed_at`, `files` (jsonb `[{path, change}]`).
- **`release_health_checks`:** the evidence of each comparison (jsonb), kept for 400 days like incident evidence.
- **`projects.release_ordering`:** `time` | `semver`.
- **`issues` gains:**
  - `first_release`, `last_release`
  - `resolution` (`none` | `now` | `next_release` | `in_release` | `in_commit`), `resolved_in_release`, `resolved_in_commit`
  - `regressed_in_release`
- **`repository_connections`:** a GitHub App installation per project. It is optional, and only a link is needed without it.

ClickHouse:

- **`api_releases_1m`:** an AggregatingMergeTree keyed by `(project_id, app_id, environment, release, minute)`. It holds requests, client errors, server errors, requests with an exception, a duration t-digest state and a consumers HLL state, filled by a materialized view from `api_requests`.
- **`api_release_errors_1m`:** occurrences per `(project_id, app_id, environment, release, fingerprint_version, fingerprint, minute)`, filled from the same sources as `api_errors_1m`. It gives an issue its first and last release and a release its new issues.

**Interfaces.**

- **Ingest:** the edge registers releases the way it registers environments. A throttled, off-request-path `ReleaseRegistry.Seen` runs per `(project, app, environment, release)` for records, heartbeats and deploys.
- **`POST /v1/releases`** (ingest key) takes `{app_id, version, environment?, commit?, previous_commit?, url?, deployed_at?, commits?: [{sha, repository?, message, author_name, author_email, committed_at, files: [{path, change: A|M|D|R}]}]}`. It creates or updates the release, adds the commits and, with an environment, records a deploy.
  - `GET /v1/releases/latest?app_id=&environment=` answers the head commit of the newest release, so CI knows where its range starts.
- **`POST /v1/deploys`** stays as it is.
- **Query API:**
  - `GET /api/v1/releases`
  - `GET /api/v1/releases/{id}`
  - `/{id}/series`, `/{id}/endpoints`, `/{id}/issues`, `/{id}/commits`, `/{id}/deploys`
  - `set-issue-status` takes a `resolution`
- **A GitHub Action (`packages/action-release`)** sends the release, its range and its commits from `git log`. It needs no API beyond the two ingest routes.

**Revisit when:** customers run several versions of one app side by side on purpose for long periods (A/B by version). Then adoption and "previous release" need a baseline the user picks.

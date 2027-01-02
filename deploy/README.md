# Deploying APILens

| Path | What it is |
|---|---|
| `install.sh` | One-step installer: writes `compose/.env` with new secrets and starts the Compose stack |
| `docker/Dockerfile` | One image for every role: a static Go binary on distroless, running as non-root |
| `compose/compose.yaml` | Self-hosted all-in-one: Postgres, ClickHouse, Valkey, SpiceDB, migrate, apilens (`-target=all`) and web (the dashboard, `apps/ui`) |
| `compose/compose.dev.yaml` | Datastores only, for local development (ports bound to 127.0.0.1) |
| `compose/compose.ci.yaml` + `compose/ci.env` | Override with throwaway secrets for CI end-to-end tests |
| `helm/apilens/` | Kubernetes chart: one Deployment per role, migrations as a hook Job |

## Self-host quickstart (Docker Compose)

One command does all of the below: it downloads apiLens (or uses this checkout), writes `.env` with new secrets, pulls or builds the images and waits until the stack is healthy. Re-run it to upgrade; it keeps `.env`.

```bash
curl -fsSL https://docs.apilens.ai/install.sh | sh
# or, from a checkout:
./deploy/install.sh --email you@example.com   # also creates you as owner and prints a sign-in link
```

`./deploy/install.sh --help` lists the options (`--dir`, `--ref`, `--email`, `--org`, `--build`). By hand:

```bash
cd deploy/compose
cp .env.example .env
# Fill in every secret (or edit .env by hand; see the comments in it):
for k in POSTGRES_PASSWORD CLICKHOUSE_PASSWORD VALKEY_PASSWORD SESSION_SECRET SPICEDB_PRESHARED_KEY; do
  sed -i.bak "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env
done
sed -i.bak "s|^APILENS_IDENTITY__KEY_ENCRYPTION_KEY=.*|APILENS_IDENTITY__KEY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env && rm .env.bak
docker compose up -d --wait   # add --build to build the images from source
```

Then open http://localhost:3000 and sign up. With the default `log` email provider nothing is sent: the sign-in code is in `docker compose logs apilens` (see [Email](#email) to deliver mail). Onboarding then creates your organization and project.

For a scripted setup, `docker compose run --rm --entrypoint /apilens apilens seed` creates a dev org, project and app and prints one JSON line with an `api_key` (scope `ingest`) and a `read_key` (scope `read`). Point an SDK at `http://<host>:8080/v1`, or an OpenTelemetry exporter at `http://<host>:8080/otlp`, with the `api_key`. Seed also makes `dev@example.com` owner of the org and prints a one-time `magic_link` to sign in as it (see [First sign-in](#first-sign-in)).

### First sign-in

A fresh install has no users and, with the default `log` email provider, sends no mail. Either sign up in the UI and copy the code from `docker compose logs apilens`, or bootstrap the first admin from the CLI, which needs no email at all. Every command prints one JSON line; `seed` and `user create|promote` are safe to re-run.

```bash
alias apilens='docker compose run --rm --entrypoint /apilens apilens'

# Dev: seed the org "dev" with owner dev@example.com, then open the printed magic_link.
apilens seed                      # -user-email=you@example.com to pick the address, -user-email= for none

# Self-host: make yourself owner of an existing organization and sign in.
apilens user create -email=you@example.com -org=acme -role=owner
apilens user magic-link -email=you@example.com

# Change the role of an existing user (default owner; owner, admin, member or viewer).
apilens user promote -email=teammate@example.com -org=acme -role=admin
```

| Command | Does |
|---|---|
| `apilens seed` | creates or reuses the dev org/project/app, issues new keys, makes `dev@example.com` (or `-user-email`) an owner and prints its `magic_link` |
| `apilens seed -with-team` | the same, plus demo members, a restricted project with direct grants, environment settings and API keys in every state (see `CONTRIBUTING.md`); re-running changes none of that data |
| `apilens user create -email -org [-role=member]` | creates the user if no account has the address (its email counts as verified) and adds it to the organization, or changes its role |
| `apilens user promote -email -org [-role=owner]` | the same for an existing user only; the last owner of an organization cannot be demoted |
| `apilens user magic-link -email` | prints a sign-in link for an existing user without sending email |

A magic link opens `APILENS_PUBLIC_URL/verify`, works once and expires after 15 minutes; printing a new one invalidates the previous one. Treat it like a password: it signs in as that user. The organization must already exist (create it in the UI or with `seed`). Membership changes are written to the outbox, so SpiceDB permissions follow, and audited as `member.added` / `member.role_changed` (`user.created` with method `operator`, and `login.requested` with method `cli` for links).

Published ports: the API on 8080 and the dashboard on 3000. Postgres, ClickHouse, Valkey and SpiceDB are reachable only on the compose network.

### Services and URLs

`apilens` runs `-target=all`: every role in one process on port 8080, namely `edge` (ingest: `/v1`, `/otlp`), `query` and `api` (the dashboard API under `/api/v1`) and `identity` (`/api/v1/auth/*`). It also runs the background jobs over ClickHouse that only `all` runs today: alerts, exports, project purge and trace attribution. `web` is the dashboard; it calls `apilens` server-side over the compose network, so browsers only ever talk to port 3000 for the UI.

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `APILENS_PUBLIC_URL` | `http://localhost:3000` | `web`, `apilens` | Origin users open the dashboard at. `web` uses it for links, redirects and the session cookie (`Secure` when https); identity uses it for email links and as the default WebAuthn origin |
| `APILENS_PUBLIC_INGEST_URL` | `http://localhost:8080` | `web` | Public URL of port 8080 that SDKs send events to, used in the dashboard's setup snippets |
| `APILENS_IDENTITY__ISSUER` | `http://localhost:8080` | `apilens`, `web` | Token issuer: the public URL of the API (port 8080). Google and SSO sign-in redirects use this URL (`APILENS_PUBLIC_API_URL` in `web`) |
| `APILENS_IDENTITY__GOOGLE__CLIENT_ID` | | `apilens` | Google OAuth client ID. Set both Google variables to enable sign-in |
| `APILENS_IDENTITY__GOOGLE__CLIENT_SECRET` | | `apilens` | Google OAuth client secret |
| `APILENS_IDENTITY__WEBAUTHN__RP_ID` | `localhost` | `apilens` | Passkey relying party: the dashboard's registrable domain, no scheme or port |
| `SESSION_SECRET` | (required) | `web` | Encrypts the dashboard session cookie; at least 32 characters. Rotating it signs everyone out |
| `APILENS_IDENTITY__KEY_ENCRYPTION_KEY` | (required) | `apilens` | 32 random bytes, base64. Encrypts token signing keys and TOTP secrets at rest |

`web` reaches the API at `APILENS_API_URL=http://apilens:8080`, fixed in `compose.yaml`. Behind a TLS proxy on your own domains, set at least:

```bash
APILENS_PUBLIC_URL=https://apilens.example.com
APILENS_PUBLIC_INGEST_URL=https://api.apilens.example.com
APILENS_IDENTITY__ISSUER=https://api.apilens.example.com
APILENS_IDENTITY__WEBAUTHN__RP_ID=apilens.example.com
```

All identity, authorization and email settings (`APILENS_IDENTITY__*`, `APILENS_AUTHZ__*`, `APILENS_EMAIL__*`) are listed with comments in `compose/.env.example`.

### Email

APILens sends sign-in codes, invitations and security alerts by email. Configure it with `APILENS_EMAIL__*` in `.env` (maps to `email.*` in the config file):

| Variable | Default | Meaning |
|---|---|---|
| `APILENS_EMAIL__PROVIDER` | `log` | `smtp` delivers mail; `log` writes each rendered message to the apilens log and sends nothing |
| `APILENS_EMAIL__HOST` | | SMTP relay host. Required for `smtp` |
| `APILENS_EMAIL__PORT` | `587` | SMTP port |
| `APILENS_EMAIL__USERNAME` / `APILENS_EMAIL__PASSWORD` | | SMTP credentials. Leave both empty for an unauthenticated relay |
| `APILENS_EMAIL__FROM` | | Sender, e.g. `APILens <no-reply@example.com>`. Required for `smtp` |
| `APILENS_EMAIL__REPLY_TO` | | Optional Reply-To address |
| `APILENS_EMAIL__LOGO_URL` | | Hosted PNG of the lockup shown above every email; empty shows a text wordmark |
| `APILENS_EMAIL__LOGO_DARK_URL` | | Dark-mode variant of the lockup (needs `LOGO_URL`) |
| `APILENS_EMAIL__SUPPORT_EMAIL` | | Human support address; the welcome email's Reply-To and the footers' "Get help" link |
| `APILENS_EMAIL__ALERTS_FROM` | | Sender of alert and incident emails; empty uses `FROM` |
| `APILENS_EMAIL__TLS` | `starttls` | `starttls` (587), `tls` (implicit, 465) or `none` (local relays only) |
| `APILENS_EMAIL__TIMEOUT` | `10s` | Connect and send timeout |

With the default `log` provider, the `all`, `api` and `identity` roles log a warning at startup. Users cannot receive sign-in codes until you switch to `smtp`. Read the codes from `docker compose logs apilens` while testing.

Mail goes out from a background job (`email.send`) run by the `identity` role, never from the request itself. A failed send is retried 5 times with exponential backoff (30s up to 8m), and each failure is logged with its Message-ID but not the body. `apilens_email_sent_total{template,status}` counts attempts (`sent`, `failed`, `rejected`). With `tls: none`, SMTP credentials are only offered over challenge mechanisms (CRAM-MD5, SCRAM), never in clear text.

### Project access, lifecycle and retention

Limits and windows for project access, API keys, project deletion, the audit log and telemetry retention. The defaults are set in `compose.yaml` and listed in `compose/.env.example`; on Kubernetes set the same variables under `config` in the Helm values (`values.schema.json` checks their ranges).

| Variable | Config key | Default | Meaning |
|---|---|---|---|
| `APILENS_IDENTITY__SENSITIVE_ACTION_MAX_AGE` | `identity.sensitive_action_max_age` | `10m` | How old a sign-in may be for sensitive actions (delete or restore a project, rename its slug, change access, create or rotate an API key). Older sessions get `reauth_required` and sign in again |
| `APILENS_PROJECT__DELETION_GRACE` | `project.deletion_grace` | `168h` (7 days) | How long a deleted project can be restored before the purge job removes its data. `0s` purges at the next run |
| `APILENS_ACCESS__MAX_DIRECT_MEMBERS_PER_PROJECT` | `access.max_direct_members_per_project` | `500` | People who can be added to one project directly (`member_limit_reached`). `0` = no limit |
| `APILENS_INGEST__MAX_KEYS_PER_PROJECT` | `ingest.max_keys_per_project` | `50` | Active API keys per project (`key_limit_reached`). `0` = no limit |
| `APILENS_INGEST__MAX_PAYLOAD_BYTES_LIMIT` | `ingest.max_payload_bytes_limit` | `1048576` (1 MiB) | Largest body cap an app's capture policy may set; ingest stores at most this much of each request or response body. From `65536` (64 KiB, the default cap) up to `ingest.max_body_bytes` |
| `APILENS_INGEST__SPIKE__ENABLED` | `ingest.spike.enabled` | `true` | Spike protection: while a project's accepted records in a minute exceed the threshold below, its successful requests are stored as base records (no headers or bodies) and ingest answers `X-APILens-Capture: limited`. Never refuses. Needs Valkey |
| `APILENS_INGEST__SPIKE__MULTIPLIER` | `ingest.spike.multiplier` | `3` | A minute is a spike above this many times the project's average records per minute over the last 7 days. At least `1` |
| `APILENS_INGEST__SPIKE__FLOOR_PER_MINUTE` | `ingest.spike.floor_per_minute` | `1000` | A minute under this many records is never a spike. At least `1` |
| `APILENS_INGEST__RECORD_KEY_IP` | `ingest.record_key_ip` | `true` | Record the client IP of each API key's last ingest request (personal data, for access reviews). `false` stops recording and clears it on next use |
| `APILENS_INGEST__AUTH_FAILURES_PER_IP__LIMIT`, `__WINDOW` | `ingest.auth_failures_per_ip` | `60` per `1m` | Ingest calls with an invalid API key (401) allowed per client IP, a token bucket in each ingest process. Over it the IP gets `429 too_many_auth_failures` with `Retry-After` before its key is looked up. The client IP follows `identity.rate_limits.trusted_proxies`. `0` = no limit |
| `APILENS_INGEST__MAX_JSON_OBJECTS` | `ingest.max_json_objects` | `262144` | JSON objects allowed in one decompressed ingest body, counted before it is decoded, so a small compressed body cannot inflate into millions of decoded values (`413 payload_too_large`). Batches are also cut at `ingest.max_records_per_request` while they decode. `0` = no limit |
| `APILENS_INGEST__MAX_CONCURRENT_BODIES` | `ingest.max_concurrent_bodies` | `256` | Ingest calls with a body one process handles at once; more get `503` with `Retry-After` (SDKs retry). `0` = no limit |
| `APILENS_INGEST__RUM__EVENTS_PER_IP_PER_MINUTE` | `ingest.rum.events_per_ip_per_minute` | `1200` | Browser events and replay segments one client IP may send per minute (browser keys are public). A token bucket in Valkey shared by replicas; over it `429 quota_exceeded` (`ip_records_per_minute`). The client IP follows `identity.rate_limits.trusted_proxies`. Not enforced without Valkey. `0` = no limit |
| `APILENS_INGEST__RUM__KEY_EVENTS_PER_MINUTE` | `ingest.rum.key_events_per_minute` | `60000` | Rate limit of a browser key that has no `rate_limit_per_minute` of its own (`429 quota_exceeded`, `key_records_per_minute`). Not enforced without Valkey. `0` = no default |
| `APILENS_AUDIT__RETENTION` | `audit.retention` | `400` | Days audit events are kept. At least `30`, or `0` to keep them forever |
| `APILENS_RETENTION__REQUESTS` | `retention.requests` | `90` | Days requests are kept (1 to 3650) |
| `APILENS_RETENTION__LOGS` | `retention.logs` | `90` | Days logs are kept (1 to 3650) |
| `APILENS_RETENTION__SPANS` | `retention.spans` | `90` | Days spans are kept (1 to 3650) |
| `APILENS_RETENTION__ROLLUPS_1M` | `retention.rollups_1m` | `30` | Days per-minute rollups are kept (1 to 400) |
| `APILENS_RETENTION__ROLLUPS_1H` | `retention.rollups_1h` | `400` | Days per-hour rollups are kept (30 to 3650) |
| `APILENS_RETENTION__RESOURCES` | `retention.resources` | `30` | Days per-heartbeat runtime resources (CPU, memory) are kept (7 to 400) |
| `APILENS_RETENTION__RESOURCES_1H` | `retention.resources_1h` | `400` | Days hourly runtime resource rollups are kept (30 to 3650) |
| `APILENS_RETENTION__RUM_EVENTS` | `retention.rum_events` | `30` | Days browser events (page views, web vitals, fetch calls, errors) are kept (1 to 3650) |
| `APILENS_RETENTION__RUM_REPLAYS` | `retention.rum_replays` | `30` | Days session replay recordings are kept (stored only when an app turns session replay on in the browser SDK) (1 to 3650) |
| `APILENS_RETENTION__BODIES` | `retention.bodies` | `0` | Days request and response bodies, headers and their searchable fields are kept (1 to 3650); the request row stays for `retention.requests`. `0` keeps them as long as the request |

A value out of range stops APILens at start-up with a message naming the key. Retention is per install: every project shares it. `migrate` applies the `retention.*` periods to the ClickHouse table TTLs. Shortening one deletes the older data, so `migrate` refuses until you run it once with `-confirm-retention-change` (`docker compose run --rm migrate migrate -confirm-retention-change`).
Logs and spans default to 90 days since ClickHouse migration 00005; an install that sets `APILENS_RETENTION__LOGS` or `__SPANS` to the old 30 days explicitly must confirm that once.

### Query and export limits

Every dashboard read carries ClickHouse limits: it is read-only, fails instead of scanning past `max_rows_to_read` / `max_bytes_to_read` (uncompressed), stops after 15 seconds, and names its project in `log_comment`. Each query process also runs at most a fixed number of reads of one project at once; more wait for a slot. Request log exports run with their own, larger limits, one export of a project at a time per process.

| Environment variable | Config key | Default | What it does |
|---|---|---|---|
| `APILENS_QUERY__MAX_ROWS_TO_READ` | `query.max_rows_to_read` | `2000000000` | Rows one dashboard read may read |
| `APILENS_QUERY__MAX_BYTES_TO_READ` | `query.max_bytes_to_read` | `200000000000` (200 GB) | Bytes one dashboard read may read |
| `APILENS_QUERY__MAX_CONCURRENT_PER_PROJECT` | `query.max_concurrent_per_project` | `16` | Dashboard reads of one project running at once, per query process |
| `APILENS_EXPORTS__MAX_ACTIVE_PER_USER` | `exports.max_active_per_user` | `3` | Exports one user may have queued or running; more answer 429 |
| `APILENS_EXPORTS__MAX_ACTIVE_PER_PROJECT` | `exports.max_active_per_project` | `10` | Exports one project may have queued or running; more answer 429 |
| `APILENS_EXPORTS__MAX_ROWS_TO_READ` | `exports.max_rows_to_read` | `10000000000` | Rows one export query may read |
| `APILENS_EXPORTS__MAX_BYTES_TO_READ` | `exports.max_bytes_to_read` | `2000000000000` (2 TB) | Bytes one export query may read |

These limits live in each APILens process, so they multiply with replicas. For a limit that holds across every replica, add a ClickHouse quota. Every read APILens makes sends its project id as the quota key, so a quota keyed by `client_key` limits each project on its own. Key it by `client_key, user_name`: ingest inserts, migrations and background jobs send no key and then share one bucket of the user. A quota keyed by `client_key` alone refuses them. Create it as an admin user, because a quota that is too tight also blocks the statements that would change it:

```sql
CREATE QUOTA apilens_per_project KEYED BY client_key, user_name
    FOR INTERVAL 1 hour MAX read_rows = 50000000000, execution_time = 3600
    TO apilens;
```

Pick numbers well above your busiest project's normal hour (`system.query_log`, grouped by `JSONExtractString(log_comment, 'project_id')`, shows what each uses), because the shared bucket of unkeyed work counts against the same limits. `system.quotas_usage` shows the current use.

### Session replay scrubbing

A recording is masked in the browser, by the options of the app that records. The ingest role adds a second pass that no app can turn off: before it stores a segment it replaces secrets with a fixed shape inside the recording's text with asterisks. Built in are card numbers (13 to 19 digits that pass the Luhn check), JWTs, the token after `Bearer`, and AWS access key ids.

| Variable | Config key | Default | Meaning |
|---|---|---|---|
| `APILENS_REPLAY__SCRUB__ENABLED` | `replay.scrub.enabled` | `true` | `false` stores segments as the browser sent them |
| `APILENS_REPLAY__SCRUB__PATTERNS` | `replay.scrub.patterns` | | More patterns to replace, as RE2 regular expressions separated by white space: `cust_[0-9]{8} tok-[A-Za-z0-9]{24}`. A pattern that needs a space writes `\s`. At most 20 patterns of 500 characters |

A pattern that does not compile, or that matches the empty string, stops APILens at start-up with a message naming it. Only the ingest role reads these settings. Scrubbing applies to segments stored from then on: recordings already stored keep what they have. `apilens_ingest_replay_scrubbed_total{rule}` counts what was replaced (`card`, `jwt`, `bearer`, `aws_key`, `custom`); a rule that fires all the time points at an app that should mask that field in the browser.

Custom patterns run over every string of every segment, so keep them specific. This is a net for secrets, not a way to hide personal data: names, emails and addresses have no fixed shape and are what the SDK's masking options are for.

### Session replay storage

Session replay recordings are kept in ClickHouse by default, which needs nothing more than the install already has. A site that records a large share of its sessions can keep the recorded events in a bucket instead: ClickHouse then holds one small row per segment, and the events are compressed objects in the bucket. Any store that speaks the S3 API works (AWS S3, Google Cloud Storage with HMAC keys, Cloudflare R2, MinIO).

| Variable | Config key | Default | Meaning |
|---|---|---|---|
| `APILENS_REPLAY__STORAGE__BACKEND` | `replay.storage.backend` | `clickhouse` | `clickhouse` or `s3`: where new recordings go |
| `APILENS_REPLAY__STORAGE__S3__ENDPOINT` | `replay.storage.s3.endpoint` | | Host of the store, without a scheme: `s3.eu-west-1.amazonaws.com`, `storage.googleapis.com`, `minio:9000` |
| `APILENS_REPLAY__STORAGE__S3__REGION` | `replay.storage.s3.region` | | Region of the bucket, where the store has regions |
| `APILENS_REPLAY__STORAGE__S3__BUCKET` | `replay.storage.s3.bucket` | | The bucket. It must exist; APILens does not create it |
| `APILENS_REPLAY__STORAGE__S3__PREFIX` | `replay.storage.s3.prefix` | `replays` | Folder inside the bucket, so the bucket can be shared |
| `APILENS_REPLAY__STORAGE__S3__ACCESS_KEY_ID` / `__SECRET_ACCESS_KEY` | `replay.storage.s3.access_key_id` / `secret_access_key` | | A static access key. Leave both empty to use the credentials of the environment (the `AWS_*` variables, an instance or pod role) |
| `APILENS_REPLAY__STORAGE__S3__PATH_STYLE` | `replay.storage.s3.path_style` | `false` | Address the bucket in the path, not the host name. MinIO usually needs it |
| `APILENS_REPLAY__STORAGE__S3__INSECURE` | `replay.storage.s3.insecure` | `false` | Plain HTTP, for a store on the same private network only |

The key needs to read, write, list and delete objects under the prefix. APILens checks the bucket at start-up and stops with a message when it cannot reach it. Give every role the same settings: the ingest role writes the objects, the query role reads them, and the jobs role deletes them.

- **Retention.** A daily job deletes objects older than `retention.rum_replays`, one day after ClickHouse drops their rows. Purging a project deletes its objects with the rest of its data. A lifecycle rule on the bucket is not needed; if you add one, keep it longer than the retention period.
- **Changing the backend.** Recordings stay where they were written and are not moved. After a change from `s3` back to `clickhouse`, keep the `S3__*` settings until the recordings in the bucket have expired, so they stay playable and are still deleted on time.
- **Privacy.** Objects hold what the browser SDK recorded after masking. Keep the bucket private; the console reads recordings through the API, never from the bucket.

### Token signing keys

The identity role signs session tokens (RS256, 2048-bit RSA). On first start it creates a signing key if none is active. Private keys are stored in Postgres, encrypted under `APILENS_IDENTITY__KEY_ENCRYPTION_KEY`.

To rotate the key, for example on a schedule or after an operator leaves:

```bash
docker compose run --rm --entrypoint /apilens apilens identity rotate-key
# Kubernetes: kubectl exec deploy/<deployment running identity or all> -- /apilens identity rotate-key
```

The command prints `{"kid":"<new>","retired_kid":"<previous>"}`. The new key starts signing immediately, and running identity replicas switch to it within 60 seconds. The previous key is retired: it no longer signs, but stays in the published JWKS for `identity.refresh_token_ttl` (30 days by default), so tokens it already signed keep verifying until they expire. Rotation is safe to run while the stack is serving traffic. It needs the same Postgres and key-encryption-key settings as the `identity` role.

### Authorization drift

Postgres is the source of truth for who can see what; SpiceDB holds the derived relationships. The `identity` role relays every change within seconds and, once an hour, reconciles the two: it restores relationships SpiceDB lost and removes ones Postgres has no source for. `apilens_authz_drift_total{kind}` counts what it repaired, so a non-zero rate means something edited SpiceDB behind APILens' back. To reconcile at once, for example after restoring a backup of either store:

```bash
docker compose run --rm --entrypoint /apilens apilens authz reconcile            # add -dry-run to only report
# Kubernetes: kubectl exec deploy/<deployment running identity or all> -- /apilens authz reconcile
```

It prints `{"missing":<n>,"extra":<n>,"dry_run":false}` and needs the same Postgres, SpiceDB and Valkey settings as the `identity` role.

### Upgrading

```bash
docker compose pull      # or: set APILENS_VERSION in .env to a released tag
docker compose up -d --wait
```

`migrate` runs before `apilens` starts on every `up`. Migrations are forward-only and idempotent. To roll back, run the previous image tag, not a down-migration.

### Backups

The compose stack does not back itself up.
- **Postgres:** use pgBackRest or WAL-G against the `postgres-data` volume.
- **ClickHouse:** use `clickhouse-backup` or the native `BACKUP ... TO S3/GCS`.
- **Restores:** test them regularly.

### Sign-in methods

Email codes and passkeys work on every deployment, with no configuration. Organization
SSO is offered once an organization has an OIDC connection; `GET /api/v1/auth/providers`
reports it, and the sign-in page shows only the methods that work.

To enable "Continue with Google", set `APILENS_IDENTITY__GOOGLE__CLIENT_ID` and
`APILENS_IDENTITY__GOOGLE__CLIENT_SECRET` in the identity process environment.
Create a Google OAuth client for a web application. Register
`{APILENS_IDENTITY__ISSUER}/api/v1/auth/google/callback` as its authorized redirect
URI. Configure the Google consent screen for the `openid`, `email` and `profile` scopes.

With Compose, set the two variables in `.env` and pass them to the `apilens` service
with a `compose.override.yaml` alongside `compose.yaml`.

```yaml
services:
  apilens:
    environment:
      APILENS_IDENTITY__GOOGLE__CLIENT_ID: ${APILENS_IDENTITY__GOOGLE__CLIENT_ID}
      APILENS_IDENTITY__GOOGLE__CLIENT_SECRET: ${APILENS_IDENTITY__GOOGLE__CLIENT_SECRET}
```

Google sign-in and SSO use Valkey for sign-in state and one-time handoff codes.
The start endpoints keep each attempt (state, PKCE verifier, nonce) there for
10 minutes so the callback can land on any replica. Start is rate-limited per IP
(`APILENS_IDENTITY__RATE_LIMITS__OAUTH_START_PER_IP__*`, 30 per 15 minutes by default).
The compose stack bundles Valkey.

## Kubernetes

See [`helm/apilens/README.md`](helm/apilens/README.md). The chart expects externally operated datastores: CloudNativePG, the Altinity ClickHouse operator and Valkey. SpiceDB runs in-chart (`spicedb.enabled`) or externally (`authz.endpoint`).

## Security notes

- Terminate TLS in front of ports 8080 and 3000 with Caddy, nginx or a cloud load balancer. APILens itself serves plain HTTP. Use https public URLs so the dashboard session cookie is `Secure`.
- The APILens containers:
  - run as UID 65532 with a read-only root filesystem;
  - drop all Linux capabilities and set `no-new-privileges`;
  - use a distroless base (no shell). The healthcheck is `apilens healthcheck`.
- Valkey requires a password (`VALKEY_PASSWORD`) even on the internal network.
- SpiceDB requires a preshared key (`SPICEDB_PRESHARED_KEY`). It keeps its data in a separate `spicedb` database on the bundled Postgres (created by the one-shot `spicedb-db` service), so Postgres backups cover it. `migrate` writes the authorization schema on every `up` (`APILENS_AUTHZ__*` configures the client; see `.env.example`).
- Keep `.env` out of version control (it is gitignored). Use hex secrets, because the Postgres password is embedded in a URL.
- `APILENS_IDENTITY__KEY_ENCRYPTION_KEY` (32 bytes, base64: `openssl rand -base64 32`) encrypts token signing keys and TOTP secrets at rest. The `all` and `identity` roles refuse to start without it. Back it up: losing it makes those secrets unreadable.
- Images are signed with cosign (keyless) and published with SBOM and provenance attestations. To verify one:

  ```bash
  cosign verify ghcr.io/apilens/apilens@<digest> \
    --certificate-identity-regexp 'https://github.com/apilens/apilens/' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  ```

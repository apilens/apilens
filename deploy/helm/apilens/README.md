# APILens Helm chart

Deploys the APILens single binary as one Deployment per **role** (`apilens -target=<role>`), plus the Next.js dashboard.

Datastores are **not bundled**. Run Postgres, ClickHouse and Valkey with their own operators or charts, and point this chart at them.

> Status: v2 Milestone 2. Implemented roles: `all`, `edge`, `identity`, `api`. The other roles (`writer`, `processor`, `query`, `saml`, `worker`, `mcp`) arrive in later milestones. Enabling one now fails the render with a clear message.

## Install

1. Create a Secret holding the credentials:

   ```bash
   kubectl create secret generic apilens-creds \
     --from-literal=postgres-url='postgres://apilens:PASS@pg-rw:5432/apilens?sslmode=require' \
     --from-literal=clickhouse-password='...' \
     --from-literal=valkey-password='...' \
     --from-literal=session-secret="$(openssl rand -hex 32)" \
     --from-literal=identity-key-encryption-key="$(openssl rand -base64 32)" \
     --from-literal=smtp-password='...' \
     --from-literal=spicedb-preshared-key="$(openssl rand -hex 32)" \
     --from-literal=spicedb-datastore-uri='postgres://apilens:PASS@pg-rw:5432/spicedb?sslmode=require'
   ```

   The two `spicedb-*` keys are needed only with authorization enabled (`spicedb.enabled` or `authz.endpoint`). `smtp-password` is needed only with `email.provider=smtp`.

   Keep `identity-key-encryption-key` safe: it encrypts token signing keys and TOTP secrets at rest, and losing or changing it makes them unreadable.

2. Install the chart:

   ```bash
   helm install apilens ./deploy/helm/apilens \
     --set secrets.existingSecret=apilens-creds \
     --set externalClickHouse.addr='{clickhouse-apilens:9000}' \
     --set externalValkey.addr='{valkey:6379}'
   ```

3. Sign in: open the dashboard and sign up with your email. With the default `email.provider=log` nothing is sent, and the sign-in code is in the `all` (or `identity`) pod log (`kubectl logs -l app.kubernetes.io/component=all --tail=-1 | grep "email (log provider"`). Onboarding then creates your organization and project. The install NOTES print these steps for your values.

   Or seed a development project and print an ingest key:

   ```bash
   kubectl exec deploy/apilens-all -- /apilens seed
   ```

The chart is published as an OCI artifact once releases are enabled:

```bash
helm install apilens oci://ghcr.io/apilens/charts/apilens --version <x.y.z>
```

## Key values

| Key | Default | Purpose |
|---|---|---|
| `image.repository` / `tag` / `digest` | `ghcr.io/apilens/apilens` / appVersion / — | `digest` takes precedence; pin it in production |
| `roles.<role>.enabled` | `all: true` | One Deployment and Service per enabled role |
| `roles.<role>.replicas` | 1 (`edge`, `identity`, `api`: 2) | Ignored when `autoscaling.enabled` is true |
| `roles.<role>.autoscaling` | disabled | Creates a CPU-based HPA |
| `roles.identity` / `roles.api` | disabled | Split sign-in (`/api/v1/auth/*`, SSO, email worker) and the control-plane API out of `all`. Disable `all` and enable `edge`, `identity` and `api` together |
| `config` | log, sink settings | Extra `APILENS_*` env vars (`__` = nesting); these override chart-managed keys |
| `config.APILENS_IDENTITY__SENSITIVE_ACTION_MAX_AGE` / `APILENS_PROJECT__DELETION_GRACE` | `10m` / `168h` | Sign-in age allowed for sensitive actions; restore window of a deleted project |
| `config.APILENS_ACCESS__MAX_DIRECT_MEMBERS_PER_PROJECT` / `APILENS_INGEST__MAX_KEYS_PER_PROJECT` | `500` / `50` | People added to a project directly; active API keys per project (`0` = no limit) |
| `config.APILENS_INGEST__MAX_PAYLOAD_BYTES_LIMIT` | `1048576` | Largest body cap an app's capture policy may set (64 KiB up to `ingest.max_body_bytes`) |
| `config.APILENS_INGEST__RECORD_KEY_IP` | `true` | Record the client IP of an API key's last ingest request |
| `config.APILENS_AUDIT__RETENTION` | `400` | Days audit events are kept (at least 30, or 0 = forever) |
| `config.APILENS_SECTIONS__INCIDENTS` / `__ERRORS` / `__NOTIFICATION_CHANNELS` / `__DETECTORS` / `__RUM` | `false` | Release a console section still being built; off shows "Coming soon". `DETECTORS` also lets the built-in detectors run |
| `config.APILENS_SECTIONS__LOGS` | `true` | Show the Logs section; `false` hides it and shows "Coming soon" |
| `config.APILENS_RETENTION__*` | requests `90`, logs `90`, spans `90`, rollups_1m `30`, rollups_1h `400`, resources `30`, resources_1h `400`, rum_events `30` (browser events), rum_replays `30` (session replay recordings), bodies `0` (as long as requests) | Telemetry retention in days, applied to the ClickHouse TTLs by the migrations Job; shortening one needs `apilens migrate -confirm-retention-change` once. See `deploy/README.md` |
| `config.APILENS_REPLAY__STORAGE__BACKEND` | `clickhouse` | Where session replay payloads are kept: `clickhouse`, or `s3` for a bucket on any S3-compatible store. For `s3` set `config.APILENS_REPLAY__STORAGE__S3__ENDPOINT`, `__REGION`, `__BUCKET` (and `__PREFIX`, `__PATH_STYLE`, `__INSECURE` when needed); the access key comes from the secret keys `replay-s3-access-key-id` and `replay-s3-secret-access-key`, or from the pod's own identity when both are left out. See `deploy/README.md` |
| `config.APILENS_REPLAY__SCRUB__ENABLED` | `true` | The ingest role replaces card numbers, JWTs, bearer tokens and AWS access key ids with asterisks in session replay segments before storing them. `config.APILENS_REPLAY__SCRUB__PATTERNS` adds your own RE2 patterns, separated by white space. See `deploy/README.md` |
| `externalClickHouse.*` | `clickhouse:9000`, db `apilens` | Native protocol addresses, user, TLS, cluster name |
| `externalValkey.addr` | `[]` (disabled) | API-key cache invalidation; when empty, falls back to TTL |
| `identity.issuer` | from `ingress.ingestHost` | Token `iss` and SSO callback base: the public URL browsers reach `/api/v1/auth/*` at |
| `identity.publicUiUrl` | `web.publicUrl` / `ingress.webHost` | Dashboard origin for email links and SSO redirects |
| `identity.cookieDomain` | — (host-only) | Session cookie domain |
| `identity.webauthn.rpId` / `rpName` / `origins` | dashboard host / `APILens` / dashboard origin | WebAuthn relying party (passkeys) |
| `identity.corsOrigins` | `[]` | Browser origins allowed to call `/api/v1/auth/*` cross-origin; the dashboard does not need it |
| `identity.instanceAdmins` | `[]` | Emails of the instance admins, who create the GitHub App organizations connect their repositories through |
| `identity.trustedProxies` | `[]` | IPs/CIDRs whose `X-Forwarded-For` the auth rate limits trust; set to your ingress controller's pod CIDR |
| `email.provider` | `log` | `log` writes sign-in codes and invitations to the pod log; `smtp` delivers them |
| `email.host` / `port` / `username` / `from` / `replyTo` | — / `587` | SMTP relay; `host` and `from` are required for `smtp`. The password comes from `smtp-password` |
| `email.tls` / `email.timeout` | `starttls` / `10s` | `starttls` (587), `tls` (implicit, 465) or `none` (local relays only) |
| `authz.endpoint` | — (disabled) | External SpiceDB gRPC address (`host:port`). Leave empty when `spicedb.enabled` |
| `authz.insecure` / `authz.cacheTTL` | `false` / `5s` | Plaintext gRPC (forced on for the in-chart SpiceDB); permission check cache lifetime |
| `spicedb.enabled` | `false` | Runs SpiceDB in-chart (Deployment + Service, datastore migrations as an init container) on a separate Postgres database |
| `spicedb.image` / `replicas` / `resources` / `extraEnv` | pinned `v1.57.0` digest / 1 | For HA, run the SpiceDB operator and use `authz.endpoint` instead |
| `secrets.existingSecret` | — | Keys: `postgres-url`, `clickhouse-password`, `valkey-password` (optional), `session-secret` (web UI), `identity-key-encryption-key` (32 bytes, base64; required by the `all` and `identity` roles), `smtp-password` (optional), `replay-s3-access-key-id` and `replay-s3-secret-access-key` (optional, session replay in a bucket), `spicedb-preshared-key` (when authz is enabled), `spicedb-datastore-uri` (with `spicedb.enabled`) |
| `secrets.*` (inline) | — | Development only; renders a chart-managed Secret |
| `migrations.enabled` | `true` | `pre-install`/`pre-upgrade` hook Job running `apilens migrate`; with `spicedb.enabled`, a `post-install`/`post-upgrade` Job applies the SpiceDB schema (`apilens migrate -only=authz`) |
| `web.*` | enabled | Web UI (`apps/ui`) |
| `web.apiUrl` | `identity` Service if enabled, else `ingress.ingestRole` Service | `APILENS_API_URL`: backend base URL the UI server calls |
| `web.publicUrl` | from `ingress.webHost` | `APILENS_PUBLIC_URL`: origin users open the dashboard at; set it when not using the chart's ingress |
| `ai.*` | disabled | Python AI/ML service (M4) |
| `ingress.*` | disabled | `ingestHost` routes to the `ingress.ingestRole` Service (and `/api/v1/auth` to the `identity` Service when that role is enabled); `webHost` routes to the dashboard |
| `podDisruptionBudget` | `maxUnavailable: 1` | Created for roles with more than 1 replica, or with an HPA |
| `defaultTopologySpread` | `true` | Best-effort spread of pods across zones and nodes |

`values.schema.json` validates role names and value shapes. Settings without a dedicated value (token TTLs, rate limits) go through `config`, e.g. `APILENS_IDENTITY__ACCESS_TOKEN_TTL: 15m`.

### Splitting roles

```yaml
roles:
  all: { enabled: false }
  edge: { enabled: true }
  identity: { enabled: true }
  api: { enabled: true }
ingress:
  enabled: true
  ingestRole: edge
  ingestHost: api.example.com   # also the identity issuer
  webHost: app.example.com
```

The web UI then calls the `identity` Service, and the ingress sends `/api/v1/auth/*` (including SSO callbacks) to it. The dashboard read path (`query` role) is not split out by the chart yet and still runs only inside `all`.

> **Keep one `all` replica in a split install.** The background jobs that read or write ClickHouse run only in the `all` role until the `worker` role ships: alert evaluation, request log exports, the deleted-project purge and the trace attribution job (`trace.attribution`, which links spans that arrived without a request to their request every minute). Without an `all` replica, alerts never fire, exports never finish, deleted projects are never purged, and OpenTelemetry spans are never attributed to their requests. One `all` replica is enough: the jobs take turns through Postgres.


## Running the datastores

| Datastore | Recommended |
|---|---|
| Postgres 17 | [CloudNativePG](https://cloudnative-pg.io) with Barman Cloud plugin backups to object storage |
| ClickHouse 26.8 LTS | [Altinity ClickHouse operator](https://github.com/Altinity/clickhouse-operator): ReplicatedMergeTree, ClickHouse Keeper ×3; set `externalClickHouse.cluster` |
| Valkey 9 | the [valkey-io Helm chart](https://github.com/valkey-io/valkey-helm) or a managed Valkey |
| SpiceDB | `spicedb.enabled` for small installs; the [SpiceDB operator](https://github.com/authzed/spicedb-operator) for HA (set `authz.endpoint`) |

SpiceDB stores its data in its own Postgres database (create it, e.g. `CREATE DATABASE spicedb`, and put its URI in `spicedb-datastore-uri`). Enable `track_commit_timestamp` on that Postgres for SpiceDB's Watch API.

Kafka (Strimzi) is used by the `kafka` sink from M3 onwards.

Bitnami charts are **not** recommended: their free catalog was withdrawn in August 2025.

## Security defaults

- Runs as non-root (65532) with a read-only root filesystem, drops all capabilities and uses the `RuntimeDefault` seccomp profile.
- The ServiceAccount token is not mounted.
- The migrate Job reads credentials from a hook copy of the Secret, or from `existingSecret`, because hook Jobs run before regular resources exist.

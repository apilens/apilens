# internal/

All Go server code. One binary (`cmd/apilens`) runs any mix of roles with
`-target=`; each folder below says which role uses it.

| Folder | What it owns | Role |
|---|---|---|
| `app/` | Composition root: wires modules to role targets, the CLI | all |
| `platform/` | Infrastructure only: config, HTTP server, Postgres, ClickHouse, Valkey, SpiceDB client, jobs, OTel, email | all |
| `ingest/` | Write path: the SDK and OTLP endpoints (`ingest/`), batching and ClickHouse writes (`pipeline/`), error and response fingerprints (`fingerprint/`), the PII audit (`piiaudit/`) | `edge` |
| `analytics/` | Read path: the query engine and dashboard API (`query/`), the field catalog (`fields/`), span attributes (`spanattr/`), endpoint drift (`endpointdiff/`) | `query` |
| `controlplane/` | Tenants and access: sign-in (`identity/`), permissions (`authz/`), orgs, projects, API keys, apps, audit log | `identity`, `api` |
| `features/` | One folder per product module that is not API monitoring itself: `retention`, `github`, `extlinks`, `alerts`, `incidents`, `issues`, `perfissues`, `releases`, `replaystore`, `replayscrub` | per module |
| `migrations/` | Embedded Postgres and ClickHouse migrations, run by `apilens migrate` | `migrate` |
| `gen/` | Generated protobuf code (committed) | |
| `testutil/` | Test containers and seed data | tests |

Import rules (checked by `depguard` in `.golangci.yml`):

- `platform/` imports no product code.
- `ingest/` never imports the query role (`analytics/query`).
- Only `cmd/` imports `app/`.

Code that other Go modules may use goes in `pkg/apilens/`, never here: Go
does not let another module import `internal/`.

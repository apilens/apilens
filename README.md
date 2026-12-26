<p align="center">
  <img src="apps/ui/public/brand/eagle-light-128.png" width="64" height="64" alt="apiLens">
</p>

<h1 align="center">apiLens</h1>

<p align="center">
  <strong>Open-source API monitoring.</strong><br>
  See every request your APIs serve: traffic, errors, latency and who is calling.
</p>

<p align="center">
  <a href="https://docs.apilens.ai">Docs</a> ·
  <a href="https://docs.apilens.ai/getting-started/quickstart">Quickstart</a> ·
  <a href="#self-host">Self-host</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">MIT license</a>
</p>

<p align="center">
  <img src="apps/docs/public/images/traffic.png" alt="The Traffic page: requests, errors and p95 latency per endpoint" width="900">
</p>

## What you get

- **Traffic.** Requests, 4xx and 5xx rates, p95 latency and Apdex for every endpoint, found automatically from real traffic and grouped by route template (`/orders/{id}`).
- **Explore.** Every request, filterable by app, environment, status, consumer, latency, and fields inside headers and bodies. Open one to see its response, stack trace and trace.
- **Consumers.** Tell apiLens who is calling and filter everything by customer or API key.
- **Query API and MCP.** One query language behind the dashboard, an HTTP API and an MCP server, so scripts and AI agents can ask the same questions you do.
- **Privacy built in.** Sensitive headers are redacted by default, the SDK masks fields by name, and each project can set a server-side policy.
- **Your data, your servers.** MIT licensed. Self-host with Docker Compose or Helm, or send from any OpenTelemetry SDK.

## Quickstart

Add the SDK to your service. With FastAPI:

```sh
pip install "apilenss[fastapi]"
```

```python
import os

from fastapi import FastAPI
from apilens.fastapi import ApiLensMiddleware

app = FastAPI()
app.add_middleware(
    ApiLensMiddleware,
    api_key=os.environ["APILENS_API_KEY"],
    app_id="orders-api",
)
```

Requests show up on the Traffic page within a few seconds. The
[quickstart](https://docs.apilens.ai/getting-started/quickstart) walks through
creating a project and a key.

| Language | Frameworks | Package |
|---|---|---|
| Python | FastAPI, Django, Flask, Starlette, Litestar, BlackSheep | [`apilenss`](https://pypi.org/project/apilenss/) on PyPI (import `apilens`) |
| Node.js | Express, Fastify, NestJS, Koa, Hono | `apilens-js-sdk`, built from [`packages/sdk-typescript`](packages/sdk-typescript) |
| Java | Spring MVC, Spring WebFlux | `ai.apilens:apilens-java-sdk`, built from [`packages/sdk-java`](packages/sdk-java) |
| Anything else | Any OpenTelemetry SDK | Export traces to `http://<host>:8080/otlp` |

## Self-host

You need Docker with Compose v2.

```sh
git clone https://github.com/apilens/apilens.git
cd apilens/deploy/compose
cp .env.example .env
# Generate every secret:
for k in POSTGRES_PASSWORD CLICKHOUSE_PASSWORD VALKEY_PASSWORD SESSION_SECRET SPICEDB_PRESHARED_KEY; do
  sed -i.bak "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env
done
sed -i.bak "s|^APILENS_IDENTITY__KEY_ENCRYPTION_KEY=.*|APILENS_IDENTITY__KEY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env && rm .env.bak
docker compose up -d --wait
```

Open http://localhost:3000 and sign up. Email is off by default, so the
sign-in code is in `docker compose logs apilens`. Point your SDK at
`http://<host>:8080/v1`.

[deploy/README.md](deploy/README.md) covers email, upgrades, backups and the
Helm chart for Kubernetes.

## How it works

```
SDKs / OpenTelemetry ──► edge ──► batcher ──► ClickHouse          write path
Dashboard / API / MCP ──► query · api · identity ──► Postgres · SpiceDB · Valkey
```

apiLens is one Go binary. `-target=` picks the roles it runs: `all` for a
single container, or `edge`, `query`, `api` and `identity` as separate
deployments that scale on their own. Ingest never waits on the dashboard side.

| Part | Built with |
|---|---|
| Server | Go, one binary with role targets, OpenAPI 3.1 |
| Storage | ClickHouse for telemetry, Postgres for accounts and settings, Valkey for caching, SpiceDB for permissions |
| Dashboard | Next.js (`apps/ui`) |
| Ingest | apiLens SDK JSON and OTLP |
| Delivery | Multi-arch images on GHCR with SBOM, provenance and cosign signatures; Docker Compose; Helm |

[docs/architecture/overview.md](docs/architecture/overview.md) and the
[architecture decision records](docs/adr/README.md) explain the reasons behind
each choice.

## Repository

```
cmd/apilens/       the single binary
internal/          server code by layer (map in internal/README.md)
  platform/        config, server, databases, email
  ingest/          write path (edge role)
  analytics/       read path and query engine (query role)
  controlplane/    sign-in, permissions, orgs, projects, keys
  features/        product modules
pkg/apilens/       public Go API for extensions
apps/ui/           dashboard
apps/docs/         docs.apilens.ai
packages/          SDKs: Python, TypeScript, Java, browser
deploy/            Docker, Compose, Helm
api/ proto/        OpenAPI spec and event contracts
docs/              architecture, ADRs, benchmarks
test/ tools/       end-to-end tests, load generator
```

## Develop

You need Go, Node, pnpm, uv and Docker. [`mise.toml`](mise.toml) pins the
versions.

```sh
go -C tools install tool   # task, buf and golangci-lint into ./bin
export PATH="$PWD/bin:$PATH"
task bootstrap             # dependencies, dev databases, migrations, seed data
task dev                   # backend and dashboard with hot reload
```

| Command | What it does |
|---|---|
| `task test` | Go unit tests |
| `task test:integration` | Go tests against real Postgres, ClickHouse and Valkey |
| `task e2e:up && task test:e2e` | Black-box tests against the Compose stack |
| `task lint` | golangci-lint, govulncheck, buf, ESLint, tsc, ruff, pyright |
| `task gen` | Regenerate protobuf, sqlc and OpenAPI (committed; CI checks for drift) |

## Community

- **Contribute:** read [CONTRIBUTING.md](CONTRIBUTING.md). Commits follow
  Conventional Commits with a DCO sign-off.
- **Report a vulnerability** privately, as described in [SECURITY.md](SECURITY.md).
- **Governance:** [GOVERNANCE.md](GOVERNANCE.md) and [MAINTAINERS.md](MAINTAINERS.md).
- **Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

apiLens is [MIT licensed](LICENSE).

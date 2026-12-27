<p align="center">
  <img src="apps/ui/public/brand/eagle-light-128.png" width="64" height="64" alt="apiLens">
</p>

<h1 align="center">apiLens</h1>

<p align="center">
  <strong>Open-source API monitoring.</strong><br>
  Every request your APIs serve: errors, latency and who is calling.
</p>

<p align="center">
  <a href="https://docs.apilens.ai">Docs</a> ·
  <a href="https://docs.apilens.ai/getting-started/quickstart">Quickstart</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/docs/public/images/explore-dark.png">
    <img src="apps/docs/public/images/explore.png" alt="Explore: every request, with every filter open" width="900">
  </picture>
</p>

## Get started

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
    api_key=os.environ["APILENS_API_KEY"],  # project API key
    app_id="orders-api",                    # your service's name
    env="production",                       # environment (default "production")
)
```

SDKs for Python, Node.js and Java, plus any OpenTelemetry exporter.

## Self-host

One command installs and starts apiLens with Docker Compose:

```sh
curl -fsSL https://docs.apilens.ai/install.sh | sh
```

It asks for your email, builds or pulls the images and starts everything. When it finishes it
prints the dashboard URL (http://localhost:3000), a one-time sign-in link and an API key.
There is no account password: you sign in with an email code, a link or a passkey. The
database and service passwords it generated are in `apilens/deploy/compose/.env`.

- [Install guide](https://docs.apilens.ai/self-host/install): options, upgrades, your own domain
- [`deploy/install.sh`](deploy/install.sh): the script, to read before you run it
- [`deploy/README.md`](deploy/README.md): manual Docker Compose setup, every setting, Helm

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) to get set up, and
[SECURITY.md](SECURITY.md) to report a vulnerability.

## License

[MIT](LICENSE)

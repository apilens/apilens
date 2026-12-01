# Sandbox server (172.16.12.186)

The sandbox runs `main-sandbox` and follows it by itself: push to `main-sandbox` and, about a build
later, the server runs it.

```
push to main-sandbox
  └─ GitHub Actions "Sandbox images" (.github/workflows/sandbox-images.yml)
       builds apilens + web for linux/amd64, attaches them to the run
  └─ the server's watcher (apilens-sandbox-deploy.sh, every 30 s)
       sees the new commit, waits for its run, downloads the images,
       checks the commit out, runs migrations, recreates apilens + web,
       rolls back if they are not healthy within 3 minutes
```

The server builds nothing (it has little free memory and shared services) and needs no registry
login: `gh run download` with the `motadata` user's existing gh login reads the artifact.

## On the server

| What | Where |
|---|---|
| Checkout (compose runs from here) | `~/apilens-sandbox`, detached at the deployed commit |
| VM-only files, not in git | `~/apilens-sandbox/deploy/compose/{.env, compose.override.yaml, clickhouse-system-logs.xml}` |
| Commit running | `/var/lib/apilens-sandbox/deployed` |
| Commit skipped after a failure | `/var/lib/apilens-sandbox/failed` (cleared by the next good deploy) |
| Log | `journalctl -u apilens-sandbox-deploy -f` |
| Previous images | `ghcr.io/apilens/{apilens,web}:rollback` |

Dashboard http://172.16.12.186:3300, API and ingest http://172.16.12.186:8090.

## Install or update the watcher

```sh
sudo install -m 0755 ~/apilens-sandbox/deploy/sandbox/apilens-sandbox-deploy.sh /usr/local/bin/apilens-sandbox-deploy
sudo install -m 0644 ~/apilens-sandbox/deploy/sandbox/apilens-sandbox-deploy.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now apilens-sandbox-deploy
```

The watcher updates itself: when a deploy brings a new `apilens-sandbox-deploy.sh`, it installs
it and restarts. Only a change to the `.service` unit needs the `install` lines above again.

## Good to know

- Only `apilens` and `web` are recreated. A change to the datastores' compose services (Postgres,
  ClickHouse, SpiceDB, Valkey) is applied by hand: `cd ~/apilens-sandbox/deploy/compose && sudo docker compose up -d`.
- Migrations only go forward. A rollback restores the previous images, not the schema, so a
  migration must keep the previous release working (the repository's rule anyway).
- A migration that shortens a retention period is refused without `-confirm-retention-change`;
  that deploy fails and rolls back until it is run by hand.
- Pause: `sudo systemctl stop apilens-sandbox-deploy`. Redeploy the same commit: remove
  `/var/lib/apilens-sandbox/deployed` (or `failed`).

## Mira AI heartbeat sidecar

Mira's packaged binary bundles `apilenss 0.3.0`, which predates heartbeats, and Mira itself is
not changed for APILens. `mira-heartbeat.py` (systemd `mira-heartbeat`) beats for it from
outside: while the `motadata-mira ai` process runs and its port 8000 accepts a connection, it
sends a heartbeat for `mira-ai` every 30 s with the process's pid, uptime and CPU, memory,
threads and open files read from `/proc`. It reads the key, app and environment from Mira's
`/motadata/motadata/config/agentic-ai.json`, never sends Mira an HTTP request, and uses the
standard library only.

```sh
sudo install -m 0755 ~/apilens-sandbox/deploy/sandbox/mira-heartbeat.py /usr/local/bin/mira-heartbeat
sudo install -m 0644 ~/apilens-sandbox/deploy/sandbox/mira-heartbeat.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now mira-heartbeat
journalctl -u mira-heartbeat -f
```

Remove: `sudo systemctl disable --now mira-heartbeat`. While it beats, Mira's own request
batches record no extra instance (the edge skips data-based instances for an app and
environment with recent heartbeats).

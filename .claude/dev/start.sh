#!/usr/bin/env bash
# Starts the whole APILens dev stack with Agentation in one mprocs window.
# UI: http://localhost:3200 (sign-in code 211226). Quit with q.
set -euo pipefail
cd "$(dirname "$0")/../.."

export DOCKER_HOST="${DOCKER_HOST:-unix://${HOME}/.colima/default/docker.sock}"
if ! docker info >/dev/null 2>&1; then
  echo "Starting colima (default)..."
  colima start default
fi
# Datastores must be healthy before the backend migrates.
docker compose -f deploy/compose/compose.dev.yaml -f .claude/dev/ports.override.yaml up -d --wait

exec pnpm exec mprocs --config .claude/dev/mprocs.yaml

#!/usr/bin/env bash
# Keeps the sandbox server (172.16.12.186) on the latest main-sandbox.
#
# Every INTERVAL seconds it reads the head of main-sandbox. On a new commit it
# waits for that commit's "Sandbox images" run (.github/workflows/sandbox-images.yml),
# downloads its images with `gh run download` (the server builds nothing: it
# has too little memory), then:
#   1. checks the commit out in CHECKOUT (compose files, migrations);
#   2. keeps the running images as :rollback and tags the new ones :edge;
#   3. runs the migrations (`compose run --no-deps migrate`);
#   4. recreates apilens and web only (datastores are never touched);
#   5. waits for both to be healthy, else puts :rollback back.
# A commit whose build or deploy failed is skipped until a newer one arrives.
#
# Runs as root under systemd (apilens-sandbox-deploy.service); git and gh run
# as DEPLOY_USER, whose gh login (repo scope) reads the run artifacts.
#   journalctl -u apilens-sandbox-deploy -f      # what it does
#   cat /var/lib/apilens-sandbox/deployed        # the commit running
set -uo pipefail

REPO=${REPO:-apilens/apilens}
BRANCH=${BRANCH:-main-sandbox}
WORKFLOW=${WORKFLOW:-sandbox-images.yml}
DEPLOY_USER=${DEPLOY_USER:-motadata}
CHECKOUT=${CHECKOUT:-/home/$DEPLOY_USER/apilens-sandbox}
COMPOSE_DIR=${COMPOSE_DIR:-$CHECKOUT/deploy/compose}
STATE=${STATE:-/var/lib/apilens-sandbox}
INTERVAL=${INTERVAL:-30}
HEALTH_TIMEOUT=${HEALTH_TIMEOUT:-180}
WEB_URL=${WEB_URL:-http://localhost:3300/sign-in}
API_CONTAINER=${API_CONTAINER:-apilens-apilens-1}
KEEP_IMAGES=${KEEP_IMAGES:-3}

mkdir -p "$STATE"

log() { echo "$(date -u +%FT%TZ) $*"; }
# Logs a message only when it differs from the last one, so a 30 s loop that
# keeps waiting says so once.
note() {
  if [ "$*" != "$(cat "$STATE/last" 2>/dev/null)" ]; then
    log "$*"
    echo "$*" > "$STATE/last"
  fi
}
as_user() { runuser -u "$DEPLOY_USER" -- env HOME="/home/$DEPLOY_USER" "$@"; }
compose() { (cd "$COMPOSE_DIR" && docker compose "$@"); }
deployed() { cat "$STATE/deployed" 2>/dev/null; }
failed() { cat "$STATE/failed" 2>/dev/null; }

remote_sha() { as_user git ls-remote "https://github.com/$REPO.git" "refs/heads/$BRANCH" 2>/dev/null | cut -f1; }

# "<run id> <status> <conclusion>" of the newest Sandbox images run on sha.
run_for() {
  as_user gh run list -R "$REPO" --workflow "$WORKFLOW" --branch "$BRANCH" -L 30 \
    --json databaseId,headSha,status,conclusion \
    --jq ".[] | select(.headSha == \"$1\") | \"\(.databaseId) \(.status) \(.conclusion)\"" 2>/dev/null | head -1
}

healthy() {
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$API_CONTAINER" 2>/dev/null)" = healthy ] &&
    [ "$(curl -s -o /dev/null -w '%{http_code}' "$WEB_URL")" = 200 ]
}

wait_healthy() {
  local end=$((SECONDS + HEALTH_TIMEOUT))
  while [ $SECONDS -lt $end ]; do
    healthy && return 0
    sleep 5
  done
  return 1
}

rollback() {
  log "rolling back to the previous images"
  docker tag ghcr.io/apilens/apilens:rollback ghcr.io/apilens/apilens:edge &&
    docker tag ghcr.io/apilens/web:rollback ghcr.io/apilens/web:edge &&
    compose up -d --no-deps apilens web
  wait_healthy && log "rollback healthy" || log "ROLLBACK NOT HEALTHY: check the server"
}

fail() {
  log "deploy of $1 failed: $2"
  echo "$1" > "$STATE/failed"
  return 1
}

# Keeps the newest KEEP_IMAGES sandbox-* images of each repository.
prune() {
  local repo
  for repo in ghcr.io/apilens/apilens ghcr.io/apilens/web; do
    docker images "$repo" --format '{{.Tag}} {{.CreatedAt}}' | grep '^sandbox-' | sort -r -k2,3 |
      tail -n +$((KEEP_IMAGES + 1)) | while read -r tag _; do docker rmi "$repo:$tag" >/dev/null 2>&1; done
  done
  docker image prune -f >/dev/null 2>&1
}

deploy() {
  local sha=$1 short=${1:0:7} id status conclusion dl
  read -r id status conclusion <<<"$(run_for "$sha")"
  if [ -z "${id:-}" ]; then
    note "main-sandbox at $short: waiting for its Sandbox images run to start"
    return 0
  fi
  if [ "$status" != completed ]; then
    note "main-sandbox at $short: waiting for run $id ($status)"
    return 0
  fi
  if [ "$conclusion" != success ]; then
    fail "$sha" "Sandbox images run $id ended $conclusion"
    return 1
  fi

  log "deploying $short (run $id)"
  dl="$STATE/dl"
  rm -rf "$dl" && mkdir -p "$dl" && chown "$DEPLOY_USER" "$dl"
  as_user gh run download "$id" -R "$REPO" -n sandbox-images -D "$dl" || { note "download of run $id failed, retrying"; return 0; }
  [ "$(cat "$dl/COMMIT" 2>/dev/null)" = "$sha" ] || { fail "$sha" "artifact is not for this commit"; return 1; }
  gunzip -c "$dl/apilens.tar.gz" | docker load >/dev/null && gunzip -c "$dl/web.tar.gz" | docker load >/dev/null ||
    { fail "$sha" "docker load failed"; return 1; }
  rm -rf "$dl"

  as_user git -C "$CHECKOUT" fetch -q origin "$BRANCH" && as_user git -C "$CHECKOUT" checkout -q --detach "$sha" ||
    { fail "$sha" "checkout failed"; return 1; }

  docker tag ghcr.io/apilens/apilens:edge ghcr.io/apilens/apilens:rollback &&
    docker tag ghcr.io/apilens/web:edge ghcr.io/apilens/web:rollback &&
    docker tag "ghcr.io/apilens/apilens:sandbox-$short" ghcr.io/apilens/apilens:edge &&
    docker tag "ghcr.io/apilens/web:sandbox-$short" ghcr.io/apilens/web:edge ||
    { fail "$sha" "tagging failed"; return 1; }

  if ! compose run --rm --no-deps migrate; then
    rollback
    fail "$sha" "migrations failed (already-applied ones stay)"
    return 1
  fi
  compose up -d --no-deps apilens web || { rollback; fail "$sha" "compose up failed"; return 1; }
  if ! wait_healthy; then
    rollback
    fail "$sha" "not healthy within ${HEALTH_TIMEOUT}s"
    return 1
  fi
  echo "$sha" > "$STATE/deployed"
  rm -f "$STATE/failed"
  prune
  note "deployed $short: healthy"
}

note "watching $REPO $BRANCH every ${INTERVAL}s (running $(deployed | cut -c1-7))"
while true; do
  sha=$(remote_sha)
  if [ -z "$sha" ]; then
    note "could not read the head of $BRANCH"
  elif [ "$sha" = "$(deployed)" ]; then
    note "up to date at ${sha:0:7}"
  elif [ "$sha" != "$(failed)" ]; then
    (
      flock -n 9 || exit 0
      deploy "$sha"
    ) 9>"$STATE/lock"
  fi
  sleep "$INTERVAL"
done

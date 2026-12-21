#!/usr/bin/env bash
# Records a release in APILens: POST /v1/releases with the commits since the
# previous release, read from `git log`. Needs git, curl and python3 (for JSON).
#
# Inputs come from the environment (action.yml maps them):
#   INPUT_API_KEY      required, ingest API key (sent as X-API-Key)
#   INPUT_APP_ID       app the release belongs to; empty = project default app
#   INPUT_VERSION      release version; default $GITHUB_SHA, then HEAD
#   INPUT_ENVIRONMENT  when set, the release also records a deploy
#   INPUT_URL          link for the release; default the commit page on GitHub
#   INPUT_INGEST_URL   default https://ingest.apilens.ai
#   INPUT_COMMITS      auto (default) | skip
#   INPUT_DEPLOYED_AT  RFC 3339 deploy time; default now (server side)
set -euo pipefail

MAX_COMMITS=1000         # commits per release (ADR 0026)
MAX_FILES=500            # files per commit (ADR 0026)
FALLBACK_COMMITS=20      # sent when there is no usable previous release

log() { printf '%s\n' "$*" >&2; }
warn() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::warning title=APILens release::%s\n' "$*" >&2
  else
    printf 'warning: %s\n' "$*" >&2
  fi
}
fail() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::error title=APILens release::%s\n' "$*" >&2
  else
    printf 'error: %s\n' "$*" >&2
  fi
  exit 1
}
output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  fi
}

command -v git >/dev/null || fail "git is required"
command -v curl >/dev/null || fail "curl is required"
command -v python3 >/dev/null || fail "python3 is required"

api_key="${INPUT_API_KEY:-}"
[ -n "$api_key" ] || fail "api-key is required"
app_id="${INPUT_APP_ID:-}"
environment="${INPUT_ENVIRONMENT:-}"
commits_mode="${INPUT_COMMITS:-auto}"
deployed_at="${INPUT_DEPLOYED_AT:-}"
case "$commits_mode" in
  auto | skip) ;;
  *) fail "commits must be auto or skip, got '$commits_mode'" ;;
esac

# Accept the SDK-style base URL (…/v1) too.
ingest_url="${INPUT_INGEST_URL:-https://ingest.apilens.ai}"
ingest_url="${ingest_url%/}"
ingest_url="${ingest_url%/v1}"

in_repo=false
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  in_repo=true
fi

head_sha=""
if $in_repo; then
  head_sha="$(git rev-parse HEAD 2>/dev/null || true)"
fi
[ -n "$head_sha" ] || head_sha="${GITHUB_SHA:-}"

version="${INPUT_VERSION:-}"
[ -n "$version" ] || version="${GITHUB_SHA:-}"
[ -n "$version" ] || version="$head_sha"
[ -n "$version" ] || fail "no version: set the version input or run inside a git checkout"

url="${INPUT_URL:-}"
if [ -z "$url" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && [ -n "$head_sha" ]; then
  url="${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/commit/${head_sha}"
fi

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

# urlencode VALUE
urlencode() {
  python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
}

previous=""
commit_count=0
gitlog="$workdir/gitlog"
: >"$gitlog"

if [ "$commits_mode" = auto ]; then
  if ! $in_repo; then
    warn "not inside a git checkout; sending the release without commits (add actions/checkout first)"
    commits_mode=skip
  fi
fi

if [ "$commits_mode" = auto ]; then
  if [ "$(git rev-parse --is-shallow-repository 2>/dev/null || echo false)" = true ]; then
    warn "shallow clone: commits since the previous release may be missing. Set fetch-depth: 0 on actions/checkout."
  fi

  # Where the range starts: the head commit of the newest release.
  query="app_id=$(urlencode "$app_id")"
  if [ -n "$environment" ]; then
    query="$query&environment=$(urlencode "$environment")"
  fi
  status="$(curl -sS --retry 2 --max-time 30 -o "$workdir/latest.json" -w '%{http_code}' \
    -H "X-API-Key: $api_key" -H "Accept: application/json" \
    "$ingest_url/v1/releases/latest?$query" || echo 000)"
  case "$status" in
    200)
      previous="$(python3 - "$workdir/latest.json" <<'PY' || true
import json, sys
try:
    body = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
if isinstance(body, dict) and isinstance(body.get("release"), dict):
    body = body["release"]
if isinstance(body, dict):
    for key in ("commit", "head_commit"):
        if isinstance(body.get(key), str) and body[key].strip():
            print(body[key].strip())
            break
PY
)"
      ;;
    404 | 204) ;;
    *) warn "could not read the previous release (HTTP $status); sending the last $FALLBACK_COMMITS commits" ;;
  esac

  range_args=(--max-count="$FALLBACK_COMMITS" HEAD)
  if [ -n "$previous" ]; then
    if [ "$previous" = "$head_sha" ]; then
      log "HEAD is already the head of the previous release; no new commits"
      range_args=()
    elif git cat-file -e "${previous}^{commit}" 2>/dev/null &&
      git merge-base --is-ancestor "$previous" HEAD 2>/dev/null; then
      range_args=(--max-count="$MAX_COMMITS" "$previous..HEAD")
    else
      warn "previous release commit $previous is not in this checkout's history; sending the last $FALLBACK_COMMITS commits"
      previous=""
    fi
  fi

  if [ "${#range_args[@]}" -gt 0 ]; then
    git -c core.quotePath=false log --no-color -M --name-status \
      --format='%x1e%H%x1f%an%x1f%ae%x1f%cI%x1f%s' "${range_args[@]}" >"$gitlog"
  fi
fi

payload="$workdir/payload.json"
APP_ID="$app_id" VERSION="$version" ENVIRONMENT="$environment" HEAD_SHA="$head_sha" \
  PREVIOUS="$previous" URL="$url" DEPLOYED_AT="$deployed_at" COMMITS_MODE="$commits_mode" \
  REPOSITORY="${GITHUB_REPOSITORY:-}" MAX_FILES="$MAX_FILES" MAX_COMMITS="$MAX_COMMITS" \
  python3 - "$gitlog" "$payload" <<'PY'
import json, os, sys

gitlog_path, out_path = sys.argv[1], sys.argv[2]
env = os.environ
max_files = int(env["MAX_FILES"])
max_commits = int(env["MAX_COMMITS"])
repository = env.get("REPOSITORY", "")

# git name-status letters to the ADR's A|M|D|R.
CHANGE = {"A": "A", "C": "A", "M": "M", "T": "M", "D": "D", "R": "R"}

commits = []
raw = open(gitlog_path, encoding="utf-8", errors="replace").read()
for chunk in raw.split("\x1e"):
    if not chunk.strip():
        continue
    header, _, rest = chunk.partition("\n")
    parts = header.split("\x1f")
    if len(parts) < 5:
        continue
    sha, name, email, date, subject = parts[0], parts[1], parts[2], parts[3], "\x1f".join(parts[4:])
    files = []
    for line in rest.splitlines():
        if not line.strip():
            continue
        cols = line.split("\t")
        change = CHANGE.get(cols[0][:1])
        if change is None or len(cols) < 2:
            continue
        files.append({"path": cols[-1], "change": change})  # renames: the new path
        if len(files) >= max_files:
            break
    commit = {
        "sha": sha,
        "message": subject,
        "author_name": name,
        "author_email": email,
        "committed_at": date,
        "files": files,
    }
    if repository:
        commit["repository"] = repository
    commits.append(commit)
    if len(commits) >= max_commits:
        break

body = {"app_id": env.get("APP_ID", ""), "version": env["VERSION"]}
for key, name in (
    ("environment", "ENVIRONMENT"),
    ("commit", "HEAD_SHA"),
    ("previous_commit", "PREVIOUS"),
    ("url", "URL"),
    ("deployed_at", "DEPLOYED_AT"),
):
    if env.get(name):
        body[key] = env[name]
if env.get("COMMITS_MODE") == "auto":
    body["commits"] = commits

with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(body, fh)
PY
commit_count="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("commits", [])))' "$payload")"

status="$(curl -sS --retry 2 --max-time 60 -o "$workdir/response" -w '%{http_code}' \
  -X POST -H "X-API-Key: $api_key" -H "Content-Type: application/json" \
  --data-binary "@$payload" "$ingest_url/v1/releases" || echo 000)"
case "$status" in
  2??) ;;
  *)
    log "$(head -c 2000 "$workdir/response" 2>/dev/null || true)"
    fail "POST /v1/releases failed (HTTP $status)"
    ;;
esac

summary="release $version"
[ -n "$app_id" ] && summary="$summary of $app_id"
[ -n "$environment" ] && summary="$summary deployed to $environment"
log "APILens: recorded $summary with $commit_count commit(s)"
output version "$version"
output commit-count "$commit_count"

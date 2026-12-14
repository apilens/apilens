#!/usr/bin/env bash
# Runs release.sh against a temporary git repository and a fake ingest server.
# Needs git, curl and python3. Usage: packages/action-release/test/release_test.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
script="$here/../release.sh"
tmp="$(mktemp -d)"
state="$tmp/state"
mkdir -p "$state"
server_pid=""
cleanup() {
  if [ -n "$server_pid" ]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

python3 "$here/fake_ingest.py" "$state" &
server_pid=$!
for _ in $(seq 1 50); do
  [ -f "$state/port" ] && break
  sleep 0.1
done
[ -f "$state/port" ] || { echo "fake ingest did not start" >&2; exit 1; }
ingest="http://127.0.0.1:$(cat "$state/port")"

passed=0
failed=0
current=""

# check DESCRIPTION PYTHON_EXPR — EXPR sees `reqs` (all requests of this case),
# `post` (body of the last POST, or None) and `get` (the last GET, or None).
check() {
  local desc="$1" expr="$2"
  if python3 - "$state/requests.jsonl" "$expr" <<'PY'; then
import json, sys
path, expr = sys.argv[1], sys.argv[2]
try:
    reqs = [json.loads(line) for line in open(path)]
except FileNotFoundError:
    reqs = []
posts = [r for r in reqs if r["method"] == "POST"]
gets = [r for r in reqs if r["method"] == "GET"]
post = posts[-1]["body"] if posts else None
get = gets[-1] if gets else None
sys.exit(0 if eval(expr) else 1)
PY
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    echo "FAIL [$current] $desc" >&2
    echo "  requests: $(cat "$state/requests.jsonl" 2>/dev/null)" >&2
  fi
}

expect() {
  local desc="$1"
  shift
  if "$@"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1))
    echo "FAIL [$current] $desc" >&2
  fi
}

# start NAME — resets the fake server's state for a new case.
start() {
  current="$1"
  rm -f "$state/requests.jsonl" "$state/latest" "$state/latest_status" "$state/post_status"
}

# run [VAR=value ...] — runs release.sh in $repo; stderr goes to $tmp/stderr.
run() {
  (
    cd "$repo"
    env -i PATH="$PATH" HOME="$HOME" INPUT_API_KEY=apl_test_key INPUT_INGEST_URL="$ingest" \
      INPUT_VERSION=1.0.0 "$@" bash "$script"
  ) 2>"$tmp/stderr"
}

commit() { # commit MESSAGE
  git -C "$repo" add -A
  GIT_COMMITTER_DATE="2026-12-01T10:00:00Z" GIT_AUTHOR_DATE="2026-12-01T10:00:00Z" \
    git -C "$repo" -c user.name="Ada Lovelace" -c user.email=ada@example.com -c commit.gpgsign=false \
    commit -q -m "$1"
}

# ── A repository with 25 commits and every kind of file change ─────────────
repo="$tmp/repo"
git -c init.defaultBranch=main init -q "$repo"
for i in $(seq 1 22); do
  echo "$i" >"$repo/file$i.txt"
  commit "add file $i"
done
base="$(git -C "$repo" rev-parse HEAD)"
echo changed >>"$repo/file1.txt"
echo new >"$repo/added.txt"
commit "modify and add"
git -C "$repo" rm -q file2.txt
commit "delete file 2"
git -C "$repo" mv file3.txt renamed.txt
commit "rename file 3"
head="$(git -C "$repo" rev-parse HEAD)"

# ── 1. No previous release: the last 20 commits ─────────────────────────────
start "no previous release"
run INPUT_APP_ID=orders-api
check "asked for the latest release of the app" \
  'get["path"] == "/v1/releases/latest" and get["query"] == {"app_id": "orders-api"}'
check "sends X-API-Key on both calls" 'all(r["api_key"] == "apl_test_key" for r in reqs)'
check "posts JSON" 'posts[-1]["content_type"] == "application/json"'
check "release fields" \
  "post['app_id'] == 'orders-api' and post['version'] == '1.0.0' and post['commit'] == '$head'"
check "no previous_commit, environment or deployed_at" \
  '"previous_commit" not in post and "environment" not in post and "deployed_at" not in post'
check "last 20 commits, newest first" \
  "len(post['commits']) == 20 and post['commits'][0]['sha'] == '$head'"
check "commit fields" \
  'post["commits"][0]["message"] == "rename file 3" and post["commits"][0]["author_name"] == "Ada Lovelace" and post["commits"][0]["author_email"] == "ada@example.com" and post["commits"][0]["committed_at"].startswith("2026-12-01T10:00:00")'
check "rename is R with the new path" 'post["commits"][0]["files"] == [{"path": "renamed.txt", "change": "R"}]'
check "delete is D" 'post["commits"][1]["files"] == [{"path": "file2.txt", "change": "D"}]'
check "add and modify" \
  'sorted((f["path"], f["change"]) for f in post["commits"][2]["files"]) == [("added.txt", "A"), ("file1.txt", "M")]'
check "no repository outside GitHub Actions" '"repository" not in post["commits"][0]'

# ── 2. Previous release reachable: only the commits since it ────────────────
start "previous release in history"
echo "{\"version\": \"0.9.0\", \"commit\": \"$base\"}" >"$state/latest"
echo 200 >"$state/latest_status"
run INPUT_APP_ID=orders-api INPUT_ENVIRONMENT=production INPUT_DEPLOYED_AT=2026-12-14T09:00:00Z
check "environment in the latest query" \
  'get["query"] == {"app_id": "orders-api", "environment": "production"}'
check "three commits since the previous head" \
  "[c['message'] for c in post['commits']] == ['rename file 3', 'delete file 2', 'modify and add']"
check "previous_commit, environment and deployed_at" \
  "post['previous_commit'] == '$base' and post['environment'] == 'production' and post['deployed_at'] == '2026-12-14T09:00:00Z'"

# ── 3. A nested {release: {commit}} answer is understood too ───────────────
start "nested latest answer"
echo "{\"release\": {\"commit\": \"$base\"}}" >"$state/latest"
echo 200 >"$state/latest_status"
run
check "range from the nested commit" "len(post['commits']) == 3 and post['previous_commit'] == '$base'"
check "empty app_id means the default app" 'post["app_id"] == "" and get["query"] == {"app_id": ""}'

# ── 4. Previous head not in this history: fall back, warn ───────────────────
start "previous release unknown"
echo '{"commit": "0123456789abcdef0123456789abcdef01234567"}' >"$state/latest"
echo 200 >"$state/latest_status"
run
check "falls back to 20 commits" 'len(post["commits"]) == 20 and "previous_commit" not in post'
expect "warns about the missing commit" grep -q "not in this checkout's history" "$tmp/stderr"

# ── 5. HEAD is already the previous head ────────────────────────────────────
start "nothing new"
echo "{\"commit\": \"$head\"}" >"$state/latest"
echo 200 >"$state/latest_status"
run
check "sends an empty commit list" 'post["commits"] == []'

# ── 6. commits: skip ────────────────────────────────────────────────────────
start "commits skip"
run INPUT_COMMITS=skip INPUT_URL=https://example.com/r/1
check "no latest lookup" 'get is None'
check "no commits field, url kept" '"commits" not in post and post["url"] == "https://example.com/r/1"'

# ── 7. GitHub Actions defaults: version, url, repository, outputs ───────────
start "github defaults"
out="$tmp/github_output"
: >"$out"
(
  cd "$repo"
  env -i PATH="$PATH" HOME="$HOME" INPUT_API_KEY=k INPUT_INGEST_URL="$ingest/v1/" \
    GITHUB_ACTIONS=true GITHUB_SHA="$head" GITHUB_REPOSITORY=acme/orders \
    GITHUB_SERVER_URL=https://github.com GITHUB_OUTPUT="$out" bash "$script"
) 2>"$tmp/stderr"
check "ingest URL with /v1/ is normalised" 'all(r["path"].startswith("/v1/releases") for r in reqs)'
check "version defaults to GITHUB_SHA" "post['version'] == '$head'"
check "url defaults to the commit page" "post['url'] == 'https://github.com/acme/orders/commit/$head'"
check "commits carry the repository" 'all(c["repository"] == "acme/orders" for c in post["commits"])'
expect "writes the version output" grep -qx "version=$head" "$out"
expect "writes the commit-count output" grep -qx "commit-count=20" "$out"

# ── 8. A failed POST fails the step ─────────────────────────────────────────
start "post fails"
echo 500 >"$state/post_status"
if run; then
  failed=$((failed + 1))
  echo "FAIL [$current] exit status should be non-zero" >&2
else
  passed=$((passed + 1))
fi
expect "names the failure" grep -q "HTTP 500" "$tmp/stderr"

# ── 9. Missing api key ──────────────────────────────────────────────────────
start "missing api key"
if (cd "$repo" && env -i PATH="$PATH" INPUT_INGEST_URL="$ingest" bash "$script") 2>"$tmp/stderr"; then
  failed=$((failed + 1))
  echo "FAIL [$current] should fail without an api key" >&2
else
  passed=$((passed + 1))
fi
check "sends nothing" 'reqs == []'

# ── 10. Shallow clone: warn, still send ─────────────────────────────────────
start "shallow clone"
shallow="$tmp/shallow"
git clone -q --depth 1 "file://$repo" "$shallow"
(
  cd "$shallow"
  env -i PATH="$PATH" HOME="$HOME" INPUT_API_KEY=k INPUT_INGEST_URL="$ingest" bash "$script"
) 2>"$tmp/stderr"
expect "warns to set fetch-depth: 0" grep -q "fetch-depth: 0" "$tmp/stderr"
check "still sends the one commit it has" "len(post['commits']) == 1 and post['commits'][0]['sha'] == '$head'"

# ── 11. Files per commit are capped at 500 ──────────────────────────────────
start "file cap"
mkdir -p "$repo/many"
for i in $(seq 1 510); do echo "$i" >"$repo/many/f$i"; done
commit "many files"
run
check "500 files on the big commit" 'len(post["commits"][0]["files"]) == 500'

echo "release_test: $passed passed, $failed failed"
[ "$failed" -eq 0 ]

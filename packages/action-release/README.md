# APILens release action

Records a release in APILens from a GitHub Actions workflow, with the commits
it contains and, if you name an environment, a deploy.

You do not need this action for releases to show up. Every SDK stamps a
`release` on each request, and a release appears as soon as its first request
arrives. This action adds what the SDK cannot know: the commits in the
release, the files they changed, a link and the exact deploy time. APILens uses
the commits to point at the commit that most likely caused a new issue.

## Usage

```yaml
name: Deploy
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # full history, so every commit since the last release is found

      # ... build and deploy ...

      - uses: apilens/apilens/packages/action-release@main
        with:
          api-key: ${{ secrets.APILENS_API_KEY }}
          app-id: orders-api
          environment: production
```

Use the same `version` your SDK reports as its `release`. By default both are
the commit SHA: the action defaults to `$GITHUB_SHA`, and the SDKs read
`GITHUB_SHA` (and the matching variable on other platforms) when `release` is
not set. If you set `APILENS_RELEASE=1.4.0` on the service, pass
`version: 1.4.0` here.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `api-key` | required | APILens project API key. Keep it in a secret. |
| `app-id` | `""` | App the release belongs to: its UUID, slug or name. Empty means the project's default app. |
| `version` | `${{ github.sha }}` | Release version, at most 128 characters. |
| `environment` | `""` | Environment deployed to. When set, a deploy is recorded with the release. |
| `url` | commit page | Link shown on the release, for example a GitHub release or changelog. |
| `ingest-url` | `https://ingest.apilens.ai` | Ingest base URL. Set it for self-hosted APILens. A trailing `/v1` is accepted. |
| `commits` | `auto` | `auto` sends the commits since the previous release. `skip` sends none. |
| `deployed-at` | now | Deploy time, RFC 3339. Only used with `environment`. |

## Outputs

| Output | Meaning |
|---|---|
| `version` | The release version that was sent. |
| `commit-count` | How many commits were sent. |

## How the commits are chosen

1. The action asks `GET /v1/releases/latest?app_id=&environment=` for the head
   commit of the newest release of the app.
2. If that commit is in the checked-out history, it sends `git log
   <previous>..HEAD`: every commit since the previous release.
3. If there is no previous release, or its commit is not in the history, it
   sends the last 20 commits.

For each commit it sends the SHA, the subject line, the author's name and
email, the commit time and the changed files with their change type (`A`
added, `M` modified, `D` deleted, `R` renamed). It sends at most 1000 commits
and 500 files per commit.

A shallow clone (the `actions/checkout` default) holds one commit, so the
range is usually incomplete. The action warns about it and still records the
release. Set `fetch-depth: 0` to send the full range.

The action fails the step if `POST /v1/releases` is refused. A failed lookup of
the previous release only produces a warning.

## Without GitHub Actions

`release.sh` runs anywhere with `bash`, `git`, `curl` and `python3`. Pass the
inputs as environment variables:

```bash
INPUT_API_KEY=$APILENS_API_KEY INPUT_APP_ID=orders-api INPUT_VERSION=1.4.0 \
INPUT_ENVIRONMENT=production ./packages/action-release/release.sh
```

Or call the API directly. See the Releases page in the APILens docs.

## Development

```bash
packages/action-release/test/release_test.sh
```

The test builds a temporary git repository, starts a fake ingest server
(`test/fake_ingest.py`) and checks the requests the script makes.

"""Release and commit auto-detection from the environment.

Every record carries the release and commit that produced it, so a release
appears in APILens as soon as its first request arrives. When ``release`` /
``commit`` are not configured they are read from the environment: the
``APILENS_*`` overrides first, then the commit SHA that CI and hosting
platforms set on their own. The same lists, in the same order, are used by
the TypeScript and Java SDKs (see the README table).
"""

from __future__ import annotations

import os
from collections.abc import Mapping

# First non-empty wins. APILENS_COMMIT is the explicit override; the rest are
# the commit SHA as each CI / platform names it.
COMMIT_ENV_VARS: tuple[str, ...] = (
    "APILENS_COMMIT",
    "GIT_COMMIT",  # Jenkins and generic
    "SOURCE_VERSION",  # Heroku buildpacks, AWS CodeBuild
    "RENDER_GIT_COMMIT",  # Render
    "VERCEL_GIT_COMMIT_SHA",  # Vercel
    "HEROKU_BUILD_COMMIT",  # Heroku
    "HEROKU_SLUG_COMMIT",  # Heroku (dyno metadata)
    "GITHUB_SHA",  # GitHub Actions
    "RAILWAY_GIT_COMMIT_SHA",  # Railway
    "CODEBUILD_RESOLVED_SOURCE_VERSION",  # AWS CodeBuild
    "CIRCLE_SHA1",  # CircleCI
    "CI_COMMIT_SHA",  # GitLab CI
    "BITBUCKET_COMMIT",  # Bitbucket Pipelines
    "COMMIT_REF",  # Netlify
)

# Deploy identifiers some platforms set without a commit SHA. Only used for
# the release, and only when no commit is found.
DEPLOY_ID_ENV_VARS: tuple[str, ...] = (
    "GAE_DEPLOYMENT_ID",  # Google App Engine
    "K_REVISION",  # Cloud Run, Knative
    "FLY_IMAGE_REF",  # Fly.io
)

# The release falls back to the commit, then to a platform deploy id.
RELEASE_ENV_VARS: tuple[str, ...] = ("APILENS_RELEASE", *COMMIT_ENV_VARS, *DEPLOY_ID_ENV_VARS)


def _first(names: tuple[str, ...], env: Mapping[str, str] | None) -> str:
    source = os.environ if env is None else env
    for name in names:
        value = (source.get(name) or "").strip()
        if value:
            return value
    return ""


def detect_release(env: Mapping[str, str] | None = None) -> str:
    return _first(RELEASE_ENV_VARS, env)


def detect_commit(env: Mapping[str, str] | None = None) -> str:
    return _first(COMMIT_ENV_VARS, env)

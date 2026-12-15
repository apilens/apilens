"""Release / commit auto-detection from CI and platform environment variables."""

import pytest

from apilens.client import ApiLensConfig
from apilens.client._release import (
    COMMIT_ENV_VARS,
    DEPLOY_ID_ENV_VARS,
    RELEASE_ENV_VARS,
    detect_commit,
    detect_release,
)

# The shared table, in order. The TypeScript and Java SDKs assert the same list.
EXPECTED_COMMIT_ORDER = (
    "APILENS_COMMIT",
    "GIT_COMMIT",
    "SOURCE_VERSION",
    "RENDER_GIT_COMMIT",
    "VERCEL_GIT_COMMIT_SHA",
    "HEROKU_BUILD_COMMIT",
    "HEROKU_SLUG_COMMIT",
    "GITHUB_SHA",
    "RAILWAY_GIT_COMMIT_SHA",
    "CODEBUILD_RESOLVED_SOURCE_VERSION",
    "CIRCLE_SHA1",
    "CI_COMMIT_SHA",
    "BITBUCKET_COMMIT",
    "COMMIT_REF",
)


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for name in RELEASE_ENV_VARS:
        monkeypatch.delenv(name, raising=False)


def test_lists_match_the_shared_table():
    assert COMMIT_ENV_VARS == EXPECTED_COMMIT_ORDER
    assert DEPLOY_ID_ENV_VARS == ("GAE_DEPLOYMENT_ID", "K_REVISION", "FLY_IMAGE_REF")
    assert RELEASE_ENV_VARS == ("APILENS_RELEASE", *EXPECTED_COMMIT_ORDER, *DEPLOY_ID_ENV_VARS)


@pytest.mark.parametrize("name", COMMIT_ENV_VARS)
def test_each_commit_var_is_read(name):
    assert detect_commit({name: f" sha-{name} "}) == f"sha-{name}"
    # With no APILENS_RELEASE the release is the commit.
    assert detect_release({name: f"sha-{name}"}) == f"sha-{name}"


def test_earlier_vars_win():
    env = {}
    for name in reversed(COMMIT_ENV_VARS):
        env[name] = name.lower()
        assert detect_commit(env) == name.lower()
    env["APILENS_RELEASE"] = "v2"
    assert detect_release(env) == "v2"
    assert detect_commit(env) == "apilens_commit"


@pytest.mark.parametrize("name", DEPLOY_ID_ENV_VARS)
def test_deploy_ids_are_a_release_fallback_only(name):
    assert detect_release({name: "rev-7"}) == "rev-7"
    assert detect_commit({name: "rev-7"}) == ""
    # A SHA wins over a deploy id.
    assert detect_release({name: "rev-7", "GITHUB_SHA": "abc"}) == "abc"


def test_blank_values_are_skipped():
    assert detect_release({}) == ""
    assert detect_commit({}) == ""
    assert detect_commit({"APILENS_COMMIT": "  ", "CIRCLE_SHA1": "c1"}) == "c1"
    assert detect_release({"APILENS_RELEASE": "", "K_REVISION": "r"}) == "r"


def test_reads_os_environ_by_default(monkeypatch):
    monkeypatch.setenv("GITHUB_SHA", "deadbeef")
    assert detect_release() == "deadbeef"
    assert detect_commit() == "deadbeef"


def test_config_detects_and_explicit_wins(monkeypatch):
    monkeypatch.setenv("VERCEL_GIT_COMMIT_SHA", "v1sha")
    config = ApiLensConfig(api_key="k")
    assert (config.release, config.commit) == ("v1sha", "v1sha")

    monkeypatch.setenv("APILENS_RELEASE", "2026.12.14")
    config = ApiLensConfig(api_key="k")
    assert (config.release, config.commit) == ("2026.12.14", "v1sha")

    config = ApiLensConfig(api_key="k", release="cfg", commit="c0ffee")
    assert (config.release, config.commit) == ("cfg", "c0ffee")

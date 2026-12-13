"""The cross-SDK dependency summary fixture (ADR 0012).

``deps_request_fixture.json`` holds the dependency calls of one request and
the ``deps`` every SDK must send for them. The canonical copy is
``test/fixtures/traces/deps_request_fixture.json``; its README defines the
order of the groups.
"""

import json
from pathlib import Path

import pytest

from apilens.client.deps import DepSummary

FIXTURE = Path(__file__).parent / "data" / "deps_request_fixture.json"
CANONICAL = Path(__file__).parents[3] / "test" / "fixtures" / "traces" / "deps_request_fixture.json"

CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


def test_fixture_is_the_canonical_one():
    if not CANONICAL.exists():
        pytest.skip("not in the monorepo")
    assert FIXTURE.read_bytes() == CANONICAL.read_bytes()


def test_fixture_has_the_cases():
    assert len(CASES) >= 3
    assert any(len(case["deps"]) < len({(c["kind"], c["system"], c["target"], c["operation"]) for c in case["calls"]}) for case in CASES)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_summary_is_the_expected_one(case):
    summary = DepSummary()
    for call in case["calls"]:
        summary.add(call["kind"], call["system"], call["target"], call["operation"], call["duration_ms"], call["error"])
    assert summary.to_wire() == case["deps"]

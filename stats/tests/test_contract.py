"""The shared envelope cases (fixtures/events/envelopes.json): the Python reader reads and rejects the same ones as the
Node reader (src/events/envelope.test.ts)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from stats.projection import parse

CASES = json.loads((Path(__file__).parents[2] / "fixtures/events/envelopes.json").read_text())


@pytest.mark.parametrize("name", list(CASES["readable"]))
def test_a_shared_readable_envelope_parses(name):
    assert parse(CASES["readable"][name]) is not None


@pytest.mark.parametrize("name", list(CASES["rejected"]))
def test_a_shared_rejected_envelope_is_rejected(name):
    assert parse(CASES["rejected"][name]) is None

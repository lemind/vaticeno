"""An envelope the reader cannot read is rejected, never a crash: a crash re-reads the same message forever."""

from __future__ import annotations

import pytest

from stats.projection import parse

JUDGED = {
    "id": "7f1c0d2e-1111-4111-8111-111111111111", "claimId": "7f1c0d2e-2222-4222-8222-222222222222", "seq": 1,
    "type": "claim.judged", "schemaVersion": 1, "origin": "db", "occurredAt": None,
    "observedAt": "2026-12-01T00:00:00Z", "facts": {"authorXUserId": "1", "outcome": "hit"},
}


def test_a_readable_envelope_parses():
    assert parse(JUDGED) is not None


@pytest.mark.parametrize("change", [
    {"id": 123},
    {"facts": {"authorXUserId": "1", "outcome": ["hit"]}},
    {"type": "claim.corrected", "facts": {"authorXUserId": "1", "from": {"a": 1}, "to": "miss"}},
])
def test_a_malformed_envelope_is_rejected(change):
    assert parse(JUDGED | change) is None

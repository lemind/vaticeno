"""The stub stands in for X during load runs (spec 012 T1241): it must refuse to run anywhere else."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from load.stub.app import Stub, app, instance, refuse_outside_cluster


def test_refused_outside_the_cluster():
    with pytest.raises(SystemExit):
        refuse_outside_cluster({})
    refuse_outside_cluster({"KUBERNETES_SERVICE_HOST": "10.43.0.1"})
    refuse_outside_cluster({"STUB_LOCAL": "1"})


def test_injected_mentions_come_due_at_the_rate_newest_first_after_since_id():
    fresh = Stub()
    fresh.inject(3, rate=1, now=100.0)
    assert len(fresh.due_mentions(None, 100.5, 100)[0]) == 1
    due, more = fresh.due_mentions(None, 103.0, 100)
    assert [int(m["id"]) for m in due] == sorted((int(m["id"]) for m in due), reverse=True)
    assert len(due) == 3 and not more
    assert fresh.due_mentions(due[0]["id"], 103.0, 100) == ([], False)


def test_overlapping_bursts_never_fall_below_the_cursor():
    fresh = Stub()
    fresh.inject(10, rate=1, now=0.0)
    fresh.inject(10, rate=100, now=2.0)
    seen: set[str] = set()
    cursor = None
    for now in (2.5, 5.0, 20.0):
        page, _ = fresh.due_mentions(cursor, now, 100)
        seen |= {m["id"] for m in page}
        cursor = page[0]["id"] if page else cursor
    assert len(seen) == 20


def test_pages_hand_over_every_mention_once():
    fresh = Stub()
    fresh.inject(5, rate=1000, now=0.0)
    first, more = fresh.due_mentions(None, 1.0, 2)
    second, _ = fresh.due_mentions(None, 1.0, 2, before_id=first[-1]["id"])
    third, last = fresh.due_mentions(None, 1.0, 2, before_id=second[-1]["id"])
    assert more and not last
    assert len({m["id"] for m in first + second + third}) == 5


def test_poll_post_and_count_replies_per_mention():
    client = TestClient(app)
    before = client.get("/stats").json()
    assert client.post("/inject", json={"count": 2, "rate": 1000}).json() == {"queued": 2}
    page = client.get("/2/users/1/mentions").json()
    assert page["meta"]["result_count"] >= 2 and page["includes"]["users"]
    target = page["data"][0]["id"]
    for _ in range(2):
        client.post("/2/tweets", json={"text": "reply", "reply": {"in_reply_to_tweet_id": target}})
    assert client.get(f"/2/tweets/{target}").json()["data"]["text"].startswith("@")
    after = client.get("/stats").json()
    assert after["posts"] == before["posts"] + 2
    assert after["mentions_injected"] == before["mentions_injected"] + 2
    assert after["mentions_answered"] == before["mentions_answered"] + 1
    assert after["extra_replies"] == before["extra_replies"] + 1


def test_stats_after_count_only_a_runs_own_mentions():
    fresh = Stub()
    fresh.inject(2, rate=1000, now=0.0)
    old, _ = fresh.due_mentions(None, 1.0, 100)
    fresh.inject(3, rate=1000, now=1.0)
    start = fresh.stats()
    assert start["mentions_pending"] == 3 and start["last_id"] == int(old[0]["id"])
    mine, _ = fresh.due_mentions(None, 2.0, 100)
    fresh.record_post(old[0]["id"])  # an earlier run's late answer never fills this run's count
    fresh.record_post(mine[0]["id"])
    run = fresh.stats(after=start["last_id"])
    assert (run["mentions_released"], run["mentions_answered"], run["extra_replies"]) == (3, 1, 0)


def test_model_answers_fill_the_schema_and_the_normalizer_gets_a_contract():
    schema = {"type": "object", "required": ["intent", "answer"],
              "properties": {"intent": {"type": "string", "enum": ["prediction", "quote"]},
                             "answer": {"anyOf": [{"type": "string"}, {"type": "null"}]}}}
    assert instance(schema) == {"intent": "prediction", "answer": None}
    client = TestClient(app)
    body = {"contents": [{"role": "user", "parts": [{"text": '{"today": "2026-12-09", "text": "x", "attempt": 1}'}]}],
            "generationConfig": {"responseJsonSchema": schema}}
    text = client.post("/v1beta/models/gemini:generateContent", json=body).json()["candidates"][0]["content"]
    assert '"deadline_at": "2027-01-08T23:59:59Z"' in text["parts"][0]["text"]

"""The log side of the statistics reader: the topic, a view's consumer group, and a message's parts."""

from __future__ import annotations

import json
from typing import Any

from stats.projection import View

TOPIC = "claim-events"  # contracts/events.md


def message_parts(message: Any) -> tuple[Any, str | None]:
    """A log message's envelope (None when not JSON) and its `event-id` header."""
    headers = dict(message.headers() or [])
    event_id = headers.get("event-id")
    try:
        body = json.loads(message.value())
    except (TypeError, ValueError):
        body = None
    return body, event_id.decode() if isinstance(event_id, bytes) else event_id


def kafka_consumer(brokers: str, view: View) -> Any:
    """The view's own group, from the earliest offset (a new version skips nothing); offsets committed after the
    effect, so a crash re-reads and the ledger absorbs it."""
    from confluent_kafka import Consumer

    return Consumer({"bootstrap.servers": brokers, "group.id": view.reader, "auto.offset.reset": "earliest",
                     "enable.auto.commit": False})

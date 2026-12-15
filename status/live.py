"""The status page's live push (spec 012 US4, FR-1215; contracts/http-and-cli.md `WS /live`).

Every signed-in socket is told "changed" after events from the log and every 30 seconds (the dead-letter count
changes without one), at most once a second; the page then re-reads itself. A socket whose session ended is
closed with 4401.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import uuid
from collections.abc import Callable
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect

log = logging.getLogger("vaticeno.status.live")

TOPIC = "claim-events"  # contracts/events.md
GROUP = "status-live"  # a prefix: each process adds its own suffix
REFRESH_SECONDS = 30.0
MIN_GAP_SECONDS = 1.0
SIGNED_OUT = 4401
HELLO = {"hello": True}  # on connect, once the socket is checked: a reconnecting page re-reads itself
CHANGED = {"changed": True}


class Live:
    """The sockets and the one broadcaster that feeds them; `poke` is called from any thread."""

    def __init__(self, session_ok: Callable[[str | None], bool], refresh_seconds: float = REFRESH_SECONDS,
                 min_gap_seconds: float = MIN_GAP_SECONDS) -> None:
        self.session_ok = session_ok
        self.refresh_seconds = refresh_seconds
        self.min_gap_seconds = min_gap_seconds
        self.sockets: dict[WebSocket, str | None] = {}
        self.wake: asyncio.Event | None = None
        self.loop: asyncio.AbstractEventLoop | None = None

    def poke(self) -> None:
        if self.loop is not None and self.wake is not None:
            self.loop.call_soon_threadsafe(self.wake.set)

    async def run(self) -> None:
        # Made on the loop that runs it: an app started twice (tests) gets a fresh event each time.
        self.wake = asyncio.Event()
        self.loop = asyncio.get_running_loop()
        while True:
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=self.refresh_seconds)
            except TimeoutError:
                pass
            self.wake.clear()  # every event up to here is covered by the one message below: coalesced
            if self.sockets:
                try:
                    await self.broadcast()
                except Exception:  # one bad round never ends the push; the next wake tries again
                    log.exception("status.live_broadcast_failed")
            await asyncio.sleep(self.min_gap_seconds)

    async def broadcast(self) -> None:
        # No snapshot here: the page re-reads its own render, so one built for the socket would be thrown away.
        for socket, cookie in list(self.sockets.items()):
            await self.send(socket, cookie, CHANGED)

    async def send(self, socket: WebSocket, cookie: str | None, body: dict) -> None:
        # The session again before every message: signed out or expired, the socket is closed, not fed.
        if not self.session_ok(cookie):
            self.sockets.pop(socket, None)
            await _close(socket, SIGNED_OUT)
            return
        try:
            await socket.send_json(body)
        # HACK(starlette/uvicorn): SPECULATIVE, read in their sources: a socket closed between messages raises any of
        # the three, by state (ClientDisconnected is an OSError). See plan.md. REVISIT: on an upgrade of either.
        except (WebSocketDisconnect, RuntimeError, OSError) as error:
            log.debug("status.socket_gone error=%r", error)  # a closed tab is normal; a bug still leaves a trace
            self.sockets.pop(socket, None)  # gone between messages; its reader below ends it

    async def serve(self, socket: WebSocket, cookie: str | None) -> None:
        """An accepted socket: hello now, then whatever the broadcaster sends, until it closes."""
        self.sockets[socket] = cookie
        try:
            await self.send(socket, cookie, HELLO)
            while socket in self.sockets:
                await socket.receive_text()  # the page sends nothing; this only notices a close
        except WebSocketDisconnect:
            pass
        finally:
            self.sockets.pop(socket, None)


async def _close(socket: WebSocket, code: int) -> None:
    try:
        await socket.close(code=code)
    # HACK(starlette): SPECULATIVE, read in its source: closing a socket the other side closed raises either, by
    # state. See plan.md. REVISIT: on a starlette upgrade.
    except (RuntimeError, WebSocketDisconnect) as error:
        log.debug("status.socket_already_closed error=%r", error)


def consume(make_consumer: Callable[[], Any], poke: Callable[[], None], stopping: threading.Event) -> None:
    """The log's events only wake the broadcaster: no ledger and no offsets kept, a restart starts at the end."""
    consumer = make_consumer()
    last_error = ""
    try:
        while not stopping.is_set():
            message = consumer.poll(1.0)
            if message is None:
                continue
            if message.error():
                if str(message.error()) != last_error:  # once per kind: a broker outage repeats every poll
                    last_error = str(message.error())
                    log.warning("status.live_kafka_error error=%s", last_error)
                continue
            last_error = ""
            poke()
    finally:
        consumer.close()


def kafka_consumer(brokers: str) -> Any:
    """A group of its own per process, from the latest offset, committing nothing (contracts/events.md).

    Every process needs every partition: a shared group would split them during a rollout, and a dead member would
    keep its share until the session timeout.
    """
    from confluent_kafka import Consumer  # only where a log exists: the droplet has none

    consumer = Consumer({"bootstrap.servers": brokers, "group.id": f"{GROUP}-{uuid.uuid4().hex[:12]}",
                         "enable.auto.commit": False, "auto.offset.reset": "latest"})
    consumer.subscribe([TOPIC])
    return consumer

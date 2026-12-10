"""The status page's live push (spec 012 US4, FR-1215; contracts/http-and-cli.md `WS /live`).

Every signed-in socket gets a fresh snapshot on connect, after events from the log and every 30 seconds (the
dead-letter count changes without one), at most once a second. A socket whose session ended is closed with 4401.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Callable
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from starlette.concurrency import run_in_threadpool

log = logging.getLogger("vaticeno.status.live")

TOPIC = "claim-events"  # contracts/events.md
GROUP = "status-live"
REFRESH_SECONDS = 30.0
MIN_GAP_SECONDS = 1.0
SIGNED_OUT = 4401


class Live:
    """The sockets and the one broadcaster that feeds them; `poke` is called from any thread."""

    def __init__(self, snapshot: Callable[[], dict], session_ok: Callable[[str | None], bool],
                 refresh_seconds: float = REFRESH_SECONDS, min_gap_seconds: float = MIN_GAP_SECONDS) -> None:
        self.snapshot = snapshot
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
            self.wake.clear()  # every event up to here is covered by the snapshot below: coalesced
            if self.sockets:
                try:
                    await self.broadcast()
                except Exception:  # one bad snapshot never ends the push; the next wake tries again
                    log.exception("status.live_broadcast_failed")
            await asyncio.sleep(self.min_gap_seconds)

    async def broadcast(self) -> None:
        body = await run_in_threadpool(self.snapshot)
        for socket, cookie in list(self.sockets.items()):
            await self.send(socket, cookie, body)

    async def send(self, socket: WebSocket, cookie: str | None, body: dict) -> None:
        # The session again before every snapshot: signed out or expired, the socket is closed, not fed.
        if not self.session_ok(cookie):
            self.sockets.pop(socket, None)
            await _close(socket, SIGNED_OUT)
            return
        try:
            await socket.send_json(body)
        except (WebSocketDisconnect, RuntimeError, OSError):  # uvicorn's ClientDisconnected is an OSError
            self.sockets.pop(socket, None)  # gone between snapshots; its reader below ends it

    async def serve(self, socket: WebSocket, cookie: str | None) -> None:
        """An accepted socket: its first snapshot now, then whatever the broadcaster sends, until it closes."""
        self.sockets[socket] = cookie
        try:
            await self.send(socket, cookie, await run_in_threadpool(self.snapshot))
            while socket in self.sockets:
                await socket.receive_text()  # the page sends nothing; this only notices a close
        except WebSocketDisconnect:
            pass
        finally:
            self.sockets.pop(socket, None)


async def _close(socket: WebSocket, code: int) -> None:
    try:
        await socket.close(code=code)
    except RuntimeError:
        pass  # already closed by the other side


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
    """`status-live` from the latest offset on every assignment, committing nothing (contracts/events.md)."""
    from confluent_kafka import OFFSET_END, Consumer  # only where a log exists: the droplet has none

    consumer = Consumer({"bootstrap.servers": brokers, "group.id": GROUP, "enable.auto.commit": False,
                         "auto.offset.reset": "latest"})

    def at_end(target: Any, partitions: list) -> None:
        for partition in partitions:
            partition.offset = OFFSET_END
        target.assign(partitions)

    consumer.subscribe([TOPIC], on_assign=at_end)
    return consumer

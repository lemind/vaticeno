"""The live push (spec 012 T1246, contracts/http-and-cli.md `WS /live`): who is refused, who is cut off, and how
fast an event from the log reaches the page (SC-1206)."""

from __future__ import annotations

import threading
import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from status import app as status_app
from status import auth, live

ORIGIN = "http://status.example"
SECRET = "test-secret"


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("STATUS_PASSWORD_HASH", auth.hash_password("a-long-enough-password"))
    monkeypatch.setenv("STATUS_SECRET", SECRET)
    monkeypatch.setenv("STATUS_ORIGIN", ORIGIN)
    monkeypatch.delenv("KAFKA_BROKERS", raising=False)
    monkeypatch.setattr(auth, "_ended_before", 0)
    with TestClient(status_app.app) as made:  # a context, so the broadcaster runs
        yield made


def signed(client: TestClient) -> TestClient:
    client.cookies.set(auth.COOKIE, auth.issue(SECRET, now=time.time() - 10))  # issued before any sign-out below
    return client


def closed_with(client: TestClient, **headers: str) -> int:
    with client.websocket_connect("/live", headers=headers) as socket, pytest.raises(WebSocketDisconnect) as gone:
        socket.receive_json()
    return gone.value.code


def test_a_socket_without_a_session_is_refused(client):
    assert closed_with(client, origin=ORIGIN) == 4401


def test_a_socket_from_another_site_is_refused_even_signed_in(client):
    signed(client)
    assert closed_with(client, origin="https://printer.example") == 4403
    assert closed_with(client) == 4403  # no origin at all


def test_signing_out_closes_the_open_socket(client):
    signed(client)
    with client.websocket_connect("/live", headers={"origin": ORIGIN}) as socket:
        assert socket.receive_json() == live.HELLO  # on connect, once checked
        assert client.post("/logout", follow_redirects=False).status_code == 303
        status_app.pushes.poke()
        with pytest.raises(WebSocketDisconnect) as gone:
            socket.receive_json()
        assert gone.value.code == 4401
    assert client.get("/status.json").status_code == 401, "the cookie no longer opens the page either"


def test_a_stranger_signing_out_ends_no_session(client):
    owner = auth.issue(SECRET, now=time.time() - 10)
    client.post("/logout")  # no cookie
    assert auth.valid(owner, SECRET)


def test_a_sibling_sites_form_ends_no_session(client):
    owner = auth.issue(SECRET, now=time.time() - 10)
    client.cookies.set(auth.COOKIE, owner)  # the Lax cookie rides along on a same-site form post
    client.post("/logout", headers={"sec-fetch-site": "same-site"}, follow_redirects=False)
    assert auth.valid(owner, SECRET)


def test_an_event_from_the_log_reaches_the_page_within_five_seconds(client):
    signed(client)

    class OneEvent:
        """A consumer whose log holds one event, after the socket is open."""

        def __init__(self) -> None:
            self.sent = threading.Event()
            self.go = threading.Event()

        def poll(self, _timeout: float):
            if self.go.is_set() and not self.sent.is_set():
                self.sent.set()
                return type("Message", (), {"error": lambda self: None})()
            time.sleep(0.05)
            return None

        def close(self) -> None:
            pass

    log = OneEvent()
    stopping = threading.Event()
    thread = threading.Thread(target=live.consume, args=(lambda: log, status_app.pushes.poke, stopping))
    thread.start()
    try:
        with client.websocket_connect("/live", headers={"origin": ORIGIN}) as socket:
            assert socket.receive_json() == live.HELLO
            started = time.monotonic()
            log.go.set()
            assert socket.receive_json() == live.CHANGED
            assert time.monotonic() - started < 5  # SC-1206; the refresh alone would take 30 s
    finally:
        stopping.set()
        thread.join()

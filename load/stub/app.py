"""The load runs' stand-in for X and the model (spec 012 T1241, research R7). Local cluster only.

Answers the X endpoints the bot calls and the model's generate call with canned, valid answers; posts are counted,
never sent. `POST /inject` queues synthetic mentions that the next polls return; `GET /stats` counts what happened.
"""

from __future__ import annotations

import bisect
import heapq
import json
import os
import threading
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

BOT_USER_ID = os.environ.get("X_BOT_USER_ID", "1")
BOT_HANDLE = os.environ.get("X_BOT_HANDLE", "vaticeno")
AUTHORS = 20  # 2000–2019: values.yaml allowlists them


def refuse_outside_cluster(env: dict[str, str] = os.environ) -> None:  # type: ignore[assignment]
    """A stub that answered for X anywhere else would let a misconfigured bot post into the void."""
    if not env.get("KUBERNETES_SERVICE_HOST") and env.get("STUB_LOCAL") != "1":
        raise SystemExit("the stub runs only in the local cluster (or with STUB_LOCAL=1 in tests)")


class Stub:
    """In memory, lost on restart: synthetic mentions and counts, nothing anyone wrote."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        # Time-based like X's ids, so a restarted stub's ids stay above the bot's cursor.
        self.next_id = int(time.time() * 1000) << 22
        self.pending: list[tuple[float, int, dict[str, Any]]] = []  # a heap by due time
        self.released: list[dict[str, Any]] = []  # ids ascending: an id is given when its mention comes due
        self.ids: list[int] = []
        self.posts: dict[str, dict[str, Any]] = {}
        self.replies: dict[str, int] = {}  # replies per released mention
        self.counts = {"mentions_injected": 0, "mentions_served": 0, "posts": 0, "reposts": 0, "model_calls": 0,
                       "lookups": 0}

    def take_id(self) -> str:
        self.next_id += 1
        return str(self.next_id)

    def count(self, name: str, n: int = 1) -> None:
        with self.lock:
            self.counts[name] += n

    def inject(self, count: int, rate: float, now: float) -> None:
        with self.lock:
            for i in range(count):
                n = self.counts["mentions_injected"] + i
                threshold = 100_000 + 1_000 * (n % 100)
                body = {"text": f"@{BOT_HANDLE} BTC closes above {threshold} USD within 30 days",
                        "author_id": str(2000 + n % AUTHORS), "display_text_range": [0, 60]}
                heapq.heappush(self.pending, (now + i / rate, n, body))
            self.counts["mentions_injected"] += count

    def _release(self, now: float) -> None:
        """Ids in the order mentions come due, as on X, so overlapping bursts never fall below the bot's cursor."""
        while self.pending and self.pending[0][0] <= now:
            _, _, body = heapq.heappop(self.pending)
            post_id = self.take_id()
            post = {**body, "id": post_id, "conversation_id": post_id, "edit_history_tweet_ids": [post_id],
                    "created_at": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")}
            self.posts[post_id] = post
            self.released.append(post)
            self.ids.append(int(post_id))
            self.replies[post_id] = 0

    def due_mentions(self, since_id: str | None, now: float, limit: int,
                     before_id: str | None = None) -> tuple[list[dict[str, Any]], bool]:
        """Newest first, as X answers; True when older ones are left for the next page (below `before_id`)."""
        with self.lock:
            self._release(now)
            low = bisect.bisect_right(self.ids, int(since_id)) if since_id else 0
            high = bisect.bisect_left(self.ids, int(before_id)) if before_id else len(self.ids)
            page = self.released[max(low, high - limit):high][::-1]
            self.counts["mentions_served"] += len(page)
            return [dict(m) for m in page], high - low > limit

    def record_post(self, reply_to: str | None) -> str:
        with self.lock:
            self.counts["posts"] += 1
            if reply_to in self.replies:
                self.replies[reply_to] += 1
            return self.take_id()

    def stats(self, after: int = 0) -> dict[str, int | str]:
        """`after`: count only mentions with a higher id, so a run counts its own and no earlier run's backlog."""
        with self.lock:
            mine = [n for post_id, n in self.replies.items() if int(post_id) > after]
            return {**self.counts, "mentions_released": len(mine), "mentions_answered": sum(1 for n in mine if n),
                    "extra_replies": sum(n - 1 for n in mine if n > 1), "mentions_pending": len(self.pending),
                    "last_id": str(self.ids[-1] if self.ids else 0)}  # a string, as X's ids: past 2^53 in JSON


stub = Stub()
# One mention due at once: the bot's first poll reads a single short page and sets its cursor from it, so the first
# burst is read in full (src/bot/mentions.ts, first run).
stub.inject(1, 1.0, time.time())
app = FastAPI(title="Vaticeno load stub", docs_url=None, redoc_url=None, openapi_url=None)


class Injection(BaseModel):
    count: int = Field(gt=0, le=100_000)
    rate: float = Field(gt=0, le=10_000)  # mentions per second


@app.post("/inject")
def inject(body: Injection) -> dict[str, int]:
    stub.inject(body.count, body.rate, time.time())
    return {"queued": body.count}


@app.get("/stats")
def stats(after: int = 0) -> dict[str, int | str]:
    return stub.stats(after)


@app.get("/healthz")
def healthz() -> dict[str, bool]:
    return {"ok": True}


def _user(user_id: str) -> dict[str, Any]:
    name = BOT_HANDLE if user_id == BOT_USER_ID else f"loaduser{user_id}"
    return {"id": user_id, "username": name, "name": name, "public_metrics": {"followers_count": 1000}}


@app.get("/2/users/{user_id}/mentions")
def mentions(user_id: str, since_id: str | None = None, max_results: int = 100,
             pagination_token: str | None = None) -> dict[str, Any]:
    data, more = stub.due_mentions(since_id, time.time(), max_results, pagination_token)
    meta: dict[str, Any] = {"result_count": len(data)}
    if data:
        meta.update(newest_id=data[0]["id"], oldest_id=data[-1]["id"])
    if more:
        meta["next_token"] = data[-1]["id"]  # the next page starts below the oldest one sent
    users = [_user(a) for a in sorted({m["author_id"] for m in data})]
    return {"data": data, "includes": {"users": users}, "meta": meta} if data else {"meta": meta}


@app.get("/2/users/me")
def me() -> dict[str, Any]:
    return {"data": _user(BOT_USER_ID)}


@app.get("/2/users/by/username/{username}")
def user_by_name(username: str) -> dict[str, Any]:
    return {"data": {"id": BOT_USER_ID if username == BOT_HANDLE else "2000", "username": username}}


@app.get("/2/users/{user_id}")
def user(user_id: str) -> dict[str, Any]:
    return {"data": _user(user_id)}


@app.get("/2/tweets/search/recent")
def search() -> dict[str, Any]:
    return {"meta": {"result_count": 0}}


@app.get("/2/tweets/{post_id}")
def lookup(post_id: str) -> JSONResponse:
    stub.count("lookups")
    # A post the stub never made (a seeded claim's) reads as unedited, so the lock job locks it as it would on X.
    post = stub.posts.get(post_id) or {"id": post_id, "text": f"@{BOT_HANDLE} seeded prediction {post_id}",
                                       "author_id": "2000", "edit_history_tweet_ids": [post_id]}
    return JSONResponse({"data": post})


@app.post("/2/tweets")
async def create_post(request: Request) -> dict[str, Any]:
    body = await request.json()
    post_id = stub.record_post((body.get("reply") or {}).get("in_reply_to_tweet_id"))
    return {"data": {"id": post_id, "text": body.get("text", ""), "edit_history_tweet_ids": [post_id]}}


@app.post("/2/users/{user_id}/retweets")
def repost(user_id: str) -> dict[str, Any]:
    stub.count("reposts")
    return {"data": {"retweeted": True}}


@app.post("/2/media/upload")
def media() -> dict[str, Any]:
    return {"data": {"id": "1", "media_key": "3_1"}}


@app.post("/2/oauth2/token")
def token() -> dict[str, Any]:
    return {"access_token": "stub", "refresh_token": "stub", "expires_in": 7200, "scope": "tweet.read tweet.write"}


@app.post("/v1beta/models/{call}")
async def generate(call: str, request: Request) -> dict[str, Any]:
    """`<model>:generateContent`: the schema the caller sent, filled; the contract normalizer gets a real one."""
    body = await request.json()
    stub.count("model_calls")
    config = body.get("generationConfig") or {}
    schema = config.get("responseJsonSchema") or config.get("responseSchema")
    payload = proposal(_input(body)) if _is_normalizer(body) else (instance(schema) if schema else {})
    return {
        "candidates": [{"content": {"role": "model", "parts": [{"text": json.dumps(payload)}]},
                        "finishReason": "STOP"}],
        "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 50, "totalTokenCount": 150},
    }


def _input(body: dict[str, Any]) -> dict[str, Any]:
    try:
        return json.loads(body["contents"][0]["parts"][0]["text"])
    except (KeyError, IndexError, TypeError, ValueError):
        return {}


def _is_normalizer(body: dict[str, Any]) -> bool:
    found = _input(body)
    return isinstance(found, dict) and "today" in found and "text" in found


def proposal(found: dict[str, Any]) -> dict[str, Any]:
    """A checkable BTC price contract 30 days from the post's day, as the seeds use."""
    today = datetime.fromisoformat(str(found.get("today", datetime.now(UTC).date().isoformat()))[:10])
    deadline = (today + timedelta(days=30)).strftime("%Y-%m-%dT23:59:59Z")
    threshold = 100_000
    return {
        "is_prediction": True,
        "x_rules_ok": True,
        "contract": {
            "subject": "BTC",
            "criterion": f"BTC-USD daily close above {threshold}",
            "deadline_at": deadline,
            "source": {"name": "Coinbase BTC-USD daily candles", "kind": "crypto_price",
                       "locator": "https://api.exchange.coinbase.com/products/BTC-USD/candles", "scope": "BTC-USD",
                       "entity_id": "BTC-USD", "absence_is_meaningful": False, "fallback": "same_issuer_only"},
            "negative_condition": f"no daily close above {threshold} in the window",
            "resolution_method": "price_feed",
            "price": {"provider": "coinbase", "product_id": "BTC-USD", "comparison": "CLOSE_ABOVE",
                      "threshold": threshold, "window_mode": "any_time_before"},
        },
        "unclear": [],
        "unclear_explanation": "",
        "examples": [],
        "self_confidence": 0.9,
    }


def instance(schema: dict[str, Any], defs: dict[str, Any] | None = None) -> Any:
    """The smallest value the JSON schema accepts: first enum value, null where allowed, required fields only."""
    defs = defs if defs is not None else schema.get("$defs", {})
    if "$ref" in schema:
        return instance(defs.get(schema["$ref"].split("/")[-1], {}), defs)
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return schema["enum"][0]
    for key in ("anyOf", "oneOf"):
        if key in schema:
            options = schema[key]
            if any(o.get("type") == "null" for o in options):
                return None
            return instance(options[0], defs)
    kind = schema.get("type")
    if isinstance(kind, list):
        if "null" in kind:
            return None
        kind = kind[0]
    if kind == "object":
        props = schema.get("properties", {})
        return {name: instance(props[name], defs) for name in schema.get("required", []) if name in props}
    if kind == "array":
        return [instance(schema.get("items", {}), defs) for _ in range(schema.get("minItems", 0))]
    if kind == "string":
        if schema.get("format") == "date-time":
            return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        return "x" * max(1, schema.get("minLength", 4))
    if kind in ("number", "integer"):
        return schema.get("minimum", 0)
    if kind == "boolean":
        return False
    return None

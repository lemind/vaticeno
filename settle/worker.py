"""The settlement worker (003 T333): signs each locked price claim's open authorization, and after the verdict
settles every matched stake on the claim. It holds the oracle key and does nothing else (FR-028): no HTTP, no
X, no model, no input from strangers. It reads the claim and its verdict and decides nothing (001-second-runtime).

One process per network (FR-036d), each with its own chain id, contract, RPC and oracle key: it reads and writes
only its own network's rows, so a stuck transaction or a dead node on one never delays the other. A Tron network
runs the same loop through `settle.tron.TronEscrow` (spec 007).

    .venv/bin/python -m settle.worker
"""

from __future__ import annotations

import logging
import os
import signal
import stat
import threading
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

import httpx2
import psycopg
from eth_account import Account
from prometheus_client import Counter, Gauge, Histogram, start_http_server
from psycopg.rows import dict_row
from tronpy import Tron
from tronpy import exceptions as tron_errors
from tronpy.providers import HTTPProvider
from web3 import Web3
from web3.exceptions import Web3Exception

from settle.alerts import Alerts
from settle.chain import SETTLED_STATES, ChainMismatch, Escrow, Stake, claim_hash, correction_ref, evidence_ref
from settle.events import delivering_brokers, observe_stakes
from settle.health import record_health
from settle.lock import ensure_held, hold_lock
from settle.tron import TRON_CHAIN_IDS, TRX_USD, TronEscrow

POLL_SECONDS = 60
# A void still unconfirmed with less than this left of its hold is alerted, so the guardian can act (UNRECONCILED).
VOID_STUCK_ALERT_SECONDS = 24 * 3600
# A failure of one chain call: the row is retried next run, never answered or voided (constitution III).
CHAIN_ERRORS = (ChainMismatch, Web3Exception, RuntimeError, OSError, ValueError, httpx2.HTTPError,
                tron_errors.ApiError, tron_errors.TransactionError, tron_errors.TvmError,
                tron_errors.ValidationError, tron_errors.UnknownError, tron_errors.BugInJavaTron)

log = logging.getLogger("vaticeno.settle")

# Served only when METRICS_PORT is set (the cluster); the droplet has none (contracts/http-and-cli.md).
PASSES = Counter("vaticeno_settle_passes_total", "Settlement passes by result", ["network", "result"])
PASS_SECONDS = Histogram("vaticeno_settle_pass_seconds", "Time of one settlement pass", ["network"],
                         buckets=(0.1, 0.5, 1, 5, 15, 60, 300))
ACTIONS = Counter("vaticeno_settle_actions_total", "What the passes did", ["network", "action"])
LAST_OK = Gauge("vaticeno_settle_last_ok_timestamp_seconds", "When the last pass that succeeded ended", ["network"])


@dataclass
class Run:
    signed: int = 0
    refused: int = 0
    sent: int = 0
    no_stake: int = 0
    failed: int = 0
    retrying: int = 0
    row_errors: int = 0
    finished: int = 0
    voided: int = 0
    events: int = 0
    tx_references: list[str] = field(default_factory=list)


def run_once(conn: psycopg.Connection, escrow: Escrow, now: datetime, sign: bool = True,
             alerts: Alerts | None = None) -> Run:
    """`sign` off: settle only, open nothing new. A new network starts so, and the first authorization is its own
    later step (003 Story 6 scenario 6, T386)."""
    run = Run()
    if sign:
        sign_authorizations(conn, escrow, now, run)
    # Neither step's failure stops the voids, payouts, refunds and expiries after it (T1256p).
    _isolated("matched_step_failed", escrow, alerts, lambda: record_matched(conn, escrow))
    _isolated("settle_step_failed", escrow, alerts, lambda: settle_confirmed(conn, escrow, now, run, alerts))
    # A failure here never stops payouts, refunds and expiries of unrelated claims (spec 011 FR-1110).
    try:
        void_corrected(conn, escrow, run, alerts)
        if alerts:
            alerts.clear("void_step_failed", escrow.network)
    except Exception as error:  # noqa: BLE001 — reported once while it lasts, and the pass goes on to finish_stakes
        log.exception("settle.void_step_failed network=%s", escrow.network)
        if alerts:
            alerts.raise_once("void_step_failed", escrow.network, repr(error))
    # Chain events only record (spec 012): any failure in them leaves payouts, refunds and expiries untouched.
    try:
        run.events = observe_stakes(conn, escrow)
    except Exception:  # noqa: BLE001 — logged; the next pass observes again
        log.exception("events.step_failed network=%s", escrow.network)
    finish_stakes(conn, escrow, run)
    return run


def _isolated(name: str, escrow: Escrow, alerts: Alerts | None, step) -> None:
    """Runs one step of the pass; a failure is logged and alerted once while it lasts, and the pass goes on."""
    try:
        step()
    except psycopg.Error:
        raise  # the database's trouble is the pass's: it fails, and the heartbeat says so
    except Exception as error:  # noqa: BLE001 — reported; the steps after it still run
        log.exception("settle.%s network=%s", name, escrow.network)
        if alerts:
            alerts.raise_once(name, escrow.network, repr(error))
        return
    if alerts:
        alerts.clear(name, escrow.network)


def _horizon(escrow: Escrow) -> int:
    """Seconds after a deadline past which a claim's stakes are long finished: settle, hold and two spare days."""
    return escrow.timeout + escrow.settlement_window + 2 * 86_400


def _differs(stake: Stake, verdict: str | None) -> bool:
    """The chain holds a HIT or MISS the published verdict no longer says (a published VOID differs from both)."""
    return stake.outcome in ("hit", "miss") and verdict is not None and stake.outcome != verdict


def _alert_once(conn: psycopg.Connection, escrow: Escrow, alerts: Alerts | None, stake: Stake, kind: str,
                detail: str) -> None:
    """One alert per stake per kind (FR-1109): the row is the record that it was raised."""
    with conn.cursor() as cur:
        cur.execute("""
            insert into stake_alerts (network, escrow, stake_id, kind) values (%s, %s, %s, %s)
            on conflict do nothing returning kind
        """, (escrow.network, escrow.ledger_address, str(stake.id), kind))
        fresh = cur.fetchone() is not None
    if not fresh:
        return
    log.warning("settle.%s network=%s stake=%s %s", kind, escrow.network, stake.id, detail)
    if alerts:
        alerts.raise_alert(f"settle.{kind}", escrow.network, detail, key=f"{escrow.ledger_address}:{stake.id}")


def _void_row(conn: psycopg.Connection, escrow: Escrow, stake: Stake) -> dict | None:
    rows = _rows(conn, """
        select id::text, state, tx_references from stake_voids
        where network = %s and escrow = %s and stake_id = %s
    """, (escrow.network, escrow.ledger_address, str(stake.id)))
    return rows[0] if rows else None


def _mark_late(conn: psycopg.Connection, escrow: Escrow, alerts: Alerts | None, stake: Stake, ledger: dict,
               row: dict) -> None:
    """The hold ended before our void landed: the chain's outcome stands, and the record says so."""
    _execute(conn, "update stake_voids set state = 'late', finished_at = now() where id = %s", (ledger["id"],))
    _alert_once(conn, escrow, alerts, stake, "void_late", f"slug={row['slug']}")


def _void_in_flight(escrow: Escrow, ledger: dict | None) -> bool:
    return bool(ledger) and ledger["state"] == "sending" and any(
        escrow.in_flight(tx) for tx in ledger["tx_references"])


def void_corrected(conn: psycopg.Connection, escrow: Escrow, run: Run, alerts: Alerts | None) -> None:
    """A verdict corrected while its stakes are in their hold: the referee voids each one, refunding both sides
    (spec 011, ADR 015). Every claim still inside the horizon, whatever its outbox row says: a run that died halfway
    can leave Settled stakes under a pending or failed row. After the hold the chain's outcome is final."""
    rows = _rows(conn, """
        select o.claim_id::text, c.slug, v.outcome as verdict, v.correction_id::text, v.chain_reason
        from settlement_outbox o
        join claims c on c.id = o.claim_id
        join published_verdicts v on v.claim_id = o.claim_id
        where o.network = %s and o.claim_hash is not null and v.corrected
          and c.deadline_at > now() - make_interval(secs => %s)
    """, (escrow.network, _horizon(escrow)))
    if not rows:
        return
    # A node that does not answer is the health pass's alert (rpc_down); here each claim is simply tried next pass.
    try:
        now = escrow.chain_time()
    except CHAIN_ERRORS as error:
        log.warning("settle.void_skipped network=%s error=%s", escrow.network, error)
        return
    for row in rows:
        try:
            stakes = escrow.stakes_of(claim_hash(row["slug"]))
        except CHAIN_ERRORS as error:
            log.warning("settle.void_read_failed slug=%s error=%s", row["slug"], error)
            continue  # one claim's read never holds up the others
        for stake in stakes:
            try:
                _void_one(conn, escrow, run, alerts, row, stake, now)
            except CHAIN_ERRORS as error:
                # Retried next pass while the hold lasts; a transaction still in flight is waited for, never resent.
                log.warning("settle.void_failed slug=%s stake=%s error=%s", row["slug"], stake.id, error)
                _execute(conn, """
                    update stake_voids set last_error = %s
                    where network = %s and escrow = %s and stake_id = %s
                """, (str(error)[:500], escrow.network, escrow.ledger_address, str(stake.id)))
                _alert_once(conn, escrow, alerts, stake, "void_failed", f"slug={row['slug']} error={error}")


def _void_one(conn: psycopg.Connection, escrow: Escrow, run: Run, alerts: Alerts | None, row: dict, stake: Stake,
              now: int) -> None:
    ledger = _void_row(conn, escrow, stake)
    if stake.state == "Voided":
        if ledger and ledger["state"] == "sending":  # ours landed while we waited, or the guardian's did
            _execute(conn, "update stake_voids set state = 'sent', finished_at = now() where id = %s",
                     (ledger["id"],))
        return
    if stake.state == "Paid":
        if ledger and ledger["state"] == "sending":  # our void lost the race at the end of the hold
            _mark_late(conn, escrow, alerts, stake, ledger, row)
        if _differs(stake, row["verdict"]):
            _alert_once(conn, escrow, alerts, stake, "paid_superseded",
                        f"slug={row['slug']}: paid {stake.outcome}, published {row['verdict']}")
        return
    if stake.state != "Settled" or not _differs(stake, row["verdict"]):
        return  # Refunded, Expired, still Matched (settle_confirmed's), or the chain already agrees
    hold_ends = stake.settled_at + escrow.settlement_window
    if now >= hold_ends:
        # The chain's outcome is final and finish_stakes pays it: a void still pending can only revert now.
        if ledger and ledger["state"] == "sending":
            _mark_late(conn, escrow, alerts, stake, ledger, row)
        return
    if row["chain_reason"] is None:
        ends = datetime.fromtimestamp(hold_ends, UTC).isoformat()
        _alert_once(conn, escrow, alerts, stake, "correction_needs_code",
                    f"slug={row['slug']}: no reason code; the guardian must void by hand before {ends}")
        return
    if _void_in_flight(escrow, ledger):
        if hold_ends - now < VOID_STUCK_ALERT_SECONDS:
            ends = datetime.fromtimestamp(hold_ends, UTC).isoformat()
            _alert_once(conn, escrow, alerts, stake, "void_stuck",
                        f"slug={row['slug']}: our void is still unconfirmed; the guardian may void by hand "
                        f"before {ends}")
        return
    if ledger is None:
        _execute(conn, """
            insert into stake_voids (network, escrow, stake_id, claim_id, correction_id, chain_reason)
            values (%s, %s, %s, %s, %s, %s) on conflict do nothing
        """, (escrow.network, escrow.ledger_address, str(stake.id), row["claim_id"], row["correction_id"],
              row["chain_reason"]))
        ledger = _void_row(conn, escrow, stake)
    # Recorded before the broadcast: a crash or a slow receipt never sends a second one (T1256p).
    def record(tx: str) -> None:
        _execute(conn, """
            update stake_voids set tx_references = array_append(tx_references, %s), attempts = attempts + 1
            where id = %s
        """, (tx, ledger["id"]))
    tx = escrow.send_void(stake, int(row["chain_reason"]), correction_ref(row["correction_id"]), record)
    if tx is None:
        # Refused in simulation. A stake someone else just voided or paid is the next pass's to read; one still
        # Settled is a real refusal (on v1 a token refusing a refund reverts the void), so the guardian is told now.
        if escrow.stake(stake.id).state != "Settled":
            return
        if escrow.chain_time() >= hold_ends:  # the hold ended during this pass: late, not refused
            _mark_late(conn, escrow, alerts, stake, ledger, row)
            return
        ends = datetime.fromtimestamp(hold_ends, UTC).isoformat()
        log.warning("settle.void_refused slug=%s stake=%s", row["slug"], stake.id)
        _execute(conn, "update stake_voids set last_error = %s where id = %s",
                 ("the contract refused the void in simulation", ledger["id"]))
        _alert_once(conn, escrow, alerts, stake, "void_failed",
                    f"slug={row['slug']}: the contract refuses the void; the guardian must void by hand before {ends}")
        return
    escrow.wait_mined(tx)
    _execute(conn, "update stake_voids set state = 'sent', finished_at = now(), last_error = null where id = %s",
             (ledger["id"],))
    run.voided += 1
    run.tx_references.append(tx)
    log.info("settle.voided slug=%s stake=%s code=%s tx=%s", row["slug"], stake.id, row["chain_reason"], tx)
    _alert_once(conn, escrow, alerts, stake, "void_sent", f"slug={row['slug']} code={row['chain_reason']} tx={tx}")


def finish_stakes(conn: psycopg.Connection, escrow: Escrow, run: Run) -> None:
    """Pays out, refunds and returns whatever the contract allows now, so nobody has to press a button for their
    money. Anyone may make these calls, and the contract pays the right person whoever calls; the worker only
    spares people the trouble. Claims past every deadline are left alone: their stakes are long finished.
    A payout is only ever due after the hold, when no void can land any more: after the hold the chain's outcome is
    final (spec 011), and a superseded one is reported by void_corrected."""
    rows = _rows(conn, """
        select c.slug from settlement_outbox o join claims c on c.id = o.claim_id
        where o.network = %s and o.claim_hash is not null
          and c.deadline_at > now() - make_interval(secs => %s)
    """, (escrow.network, _horizon(escrow)))
    if not rows:
        return
    now = escrow.chain_time()
    for row in rows:
        try:
            stakes = escrow.stakes_of(claim_hash(row["slug"]))
        except CHAIN_ERRORS as error:
            log.warning("settle.finish_read_failed slug=%s error=%s", row["slug"], error)
            continue  # one claim's read never holds up the others' payouts and refunds
        for stake in stakes:
            action = escrow.due_action(stake, now)
            if action is None:
                continue
            try:
                tx = escrow.send_finish(action, stake.id)
                if tx is None:
                    continue
                escrow.wait_mined(tx)
            except CHAIN_ERRORS as error:
                log.warning("settle.finish_failed slug=%s stake=%s action=%s error=%s", row["slug"], stake.id,
                            action, error)
                continue
            run.finished += 1
            run.tx_references.append(tx)
            log.info("settle.finished slug=%s stake=%s action=%s tx=%s", row["slug"], stake.id, action, tx)


def record_matched(conn: psycopg.Connection, escrow: Escrow) -> None:
    """Once a claim's deadline has passed no stake can be added, so whether any was matched is final: written for
    Node, which pays for a second read of the verdict only when one was (0026). Never signed: nothing to match."""
    # A node that does not answer is the health pass's alert (rpc_down), not this step's.
    try:
        now = escrow.chain_time()
    except CHAIN_ERRORS as error:
        log.warning("settle.matched_skipped network=%s error=%s", escrow.network, error)
        return
    rows = _rows(conn, """
        select o.id, o.claim_hash, c.slug from settlement_outbox o join claims c on c.id = o.claim_id
        where o.network = %s and o.state = 'open' and o.matched is null
          and c.deadline_at <= to_timestamp(%s)
    """, (escrow.network, now))
    for row in rows:
        try:
            matched = row["claim_hash"] is not None and any(
                stake.state == "Matched" or stake.state in SETTLED_STATES
                for stake in escrow.stakes_of(claim_hash(row["slug"])))
        except CHAIN_ERRORS as error:
            log.warning("settle.matched_read_failed slug=%s error=%s", row["slug"], error)
            continue  # read again next pass
        _execute(conn, "update settlement_outbox set matched = %s where id = %s and matched is null",
                 (matched, row["id"]))
        log.info("settle.matched slug=%s matched=%s", row["slug"], matched)


def sign_authorizations(conn: psycopg.Connection, escrow: Escrow, now: datetime, run: Run) -> None:
    """One signature per locked claim, valid until acceptance closes; every stake on it reuses it."""
    rows = _rows(conn, """
        select o.id, c.slug, c.deadline_at, c.resolution_method
        from settlement_outbox o join claims c on c.id = o.claim_id
        where o.network = %s and o.state = 'open' and o.open_authorization is null
    """, (escrow.network,))
    for row in rows:
        # Any claim with a deadline can carry a stake (owner, 2026-11-02; FR-031a); one without has nothing to sign.
        if row["deadline_at"] is None:
            log.error("settle.refused_to_sign slug=%s method=%s", row["slug"], row["resolution_method"])
            run.refused += 1
            continue
        deadline = int(row["deadline_at"].timestamp())
        valid_until = deadline - escrow.acceptance_closes
        if now.timestamp() >= valid_until:
            continue  # acceptance has closed: there is nothing left to open
        hash_ = claim_hash(row["slug"])
        signature = escrow.sign_open(hash_, deadline, valid_until)
        _execute(conn, """
            update settlement_outbox
            set claim_hash = %s, open_authorization = %s, authorized_until = %s
            where id = %s and open_authorization is null
        """, ("0x" + hash_.hex(), signature, datetime.fromtimestamp(valid_until, UTC), row["id"]))
        run.signed += 1
        log.info("settle.authorized slug=%s until=%s", row["slug"], valid_until)


def settle_confirmed(conn: psycopg.Connection, escrow: Escrow, now: datetime, run: Run,
                     alerts: Alerts | None = None) -> None:
    """Rows whose verdict Node has confirmed. The verdict is the published one (a correction replaces the decision,
    ADR 013), read from its own view, never from the row."""
    rows = _rows(conn, """
        select o.id, o.outcome, o.tx_references, c.slug, c.deadline_at,
               v.resolution_id::text as resolution_id, v.outcome as verdict
        from settlement_outbox o
        join claims c on c.id = o.claim_id
        left join published_verdicts v on v.claim_id = o.claim_id
        where o.network = %s and o.state = 'pending'
    """, (escrow.network,))
    broken = []
    for row in rows:
        try:
            _confirm_row(conn, escrow, row, now, run)
        except psycopg.Error:
            raise  # the database's trouble is the pass's, and the lock check's
        except Exception as error:  # noqa: BLE001 — one bad row never stops the others (T1256p)
            log.exception("settle.row_failed slug=%s", row["slug"])
            run.row_errors += 1
            broken.append(f"{row['slug']}: {error!r}")
    if alerts and broken:
        alerts.raise_once("settle_row_failed", escrow.network, "; ".join(broken)[:500])
    elif alerts:
        alerts.clear("settle_row_failed", escrow.network)


def _confirm_row(conn: psycopg.Connection, escrow: Escrow, row: dict, now: datetime, run: Run) -> None:
    # A row is not an instruction: an outcome that is not the published verdict stops here (FR-028a).
    if row["verdict"] is None or row["verdict"] != row["outcome"]:
        _finish(conn, row["id"], "failed", "the row's outcome is not the final verdict")
        log.error("settle.mismatch slug=%s row=%s verdict=%s", row["slug"], row["outcome"], row["verdict"])
        run.failed += 1
        return
    deadline = int(row["deadline_at"].timestamp())
    if now.timestamp() >= deadline + escrow.timeout:
        # The refund owns these stakes now; anyone can trigger it (FR-030).
        _finish(conn, row["id"], "failed", "past the timeout: the stakes refund instead")
        run.failed += 1
        return
    try:
        _settle_claim(conn, escrow, row, run)
    except CHAIN_ERRORS as error:
        # The row stays pending and is tried next run; the contract refuses a stake settled twice.
        _execute(conn, """
            update settlement_outbox set attempts = attempts + 1, last_error = %s
            where id = %s and state = 'pending'
        """, (str(error)[:500], row["id"]))
        log.warning("settle.retry slug=%s error=%s", row["slug"], error)
        run.retrying += 1


def _settle_claim(conn: psycopg.Connection, escrow: Escrow, row: dict, run: Run) -> None:
    # A transaction sent by an earlier run and not mined yet: wait for it rather than send a second.
    if any(escrow.in_flight(tx) for tx in row["tx_references"]):
        raise RuntimeError("an earlier settle is still in flight")
    hash_ = claim_hash(row["slug"])
    deadline = int(row["deadline_at"].timestamp())
    stakes = escrow.stakes_of(hash_)
    already = 0
    sent_here = 0
    for stake in stakes:
        if stake.claim_hash != hash_ or stake.deadline != deadline:
            raise ChainMismatch(f"stake {stake.id} names another claim or deadline")
        if stake.state in SETTLED_STATES:
            already += 1  # a run that died after sending; the chain is the record
            continue
        if stake.state != "Matched":
            continue  # an offer nobody took: it expires back to its maker on its own
        # Recorded before the broadcast: a crash or a slow receipt loses nothing (T1256p).
        def record(tx: str) -> None:
            _execute(conn, """
                update settlement_outbox set tx_references = array_append(tx_references, %s)
                where id = %s
            """, (tx, row["id"]))
        tx = escrow.send_settle(stake, row["outcome"], evidence_ref(row["resolution_id"]), record)
        escrow.wait_mined(tx)
        run.tx_references.append(tx)
        sent_here += 1
        log.info("settle.sent slug=%s stake=%s tx=%s", row["slug"], stake.id, tx)
    if sent_here or already:
        _finish(conn, row["id"], "sent", None)
        run.sent += 1
    else:
        _finish(conn, row["id"], "no_stake", None)
        run.no_stake += 1


def _finish(conn: psycopg.Connection, row_id: str, state: str, error: str | None) -> None:
    _execute(conn, """
        update settlement_outbox set state = %s, last_error = %s, sent_at = now()
        where id = %s and state = 'pending'
    """, (state, error, row_id))


STALE_AFTER_SECONDS = 180


def record_tron_costs(conn: psycopg.Connection, spent_sun: list[int]) -> None:
    """What the worker's transactions burned on Tron, one row each (spec 007 FR-007). EVM gas is not recorded."""
    for sun in spent_sun:
        if sun > 0:
            _execute(conn, """
                insert into cost_events (provider, operation, units, usd_cost)
                values ('tron', 'settle_tx', %s, %s)
            """, (sun, round(sun / 1_000_000 * TRX_USD, 5)))


def job_name(escrow: Escrow) -> str:
    return f"settle-{escrow.network}"


def register(conn: psycopg.Connection, escrow: Escrow) -> None:
    """This network's heartbeat row, created on first start: a network is added by starting its worker."""
    _execute(conn, "insert into job_state (job, stale_after_seconds) values (%s, %s) on conflict do nothing",
             (job_name(escrow), STALE_AFTER_SECONDS))


def heartbeat(conn: psycopg.Connection, escrow: Escrow, started: datetime, error: Exception | None) -> None:
    """Written every run, empty queue included, so a silent worker reads as late (FR-020a)."""
    job = job_name(escrow)
    if error is None:
        _execute(conn, """
            update job_state set last_started_at = %s, last_finished_at = now(), last_ok_at = now(),
              last_outcome = 'ok', last_error_tag = null, consecutive_failures = 0
            where job = %s
        """, (started, job))
    else:
        _execute(conn, """
            update job_state set last_started_at = %s, last_finished_at = now(), last_outcome = 'failed',
              last_error_tag = %s, consecutive_failures = consecutive_failures + 1
            where job = %s
        """, (started, type(error).__name__, job))


def read_key(path: Path) -> str:
    """The key file must be readable by this worker's own user alone (FR-028a)."""
    mode = path.stat().st_mode
    if mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise PermissionError(f"{path} is readable by others (mode {oct(mode & 0o777)}): chmod 600 it")
    return path.read_text().strip()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    key = read_key(Path(os.environ["ORACLE_KEY_FILE"]))
    log.info("settle.event_brokers %s", ",".join(delivering_brokers()) or "none")  # a misspelt name stops it here
    chain_id = int(os.environ["ESCROW_CHAIN_ID"])
    version = int(os.environ.get("ESCROW_VERSION", "1"))
    if chain_id in TRON_CHAIN_IDS and os.environ.get("ENABLE_TRON") != "true":
        raise SystemExit("Tron is switched off: set ENABLE_TRON=true in this worker's env (spec 007)")
    if chain_id in TRON_CHAIN_IDS:
        # TRONGRID_API_KEY: TronGrid rate-limits keyless callers; RPC_URL is this network's TronGrid endpoint.
        client = Tron(HTTPProvider(os.environ["RPC_URL"], api_key=os.environ.get("TRONGRID_API_KEY")))
        escrow = TronEscrow(client, os.environ["ESCROW_ADDRESS"], chain_id, key, version,
                            os.environ.get("NETWORK_KEY"))
        oracle = escrow.owner
    else:
        account = Account.from_key(key)
        # RPC_URL: this network's node. BASE_SEPOLIA_RPC_URL is the name Stage 2's env file already carries.
        w3 = Web3(Web3.HTTPProvider(os.environ.get("RPC_URL") or os.environ["BASE_SEPOLIA_RPC_URL"]))
        # NETWORK_KEY: a second market on the same chain, e.g. `42161-usdt`; unset, the chain id names it.
        escrow = Escrow(w3, os.environ["ESCROW_ADDRESS"], chain_id, account, version, os.environ.get("NETWORK_KEY"))
        oracle = account.address
    log.info("settle.started network=%s oracle=%s escrow=%s version=%s",
             escrow.network, oracle, escrow.address, escrow.version)
    alerts = Alerts(os.environ.get("SENTRY_DSN"))
    sign = os.environ.get("SIGN_AUTHORIZATIONS", "1") == "1"
    log.info("settle.signing network=%s on=%s", escrow.network, sign)
    if os.environ.get("METRICS_PORT"):
        try:  # a port already taken costs the metrics, never the worker
            start_http_server(int(os.environ["METRICS_PORT"]), addr=os.environ.get("LISTEN_HOST") or "127.0.0.1")
        except OSError:
            log.exception("settle.metrics_listen_failed port=%s", os.environ["METRICS_PORT"])
    # Held for life, and every pass runs on it: once it is lost the next statement fails (spec 012 research R9).
    conn = hold_lock(os.environ["DATABASE_URL_SETTLE"], escrow.network, alerts)
    # Kubernetes runs this as PID 1, which ignores SIGTERM without a handler: stop after the pass in hand.
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    registered = False
    while not stopping.is_set():
        ensure_held(conn, escrow.network)
        started = datetime.now(UTC)
        try:
            if not registered:
                register(conn, escrow)
                registered = True
            try:
                with PASS_SECONDS.labels(escrow.network).time():
                    run = run_once(conn, escrow, started, sign, alerts)
                count_actions(escrow.network, run)
                heartbeat(conn, escrow, started, None)
                PASSES.labels(escrow.network, "ok").inc()
                LAST_OK.labels(escrow.network).set_to_current_time()  # ok passes only: a failing worker goes stale
            except Exception as error:
                PASSES.labels(escrow.network, "failed").inc()
                heartbeat(conn, escrow, started, error)
                log.exception("settle.run_failed")
            if isinstance(escrow, TronEscrow):
                spent = escrow.drain_costs()
                try:  # bookkeeping: a refused row never marks the pass that settled as failed
                    record_tron_costs(conn, spent)
                except psycopg.Error:
                    log.exception("settle.costs_unrecorded sun=%s", spent)
            # After settling, never before: a slow read here never delays a verdict reaching the chain.
            record_health(conn, escrow, datetime.now(UTC), alerts)
        except psycopg.Error:
            log.exception("settle.database_unreachable")  # the next pass's ensure_held exits if the lock is gone
        stopping.wait(POLL_SECONDS)
    log.info("settle.stopped network=%s", escrow.network)


def count_actions(network: str, run: Run) -> None:
    for action, n in asdict(run).items():
        if isinstance(n, int) and n:
            ACTIONS.labels(network, action).inc(n)


def _rows(conn: psycopg.Connection, sql: str, params: tuple = ()) -> list[dict]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def _execute(conn: psycopg.Connection, sql: str, params: tuple) -> None:
    with conn.cursor() as cur:
        cur.execute(sql, params)


if __name__ == "__main__":
    main()

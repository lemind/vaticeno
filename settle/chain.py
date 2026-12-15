"""The escrow, as the settlement worker sees it (003 T333): read a stake, sign an open authorization, settle.

Nothing here can move funds except `settle`, and the contract itself refuses a second settlement (FR-026).
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from eth_account import Account
from eth_account.messages import encode_typed_data
from eth_account.signers.local import LocalAccount
from web3 import Web3
from web3.contract import Contract
from web3.exceptions import ContractLogicError, TransactionNotFound

# Escrow.Outcome and Escrow.State, in the contract's own order.
OUTCOMES = {"hit": 1, "miss": 2, "void": 3}
OUTCOME_NAMES = ["none", "hit", "miss", "void"]
STATES = ["None", "Open", "Matched", "Settled", "Paid", "Voided", "Refunded", "Expired"]
# A stake in one of these has had its verdict already, or never needed one.
SETTLED_STATES = {"Settled", "Paid", "Voided", "Refunded"}

# Only the functions the worker calls, the same in v1 and v2 (contracts/src/Escrow.sol, EscrowV2.sol).
ESCROW_ABI = [
    {"type": "function", "name": "domainSeparator", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "bytes32"}]},
    {"type": "function", "name": "oracle", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "address"}]},
    {"type": "function", "name": "acceptanceCloses", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint64"}]},
    {"type": "function", "name": "timeout", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint64"}]},
    {"type": "function", "name": "stakesOf", "stateMutability": "view",
     "inputs": [{"name": "claimHash", "type": "bytes32"}], "outputs": [{"name": "", "type": "uint256[]"}]},
    {"type": "function", "name": "stakes", "stateMutability": "view",
     "inputs": [{"name": "", "type": "uint256"}],
     "outputs": [
         {"name": "claimHash", "type": "bytes32"}, {"name": "maker", "type": "address"},
         {"name": "taker", "type": "address"}, {"name": "amount", "type": "uint128"},
         {"name": "deadline", "type": "uint64"}, {"name": "offerExpiry", "type": "uint64"},
         {"name": "settledAt", "type": "uint64"}, {"name": "makerSaysHit", "type": "bool"},
         {"name": "state", "type": "uint8"}, {"name": "outcome", "type": "uint8"},
     ]},
    # v2 only: the token and the two counters that add up to everything it owes (007-escrow-v2, FR-022c).
    {"type": "function", "name": "token", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "address"}]},
    {"type": "function", "name": "lockedTotal", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint256"}]},
    {"type": "function", "name": "creditTotal", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint256"}]},
    # Anyone may call these three; the worker does, so nobody has to (003 FR-031b, FR-030).
    *[{"type": "function", "name": name, "stateMutability": "nonpayable",
       "inputs": [{"name": "id", "type": "uint256"}], "outputs": []} for name in ("payout", "refund", "expire")],
    {"type": "function", "name": "settlementWindow", "stateMutability": "view", "inputs": [],
     "outputs": [{"name": "", "type": "uint64"}]},
    {"type": "function", "name": "settle", "stateMutability": "nonpayable",
     "inputs": [{"name": "id", "type": "uint256"}, {"name": "outcome", "type": "uint8"},
                {"name": "evidenceRef", "type": "bytes32"}], "outputs": []},
    # A verdict corrected inside the hold: the referee refunds both sides (spec 011, ADR 015).
    {"type": "function", "name": "voidStake", "stateMutability": "nonpayable",
     "inputs": [{"name": "id", "type": "uint256"}, {"name": "reasonCode", "type": "uint8"},
                {"name": "evidenceRef", "type": "bytes32"}], "outputs": []},
]


BALANCE_OF_ABI = [
    {"type": "function", "name": "balanceOf", "stateMutability": "view",
     "inputs": [{"name": "owner", "type": "address"}], "outputs": [{"name": "", "type": "uint256"}]},
]


@dataclass(frozen=True)
class Holdings:
    oracle_gas_wei: int
    escrow_usdc: int
    owed_usdc: int


class ChainMismatch(Exception):
    """The chain, the contract or the key is not the one this worker was configured for (FR-028a)."""


def claim_hash(slug: str) -> bytes:
    """keccak-256 of the slug: the one place it is computed (data-model → settlement_outbox)."""
    return Web3.keccak(text=slug)


def evidence_ref(resolution_id: str) -> bytes:
    """What the chain records as the verdict's evidence: the hash of the resolution row's id."""
    return Web3.keccak(text=resolution_id)


def correction_ref(correction_id: str) -> bytes:
    """What a void records as its evidence: the hash of "correction:" and the correction row's id (spec 011). The claim
    page prints that text, so anyone can match the Voided event to the correction."""
    return Web3.keccak(text=f"correction:{correction_id}")


@dataclass(frozen=True)
class Stake:
    id: int
    claim_hash: bytes
    deadline: int
    state: str
    offer_expiry: int = 0
    settled_at: int = 0
    outcome: str = "none"  # the verdict the chain holds: none, hit, miss or void


@dataclass(frozen=True)
class Observation:
    """The chain events step's reads (spec 012), all at one block."""
    block_number: int
    block_hash: str
    block_time: int
    stakes: dict[int, Stake]
    listed: dict[bytes, list[int]]  # claim hash → its stake ids
    stopped: str | None = None  # why the reads stopped early; what was read before it still counts


def read_each(hashes: list[bytes], stake_ids: list[int], list_of, stake_of):
    """Claims' stake lists, then stakes, one by one; a failure keeps what was read before it, so a rate limit
    partway still moves the step on. A failure on the very first read raises, as before (spec 012 R13)."""
    listed: dict[bytes, list[int]] = {}
    stakes: dict[int, Stake] = {}
    try:
        for h in hashes:
            listed[h] = list_of(h)
        for i in stake_ids:
            stakes[i] = stake_of(i)
    except Exception as error:  # noqa: BLE001 — returned with the reads so far; the caller logs it
        if not listed and not stakes:
            raise
        return listed, stakes, str(error)
    return listed, stakes, None


class Escrow:
    def __init__(self, w3: Web3, address: str, chain_id: int, account: LocalAccount, version: int = 1,
                 network: str | None = None):
        # Checked once at start, then before every send: a wrong chain or a wrong key stops the worker.
        if w3.eth.chain_id != chain_id:
            raise ChainMismatch(f"connected to chain {w3.eth.chain_id}, configured for {chain_id}")
        self.w3 = w3
        self.chain_id = chain_id
        self.account = account
        self.address = Web3.to_checksum_address(address)
        self.contract: Contract = w3.eth.contract(address=self.address, abi=ESCROW_ABI)
        oracle = self.contract.functions.oracle().call()
        if oracle != account.address:
            raise ChainMismatch(f"the contract's oracle is {oracle}, this key is {account.address}")
        # v2 signs as version "2" (007-escrow-v2): a wrong version would sign authorizations the contract refuses.
        self.version = version
        if self._typed(b"\0" * 32, 0, 0).header != bytes(self.contract.functions.domainSeparator().call()):
            raise ChainMismatch(f"the contract at {self.address} is not escrow version {version} on chain {chain_id}")
        # The outbox's and the health row's name for this market: the chain id as text, or `42161-usdt` (0025).
        self.network = network or str(chain_id)
        if self.network.split("-")[0] != str(chain_id):
            raise ChainMismatch(f"market {self.network} is not on chain {chain_id}")
        self._token: Contract | None = None  # v2's token, immutable: read once, on the first health pass
        self.acceptance_closes: int = self.contract.functions.acceptanceCloses().call()
        self.timeout: int = self.contract.functions.timeout().call()
        self.settlement_window: int = self.contract.functions.settlementWindow().call()
        self._next_nonce = 0
        self._sent: dict[int, str] = {}  # nonce → hash, this process's sends not yet counted by the node

    def sign_open(self, hash_: bytes, deadline: int, valid_until: int) -> str:
        """The EIP-712 authorization `Escrow.open` checks (FR-031a), bound to this contract and chain."""
        message = self._typed(hash_, deadline, valid_until)
        return "0x" + Account.sign_message(message, self.account.key).signature.hex().removeprefix("0x")

    def _typed(self, hash_: bytes, deadline: int, valid_until: int):
        return encode_typed_data(full_message={
            "types": {
                "EIP712Domain": [
                    {"name": "name", "type": "string"},
                    {"name": "version", "type": "string"},
                    {"name": "chainId", "type": "uint256"},
                    {"name": "verifyingContract", "type": "address"},
                ],
                "OpenAuthorization": [
                    {"name": "claimHash", "type": "bytes32"},
                    {"name": "deadline", "type": "uint64"},
                    {"name": "validUntil", "type": "uint64"},
                ],
            },
            "primaryType": "OpenAuthorization",
            "domain": {
                "name": "Vaticeno Escrow", "version": str(self.version),
                "chainId": self.chain_id, "verifyingContract": self.address,
            },
            "message": {"claimHash": hash_, "deadline": deadline, "validUntil": valid_until},
        })

    def stakes_of(self, hash_: bytes) -> list[Stake]:
        return [self.stake(int(i)) for i in self.contract.functions.stakesOf(hash_).call()]

    def stake(self, stake_id: int, block: int | str = "latest") -> Stake:
        return _stake(stake_id, self.contract.functions.stakes(stake_id).call(block_identifier=block))

    def observe(self, stake_ids: list[int], hashes: list[bytes]):
        """Stakes and claims' stake lists, all read at the finalized block (spec 012 R13): a state a reorganisation
        could take back is never recorded. A node that no longer keeps that block's state raises."""
        block = self.w3.eth.get_block("finalized")
        number = int(block["number"])
        listed, stakes, stopped = read_each(
            hashes, stake_ids,
            lambda h: [int(i) for i in self.contract.functions.stakesOf(h).call(block_identifier=number)],
            lambda i: self.stake(i, number))
        return Observation(number, "0x" + bytes(block["hash"]).hex(), int(block["timestamp"]), stakes, listed,
                           stopped)

    def send_void(self, stake: Stake, code: int, evidence: bytes,
                  record: Callable[[str], None] | None = None) -> str | None:
        """Void one settled stake inside its hold, refunding both sides (spec 011). Asked first and sent only if the
        contract would accept it; None when it would not (the hold ended, someone voided first)."""
        if self.w3.eth.chain_id != self.chain_id:
            raise ChainMismatch("the chain changed under the worker")
        # The simulation refuses a stake no longer Settled or past its hold, so no separate re-read is needed.
        fn = self.contract.functions.voidStake(stake.id, code, evidence)
        try:
            fn.call({"from": self.account.address})
        except ContractLogicError:  # refused: not now; the caller reads the stake again. A node error raises.
            return None
        return self._send(fn, record)

    @property
    def ledger_address(self) -> str:
        """The contract as the void ledger names it: a market's contract can be replaced, and stake ids restart."""
        return self.address.lower()

    def send_settle(self, stake: Stake, outcome: str, evidence: bytes,
                    record: Callable[[str], None] | None = None) -> str:
        """Send the settlement of one stake and return its hash at once; `wait_mined` confirms it. The worker
        builds this itself from the claim and the verdict, never from a payload it was handed (FR-028a)."""
        if self.w3.eth.chain_id != self.chain_id:
            raise ChainMismatch("the chain changed under the worker")
        current = self.stake(stake.id)
        if current.state != "Matched" or current.claim_hash != stake.claim_hash:
            raise ChainMismatch(f"stake {stake.id} is {current.state}, not the matched stake that was read")
        # A settle the contract refuses now raises in `_send`'s gas estimate, before anything is signed or sent.
        return self._send(self.contract.functions.settle(stake.id, OUTCOMES[outcome], evidence), record)

    def chain_time(self) -> int:
        """The latest block's time: the contract judges every deadline by it, not by this machine's clock."""
        return int(self.w3.eth.get_block("latest")["timestamp"])

    def due_action(self, stake: Stake, now: int) -> str | None:
        """What anyone may now call on this stake, by the contract's own rules: pay out after the hold, refund
        a matched stake at the timeout, return an offer nobody took."""
        if stake.state == "Settled" and now >= stake.settled_at + self.settlement_window:
            return "payout"
        if stake.state == "Matched" and now >= stake.deadline + self.timeout:
            return "refund"
        if stake.state == "Open" and now >= stake.offer_expiry:
            return "expire"
        return None

    def send_finish(self, action: str, stake_id: int) -> str | None:
        """Payout, refund or expire, asked first and sent only if the contract would accept it, so a stake someone
        else finished a moment ago costs no gas. Returns the transaction hash, or None when there was nothing to do."""
        fn = getattr(self.contract.functions, action)(stake_id)
        try:
            fn.call({"from": self.account.address})
        except ContractLogicError:  # refused: not now. A node error raises, and the caller moves on.
            return None
        return self._send(fn)

    def _send(self, fn, record: Callable[[str], None] | None = None) -> str:
        """Build, check the target, sign and broadcast one escrow call; its hash returns at once and `wait_mined`
        confirms it. The one send path for settle, void and finish. `record` stores the hash before the broadcast,
        so a crash in between leaves a hash to wait on rather than a send nobody knows of."""
        tx = fn.build_transaction({"from": self.account.address, "nonce": self._nonce(), "chainId": self.chain_id})
        if Web3.to_checksum_address(tx["to"]) != self.address:
            raise ChainMismatch("the transaction is not addressed to the escrow")
        signed = self.account.sign_transaction(tx)
        tx_hash = "0x" + bytes(signed.hash).hex()
        if record:
            record(tx_hash)
        self.w3.eth.send_raw_transaction(signed.raw_transaction)
        self._next_nonce = tx["nonce"] + 1
        self._sent[tx["nonce"]] = tx_hash
        return tx_hash

    def wait_mined(self, tx_hash: str) -> None:
        receipt = self.w3.eth.wait_for_transaction_receipt(tx_hash, timeout=120)
        if receipt["status"] != 1:
            raise RuntimeError(f"settle reverted in {tx_hash}")

    def in_flight(self, tx_hash: str) -> bool:
        """Sent and not mined yet. A transaction the node no longer knows is not in flight."""
        try:
            return self.w3.eth.get_transaction(tx_hash)["blockNumber"] is None
        except TransactionNotFound:
            return False

    def holdings(self) -> Holdings:
        """v2: the oracle's gas, the escrow's token balance, and what it owes (live stakes plus unwithdrawn credits)."""
        if self._token is None:
            self._token = self.w3.eth.contract(address=self.contract.functions.token().call(), abi=BALANCE_OF_ABI)
        return Holdings(
            oracle_gas_wei=self.w3.eth.get_balance(self.account.address),
            escrow_usdc=self._token.functions.balanceOf(self.address).call(),
            owed_usdc=self.contract.functions.lockedTotal().call() + self.contract.functions.creditTotal().call(),
        )

    def _nonce(self) -> int:
        pending = self.w3.eth.get_transaction_count(self.account.address, "pending")
        for nonce in [n for n in self._sent if n < pending]:
            del self._sent[nonce]
        if pending >= self._next_nonce:
            return pending
        # Our transaction at the node's next nonce is unknown to it: dropped, so the nonce is free again and every
        # later send would wait behind the gap (T1256p). Reusing it can never send twice: one nonce mines once.
        dropped = pending in self._sent and not self._known(self._sent[pending])
        # HACK(base-sepolia-rpc): OBSERVED 2026-10-19 in the end-to-end run: the public RPC is several nodes and
        # one may answer a block behind, so a count below ours is trusted only for a send it no longer knows.
        # REVISIT: if the worker moves to a single dedicated RPC node.
        return pending if dropped else self._next_nonce

    def _known(self, tx_hash: str) -> bool:
        try:
            self.w3.eth.get_transaction(tx_hash)
        except TransactionNotFound:
            return False
        return True


def _stake(stake_id: int, row) -> Stake:
    """The `stakes(id)` getter's tuple, the same on EVM and Tron."""
    return Stake(id=stake_id, claim_hash=bytes(row[0]), deadline=int(row[4]), state=STATES[row[8]],
                 offer_expiry=int(row[5]), settled_at=int(row[6]), outcome=OUTCOME_NAMES[row[9]])

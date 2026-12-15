"""The escrow on Tron, as the settlement worker sees it (spec 007, ADR 010): the same calls as `settle.chain.Escrow`,
sent through `tronpy` instead of web3. The open authorization is signed exactly as on EVM (EIP-712 with Tron's
chain id and the contract's 20-byte address), and checked by the contract's own `ecrecover`.

What differs on Tron: addresses are `T…` on the wire, the sender pays in energy and bandwidth (burned TRX, capped by
`fee_limit`), and a transaction that runs out of energy is mined as failed, never as a verdict.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable

from eth_abi import decode, encode
from eth_account import Account
from eth_account.messages import encode_typed_data
from tronpy import Tron
from tronpy.exceptions import AddressNotFound, TransactionNotFound
from tronpy.keys import PrivateKey, to_base58check_address, to_hex_address

from settle.chain import (
    BALANCE_OF_ABI,
    ESCROW_ABI,
    OUTCOMES,
    ChainMismatch,
    Escrow,
    Holdings,
    Observation,
    Stake,
    _stake,
    read_each,
)

# `stakes(uint256)`'s outputs, in ESCROW_ABI's order.
STAKE_TYPES = ["bytes32", "address", "address", "uint128", "uint64", "uint64", "uint64", "bool", "uint8", "uint8"]

TRON_MAINNET = 728126428
TRON_CHAIN_IDS = {3448148188, TRON_MAINNET}  # Nile and mainnet: their chain id picks this adapter

# The most TRX one worker transaction may burn, in sun (1 TRX = 1,000,000 sun). UNRECONCILED until T711a estimates
# each call against mainnet; Tron's HTTP API defaults the limit to 0, so it is always set (ADR 010).
FEE_LIMIT_SUN = int(os.environ.get("TRON_FEE_LIMIT_SUN", str(100 * 1_000_000)))
CONFIRM_SECONDS = 120
# Dollars per TRX for the cost rows: the worker calls no price service (003 FR-028). UNRECONCILED; set in its env.
TRX_USD = float(os.environ.get("TRX_USD", "0.25"))


def to_hex20(address: str) -> str:
    """`T…` or `41…` → `0x…` (20 bytes), the form EIP-712 and the outbox use."""
    return "0x" + to_hex_address(address)[2:]


class TronEscrow:
    def __init__(self, client: Tron, address: str, chain_id: int, key: str, version: int = 2,
                 network: str | None = None):
        if version != 2:
            raise ChainMismatch("only escrow version 2 runs on Tron")
        self.client = client
        self.chain_id = chain_id
        self.version = version
        self.key = PrivateKey(bytes.fromhex(key.removeprefix("0x")))
        self.owner = self.key.public_key.to_base58check_address()
        self.address = to_base58check_address(address)
        self.hex_address = to_hex20(self.address)
        self.contract = client.get_contract(self.address)
        self.contract.abi = ESCROW_ABI
        oracle = to_base58check_address(self.contract.functions.oracle())
        if oracle != self.owner:
            raise ChainMismatch(f"the contract's oracle is {oracle}, this key is {self.owner}")
        # The domain carries the chain id the contract reads from `block.chainid`: a wrong one signs nothing valid.
        if self._typed(b"\0" * 32, 0, 0).header != bytes(self.contract.functions.domainSeparator()):
            raise ChainMismatch(f"the contract at {self.address} is not escrow version 2 on chain {chain_id}")
        # The outbox's name for the market, as Node names it (src/wager/networks.ts): `-usdt` where the token is USDT.
        self.network = network or (f"{chain_id}-usdt" if chain_id == TRON_MAINNET else str(chain_id))
        if self.network.split("-")[0] != str(chain_id):
            raise ChainMismatch(f"market {self.network} is not on chain {chain_id}")
        self._token = None
        self.acceptance_closes: int = int(self.contract.functions.acceptanceCloses())
        self.timeout: int = int(self.contract.functions.timeout())
        self.settlement_window: int = int(self.contract.functions.settlementWindow())
        self._spent_sun: list[int] = []  # TRX burned per mined transaction, failed ones too; the worker records them

    def sign_open(self, hash_: bytes, deadline: int, valid_until: int) -> str:
        message = self._typed(hash_, deadline, valid_until)
        signed = Account.sign_message(message, "0x" + self.key.hex())
        return "0x" + signed.signature.hex().removeprefix("0x")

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
                "chainId": self.chain_id, "verifyingContract": self.hex_address,
            },
            "message": {"claimHash": hash_, "deadline": deadline, "validUntil": valid_until},
        })

    def stakes_of(self, hash_: bytes) -> list[Stake]:
        return [self.stake(int(i)) for i in self.contract.functions.stakesOf(hash_)]

    def stake(self, stake_id: int) -> Stake:
        return _stake(stake_id, self.contract.functions.stakes(stake_id))

    def observe(self, stake_ids: list[int], hashes: list[bytes]):
        """Through the solidity node, which serves only solidified (final) state; its block is fetched after the
        reads, so the recorded block is never older than the state it describes (spec 012 data-model)."""
        listed, stakes, stopped = read_each(
            hashes, stake_ids,
            lambda h: [int(i) for i in self._solid("stakesOf(bytes32)", encode(["bytes32"], [h]), ["uint256[]"])[0]],
            lambda i: _stake(i, self._solid("stakes(uint256)", encode(["uint256"], [i]), STAKE_TYPES)))
        block = self.client.provider.make_request("walletsolidity/getnowblock", {})
        header = block["block_header"]["raw_data"]
        return Observation(int(header["number"]), "0x" + block["blockID"], int(header["timestamp"]) // 1000,
                           stakes, listed, stopped)

    def _solid(self, signature: str, parameter: bytes, types: list[str]) -> tuple:
        reply = self.client.provider.make_request("walletsolidity/triggerconstantcontract", {
            "owner_address": self.owner,
            "contract_address": self.address,
            "function_selector": signature,
            "parameter": parameter.hex(),
            "visible": True,
        })
        if not reply.get("result", {}).get("result") or not reply.get("constant_result"):
            raise RuntimeError(f"solidity node refused {signature}: {reply}")
        return decode(types, bytes.fromhex(reply["constant_result"][0]))

    def send_void(self, stake: Stake, code: int, evidence: bytes,
                  record: Callable[[str], None] | None = None) -> str | None:
        """As on EVM (spec 011): asked first, since a refused call costs no TRX; None when the contract would refuse."""
        parameter = encode(["uint256", "uint8", "bytes32"], [stake.id, code, evidence])
        if not self._would_succeed("voidStake(uint256,uint8,bytes32)", parameter):
            return None
        return self._send(self.contract.functions.voidStake(stake.id, code, evidence), record)

    @property
    def ledger_address(self) -> str:
        return self.hex_address.lower()

    def send_settle(self, stake: Stake, outcome: str, evidence: bytes,
                    record: Callable[[str], None] | None = None) -> str:
        current = self.stake(stake.id)
        if current.state != "Matched" or current.claim_hash != stake.claim_hash:
            raise ChainMismatch(f"stake {stake.id} is {current.state}, not the matched stake that was read")
        parameter = encode(["uint256", "uint8", "bytes32"], [stake.id, OUTCOMES[outcome], evidence])
        if not self._would_succeed("settle(uint256,uint8,bytes32)", parameter):
            raise RuntimeError(f"the contract refuses to settle stake {stake.id} now")  # retried, no TRX burned
        return self._send(self.contract.functions.settle(stake.id, OUTCOMES[outcome], evidence), record)

    def chain_time(self) -> int:
        block = self.client.get_latest_block()
        return int(block["block_header"]["raw_data"]["timestamp"]) // 1000

    # The contract's own rules, the same function as on EVM: one place to change them.
    due_action = Escrow.due_action

    def send_finish(self, action: str, stake_id: int) -> str | None:
        """Asked first with a constant call, sent only if the contract would accept it: a refused call costs no TRX."""
        if not self._would_succeed(f"{action}(uint256)", encode(["uint256"], [stake_id])):
            return None
        return self._send(getattr(self.contract.functions, action)(stake_id))

    def wait_mined(self, tx_hash: str) -> None:
        """Mined and succeeded. OUT_OF_ENERGY or a revert raises, so the worker retries next run (ADR 010)."""
        deadline = time.monotonic() + CONFIRM_SECONDS
        while True:
            try:
                info = self.client.get_transaction_info(tx_hash.removeprefix("0x"))
                if info.get("blockNumber") is not None:
                    break
            except TransactionNotFound:
                pass
            if time.monotonic() > deadline:
                raise RuntimeError(f"{tx_hash} not mined after {CONFIRM_SECONDS}s")
            time.sleep(3)
        self._spent_sun.append(int(info.get("fee", 0)))  # energy and bandwidth, burned even when the call failed
        result = info.get("receipt", {}).get("result", "SUCCESS")
        # A failed transaction may say so only at the top level (T1256p): either one fails it.
        if result != "SUCCESS" or info.get("result") == "FAILED":
            raise RuntimeError(f"{tx_hash} failed on chain: {result} {info.get('result', '')}".strip())

    def drain_costs(self) -> list[int]:
        spent, self._spent_sun = self._spent_sun, []
        return spent

    def in_flight(self, tx_hash: str) -> bool:
        txid = tx_hash.removeprefix("0x")
        try:
            return self.client.get_transaction_info(txid).get("blockNumber") is None
        except TransactionNotFound:
            try:
                self.client.get_transaction(txid)
                return True  # broadcast, not yet in a block
            except TransactionNotFound:
                return False

    def holdings(self) -> Holdings:
        """The oracle's TRX (in sun, in the gas column), the escrow's USDT, and what it owes."""
        if self._token is None:
            self._token = self.client.get_contract(to_base58check_address(self.contract.functions.token()))
            self._token.abi = BALANCE_OF_ABI  # never the ABI a token stored on chain, or did not
        try:
            trx = self.client.get_account_balance(self.owner)
        except AddressNotFound:  # an oracle never sent TRX does not exist on chain yet: no TRX, so the alert says so
            trx = 0
        return Holdings(
            oracle_gas_wei=int(trx * 1_000_000),
            escrow_usdc=int(self._token.functions.balanceOf(self.address)),
            owed_usdc=int(self.contract.functions.lockedTotal()) + int(self.contract.functions.creditTotal()),
        )

    def _send(self, call, record: Callable[[str], None] | None = None) -> str:
        # The call comes from `self.contract`, bound to the escrow's address at start: it can be sent nowhere else.
        # `record` stores the id before the broadcast, as on EVM.
        signed = call.with_owner(self.owner).fee_limit(FEE_LIMIT_SUN).build().sign(self.key)
        txid = "0x" + signed.txid
        if record:
            record(txid)
        signed.broadcast()
        return txid

    def _would_succeed(self, signature: str, parameter: bytes) -> bool:
        reply = self.client.provider.make_request("wallet/triggerconstantcontract", {
            "owner_address": self.owner,
            "contract_address": self.address,
            "function_selector": signature,
            "parameter": parameter.hex(),
            "visible": True,
        })
        result = reply.get("result", {})
        # HACK(tron): SPECULATIVE: a revert is taken to come back as ret FAILED or CONTRACT_EXE_ERROR; anything else
        # (SERVER_BUSY, OTHER_ERROR, an empty reply) is the node's trouble, retried. See settlement-review.md F5.
        # REVISIT: when Nile shows a real refusal's reply.
        if result.get("code") == "CONTRACT_EXE_ERROR":
            return False
        if not result.get("result"):
            raise RuntimeError(f"node did not run {signature}: {result}")
        ret = reply.get("transaction", {}).get("ret") or [{}]
        return ret[0].get("ret") != "FAILED"

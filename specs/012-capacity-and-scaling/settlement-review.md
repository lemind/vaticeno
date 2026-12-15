# Settlement transaction lifecycle: independent review (T1256n, 2026-12-14)

A fresh agent with only `settle/worker.py`, `settle/chain.py`, `settle/tron.py` and the escrow contracts
(`contracts/src/Escrow.sol`, `EscrowV2.sol`); it also read `hold_lock` in `settle/lock.py` to confirm autocommit.
Read only, nothing run; what web3 and tronpy raise is inferred. Reported as written (ADR 016), lightly formatted.
The author checked F1 and F2 against the code afterwards (notes in *italics*). This code predates spec 012.

**Fixed the same day (T1256p)**, each with a test that fails on the old code:

| # | What changed |
|---|---|
| F1 | A send whose nonce the node no longer knows frees it: the next send reuses it (one nonce mines once, so never twice). A void still unconfirmed with under 24 hours of its hold left alerts once (`void_stuck`, migration 0036). |
| F2 | Each settlement row fails on its own, logged and alerted (`settle_row_failed`); the matched and settle steps are isolated like the void step. The missing-deadline row is unreachable: a claim with no deadline is expired, never locked (`src/lifecycle/lock.ts`), the wager path requires one, and 0001's trigger freezes the field once locked. Production, read only on 2026-12-14: 0 of 207 settlement rows. |
| F5 | Only a revert counts as a refusal; a node error raises and is retried. A void refused because the hold ended during the pass is recorded late, with no call to the guardian. |
| F6 | Not a defect on EVM: the gas estimate already refuses a settle that would revert. On Tron the settle is now asked first. |
| F7 | The hash (Tron: the id) is stored before the broadcast, for settles and voids. |
| F8 | A Tron transaction failed only at the top level now fails. |

Not fixed: F3 (a settle undone by a reorg after its receipt; re-reading sent rows would add a state, and these
chains' sequencers make it unlikely), F4 (a comment in the deployed, verified contract source; editing it would
break the match), F9 (v1 is deployed and immutable).

**Summary.** The contract is the double-spend guard: settle and void only act on a Matched or Settled stake, payout
only on Settled; void only before `settledAt + window`, payout only at or after it (EscrowV2.sol:259-315). No two
transactions can both move money for one stake. The findings are stalls and wrong outcomes, not duplicate transfers.

## Findings

| # | Severity | Where | Defect and failure | Confidence |
|---|---|---|---|---|
| F1 | should-fix, close to a blocker | chain.py:246-254, 278-281; worker.py:139-141, 211-212, 369-370 | The nonce is `max(_next_nonce, pending count)`, kept in memory, never reset; no fee bump or replacement. A transaction accepted then dropped leaves a nonce gap: every later send queues behind it until a restart. Meanwhile a void returns silently, a settle counts as "retrying" and the pass reports ok, so nothing goes stale. A corrected verdict's void can miss the 72-hour hold (`void_late` fires only after) and the wrong side is paid; a stuck settle reaches the timeout and its stakes refund instead of paying out. *Checked: the gap is real; a restart clears it.* | plausible (needs a dropped transaction) |
| F2 | should-fix | worker.py:76-82, 288-297, 349 | Only the void step is isolated. A non-chain exception in `record_matched` or `settle_confirmed` aborts the whole pass, e.g. a pending outbox row whose claim has no deadline (`deadline_at` is nullable, the query does not filter it): voids, payouts, refunds and expiries stop for that network. A tronpy error outside `CHAIN_ERRORS` would do the same. *Checked: the abort path is real; whether such a row can exist was not shown.* | abort path confirmed |
| F3 | should-fix | chain.py:256-259; worker.py:394-395 | A row is `sent` after one receipt and only `pending` rows are re-read: a settle undone by a reorg and never re-included leaves the stake Matched, refunded at the timeout. The void path re-reads the chain each pass and recovers. | plausible, unlikely on these L2s |
| F4 | note | EscrowV2.sol:461-465 | The comment says "Reverting here undoes the transfer too", but the code returns false and the caller credits the amount: a token whose transfer moves other than `value` would pay and credit. Not possible with the pinned USDC, USDT0 and Tron USDT on mainnet; possible on unpinned testnet tokens. | confirmed by reading |
| F5 | note | chain.py:200-203, 240-243; worker.py:160, 224-231 | Any RPC error in simulation reads as "the contract refuses", so a void raises a false "the guardian must void by hand" alert; `now` is read once per pass, so a void tried just after the hold gets the same alert with a deadline already past. | confirmed by reading |
| F6 | note | chain.py:211-219; tron.py:151-155; worker.py:350 | Settle is sent without a simulation: one that will revert (machine clock vs chain time) is resent every 60 s, burning gas or TRX. | plausible |
| F7 | note | chain.py:252; tron.py:220; worker.py:234-237, 386-389 | The hash is recorded only after the send returns: after an unclear send or a crash a duplicate goes out and reverts BadState (safe for money), and on a void raises a false `void_failed` alert. Recording the signed hash before broadcast would close it. | confirmed by reading |
| F8 | note | tron.py:184 | A missing `receipt.result` counts as success; `info["result"] == "FAILED"` is not checked. | plausible |
| F9 | note | Escrow.sol:346-357 (v1) | If the token refuses one party, the whole void or refund reverts for both sides. Only matters while v1 holds money. | confirmed by reading |

## The seven situations

| Situation | Verdict |
|---|---|
| 1. Normal send | safe: settle re-reads the stake as Matched; void and finish are simulated; each send waits for its receipt |
| 2. Unclear RPC result | safe for money: not recorded, the next pass decides from the chain |
| 3. Resend after it | safe for money; a duplicate reverts (F7); liveness unsafe after a dropped transaction (F1) |
| 4. Already on chain at start or retry | safe |
| 5. Correction in the hold | unsafe on liveness: F1 (a silent stuck void), F2 (one bad row blocks the void step) |
| 6. Void racing a payout | safe: the windows exclude each other and the void step runs before payouts |
| 7. Crash between send and record | safe: the chain is re-read; a duplicate reverts (F7) |

**The reviewer's deploy blockers for real money**: F1 (alert on a void still in flight well before its hold ends;
replace, bump or resync stuck nonces from the node) and F2 (the void step first, or each row isolated).

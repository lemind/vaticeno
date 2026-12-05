// GET /claim/:slug/wager (003 Story 5): the claim, the escrow's terms and the verdict's settlement, rendered
// here; the wagers themselves are read from the chain in the browser, since Node makes no chain calls (FR-027).
import { eq } from 'drizzle-orm';
import { renderStatement } from '../contract/render.js';
import { ContractSchema } from '../contract/schema.js';
import type { Db } from '../db/client.js';
import {
  claims,
  corrections,
  publishedVerdicts,
  resolutions,
  settlementOutbox,
} from '../db/schema.js';
import type { WagerNetwork } from '../wager/networks.js';
import { toTronAddress } from '../wager/tron-address.js';
import { wagerKind } from '../wager/terms.js';
import { html, jsonData, layout, utc } from './html.js';

// The most TRX one of the visitor's own Tron calls may burn, in sun: Tron sets no limit by default (ADR 010).
// UNRECONCILED until spec 007 T711a measures the calls against mainnet.
const TRON_FEE_LIMIT_SUN = 100 * 1_000_000;

const POLICY_URL =
  'https://github.com/lemind/vaticeno/blob/main/docs/settlement-policy.md';

// What the settlement row's state means to someone holding a wager (data-model → settlement_outbox).
const SETTLEMENT_WORDS: Record<string, string> = {
  open: 'no verdict yet',
  pending: 'verdict confirmed by a second price read; being written to the chain',
  held: 'the second price read disagreed, so nothing settles: matched wagers refund at the timeout',
  sent: 'written to the chain',
  no_stake: 'no matched wager to settle',
  failed: 'not settled by the referee: matched wagers refund at the timeout',
};

// `market` picks the network and token (FR-036d): each has its own row, its own escrow and its own offers, and
// the page shows one at a time. Only markets the claim has a row on are offered (rows are written at lock, so
// one switched on later has none); an unknown or absent `market` shows the first of them.
export async function wagerPage(
  db: Db,
  slug: string,
  now: Date,
  networks: WagerNetwork[],
  market?: string,
): Promise<string | null> {
  const [claim] = await db
    .select()
    .from(claims)
    .where(eq(claims.slug, slug))
    .limit(1);
  if (!claim?.contract) return null;
  const contract = ContractSchema.parse(claim.contract);
  const [rows, [resolution], [correction], [published]] = await Promise.all([
    db.select().from(settlementOutbox).where(eq(settlementOutbox.claimId, claim.id)),
    db.select().from(resolutions).where(eq(resolutions.claimId, claim.id)).limit(1),
    db.select().from(corrections).where(eq(corrections.claimId, claim.id)).limit(1),
    db
      .select()
      .from(publishedVerdicts)
      .where(eq(publishedVerdicts.claimId, claim.id))
      .limit(1),
  ]);
  const withRow = networks.filter((n) => rows.some((row) => row.network === n.key));
  // Real money first: the bot's link names the mainnet, so a plain link opens on it, not on the testnet.
  const shown = [...(withRow.length ? withRow : networks)].sort(
    (a, b) => Number(a.testnet) - Number(b.testnet),
  );
  const config = shown.find((n) => n.key === market) ?? shown[0] ?? null;
  const outbox = rows.find((row) => row.network === config?.key);
  const deadline = new Date(contract.deadline_at);
  // The same rule the bot answers by (src/wager/terms.ts).
  const kind = wagerKind({ ...claim, outbox: outbox ?? null }, now);
  // The close the worker signed, from the contract's own acceptanceCloses; none until it has signed.
  const closes = outbox?.authorizedUntil ?? null;
  const statement = renderStatement(contract);
  const head = html`<p class="muted">
      <a href="/claim/${claim.slug}">#${claim.slug}</a> · wager
    </p>
    <h1>${statement}</h1>
    ${
      !config || config.testnet
        ? html`<p class="notice">
            <strong>Testnet only.</strong> Wagers use a test token with no value, on
            ${config ? `the ${config.name} test network` : 'a test network'}. Nothing
            here is real money.
          </p>`
        : ''
    }`;

  if (kind === 'not_price')
    return layout(
      `#${claim.slug} · wager`,
      html`${head}
        <p>This claim can't carry a wager: it has no deadline.</p>`,
    );
  if (!config)
    return layout(
      `#${claim.slug} · wager`,
      html`${head}
        <p>Wagering is not switched on here.</p>`,
    );

  // Served only while acceptance is open; the contract enforces the expiry either way (FR-046).
  const authorization =
    outbox?.openAuthorization &&
    outbox.authorizedUntil &&
    now < outbox.authorizedUntil
      ? outbox.openAuthorization
      : null;
  // The published verdict: a corrected one is what holds now (001 FR-035, ADR 013).
  const verdict = published?.outcome ?? null;
  // Until the script has read the chain it claims nothing; it replaces this line or hides it (FR-043).
  const opening =
    kind === 'not_locked'
      ? html`Wagering opens when the claim locks, ${utc(claim.lockAt)}.`
      : kind === 'closed'
        ? html`Wagering is closed for new offers.`
        : authorization
          ? html`Reading the chain…`
          : html`Wagering opens shortly: the referee is signing this claim's
            permission.`;

  // Each network is its own market: a link per network, the one shown marked (FR-036d).
  const picker =
    shown.length > 1
      ? html`<nav class="networks" aria-label="Network">
          <div class="seg">
            ${shown.map((n) =>
              n.key === config.key
                ? html`<span class="on" aria-current="page">${marketLabel(n)}</span>`
                : html`<a href="/claim/${claim.slug}/wager?network=${n.key}"
                    >${marketLabel(n)}</a
                  >`,
            )}
          </div>
          <p class="muted">
            Each market is its own: an offer is matched and settled only where it was
            made.
          </p>
        </nav>`
      : '';

  const body = html`${head} ${picker}
    <h2>Terms</h2>
    <dl>
      <dt>HIT means</dt>
      <dd>${contract.criterion}</dd>
      <dt>MISS means</dt>
      <dd>${contract.negative_condition}</dd>
      <dt>Contract</dt>
      <dd>
        <a
          href="${
            config.family === 'tron'
              ? `${config.explorer}/contract/${toTronAddress(config.escrow)}/code`
              : `${config.explorer}/address/${config.escrow}#code`
          }"
          rel="noopener"
          target="_blank"
          >the escrow on ${config.explorerName}</a
        >, source code verified ·
        <a
          href="${
            config.family === 'tron'
              ? `${config.explorer}/token20/${toTronAddress(config.token)}`
              : `${config.explorer}/token/${config.token}`
          }"
          rel="noopener"
          target="_blank"
          >the token</a
        >
        on ${config.name}
        <br /><span class="muted"
          >Check any wager there: Read Contract → <code>stakes(number)</code>.
          Addresses in the table link to their own pages.</span
        >
      </dd>
      <dt>Decided by</dt>
      <dd>
        ${contract.source.name}${contract.resolution_method === 'price_feed' ? ', daily UTC close' : ''}
      </dd>
      <dt>Deadline</dt>
      <dd>${utc(deadline)}</dd>
      <dt>Wagering closes</dt>
      <dd>${closes ? utc(closes) : 'set when the referee signs this claim'}</dd>
      <dt>An offer</dt>
      <dd>
        expires <span id="offer-lifetime">after a fixed time</span>, or when wagering
        closes if sooner; then anyone can return it to its maker
      </dd>
      <dt>The winner gets</dt>
      <dd id="payout-rule">twice the stake, minus the fee set at deployment</dd>
      <dt>Largest stake</dt>
      <dd id="max-stake">read from the chain</dd>
      <dt>Payout hold</dt>
      <dd>
        <span id="hold">A fixed time</span> after the verdict reaches the chain.
        During it the referee can void its own mistake, which refunds both sides.
        After it the referee pays it out to the winner's wallet; anyone else can too.
        <a href="${POLICY_URL}" rel="noopener">Settlement policy</a>
      </dd>
      ${
        config.version === 2
          ? html`<dt>How money comes back</dt>
              <dd>
                straight to your wallet when the hold ends; nobody has to press
                anything. Only if ${config.symbol} has frozen your address does it
                wait here, for you to withdraw once it is unfrozen
              </dd>
              <dt>Risks we cannot remove</dt>
              <dd>
                ${config.symbol}'s issuer can freeze an address: a frozen one cannot
                withdraw while it lasts, and the other side is unaffected. If it
                freezes the escrow itself or pauses ${config.symbol}, nobody can
                withdraw until that lifts. If ${config.name} halts, nothing moves
                until it restarts.
                <a href="${POLICY_URL}" rel="noopener">Settlement policy</a>
              </dd>`
          : ''
      }
      <dt>No settlement</dt>
      <dd>
        if no verdict reaches the chain within
        <span id="timeout">a fixed time</span> of the deadline, anyone can refund
        both sides
      </dd>
    </dl>
    <p class="muted">
      Anyone can make an offer on any claim, so a wager is not the author's own.
      Wallets are shown by address.
    </p>

    <h2>Verdict</h2>
    <dl>
      <dt>Vaticeno's verdict</dt>
      <dd>
        ${verdict ? verdict.toUpperCase() : resolution ? 'waiting for a human decision' : 'not yet'}${correction ? html` <span class="muted">corrected</span>` : ''}
      </dd>
      <dt>On the chain</dt>
      <dd>${SETTLEMENT_WORDS[outbox?.state ?? 'open']}</dd>
    </dl>

    <h2>Wagers</h2>
    <p id="paused" class="notice" hidden>
      New offers and accepts are paused by the referee. Every way out still works:
      payout, refund and returning an expired offer.
    </p>
    <p id="chain-error" class="notice" hidden></p>
    <p id="wager-count" class="muted">Reading the chain…</p>
    <noscript
      ><p>
        The wagers are read from the chain in your browser, which needs JavaScript.
      </p></noscript
    >
    <div class="scroll">
      <table class="wagers">
        <thead>
          <tr>
            <th>Wager</th>
            <th>Stake</th>
            <th>Maker</th>
            <th>Taker</th>
            <th>State</th>
            <th></th>
          </tr>
        </thead>
        <tbody id="wagers"></tbody>
      </table>
    </div>

    <div id="wallet-panel" hidden>
      <h2>Your wallet</h2>
      <p>
        <button type="button" id="connect" class="primary">Connect wallet</button>
        <span id="balance" class="muted"></span>
        <button type="button" id="withdraw" hidden>Withdraw</button>
      </p>
      <p class="muted">
        Your own wallet signs every step and pays its network fee in
        ${config.family === 'tron' ? 'TRX' : `${config.name} ETH`}.${
          config.testnet
            ? ` Test ${config.family === 'tron' ? 'TRX' : 'ETH'} comes from a faucet; the test token from the operator.`
            : ''
        }
      </p>
      <form id="offer" class="offer" hidden>
        <fieldset class="side">
          <legend>Your side</legend>
          <label class="pick hit"
            ><input type="radio" name="side" value="hit" checked /><span
              >HIT</span
            ></label
          >
          <label class="pick miss"
            ><input type="radio" name="side" value="miss" /><span>MISS</span></label
          >
        </fieldset>
        <label class="field" for="amount">
          <span>Stake</span>
          <span class="amount">
            <input
              id="amount"
              name="amount"
              inputmode="decimal"
              placeholder="10"
              autocomplete="off"
              required
            />
            <span class="unit">${config.symbol}</span>
          </span>
        </label>
        <button type="submit" class="primary">Make an offer</button>
        <p class="muted hint">
          ${
            config.family === 'tron'
              ? "The first time, TronLink approves the escrow once for all later wagers (an old approval is reset to 0 first, as Tether's USDT requires); then it opens the offer."
              : 'Your wallet approves exactly this amount, if needed, and opens the offer: one confirmation where the wallet can batch, otherwise two.'
          }
        </p>
      </form>
      <p id="offer-closed" class="muted">${opening}</p>
      <p id="tx-status" aria-live="polite"></p>
    </div>
    ${jsonData('wager-data', {
      escrow: config.escrow,
      token: config.token,
      chainId: config.chainId,
      family: config.family,
      ...(config.family === 'tron'
        ? {
            escrowShown: toTronAddress(config.escrow),
            feeLimitSun: TRON_FEE_LIMIT_SUN,
          }
        : {}),
      // The page's name for the token; USDT0 calls itself USD₮0 on chain.
      symbol: config.symbol === 'tokens' ? null : config.symbol,
      version: config.version,
      chainName: config.name,
      rpcUrls: config.rpcUrls,
      explorer: config.explorer,
      claimHash: outbox?.claimHash ?? null,
      // The claim's own deadline column, the number the worker signed with (settle/worker.py).
      deadline: Math.floor((claim.deadlineAt ?? deadline).getTime() / 1000),
      validUntil: outbox?.authorizedUntil
        ? Math.floor(outbox.authorizedUntil.getTime() / 1000)
        : null,
      authorization,
    })}`;
  return layout(`#${claim.slug} · wager`, body, { script: '/assets/wallet.js' });
}

// A real-money market names its token, since one network can carry two: "Arbitrum One · USDT".
const marketLabel = (n: WagerNetwork) =>
  n.testnet ? n.name : `${n.name} · ${n.symbol}`;

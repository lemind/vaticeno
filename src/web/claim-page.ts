// GET /claim/:slug (contracts/http.md, 003 FR-040): the contract, its evidence and the verdict. Read-only; no post text.
import { and, asc, desc, eq } from 'drizzle-orm';
import { renderStatement } from '../contract/render.js';
import { ContractSchema } from '../contract/schema.js';
import type { Db } from '../db/client.js';
import {
  claims,
  corrections,
  evidences,
  positions,
  publishedVerdicts,
  stakeVoids,
  xHandles,
  resolutions,
} from '../db/schema.js';
import { html, layout, safeHref, utc } from './html.js';

const DAY_MS = 86_400_000;
const MAX_ROWS = 500;

const STATUS_WORDS: Record<string, string> = {
  draft: 'recorded — can still be fixed until it locks',
  locked: 'locked — waiting for the deadline',
  resolving: 'deadline passed — being checked',
  resolved: 'resolved',
  void: 'void — no verdict',
  expired: 'expired — never locked, not judged',
};

export async function claimPage(
  db: Db,
  slug: string,
  now: Date,
): Promise<string | null> {
  const [claim] = await db
    .select()
    .from(claims)
    .where(eq(claims.slug, slug))
    .limit(1);
  if (!claim?.contract) return null; // needs info / rejected: no contract to show
  const contract = ContractSchema.parse(claim.contract);
  // Bounded: a public URL never reads without limit (the resolver's backoff keeps evidence small anyway).
  const [[resolution], [correction], [published], voids, items, people] =
    await Promise.all([
      db
        .select()
        .from(resolutions)
        .where(eq(resolutions.claimId, claim.id))
        .limit(1),
      db
        .select()
        .from(corrections)
        .where(eq(corrections.claimId, claim.id))
        .limit(1),
      db
        .select()
        .from(publishedVerdicts)
        .where(eq(publishedVerdicts.claimId, claim.id))
        .limit(1),
      // Stakes the referee voided on chain for this claim (spec 011): the page says so only when one was.
      db
        .select({ stakeId: stakeVoids.stakeId })
        .from(stakeVoids)
        .where(and(eq(stakeVoids.claimId, claim.id), eq(stakeVoids.state, 'sent')))
        .limit(MAX_ROWS),
      db
        .select()
        .from(evidences)
        .where(eq(evidences.claimId, claim.id))
        .orderBy(desc(evidences.runAt), asc(evidences.createdAt))
        .limit(MAX_ROWS),
      db
        .select({
          xUserId: positions.xUserId,
          stance: positions.stance,
          isAuthor: positions.isAuthor,
          joinedAt: positions.joinedAt,
          handle: xHandles.handle,
        })
        .from(positions)
        .leftJoin(xHandles, eq(xHandles.xUserId, positions.xUserId))
        .where(eq(positions.claimId, claim.id))
        .orderBy(asc(positions.joinedAt))
        .limit(MAX_ROWS),
    ]);

  const statement = renderStatement(contract);
  const deadline = new Date(contract.deadline_at);
  // The published verdict (ADR 013): a corrected one shows the outcome it has now, and the page says what it
  // was — the frozen resolution is never edited, so the page is where both live (001 FR-035).
  const final = published ?? null;
  const outcome = published?.outcome ?? null;
  const source = contract.source;

  const body = html`
    <p class="muted">#${claim.slug}</p>
    <h1>${statement}</h1>
    <p>
      <span class="status">${STATUS_WORDS[claim.status] ?? claim.status}</span>
      ${final ? html` <strong class="${outcome ?? ''}">${(outcome ?? '').toUpperCase()}</strong>` : ''}${correction ? html` <span class="muted">corrected</span>` : ''}
      ${resolution && !final ? html` <span class="muted">waiting for a human decision</span>` : ''}
    </p>

    <h2>Contract</h2>
    <dl>
      <dt>Criterion</dt>
      <dd>${contract.criterion}</dd>
      <dt>"No" means</dt>
      <dd>${contract.negative_condition}</dd>
      <dt>Deadline</dt>
      <dd>
        ${utc(deadline)}${deadline.getTime() > now.getTime() ? html` <span class="muted">· resolves shortly after, ${countdown(deadline, now)}</span>` : ''}
      </dd>
      <dt>Source</dt>
      <dd>
        ${source.name} · ${link(source.locator, source.locator)}<br /><span
          class="muted"
          >${source.scope} · ${source.entity_id}</span
        >
      </dd>
      <dt>Checked by</dt>
      <dd>
        ${contract.resolution_method === 'price_feed' ? 'price feed (daily UTC close)' : 'AI reading web sources, with code checks'}
      </dd>
      ${
        contract.resolution_method === 'price_feed'
          ? html`<dt>Wager</dt>
              <dd>
                <a href="/claim/${claim.slug}/wager">wagers on this claim</a>
                <span class="muted">· testnet, no real money</span>
              </dd>`
          : ''
      }
    </dl>

    <h2>Timeline</h2>
    <dl>
      <dt>Recorded</dt>
      <dd>${utc(claim.createdAt)}</dd>
      <dt>Locks</dt>
      <dd>
        ${utc(claim.lockAt)}${claim.status === 'expired' ? ' — never locked' : ''}
      </dd>
      <dt>Resolved</dt>
      <dd>${utc(final?.decidedAt)}</dd>
      <dt>Original post</dt>
      <dd>${link(`https://x.com/i/status/${claim.sourceTweetId}`, 'on X')}</dd>
    </dl>

    ${
      resolution
        ? html` <h2>Verdict</h2>
            <dl>
              <dt>Outcome</dt>
              <dd>
                ${final ? (outcome ?? '').toUpperCase() : 'not decided yet — flagged for a human'}${final?.voidReason ? html` <span class="muted">(${final.voidReason.replaceAll('_', ' ')})</span>` : ''}
              </dd>
              ${
                correction
                  ? html`<dt>Corrected</dt>
                      <dd>
                        ${utc(correction.createdAt)} — was
                        ${correction.fromOutcome.toUpperCase()}: ${correction.reason}
                      </dd>
                      ${
                        correction.chainReason && voids.length > 0
                          ? html`<dt>On chain</dt>
                              <dd>
                                ${voids.length === 1 ? '1 stake' : `${voids.length} stakes`}
                                voided, both sides refunded, with reason
                                ${correction.chainReason}
                                (${CHAIN_REASON_WORDS[correction.chainReason]}); the
                                reference is keccak-256 of
                                <code>correction:${correction.id}</code>
                              </dd>`
                          : ''
                      }`
                  : ''
              }
              <dt>Decided by</dt>
              <dd>
                ${final ? (DECIDED_WORDS[final.decidedBy ?? ''] ?? final.decidedBy) : '—'}
              </dd>
              ${
                resolution.decidingEvidenceId
                  ? html`<dt>Deciding answer</dt>
                      <dd>
                        <a href="#e-${resolution.decidingEvidenceId}">see below</a>
                      </dd>`
                  : ''
              }
              ${
                resolution.arbiterNotes
                  ? html`<dt>Arbiter's reason</dt>
                      <dd>${resolution.arbiterNotes}</dd>`
                  : ''
              }
              ${
                resolution.humanNotes
                  ? html`<dt>Human's note</dt>
                      <dd>${resolution.humanNotes}</dd>`
                  : ''
              }
            </dl>`
        : ''
    }

    <h2>Evidence</h2>
    ${
      items.length === 0
        ? html`<p class="muted">Nothing checked yet.</p>`
        : html` <div class="scroll">
            <table>
              <tr>
                <th>Run</th>
                <th>Source</th>
                <th>Trust</th>
                <th>Says</th>
                <th>Event</th>
                <th>Read at</th>
                <th>Gates</th>
              </tr>
              ${items.map(
                (e) =>
                  html`<tr
                    id="e-${e.id}"
                    ${e.id === resolution?.decidingEvidenceId ? html` style="font-weight:600"` : ''}
                  >
                    <td>${utc(e.runAt)}</td>
                    <td>
                      ${e.url ? link(e.url, e.sourceName) : e.sourceName}${e.value ? html`<br /><span class="muted">close ${e.value}</span>` : ''}
                    </td>
                    <td>
                      ${e.trustLevel}${e.trustReason ? html`<br /><span class="muted">${e.trustReason}</span>` : ''}
                    </td>
                    <td class="${e.says}">${e.says.replaceAll('_', ' ')}</td>
                    <td>${e.eventDate ?? '—'}</td>
                    <td>${utc(e.retrievedAt)}</td>
                    <td>${gatesText(e.gates, e.passed)}</td>
                  </tr>`,
              )}
            </table>
          </div>`
    }

    <h2>Positions</h2>
    <ul>
      ${people.map((p) => html`<li><a href="/u/${p.xUserId}">${p.handle ? `@${p.handle}` : p.xUserId}</a> · ${p.stance}${p.isAuthor ? ' (author)' : ''} · ${utc(p.joinedAt)}</li>`)}
    </ul>
  `;
  return layout(`#${claim.slug}`, body);
}

// The contract's void reason codes (EscrowV2.voidStake, spec 011).
const CHAIN_REASON_WORDS: Record<number, string> = {
  1: 'a source corrected its value',
  2: 'our rules decided wrongly',
  3: 'the evidence does not meet the contract',
};

const DECIDED_WORDS: Record<string, string> = {
  evidence: 'the evidence (rules in code)',
  arbiter: 'the arbiter model',
  human: 'a human reviewer',
};

function link(url: string, text: string) {
  const href = safeHref(url);
  return href
    ? html`<a href="${href}" rel="nofollow noopener">${text}</a>`
    : html`${text}`;
}

function countdown(deadline: Date, now: Date): string {
  const days = Math.ceil((deadline.getTime() - now.getTime()) / DAY_MS);
  return days <= 1 ? 'within a day' : `in ${days} days`;
}

function gatesText(gates: Record<string, boolean | null>, passed: boolean) {
  if (passed) return html`<span class="hit">passed</span>`;
  const failed = Object.entries(gates)
    .filter(([, ok]) => ok === false)
    .map(([name]) => name.replaceAll('_', ' '));
  return html`<span class="muted">failed: ${failed.join(', ') || '—'}</span>`;
}

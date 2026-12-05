// npm run verdict:recheck -- [--slug <slug>] [--days 7] [--rejudge] [--correct "<reason>"] [--post]
// A correction already written: --slug <slug> --post on its own posts it.
// A verdict the owner corrects by hand: --correct "<reason>" --code 1|2|3 --outcome hit|miss|void [--deciding-evidence <id>]
// Every --correct needs --code, the contract's reason a void of its stakes carries (spec 011 FR-1101): 1 a source
// corrected its value, 2 our rules decided wrongly, 3 the evidence does not meet the locked contract.

// Re-decides stored evidence (free), or judges the pages again (--rejudge, paid). Correcting and posting
// are separate flags: a scheduled run never changes a published verdict (001 FR-035).
import { buildBotDeps } from '../bot/wire.js';
import { postCorrection } from '../bot/verdicts.js';
import { loadConfig } from '../config.js';
import { getDb } from '../db/client.js';
import {
  correctByHand,
  recheckClaim,
  recheckRecent,
  rejudgeClaim,
  writeCorrection,
} from '../resolve/recheck.js';
import { createXClient } from '../x/client.js';
import { buildDeps, cliArgs, nowFrom, printJson, runCli } from './run.js';

await runCli('verdict-recheck', async (config) => {
  const { values } = cliArgs({
    slug: { type: 'string' },
    days: { type: 'string' },
    rejudge: { type: 'boolean' },
    correct: { type: 'string' },
    post: { type: 'boolean' },
    now: { type: 'string' },
    outcome: { type: 'string' },
    'deciding-evidence': { type: 'string' },
    code: { type: 'string' },
  });
  // Checked before anything is read or paid for: a re-judge without a code would spend and store a run for nothing.
  const code = values.code === undefined ? undefined : Number(values.code);
  if (values.correct && code !== 1 && code !== 2 && code !== 3)
    throw new Error(
      '--correct needs --code 1|2|3: 1 source value, 2 our rules, 3 evidence fails the contract',
    );
  const chainReason = values.correct ? (code as 1 | 2 | 3) : undefined;
  const at = nowFrom(values.now);
  const days = Number(values.days ?? 7);
  if (!Number.isFinite(days) || days <= 0)
    throw new Error('--days must be a positive number of days');
  const db = getDb();

  if (!values.slug) {
    const all = await recheckRecent(db, at, days);
    for (const check of all)
      printJson({
        slug: check.slug,
        was: check.was,
        now: check.now,
        differs: check.differs,
      });
    printJson({
      checked: all.length,
      differing: all.filter((c) => c.differs).map((c) => c.slug),
      no_longer_settled: all.filter((c) => c.unsettled).map((c) => c.slug),
    });
    return;
  }

  // A correction already written and never posted: post it, nothing else. Every other branch writes one
  // first, so a row that exists had no way out (004 T421).
  if (values.post && !values.correct && !values.rejudge && !values.outcome) {
    printJson(
      await postCorrection(buildBotDeps(buildDeps(config)), values.slug, at),
    );
    return;
  }

  // The owner decides from the evidence already stored: no model call, no re-judge (004 T424).
  if (values.outcome) {
    if (!values.correct) throw new Error('--outcome needs --correct "<reason>"');
    if (
      values.outcome !== 'hit' &&
      values.outcome !== 'miss' &&
      values.outcome !== 'void'
    )
      throw new Error('--outcome is hit, miss or void');
    if (values.outcome !== 'void' && !values['deciding-evidence'])
      throw new Error('--deciding-evidence <id> is required: the row that shows it');
    const corrected = await correctByHand(
      db,
      values.slug,
      values.outcome,
      values['deciding-evidence'] ?? null,
      values.correct,
      chainReason!,
    );
    printJson({ corrected, by: 'human' });
    if (!corrected || !values.post) return;
    printJson(
      await postCorrection(buildBotDeps(buildDeps(config)), values.slug, at),
    );
    return;
  }

  // Paid, and never scheduled: fetch and judge the pages again, which is the only way to catch a judging
  // error rather than a rule error (004 T415a).
  const check = values.rejudge
    ? await rejudgeClaim(
        {
          ...buildDeps(config),
          x: createXClient(loadConfig().X_BEARER_TOKEN),
          botHandle: loadConfig().X_BOT_HANDLE,
        },
        values.slug,
        at,
      ) // x: follower counts (004 T420)
    : await recheckClaim(db, values.slug, at);
  if (!check) throw new Error(`no final verdict for ${values.slug}`);
  printJson(check);
  if (!values.correct) return;
  if (!check.differs)
    throw new Error('the rules reach the same verdict; nothing to correct');

  const corrected = await writeCorrection(
    db,
    values.slug,
    check,
    values.correct,
    chainReason,
  );
  printJson({ corrected });
  if (!corrected || !values.post) return;

  // Paid: one reply in the claim's thread.
  const bot = buildBotDeps(buildDeps(config));
  printJson(await postCorrection(bot, values.slug, at));
});

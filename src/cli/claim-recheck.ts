// npm run claim:recheck -- --slug <slug> [--post] — re-judge a needs-info claim with today's normalizer
// and, with --post, reply in its thread. For claims that were refused by an older prompt version: the
// author's post is unchanged, so this is the same text going through the current rules (no new claim).
// Run it on the server, where the bot's OAuth token lives. Paid: one post read, and one reply with --post.
import { buildBotDeps } from '../bot/wire.js';
import { recheckNeedsInfoClaim } from '../bot/recheck-claim.js';
import { buildDeps, cliArgs, nowFrom, printJson, runCli } from './run.js';

await runCli('claim-recheck', async (config) => {
  const { values } = cliArgs({
    slug: { type: 'string' },
    post: { type: 'boolean' },
    now: { type: 'string' },
  });
  if (!values.slug) throw new Error('usage: --slug <slug> [--post]');
  const bot = buildBotDeps(buildDeps(config));
  const { result, posted } = await recheckNeedsInfoClaim(
    bot,
    values.slug,
    nowFrom(values.now),
    {
      post: Boolean(values.post),
    },
  );
  printJson({ slug: values.slug, outcome: result.outcome, reply: result.reply });
  if (posted) printJson({ posted });
});

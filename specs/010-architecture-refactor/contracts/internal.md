# Internal contracts (spec 010)

No public route, CLI flag or reply text changes. These are the two module interfaces every path must use.

## `src/lifecycle/post-text.ts`

```ts
export type PostReading = {
  readonly body: string;     // every handle off, spaces collapsed: routing and command words
  readonly forModel: string; // from typedFrom; our handle and t.co links off; typed handles kept
  readonly posted: string;   // the post as X delivered it: the follower-account check
  readonly [brand]: true;    // only readPost() sets it
};
export function readPost(raw: string, typedFrom: number | undefined, botHandle: string): PostReading;
```

In memory only, never stored or logged (INIT_SPEC §6.9).

## `src/bot/reply.ts`

```ts
export type ReplyKind = 'answer' | 'notice'; // answer: they just tagged us (STOP not checked); notice: anything else
export type ReplyOutcome =
  | { posted: string }
  | { suppressed: 'allowlist' | 'stopped' | 'already' } // already: the caller's mark found the work done
  | { notSent: true }    // PostNotSent: provably never left; the caller may undo its mark
  | { uncertain: true }; // may have landed: never retried (INIT_SPEC §6.7)
export function postInThread(
  deps: ReplyDeps,
  reply: {
    inReplyTo: string; text: string; authorId: string; kind: ReplyKind;
    mark?: () => Promise<boolean>; // the caller's ledger, written after the checks and before the post
    slug?: string; thread?: string[];
    label?: string; // event prefix: reply (default), verdict, lock, correction
  },
): Promise<ReplyOutcome>;
```

After a post, `[posted id, ...thread]` joins the claim's `thread_tweet_ids` as a set. A failure there is
reported and never thrown.

## Database: `published_verdicts`

See [data-model.md](../data-model.md). Read by Node (Drizzle `pgView(...).existing()`) and Python (plain SQL).

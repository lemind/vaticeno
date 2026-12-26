# Changelog

What changed for people using Vaticeno, newest first. The version on the site's front page is the top entry.
A new feature raises the middle number, a fix the last one. One entry per pull request: the changes that matter,
then the small ones together in one line; versions deployed while it was open share its entry.

## 1.19.0 — 2026-12-26

- The bot's own event post goes out only for an event bookmakers take bets on, and shows their odds in the post.
  An event with no prices is skipped, and the bot tries another topic. Topics bookmakers never price (crypto,
  central banks, economic data, company earnings, tech and space) are no longer drawn.
- The odds in an event post must be for that very event and from at least two bookmakers. An event nobody prices
  is not looked up again for three days, and the owner's email says why each event was skipped.
- Odds count only with proof: the bot uses a price only when the search behind it is listed and the model's own
  account of what it found states that price. Prices the model may have remembered are never shown, in `odds`
  replies, event posts or the Friday race post.

## 1.18.1 — 2026-12-25

- `odds` no longer answers "no odds" from the model's memory: an answer counts only when a web search stands behind
  it. One without a search, or one that can't be read, is searched again, by the event's name when it has one. If
  that fails too, the bot says it couldn't check the bookmakers and asks to be tagged again, instead of "no odds".
- `odds` judges whether an event is upcoming or finished against today's date.
- `odds` on a Hong Kong race finds the race on the Jockey Club's card and prices its horses the way the Friday race
  post does, with the same prices as the poster; a race already off gets "it's live" or "no odds", never prices.
- The Friday race post skips prices that no search stands behind, and its poster is read back before it goes out:
  a poster with a wrong title or odds board is drawn again once, then the odds go out as text.
- Smaller fixes: the README and the deploy script no longer mention the withdrawn Monday post.

## 1.18.0 — 2026-12-15

Groundwork for running Vaticeno on more than one server; how the bot answers does not change.

- Every claim keeps an ordered history of what happened to it: recorded, locked, judged, corrected, and its stakes
  on chain. Claims made before this release get theirs written once, at the deploy.
- The bot keeps its place in the mentions and its X login in the database instead of files on the server, so a
  second server could take over. The files stay as a copy, for going back.
- The settlement worker holds its lock for as long as it runs, one per network, so a second copy can never send a
  settlement twice. It refuses to start on a database connection shared between sessions, where that lock would
  hold nothing, and stops when it finds its lock gone.
- Settlement fixes from an independent review: a transaction the network dropped no longer holds up every later
  one until a restart; a correction's refund still unconfirmed a day before its deadline alerts the owner; one
  broken settlement no longer stops the others; a failed Tron transaction is no longer taken for a success.
- In the multi-server setup, the owner's status page updates by itself about a second after something changes;
  on today's single server it still refreshes every 30 seconds.
- In the multi-server setup, verdicts are also counted per author and per day in tables that can be rebuilt from
  scratch and checked against the live ones, groundwork for statistics pages.
- The whole verdict history can be downloaded as one spreadsheet file at https://vaticeno.n30sk.cc/verdicts.csv,
  one download at a time. A corrected verdict shows who corrected it and when; a download that takes nothing for
  30 seconds is cut off.
- Security updates for the web server, input checking and error reporting libraries. In the local test setup, each
  part now holds only the passwords it uses, runs without administrator rights, and can reach only what it needs.
- A deploy now pauses the bot, the feed and the settlement workers while the code and the history change, and
  starts the workers on the new code. A reply that could not be sent is tried again only when that cannot record a
  claim twice; otherwise the owner is alerted. The settlement worker reports a database failure as a failed pass,
  and alerts when it has waited ten minutes for its lock.
- Smaller changes: each visitor can load at most 120 pages a minute; in the multi-server setup a web page read as
  evidence is reused for 10 minutes (never a post on X); the owner's status page counts repost tasks that failed for good; a local test
  setup runs the whole service with stand-ins for X and the model; a history entry in a format the reader does
  not know is set aside to be read later, never counted by the wrong rules.

## 1.17.7 — 2026-12-07

Updating Vaticeno no longer takes down the other site on the same server.

- Smaller fixes: the server's web configuration now takes in other projects' sites from their own files, so a
  Vaticeno update no longer removes printer.n30sk.cc, which happened twice today.

## 1.17.6 — 2026-12-07

The weekly "Coming due this week" post is gone.

- It listed claim codes and dates that told a reader nothing and could not be searched, and each one cost a
  post. The Friday post with the week's counts stays.

## 1.17.5 — 2026-12-07

Verdicts show their result, come on time, and a changed fighter is void.

- The verdict reply for a follower prediction now says how many followers the account had at the deadline
  ("877 followers · X") instead of only naming X as the source.
- A prediction on a fighter, horse or team that did not take part is void, not lost, even when the opponent
  was replaced; the Magomedov–Adesanya verdict was corrected to void.
- An official events page that has not caught up no longer holds back a verdict its own results page already
  shows; the Procházka–Stirling verdict came 16 days late because of it.
- Sources are read on a ladder: the official page, then 3, 5, 7 and 9 more, until two independent sources
  report the result (if they disagree, the arbiter decides). A result only the official source publishes is
  cross-checked for three steps, and a result nobody has yet is searched for harder before the bot waits a day.

## 1.17.4 — 2026-12-06

The server's disk no longer fills up.

- Smaller fixes: the server keeps only what the project tracks, so model-training files, build outputs and private
  notes no longer end up there; the server's logs are capped at about five weeks.

## 1.17.3 — 2026-12-05

A wager is never paid on a verdict the bot has withdrawn while it can still be stopped.

- If a verdict is corrected while its stakes are in their 72-hour hold, the bot voids them on the chain and both
  sides get their own stake back. Before, nothing stopped the payout of the withdrawn outcome.
- Predictions with money on them are re-checked every hour during the hold, so a correction comes in time. The
  weekly check alone usually came after the hold had ended.
- Every correction now states why, in the contract's terms (a source changed its figure, our rules were wrong, or
  the evidence does not meet the prediction), and its claim page shows how to match it to the chain.
- Smaller fixes: a correction to VOID can be made by a person; the second check before money moves now compares
  with the corrected verdict.

## 1.17.2 — 2026-12-05

The same rule in one place each, after an architecture review of why fixed bugs kept coming back.

- A fix you reply under the bot's answer, and an edit of your post before it locks, are read the way your first post
  was: the @names you typed kept, the bot's own name and the names X puts in front of a reply dropped, links
  ignored. Yesterday's change reached only new posts, so "make it @bob's followers" lost @bob.
- A verdict corrected after its stakes were confirmed, but before it was written to the chain, is not written: the
  stakes refund at the timeout. Once a verdict is on the chain, a correction does not yet stop its payout (open,
  see docs/architecture/assessment.md, finding C1).
- The front page and the Friday record count a corrected verdict as what it is now, as the claim pages already did.
- A verdict of VOID that no person decided is refused by the database, whatever writes it. (Corrections get the
  same rule with the on-chain fix that follows.)
- Smaller fixes: no reply of any kind goes to someone who sent STOP unless they tag the bot again, including the
  owner's hand re-check; a verdict held back because of STOP no longer raises an "owed" alert every two hours; the
  bot and the feed jobs never refresh the X login at the same moment.

## 1.17.1 — 2026-12-05

A prediction about your own account names you.

- "I'll reach 1,068 subscribers" was recorded as "author's X account reaches…". The bot now knows who posted and
  writes your handle, for any kind of count, not only followers.
- The bot now reads the @names you type in a prediction, so "@bob gets 1M views" is about @bob. It used to drop
  every @name before reading. It still ignores its own name and the names X puts in front of a reply.

## 1.17.0 — 2026-12-03

Reports in PDF are read, and odds answer again.

- A source document in PDF is read like any page. When the contract's own source page has no answer, the bot also
  reads up to two reports that page links on the same site. A prediction about a Swedish industry report went
  VOID because its figure sat in such a PDF; it is now a HIT.
- A report counts on the day it was published, not the year its figures cover: a 2026 report on 2025 taxes is a
  2026 report.
- `odds` had answered "no odds" every time since 2026-11-28: the search ran but listed no pages, and the bot took
  that for prices from memory. An answer is no longer dropped for that.
- Tagged means answered: a post gets a reply when its author typed `@vaticeno`. The name X puts in front of every
  reply under the bot's answer is not a tag, so "@grok odds" there is left to Grok.
- Smaller fixes: a VOID reaches X only after a person decided it, checked at the moment of posting; pages are
  fetched only from public addresses, in any spelling, checked at every redirect; a PDF that takes too long is
  stopped, not left reading in the background.

## 1.16.2 — 2026-12-03

A VOID waits for a person.

- A VOID is never posted on its own any more: a person checks it first.
- A prediction that something won't happen is recorded that way round. "Elon doesn't answer" was recorded as
  "Elon replies", so being right would have read as a MISS. A price that won't get somewhere ("BTC won't hit 150k
  by the end of the year") now means every daily close stays below it.

## 1.16.1 — 2026-11-26

Tagged means answered.

- Every mention gets a reply, a reply under the bot's own answer included. Before, the bot tried to tell a tag you
  typed from the one X adds to every reply in a thread, could not, and stayed silent when it was really asked.
  Only Grok's posts get no answer, so the two bots never reply to each other forever.
- STOP holds in the thread it was said in, even though X keeps tagging the bot on your replies there; tagging it
  anywhere else resumes.
- A bare pick under a match or fight post ("Van win 😎") is recorded as a prediction instead of answered with
  the help text.
- Odds: when the first search finds the fight but no prices, the second one searches for that fight's odds by
  name, rather than repeating the first.
- Odds come only from pages the search actually read: prices from the model's memory are thrown away. A post that
  names a card but no fight ("UFC 335") gets the odds of its main event.
- The bot's event posts are mostly sport now, about three in four; politics, tech, space and awards are rare.
- Smaller fixes: the spend records every search an answer ran, not one per answer; three bare picks join the
  example posts the recorder is measured on.

## 1.16.0 — 2026-11-21

USDT on Tron, built and switched off.

- Stakes in Tether's USDT on Tron are built end to end: the escrow, the settlement worker and the wager page with
  TronLink, proven on Tron's test network. Not on the site yet: Tron waits until people pay every network fee
  themselves, the verdict included, and the deployment is funded. The Tron minimum will be 5 USDT.
- Odds: an event already under way gets "It's live now — I don't give in-play odds."; an event with no prices found
  is searched once more before "no odds". "odds" counts anywhere in the post ("Spivac odds"), and is answered even
  when X folds the typed tag into its reply prefix.
- A fight or match is recorded with both sides named: the opponent the event search finds is written into the
  prediction when the wording leaves it out ("Mario Pinto wins their fight" no longer).
- Smaller fixes: the email about a skipped scheduled job is a warning named after its job, not an error.

## 1.15.7 — 2026-11-21

Odds on request (1.14.0–1.15.7).

- New command: `@vaticeno odds` under a post about a match or a race. The bot replies once with each outcome's
  range across up to three bookmakers, like `2:1–9:4 (3.00–3.25)`, and nothing else. A race shows its five
  favourites and a range for the rest. Listed in help and on the front page.
- A prediction tagged in a quote post is read together with the post it quotes, so "Jake wins" is no longer
  "unclear which Jake".
- The daily repost no longer skips a day when its group has no announcement: it moves on to the next group, and
  the next, until one has an upcoming event. It reposts only events people bet on: matches, fights, races,
  elections, rate decisions. Launches and awards are gone; Saturday is the weekend's football and rugby. The search stops at the feed's
  daily budget.
- Smaller fixes: the bot no longer answers replies that only carry its handle along (Grok's answers); heavy
  favourites read right (1:16, not 1:10); a shorter "no odds" reply; "odds for UFC 310" asks for odds while
  "odds are City win" stays a prediction; a thread X fails to load is retried, not answered "Which event?".

## 1.13.0 — 2026-11-19

- The owner gets an email when a scheduled job doesn't do its work — a post X refused, no event confirmed, the
  spend cap, a crash — with the reason in plain words. At most one email per job a day.
- The daily event post looks for its two sources once more before giving up on an event.

## 1.12.0 — 2026-11-19

- Once a day the account reposts a fresh verdict on a prediction by an author who agreed to be shown (for now
  @lemind and @NeonSkeld), hits and misses alike.

## 1.11.1 — 2026-11-16

- Every weekend's biggest Hong Kong race goes out on a poster: the race, day, course and early odds.
- A horse that never ran makes the prediction void, never a miss.
- The account posts an event of its own on every free day, not only Tuesday to Thursday.
- The version on the front page opens this changelog, for the code that is running.

## 1.10.0 — 2026-11-12

- Tag the account to get an answer; answers are researched before they are given.
- Better posters.

## 1.9.1 — 2026-11-12

- Follower predictions are no longer turned away as unreadable.

## 1.9.0 — 2026-11-11

- Follower predictions are read from X.
- The weekly recheck posts its corrections by itself.

## 1.8.0 — 2026-11-09

- The account's own voice: chosen reposts, event posts and a weekly record.
- Site visits are counted.

## 1.7.0 — 2026-11-06

- Commands inside a thread: self-promotion is judged by the model, help is answered.

## 1.6.0 — 2026-11-06

- Real money: wagers on Base and Arbitrum One, in USDC and USDT.

## 1.5.1 — 2026-11-02

- Follower-count predictions read the account the post names.

## 1.5.0 — 2026-10-27

- A local verifier checks verdicts, watching in shadow.

## 1.4.0 — 2026-10-22

- Wager on a price prediction from its page (testnet).

## 1.3.0 — 2026-10-20

- Stake on a price prediction, settled by the verdict (testnet).

## 1.2.1 — 2026-10-19

- Fixed wrong verdicts, and predictions refused that should have been recorded.

## 1.2.0 — 2026-10-14

- A public front page that says whether the bot is running and which version.
- The owner's status page, behind a password.

## 1.1.0 — 2026-10-13

- A page must name the event a prediction is about before it counts as evidence.

## 1.0.4 — 2026-10-12

- The verdict says what the result was, and the bot answers when asked.
- A correction shows on the pages and is never posted twice.

## 1.0.3 — 2026-10-09

- Replies only when someone actually asked.

## 1.0.2 — 2026-10-08

- The bot reads the conversation a prediction was made in.

## 1.0.1 — 2026-10-07

- The account posts by itself: reposts and the owner's own posts.

## 1.0.0 — 2026-10-05

- Predictions lock, get public pages, and are resolved on a schedule.

## 0.3.0 — 2026-09-30

- Predictions become contracts; unclear ones are asked about; resolution.

## 0.2.0 — 2026-09-30

- The database.

## 0.1.0 — 2026-09-29

- The first bot on X.

# tgv-monitor Strategy

## Vision

<!-- vision: author-approved 2026-12-04 -->

`tgv-monitor` exists so that its owner never misses a TGV Cinemas promo ticket release.
It serves one person in one Telegram chat, and it turns a pasted seat link, movie link, session id or alias into a subscription that alerts the moment sellable quota appears.
It owns exactly one thing: watching ticket availability on TGV's public box-office API and telling the owner the truth about it, in time.

### A missed alert is the worst failure

Delivery is at-least-once: a duplicate alert is acceptable, a silent miss is not.
A new alert counts as delivered only after Telegram confirms the send.
Quiet failover between endpoints is fine, but a terminal failure always leaves a log line or a message.
A lookup never answers "no match" when the upstream call actually failed.
A TGV or host outage does not remove subscriptions.
A change that trades alert reliability for less noise, fewer API calls or simpler code is resisted.

### Status text tells the truth

A sold-out promo shows as sold out, and a per-order cap is never labelled as remaining stock.
Sold-out is decided by one shared predicate (`isPromoSoldOut`), and tests lock it.
When the bot cannot know, it says so instead of guessing.

### Proven against the real API

Offline tests stub the network and cannot see upstream drift; the live contract smoke is the authority on the TGV API.
A change to the API layer ships with a run against the live API, not only green stubs.
A bug is fixed at its root, with a regression test that fails before the fix.
Process scales with risk: real verification stays, ceremony that guards nothing goes.

### Subscriptions and secrets stay on the host

Subscriptions are written atomically, a corrupt file is quarantined and never overwritten, and the bot refuses to start on unsafe state.
`subscriptions.json` and `.env` never enter git, and credentials are never printed.
No new persistence files, databases or external services.

### Small and boring

One runtime dependency, the raw Telegram Bot API, CommonJS, and no build, lint or format tooling.
Code says what it does; comments only explain why.
Refactors preserve behaviour behind a characterization net.
Code, commits and docs are English; the bot's own messages stay Chinese.

### Scope

It is not a ticket buyer: no login, no seat hold, no checkout, no authenticated TGV calls, and no account or payment data in the repo.
An alert gives the owner what he needs to buy by hand; buying stays his act.
It is not a multi-user service: one owner chat, and the public repo is shared code, not a hosted product.
It is not a cinema aggregator: other chains and website scraping are out.
Any TGV ticket type at any TGV cinema is in scope; promo quota is the default, not the limit.

A change aligns when it makes an alert more certain, a status line more truthful, a failure more visible, or the code smaller without losing a guarantee above.
A change should be resisted when it adds a user, a chain, an account, a dependency or a datastore, or when it lets an alert, a subscription or a secret be lost silently.

## Direction

<!-- direction: author-approved 2026-12-04 -->

1. Health first (2026-12): a failed live smoke or a TGV-wide outage reaches the owner on Telegram, and an outage cannot strip subscriptions.
   Today 15 failed probes remove a subscription even during a TGV outage, a failed catalogue lookup is still reported as "no match", and the alert, picker and dashboard still label the per-order cap as "剩余".
   This closes the "degraded" verdict he asked to fix on 2026-11-30.
2. Fewer moving parts (2026-12): one credential source (project `.env`), and agent docs that match the code instead of being hand-synced.
3. Finish multi-cinema and any-ticket-type support that the subscription model already half carries, only where a real use needs it.

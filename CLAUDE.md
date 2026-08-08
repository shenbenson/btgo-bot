# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Discord bot running as a single **Cloudflare Worker** (`src/index.js`). It serves Discord slash
commands over HTTP and runs scheduled cron jobs. There is no build step and no server — Wrangler
deploys the worker directly.

- `/btgo` — latest BTGO price/daily change; auto-posts an EOD close report at 4:05 PM ET on weekdays.
- `/leetcode` — posts today's LeetCode daily challenge as a thread; auto-runs at 00:05 UTC.

## Commands

```bash
npm install            # installs Wrangler
npm run dev            # wrangler dev — local worker with hot reload
npm run deploy         # wrangler deploy — push to Cloudflare
```

There is **no test runner and no linter** configured. Verification is manual (run `npm run dev` or
deploy, then exercise the command/cron). Secrets are set with `npx wrangler secret put <NAME>` (see
`SETUP.md` for the full list); for local dev they go in a `.dev.vars` file (gitignored, never commit).

After deploying, slash commands must be **registered with Discord** by hitting the admin endpoint:

```bash
curl "https://<your-worker>.workers.dev/admin/register?key=<REGISTER_KEY>"
```

Registration is only needed when a command's `name`, `description`, or `type` changes — not for logic
changes. The endpoint does an idempotent `PUT` that replaces all global commands.

## Architecture

Two worker entry points in `src/index.js`:

- **`fetch`** — handles `GET /admin/register` (guarded by the `REGISTER_KEY` query param) and `POST`
  Discord interactions. Every interaction POST is verified with an **Ed25519 signature check**
  (`lib/discord.js → verifyRequest`, Web Crypto) before being parsed; unverified requests get 401.
- **`scheduled`** — `handlers/scheduled.js` routes cron fires to features.

Request/cron flow is split into three layers — keep this separation when adding features:

- `commands/` — Discord-facing command objects (`{ name, description, type, handle(interaction, env) }`).
  `handle()` returns a raw Discord interaction-response object (e.g. `{ type: 4, data: { content } }`,
  `flags: 64` for ephemeral). Keep these thin; put logic in `features/`.
- `features/` — business logic with no `interaction` dependency (API fetches, formatters, EOD/dedup
  rules). These are the reusable units shared between slash commands and cron handlers.
- `handlers/` — routers. `interactions.js` dispatches by `interaction.type` (1=ping, 2=command) and
  looks commands up in `commandMap`; `scheduled.js` decides which features to run based on the fire time.

`commands/index.js` is the single registry: import a command and add it to the `commands` array, and it
is automatically routed (via `commandMap`) and registered (via `registerAllCommands`).

## Non-obvious details

- **Cron / timezone gating.** There is one cron — `5 0,20,21 * * *` — and it is deliberately dumber
  than the schedule it serves. It fires three times a day and `handlers/scheduled.js` decides what
  each fire is for: `isMidnightUtc()` claims 00:05 for LeetCode, and `shouldRunEod()` in
  `features/btgo.js` re-checks the New-York wall clock and only acts at exactly 16:05 ET on a
  weekday, so exactly one of 20:05/21:05 does work depending on EDT vs EST. Both hours are listed
  because 4 PM ET moves between them. Put schedule *rules* in the guards, not the cron expression —
  the weekday filter previously lived in both places, and a rule spelled twice is a rule that drifts.
- **Silent cron failures.** `scheduled.js` catches each task's error itself so one failed post cannot
  take down the other, which means a failure still reports the invocation as a *success* with zero
  errors in Workers analytics — the console log is the only trace. `[observability]` in
  `wrangler.toml` is what retains it; with it off, an unattended post that never happened is
  indistinguishable from one that did.
- **Discord's 3-second rule.** `handle()` runs synchronously within the interaction response, so any
  work it does must finish in ~3s or Discord shows a failure. For cron work, `scheduled.js` uses
  `ctx.waitUntil(Promise.all(tasks))` so posts continue after the handler returns.
- **Two-tier price feed.** `getQuote` (`features/btgo.js`) tries Yahoo Finance first
  (`features/yahoo.js`, no API key) and falls back to Twelve Data (`features/twelvedata.js`, keyed)
  when Yahoo returns nothing. The primary never throws — a failure returns `null` so the backup
  gets its turn; the backup does throw, because by then there is nothing left to fall back to.
  Both return the same normalized quote shape (`price`, `prevClose`, `ts`, `exchange`,
  `marketOpen`, `name`, `source`), and the formatters print `source` so a fallback is visible.
- **Yahoo's crumb handshake.** `/v7/finance/quote` needs a session cookie plus a matching `crumb`
  token — two extra requests, so the pair is cached in `caches.default` for 6h. A 401/403 means the
  pair went stale: re-handshake once, retry once, then give up to the backup. There is deliberately
  no retry on other failures (Workers egress from shared IPs; retrying into a 429 makes it worse).
  Because one quote can cost four sequential requests, a per-request timeout is not enough on its
  own: `fetchYahooQuote` sets a `TOTAL_BUDGET_MS` deadline once and threads it through every hop,
  each of which gets the smaller of what is left and `REQUEST_TIMEOUT_MS`. That is what keeps room
  inside Discord's 3s window for the Twelve Data fallback.
- **Quote caching.** `getQuote` caches the normalized quote in `caches.default` for 30s, above both
  feeds — so a burst of `/btgo` calls costs one upstream request, and a cached Yahoo quote does not
  send the next caller to the metered backup.
- **LeetCode dedup.** `threadExistsForDate` lists the guild's active threads and matches by date in the
  thread name to avoid double-posting (the manual command and the cron can both run on the same day).
  This is why `DISCORD_LEETCODE_GUILD_ID` is needed in addition to the channel ID.
- **Forum vs text channels.** `createChallengeThread` branches on channel `type`: forum channels (15)
  create a post + initial message in one call; text channels create a thread (type 11) then post a
  message separately. Its last argument is a Discord *message payload* (`{ embeds }`), not a string —
  both branches pass it through whole so they cannot drift apart.
- **Embeds and the accent bar.** All bot output is embeds, not `content`. The 4px accent stripe is
  the only styling Discord gives us, so it carries meaning rather than branding: `lib/colors.js`
  maps a day's percent change to green/red and a LeetCode difficulty to green/amber/red. Moves under
  `FLAT_BAND_PCT` (0.1%) are grey — a bar that flickers on rounding noise teaches people to ignore
  it. Colour is never the only carrier: the ▲/▼ arrow and the difficulty word always say it too —
  the arrow shares the bar's flat band via `isFlatMove()` so the two cannot contradict each other.
  Unattended channel posts (the EOD close report, the LeetCode thread) ship a plain `content` line
  alongside the embed, because mobile push notifications and the channel-list preview render
  `content` and ignore embeds — embed-only would arrive as an empty ping. That line must not
  restate what is already visible next to it: the LeetCode post is a *thread*, so its name already
  carries the date, number and title in every place `content` previews, and `content` is trimmed to
  the difficulty plus the URL. Slash-command replies skip it; the reader is already looking at
  them. Posting embeds needs the **Embed Links** permission, which plain content did not.
  Embed `timestamp` is the *quote* time, not the render time, and Discord localizes it per reader.
- **`discordApi` helper** (`lib/discord.js`) wraps the Discord REST v10 API, injects the bot-token auth
  header, throws on non-2xx, and returns `null` for 204s. Note `registerAllCommands` calls `fetch`
  directly rather than going through this helper.

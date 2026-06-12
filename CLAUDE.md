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

- **Cron / timezone gating.** `wrangler.toml` fires the EOD cron at *both* 20:00 and 21:00 UTC because
  4 PM ET shifts between EDT and EST. `shouldRunEod()` in `features/btgo.js` re-checks the actual
  New-York wall-clock time and only acts at exactly 16:05 ET, so only one of the two fires does work.
  When changing cron behavior, the cron expression and the in-code time guard must stay consistent.
- **Discord's 3-second rule.** `handle()` runs synchronously within the interaction response, so any
  work it does must finish in ~3s or Discord shows a failure. For cron work, `scheduled.js` uses
  `ctx.waitUntil(Promise.all(tasks))` so posts continue after the handler returns.
- **Quote caching.** `getQuote` caches Twelve Data responses in Cloudflare's `caches.default` for 30s
  to stay under API rate limits.
- **LeetCode dedup.** `threadExistsForDate` lists the guild's active threads and matches by date in the
  thread name to avoid double-posting (the manual command and the cron can both run on the same day).
  This is why `DISCORD_LEETCODE_GUILD_ID` is needed in addition to the channel ID.
- **Forum vs text channels.** `createChallengeThread` branches on channel `type`: forum channels (15)
  create a post + initial message in one call; text channels create a thread (type 11) then post a
  message separately.
- **`discordApi` helper** (`lib/discord.js`) wraps the Discord REST v10 API, injects the bot-token auth
  header, throws on non-2xx, and returns `null` for 204s. Note `registerAllCommands` calls `fetch`
  directly rather than going through this helper.

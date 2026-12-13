# AGENTS.md: brief for AI coding assistants

Read this before changing anything in this repo. It covers what the project is, how it is built,
the rules the owner has set, and how to add a casino game. For more detail, open only the doc you need:
`ARCHITECTURE.md` (services and streaming), `docs/casino.md` (casino rules and settings),
`README.md` (setup and deployment), `docs/PLAN-watch-portal.md` (portal history).

## 1. What this project is

**PolfwackTV / PolfOS**, a private community site for a Discord server, live at
**https://os.polfwack.com**. Members log in with Discord. The site looks like an early-2000s
desktop ("PolfOS 2000", Windows XP era) with windows, a taskbar and desktop icons. Its apps:

- **PolfwackTV**: a 24/7 TV channel. The streamer plays videos from a media library with FFmpeg and
  sends one stream to a relay on a VPS, which serves it to viewers as HLS.
- **PolfIM**: an instant messenger with a buddy list, away messages and a lobby chat.
- **PolfNet Navigator**: an old-style browser window showing the casino wiki.
- **Control Panel**: admin settings. Only members with the `ADMIN_DISCORD_ROLE` Discord role can use it.
- **Polfwack Casino**: a play-money casino with Plinkko, Mines and Keno so far, plus more planned.

The Discord bot (`src/bot/`) handles slash commands for the TV. The older **Discord casino bot** is a
separate project in a separate repo (`polfwack-casino`). Don't change it from here.

## 2. Goals and scope

- **Nostalgia:** everything should look and feel like a 2003 website or desktop app: bevelled buttons,
  Tahoma/Verdana/Trebuchet fonts, LED counters, scrolling tickers, "under construction" banners,
  visitor counters, 88×31 badges.
- **The casino replaces the Discord casino bot** at the start of the next season in **January 2027**.
  Until then the web casino's chips and data are completely separate from the bot's. Nothing connects them.
- **The casino is player-vs-player and seasonal.** Chips are play money with no cash value. Everyone
  starts a season with the same chips (default 20,000), and whoever holds the most when it ends wins.
  Players tied for the most chips share the win. At a season reset, XP and VIP level carry over and
  everything else resets. Play is paused between seasons.
- **Games are added and retired over time.** New games must appear at the **top** of the lobby's
  Game Room and in the rotating Featured Game spotlight (see section 6).

## 3. Rules from the owner (these are not optional)

1. **Never commit to `main` and never merge.** Make a new branch for each change
   (`git switch -c <topic>` from an up-to-date `main`), commit on it, and let the owner review and merge.
   Don't push unless the owner asks you to.
2. **Never print, log or commit secrets.** `.env` files hold real keys. Only `.env.example` is tracked.
3. **Original names and art only.** Games may copy *mechanics* from real casino games, but never
   their names, logos, art or exact tables. Our versions: Plinkko (not Plinko), PolfIM (not AIM),
   PolfNet Navigator (not Netscape). All art is drawn in code (SVG or CSS) or supplied by the owner.
4. **One house edge for the whole casino** (default 1 %, i.e. 99 % return), set in the Control Panel.
   Every game scales its payout tables to it. Games never get their own edge setting.
5. **Provably fair:** every outcome is decided on the server from the player's seeds and must be
   repeatable in the browser's Provably Fair window.
6. **No bet limits** by default. A max payout per bet exists as an admin setting that is off by default.
7. Run `npm run typecheck` and `npm test` before calling work done, and report real results.
8. Write user-facing text and docs in plain, short sentences. Use "chips", never "money" or "$".

## 4. Tech stack

- **Node.js 26 running TypeScript directly** (type stripping, no compile step). `tsconfig.json`
  uses `erasableSyntaxOnly`, so these are **not allowed**: `enum`, `namespace`, constructor parameter
  properties (`constructor(private x)`), and other TS-only syntax that emits code. Import local files
  **with the `.ts` extension**: `import { x } from "./store.ts"`. Use `import type` for types only.
- Strict TypeScript with `noUncheckedIndexedAccess`: `arr[0]` is `T | undefined`.
- **SQLite** through `better-sqlite3` (synchronous). **zod** validates request bodies. **pino** logs.
- **Frontend: plain browser JavaScript modules, with no framework and no build step.** Files in
  `src/portal/public/` are served as they are. Build elements with `h(tag, attrs, ...children)` from
  `lib.js`; `on*` attributes become event listeners. The page's Content Security Policy blocks inline
  scripts and `style="..."` attributes in HTML, so set styles through `h()`'s `style` (it uses
  `el.style.cssText`) or in a CSS file.
- Tests use Node's built-in runner: `node --test "test/*.test.ts"` (`npm test`). The FFmpeg test is
  skipped when FFmpeg isn't installed.
- Deployment: Docker Compose on the owner's Unraid server. The portal is reached through a Cloudflare
  tunnel. The video relay (`relay/`, MediaMTX + Caddy) runs on a separate VPS.

## 5. Where things are

```
src/bot/        Discord bot: slash commands, reports
src/streamer/   FFmpeg player, the relay output, timestamp joining (ts-clock.ts)
src/core/       shared config, the main SQLite store, the library, logging, JWT for the relay
src/web/        the old LAN admin page (kept as a fallback)
src/portal/     the PolfOS site: server.ts (HTTP, sessions, routes), discord.ts (OAuth),
                admin.ts, messenger.ts, viewers.ts,
                casino-routes.ts, mines-routes.ts, keno-routes.ts (casino APIs)
src/portal/public/  browser code: app.js (the desktop and window list), lib.js (h(), api()),
                casino.js/.css (lobby, Plinkko, Provably Fair, Bet History, themes),
                mines.js/.css, keno.js/.css, admin*.js (Control Panel), sounds.js, casino-wiki.js
src/casino/     casino logic: casino.ts (bets, ledger, seasons, VIP, punch card, settings, events),
                store.ts (the casino's own SQLite file), fair.ts (seeds and random floats),
                plinkko.ts, keno.ts, mines.ts + mines-game.ts
test/           one *.test.ts per area, e.g. casino.test.ts, keno.test.ts, mines.test.ts
docs/casino-previews/  the owner's design references for the casino look
```

Routes are plain objects: `"POST /api/casino/keno/bet": async ({ req, viewer, client }) => ...`.
Player routes are under `/api/casino/*`. Admin routes are under `/api/admin/casino/*` and are checked
for the admin role. Every admin change is recorded in the admin history.

## 6. Casino conventions

- **Chips are integers.** Multipliers are integers in **basis points**: `BP = 10_000`, so 2.5× = `25_000`.
  Never use floats for balances or payouts.
- **Every balance change goes through the ledger** in `casino.ts`/`store.ts`, inside one transaction.
  The books must always balance (tests check `store.books().mismatched` is empty).
- **Randomness:** `fair.ts` derives floats from HMAC-SHA256(serverSeed, `clientSeed:nonce:round`).
  A game's outcome function must be **pure**: the same seeds and nonce always give the same result,
  so the verifier in the browser can repeat it. Never use `Math.random()` for a game outcome.
- **Taking a bet:** games in their own files call `casino.settleBet(userId, bet, outcome, context)`. It
  checks that a season is running, enforces the rate limit (10 bets a second) and the max payout,
  never lets a balance go below zero, adds VIP and full-card bonuses as separate ledger lines, and
  writes the `bet.settled` / `bet.bonus` / `bet.rejected` / `bet.error` events. Game settings use
  `casino.gameSetting(key)` and `casino.saveGameSetting(adminId, key, before, after)`.
- **Bonuses** (VIP level %, 7-day punch card +15 %) apply only to the profit on a winning bet, and
  they're shown separately so the bet itself still verifies.
- **Themes:** admins choose `classic` or `christmas` for everyone. It's set as
  `body[data-casino-theme]`, and every new screen needs styles for both themes.
- **Display:** the board shows rounded multipliers (`shortMultiplier`), and the tooltip shows the exact value.

### Checklist: adding a new game (follow Keno as the example)

1. `src/casino/<game>.ts`: rules, payout tables scaled to the casino-wide edge, a pure outcome function,
   settings, and an `info(userId)` for the window.
2. `src/portal/<game>-routes.ts`: zod-validated routes. Spread them into `casino-routes.ts`
   (as `...kenoRoutes(o)` is).
3. `src/portal/public/<game>.js` + `<game>.css`: the window. Add a `<link>` for the CSS in `index.html`.
4. `app.js`: add a window entry (title, icon, `casino: true`, size, `create`).
5. `casino.js` `GAMES` list: give it an `id`, an **`added` date (YYYY-MM-DD)**, `name`, `text`, `art`,
   `bg`, `hook` and `pitch`. That alone places it first in the Game Room, gives it a NEW! badge for
   30 days, adds it to the Featured Game spotlight and the ticker, and puts it in `GAME_NAMES`.
   Remove the matching "Coming Soon" entry.
6. Provably Fair window (`casino.js`): add a way to verify the game. Bet History: describe its bets.
7. Control Panel: add a section for the game's settings (see `keno-admin.js`).
8. Help text in the lobby, `casino-wiki.js` and `docs/casino.md`.
9. Tests in `test/<game>.test.ts`: the return is 100 % minus the edge, outcomes are repeatable from
   the seeds, bad input is rejected, and the books balance.

## 7. Working well in this repo

- Read the file you are about to change before editing it. Match the surrounding style: small
  functions, JSDoc comments that say *why*, and no new dependencies without asking.
- Keep each change small and on its own branch. If a task is big, propose a plan first.
- If you are unsure about a game rule or a number (payouts, limits, rewards), **ask the owner**.
  Don't invent one.
- Things the owner has decided not to do yet: per-player loss limits, achievements, and a link to
  the Discord bot's wallet. Don't add them unless asked.

# Polfwack Casino

A desktop app on the watch portal (PolfOS): **Polfwack Casino** opens the lobby, and from there
**Plinkko**, the first game. Players are the portal's viewers, so the casino uses their Discord
name and picture. Screens: `docs/casino-screens/`. Design references: `docs/casino-previews/`.

## Pieces

| File | What it does |
|---|---|
| `src/casino/fair.ts` | Provably fair randomness: HMAC-SHA256(serverSeed, `clientSeed:nonce:round`). |
| `src/casino/plinkko.ts` | 8-16 rows, low/medium/high risk. Our own tables, scaled to return 1 - house edge, never more. |
| `src/casino/store.ts` | The casino's own SQLite file (`CASINO_DATABASE_FILE`, default `/data/casino.db`). Ledger, bets, seeds, players, seasons, standings, events. |
| `src/casino/casino.ts` | The rules: bets in one transaction, seeds, the punch card, VIP bonuses, seasons, themes, settings, the event log. |
| `src/portal/casino-routes.ts` | `/api/casino/*` for players, `/api/admin/casino/*` for the Control Panel (admin role only). |
| `src/portal/public/casino.js` | Lobby, Plinkko, Provably Fair, Bet History windows. `casino.css` holds the UI kit and the themes. |

## The daily punch card

The same rules as the Discord casino bot's `/daily` and `/dailytimer`:

- One punch every **24 hours**, counted from the last punch (not midnight).
- Each day in a row pays more: day 1 2,000, day 2 4,000 … day 7 14,000.
- More than **25 hours** between punches starts the card over at day 1. After day 7 the next punch
  starts a new card.
- A **1-in-4** chance of a surprise bonus of 100-3,000 chips. Both draws (the roll and the amount)
  are made on the server with `crypto.randomInt` and logged in the `daily.punch` event.
- Finishing day 7 gives **+15 % on every casino win for 24 hours**.
- Server Boosters also get +1,000 chips per punch and double XP. Each punch earns 100 XP.

The lobby shows the card, a countdown to the next punch, how long is left to keep the card, and the
full-card bonus timer. `GET /api/casino/daily` is the timer, `POST /api/casino/daily` punches.

## VIP levels and win bonuses

XP comes from punches. Default levels and bonuses:

| Level | XP | Bonus on wins |
|---|---|---|
| Bronze | 0 | 0 % |
| Silver | 1,000 | 1 % |
| Gold | 3,000 | 2 % |
| Platinum | 7,500 | 3 % |

The bonus, and the full-card bonus, are a share of the **profit** on a winning drop (payout minus
bet). Nothing is added to a losing drop. The two add up: a Gold player with a full card gets 17 %
of the profit. They are paid as their own ledger line (`bonus`), stored on the bet (`bonus` column
and `detail.bonus`), and logged in `bet.settled` (`bonus`, `bonusVip`, `bonusVipBp`,
`bonusFullCardBp`) and in a separate `bet.bonus` event. The drop itself (path, slot, multiplier and
payout) is not changed, so it still verifies against the seeds. When a max payout is set, it caps
payout plus bonus. The Control Panel's "real edge" counts bonuses as paid out.

A gold star marks Discord Nitro members (`premium_type` from `/users/@me`); Server Boosters are read
from the member's `premium_since`. Both are checked at login and every 10 minutes, with the role.

## Seasons

Seasons work like the bot's: they usually run a calendar year, and whoever holds the most chips at
the end wins.

- The first run creates a **Test Season** that ends on 31 December.
- **End season** (Control Panel, Seasons tab, after a confirmation) saves the final standings
  (chips, then XP, then name, to break ties) and the winner, and pauses play: no drops and no
  punches until the next season starts. Balances are left as they were.
- **Start season** (after a confirmation) takes a name, a planned end (one year by default) and the
  starting chips. Every player's balance is set to the starting chips, and anyone else holding chips
  is set to 0. Each change is a `season` ledger line. Players who join mid-season get the starting
  chips too. The planned end is a reminder: a season only ends when an admin ends it.
- Past seasons and their standings stay viewable in the Control Panel and in the lobby's
  Leaderboard tab. XP, VIP levels and punch cards carry over from season to season.

## Themes

Admins pick the casino's theme in the Control Panel (Casino tab): **Classic** or **Christmas**. It
applies to everyone, and open casino windows pick it up within 30 seconds. The casino windows'
title bars follow the casino theme, not the desktop's own Christmas toggle. To add a theme, add it
to `THEMES` in `src/casino/casino.ts` and give it rules under
`body[data-casino-theme="<id>"]` in `casino.css`. All theme art is drawn in CSS.

## Rules admins can change (Control Panel)

- **Casino tab:** theme; house edge (default 1 %); max payout per drop (default off); the punch
  card (each day's chips, surprise chance and range, full-card bonus and hours, booster extra, XP per
  punch); VIP thresholds and bonuses (saved together, and each level needs more XP than the one
  below); give or take chips; takings (wagered, paid, bonuses, real edge); the books check; every
  player.
- **Seasons tab:** the current season, ending it, starting the next, starting chips, and past
  seasons' standings.

Every change is recorded in the admin history and the casino's event log.

## Logging for monitoring

Every action writes an append-only row to the `events` table and a pino JSON line with the same
fields, `component: "casino"`, `event`, `eventId`, `user`, ... Types: `player.join`, `site.visit`,
`daily.punch`, `daily.fullcard`, `bet.settled`, `bet.bonus`, `bet.rejected`, `bet.error`,
`seed.rotate`, `wallet.grant`, `season.start`, `season.end`, `theme.change`, `settings.<key>`.
A `bet.settled` line has the request ID, IP, amount, rows, risk, path, slot, multiplier, payout,
bonus, net, balances before and after, seed hash, client seed, nonce, house edge and whether the max
payout capped it. A `season.end` line has the winner and the top 10.

To feed Loki and Grafana later, either:

1. **Logs:** point Promtail (or Grafana Alloy) at the portal container's Docker logs, or at
   `/data/logs/portal.log`, and keep lines where `component = "casino"`. Label by `event`.
2. **Pull:** a collector calls `GET /api/admin/casino/events?after=<last id>` (admin session) and
   pages through; IDs never repeat or skip.

## The January cutover (plan)

Until then the casino uses test chips in its own database, apart from the Discord casino's economy.

1. Announce the date. Before it, export `casino.db` for the record.
2. End the Test Season from the Seasons tab. Test chips are **not** converted: they were free and
   grew with testing. Bets, seeds, standings and events stay for audit.
3. Switch the wallet: the ledger's `move()` becomes calls to the real economy (same kinds: bet,
   payout, bonus, daily, season, grant), behind the same transaction rules. The games, seeds and
   logs don't change.
4. Start the first real season from the Seasons tab, with its starting chips.

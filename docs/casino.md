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

**The house can lose on bonuses, on purpose.** With the default 1 % house edge, the edge after
bonuses is about 0.5-0.9 % for Silver; Gold and Platinum can go slightly below 0 on high-risk 9
rows (to about -0.6 %); and during a full-card bonus players come out ahead by 0.25-8.5 %. That is
deliberate: the casino is a seasonal, player-against-player contest for made-up prizes, not a
business, so it doesn't need to come out ahead. Chips only decide who has the most at the end.

A gold star marks Discord Nitro members (`premium_type` from `/users/@me`); Server Boosters are read
from the member's `premium_since`. Both are checked at login and every 10 minutes, with the role.

## Seasons

Seasons are run entirely from the Control Panel's **Seasons** tab. Whoever holds the most chips at
the end wins (ties go to the most XP, then the name). A season can be any length: a month, a year,
or anything else.

- **Create** a season with a name, a start and an end (date and time, in the admin's time zone),
  and the starting chips. It can start **now** or at its start time. It can't overlap the current
  season, and only one can wait to start. A waiting season can be changed, started now, or cancelled.
- **Starting a season is the season reset**, so everyone starts even: every player's chips are set
  to the starting chips (anyone else holding chips is set to 0), and punch cards, streaks and
  full-card bonuses are cleared. **XP, and so VIP levels, carry over.** The ledger and the event
  log are never touched, so everything stays auditable. Each balance change is a `season` ledger
  line. Players who join mid-season get the starting chips too. Bet history and "today" stats only
  show the current season.
- The reset only ever runs on an admin's say-so: when they press start (after a confirmation), or
  when a season they scheduled (after a confirmation that says it will reset everyone) reaches its
  start time.
- **At its end time a season ends by itself**: the final standings and the winner are saved, and
  play and punches pause. The portal checks every 30 seconds and before every bet, so it ends on
  time even with no one playing. Admins can also **stop** it early (after a confirmation).
- With no season running and none scheduled, the Seasons tab shows a prompt to run the reset and
  start the next one.
- The first run creates a **Test Season** that ends at the end of the year.

**Reminders.** By default players are warned **7 days, 24 hours and 12 hours** before the end.
Admins change the list (in hours) on the Seasons tab. Once a reminder is reached, the casino shows a
red banner with a countdown, and the desktop shows a balloon, once per player per reminder (the
desktop checks every 5 minutes). Someone who comes back late gets only the nearest reminder. Each
one shown is logged as a `season.reminder` event.

**For players:** the lobby shows a countdown to the end of the season (or to the next season's
start), and the **Seasons** tab has the current season, the time left, the standings, the next
season, past seasons and their winners with final standings, and the rules.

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
- **Seasons tab:** the current season (change its name or end, or stop it), the next season
  (create, schedule, change, start now, cancel), reminders, and past seasons' standings.

Every change is recorded in the admin history and the casino's event log.

## Logging for monitoring

Every action writes an append-only row to the `events` table and a pino JSON line with the same
fields, `component: "casino"`, `event`, `eventId`, `user`, ... Types: `player.join`, `site.visit`,
`daily.punch`, `daily.fullcard`, `bet.settled`, `bet.bonus`, `bet.rejected`, `bet.error`,
`seed.rotate`, `wallet.grant`, `season.create`, `season.edit`, `season.cancel`, `season.start`,
`season.end` (with `reason`: `time` or `admin`), `season.reminder`, `theme.change`, `settings.<key>`.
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
2. Stop the Test Season from the Seasons tab (or let it end at its end time). Test chips are **not** converted: they were free and
   grew with testing. Bets, seeds, standings and events stay for audit.
3. Switch the wallet: the ledger's `move()` becomes calls to the real economy (same kinds: bet,
   payout, bonus, daily, season, grant), behind the same transaction rules. The games, seeds and
   logs don't change.
4. Create the first real season from the Seasons tab, with its dates and starting chips.

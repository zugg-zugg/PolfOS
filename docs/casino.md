# Polfwack Casino

A desktop app on the watch portal (PolfOS): **Polfwack Casino** opens the lobby, and from there
**Hilo**, **Plinkko**, **Mines**, **Keno**, **Blackjack**, **Bayou Big Wheel** and **Dice**. Players are the portal's viewers, so the casino uses their Discord
name and picture. Screens: `docs/casino-screens/`. Design references: `docs/casino-previews/`.

## Pieces

| File | What it does |
|---|---|
| `src/casino/fair.ts` | Provably fair randomness: HMAC-SHA256(serverSeed, `clientSeed:nonce:round`). |
| `src/casino/plinkko.ts` | 8-16 rows, low/medium/high risk. Our own tables, scaled to return 1 - house edge, never more. |
| `src/casino/keno.ts` | Keno: 1-10 picks from 40, 10 drawn, Classic/Low/Medium/High risk. Tables from the exact odds; its settings and checks. |
| `src/casino/store.ts` | The casino's own SQLite file (`CASINO_DATABASE_FILE`, default `/data/casino.db`). Ledger, bets, seeds, players, seasons, standings, events. |
| `src/casino/casino.ts` | The rules: bets in one transaction, seeds, the punch card, VIP bonuses, seasons, themes, settings, the event log. |
| `src/portal/casino-routes.ts` | `/api/casino/*` for players, `/api/admin/casino/*` for the Control Panel (admin role only). |
| `src/portal/keno-routes.ts` | `/api/casino/keno` (rules, tables) and `/keno/bet`; `/api/admin/casino/keno` and `/keno/settings`. |
| `src/portal/public/casino.js` | Lobby, Plinkko, Provably Fair, Bet History windows. `casino.css` holds the UI kit and the themes. |
| `src/casino/mines.ts` | Mines maths: multipliers, payouts and the mine layout from the seeds. Pure, so the verifier runs it too. |
| `src/casino/mines-game.ts` | Mines rounds on the casino's books: start, reveal, cash out, auto-bet, stale rounds, settings. See [Mines](#mines). |
| `src/portal/mines-routes.ts` | `/api/casino/mines/*` for players, `/api/admin/casino/mines/*` for the Control Panel. |
| `src/portal/public/mines.js`, `mines.css`, `admin-mines.js` | The Mines window, its check in the Provably Fair window, and the Control Panel's Mines section. |
| `src/casino/hilo.ts` | Hilo maths: the guesses on offer, multipliers, the called-shot table and the cards from the seeds. Pure, so the verifier runs it too. |
| `src/casino/hilo-game.ts` | Hilo rounds on the casino's books: start, guess, skip, cash out, called shots, stale rounds, settings. See [Hilo](#hilo). |
| `src/portal/hilo-routes.ts` | `/api/casino/hilo/*` for players, `/api/admin/casino/hilo/*` for the Control Panel. |
| `src/portal/public/hilo.js`, `hilo.css`, `hilo-admin.js` | The Hilo window (both themes), its check in the Provably Fair window, and the Control Panel's Hilo section. |
| `src/portal/public/keno.js`, `keno.css`, `keno-admin.js` | The Keno window, its look (both themes), and its Control Panel section. |
| `src/casino/blackjack.ts` | Blackjack rules: cards from the seeds, dealing, actions, settling. Pure, so the verifier repeats it. |
| `src/casino/blackjack-game.ts` | Blackjack rounds on the casino's books: start, actions, stale rounds, settings. See [Blackjack](#blackjack). |
| `src/portal/blackjack-routes.ts` | `/api/casino/blackjack/*` for players, `/api/admin/casino/blackjack/*` for the Control Panel. |
| `src/portal/public/blackjack.js`, `blackjack.css`, `admin-blackjack.js` | The Blackjack window (both themes), its check in the Provably Fair window, and the Control Panel's Blackjack section. |
| `src/casino/bayou.ts` | Bayou Big Wheel: the 54-segment wheel, the bonus wheel, Free Spin re-spins and the daily free spin. Maths pure; settings and checks. See [Bayou Big Wheel](#bayou-big-wheel). |
| `src/portal/bayou-routes.ts` | `/api/casino/bayou`, `/bayou/bet`, `/bayou/free` (GET state, POST spin); `/api/admin/casino/bayou` and `/bayou/settings`. |
| `src/portal/public/bayou.js`, `bayou.css`, `bayou-admin.js` | The Bayou Big Wheel window (both themes), the lobby's free-spin pop-up ad, its check in the Provably Fair window, and its Control Panel section. |
| `src/portal/public/img/bayou/` | The owner's pixel art: decks 2 and 3 are the game's backgrounds (they rotate), deck 1 is the lobby tile, and the captain's four poses. |
| `src/casino/dice.ts` | Dice: the roll, win chance and multiplier maths (pure, so the verifier runs it too), its settings and checks. |
| `src/portal/dice-routes.ts` | `/api/casino/dice` (limits) and `/dice/bet`; `/api/admin/casino/dice` and `/dice/settings`. |
| `src/portal/public/dice.js`, `dice.css`, `dice-admin.js` | The Dice window, its look (both themes), and its Control Panel section. |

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

The bonus, and the full-card bonus, are a share of the **profit** on a winning bet in any game
(payout minus bet). Nothing is added to a losing bet. The two add up: a Gold player with a full card gets 17 %
of the profit. They are paid as their own ledger line (`bonus`), stored on the bet (`bonus` column
and `detail.bonus`), and logged in `bet.settled` (`bonus`, `bonusVip`, `bonusVipBp`,
`bonusFullCardBp`) and in a separate `bet.bonus` event. The bet itself (Plinkko's path and slot,
Keno's draw, Mines' board, the multiplier and payout) is not changed, so it still verifies against the seeds. When a max payout is set, it caps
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
the end wins. **Ties share the win**: everyone tied on the most chips is a winner (XP doesn't break
ties). The standings give tied players the same place (1, 1, 3), and the lobby, the Seasons page, past
seasons, the Control Panel and the `season.end` event all list every winner (stored in
`seasons.winners`, casino migration 5; seasons that ended before keep their single winner). Nobody
wins a season where nobody has chips. A season can be any length: a month, a year, or anything else.

**Time zones.** Season times are stored as instants. Every player sees start and end times, and
the countdown, in their own browser's time zone; admins enter them in theirs.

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
- **At its end time a season ends by itself**: the final standings and the winners are saved, and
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
season, past seasons and their winners (all of them, on a tie) with final standings, and the rules.

## Themes

Admins pick the casino's theme in the Control Panel (Casino tab): **Classic** or **Christmas**. It
applies to everyone, and open casino windows pick it up within 30 seconds. The casino windows'
title bars follow the casino theme, not the desktop's own Christmas toggle. To add a theme, add it
to `THEMES` in `src/casino/casino.ts` and give it rules under
`body[data-casino-theme="<id>"]` in `casino.css`. All theme art is drawn in CSS.

## Keno

Pick 1 to 10 numbers from 1-40 (click them, or **Auto Pick**; **Clear Table** empties the board),
choose a risk level, and bet. The casino draws 10 numbers; drawn numbers show as black LED tiles,
hits turn green with a gold star. Under the board is the payout table for your number of picks and
risk, one cell per hit count; the hit count lights up as the balls come out. The draw is revealed
one ball at a time over 1.5 seconds (admin setting) with a tick per ball and a chime per hit, on the
Casino channel of the volume mixer. **Instant bet** shows it all at once. Space bets.

**Auto** mode: number of bets (0 = until stopped), on win and on loss (reset to the base bet, or
increase by a percentage), stop on profit, stop on loss. Each auto bet is sent with its run ID and
count, so the server can enforce the admin's maximum and the log shows the run.

### The tables

P(h hits with n picks) = C(n, h) · C(40 - n, 10 - h) / C(40, 10). For every (picks, risk) the
table is built from those odds: risk sets the fewest hits that pay anything and the top prize (at a
1 % edge), the steps between are a curve, and the lowest paying entry is solved so the expected
return is exactly 1 - house edge. **No partial refunds**: a hit count that would pay under 1x pays
nothing, and its share of the return moves to the other winning hit counts (scaled up together, so
the curve keeps its shape; the top prize only takes it when nothing else pays). Prizes are rounded to tidy numbers, and the rounding is put back
into the small prizes (under 10x) in whole basis points, so every table returns 1 - edge to within
0.005 % of the bet and never more (tested at 0-10 % edges). The tops move with the edge. Payback is
the same at every risk; risk only spreads it: Low pays small amounts often (from 3 hits of 10),
High pays nothing for most hit counts (nothing under 6 hits of 10). Top prizes at 10 picks and 1 %:
Classic 2,000x, Low 300x, Medium 5,000x, High 10,000x (second tier, 9 hits: 422x, 126x, 904x,
2,528x). With 1 pick only a hit can pay, so every risk pays 3.96x; with 2 picks Medium and High both
pay 17.16x for 2 hits. The Control Panel shows every top.

### Fairness

The draw is a partial Fisher-Yates shuffle of 1..40 using the first 10 floats of the same
HMAC-SHA256(serverSeed, `clientSeed:nonce:round`) as Plinkko: for ball i, swap position i with
i + floor(f_i · (40 - i)). Keno and Plinkko share the player's seeds and nonce. The Provably Fair
window has a Game picker: with Keno it repeats the draw, counts the hits of the numbers you enter,
and compares it with the casino's result; Bet History's Verify fills it in.

### Keno settings (Casino tab, Keno section)

| Setting | Default |
|---|---|
| Keno is open | on |
| Risk levels offered | all four (at least one must stay) |
| Picks | 1 to 10 |
| Min bet / max bet | off / off |
| Max payout per bet, bonuses included | off (the casino-wide cap also applies; the lower one wins) |
| Auto-bet | allowed, no limit on bets per run |
| Draw animation | 1,500 ms for all 10 balls |
| Instant bet | players may use it |

Keno has no edge of its own: it uses the casino-wide house edge (Casino tab, Rules), and its
tables rescale to it. They save together (all or nothing), and each change is a `settings.keno<Name>` event and a
"keno setting" line in the admin history. The section also shows Keno's takings for 24 hours,
7 days, the current season and all time (bets, wagered, paid, bonuses, house won, real edge).

Keno settles through the same code as every bet (`Casino.settleBet`): one transaction, the same
ledger lines (`bet`, `payout`, `bonus`), 10 bets a second at most, never below zero, VIP and
full-card bonuses on the profit as their own line, no play between seasons, and bet history and
lobby stats scoped to the current season like Plinkko.

## Dice

Pick a win chance and Roll Under or Roll Over, then bet. Drag the slider, or type a multiplier or a
win chance: the other fields follow. The button between them shows the target and swaps the
direction (the chance stays the same). The casino rolls a number from 0.00 to 99.99. The track is
green where you win and red where you lose. A marker slides to the roll while the LED counts to it,
over half a second (admin setting), with a rattle on the Casino channel of the volume mixer.
**Instant bet** shows it at once. Space bets. **Auto** mode works like Keno's: number of bets, on win
and on loss (reset, or increase by a percentage), stop on profit, stop on loss.

### The maths

The roll is a whole number from 0 to 9,999, shown in hundredths. Roll Under wins when the roll is
below the target, so the win chance is the target. Roll Over wins when the roll is above the target,
so the win chance is 9,999 minus the target. Landing on the target always loses. A chance is counted
in rolls out of 10,000, so 5,000 is 50.00 %.

Multiplier (basis points) = floor((10,000 − house edge) × 10,000 ÷ chance). Rounding down keeps the
return at 1 − edge or a little under it (never more than 0.0001 under; tested at 0-10 % edges).
At 1 %: 50 % pays 1.98×, 98 % pays 1.0102×, 0.01 % pays 9,900×. A win must pay at least 1.01×, so the
highest chance also depends on the edge: 98 % at 1 %, 89.10 % at the 10 % maximum.

### Fairness

The roll is floor(f × 10,000), where f is the first float of the same
HMAC-SHA256(serverSeed, `clientSeed:nonce:round`) as every other game. Dice shares the player's
seeds and nonce. The Provably Fair window's Game picker has Dice: it repeats the roll, decides the
bet for the target and direction you enter, and compares it with the casino's result. Bet History's
Verify fills it in.

### Dice settings (Casino tab, Dice section)

| Setting | Default |
|---|---|
| Dice is open | on |
| Win chance | 0.01 % to 98 % (the 1.01× rule can lower the top) |
| Min bet / max bet | off / off |
| Max payout per bet, bonuses included | off (the casino-wide cap also applies; the lower one wins) |
| Auto-bet | allowed, no limit on bets per run |
| Roll animation | 500 ms |
| Instant bet | players may use it |

Dice has no edge of its own: it uses the casino-wide house edge (Casino tab, Rules). Settings save
together (all or nothing), and each change is a `settings.dice<Name>` event and a "dice setting" line
in the admin history. The section also shows the highest chance and top payout at today's edge, and
Dice's takings for 24 hours, 7 days, the current season and all time.

Dice settles through the same code as every bet (`Casino.settleBet`): one transaction, the same
ledger lines, 10 bets a second at most, never below zero, VIP and full-card bonuses on the profit as
their own line, and no play between seasons.

## Hilo

A card is face up. Guess whether the next card is higher or lower; every right guess raises the
multiplier, a wrong one loses the bet. **Skip** turns the next card for free. **Cash out** after
any right guess. Aces are low, Kings high, and suits don't count. Up and Down arrows guess, S skips,
C or Enter cashes out.

**The guesses.** On 2 to Queen: "Higher or Same" and "Lower or Same". On an Ace: "Higher" and
"Same". On a King: "Lower" and "Same". So no guess wins on all 13 ranks, and every right guess pays
more than the last. Each button shows its chance and the multiplier a right guess brings.

**Maths.** A guess that wins on w of the 13 ranks has a fair price of 13/w. After right guesses on
w1, w2, ... the multiplier is 13/w1 × 13/w2 × ... × (1 − edge), worked out in whole numbers and
rounded down to a basis point. The edge is taken **once per round**, not once per guess (one
casino-wide edge), so cashing out at any point returns 1 − edge or a little under, never more. At
1 %: Higher on an Ace (12 ranks) pays 1.07×; Same on an Ace pays 12.87×.

**Call your shot.** Before the round the player can call a mark: a number of right guesses in a row
(2 to 20 by default). It costs an extra 25 % of the bet (admin setting), staked on the mark. Until
the mark is hit the player **can't skip or cash out**. Hitting it pays the stake × the shot table
at once, as its own ledger line, and that bonus is theirs whatever happens next; the round then
plays on as normal. Missing it in any way (a wrong guess, or the round settled as stale, by an admin
or at a season end) loses the bet and the stake. A round settled before any card was played returns
the bet; the stake is still lost (otherwise a player could wait out a bad first card).

The shot table is worked out from **the best possible play**. Right guesses aren't independent:
winning "Higher" from a 2 tends to leave a high card face up. So `shotOdds(mark)` counts, exactly
and over the 13 ranks, the ways to make `mark` right guesses in a row when every guess is the one
that keeps the most ways open. The table pays (1 − edge) ÷ that chance, rounded down, so no way of
playing gets back more than 1 − edge (tests check this exactly, and against brute force for short
calls). Skips are off until the mark is hit so the player can't wait for an easy card. At 1 %:

| Call | Pays (× stake) | Chance with perfect play |
|---|---|---|
| 2 | 1.70× | 58.1 % |
| 3 | 2.28× | 43.5 % |
| 5 | 4.07× | 24.3 % |
| 10 | 17.36× | 5.70 % |
| 15 | 74.07× | 1.34 % |
| 20 | 316.03× | 0.31 % |

**Provably fair.** Each round uses one nonce of the player's seeds. Card i is floor(f × 52) for the
i-th float of HMAC-SHA256(serverSeed, `clientSeed:nonce:round`); rank = card mod 13 (0 = Ace),
suit = card ÷ 13. Card 0 is face up at the start, and each guess or skip turns the next. The seed
can't be changed while a round is open. The Provably Fair window's "Verify a Hilo round" box
redoes the cards in the browser, replays the guesses and compares cards and multiplier with the
casino's. Bet History's Verify fills it in.

**Server authority.** The round lives in the `hilo_rounds` table (casino migration 13): bet, seed
and nonce, the edge and caps locked at the start, the called shot (mark, stake, table multiplier,
bonus paid and when), and the guesses and skips so far. One open round per player (a unique index);
it comes back on reload. Only cards already turned are ever sent. When it ends it is one bet (game
`hilo`): amount = bet + side stake, payout = main payout + shot bonus, so takings and the books
include both. VIP and full-card bonuses are paid on the round's profit, as for Mines.

**Stale rounds.** After the stale timeout (60 minutes) with no click, a round is settled: cashed
out at the multiplier reached, or the bet returned if no card was played. A called shot not yet hit
is lost, with the bet. The same rule applies when an admin closes a round and when a season ends.

### Hilo settings (Control Panel, Casino tab, Hilo)

| Setting | Default | Notes |
|---|---|---|
| Game open | on | Closed: no new rounds; open ones can still be finished. |
| Min bet / max bet | off / off | |
| Max payout per round | off | Called-shot bonus included. Reaching it cashes the round out. The casino-wide cap also applies; the lower one wins. Locked per round. |
| Max multiplier on the main bet | off | Reaching it cashes the round out (once any called shot is decided). Locked per round. |
| Most skips in one round | no limit | |
| Stale round timeout | 60 minutes | 0 = never. |
| Clicks per player per second | 8 | |
| Calling a shot | allowed | |
| Side stake | 25 % of the bet | 1-100 %. Locked per round. |
| Shortest / longest call | 2 / 20 | 1-50. |

Each change is a `settings.hilo.<key>` event (before and after) and a "hilo setting" line in the
admin history. The section shows the shot table at today's edge, takings (bet plus side stake),
called-shot results (called, hit, staked, bonuses paid, real edge), how rounds ended, and the open
rounds with a Close button.

### Hilo events

Same table and log line as the rest (`component: "casino"`). Types: `hilo.start`, `hilo.guess`,
`hilo.skip`, `hilo.shot` (the mark hit and its bonus paid), `hilo.cashout`, `hilo.bust`,
`hilo.autocashout` (`outcome` is `capped`, `stale` or `admin`; `reason` is `stale`, `admin` or
`season-end`), `hilo.void`, `bet.bonus`, `bet.rejected` (`game: "hilo"`, `action` = start / guess /
skip / cashout / seed-rotate, `reason`), `bet.error`, and `settings.hilo.<key>`. Round events carry
`roundId`, `requestId`, `ip`, `amount`, `seedId`, `serverHash`, `clientSeed`, `nonce`, `houseEdgeBp`,
the caps, the called shot (`shotMark`, `shotStake`, `shotBp`), and balances before and after. Guess
and skip events add the cards (`from`, `to`, with names), `ways`, `chance`, `win`, `multiplierBp`
and `payout`; the end events add every card, the actions, `mainPayout`, `shotPaid`, `shotMissed`,
`staked`, `net` and `durationMs`.

## Rules admins can change (Control Panel)

- **Casino tab:** theme; the house edge for every game (default 1 %; there are no per-game edges,
  and old `kenoHouseEdgeBp` / `mines.houseEdgeBp` rows in the settings table are ignored); max
  payout per bet, for every game (default off); the punch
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
payout capped it. Keno's `bet.settled` has the same fields with `picks`, `pickCount`, `risk`,
`drawn` (in order), `hits`, `hitCount` instead of rows, path and slot, plus `autoRun` and
`autoIndex` for auto bets. Every line has `game`. Keno's `bet.rejected` reasons: `disabled`,
`amount`, `minBet`, `maxBet`, `picks`, `risk`, `auto`, `autoLimit`, `season`, `rate`, `funds`.
Dice's `bet.settled` has `target`, `direction`, `chance`, `roll`, `won` and `winMultiplierBp` (plus
`autoRun` and `autoIndex`). Its `bet.rejected` reasons: `disabled`, `amount`, `minBet`, `maxBet`,
`direction`, `target`, `auto`, `autoLimit`, `season`, `rate`, `funds`.
A `season.end` line has `winners` (everyone tied on the most chips), `tied`, the first `winner`
(for old readers) and the top 10 (with shared `place` and `winner` on each).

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

## Mines

A 5×5 board hides 1 to 24 mines. The player picks a bet and the number of mines, then turns tiles
one at a time. Each safe tile (a gold star chip) raises the multiplier; a mine loses the bet. They
can cash out after any safe tile. **Pick Random Tile** turns one at random. When the round ends the
whole board is shown. **Auto-bet**: tick it, click tiles to pick a pattern, and set how many rounds
and optional stop-if-down / stop-if-up limits; each round turns the pattern in the order picked and
cashes out if every tile was safe. Clicking a tile with no round going starts one with the current
bet and turns that tile.

**Maths.** After k safe tiles with m mines the fair multiplier is
C(25, k) / C(25 − m, k) = ∏ (25 − i) / (25 − m − i) for i = 0..k−1. We pay that × (1 − house edge),
computed exactly with whole numbers and rounded down to a basis point, so any plan ("turn k tiles,
then cash out") returns 1 − edge and never more. Payouts are whole chips, rounded down. The tests
check every mine count and every k, plus a million simulated rounds.

**Provably fair.** Each round uses one nonce of the player's seeds. The mines are the first m tiles
of a Fisher-Yates draw over tiles 0-24: float i (from the same HMAC stream as Plinkko) picks one of
the 25 − i tiles left. The layout never leaves the server while the round is open, and the player's
seeds can't be changed (revealed) until it ends. Bet History's **Verify** opens the Provably Fair
window's "Verify a Mines round" box, which redoes the draw in the browser and compares it with the
casino's board.

**Server authority.** The round lives in the `mines_rounds` table (casino migration 4; migration 5 adds
the locked caps). The bet is taken
when it starts, in one transaction with the nonce; balances can't go below zero. One open round per
player (a unique index backs it up). Reloading or reopening the window resumes it. Tiles, cash-outs
and starts are rate-limited per player (8 a second by default). A round becomes a row in `bets`
(game `mines`) when it ends, so history, takings, leaderboards and the books check all include it.

**Stale rounds.** A round with no clicks for the stale timeout (60 minutes by default) is settled
for the player: cashed out at the multiplier they had reached, or, if they hadn't turned a tile,
their bet is returned. This is the fairest rule we found: nothing is lost for walking away, and no
risk is taken on their behalf. The portal checks every minute and on every Mines request. An admin
can settle an open round the same way from the Control Panel.

**Caps.** If a max multiplier or max payout is set and a round reaches it, the round is cashed out
for the player at the cap (more tiles could only add risk). The house edge (the casino-wide one) and
both caps are **locked on the round when it starts** (`house_edge_bp`, `max_multiplier`,
`max_payout`), so changing settings mid-round never changes an open round: every way it can end
(cash-out, cleared, capped, stale, admin close, season end) pays by the locked values. The max payout
locked is the lower of Mines' own and the casino-wide max payout per bet. Rounds opened before the
caps were locked use the settings of the day.

**Bonuses and seasons.** A winning round gets the same VIP and full-card bonuses as Plinkko: a
share of the profit, paid as its own `bonus` ledger line (so the round still verifies) and kept
within the max payout. Mines follows the season clock like Plinkko: every Mines request first lets a
season past its end time end, and no rounds start while play is paused between seasons. A season
ending (on time or stopped by an admin) first settles every open round by the stale rule, dated at the
season's end (`reason: "season-end"`), so the final standings count those chips. Bet History and the
lobby's "today" stats show the current season only, Mines rounds included; the Control Panel's Mines
takings add a "This season" row.

### Mines settings (Control Panel, Casino tab, Mines)

| Setting | Default | Notes |
|---|---|---|
| Game open | On | Off: no new rounds; open rounds can still be finished. |
| Auto-bet allowed | On | |
| Fewest / most mines | 1 / 24 | |
| Mines picked when the window opens | 3 | Clamped to the fewest/most. |
| Min bet / max bet | Off / off | 0 = off. |
| Max payout per round | Off | 0 = off. The casino-wide max payout per bet also applies; the lower wins. Locked at round start. |
| Max multiplier | Off | Whole ×; 0 = off. Locked at round start. |
| Stale round timeout | 60 minutes | 0 = never. |
| Most rounds in one auto-bet run | 1,000 | |
| Clicks per player per second | 8 | Starts, tiles and cash-outs. |

The section also shows Mines' takings (rounds, wagered, paid, bonuses, house won and real edge for 24 hours,
7 days, this season and all time), how rounds ended, and every open round with what it pays now and when it
would be settled, with a **Close** button. Every change is in the admin history and the event log.

### Mines events

Same table and log line as the rest (`component: "casino"`). Types: `mines.start`, `mines.reveal`,
`mines.cashout`, `mines.bust`, `mines.autocashout` (`outcome` is `cleared`, `capped`, `stale` or
`admin`; `reason` is `stale`, `admin` or `season-end` for the last two), `bet.bonus`, `mines.void` (settled as stale or by an admin before any tile: bet returned),
`bet.rejected` (`game: "mines"`, `action` = start / reveal / cashout / auto / seed-rotate, `reason`),
`bet.error`, and `settings.mines.<key>` (before and after). Round events carry `game`, `roundId`,
`requestId`, `ip`, `amount`, `mines`, `tiles` (safe tiles turned), `revealed`, `tile`,
`multiplierBp`, `payout`, `bonus`, `balanceBefore`, `balanceAfter`, `seedId`, `serverHash`, `clientSeed`,
`nonce`, `houseEdgeBp`, `maxMultiplier`, `maxPayout` (the values locked on the round) and `auto`; the ending ones add `betId`, `outcome`, `mineTiles`, `net`,
`capped` and `durationMs`.

Screens: `docs/casino-screens/mines-*.png`.

## Blackjack

The player against the dealer, with hit, stand, double, split and insurance. The player bets and
presses **Deal**; the round then takes one click per action, like Mines.

**Rules.** Blackjack (an ace and a ten-value card as the first two cards, not after a split) pays
3:2: payout = bet + ⌊bet × 3 / 2⌋. A win pays 1:1 and a push returns the bet. The dealer stands on
soft 17 and peeks: with an ace or ten-value up card it checks for blackjack before the player acts,
and a dealer blackjack ends the round at once (the player loses only the first bet, or pushes with
their own blackjack). **Double** on any two-card hand, also after a split: the hand's bet doubles and
it gets exactly one card. **Split** two cards of the same rank (K+K, not K+Q), up to 4 hands; each new
hand bets the same as the hand split. Split aces get one card each and can't be split again, and 21
after a split pays 1:1. **Insurance** is offered when the dealer shows an ace: it costs ⌊bet / 2⌋ (not
offered on a 1-chip bet) and pays 2:1 if the dealer has blackjack. A hand that reaches 21 stands by
itself; if every hand busts, the dealer doesn't draw. No surrender and no auto-bet.

**House edge: the owner's exception.** Blackjack doesn't use the casino-wide house edge. It pays the
classic 3:2, 1:1 and 2:1, and its edge comes from the rules: about 0.5 % with perfect basic strategy
(0.51 % for these rules on an infinite deck). Bets store `houseEdgeBp` 0. There is no Blackjack edge
setting.

**Provably fair.** An infinite deck: every card is drawn on its own from a full 52-card deck, card =
⌊float × 52⌋ with the floats from the player's seeds and one nonce per round (rank = card mod 13,
suit = ⌊card / 13⌋). Cards are used in the order they're dealt: player, dealer up card, player, dealer
hole card, then each card when it's needed (hits, split hands' second cards, doubles, then the
dealer's draws). The bet's `detail.cards` lists them in that order. Bet History's **Verify** opens the
"Verify a Blackjack round" box, which redoes the cards in the browser and compares them.

**Server authority.** The round lives in `blackjack_rounds` (casino migration 6) as JSON, hole card
included, and the dealer's hole card never leaves the server while the round is open: not in the
window, not in events. One open round per player (a unique index backs it up), and the player's seeds
can't be changed during it. Reloading resumes it. Deals and actions are rate-limited per player.
Every extra stake (double, split, insurance) is its own `bet` ledger line, checked against the
balance. A finished round is **one** row in `bets` (game `blackjack`): amount = every chip staked,
payout = everything paid back, detail = every hand's cards, bet and result.

**Stale rounds and seasons.** A round with no clicks for the stale timeout (60 minutes by default),
closed by an admin, or open when a season ends is **played out for the player**: an open insurance
offer is declined, every unfinished hand stands, the dealer plays, and the round is paid as normal
(`stale`, or `admin` for an admin close or a season end, with `reason: "season-end"`). The max payout
is the lower of Blackjack's and the casino-wide one and is locked on the round when it starts. VIP and
full-card bonuses are paid on a round's profit, as for Mines.

### Blackjack settings (Control Panel, Casino tab, Blackjack)

| Setting | Default | Notes |
|---|---|---|
| Game open | On | Off: no new rounds; open rounds can still be finished. |
| Min bet / max bet | Off / off | 0 = off. Checks the opening bet only; doubles, splits and insurance may go past it. |
| Max payout per round | Off | 0 = off. The casino-wide max payout per bet also applies; the lower wins. Locked at round start. |
| Stale round timeout | 60 minutes | 0 = never. Max 7 days. |
| Clicks per player per second | 8 | Deals and actions. |

The section also shows Blackjack's takings, how rounds ended, and every open round (staked, hands,
phase, when it would be played out) with a **Close** button. Every change is in the admin history
and the event log.

### Blackjack events

Same table and log line as the rest (`component: "casino"`). Types: `blackjack.start` (`playerCards`,
`dealerUp`), `blackjack.action` (one per hit / stand / double / split / insure / decline: `action`,
`extra` chips staked, `hand`, `playerCards`), `blackjack.end` (`outcome` `done`, `stale` or `admin`;
`hands`, `dealer`, `dealerTotal`, `insurance`, `insurancePayout`, `staked`, `multiplierBp`, `payout`,
`bonus`, `net`, `capped`, `durationMs`, and `reason` for stale and admin closes), `bet.bonus`,
`bet.rejected` (`game: "blackjack"`, `action`, `reason`), `bet.error`, and `settings.blackjack.<key>`
(before and after). Round events carry `game`, `roundId`, `requestId`, `ip`, `amount`, `staked`,
`balanceBefore`, `balanceAfter`, `seedId`, `serverHash`, `clientSeed`, `nonce` and `maxPayout`.

## Bayou Big Wheel

A money wheel on a riverboat deck at dusk. The player puts chips on one or more symbols and spins;
the wheel lands on one of 54 segments.

| Symbol | Segments | Pays at a 1 % edge (stake included) |
|---|---|---|
| Crawfish | 23 | 2.202× |
| Catfish | 15 | 3.3764× |
| Gator | 7 | 7.2351× |
| Fleur-de-lis | 4 | 12.6615× |
| Banjo | 2 | 25.3231× |
| Lucky Moon | 1 | 50.6463× |
| Polfwack Belle | 1 | the bonus wheel: 21.46× to 200× |
| Free Spin | 1 | 3 free re-spins of the same bet |

- **Free Spin** re-spins the whole bet 3 times at no cost. A Free Spin landed during the re-spins pays
  nothing, so it never retriggers. It's one bet: one stake, one payout, one row in `bets`.
- **The Belle** spins a 12-segment bonus wheel, and only the chips on the Belle are paid by it. Its top
  segment is 200× at a 1 % edge; the others scale so the Belle returns the same as every other symbol.
- **The maths.** A bet sees 1 + 3/54 spins on average, so a symbol with k segments pays
  (1 - edge) · 54 / k / (57/54), floored to a basis point. Every symbol returns 1 - edge (to within
  0.005 %), never more. Everything moves with the casino-wide house edge.
- **The daily free spin.** Once every 24 hours (rolling, from the last one) a player spins for free.
  Each symbol pays a fixed prize (defaults 250 / 500 / 1,000 / 2,500 / 5,000 / 10,000, and the Belle
  10,000 × the bonus wheel), a Free Spin gives 3 more, and no max payout applies. It averages about
  10,900 chips, mostly from the Belle (up to 2,000,000). A new season gives everyone their free spin
  back (`players.free_spin_at`, migration 7, is cleared by the season reset). It's paid as its own
  ledger kind, `freespin`, and saved as a bet of 0 under the game `bayou-free`, so it verifies and
  shows in Bet History while the wheel's own takings stay true. No VIP or full-card bonus.
- **The lobby pop-up.** Each time the lobby opens while a free spin is waiting, a 2000s-style pop-up
  ad window opens (`bayou-ad`); its button opens the wheel. Admins can turn it off.

### Fairness

Each bet takes 8 floats from the seeds and nonce: float 0 picks the segment (floor(f · 54), counting
clockwise from the Belle under the flapper), floats 1-3 the re-spins (used only after a Free Spin),
and floats 4-7 the bonus wheel for spin 0-3 (floor(f · 12), used only when that spin is the Belle).
The bonus wheel's values depend on the edge, which is stored on the bet. The Provably Fair window's
Bayou box repeats it, for bets and free spins alike. `test/bayou.test.ts` checks the browser copy of
the wheel and its maths against the server's.

### Bayou Big Wheel settings (Control Panel, Casino tab, Bayou Big Wheel)

| Setting | Default | Notes |
|---|---|---|
| Open | On | Off refuses bets and free spins. |
| Min bet / max bet | Off / off | All the chips on one spin together. 0 = off. |
| Max payout per bet | Off | 0 = off. The casino-wide cap also applies; the lower wins. Never applies to the daily free spin. |
| Spin animation | 6,000 ms | 1-15 seconds. Re-spins take 60 % of it. |
| Daily free spin | On, every 24 hours | 1-168 hours. |
| Lobby pop-up ad | On | |
| Free spin prizes | 250 … 10,000 | One per symbol; the Belle's is multiplied by the bonus wheel. |

The section also shows each symbol's multiplier and return, the wheel's takings, and the free spins
paid out (count, total, average). Every change is a `settings.bayou<Name>` event and a "bayou
setting" line in the admin history.

### Bayou Big Wheel events

Bets use `bet.settled` (`game: "bayou"`, plus `chips`, `landed` (each spin's symbol), `bonusBp`
and `respins`), `bet.bonus`, `bet.rejected` (reasons `disabled`, `symbol`, `amount`, `minBet`,
`maxBet`, `funds`, `season`, `rate`) and `bet.error`. Daily free spins use `freespin.settled`
(`game: "bayou-free"`, `prizes`, `landed`, `bonusBp`, `payout`, `balanceAfter`, the seeds and nonce),
`freespin.rejected` (`season`, `player`, `notReady`) and `freespin.error`.

## Backshot Billiards

Player-vs-player 8-ball. The house takes nothing and VIP and punch card bonuses don't apply.

- **Physics** (`src/casino/backshot-physics.ts`): only the server runs it. A player sends aim, power and
  tip offset; the server returns the end positions, the events and 30 fps frames for browsers to animate.
  The rack comes from fair floats, so it can be checked.
- **Rules** (`src/casino/backshot-rules.ts`): one rack of 8-ball. The text players see is in
  `src/portal/public/backshot-rules.js`, used by the table's Rules button and the tournament bracket page.
- **Rating and stats** (`src/casino/backshot-stats.ts`, migration 9): Elo ratings (start 1000, K 32) and
  lifetime stats: match wins, losses and draws, early 8s, tournament wins and losses, and tournament
  prize chips. They are bragging rights only. **No season reset touches them.** A match or tournament is
  recorded once by its id, so a retry is safe. A draw is a match with no winner.
- **Tables and matches** (`src/casino/backshot-game.ts`, migration 10, routes in `src/portal/backshot-routes.ts`):
  a player opens a table (winner takes all, or per ball) and another joins. Casual matches are one rack.
  Stakes are held when each player sits down (ledger kind `backshot_hold`; per ball holds 8 ball prices:
  7 balls and the win) and paid out when the match ends (`backshot_pay`), in one transaction. One table
  or match per player at a time.
  - **Fairness:** each match has its own server seed; its hash shows from the start and the seed is
    revealed at the end. Rack n = `floats(serverSeed, "clientSeedA:clientSeedB", n)`; rack 0's extra
    float picks the breaker (seat a below 0.5). Every placement, shot and clock foul is in `backshot_shots`.
  - **Clocks:** `tick()` runs every second. A 45 s shot clock is a foul. A player whose table streams are
    all closed for 3 minutes forfeits; both away is a draw.
  - **Endings:** a win, a concede, away, both away (draw), an admin calling it off (draw, chips back), or
    the season ending (chips back, unrated). Open tables can be cancelled by their owner before anyone joins.
  - **Chip dumping:** when one player's net winnings from the same opponent over 24 hours reach
    `backshotFlagChips` (default 10,000; 0 = off), a `backshot.flag` event and a "backshot chip dumping
    flag" line go in the admin history, once as it crosses the line.
  - **XP:** a chip match that ends with a winner gives each player `backshotXpBp` (default 25 = 0.25 %)
    of the chips they put up, rounded down. Friendly 0-chip matches and draws give none. No other game
    gives XP for bets; this was the owner's choice for pool.
  - **Open tables** nobody joins close after 30 minutes and hand the stake back (end reason `expired`).
  - **Settings** (Control Panel, Casino tab, Backshot Billiards): `backshotEnabled`, `backshotFlagChips`, `backshotXpBp`.
  - **Events:** `backshot.open`, `backshot.join`, `backshot.end`, `backshot.flag`, `backshot.xp`.
- **The table window** (`src/portal/public/backshot.js` and `.css`, shared drawing and the rack check in
  `backshot-shared.js`): a lobby with Tables, Watch, Leaderboard, My Stats and Rules tabs, and the table
  itself. Players aim with the pointer (click to lock, arrow keys to fine-tune), set power and spin, and
  shoot. On the 8 they click a pocket to call it. Everyone at the table plays back the same frames from
  the match stream (`/api/casino/backshot/events?id=`). Each stream gets the match with its own seat in
  `you`; the game itself sends it with `you: null`. The cloth and rail colours are CSS variables
  (`--bs-felt` and friends), so each theme can repaint the table.
  - **Provably Fair:** the casino's Provably Fair window has a Backshot box. A finished match's
    Check fairness button fills it in; it rebuilds the rack and the breaker and checks the seed's hash.
  - **Control Panel** (`backshot-admin.js`): the three settings, plus every open table and live match with
    a Call off button (draw, chips back, in the admin history).
- **Shooting** (browser side, `backshot.js`): the cue follows the mouse. Press and drag straight back to
  set the power (a pull of `PULL_FULL`, 0.32 m of table, is 100 %), and let go to shoot. Letting go without
  pulling, Esc or a right-click calls the stroke off. Moving sideways during a pull doesn't turn the cue. On a
  touch screen a tap aims. Keys: the arrows fine-tune the aim (Shift for finer) and hold it until the mouse moves
  away, Up and Down set the power on the meter, and Space shoots at it. The server only ever gets the angle,
  power and spin, so none of this changes the physics or what Provably Fair checks.
- **The table screen:** players and the shot clock on top, spin and buttons on the left, the power meter on the
  right, then the hint, the chat and an **At the table** list.
  - **Live cue:** while it's your turn, the browser sends where your cue is (`POST /api/casino/backshot/aim`,
    at most every 100 ms; the server passes on at most one every `AIM_EVERY_MS`, 50 ms, per match). It goes out
    as an `aim` event on the match's stream, so the opponent and spectators see the cue and the power meter
    move. Nothing is stored or logged.
  - **At the table** lists both players, then spectators by name, with their ratings, as a `crowd` event
    whenever someone opens or closes the match. Spectators in PolfIM's invisible mode stay off the list.
- **Table chat** (`src/casino/backshot-chat.ts`, migration 11, browser side `backshot-chat.js`): one chat per
  match, shared by both players and everyone watching. It's open while the table is open or the match is
  on, and for 2 minutes after a played match ends, for a "gg" (`CHAT_AFTER_MATCH_SECONDS`). Browsers keep
  the match's stream open that long. Up to 300 characters a line and 20 lines per 20 seconds. Lines go out
  on the match's stream (`chat` and `chat-delete` events), and the history (latest 50) is fetched again
  whenever the stream reconnects. Chat is kept **7 days**, deleted lines included.
  - **Moderation (admins only):** delete a line, or time a player out of every table's chat for 1 minute,
    10 minutes, 1 hour or 1 day (or lift it). Both go in the admin history. Admins aren't held by timeouts.
  - **Events:** `backshot.chat` (with the text), `backshot.chat.rejected`, `backshot.chat.delete`,
    `backshot.chat.timeout`.
- **Tournaments** (`src/casino/backshot-tournament.ts`, migration 12, browser side `backshot-tourney.js`,
  Control Panel in `backshot-admin.js`). The owner's rules:
  - **Admins only** set them up: a name, the most players (2 to 64), and who pays. **House-paid:** the admin
    sets the prize pool and the house pays it. **Entry fee:** each player pays it at sign-up (ledger kind
    `backshot_entry`), and the pool is every fee. The house takes nothing either way.
  - Players sign up and can withdraw (fee back) until an admin starts it. Starting draws the bracket and
    closes any casual table an entrant has open.
  - **Single elimination, one rack a match.** No chips change hands in a match; ratings and stats count.
    The **two semi-final losers play off for 3rd**, so 1st to 4th are decided exactly.
  - **The draw is random and provably fair:** entrants sorted by user ID, then shuffled from the end with
    `floats(serverSeed, "id1,id2,…", 0)`. Seed 1 is first. Bracket positions follow the usual seed order
    (for 8: 1, 8, 4, 5, 2, 7, 3, 6), so byes go to the first seeds drawn. The seed's hash shows at sign-up,
    and the seed itself once the bracket is drawn. Provably Fair has a box that redoes the draw.
  - A match starts when both its players are known and free. **They get 10 minutes to come to the table**
    (`show_by`); the shot clock starts once both are there. If only one comes, they go through (rated). If
    nobody comes, the higher seed (seat a) goes through, unrated. After that the usual 3-minute away rule
    applies.
  - **Prizes:** 1 to 4 paid places. By default the split depends on entrants: 2–4 players 100 %, 5–8 70/30,
    9 or more 50/30/20. The admin can set their own split (1 to 4 shares adding up to 100 %) when setting it
    up. A place nobody finished in, and any rounding, goes to 1st. Prizes are ledger kind `backshot_prize`,
    and the result goes into everyone's lifetime stats (`recordTournament`).
  - A player still in a tournament (or waiting for the 3rd-place playoff) can't sit at casual tables.
  - Admins can **award** a stuck tournament match to one player (unrated) instead of calling it off, and
    can **call off** a whole tournament: matches on end with nobody going through and every entry fee goes
    back. The season ending does the same. Setting up, starting, calling off and awarding are in the admin
    history.
  - **Events:** `backshot.tourney.create`, `.signup`, `.withdraw`, `.start` (with the seeds and the revealed
    seed), `.match`, `.advance`, `.finish`, `.cancel`.

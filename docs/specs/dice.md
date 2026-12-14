# Spec: Dice

Written by: Claude Code (`/write-spec`) · Built by: Cline (`/step.md dice`) · Status: ready

## Context
Adds Dice to Polfwack Casino. The player picks a win chance and Roll Under or Roll Over, and the
casino rolls a number from 0.00 to 99.99. The lower the chance, the bigger the payout. Each bet is
one request with one outcome, so it copies Keno: one file for the logic, one for the routes, one window.

## Decisions
Everything settled with the owner. The builder must not change or add to these.

- **Pattern to copy:** Keno (`src/casino/keno.ts`, `src/portal/keno-routes.ts`, `src/portal/public/keno.js`),
  because a bet is one step. The logic and settings go in `src/casino/dice.ts`.
- **Name:** "Dice" (a generic game name, like Keno). File prefix `dice`, CSS prefix `dc-`, setting prefix `dice`.
- **The roll:** one float `f` from `floats(serverSeed, clientSeed, nonce, 1)` in `fair.ts`.
  roll = `Math.floor(f × 10_000)`, a whole number from 0 to 9,999, shown as 0.00 to 99.99
  (hundredths). One nonce per bet, shared with the other games.
- **Target and direction:** the bet has a `target` (a whole number 0–9,999 in hundredths) and a
  `direction`, `"under"` or `"over"`.
  - Roll Under wins when `roll < target`. Win chance = `target` outcomes.
  - Roll Over wins when `roll > target`. Win chance = `9_999 − target` outcomes.
  - A chance is counted in outcomes of 10,000, so chance 5,000 = 50.00 %.
  - Swapping the direction keeps the chance: Under T ↔ Over `9_999 − T`.
- **Payout:** uses the **casino-wide house edge** (`this.#casino.houseEdgeBp()`), no edge of its own.
  Win multiplier in basis points = `Math.floor(((10_000 − houseEdgeBp) × 10_000) / chance)`.
  At the default 1 % edge: 50 % pays 1.98× (19,800 bp), 98 % pays 1.0102× (10,102 bp), 0.01 % pays 9,900×.
  A win pays `Math.floor(amount × multiplierBp / 10_000)`. A loss pays 0 and stores `multiplierBp` 0.
  Rounding the multiplier down means the return is at most 1 − edge, and at most 0.0001 below it.
- **Win chance range:** from `diceMinChance` (default 1 = 0.01 %) to `diceMaxChance` (default 9,800 = 98 %).
  **A win must pay at least 1.01× (10,100 bp)**: the highest chance players can pick is also capped at
  `Math.floor(((10_000 − houseEdgeBp) × 10_000) / 10_100)` (9,801 at 1 % edge, so 98 % still applies;
  8,910 at the 10 % maximum edge). The server refuses any other chance.
- **Settings** (Control Panel, stored flat like Keno's):

  | Key | Default | Min | Max | Meaning |
  |---|---|---|---|---|
  | `diceEnabled` | 1 | 0 | 1 | 1 = open |
  | `diceMinChance` | 1 | 1 | 9800 | lowest win chance, in hundredths of a % |
  | `diceMaxChance` | 9800 | 1 | 9800 | highest win chance, in hundredths of a % |
  | `diceMinBet` | 0 | 0 | 1e12 | 0 = off |
  | `diceMaxBet` | 0 | 0 | 1e12 | 0 = off |
  | `diceMaxPayout` | 0 | 0 | 1e12 | 0 = off; the casino-wide cap also applies, the lower one wins |
  | `diceAutoBet` | 1 | 0 | 1 | auto-bet allowed |
  | `diceMaxAutoBets` | 0 | 0 | 1e6 | most bets per auto run, 0 = no limit |
  | `diceRollMs` | 500 | 0 | 5000 | roll animation, in ms |
  | `diceInstantBet` | 1 | 0 | 1 | players may pick Instant bet |

  `diceMinChance` may not be above `diceMaxChance`, and the min bet may not be above the max bet (both 400).
- **Auto-bet:** the same advanced auto-bet as Keno (number of bets, on win / on loss reset or increase
  by %, stop on profit, stop on loss), run in the browser one bet at a time, each bet sent with
  `auto: { run, index }` so the server enforces `diceMaxAutoBets`.
- **Bonuses, limits, rate:** all from `casino.settleBet(...)`, as for Keno: running season, 10 bets a second,
  never below zero, the max payout, VIP and full-card bonuses as their own ledger line.
- **Logging:** `bet.settled` carries `target`, `direction`, `chance`, `roll`, `won`, `winMultiplierBp`
  (plus `autoRun`, `autoIndex` for auto bets). `bet.rejected` reasons: `disabled`, `amount`, `minBet`,
  `maxBet`, `direction`, `target`, `auto`, `autoLimit` (plus `season`, `rate`, `funds` from `settleBet`).
  Settings changes are `settings.dice<Name>` events and "dice setting" lines in the admin history.
- **Lobby:** added `2026-12-14`, hook `"UP TO 9,900×"`. There is no Dice "Coming Soon" tile to delete.
- **Not in scope:** the casino wiki (`casino-wiki.js` describes the Discord bot, not the web casino),
  hotkeys other than Space, and any Dice-only house edge.

## Open questions
None.

## Steps
One step = one new Cline task. Each step reads at most about 300 lines and changes one or two files.
Line numbers are from `main` at commit `836a48c`. If a range looks wrong, Grep for the quoted text.

### [ ] 1. The maths: `src/casino/dice.ts`
- **Read:** `src/casino/fair.ts` lines 1–25; `src/casino/keno.ts` lines 1–20
- **Change:** `src/casino/dice.ts` (new)
- **Do:** Create the file with exactly this code (the class comes in step 3):
  ```ts
  import { floats } from "./fair.ts";
  import { BP } from "./plinkko.ts";

  /**
   * Dice: the casino rolls a whole number from 0 to 9,999, shown as 0.00 to
   * 99.99. The player picks a target and Roll Under (wins when roll < target)
   * or Roll Over (wins when roll > target). The win chance is the number of
   * winning rolls out of 10,000, and the multiplier is (1 - house edge) / chance,
   * rounded down to a basis point, so the return is 1 - edge and never more.
   * A win always pays at least 1.01x: higher chances are refused.
   */

  export const DICE_OUTCOMES = 10_000;
  export const DICE_DIRECTIONS = ["under", "over"] as const;
  export type DiceDirection = (typeof DICE_DIRECTIONS)[number];
  /** The widest range admins may allow, in winning rolls out of 10,000 (0.01 % to 98 %). */
  export const DICE_MIN_CHANCE = 1;
  export const DICE_MAX_CHANCE = 9800;
  /** A win must pay at least 1.01x. */
  export const DICE_MIN_MULTIPLIER_BP = 10_100;

  /** How many of the 10,000 rolls win for this target and direction. */
  export function winChance(target: number, direction: DiceDirection): number {
    return direction === "under" ? target : DICE_OUTCOMES - 1 - target;
  }

  /** The target that gives this chance: the reverse of winChance. */
  export function targetFor(chance: number, direction: DiceDirection): number {
    return direction === "under" ? chance : DICE_OUTCOMES - 1 - chance;
  }

  /** The win multiplier in basis points: (1 - edge) / chance, rounded down. */
  export function diceMultiplier(chance: number, houseEdgeBp: number): number {
    return Math.floor(((BP - houseEdgeBp) * DICE_OUTCOMES) / chance);
  }

  /** The expected return of a bet at this chance, as a fraction of the bet. */
  export function expectedReturn(chance: number, houseEdgeBp: number): number {
    return (chance / DICE_OUTCOMES) * (diceMultiplier(chance, houseEdgeBp) / BP);
  }

  /** The highest chance whose multiplier is still at least 1.01x at this edge, and never above 98 %. */
  export function highestChance(houseEdgeBp: number): number {
    return Math.min(DICE_MAX_CHANCE, Math.floor(((BP - houseEdgeBp) * DICE_OUTCOMES) / DICE_MIN_MULTIPLIER_BP));
  }

  /** The roll, 0-9,999, from the first float of the seeds. Pure: the verifier in the browser does the same. */
  export function roll(seeds: { serverSeed: string; clientSeed: string; nonce: number }): number {
    return Math.floor(floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, 1)[0]! * DICE_OUTCOMES);
  }

  export interface DiceRound {
    roll: number;
    won: boolean;
    chance: number;
    /** What a win at this chance pays, won or not. */
    winMultiplierBp: number;
    /** What this bet paid: winMultiplierBp on a win, 0 on a loss. */
    multiplierBp: number;
    payout: number;
  }

  /** The outcome of one bet. Pure: the verifier runs this too. */
  export function playDice(
    seeds: { serverSeed: string; clientSeed: string; nonce: number },
    bet: { amount: number; target: number; direction: DiceDirection },
    houseEdgeBp: number,
  ): DiceRound {
    const r = roll(seeds);
    const chance = winChance(bet.target, bet.direction);
    const won = bet.direction === "under" ? r < bet.target : r > bet.target;
    const winMultiplierBp = diceMultiplier(chance, houseEdgeBp);
    const multiplierBp = won ? winMultiplierBp : 0;
    return { roll: r, won, chance, winMultiplierBp, multiplierBp, payout: Math.floor((bet.amount * multiplierBp) / BP) };
  }
  ```
  `tsconfig.json` has `noUnusedLocals`, so the imports the class needs come in step 3, not now.
- **Done when:** `npm run typecheck` passes.

### [ ] 2. Tests for the maths: `test/dice.test.ts`
- **Read:** `src/casino/dice.ts` (all, from step 1); `test/keno.test.ts` lines 1–6 and 95–141
- **Change:** `test/dice.test.ts` (new)
- **Do:** Create the file. Imports: `assert` from `node:assert/strict`, `createHmac` from `node:crypto`,
  `test` from `node:test`, everything exported from `../src/casino/dice.ts`, and `BP` from
  `../src/casino/plinkko.ts`. Write these tests:
  1. `"every win chance pays back 1 - house edge, never more, and less than 0.0001 below it"`:
     for each edge in `[0, 50, 100, 250, 500, 1000]` and each chance from 1 to 9800, `expectedReturn(chance, edge)`
     is `<= 1 - edge / BP + 1e-12` and `> 1 - edge / BP - 1e-4`, and `diceMultiplier(chance, edge)` is a whole number.
     Also assert exactly: `diceMultiplier(5000, 100) === 19_800`, `diceMultiplier(1, 100) === 99_000_000`,
     `diceMultiplier(9800, 100) === 10_102`, `diceMultiplier(5000, 0) === 20_000`.
  2. `"a win always pays at least 1.01x"`: `highestChance(100) === 9800`, `highestChance(1000) === 8910`,
     `highestChance(500) === 9405`. For edges 500 and 1000: `diceMultiplier(highestChance(e), e) >= DICE_MIN_MULTIPLIER_BP`
     and `diceMultiplier(highestChance(e) + 1, e) < DICE_MIN_MULTIPLIER_BP`.
  3. `"target and chance convert both ways, and swapping direction keeps the chance"`:
     `winChance(5000, "under") === 5000`, `winChance(4999, "over") === 5000`, `winChance(0, "over") === 9999`.
     For every chance 1..9800 and both directions, `winChance(targetFor(c, d), d) === c`, and
     `winChance(9999 - targetFor(c, "under"), "over") === c`.
  4. `"the roll is fixed by the seeds, and anyone can repeat it"`: with `seeds = { serverSeed: "server", clientSeed: "client", nonce: 7 }`,
     `roll(seeds)` is a whole number from 0 to 9999 and the same twice. Repeat it by hand: bytes =
     `createHmac("sha256", "server").update("client:7:0").digest()`, `f = b[0] / 256 + b[1] / 256 ** 2 + b[2] / 256 ** 3 + b[3] / 256 ** 4`,
     and `Math.floor(f * 10_000)` equals `roll(seeds)`. Rolls for nonces 0..19 have more than 15 different values.
  5. `"under wins below the target, over wins above it, and the target itself always loses"`:
     find the first nonce from 0 whose `roll` (server `"edge"`, client `"case"`) is from 1 to 9998, call it `r`. Then with
     amount 1000 at edge 100: Under `r` loses (payout 0, multiplierBp 0, `won` false); Under `r + 1` wins and pays
     `Math.floor(1000 * diceMultiplier(r + 1, 100) / BP)`; Over `r` loses; Over `r - 1` wins. Every result has `roll === r`.
  6. `"simulation: rolls are uniform, wins follow the chance, and the return is about 99 %"`: 200,000 nonces
     (server `"sim-seed"`, client `"sim"`), Under 5000, amount 1000, edge 100. Count rolls in 100 buckets
     (`Math.floor(roll / 100)`): chi-squared against 2,000 each must be under 148.2 (99 degrees of freedom, 99.9 %).
     The win rate is within 0.005 of 0.5. Total paid equals wins × `Math.floor(1000 * 19_800 / BP)`, and paid / (n × 1000)
     is within 0.01 of 0.99.
- **Done when:** `npm run typecheck` passes and `node --test test/dice.test.ts` passes all 6 tests.

### [ ] 3. The game class: settings, checks, the bet
- **Read:** `src/casino/dice.ts` (all); `src/casino/keno.ts` lines 180–359
- **Change:** `src/casino/dice.ts` (edit)
- **Do:** Add `import { randomUUID } from "node:crypto";` and `import { type Casino, CasinoError } from "./casino.ts";`
  at the top (as Keno lines 1–2). Add the rest at the end of the file, following Keno lines 180–359 with these differences:
  - `DICE_SETTINGS`: the ten keys from the **Decisions** table, in that order, each `{ default, min, max }`
    with a one-line JSDoc comment. Use `DICE_MIN_CHANCE` / `DICE_MAX_CHANCE` for the chance limits. `as const`.
    `export type DiceSetting = keyof typeof DICE_SETTINGS;` and `export type DiceSettings = Record<DiceSetting, number>;`
  - `export interface DiceBetInput { amount: number; target: number; direction: DiceDirection; auto?: { run: string; index: number } }`
  - `export class Dice` with `readonly #casino: Casino`, a constructor, and:
    - `setting`, `settings`, `setSettings`: as Keno lines 231–259, with "Dice" in the messages. The cross-checks are
      `diceMinChance > diceMaxChance` → 400 `"The lowest win chance can't be above the highest."`, and the min/max bet
      check from Keno line 252. No risk check.
    - `maxChance(s = this.settings()): number` returns `Math.min(s.diceMaxChance, highestChance(this.#casino.houseEdgeBp()))`.
    - `maxPayout(s)`: as Keno lines 267–270 with `s.diceMaxPayout`.
    - `info(userId)` returns: `enabled`, `houseEdgeBp`, `outcomes: DICE_OUTCOMES`, `minChance: s.diceMinChance`,
      `maxChance: this.maxChance(s)`, `minMultiplierBp: DICE_MIN_MULTIPLIER_BP`, `minBet`, `maxBet`, `maxPayout`,
      `autoBet`, `maxAutoBets`, `rollMs: s.diceRollMs`, `instantBet`, then `balance`, `seeds`, `bonus`, `season`, `theme`
      exactly as Keno lines 290–294.
    - `takings(sinceMs)`: as Keno lines 299–302 with `"dice"`.
    - `play(userId, input, context)`: as Keno lines 305–358. `fields = { amount, target, direction, ...auto }`
      (auto as `autoRun`, `autoIndex`, like Keno line 309). Checks, in this order:
      1. `diceEnabled !== 1` → 403 `"Dice is closed right now."`, reason `disabled`
      2. amount (as Keno line 313), then min bet and max bet (Keno lines 314–315, "Dice" instead of "Keno")
      3. `!DICE_DIRECTIONS.includes(input.direction)` → 400 `"Pick Roll Under or Roll Over."`, reason `direction`
      4. With `lo = s.diceMinChance`, `hi = this.maxChance(s)`, `chance = winChance(input.target, input.direction)`:
         if `!Number.isSafeInteger(input.target) || input.target < 0 || input.target > DICE_OUTCOMES - 1 || chance < lo || chance > hi`
         → 400 `` `Pick a win chance from ${(lo / 100).toFixed(2)} % to ${(hi / 100).toFixed(2)} %.` ``, reason `target`
      5. the auto checks from Keno lines 326–330, with "Dice" and the dice settings
      Then `settleBet` with `game: "dice"`. The outcome callback calls `playDice(seeds, { amount, target, direction }, edge)` and returns
      `multiplierBp: r.multiplierBp`, `payout: r.payout`, `result: r`,
      `detail: { target, direction, chance: r.chance, roll: r.roll, won: r.won, winMultiplierBp: r.winMultiplierBp, ...(input.auto ? { auto: input.auto } : {}) }`,
      `log: { target, direction, chance: r.chance, roll: r.roll, won: r.won, winMultiplierBp: r.winMultiplierBp, ...(input.auto ? { autoRun: input.auto.run, autoIndex: input.auto.index } : {}) }`.
- **Done when:** `npm run typecheck` passes and `node --test test/dice.test.ts` still passes.

### [ ] 4. Tests for the game class, part 1: verify, books, logging
- **Read:** `test/keno.test.ts` lines 1–33 and 143–238; `src/casino/dice.ts` from `export const DICE_SETTINGS` to the end
- **Change:** `test/dice.test.ts` (edit)
- **Do:** Add the imports Keno's test has on lines 4–6 and 21–22 (`pino`, `Casino`, `CasinoError`, `hashSeed`,
  `CasinoStore`), `ADMIN`, `H` and a `setup()` like Keno lines 27–33 that returns `dice: new Dice(casino)`.
  Then add three tests, adapted from Keno's:
  1. `"real bets verify against the revealed seeds"` (Keno 143–168): 40 bets of 100, target `1 + ((i * 397) % 9700)`,
     direction `i % 2 ? "over" : "under"` (pick targets so the chance stays within 1..9800: for "over" use
     `targetFor(1 + ((i * 397) % 9700), "over")`). After rotating, each bet's `playDice(...)` with its detail and `b.houseEdgeBp`
     matches `[roll, won, multiplierBp, payout]` = `[d.roll, d.won, b.multiplierBp, b.payout]`. Dice and Plinkko share nonces.
  2. `"the books stay balanced over thousands of Dice and Plinkko bets, and nothing goes below zero"` (Keno 170–204): same shape,
     Dice bets use `{ amount, target: 1 + ((i * 131) % 9800), direction: "under" }`. The over-balance check uses
     `dice.play("p1", { amount: 10 ** 9, target: 5000, direction: "under" })`.
  3. `"every bet, rejection and settings change is logged with the same fields"` (Keno 206–238): the good bet is
     `{ amount: 100, target: 5000, direction: "over", auto: { run: "run-1", index: 4 } }`, the bad one uses `target: 9999, direction: "under"`
     (chance 99.99 %, reason `target`). The key list is: `game, requestId, betId, amount, target, direction, chance, roll, won,
     winMultiplierBp, multiplierBp, payout, bonus, bonusVip, bonusVipBp, bonusFullCardBp, net, balanceBefore, balanceAfter, seedId,
     serverHash, clientSeed, nonce, houseEdgeBp, capped, ip, autoRun, autoIndex`. Check `d.chance === 4999`
     and `[d.game, d.target, d.direction] = ["dice", 5000, "over"]`.
- **Done when:** `node --test test/dice.test.ts` passes all 9 tests and `npm run typecheck` passes.

### [ ] 5. Tests for the game class, part 2: settings, the 1.01× floor, bonuses, seasons
- **Read:** `test/keno.test.ts` lines 240–356; `test/dice.test.ts` lines 1–40
- **Change:** `test/dice.test.ts` (edit)
- **Do:** Add four tests, adapted from Keno's:
  1. `"settings: defaults, checks, and each one changes play"` (Keno 240–314). The default `play` input is
     `{ amount: 100, target: 5000, direction: "under" }`. Defaults equal `DICE_SETTINGS`' defaults, and
     `[diceEnabled, info.houseEdgeBp, diceMinBet, diceMaxBet, diceMaxPayout, diceMaxAutoBets, diceRollMs]` = `[1, 100, 0, 0, 0, 0, 500]`.
     Bad changes refused as a whole: `{ diceMinChance: 5000, diceMaxChance: 4000 }`, `{ diceMaxChance: 9900 }`, `{ diceMinChance: 0 }`,
     `{ diceHouseEdgeBp: 200 }`, `{ nope: 1 }`, `{ diceMinBet: 500, diceMaxBet: 100 }`. Then: disabled (403 `disabled`);
     `direction: "sideways" as DiceDirection` (400 `direction`); `target: 0` Under (400 `target`); `target: 1.5` (400 `target`);
     with `{ diceMinChance: 100, diceMaxChance: 5000 }`: Under 99 and Under 5001 refused (`target`), Over 4998 refused (chance 5001),
     Over 4999 plays, and `info("p")` has `minChance` 100 and `maxChance` 5000; min/max bet; auto and autoLimit (as Keno 287–291).
     The casino-wide edge: at `houseEdgeBp: 400` a bet records `houseEdgeBp` 400 and `detail.winMultiplierBp === diceMultiplier(5000, 400)`.
     Max payout: `diceMaxPayout: 150`, casino-wide 120 → `maxPayout()` is 120; with the casino-wide one off again, 300 bets at
     Under 5000 never pay more than 150 with bonus, and more than 100 of them are capped. Settings changes are events with before and after.
  2. `"a win never pays under 1.01x, at any edge"`: at `houseEdgeBp: 1000`, `info("p").maxChance === 8910`; Under 8911 is refused
     (400 `target`); Under 8910 plays and its `detail.winMultiplierBp >= 10_100`. Back at 100, `maxChance` is 9800.
  3. `"VIP and full-card bonuses are paid as their own line, and the roll still verifies"` (Keno 316–339) with Under 5000 bets of 1000.
  4. `"no Dice between seasons, and more than 10 bets a second are refused"` (Keno 341–356) with `{ amount: 1, target: 5000, direction: "under" }`.
- **Done when:** `node --test test/dice.test.ts` passes all 13 tests, and `npm test` and `npm run typecheck` pass.

### [ ] 6. Routes: `src/portal/dice-routes.ts`, wired into `casino-routes.ts`
- **Read:** `src/portal/keno-routes.ts` lines 1–77; `src/portal/casino-routes.ts` lines 1–8 and 175–181
- **Change:** `src/portal/dice-routes.ts` (new), `src/portal/casino-routes.ts` (edit)
- **Do:** Copy `keno-routes.ts` as `diceRoutes(o: { casino: Casino; dice?: Dice; store: Store; now: () => number })`, with:
  - `Bodies.bet`: `amount: z.int().min(1)`, `target: z.int().min(0).max(DICE_OUTCOMES - 1)`, `direction: z.enum(DICE_DIRECTIONS)`,
    `requestId`, `auto` as Keno lines 12–13. `Bodies.settings` as Keno line 15.
  - `GET /api/casino/dice` → `dice.info(viewer.userId)`.
  - `POST /api/casino/dice/bet` returns `{ id, roll, won, target, direction, chance, winMultiplierBp, multiplierBp, payout, bonus, balance, nonce }`
    (`roll`, `won`, `chance`, `winMultiplierBp` from `b.result`; `target`, `direction` from the request).
  - `GET /api/admin/casino/dice`: `settings`, `defaults`, `limits: DICE_SETTINGS`, `casinoMaxPayout`, `houseEdgeBp`,
    `maxChance: dice.maxChance(s)`, `topMultiplierBp: diceMultiplier(s.diceMinChance, o.casino.houseEdgeBp())`, and `takings`
    as Keno lines 58–63. No `tops`.
  - `POST /api/admin/casino/dice/settings`: as Keno lines 67–75, error `Unknown Dice setting`, admin log action `"dice setting"`.
  - In `casino-routes.ts`: `import { diceRoutes } from "./dice-routes.ts";` next to the Keno import, and `...diceRoutes(o),` after `...kenoRoutes(o),`.
- **Done when:** `npm run typecheck` and `npm test` pass.

### [ ] 7. Route test: `test/portal.test.ts`
- **Read:** `test/portal.test.ts` lines 730–772
- **Change:** `test/portal.test.ts` (edit)
- **Do:** Add a test at the end, `"Dice on the portal: bets settle on the server, and its settings are admin-only and audited"`,
  shaped like the Keno test on lines 730–771:
  - `info.enabled` true, `info.minChance` 1, `info.maxChance` 9800, `info.rollMs` 500, `info.outcomes` 10000.
  - A bet `{ amount: 100, target: 5000, direction: "under", requestId: "r-1" }` → 200; `roll` is 0–9999; `won === (roll < 5000)`;
    `winMultiplierBp` 19800; `balance === 20_000 - 100 + payout`.
  - 400 for `direction: "sideways"`, 400 for `target: 10_000`, 400 for `target: 9999, direction: "under"`, 409 for `amount: 10 ** 9`.
  - History: `history[0].game === "dice"` and `history[0].detail.roll === bet.json.roll`.
  - Admin: 403 for the player on both admin routes; 400 for `{ nope: 1 }` and for `{ diceMinChance: 9000, diceMaxChance: 100 }`;
    saving `{ diceEnabled: 0, diceMaxBet: 500 }` works and writes two `"dice setting"` admin log lines; then a bet is 403.
  - Panel: `settings.diceEnabled` 0, `defaults.diceEnabled` 1, `takings.all` bets 1 / wagered 100, `maxChance` 9800,
    `topMultiplierBp` 99_000_000. Events include the `bet.settled` (game `dice`, requestId `r-1`, with `ip`), a `bet.rejected`
    with reason `disabled`, and `settings.diceMaxBet` by the admin.
- **Done when:** `npm test` passes, including the new test.

### [ ] 8. The window, part 1: layout and controls in `src/portal/public/dice.js`
- **Read:** `src/portal/public/keno.js` lines 1–148 and 247–300
- **Change:** `src/portal/public/dice.js` (new)
- **Do:** Create the file. Same header style, imports and helpers as Keno lines 1–22 (`num`, `pctBp`, `exact`), plus:
  ```js
  const OUTCOMES = 10_000;
  /** A roll or target in hundredths, shown as 0.00-99.99. */
  const two = (x) => (x / 100).toFixed(2);
  /** 1.98×, 49.5×, 9,900× (as kenoMultiplier). */
  export function diceMultiplierText(bp) { /* the body of kenoMultiplier, Keno lines 18–20 */ }
  /** The same maths as src/casino/dice.ts. */
  export const diceMultiplier = (chance, edgeBp) => Math.floor(((BP - edgeBp) * OUTCOMES) / chance);
  export const targetFor = (chance, direction) => (direction === "under" ? chance : OUTCOMES - 1 - chance);
  ```
  Then `export function createDice({ os, onSignedOut })` containing, in this order:
  - **The board:**
    ```js
    const last = h("div", { class: "led" }, "LAST: —");
    const rollLed = h("div", { class: "dc-roll", "aria-live": "polite" }, "--.--");
    const markerText = h("span", {}, "--.--");
    const marker = h("div", { class: "dc-marker", hidden: true }, markerText);
    const slider = h("input", { type: "range", class: "dc-slider", min: 1, max: 9800, step: 1, value: 5000, "aria-label": "Target" });
    const track = h("div", { class: "dc-track under" }, marker, slider);
    const scale = h("div", { class: "dc-scale" }, ["0", "25", "50", "75", "100"].map((t) => h("span", {}, t)));
    const multInput = h("input", { type: "number", min: 1.01, step: 0.0001, "aria-label": "Multiplier" });
    const dirButton = h("button", { class: "btn23 dc-dir", type: "button", onclick: () => flip() }, "Roll Under 50.00");
    const chanceInput = h("input", { type: "number", min: 0.01, max: 98, step: 0.01, "aria-label": "Win chance in percent" });
    const fields = h("div", { class: "dc-fields" },
      h("label", {}, h("small", {}, "Multiplier ×"), multInput),
      h("div", {}, h("small", {}, "Roll over / under (click to swap)"), dirButton),
      h("label", {}, h("small", {}, "Win chance %"), chanceInput));
    const board = h("div", { class: "board dc-board" }, last, rollLed, h("div", { class: "dc-rail" }, track, scale), fields);
    ```
  - **The controls:** Keno lines 57 and 62–90 with `pc.dice.*` storage keys, `dc-` class names, and radio names `dc-win`/`dc-loss`.
    No risk, Auto Pick, Clear Table or picks count. Add `const profitEl = h("b", {}, "0");`.
  - **`el`:** Keno lines 91–112 with class `"pc plinkko dice"`. In the Bet Settings fieldset keep the Bet amount row
    (`dc-flex`, the ½ / 2× / Max buttons) and replace the Risk and Numbers rows with `h("div", { class: "row" }, "Profit on win:", profitEl)`.
  - **State:** Keno lines 115–125 without `picks` and `result`, plus:
    ```js
    let chance = Number(localStorage.getItem("pc.dice.chance")) || 5000;
    let direction = localStorage.getItem("pc.dice.direction") === "over" ? "over" : "under";
    let lastRoll = null;
    ```
  - `setBet` and the listeners from Keno lines 127–138 (no risk listener). `setBet` also calls `drawControls()`.
  - These functions:
    ```js
    const edge = () => info?.houseEdgeBp ?? 100;

    /** Keeps the chance within what the server allows, then redraws the three fields and the slider. */
    function setChance(c) {
      const lo = info?.minChance ?? 1;
      const hi = info?.maxChance ?? 9800;
      chance = Math.min(hi, Math.max(lo, Math.round(c) || lo));
      localStorage.setItem("pc.dice.chance", String(chance));
      drawControls();
    }

    function drawControls() {
      const lo = info?.minChance ?? 1;
      const hi = info?.maxChance ?? 9800;
      const target = targetFor(chance, direction);
      const m = diceMultiplier(chance, edge());
      slider.min = String(direction === "under" ? lo : OUTCOMES - 1 - hi);
      slider.max = String(direction === "under" ? hi : OUTCOMES - 1 - lo);
      slider.value = String(target);
      track.classList.toggle("under", direction === "under");
      track.classList.toggle("over", direction === "over");
      track.style.setProperty("--t", `${target / 100}%`);
      multInput.value = (m / BP).toFixed(4);
      multInput.title = exact(m);
      chanceInput.value = two(chance);
      chanceInput.min = two(lo);
      chanceInput.max = two(hi);
      dirButton.textContent = `Roll ${direction === "under" ? "Under" : "Over"} ${two(target)}`;
      const stake = Math.max(0, Math.floor(Number(amount.value) || 0));
      profitEl.textContent = num(Math.floor((stake * m) / BP) - stake);
      capEl.textContent = info?.maxPayout ? `Max payout: ${num(info.maxPayout)}` : "";
      capEl.hidden = !info?.maxPayout;
    }

    function flip() {
      if (busy || auto) return;
      direction = direction === "under" ? "over" : "under";
      localStorage.setItem("pc.dice.direction", direction);
      sound.click();
      drawControls();
    }

    slider.addEventListener("input", () => setChance(direction === "under" ? Number(slider.value) : OUTCOMES - 1 - Number(slider.value)));
    chanceInput.addEventListener("change", () => setChance(Math.round(Number(chanceInput.value) * 100)));
    multInput.addEventListener("change", () => {
      const m = Math.round(Number(multInput.value) * BP);
      if (!(m > 0)) return drawControls();
      setChance(Math.floor(((BP - edge()) * OUTCOMES) / m));
    });
    ```
    Replace Keno's `maxWin` element (line 87) with `const capEl = h("div", { hidden: true });` and put `capEl` where `maxWin` was in the status bar.
  - `setMode`: Keno lines 140–148.
  - `showButton`: Keno lines 247–260 without the picks check, Auto Pick, Clear Table and risk; instead
    `slider.disabled = multInput.disabled = chanceInput.disabled = dirButton.disabled = busy || Boolean(auto);`
  - `showStatus`: Keno lines 262–265, with "Rolling…" for busy, "Dice is closed." when closed, and "Ready." otherwise.
  - `showBonus`: Keno lines 268–273, with "The roll itself is unchanged" instead of "The draw itself is unchanged".
  - `load`: Keno lines 275–300 using `/api/casino/dice` and "Dice" in the balloon; drop the risk and picks lines and
    `drawTiles()`/`drawPays()`; call `setChance(chance)` (it re-clamps to the new limits), `showButton()` and `showStatus()`.
  - At the end, as Keno lines 453–466 with `shared.dice`, and call `drawControls()` once just before `void load();`.
    Leave the bet button without a click handler: step 9 adds it.
- **Done when:** `node --check src/portal/public/dice.js` passes and `npm run typecheck` passes.

### [ ] 9. The window, part 2: rolling, betting, auto-bet
- **Read:** `src/portal/public/keno.js` lines 302–451; `src/portal/public/dice.js` (all, from step 8)
- **Change:** `src/portal/public/dice.js` (edit)
- **Do:** Add, before the `shared.dice = ...` line:
  - `reveal(r, done)`:
    ```js
    /** Slides the marker to the roll while the LED counts to it, over the admin's roll time (or at once), then calls done. */
    function reveal(r, done) {
      const fast = (instant.checked && info.instantBet) || reducedMotion() || info.rollMs === 0;
      const from = lastRoll ?? 5000;
      marker.hidden = false;
      marker.classList.remove("win", "lose");
      rollLed.classList.remove("win", "lose");
      const end = () => {
        if (closed) return;
        marker.style.transition = "";
        marker.style.left = `${r.roll / 100}%`;
        markerText.textContent = rollLed.textContent = two(r.roll);
        marker.classList.add(r.won ? "win" : "lose");
        rollLed.classList.add(r.won ? "win" : "lose");
        lastRoll = r.roll;
        done();
      };
      if (fast) return end();
      sound.diceRoll();
      const start = performance.now();
      marker.style.transition = `left ${info.rollMs}ms cubic-bezier(.2, .8, .3, 1)`;
      marker.style.left = `${r.roll / 100}%`;
      const tick = () => {
        if (closed) return;
        const t = Math.min(1, (performance.now() - start) / info.rollMs);
        const shown = Math.round(from + (r.roll - from) * (1 - (1 - t) ** 3));
        markerText.textContent = rollLed.textContent = two(shown);
        if (t < 1) revealTimer = setTimeout(tick, 30);
        else end();
      };
      tick();
    }
    ```
  - `bet(stake)`: Keno lines 334–386, with these differences: body
    `{ amount: stake, target: targetFor(chance, direction), direction, requestId: crypto.randomUUID() }`; URL `/api/casino/dice/bet`;
    "Dice" in balloons; no `clearResult()`, `drawTiles()` or `drawPays()`. In the done callback:
    `last.textContent = `LAST: ${two(r.roll)} ${r.won ? "WIN" : "LOSS"} · ${diceMultiplierText(r.multiplierBp)} (${net >= 0 ? "+" : ""}${num(net)})${bonus ? ` +${num(bonus)} BONUS` : ""}``,
    `last.title` as Keno line 375. `recentList.unshift({ roll: r.roll, won: r.won })` (keep 8), and draw it as
    `fill(recent, "Recent: ", recentList.map((x) => h("span", { class: "dc-r", dataset: { c: x.won ? "win" : "lose" } }, two(x.roll))))`.
    `sound.land(r.multiplierBp / BP)`, `refreshLobby()` when `r.multiplierBp >= 10 * BP`.
  - Auto-bet: Keno lines 390–443 unchanged except names (no `colourClass`).
  - Space bets: Keno lines 445–451.
- **Done when:** `node --check src/portal/public/dice.js` passes.

### [ ] 10. The look: `dice.css` and `index.html`
- **Read:** `src/portal/public/keno.css` lines 1–81; `src/portal/public/index.html` lines 1–16
- **Change:** `src/portal/public/dice.css` (new), `src/portal/public/index.html` (edit)
- **Do:** Add `<link rel="stylesheet" href="/dice.css">` after the `keno.css` line in `index.html`. Create `dice.css`:
  - Header comment like `keno.css` line 1.
  - Copy Keno lines 43–62 (controls, tabs, instant, auto box, `.below`) and 64–74 (phones, only the `.pc.dice`, `.dc-board` and `.below` rules),
    renaming `.pc.keno` → `.pc.dice` and `kn-` → `dc-`. Drop the five `.recent span[data-c=...]` colour rules and add:
    ```css
    .pc.dice .recent span[data-c="win"] { background: #2f962f; color: #fff; }
    .pc.dice .recent span[data-c="lose"] { background: #c8c8c8; }
    ```
  - The board:
    ```css
    .pc.dice .dc-board { display: flex; flex-direction: column; justify-content: center; gap: 18px; padding: 40px 28px 16px; }
    /* The big LED readout of the roll. */
    .pc.dice .dc-roll { align-self: center; min-width: 150px; text-align: center; background: #000; color: var(--led); text-shadow: 0 0 8px #f00;
      font: bold 40px "Courier New", monospace; padding: 2px 12px; border: 2px solid; border-color: #404040 #ccc #ccc #404040; }
    .pc.dice .dc-roll.win { color: #3f3; text-shadow: 0 0 8px #0f0; }
    /* The track: green where you win, red where you lose. --t is the target, as a percentage. */
    .pc.dice .dc-rail { position: relative; padding-top: 34px; }
    .pc.dice .dc-track { position: relative; height: 14px; border-radius: 7px; border: 2px solid #0b0b3a; box-shadow: inset 0 2px 3px #0006; }
    .pc.dice .dc-track.under { background: linear-gradient(90deg, #2f962f 0 var(--t), #c0281f var(--t) 100%); }
    .pc.dice .dc-track.over { background: linear-gradient(90deg, #c0281f 0 var(--t), #2f962f var(--t) 100%); }
    /* The slider sits on the track; only its handle shows: a bevelled grey button. */
    .pc.dice .dc-slider { position: absolute; inset: -6px 0; width: 100%; margin: 0; background: transparent; -webkit-appearance: none; appearance: none; cursor: pointer; }
    .pc.dice .dc-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 18px; height: 26px; border: 2px solid; border-color: #fff #404040 #404040 #fff; background: #ece9d8; }
    .pc.dice .dc-slider::-moz-range-thumb { width: 14px; height: 22px; border: 2px solid; border-color: #fff #404040 #404040 #fff; border-radius: 0; background: #ece9d8; }
    .pc.dice .dc-slider:disabled { cursor: default; }
    /* The result: a die-like tile above the track, pointing at the roll. */
    .pc.dice .dc-marker { position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%); padding: 3px 6px; border-radius: 5px;
      background: #fff; color: #1a1a5e; font: bold 14px Tahoma; border: 2px solid #7f9db9; box-shadow: 0 2px 0 #0b0b3a; white-space: nowrap; pointer-events: none; }
    .pc.dice .dc-marker.win { background: linear-gradient(#4cb83a, #1f9a45 50%, #0b6623); color: #fff; border-color: var(--gold); box-shadow: 0 0 10px #ffd700; }
    .pc.dice .dc-marker.lose { background: #c0281f; color: #fff; border-color: #6d0f0c; }
    .pc.dice .dc-scale { display: flex; justify-content: space-between; margin-top: 6px; color: #dfe4ff; font: 11px Tahoma; }
    /* Multiplier, target and win chance, side by side. */
    .pc.dice .dc-fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
    .pc.dice .dc-fields > * { display: flex; flex-direction: column; gap: 2px; }
    .pc.dice .dc-fields small { color: #dfe4ff; font: 11px Tahoma; }
    .pc.dice .dc-fields input { width: 100%; box-sizing: border-box; font: bold 13px Tahoma; }
    .pc.dice .dc-dir { width: 100%; font-weight: bold; }
    @media (prefers-reduced-motion: reduce) { .pc.dice .dc-marker { transition: none !important; } }
    ```
  - In the phone block also add `.pc.dice .dc-fields { grid-template-columns: 1fr; }` and `.pc.dice .dc-roll { font-size: 30px; }`.
  - Christmas, as Keno lines 76–81:
    ```css
    body[data-casino-theme="christmas"] .pc.dice .dc-track.under { background: linear-gradient(90deg, #0f7a32 0 var(--t), #d11 var(--t) 100%); }
    body[data-casino-theme="christmas"] .pc.dice .dc-track.over { background: linear-gradient(90deg, #d11 0 var(--t), #0f7a32 var(--t) 100%); }
    body[data-casino-theme="christmas"] .pc.dice .dc-marker.lose { background: repeating-linear-gradient(135deg, #d11 0 6px, #e0453f 6px 12px); }
    body[data-casino-theme="christmas"] .pc.dice .dc-tabs button.on { background: #b3201b; }
    ```
- **Done when:** `npm run typecheck` passes and `index.html` links `/dice.css` once.

### [ ] 11. The roll sound and the window entry: `sounds.js` and `app.js`
- **Read:** `src/portal/public/sounds.js` lines 205–235; `src/portal/public/app.js` lines 14–20 and 286–296
- **Change:** `src/portal/public/sounds.js` (edit), `src/portal/public/app.js` (edit)
- **Do:**
  - In `sounds.js`, after `kenoHit`:
    ```js
    /** Dice: a quick rattle as the roll starts. */
    export const diceRoll = () =>
      casino(() => [0, 0.05, 0.1, 0.16].forEach((at, i) => note(500 + i * 90, at, 0.04, { type: "square", volume: 0.06, attack: 0.002, bus: casinoBus })));
    ```
  - In `app.js`: `import { createDice } from "./dice.js";` after the Keno import, and after the `keno:` entry:
    ```js
    dice: {
      title: "Dice — Polfwack Casino",
      icon: () => h("img", { src: "/img/casino.svg", alt: "" }),
      casino: true,
      size: [760, 640],
      pad: false,
      create: () => createDice({ os, onSignedOut: () => signedOut() }),
    },
    ```
- **Done when:** `node --check` passes on both files.

### [ ] 12. The lobby, Help and Bet History: `casino.js`
- **Read:** `src/portal/public/casino.js` lines 1–60, 165–175, 478–490, 1007–1066
- **Change:** `src/portal/public/casino.js` (edit)
- **Do:**
  - In `GAMES`, after the Keno entry:
    ```js
    { id: "dice", added: "2026-12-14", name: "Dice", text: "Roll under or over your number. Up to 9,900×!", art: diceArt, bg: "var(--felt)",
      hook: "UP TO 9,900×", pitch: "Pick your own odds, from 0.01 % to 98 %, then roll under or over the line. Long shots pay up to 9,900× your bet. Auto mode bets for you." },
    ```
  - `shared` (line 55): add `dice: null`. After `shared.keno?.refresh();` on line 173, add `shared.dice?.refresh();`.
  - Help tab, after the Keno paragraph (line 486):
    `h("h3", {}, "Dice"), "Pick a win chance (or drag the slider, or type a multiplier) and choose Roll Under or Roll Over. The casino rolls a number from 0.00 to 99.99. Land on the winning side of your target and you win your bet times the multiplier. The lower the chance, the bigger the win, and every chance returns about 99 % over many bets. A win always pays at least 1.01×. Auto mode places bets for you, with on-win and on-loss bet changes and stop-on-profit and loss limits.",`
  - Bet History (lines 1032–1037): add a Dice case before Plinkko:
    `` b.game === "dice" ? `Dice · rolled ${(b.detail.roll / 100).toFixed(2)} · ${b.detail.direction} ${(b.detail.target / 100).toFixed(2)}` ``.
    In the Pays cell (line 1038), Dice shows two decimals: `` b.game === "dice" ? `${Number((b.multiplierBp / BP).toFixed(2))}x` `` before the
    Mines case. The empty text (line 1042) becomes "No bets yet. Go play Plinkko, Mines, Keno or Dice!".
  - Art, after `kenoArt` (line 1065):
    ```js
    function diceArt() {
      const s = svgEl("svg", { width: 120, height: 76 });
      const die = (x, y, pips, turn) => {
        const g = svgEl("g", { transform: `translate(${x} ${y}) rotate(${turn} 15 15)` });
        g.append(svgEl("rect", { width: 30, height: 30, rx: 5, fill: "#ece9d8", stroke: "#7f9db9", "stroke-width": 2 }));
        for (const [cx, cy] of pips) g.append(svgEl("circle", { cx, cy, r: 3, fill: "#b3201b" }));
        s.append(g);
      };
      die(26, 8, [[8, 8], [15, 15], [22, 22]], -12);
      die(62, 12, [[8, 8], [22, 8], [15, 15], [8, 22], [22, 22]], 10);
      const t = svgEl("text", { x: 60, y: 68, "text-anchor": "middle", fill: "#ffd700", "font-size": 14, "font-weight": "bold", "font-family": "Arial Black, Tahoma" });
      t.textContent = "DICE";
      s.append(t);
      return s;
    }
    ```
- **Done when:** `node --check src/portal/public/casino.js` passes.

### [ ] 13. The Provably Fair window: `casino.js`
- **Read:** `src/portal/public/casino.js` lines 800–1004
- **Change:** `src/portal/public/casino.js` (edit)
- **Do:**
  - After `verifyKenoDraw` (line 833):
    ```js
    /** A Dice roll, as src/casino/dice.ts makes it: the first float times 10,000, rounded down (0.00-99.99). */
    export async function verifyDiceRoll(serverSeed, clientSeed, nonce) {
      const [f] = await fairFloats(serverSeed, clientSeed, nonce, 1);
      return Math.floor(f * 10_000);
    }
    ```
  - In `createFairness`: add `["dice", "Dice"]` to the game `<select>` (line 856), and to `v`:
    `diceTarget: h("input", { type: "text", "aria-label": "Dice target", placeholder: "e.g. 50.00" })` and
    `diceDir: h("select", { "aria-label": "Roll under or over" }, [["under", "Roll Under"], ["over", "Roll Over"]].map(([val, l]) => h("option", { value: val }, l)))`.
    Add `let dice = null;` and `const diceRow = h("div", { class: "row" }, "Target:", h("div", { style: "display:flex;gap:4px" }, v.diceDir, v.diceTarget));`,
    hide it in `showGame` unless the game is `"dice"`, and place it after `kenoRow` in the fieldset. The legend becomes
    "Verify a Plinkko drop, Keno draw or Dice roll".
  - `load()`: also fetch `api("/api/casino/dice").catch(() => null)` and keep it in `dice`.
  - `rotate()`: after `shared.keno?.refresh();` add `shared.dice?.refresh();`.
  - `verify()`: `if (v.game.value === "dice") return verifyDice(serverSeed);` after the Keno line.
  - `verifyDice(serverSeed)`, shaped like `verifyKeno` (lines 950–976):
    - `roll = await verifyDiceRoll(...)`; `target = Math.round(Number(v.diceTarget.value) * 100)`; `dir = v.diceDir.value`;
      `chance = dir === "under" ? target : 9999 - target`; `won = dir === "under" ? roll < target : roll > target`.
    - Line 1: `Roll: ${(roll / 100).toFixed(2)}`.
    - Line 2, when `chance` is 1–9999 and `dice` loaded: `Roll ${dir === "under" ? "Under" : "Over"} ${(target / 100).toFixed(2)} (${(chance / 100).toFixed(2)} % chance): ${won ? "a win" : "a loss"}`
      and for a win `, which pays ${exact(Math.floor(((BP - dice.houseEdgeBp) * 10_000) / chance))} at today's house edge.`; otherwise "Fill in a target from 0.00 to 99.99.".
    - When `same` (as Keno line 959 with `"dice"`): the hash line as Keno, and
      `roll === b.detail.roll` → `✔ Same roll as the casino's result: ${b.detail.won ? `a win paying ${exact(b.detail.winMultiplierBp)}` : "a loss"} at that bet's ${pctBp(b.houseEdgeBp)} house edge.`,
      else `✖ Different roll from the casino's result!`.
  - `prefill` (lines 978–990): `v.game.value = b.game === "keno" || b.game === "dice" ? b.game : "plinkko";` and for Dice
    `v.diceTarget.value = (b.detail.target / 100).toFixed(2); v.diceDir.value = b.detail.direction;`.
- **Done when:** `node --check src/portal/public/casino.js` passes.

### [ ] 14. The Control Panel: `dice-admin.js` and `admin.js`
- **Read:** `src/portal/public/keno-admin.js` lines 1–74; `src/portal/public/admin.js` lines 1–10, 248–250 and 296–301
- **Change:** `src/portal/public/dice-admin.js` (new), `src/portal/public/admin.js` (edit)
- **Do:**
  - `dice-admin.js`: copy `keno-admin.js` as `export async function diceAdminSection({ load, act })`, loading `/api/admin/casino/dice`
    into a variable named `d` (Keno calls it `k`),
    with `KEYS` = the ten dice settings in the **Decisions** order, legend "Dice", and these rows instead of Keno's risks, picks, draw and tops table:
    - The open checkbox and note (Keno lines 43–45, "Dice is open").
    - House edge note: `` `House edge: ${(d.houseEdgeBp / 100).toFixed(2)} %, the casino-wide one (set under Rules). Multiplier = (100 % − edge) ÷ win chance. A win must pay at least 1.01×, so at this edge players can pick up to ${(d.maxChance / 100).toFixed(2)} %. The top payout is ${top(d.topMultiplierBp)}.` ``
    - `"Win chance: from "`, `box("diceMinChance", "Lowest win chance", { scale: 100, width: 70 })`, `" % to "`, `box("diceMaxChance", "Highest win chance", { scale: 100, width: 70 })`, `" %"`.
    - Min / max bet, max payout, auto-bet rows (Keno lines 50–58 with dice keys).
    - `"Roll animation: "`, `box("diceRollMs", "Roll time in milliseconds", { width: 70 })`, `" ms"`, and `check("diceInstantBet", "Players may pick Instant bet")`.
    - Save / Defaults buttons ("Save Dice settings", messages with "Dice").
    - Defaults text: "Defaults: open, win chance 0.01 % to 98 %, no bet limits, no max payout, auto-bet on with no run limit, a half-second roll, Instant bet allowed."
    - The takings table (Keno lines 71–73, "Dice takings").
  - `admin.js`: `import { diceAdminSection } from "./dice-admin.js";` after the Keno import; add `diceAdminSection({ load, act })` to the
    `Promise.all` on line 249 as `diceSection`; put `diceSection` after `kenoSection` (line 300); in the Rules note (line 298) say
    "Plinkko, Mines, Keno and Dice all rescale" and "Mines, Keno and Dice can set a lower one of their own".
- **Done when:** `node --check` passes on both files and `npm test` passes.

### [ ] 15. Docs: `docs/casino.md` and `AGENTS.md`
- **Read:** `docs/casino.md` lines 1–24 and 118–215; `AGENTS.md` lines 15–25 and 78–92
- **Change:** `docs/casino.md` (edit), `AGENTS.md` (edit)
- **Do:**
  - `docs/casino.md`: add **Dice** to the opening sentence. Add Pieces rows for `src/casino/dice.ts`, `src/portal/dice-routes.ts`
    and `src/portal/public/dice.js`, `dice.css`, `dice-admin.js`. After the Keno section (before "## Rules admins can change"), add
    `## Dice` with: how to play (slider, the three fields, Roll Under/Over, Instant bet, Space, Auto mode), `### The maths`
    (the roll, win chance, multiplier formula, the 1.01× floor, the three example multipliers from **Decisions**),
    `### Fairness` (one float, `floor(f × 10,000)`, shared nonce, the Provably Fair window's Dice option),
    `### Dice settings` (a table like Keno's with every default), and a paragraph like Keno's on the shared edge and `settleBet`.
    In "Logging for monitoring", add a sentence listing Dice's `bet.settled` fields and `bet.rejected` reasons from **Decisions**.
    Plain short sentences, "chips" not "money".
  - `AGENTS.md`: line 19 becomes "Plinkko, Mines, Keno and Dice so far"; add `dice-routes.ts`, `dice.js/.css` and `dice.ts`
    to the file tree on lines 82, 85 and 88, and `dice.test.ts` to line 89.
- **Done when:** `npm run typecheck` and `npm test` pass.

## Review (Claude Code)
- [ ] `/code-review low` on the branch, findings fixed
- [ ] Owner tried it in the browser (both themes, a phone-sized window, a Verify from Bet History)

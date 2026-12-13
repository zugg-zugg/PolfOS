---
name: add-casino-game
description: Use when adding a new game to Polfwack Casino (for example Roulette, Hi-Lo, Blackjack, Slots, Crash or Video Poker), or when changing how a casino game is wired into the lobby, Control Panel, Provably Fair window or tests. Walks through every file to touch, using Keno as the working example.
---

# Adding a game to Polfwack Casino

Keno is the model to copy. Each step names the Keno file to open; read only the part you need,
because the files are long. Do one step at a time and run `/check.md` after the server part
(steps 1–3) and again at the end.

**Before writing code, ask the owner for anything that isn't settled:** the game's name (it must be
our own, never a real product's name), its rules, its risk levels and its top payout. Never invent
payout numbers.

## Rules that apply to every game

- The game uses the **one casino-wide house edge**: `this.#casino.houseEdgeBp()`. No per-game edge setting.
- Chips are integers. Multipliers are integers in basis points (`BP = 10_000` from `plinkko.ts`).
  Payout = `Math.floor((amount * multiplierBp) / BP)`.
- The outcome comes **only** from `floats(serverSeed, clientSeed, nonce, count)` in `src/casino/fair.ts`,
  inside a **pure** function. Never use `Math.random()` for an outcome.
- Every table must return **at most** 100 % minus the edge over many bets. Write a test that proves it.
- The bet goes through `casino.settleBet(...)`. Don't write to the ledger yourself.
- No TypeScript `enum`, `namespace` or `constructor(private x)`. Import with `.ts` extensions.

## 1. The game's logic: `src/casino/<game>.ts` (copy `src/casino/keno.ts`)

Keep this order:
1. Constants (`KENO_NUMBERS`, `KENO_RISKS = [...] as const` and its type).
2. Table maths: a function that builds the payout table from the exact odds and scales it to the
   edge (`kenoTable(picks, risk, houseEdgeBp)`), plus `expectedReturn(table)` for tests.
3. The pure outcome: `draw(seeds)` and `playKeno(seeds, bet, houseEdgeBp)`, which return the result,
   `multiplierBp` and `payout`. The browser verifier repeats these, so keep them simple.
4. Settings: a `<GAME>_SETTINGS` object of `{ default, min, max }` entries with keys prefixed by the
   game's name (`kenoEnabled`, `kenoMinBet`, `kenoMaxBet`, `kenoMaxPayout`, …). Use `0` to mean "off".
   Include at least `<game>Enabled`, min and max bet, and max payout.
5. A class like `Keno` holding `#casino`, with:
   - `setting(key)`, `settings()` and `setSettings(adminId, changes)`, which save through
     `this.#casino.saveGameSetting(...)`
   - `maxPayout(s)`: the lower of the game's cap and `this.#casino.setting("maxPayout")`, ignoring zeros
   - `info(userId)`: what the window needs, including `balance`, `seeds`, `bonus`, `season` and `theme`
     (copy them from Keno's `info`)
   - `takings(sinceMs)`: `this.#casino.takings(sinceMs).find((r) => r.game === "<game>")`
   - `play(userId, input, context)`: check each input with `reject(status, message, reason)`
     (`this.#casino.rejectBet`), then call:
     ```ts
     this.#casino.settleBet(
       userId,
       { game: "<game>", amount, houseEdgeBp: edge, maxPayout: this.maxPayout(s), fields },
       (seeds) => {
         const r = play<Game>(seeds, ..., edge);
         return { multiplierBp: r.multiplierBp, payout: r.payout, result: r, detail: { ... }, log: { ... } };
       },
       ctx,
     );
     ```
     `detail` is stored on the bet and must hold everything the verifier and Bet History need.

A game with several steps per round (like Mines, where tiles are turned one at a time) is different:
copy `src/casino/mines-game.ts` instead, and ask the owner before starting.

## 2. Routes: `src/portal/<game>-routes.ts` (copy `src/portal/keno-routes.ts`)

- zod schemas in a `Bodies` object. Let the game class do the rule checks.
- `GET /api/casino/<game>` returns `game.info(viewer.userId)`.
- `POST /api/casino/<game>/bet` returns what the window animates, plus `balance` and `nonce`.
- `GET /api/admin/casino/<game>` returns settings, defaults, limits, `houseEdgeBp` and takings.
- `POST /api/admin/casino/<game>/settings` rejects unknown keys, saves, and calls
  `o.store.logAdmin(...)` for each change.
- Add `...<game>Routes(o)` next to `...kenoRoutes(o)` in `src/portal/casino-routes.ts`.

## 3. Tests: `test/<game>.test.ts` (copy the `setup()` at the top of `test/keno.test.ts`)

Cover at least:
- Every table's `expectedReturn` is ≤ 1 − edge (allow `1e-12` for rounding) and above `1 − edge − 5e-5`,
  at several edges, and every multiplier is a whole number ≥ 0 (see Keno's first tests).
- The same seeds and nonce always give the same outcome.
- Bad input is rejected with the right status: amount, the game's own options, disabled game, min and max bet.
- The max payout caps a win, and a win with a VIP bonus records the bonus separately.
- `store.books().mismatched` is empty after a run of bets.

Run `/check.md` now.

## 4. The window: `src/portal/public/<game>.js` + `<game>.css` (copy `keno.js`, `keno.css`)

- Export `create<Game>({ os, onSignedOut })` returning `{ el, close() }`. `close()` must clear every
  timer and set `shared.<game> = null`.
- Load with `api("/api/casino/<game>")`. On a 401 error call `onSignedOut()`.
- Build the DOM with `h()` from `lib.js`. Set styles only through `h()`'s `style` or CSS: the page's
  security policy drops inline `style="..."` in HTML.
- Prefix CSS classes with a short game prefix (Keno uses `kn-`). Style **both** themes: add rules
  under `body[data-casino-theme="christmas"]` as `keno.css` does.
- Sounds go in `src/portal/public/sounds.js` (see `kenoTick` and `kenoHit`).
- Add `<link rel="stylesheet" href="/<game>.css">` to `src/portal/public/index.html`.

## 5. Register the window: `src/portal/public/app.js`

Import `create<Game>`, and add an entry next to `keno:` with `title: "<Name> — Polfwack Casino"`,
the casino icon, `casino: true`, a `size` and `create`.

## 6. The lobby: the `GAMES` list at the top of `src/portal/public/casino.js`

Give the game's entry `id`, `added` (today, as `YYYY-MM-DD`), `name`, `text` (one line for the tile),
`art` (a function drawing original SVG or CSS art; see `kenoArt`), `bg`, `hook` (short, in capitals,
e.g. `"UP TO 10,000×"`) and `pitch` (two sentences for the Featured Game box). Delete the matching
"Coming Soon" entry. That's all the lobby, the spotlight, the ticker and `GAME_NAMES` need.

## 7. Provably Fair and Bet History (in `casino.js`)

- Export a browser copy of the pure outcome (Keno's is `verifyKenoDraw`), using the same float
  derivation, then add the game to the verifier's game `<select>` and a `verify<Game>()` like
  `verifyKeno()`. It must match the server's result exactly.
- In the Bet History table, add a line describing the game's bets, as Keno's
  `Keno · 3/5 hits · low` does.

## 8. The Control Panel (copy `src/portal/public/keno-admin.js`)

Export `async function <game>AdminSection({ load, act })` and add it next to `kenoSection` in
`src/portal/public/admin.js`. Show every setting with its default, and the takings.

## 9. Words

- Lobby help: add an `h("h3", {}, "<Name>")` paragraph in the Help tab of `casino.js`.
- `src/portal/public/casino-wiki.js`: the player and staff sections.
- `docs/casino.md`: add the files to the Pieces table, plus a section with the rules and settings.

Run `/check.md`, then `/finish.md`.

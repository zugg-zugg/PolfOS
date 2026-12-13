import assert from "node:assert/strict";
import { test } from "node:test";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { hashSeed } from "../src/casino/fair.ts";
import { MinesGame, MINES_SETTINGS } from "../src/casino/mines-game.ts";
import { BP, MAX_MINES, MIN_MINES, mineTiles, multiplierBp, multiplierTable, payoutFor, safeChance, TILES } from "../src/casino/mines.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { log } from "./helpers.ts";

const ADMIN = "admin";

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const casino = new Casino({ store, log, now: () => now.t });
  const mines = new MinesGame({ store, casino, log, now: () => now.t });
  return { store, now, casino, mines };
}

/** The fair multiplier as a float, straight from the formula in the brief. */
function fair(m: number, k: number): number {
  let x = 1;
  for (let i = 0; i < k; i++) x *= (TILES - i) / (TILES - m - i);
  return x;
}

/** Finds safe tiles for a round by peeking at the seed, as only a test can. */
function layout(store: CasinoStore, userId: string, nonce: number, m: number): number[] {
  const seed = store.activeSeed(userId)!;
  return mineTiles({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce }, m);
}

test("the multiplier is the fair one times (1 - edge), rounded down, and pays back exactly 1 - edge", () => {
  for (const edge of [0, 100, 250, 1000]) {
    for (let m = MIN_MINES; m <= MAX_MINES; m++) {
      const table = multiplierTable(m, edge);
      assert.equal(table.length, TILES - m + 1);
      assert.equal(table[0], BP);
      for (let k = 1; k <= TILES - m; k++) {
        const bp = table[k]!;
        // Within a basis point of the brief's product formula (floats lose a little at 5 million x).
        const want = fair(m, k) * (BP - edge);
        assert.ok(bp <= want + 1e-6 * want && bp >= want - 1 - 1e-9 * want, `${m} mines, ${k} safe at ${edge} bp: ${bp} vs ${want}`);
        // The return of "turn k tiles, then cash out": P(k safe) × multiplier.
        const rtp = (safeChance(m, k) * bp) / BP;
        const target = 1 - edge / BP;
        assert.ok(rtp <= target + 1e-12, `never more than 1 - edge: ${m}/${k}: ${rtp}`);
        assert.ok(rtp > target - 1e-4, `about 1 - edge: ${m}/${k}: ${rtp}`);
        assert.ok(k === 1 || bp > table[k - 1]!, "each safe tile raises it");
      }
    }
  }
  assert.equal(multiplierBp(1, 1, 100), 10_312); // 25/24 × 0.99 = 1.03125
  assert.equal(multiplierBp(24, 1, 100), 247_500); // 25 × 0.99
  assert.equal(multiplierBp(3, 22, 0), 2300 * BP); // C(25,22) = 2300
  assert.equal(payoutFor(10 ** 9, 5_200_300 * BP), 5_200_300 * 10 ** 9);
});

test("a million simulated rounds return about 1 - edge", () => {
  for (const m of [1, 3, 5, 10, 24]) {
    const k = Math.min(3, TILES - m);
    let paid = 0;
    const n = 200_000;
    const bp = multiplierBp(m, k, 100);
    for (let nonce = 0; nonce < n; nonce++) {
      const bombs = mineTiles({ serverSeed: "sim", clientSeed: `m${m}`, nonce }, m);
      // Always turn tiles 0..k-1.
      let ok = true;
      for (let t = 0; t < k; t++) if (bombs.includes(t)) ok = false;
      if (ok) paid += bp;
    }
    const rtp = paid / BP / n;
    const sd = Math.sqrt((safeChance(m, k) * (1 - safeChance(m, k))) / n) * (bp / BP);
    assert.ok(Math.abs(rtp - 0.99) < 4.5 * sd + 1e-3, `${m} mines: return ${rtp} (sd ${sd})`);
  }
});

test("the layout is fixed by the seeds, has the right number of different mines, and is spread evenly", () => {
  const a = mineTiles({ serverSeed: "s", clientSeed: "c", nonce: 1 }, 5);
  assert.deepEqual(a, mineTiles({ serverSeed: "s", clientSeed: "c", nonce: 1 }, 5));
  assert.notDeepEqual(a, mineTiles({ serverSeed: "s", clientSeed: "c", nonce: 2 }, 5));
  for (let m = MIN_MINES; m <= MAX_MINES; m++) {
    const t = mineTiles({ serverSeed: "s", clientSeed: "c", nonce: m }, m);
    assert.equal(new Set(t).size, m);
    assert.ok(t.every((x) => x >= 0 && x < TILES));
  }
  // Fewer mines are a prefix of the same shuffle, so each mine count is its own fair draw.
  const counts = new Array(TILES).fill(0);
  const n = 50_000;
  for (let nonce = 0; nonce < n; nonce++) for (const x of mineTiles({ serverSeed: "even", clientSeed: "c", nonce }, 3)) counts[x]++;
  const expect = (n * 3) / TILES;
  const chi = counts.reduce((s, c) => s + (c - expect) ** 2 / expect, 0);
  assert.ok(chi < 51.2, `chi-squared ${chi} (24 df, 99.9 % = 51.2)`);
});

test("a round: the bet is taken, safe tiles raise the payout, cashing out pays it, and the layout stays secret until the end", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  const r = mines.start("p", { amount: 1000, mines: 3 }, { requestId: "r1", ip: "203.0.113.7" });
  assert.equal(casino.balance("p"), 9000);
  assert.equal(r.status, "open");
  assert.ok(!("mineTiles" in r), "no layout while open");
  assert.ok(!JSON.stringify(mines.state("p")).includes("mineTiles"));
  const bombs = layout(store, "p", r.nonce, 3);
  const safe = [...Array(TILES).keys()].filter((x) => !bombs.includes(x));
  now.t += 100;
  const a = mines.reveal("p", { roundId: r.id, tile: safe[0]! });
  assert.equal(a.multiplierBp, multiplierBp(3, 1, 100));
  now.t += 100;
  const b = mines.reveal("p", { tile: safe[1]! });
  assert.equal(b.payout, payoutFor(1000, multiplierBp(3, 2, 100)));
  assert.throws(() => mines.reveal("p", { tile: safe[1]! }), (e: CasinoError) => e.status === 409, "same tile twice");
  now.t += 100;
  const out = mines.cashOut("p", { roundId: r.id });
  assert.equal(out.status, "cashout");
  assert.deepEqual(out.result.mineTiles, bombs);
  assert.equal(casino.balance("p"), 9000 + out.result.payout);
  assert.equal(mines.openRound("p"), undefined);
  assert.throws(() => mines.cashOut("p", {}), (e: CasinoError) => e.status === 409);
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.game, "mines");
  assert.equal(bet.payout, out.result.payout);
  assert.deepEqual((bet.detail as { mineTiles: number[] }).mineTiles, bombs);
});

test("hitting a mine loses the bet and shows the board", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  const r = mines.start("p", { amount: 100, mines: 24 });
  const bombs = layout(store, "p", r.nonce, 24);
  now.t += 10;
  const bust = mines.reveal("p", { tile: bombs[0]! });
  assert.equal(bust.status, "bust");
  assert.equal(bust.result!.payout, 0);
  assert.equal(bust.result!.bustTile, bombs[0]);
  assert.deepEqual(bust.result!.mineTiles, bombs);
  assert.equal(casino.balance("p"), 900);
  const ev = store.events(0, 100).find((e) => e.type === "mines.bust")!;
  for (const key of ["roundId", "nonce", "serverHash", "clientSeed", "mines", "tiles", "multiplierBp", "amount", "payout", "balanceBefore", "balanceAfter", "requestId", "tile"]) {
    assert.ok(key in ev.data, key);
  }
});

test("one open round per player, it survives a reload, and the seed can't be revealed during it", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  const r = mines.start("p", { amount: 10, mines: 5 });
  now.t += 10;
  assert.throws(() => mines.start("p", { amount: 10, mines: 5 }), (e: CasinoError) => e.status === 409);
  assert.equal(casino.balance("p"), 990, "the second bet wasn't taken");
  // A reload: the state call brings the same round back.
  const s = mines.state("p");
  assert.equal(s.round!.id, r.id);
  assert.throws(() => casino.rotateSeed("p"), (e: CasinoError) => e.status === 409);
  assert.ok(store.events(0, 100).some((e) => e.type === "bet.rejected" && e.data.action === "seed-rotate"));
  // The unique index backs the rule up even if two starts race.
  assert.throws(() => store.db.prepare("INSERT INTO mines_rounds (user_id, amount, mines, seed_id, nonce, house_edge_bp, status, started_at, updated_at) VALUES ('p', 1, 1, 1, 99, 100, 'open', 0, 0)").run());
  const bombs = layout(store, "p", r.nonce, 5);
  mines.reveal("p", { tile: [...Array(TILES).keys()].find((x) => !bombs.includes(x))! });
  mines.cashOut("p");
  casino.rotateSeed("p");
  // Other players are unaffected.
  casino.grant(ADMIN, "q", 100, "test");
  mines.start("q", { amount: 10, mines: 1 });
});

test("stale rounds: cashed out at what they reached, or the bet returned if no tile was turned", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  casino.grant(ADMIN, "q", 1000, "test");
  mines.setSetting(ADMIN, "staleMinutes", 10);
  const rp = mines.start("p", { amount: 100, mines: 3 });
  mines.start("q", { amount: 100, mines: 3 });
  const bombs = layout(store, "p", rp.nonce, 3);
  now.t += 60_000;
  const safeTile = [...Array(TILES).keys()].find((x) => !bombs.includes(x))!;
  mines.reveal("p", { tile: safeTile });
  now.t += 9 * 60_000;
  assert.equal(mines.sweepStale(), 1, "q went quiet 10 minutes ago; p only 9");
  assert.equal(casino.balance("q"), 1000, "q's bet came back");
  assert.equal(mines.openRound("p")?.id, rp.id);
  now.t += 60_000;
  const s = mines.state("p");
  assert.equal(s.round, null, "p's round was settled on the next call");
  assert.equal(casino.balance("p"), 900 + payoutFor(100, multiplierBp(3, 1, 100)));
  const types = store.events(0, 100).map((e) => e.type);
  assert.ok(types.includes("mines.void"));
  const auto = store.events(0, 100).find((e) => e.type === "mines.autocashout")!;
  assert.equal(auto.data.reason, "stale");
  assert.equal(auto.data.outcome, "stale");
  // Off: rounds stay open forever.
  mines.setSetting(ADMIN, "staleMinutes", 0);
  mines.start("p", { amount: 1, mines: 1 });
  now.t += 365 * 24 * 3600_000;
  assert.equal(mines.sweepStale(), 0);
  assert.deepEqual(store.books().mismatched, []);
});

test("the books balance across thousands of random rounds, auto-bets and stale rounds, and nothing goes below zero", () => {
  const { mines, casino, store, now } = setup();
  const players = ["p1", "p2", "p3", "p4"];
  for (const p of players) casino.grant(ADMIN, p, 200_000, "test");
  mines.setSetting(ADMIN, "staleMinutes", 5);
  let rng = 12345;
  const rand = (n: number) => {
    rng = (rng * 1103515245 + 12345) % 2 ** 31;
    return rng % n;
  };
  let wagered = 0;
  let rounds = 0;
  for (let i = 0; i < 4000; i++) {
    const p = players[rand(players.length)]!;
    now.t += 200 + (rand(50) === 0 ? 6 * 60_000 : 0);
    try {
      const open = mines.openRound(p);
      if (!open) {
        const m = 1 + rand(24);
        if (rand(4) === 0) {
          const tiles = [...Array(TILES).keys()].sort(() => rand(3) - 1).slice(0, 1 + rand(TILES - m));
          const r = mines.auto(p, { amount: 1 + rand(500), mines: m, tiles });
          assert.notEqual(r.status, "open");
          wagered += r.amount;
        } else {
          const r = mines.start(p, { amount: 1 + rand(500), mines: m });
          wagered += r.amount;
        }
        rounds++;
      } else if (open.revealed.length > 0 && rand(3) === 0) {
        mines.cashOut(p);
      } else {
        const free = [...Array(TILES).keys()].filter((x) => !open.revealed.includes(x));
        mines.reveal(p, { tile: free[rand(free.length)]! });
      }
    } catch (error) {
      assert.ok(error instanceof CasinoError, String(error));
    }
  }
  now.t += 3600_000;
  mines.sweepStale();
  assert.ok(rounds > 1000, `${rounds} rounds`);
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.balances, books.ledger);
  assert.equal(books.byKind.bet, -wagered);
  const takings = store.takings(0).find((r) => r.game === "mines")!;
  assert.equal(takings.wagered, wagered, "every round settled into the bets table");
  assert.equal(books.balances, 800_000 - takings.wagered + takings.paid);
  assert.equal((store.db.prepare("SELECT count(*) AS n FROM mines_rounds WHERE status = 'open'").get() as { n: number }).n, 0);
});

test("refusals change nothing and are logged: funds, limits, mines, tiles, rate", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 50, "test");
  const before = casino.seeds("p").nonce;
  assert.throws(() => mines.start("p", { amount: 51, mines: 3 }), (e: CasinoError) => e.status === 409);
  assert.equal(casino.balance("p"), 50);
  assert.equal(casino.seeds("p").nonce, before, "the nonce isn't used up");
  assert.equal(mines.openRound("p"), undefined);
  for (const bad of [{ amount: 0, mines: 3 }, { amount: 1.5, mines: 3 }, { amount: 1, mines: 0 }, { amount: 1, mines: 25 }]) {
    now.t += 1000;
    assert.throws(() => mines.start("p", bad), (e: CasinoError) => e.status === 400);
  }
  mines.setSetting(ADMIN, "minMines", 2);
  mines.setSetting(ADMIN, "maxMines", 10);
  now.t += 1000;
  assert.throws(() => mines.start("p", { amount: 1, mines: 1 }), (e: CasinoError) => e.status === 400);
  assert.throws(() => mines.start("p", { amount: 1, mines: 11 }), (e: CasinoError) => e.status === 400);
  assert.throws(() => mines.setSetting(ADMIN, "minMines", 11), (e: CasinoError) => e.status === 400);
  mines.setSetting(ADMIN, "minBet", 5);
  mines.setSetting(ADMIN, "maxBet", 20);
  assert.throws(() => mines.start("p", { amount: 4, mines: 3 }), (e: CasinoError) => e.status === 400);
  assert.throws(() => mines.start("p", { amount: 21, mines: 3 }), (e: CasinoError) => e.status === 400);
  now.t += 1000;
  mines.start("p", { amount: 5, mines: 3 });
  assert.throws(() => mines.reveal("p", { tile: 25 }), (e: CasinoError) => e.status === 400);
  assert.throws(() => mines.cashOut("p"), (e: CasinoError) => e.status === 409, "no tiles turned yet");
  now.t += 1000;
  mines.setSetting(ADMIN, "actionsPerSecond", 3);
  const tiles = [0, 1, 2, 3, 4, 5];
  let limited = false;
  for (const tile of tiles) {
    try {
      const r = mines.reveal("p", { tile });
      if (r.status !== "open") break;
    } catch (error) {
      if ((error as CasinoError).status === 429) limited = true;
      break;
    }
  }
  const rejected = store.events(0, 500).filter((e) => e.type === "bet.rejected").map((e) => e.data.reason);
  for (const why of ["funds", "amount", "mines", "min-bet", "max-bet", "tile", "no-tiles"]) assert.ok(rejected.includes(why), why);
  if (limited) assert.ok(rejected.includes("rate"));
  assert.deepEqual(store.books().mismatched, []);
});

test("admin settings: closing the game, auto-bet off, caps, and every change is an event", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1_000_000, "test");
  assert.ok(!("houseEdgeBp" in mines.settings()), "the house edge is casino-wide");
  assert.equal(mines.settings().maxPayout, 0);
  assert.equal(mines.settings().maxBet, 0);
  mines.setSetting(ADMIN, "enabled", 0);
  assert.throws(() => mines.start("p", { amount: 1, mines: 1 }), (e: CasinoError) => e.status === 403);
  mines.setSetting(ADMIN, "enabled", null);
  mines.setSetting(ADMIN, "autoBet", 0);
  now.t += 1000;
  assert.throws(() => mines.auto("p", { amount: 1, mines: 1, tiles: [0] }), (e: CasinoError) => e.status === 403);
  mines.setSetting(ADMIN, "autoBet", 1);
  // A 2x cap with 24 mines: the first safe tile would pay 24.75x, so it's capped and cashed out for them.
  mines.setSetting(ADMIN, "maxMultiplier", 2);
  now.t += 1000;
  const r = mines.start("p", { amount: 100, mines: 24 });
  const safe = [...Array(TILES).keys()].find((x) => !layout(store, "p", r.nonce, 24).includes(x))!;
  const out = mines.reveal("p", { tile: safe });
  assert.equal(out.status, "capped");
  assert.equal(out.result!.payout, 200);
  mines.setSetting(ADMIN, "maxMultiplier", null);
  mines.setSetting(ADMIN, "maxPayout", 150);
  now.t += 1000;
  const r2 = mines.start("p", { amount: 100, mines: 24 });
  const safe2 = [...Array(TILES).keys()].find((x) => !layout(store, "p", r2.nonce, 24).includes(x))!;
  assert.equal(mines.reveal("p", { tile: safe2 }).result!.payout, 150);
  casino.setSettings(ADMIN, { houseEdgeBp: 250 });
  assert.equal(mines.state("p").tables[24]![1], multiplierBp(24, 1, 250), "Mines uses the casino-wide edge");
  // An old per-game edge in the settings table is ignored.
  store.setSetting("mines.houseEdgeBp", 900);
  assert.equal(mines.state("p").houseEdgeBp, 250);
  assert.throws(() => mines.setSetting(ADMIN, "houseEdgeBp" as "enabled", 250), (e: CasinoError) => e.status === 400);
  casino.setSettings(ADMIN, { houseEdgeBp: null });
  assert.throws(() => mines.setSetting(ADMIN, "nope" as "enabled", 1), (e: CasinoError) => e.status === 400);
  const settings = store.events(0, 500).filter((e) => e.type.startsWith("settings.mines."));
  assert.ok(settings.length >= 6);
  assert.deepEqual(Object.keys(settings[0]!.data).sort(), ["after", "before", "game", "key"]);
  for (const key of Object.keys(MINES_SETTINGS)) assert.ok(key in mines.settings());
  // The admin can close a round by the stale rule.
  now.t += 1000;
  const r3 = mines.start("p", { amount: 7, mines: 2 });
  const before = casino.balance("p");
  mines.adminClose(ADMIN, r3.id);
  assert.equal(casino.balance("p"), before + 7, "no tiles turned: the bet came back");
  assert.throws(() => mines.adminClose(ADMIN, r3.id), (e: CasinoError) => e.status === 404);
  const panel = mines.admin();
  assert.equal(panel.takings.all.bets, 3);
  assert.equal(panel.open.length, 0);
});

test("the house edge and the caps are locked when a round starts, for every way it can end", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1_000_000, "test");
  const safeTiles = (nonce: number, m: number) => [...Array(TILES).keys()].filter((x) => !layout(store, "p", nonce, m).includes(x));
  // Started with no caps at 1 %: an admin adding a 2x cap and a 5 % edge mid-round changes nothing.
  const r = mines.start("p", { amount: 100, mines: 24 });
  mines.setSetting(ADMIN, "maxMultiplier", 2);
  mines.setSetting(ADMIN, "maxPayout", 120);
  casino.setSettings(ADMIN, { houseEdgeBp: 500 });
  now.t += 1000;
  const out = mines.reveal("p", { tile: safeTiles(r.nonce, 24)[0]! });
  assert.equal(out.status, "cleared");
  assert.equal(out.result!.multiplierBp, multiplierBp(24, 1, 100));
  assert.equal(out.result!.capped, false);
  // Started under the caps: removing them mid-round keeps them, through a cash-out...
  now.t += 1000;
  const r2 = mines.start("p", { amount: 100, mines: 3 });
  assert.deepEqual([r2.houseEdgeBp, r2.maxMultiplier, r2.maxPayout], [500, 2, 120]);
  mines.setSetting(ADMIN, "maxMultiplier", null);
  mines.setSetting(ADMIN, "maxPayout", null);
  casino.setSettings(ADMIN, { houseEdgeBp: null });
  const safe2 = safeTiles(r2.nonce, 3);
  let v = mines.reveal("p", { tile: safe2[0]! });
  for (let i = 1; v.status === "open" && i < 6; i++) {
    now.t += 1000;
    v = mines.reveal("p", { tile: safe2[i]! });
  }
  assert.equal(v.status, "capped", "the locked 2x / 120-chip caps still apply");
  assert.ok(v.result!.payout <= 120);
  // ...and through the stale rule and an admin close.
  casino.setSettings(ADMIN, { houseEdgeBp: 300 });
  mines.setSetting(ADMIN, "maxPayout", 200);
  now.t += 1000;
  const r3 = mines.start("p", { amount: 100, mines: 3 });
  mines.setSetting(ADMIN, "maxPayout", null);
  casino.setSettings(ADMIN, { houseEdgeBp: null });
  now.t += 1000;
  mines.reveal("p", { tile: safeTiles(r3.nonce, 3)[0]! });
  const closed = mines.adminClose(ADMIN, r3.id)!;
  assert.equal(closed.result!.payout, Math.min(200, payoutFor(100, multiplierBp(3, 1, 300))));
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.houseEdgeBp, 300);
  // The locked values are in the log.
  const start = store.events(0, 1000).filter((e) => e.type === "mines.start").at(-1)!;
  assert.deepEqual([start.data.houseEdgeBp, start.data.maxMultiplier, start.data.maxPayout], [300, 0, 200]);
  // The casino-wide max payout per bet covers Mines too: the lower cap is locked on the round.
  casino.setSettings(ADMIN, { maxPayout: 150 });
  mines.setSetting(ADMIN, "maxPayout", 400);
  now.t += 1000;
  assert.equal(mines.start("p", { amount: 10, mines: 3 }).maxPayout, 150);
});

test("every round can be verified from the revealed seed", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 100_000, "test");
  const shown = casino.seeds("p");
  for (let i = 0; i < 30; i++) {
    now.t += 1000;
    mines.auto("p", { amount: 10, mines: 1 + (i % 24), tiles: [i % 25] });
  }
  const { revealed } = casino.rotateSeed("p");
  assert.equal(hashSeed(revealed!.serverSeed), shown.serverHash);
  const bets = store.bets("p", 100).filter((b) => b.game === "mines");
  assert.equal(bets.length, 30);
  for (const bet of bets) {
    const d = bet.detail as { mines: number; mineTiles: number[]; revealed: number[]; outcome: string };
    const again = mineTiles({ serverSeed: revealed!.serverSeed, clientSeed: revealed!.clientSeed, nonce: bet.nonce }, d.mines);
    assert.deepEqual(again, d.mineTiles);
    const hit = d.revealed.some((x) => again.includes(x));
    assert.equal(d.outcome, hit ? "bust" : d.revealed.length === TILES - d.mines ? "cleared" : "cashout");
    assert.equal(bet.payout, hit ? 0 : payoutFor(10, multiplierBp(d.mines, d.revealed.length, bet.houseEdgeBp)));
  }
  // The nonces are one per round, in order.
  assert.deepEqual(bets.map((b) => b.nonce).reverse(), [...Array(30).keys()]);
});

test("VIP and full-card bonuses are paid on Mines wins too, as their own ledger line", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  casino.setSetting(ADMIN, "vipBronzeBonusBp", 1000); // +10 % of the profit for everyone
  const r = mines.start("p", { amount: 1000, mines: 3 });
  const safe = [...Array(TILES).keys()].filter((x) => !layout(store, "p", r.nonce, 3).includes(x));
  now.t += 10;
  mines.reveal("p", { tile: safe[0]! });
  now.t += 10;
  mines.reveal("p", { tile: safe[1]! });
  const out = mines.cashOut("p");
  const payout = payoutFor(1000, multiplierBp(3, 2, 100));
  assert.equal(out.result!.payout, payout);
  assert.equal(out.result!.bonus, Math.floor(((payout - 1000) * 1000) / BP));
  assert.equal(casino.balance("p"), 9000 + payout + out.result!.bonus);
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.bonus, out.result!.bonus);
  assert.equal(store.books().byKind.bonus, out.result!.bonus);
  assert.ok(store.events(0, 100).some((e) => e.type === "bet.bonus" && e.data.game === "mines"));
  assert.deepEqual(store.books().mismatched, []);
});

test("ending a season settles open Mines rounds first, and no rounds start until the next", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  casino.grant(ADMIN, "q", 1000, "test");
  const rp = mines.start("p", { amount: 100, mines: 3 });
  mines.start("q", { amount: 100, mines: 3 });
  const safe = [...Array(TILES).keys()].find((x) => !layout(store, "p", rp.nonce, 3).includes(x))!;
  now.t += 10;
  mines.reveal("p", { tile: safe });
  casino.endSeason(ADMIN);
  assert.equal(mines.openRound("p"), undefined);
  assert.equal(mines.openRound("q"), undefined);
  assert.equal(casino.balance("q"), 1000, "q's untouched bet came back");
  assert.equal(casino.balance("p"), 900 + payoutFor(100, multiplierBp(3, 1, 100)));
  assert.ok(store.events(0, 200).some((e) => e.type === "mines.autocashout" && e.data.reason === "season-end"));
  now.t += 10;
  assert.throws(() => mines.start("p", { amount: 10, mines: 3 }), (e: CasinoError) => e.status === 409);
  assert.deepEqual(store.books().mismatched, []);
});

test("a season reaching its end time pauses Mines and settles the open round, and history shows this season only", () => {
  const { mines, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  mines.auto("p", { amount: 10, mines: 1, tiles: [0] });
  now.t += 1000;
  mines.start("p", { amount: 100, mines: 3 });
  now.t = casino.season()!.endsAt + 1;
  assert.throws(() => mines.reveal("p", { tile: 0 }), (e: CasinoError) => e.status === 409, "the round was settled when the season ended");
  assert.equal(mines.openRound("p"), undefined);
  assert.ok(store.events(0, 200).some((e) => e.type === "mines.void" && e.data.reason === "season-end"));
  assert.throws(() => mines.start("p", { amount: 10, mines: 3 }), (e: CasinoError) => e.status === 409);
  assert.equal(mines.state("p").round, null);
  // The next season: the reset, and the bet history starts again.
  casino.createSeason(ADMIN, { name: "Season 2", endsAt: now.t + 30 * 24 * 3600_000 });
  now.t += 1000;
  casino.grant(ADMIN, "p", 1000, "test"); // the reset zeroes accounts that never opened the casino
  assert.deepEqual(casino.bets("p", 50), []);
  mines.auto("p", { amount: 10, mines: 1, tiles: [0] });
  assert.equal(casino.bets("p", 50).length, 1);
  assert.equal(mines.admin().takings.season.bets, 1);
  assert.deepEqual(store.books().mismatched, []);
});

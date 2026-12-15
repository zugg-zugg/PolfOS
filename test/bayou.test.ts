import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { pino } from "pino";
import {
  BAYOU_BET_SYMBOLS,
  BAYOU_BONUS_SEGMENTS,
  BAYOU_RESPINS,
  BAYOU_SEGMENTS,
  BAYOU_SETTINGS,
  BAYOU_WHEEL,
  type BayouBetSymbol,
  type BayouSeeds,
  BayouWheel,
  bayouMultipliers,
  bayouSpins,
  bonusWheel,
  expectedReturn,
  playBayou,
  playFreeSpin,
  segmentsOf,
} from "../src/casino/bayou.ts";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { BP } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";

const ADMIN = "admin";
const H = 3600_000;
const EDGES = [0, 50, 100, 250, 500, 1000];
const PRIZES = { crawfish: 250, catfish: 500, gator: 1000, fleur: 2500, banjo: 5000, moon: 10_000, belle: 10_000 };

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const lines: Record<string, unknown>[] = [];
  const capture = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  const casino = new Casino({ store, log: capture, now: () => now.t, random: (_min, max) => max - 1 });
  casino.enter({ userId: "p", name: "P", avatar: null, nitro: false, booster: false });
  return { store, now, casino, bayou: new BayouWheel(casino), lines };
}

/** The first nonce (from 0) whose first spin lands on a symbol, with fixed seeds. */
function nonceFor(symbol: string, serverSeed = "s", clientSeed = "c", edge = 100): BayouSeeds {
  for (let nonce = 0; ; nonce++) {
    const seeds = { serverSeed, clientSeed, nonce };
    if (bayouSpins(seeds, edge)[0]!.symbol === symbol) return seeds;
  }
}

test("the wheel has 54 segments: 23 crawfish, 15 catfish, 7 gators, 4 fleurs, 2 banjos and one moon, Belle and Free Spin", () => {
  assert.equal(BAYOU_SEGMENTS, 54);
  const want = { crawfish: 23, catfish: 15, gator: 7, fleur: 4, banjo: 2, moon: 1, belle: 1, freespin: 1 };
  for (const [s, n] of Object.entries(want)) assert.equal(segmentsOf(s as keyof typeof want), n, s);
  // No two rare segments (fleur and up) side by side.
  const rare = new Set(["fleur", "banjo", "moon", "belle", "freespin"]);
  BAYOU_WHEEL.forEach((s, i) => assert.ok(!(rare.has(s) && rare.has(BAYOU_WHEEL[(i + 1) % 54]!)), `segments ${i} and ${i + 1}`));
});

test("every symbol pays back 1 - house edge, never more, at every edge", () => {
  for (const edge of EDGES) {
    const target = 1 - edge / BP;
    for (const s of BAYOU_BET_SYMBOLS) {
      const rtp = expectedReturn(s, edge);
      assert.ok(rtp <= target + 1e-12 && rtp > target - 5e-5, `${s} at ${edge} bp: ${rtp}`);
    }
    const m = bayouMultipliers(edge);
    assert.ok(Object.values(m).every((v) => Number.isInteger(v) && v > BP), "whole basis points, all above 1x");
    assert.ok(bonusWheel(edge).every((v) => Number.isInteger(v) && v > BP));
  }
  // The headline numbers at the default 1 % edge.
  assert.deepEqual(bayouMultipliers(100), { crawfish: 22_020, catfish: 33_764, gator: 72_351, fleur: 126_615, banjo: 253_231, moon: 506_463, belle: 506_462 });
  assert.equal(Math.max(...bonusWheel(100)), 200 * BP);
  assert.equal(bonusWheel(100).length, BAYOU_BONUS_SEGMENTS);
});

test("counting every outcome by hand (not with the formula) gives the same return", () => {
  // Spin 0 is any of 54 segments; after a Free Spin, 3 re-spins of 54 each (where Free Spin pays 0); the Belle any of 12 bonus segments.
  for (const edge of [0, 100, 1000]) {
    const m = bayouMultipliers(edge);
    const bonus = bonusWheel(edge);
    const chips = 1_000_000;
    for (const s of BAYOU_BET_SYMBOLS) {
      const pays = (segment: number) => {
        const w = BAYOU_WHEEL[segment]!;
        if (w !== s) return 0;
        if (w === "belle") return bonus.reduce((a, b) => a + Math.floor((chips * b) / BP), 0) / bonus.length;
        return Math.floor((chips * m[s]) / BP);
      };
      const oneSpin = BAYOU_WHEEL.reduce((a, _, i) => a + pays(i), 0) / BAYOU_SEGMENTS;
      const expected = oneSpin + (1 / BAYOU_SEGMENTS) * BAYOU_RESPINS * oneSpin;
      assert.ok(Math.abs(expected / chips - expectedReturn(s, edge)) < 1e-6, `${s} at ${edge}`);
    }
  }
});

test("the spins come from the seeds alone, and anyone can repeat them with HMAC-SHA256", () => {
  const seeds = { serverSeed: "server", clientSeed: "client", nonce: 7 };
  assert.deepEqual(bayouSpins(seeds, 100), bayouSpins(seeds, 100));
  const bytes = createHmac("sha256", "server").update("client:7:0").digest();
  const f0 = bytes[0]! / 256 + bytes[1]! / 256 ** 2 + bytes[2]! / 256 ** 3 + bytes[3]! / 256 ** 4;
  assert.equal(bayouSpins(seeds, 100)[0]!.segment, Math.floor(f0 * 54));
  assert.notDeepEqual(bayouSpins({ ...seeds, nonce: 8 }, 100), bayouSpins(seeds, 100));
});

test("a Free Spin re-spins the bet 3 times, and a Free Spin during the re-spins pays nothing", () => {
  const seeds = nonceFor("freespin");
  const chips = Object.fromEntries(BAYOU_BET_SYMBOLS.map((s) => [s, 100])) as Record<BayouBetSymbol, number>;
  const r = playBayou(seeds, chips, 100);
  assert.equal(r.spins.length, 1 + BAYOU_RESPINS);
  assert.equal(r.spins[0]!.payout, 0);
  assert.ok(r.spins.slice(1).every((s) => s.respin));
  const m = bayouMultipliers(100);
  for (const s of r.spins.slice(1)) {
    const want = s.symbol === "freespin" ? 0 : s.bonus ? Math.floor((100 * s.bonus.multiplierBp) / BP) : Math.floor((100 * m[s.symbol as BayouBetSymbol]) / BP);
    assert.equal(s.payout, want);
  }
  assert.equal(r.payout, r.spins.reduce((a, s) => a + s.payout, 0));
  // Any other first spin is the only spin.
  assert.equal(playBayou(nonceFor("gator"), chips, 100).spins.length, 1);
});

test("the Belle spins the bonus wheel, and only chips on the Belle are paid by it", () => {
  const seeds = nonceFor("belle");
  const [spin] = bayouSpins(seeds, 100);
  assert.ok(spin!.bonus);
  assert.equal(spin!.bonus.multiplierBp, bonusWheel(100)[spin!.bonus.segment]);
  const r = playBayou(seeds, { belle: 1000, crawfish: 5000 }, 100);
  assert.equal(r.payout, Math.floor((1000 * spin!.bonus.multiplierBp) / BP));
  assert.equal(r.multiplierBp, Math.floor((r.payout * BP) / 6000));
  assert.equal(playBayou(seeds, { crawfish: 5000 }, 100).payout, 0);
});

test("simulation: every segment comes up about equally often and a crawfish bet returns about 99 %", () => {
  const n = 108_000;
  const hits = new Array<number>(54).fill(0);
  let paid = 0;
  let staked = 0;
  for (let i = 0; i < n; i++) {
    const r = playBayou({ serverSeed: "sim", clientSeed: "x", nonce: i }, { crawfish: 1000, banjo: 10 }, 100);
    hits[r.spins[0]!.segment]!++;
    paid += r.payout;
    staked += 1010;
  }
  for (const h of hits) assert.ok(Math.abs(h - n / 54) < 5 * Math.sqrt(n / 54), `segment count ${h}`);
  assert.ok(Math.abs(paid / staked - 0.99) < 0.02, `return ${paid / staked}`);
});

test("the daily free spin pays the fixed prizes, the Belle's times the bonus wheel, and a Free Spin gives 3 more", () => {
  for (const s of ["crawfish", "gator", "moon"] as const) assert.equal(playFreeSpin(nonceFor(s), PRIZES, 100).payout, PRIZES[s]);
  const belle = playFreeSpin(nonceFor("belle"), PRIZES, 100);
  assert.equal(belle.payout, Math.floor((10_000 * belle.spins[0]!.bonus!.multiplierBp) / BP));
  const free = playFreeSpin(nonceFor("freespin"), PRIZES, 100);
  assert.equal(free.spins.length, 4);
  assert.equal(free.payout, free.spins.slice(1).reduce((a, s) => a + (s.symbol === "freespin" ? 0 : s.bonus ? Math.floor((10_000 * s.bonus.multiplierBp) / BP) : PRIZES[s.symbol as BayouBetSymbol]), 0));
});

test("bets settle on the books, verify against the seeds, and the books stay balanced", () => {
  const { bayou, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000_000, "test");
  for (let i = 0; i < 400; i++) {
    now.t += 200;
    const chips = { crawfish: 100 + i, catfish: 50, belle: i % 3 === 0 ? 10 : 0 };
    const b = bayou.play("p", { chips });
    assert.equal(b.game, "bayou");
    assert.equal(b.amount, 150 + i + (i % 3 === 0 ? 10 : 0));
    const seed = store.seed(b.seedId)!;
    const r = playBayou({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: b.nonce }, chips, b.houseEdgeBp);
    assert.equal(r.payout, b.payout);
    assert.deepEqual((b.detail as { spins: unknown }).spins, r.spins);
  }
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.balances, books.ledger);
});

test("bad bets are refused with the right status", () => {
  const { bayou, casino } = setup();
  const status = (fn: () => unknown, code: number) => assert.throws(fn, (e: CasinoError) => e instanceof CasinoError && e.status === code);
  status(() => bayou.play("p", { chips: {} }), 400);
  status(() => bayou.play("p", { chips: { crawfish: 0 } }), 400);
  status(() => bayou.play("p", { chips: { crawfish: -5 } }), 400);
  status(() => bayou.play("p", { chips: { crawfish: 1.5 } }), 400);
  status(() => bayou.play("p", { chips: { freespin: 10 } as never }), 400);
  status(() => bayou.play("p", { chips: { pelican: 10 } as never }), 400);
  status(() => bayou.play("p", { chips: { crawfish: 999_999_999 } }), 409);
  bayou.setSettings(ADMIN, { bayouMinBet: 100, bayouMaxBet: 1000 });
  status(() => bayou.play("p", { chips: { crawfish: 50, gator: 49 } }), 400);
  status(() => bayou.play("p", { chips: { crawfish: 600, gator: 401 } }), 400);
  assert.equal(bayou.play("p", { chips: { crawfish: 600, gator: 400 } }).amount, 1000);
  bayou.setSettings(ADMIN, { bayouEnabled: 0 });
  status(() => bayou.play("p", { chips: { crawfish: 100 } }), 403);
  status(() => bayou.claimFreeSpin("p"), 403);
  assert.throws(() => bayou.setSettings(ADMIN, { bayouMinBet: 5000 }), CasinoError);
  assert.throws(() => bayou.setSettings(ADMIN, { nope: 1 }), CasinoError);
  assert.throws(() => bayou.setSettings(ADMIN, { bayouFreeHours: 0 }), CasinoError);
  assert.equal(Object.keys(BAYOU_SETTINGS).length, Object.keys(bayou.settings()).length);
  void casino;
});

test("the max payout caps a bet, and a win with a VIP bonus records the bonus separately", () => {
  const { bayou, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000_000, "test");
  bayou.setSettings(ADMIN, { bayouMaxPayout: 1500 });
  let capped = 0;
  for (let i = 0; i < 60; i++) {
    now.t += 200;
    const b = bayou.play("p", { chips: { crawfish: 1000 } });
    assert.ok(b.payout <= 1500);
    if ((b.detail as { cappedAt?: number }).cappedAt) capped++;
  }
  assert.ok(capped > 5, `${capped} capped`);

  bayou.setSettings(ADMIN, { bayouMaxPayout: 0 });
  casino.setSettings(ADMIN, { vipSilverXp: 1, vipGoldXp: 2, vipPlatinumXp: 3 });
  store.punch("p", now.t, 1, 10, null);
  let bonuses = 0;
  for (let i = 0; i < 60; i++) {
    now.t += 200;
    const b = bayou.play("p", { chips: { crawfish: 1000 } });
    if (b.payout > b.amount) {
      assert.equal(b.bonus, Math.floor(((b.payout - b.amount) * 300) / BP));
      bonuses++;
    }
  }
  assert.ok(bonuses > 10);
  assert.deepEqual(store.books().mismatched, []);
});

test("the daily free spin: once per 24 hours, never capped, its own ledger line and takings, and it verifies", () => {
  const { bayou, casino, store, now } = setup();
  casino.setSettings(ADMIN, { maxPayout: 1 });
  assert.equal(bayou.freeSpin("p").ready, true);
  const before = casino.balance("p");
  const b = bayou.claimFreeSpin("p");
  assert.equal(b.game, "bayou-free");
  assert.equal(b.amount, 0);
  assert.ok(b.payout >= 250, "the casino-wide cap of 1 doesn't apply");
  assert.equal(casino.balance("p"), before + b.payout);
  assert.equal(store.books().byKind.freespin, b.payout);
  const seed = store.seed(b.seedId)!;
  assert.equal(playFreeSpin({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: b.nonce }, PRIZES, b.houseEdgeBp).payout, b.payout);

  assert.equal(bayou.freeSpin("p").ready, false);
  assert.equal(bayou.freeSpin("p").readyAt, now.t + 24 * H);
  assert.throws(() => bayou.claimFreeSpin("p"), (e: CasinoError) => e.status === 409 && /ready in 24h 0m/.test(e.message));
  now.t += 24 * H - 1000;
  assert.throws(() => bayou.claimFreeSpin("p"), (e: CasinoError) => e.status === 409);
  now.t += 1000;
  bayou.claimFreeSpin("p");

  const t = bayou.takings(now.t);
  assert.equal(t.free.bets, 2);
  assert.equal(t.free.wagered, 0);
  assert.equal(t.wheel.bets, 0);
  assert.equal(store.events(0, 10_000).filter((e) => e.type === "freespin.settled").length, 2);
  assert.equal(store.events(0, 10_000).filter((e) => e.type === "freespin.rejected").length, 2);
  assert.deepEqual(store.books().mismatched, []);

  // Off, or for someone who never opened the casino: refused.
  assert.throws(() => bayou.claimFreeSpin("stranger"), (e: CasinoError) => e.status === 404);
  bayou.setSettings(ADMIN, { bayouFreeSpin: 0 });
  assert.equal(bayou.freeSpin("p").enabled, false);
  assert.throws(() => bayou.claimFreeSpin("p"), (e: CasinoError) => e.status === 403);
});

test("a new season gives everyone their free spin back, and there's none between seasons", () => {
  const { bayou, casino, now } = setup();
  bayou.claimFreeSpin("p");
  assert.equal(bayou.freeSpin("p").ready, false);
  casino.endSeason(ADMIN);
  assert.equal(bayou.freeSpin("p").ready, false);
  assert.throws(() => bayou.claimFreeSpin("p"), (e: CasinoError) => e.status === 409);
  assert.throws(() => bayou.play("p", { chips: { crawfish: 10 } }), (e: CasinoError) => e.status === 409);
  now.t += H;
  casino.createSeason(ADMIN, { name: "Season 2", endsAt: now.t + 30 * 24 * H });
  assert.equal(bayou.freeSpin("p").ready, true);
  bayou.claimFreeSpin("p");
});

test("info has what the window needs", () => {
  const { bayou } = setup();
  const i = bayou.info("p");
  assert.equal(i.wheel.length, 54);
  assert.equal(i.respins, 3);
  assert.equal(i.freeSpin.ready, true);
  assert.deepEqual(i.freeSpin.prizes, PRIZES);
  assert.ok(i.seeds.serverHash && i.balance > 0 && i.season);
  assert.deepEqual(i.multipliers, bayouMultipliers(100));
});

test("the browser's copy of the wheel and its maths (the Provably Fair box) matches the server", async () => {
  // bayou.js imports the lobby and the sounds; the sounds read saved volumes when they load, so give them a stand-in.
  const saved = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage ??= { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) };
  const page = "../src/portal/public/bayou.js"; // plain JS for the browser: no types to check
  const web = await import(page);
  for (const edge of EDGES) {
    assert.deepEqual(web.bayouMultipliers(edge), bayouMultipliers(edge), `multipliers at ${edge}`);
    assert.deepEqual(web.bayouBonusWheel(edge), bonusWheel(edge), `bonus wheel at ${edge}`);
  }
  for (const symbol of ["freespin", "belle", "moon", "crawfish"]) {
    const seeds = nonceFor(symbol);
    assert.deepEqual(await web.verifyBayouSpins(seeds.serverSeed, seeds.clientSeed, seeds.nonce, 100), bayouSpins(seeds, 100), symbol);
  }
});

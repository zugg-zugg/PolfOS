import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { pino } from "pino";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { hashSeed } from "../src/casino/fair.ts";
import {
  draw,
  expectedReturn,
  hitOdds,
  Keno,
  KENO_DRAWN,
  KENO_MAX_PICKS,
  KENO_NUMBERS,
  KENO_RISKS,
  KENO_SETTINGS,
  type KenoRisk,
  kenoTable,
  playKeno,
} from "../src/casino/keno.ts";
import { BP } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";

const ADMIN = "admin";
const H = 3600_000;

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const lines: Record<string, unknown>[] = [];
  const capture = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  const casino = new Casino({ store, log: capture, now: () => now.t, random: (_min, max) => max - 1 });
  return { store, now, casino, keno: new Keno(casino), lines };
}

/** A different number set each time, `count` long. */
const picksFor = (i: number, count: number) => Array.from({ length: count }, (_, k) => ((i * 7 + k * 11) % KENO_NUMBERS) + 1).filter((n, k, a) => a.indexOf(n) === k);

test("the odds are the hypergeometric ones and add up to 1", () => {
  assert.deepEqual(hitOdds(1), [0.75, 0.25]);
  for (let picks = 1; picks <= KENO_MAX_PICKS; picks++) {
    const odds = hitOdds(picks);
    assert.equal(odds.length, picks + 1);
    assert.ok(Math.abs(odds.reduce((a, b) => a + b, 0) - 1) < 1e-12, `${picks} picks`);
  }
  // 10 picks, all 10 hit: one way in C(40, 10).
  assert.equal(hitOdds(10)[10], 1 / 847_660_528);
});

test("every (picks, risk) table pays back exactly 1 - house edge, never more, at every edge", () => {
  for (const edge of [0, 50, 100, 250, 500, 1000]) {
    const target = 1 - edge / BP;
    for (const risk of KENO_RISKS) {
      for (let picks = 1; picks <= KENO_MAX_PICKS; picks++) {
        const t = kenoTable(picks, risk, edge);
        const rtp = expectedReturn(t);
        assert.equal(t.length, picks + 1);
        assert.ok(rtp <= target + 1e-12 && rtp > target - 5e-5, `${risk} ${picks} picks at ${edge} bp: ${rtp}`);
        assert.ok(t.every((m) => Number.isInteger(m) && m >= 0), "whole basis points");
        for (let h = 1; h <= picks; h++) assert.ok(t[h]! >= t[h - 1]!, `${risk} ${picks}: more hits never pay less`);
        assert.ok(t[picks]! > 0, "hitting every pick always pays");
        assert.ok(t.every((m) => m === 0 || m >= BP), `${risk} ${picks} at ${edge} bp: no partial refunds (nothing between 0x and 1x): ${t}`);
      }
    }
  }
});

test("no partial refunds: the top prizes stay put and the other winning counts carry the return", () => {
  // The full-hit prizes at 10 picks are the headline ones.
  assert.deepEqual(KENO_RISKS.map((r) => kenoTable(10, r, 100)[10]), [2000 * BP, 300 * BP, 5000 * BP, 10_000 * BP]);
  // With one pick only a hit can pay, so every risk level pays the same 3.96x.
  for (const r of KENO_RISKS) assert.deepEqual(kenoTable(1, r, 100), [0, 3.96 * BP], r);
  // Low 10 picks used to give 0.96x back for 2 hits: now 2 hits pay nothing and 3 hits pay more than 1x.
  const low10 = kenoTable(10, "low", 100);
  assert.equal(low10[2], 0);
  assert.ok(low10[3]! > BP);
});

test("risk spreads the same return differently: low wins often and small, high rarely and big", () => {
  const winChance = (picks: number, risk: KenoRisk) => {
    const t = kenoTable(picks, risk, 100);
    return hitOdds(picks).reduce((s, p, h) => s + (t[h]! > 0 ? p : 0), 0);
  };
  for (let picks = 2; picks <= KENO_MAX_PICKS; picks++) {
    const top = (r: KenoRisk) => Math.max(...kenoTable(picks, r, 100));
    assert.ok(top("low") < top("classic") && top("classic") < top("medium") && top("medium") <= top("high") * 1.0001 + 1, `${picks} picks: tops rise with risk`);
    assert.ok(winChance(picks, "low") >= winChance(picks, "high"), `${picks} picks: low pays more often than high`);
  }
  // At 10 picks high pays nothing for most hit counts.
  const high10 = kenoTable(10, "high", 100);
  assert.ok(high10.filter((m) => m === 0).length > high10.length / 2);
  // Tops at 10 picks, at the default 1 % edge.
  assert.deepEqual(KENO_RISKS.map((r) => kenoTable(10, r, 100)[10]! / BP), [2000, 300, 5000, 10000]);
});

test("the draw is 10 different numbers from 1-40, fixed by the seeds, and anyone can repeat it", () => {
  const seeds = { serverSeed: "server", clientSeed: "client", nonce: 7 };
  const d = draw(seeds);
  assert.equal(d.length, KENO_DRAWN);
  assert.equal(new Set(d).size, KENO_DRAWN);
  assert.ok(d.every((n) => Number.isInteger(n) && n >= 1 && n <= KENO_NUMBERS));
  assert.deepEqual(d, draw(seeds));
  assert.notDeepEqual(d, draw({ ...seeds, nonce: 8 }));
  // The same steps written out by hand, as the browser's verifier does them.
  const bytes = createHmac("sha256", "server").update("client:7:0").digest();
  const pool = Array.from({ length: 40 }, (_, i) => i + 1);
  for (let i = 0; i < 10; i++) {
    const b = i < 8 ? bytes.subarray(i * 4, i * 4 + 4) : createHmac("sha256", "server").update("client:7:1").digest().subarray((i - 8) * 4, (i - 8) * 4 + 4);
    const f = b[0]! / 256 + b[1]! / 256 ** 2 + b[2]! / 256 ** 3 + b[3]! / 256 ** 4;
    const j = i + Math.floor(f * (40 - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  assert.deepEqual(d, pool.slice(0, 10));
});

test("simulation: every number is drawn equally often, hits follow the odds, and the return is about 99 %", () => {
  const n = 200_000;
  const seen = new Array(KENO_NUMBERS + 1).fill(0);
  const picks = [3, 9, 14, 22, 31];
  const hitCounts = new Array(picks.length + 1).fill(0);
  let paid = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const r = playKeno({ serverSeed: "sim-seed", clientSeed: "sim", nonce }, { amount: 1000, picks, risk: "low" }, 100);
    for (const x of r.drawn) seen[x]++;
    hitCounts[r.hits.length]++;
    paid += r.payout;
  }
  // Each number: expected n / 4. Chi-squared, 39 degrees of freedom, 99.9 % critical value 72.1.
  const e = n / 4;
  const chiNumbers = seen.slice(1).reduce((s, c) => s + (c - e) ** 2 / e, 0);
  assert.ok(chiNumbers < 72.1, `numbers chi-squared ${chiNumbers}`);
  // Hit counts against the hypergeometric odds; 5 degrees of freedom, 99.9 % critical value 20.5.
  const odds = hitOdds(picks.length);
  const chiHits = hitCounts.reduce((s, c, h) => s + (c - n * odds[h]!) ** 2 / (n * odds[h]!), 0);
  assert.ok(chiHits < 20.5, `hits chi-squared ${chiHits}`);
  const rtp = paid / (n * 1000);
  assert.ok(Math.abs(rtp - 0.99) < 0.01, `return ${rtp}`);
  // The exact expectation over the simulated hit counts matches what was paid.
  const table = kenoTable(picks.length, "low", 100);
  const expected = hitCounts.reduce((s, c, h) => s + c * Math.floor((1000 * table[h]!) / BP), 0);
  assert.equal(paid, expected);
});

test("real bets verify against the revealed seeds", () => {
  const { casino, keno, now } = setup();
  casino.grant(ADMIN, "p", 100_000, "test");
  casino.rotateSeed("p", "lucky-keno");
  const shown = casino.seeds("p");
  for (let i = 0; i < 40; i++) {
    now.t += 200;
    keno.play("p", { amount: 100, picks: picksFor(i, 1 + (i % 10)), risk: KENO_RISKS[i % 4]! });
  }
  const { revealed } = casino.rotateSeed("p");
  assert.equal(hashSeed(revealed!.serverSeed), shown.serverHash);
  const bets = casino.bets("p", 100);
  assert.equal(bets.length, 40);
  for (const b of bets) {
    assert.equal(b.serverSeed, revealed!.serverSeed, "history carries the revealed seed");
    const d = b.detail as { picks: number[]; risk: KenoRisk; drawn: number[]; hits: number[] };
    const r = playKeno({ serverSeed: b.serverSeed!, clientSeed: b.clientSeed, nonce: b.nonce }, { amount: b.amount, picks: d.picks, risk: d.risk }, b.houseEdgeBp);
    assert.deepEqual([r.drawn, r.hits, r.multiplierBp, r.payout], [d.drawn, d.hits, b.multiplierBp, b.payout]);
  }
  // Keno and Plinkko share the seed's nonces.
  now.t += 200;
  const k = keno.play("p", { amount: 1, picks: [1], risk: "classic" });
  now.t += 200;
  const pl = casino.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
  assert.equal(pl.nonce, k.nonce + 1);
});

test("the books stay balanced over thousands of Keno and Plinkko bets, and nothing goes below zero", () => {
  const { casino, keno, store, now } = setup();
  const players = ["p1", "p2", "p3"];
  for (const p of players) casino.grant(ADMIN, p, 50_000, "test");
  let wagered = 0;
  let paid = 0;
  let refused = 0;
  for (let i = 0; i < 4000; i++) {
    const p = players[i % 3]!;
    const amount = 1 + ((i * 37) % 500);
    now.t += 40;
    try {
      const b = i % 5 === 0
        ? casino.playPlinkko(p, { amount, rows: 8, risk: "high" })
        : keno.play(p, { amount, picks: picksFor(i, 1 + (i % 10)), risk: KENO_RISKS[i % 4]! });
      wagered += b.amount;
      paid += b.payout + b.bonus;
    } catch (error) {
      assert.equal((error as CasinoError).status, 409, "only refused for funds");
      refused++;
    }
  }
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.balances, books.ledger);
  assert.equal(books.balances, 150_000 - wagered + paid);
  assert.equal(-books.byKind.bet!, wagered);
  for (const p of players) assert.ok(casino.balance(p) >= 0);
  const kenoRow = keno.takings(now.t);
  assert.ok(kenoRow.bets > 3000 - refused);
  // A bet over the balance changes nothing.
  const before = store.books();
  assert.throws(() => keno.play("p1", { amount: 10 ** 9, picks: [5], risk: "low" }), (e: CasinoError) => e.status === 409);
  assert.deepEqual(store.books(), before);
});

test("every bet, rejection and settings change is logged to the event table and the structured log with the same fields", () => {
  const { casino, keno, store, lines } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  casino.setSettings(ADMIN, { houseEdgeBp: 200 });
  const bet = keno.play("p", { amount: 100, picks: [7, 3, 21], risk: "medium", auto: { run: "run-1", index: 4 } }, { requestId: "req-9", ip: "203.0.113.7" });
  assert.throws(() => keno.play("p", { amount: 100, picks: [7, 7], risk: "medium" }, { requestId: "req-10", ip: "203.0.113.7" }), (e: CasinoError) => e.status === 400);

  const events = store.events(0, 100);
  assert.deepEqual(events.map((e) => e.type), ["season.start", "wallet.grant", "settings.houseEdgeBp", "seed.rotate", "bet.settled", "bet.rejected"]);
  const settled = events.find((e) => e.type === "bet.settled")!;
  assert.equal(settled.userId, "p");
  const d = settled.data;
  for (const key of [
    "game", "requestId", "betId", "amount", "picks", "pickCount", "risk", "drawn", "hits", "hitCount", "multiplierBp", "payout", "bonus",
    "bonusVip", "bonusVipBp", "bonusFullCardBp", "net", "balanceBefore", "balanceAfter", "seedId", "serverHash", "clientSeed", "nonce",
    "houseEdgeBp", "capped", "ip", "autoRun", "autoIndex",
  ]) assert.ok(key in d, key);
  assert.deepEqual([d.game, d.requestId, d.betId, d.amount, d.picks, d.risk, d.ip, d.houseEdgeBp], ["keno", "req-9", bet.id, 100, [3, 7, 21], "medium", "203.0.113.7", 200]);
  assert.deepEqual([d.balanceBefore, d.balanceAfter], [10_000, 10_000 - 100 + bet.payout]);
  assert.equal(d.hitCount, (d.hits as number[]).length);
  const rejected = events.find((e) => e.type === "bet.rejected")!;
  assert.deepEqual([rejected.data.game, rejected.data.reason, rejected.data.requestId, rejected.data.ip], ["keno", "picks", "req-10", "203.0.113.7"]);
  assert.deepEqual(store.events(0, 100).find((e) => e.type === "settings.houseEdgeBp")!.data, { key: "houseEdgeBp", before: 100, after: 200 });

  // The log line carries the same fields, plus the event type and ID.
  for (const e of events) {
    const line = lines.find((l) => l.eventId === e.id)!;
    assert.equal(line.event, e.type);
    assert.equal(line.component, "casino");
    assert.equal(line.user, e.userId);
    for (const [k, v] of Object.entries(e.data)) assert.deepEqual(line[k], v, `${e.type}.${k}`);
  }
});

test("settings: defaults, checks, and each one changes play", () => {
  const { casino, keno, store, now } = setup();
  casino.grant(ADMIN, "p", 1_000_000, "test");
  const s = keno.settings();
  assert.deepEqual(s, Object.fromEntries(Object.entries(KENO_SETTINGS).map(([k, v]) => [k, v.default])));
  assert.deepEqual([s.kenoEnabled, keno.info("p").houseEdgeBp, s.kenoMinBet, s.kenoMaxBet, s.kenoMaxPayout, s.kenoMaxAutoBets, s.kenoDrawMs], [1, 100, 0, 0, 0, 0, 1500]);
  const play = (input: Partial<Parameters<Keno["play"]>[1]> = {}) => {
    now.t += 200;
    return keno.play("p", { amount: 100, picks: [1, 2, 3], risk: "classic", ...input });
  };
  const refused = (status: number, reason: string, input: Partial<Parameters<Keno["play"]>[1]> = {}) => {
    assert.throws(() => play(input), (e: CasinoError) => e.status === status, reason);
    assert.equal(store.events(0, 10_000).filter((e) => e.type === "bet.rejected").at(-1)!.data.reason, reason);
  };

  // Bad changes are refused as a whole.
  for (const bad of [{ kenoMinPicks: 5, kenoMaxPicks: 4 }, { kenoRiskClassic: 0, kenoRiskLow: 0, kenoRiskMedium: 0, kenoRiskHigh: 0 }, { kenoHouseEdgeBp: 200 }, { nope: 1 }, { kenoMinBet: 500, kenoMaxBet: 100 }]) {
    assert.throws(() => keno.setSettings(ADMIN, bad), (e: CasinoError) => e.status === 400, JSON.stringify(bad));
  }
  assert.deepEqual(keno.settings(), s, "nothing changed");

  keno.setSettings(ADMIN, { kenoEnabled: 0 });
  refused(403, "disabled");
  keno.setSettings(ADMIN, { kenoEnabled: null });
  play();

  keno.setSettings(ADMIN, { kenoRiskHigh: 0 });
  refused(400, "risk", { risk: "high" });
  assert.deepEqual(keno.info("p").risks, ["classic", "low", "medium"]);

  keno.setSettings(ADMIN, { kenoMinPicks: 2, kenoMaxPicks: 5 });
  refused(400, "picks", { picks: [1] });
  refused(400, "picks", { picks: [1, 2, 3, 4, 5, 6] });
  refused(400, "picks", { picks: [0, 41] });
  play({ picks: [1, 2, 3, 4, 5] });

  keno.setSettings(ADMIN, { kenoMinBet: 50, kenoMaxBet: 200 });
  refused(400, "minBet", { amount: 49 });
  refused(400, "maxBet", { amount: 201 });
  play({ amount: 200 });

  keno.setSettings(ADMIN, { kenoAutoBet: 0 });
  refused(403, "auto", { auto: { run: "r", index: 1 } });
  keno.setSettings(ADMIN, { kenoAutoBet: 1, kenoMaxAutoBets: 3 });
  play({ auto: { run: "r", index: 3 } });
  refused(409, "autoLimit", { auto: { run: "r", index: 4 } });

  // The casino-wide house edge rescales the tables, and the bet records the edge it was played at.
  // An old Keno-only edge left in the settings table is ignored.
  store.setSetting("kenoHouseEdgeBp", 900);
  casino.setSettings(ADMIN, { houseEdgeBp: 400 });
  const b = play();
  assert.equal(b.houseEdgeBp, 400);
  assert.deepEqual(keno.info("p").tables.classic[3], kenoTable(3, "classic", 400));
  assert.ok(Math.abs(expectedReturn(kenoTable(3, "classic", 400)) - 0.96) < 5e-5);

  // The max payout caps payout + bonus; off by default. The lower of Keno's and the casino's applies.
  assert.equal(keno.maxPayout(), 0);
  keno.setSettings(ADMIN, { kenoMaxPayout: 150, kenoMinBet: null, kenoMaxBet: null, kenoMinPicks: null, kenoMaxPicks: null });
  casino.setSettings(ADMIN, { maxPayout: 120 });
  assert.equal(keno.maxPayout(), 120);
  casino.setSettings(ADMIN, { maxPayout: null });
  let capped = 0;
  for (let i = 0; i < 300; i++) {
    const r = play({ picks: [1], risk: "classic" });
    assert.ok(r.payout + r.bonus <= 150);
    if ((r.detail as { cappedAt?: number }).cappedAt) capped++;
  }
  assert.ok(capped > 30, `${capped} capped`);

  // Every change is an event with before and after.
  const changes = store.events(0, 10_000).filter((e) => e.type.startsWith("settings.keno"));
  assert.ok(changes.length >= 15);
  assert.ok(changes.every((e) => e.userId === ADMIN && "before" in e.data && "after" in e.data));
});

test("VIP and full-card bonuses are paid as their own line, and the draw still verifies", () => {
  const { casino, keno, store, now } = setup();
  casino.enter({ userId: "p", name: "P", avatar: null, nitro: false, booster: false });
  casino.setSettings(ADMIN, { vipSilverXp: 1, vipGoldXp: 2, vipPlatinumXp: 3 });
  store.punch("p", now.t, 7, 10, now.t + 24 * H);
  casino.grant(ADMIN, "p", 1_000_000, "test");
  let bonuses = 0;
  for (let i = 0; i < 300; i++) {
    now.t += 200;
    const b = keno.play("p", { amount: 1000, picks: [4, 8, 15, 16, 23], risk: "low" });
    const expected = b.payout > b.amount ? Math.floor(((b.payout - b.amount) * 1800) / BP) : 0;
    assert.equal(b.bonus, expected);
    const seed = store.seed(b.seedId)!;
    const r = playKeno({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: b.nonce }, { amount: 1000, picks: [4, 8, 15, 16, 23], risk: "low" }, b.houseEdgeBp);
    assert.equal(r.payout, b.payout, "the bonus never changes the fair result");
    if (expected) {
      bonuses++;
      assert.deepEqual((b.detail as { bonus: unknown }).bonus, { amount: expected, vip: "Platinum", vipBp: 300, fullCardBp: 1500 });
    }
  }
  assert.ok(bonuses > 30);
  assert.equal(store.events(0, 10_000).filter((e) => e.type === "bet.bonus" && e.data.game === "keno").length, bonuses);
  assert.equal(keno.takings(now.t).bonus, store.books().byKind.bonus);
});

test("no Keno between seasons, and more than 10 bets a second are refused", () => {
  const { casino, keno, store, now } = setup();
  casino.enter({ userId: "p", name: "P", avatar: null, nitro: false, booster: false });
  for (let i = 0; i < 10; i++) keno.play("p", { amount: 1, picks: [1], risk: "low" });
  assert.throws(() => keno.play("p", { amount: 1, picks: [1], risk: "low" }), (e: CasinoError) => e.status === 429);
  now.t += 1001;
  casino.endSeason(ADMIN);
  const before = casino.balance("p");
  assert.throws(() => keno.play("p", { amount: 1, picks: [1], risk: "low" }), (e: CasinoError) => e.status === 409 && /season is over/.test(e.message));
  assert.equal(casino.balance("p"), before);
  assert.equal(store.events(0, 1000).filter((e) => e.type === "bet.rejected").at(-1)!.data.reason, "season");
  assert.equal(keno.info("p").season, false);
  casino.createSeason(ADMIN, { name: "Season 2", endsAt: now.t + 365 * 24 * H });
  now.t += 1001;
  keno.play("p", { amount: 1, picks: [1], risk: "low" });
});

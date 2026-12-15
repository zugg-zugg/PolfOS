import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { pino } from "pino";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import {
  DICE_MIN_MULTIPLIER_BP,
  DICE_SETTINGS,
  Dice,
  type DiceDirection,
  diceMultiplier,
  expectedReturn,
  highestChance,
  playDice,
  roll,
  targetFor,
  winChance,
} from "../src/casino/dice.ts";
import { hashSeed } from "../src/casino/fair.ts";
import { BP } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";

const ADMIN = "admin";
const H = 3600_000;

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const lines: Record<string, unknown>[] = [];
  const capture = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  const casino = new Casino({ store, log: capture, now: () => now.t, random: (_min, max) => max - 1 });
  return { store, now, casino, dice: new Dice(casino), lines };
}

// ================================================================ the maths

test("every win chance pays back 1 - house edge, never more, and less than 0.0001 below it", () => {
  for (const edge of [0, 50, 100, 250, 500, 1000]) {
    const target = 1 - edge / BP;
    for (let chance = 1; chance <= 9800; chance++) {
      const rtp = expectedReturn(chance, edge);
      assert.ok(rtp <= target + 1e-12 && rtp > target - 1e-4, `${chance} at ${edge} bp: ${rtp}`);
      assert.ok(Number.isInteger(diceMultiplier(chance, edge)));
    }
  }
  assert.equal(diceMultiplier(5000, 100), 19_800);
  assert.equal(diceMultiplier(1, 100), 99_000_000);
  assert.equal(diceMultiplier(9800, 100), 10_102);
  assert.equal(diceMultiplier(5000, 0), 20_000);
});

test("a win always pays at least 1.01x", () => {
  assert.equal(highestChance(100), 9800);
  assert.equal(highestChance(1000), 8910);
  assert.equal(highestChance(500), 9405);
  for (const e of [500, 1000]) {
    assert.ok(diceMultiplier(highestChance(e), e) >= DICE_MIN_MULTIPLIER_BP);
    assert.ok(diceMultiplier(highestChance(e) + 1, e) < DICE_MIN_MULTIPLIER_BP);
  }
});

test("target and chance convert both ways, and swapping direction keeps the chance", () => {
  assert.equal(winChance(5000, "under"), 5000);
  assert.equal(winChance(4999, "over"), 5000);
  assert.equal(winChance(0, "over"), 9999);
  for (let c = 1; c <= 9800; c++) {
    for (const d of ["under", "over"] as const) assert.equal(winChance(targetFor(c, d), d), c);
    assert.equal(winChance(9999 - targetFor(c, "under"), "over"), c);
  }
});

test("the roll is fixed by the seeds, and anyone can repeat it", () => {
  const seeds = { serverSeed: "server", clientSeed: "client", nonce: 7 };
  const r = roll(seeds);
  assert.ok(Number.isInteger(r) && r >= 0 && r <= 9999);
  assert.equal(roll(seeds), r);
  // The same steps written out by hand, as the browser's verifier does them.
  const b = createHmac("sha256", "server").update("client:7:0").digest();
  const f = b[0]! / 256 + b[1]! / 256 ** 2 + b[2]! / 256 ** 3 + b[3]! / 256 ** 4;
  assert.equal(Math.floor(f * 10_000), r);
  const rolls = new Set(Array.from({ length: 20 }, (_, nonce) => roll({ ...seeds, nonce })));
  assert.ok(rolls.size > 15);
});

test("under wins below the target, over wins above it, and the target itself always loses", () => {
  let nonce = 0;
  while (true) {
    const x = roll({ serverSeed: "edge", clientSeed: "case", nonce });
    if (x >= 1 && x <= 9998) break;
    nonce++;
  }
  const seeds = { serverSeed: "edge", clientSeed: "case", nonce };
  const r = roll(seeds);
  const play = (target: number, direction: DiceDirection) => playDice(seeds, { amount: 1000, target, direction }, 100);
  const lose = (x: ReturnType<typeof play>) => assert.deepEqual([x.won, x.payout, x.multiplierBp], [false, 0, 0]);
  lose(play(r, "under"));
  lose(play(r, "over"));
  const under = play(r + 1, "under");
  assert.equal(under.won, true);
  assert.equal(under.payout, Math.floor((1000 * diceMultiplier(r + 1, 100)) / BP));
  assert.equal(play(r - 1, "over").won, true);
  for (const x of [play(r, "under"), play(r, "over"), under]) assert.equal(x.roll, r);
});

test("simulation: rolls are uniform, wins follow the chance, and the return is about 99 %", () => {
  const n = 200_000;
  const buckets = new Array(100).fill(0);
  let wins = 0;
  let paid = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const r = playDice({ serverSeed: "sim-seed", clientSeed: "sim", nonce }, { amount: 1000, target: 5000, direction: "under" }, 100);
    buckets[Math.floor(r.roll / 100)]++;
    if (r.won) wins++;
    paid += r.payout;
  }
  // 99 degrees of freedom, 99.9 % critical value 148.2.
  const e = n / 100;
  const chi = buckets.reduce((s, c) => s + (c - e) ** 2 / e, 0);
  assert.ok(chi < 148.2, `rolls chi-squared ${chi}`);
  assert.ok(Math.abs(wins / n - 0.5) < 0.005, `win rate ${wins / n}`);
  assert.equal(paid, wins * Math.floor((1000 * 19_800) / BP));
  assert.ok(Math.abs(paid / (n * 1000) - 0.99) < 0.01, `return ${paid / (n * 1000)}`);
});

// ================================================================ the game on the casino's books

test("real bets verify against the revealed seeds", () => {
  const { casino, dice, now } = setup();
  casino.grant(ADMIN, "p", 100_000, "test");
  casino.rotateSeed("p", "lucky-dice");
  const shown = casino.seeds("p");
  for (let i = 0; i < 40; i++) {
    now.t += 200;
    const direction: DiceDirection = i % 2 ? "over" : "under";
    dice.play("p", { amount: 100, target: targetFor(1 + ((i * 397) % 9700), direction), direction });
  }
  const { revealed } = casino.rotateSeed("p");
  assert.equal(hashSeed(revealed!.serverSeed), shown.serverHash);
  const bets = casino.bets("p", 100);
  assert.equal(bets.length, 40);
  for (const b of bets) {
    assert.equal(b.serverSeed, revealed!.serverSeed, "history carries the revealed seed");
    const d = b.detail as { target: number; direction: DiceDirection; roll: number; won: boolean };
    const r = playDice({ serverSeed: b.serverSeed!, clientSeed: b.clientSeed, nonce: b.nonce }, { amount: b.amount, target: d.target, direction: d.direction }, b.houseEdgeBp);
    assert.deepEqual([r.roll, r.won, r.multiplierBp, r.payout], [d.roll, d.won, b.multiplierBp, b.payout]);
  }
  // Dice and Plinkko share the seed's nonces.
  now.t += 200;
  const k = dice.play("p", { amount: 1, target: 5000, direction: "under" });
  now.t += 200;
  const pl = casino.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
  assert.equal(pl.nonce, k.nonce + 1);
});

test("the books stay balanced over thousands of Dice and Plinkko bets, and nothing goes below zero", () => {
  const { casino, dice, store, now } = setup();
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
        : dice.play(p, { amount, target: 1 + ((i * 131) % 9800), direction: "under" });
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
  assert.ok(dice.takings(now.t).bets > 3000 - refused);
  // A bet over the balance changes nothing.
  const before = store.books();
  assert.throws(() => dice.play("p1", { amount: 10 ** 9, target: 5000, direction: "under" }), (e: CasinoError) => e.status === 409);
  assert.deepEqual(store.books(), before);
});

test("every bet, rejection and settings change is logged with the same fields", () => {
  const { casino, dice, store, lines } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  casino.setSettings(ADMIN, { houseEdgeBp: 200 });
  const bet = dice.play("p", { amount: 100, target: 5000, direction: "over", auto: { run: "run-1", index: 4 } }, { requestId: "req-9", ip: "203.0.113.7" });
  assert.throws(() => dice.play("p", { amount: 100, target: 9999, direction: "under" }, { requestId: "req-10", ip: "203.0.113.7" }), (e: CasinoError) => e.status === 400);

  const events = store.events(0, 100);
  assert.deepEqual(events.map((e) => e.type), ["season.start", "wallet.grant", "settings.houseEdgeBp", "seed.rotate", "bet.settled", "bet.rejected"]);
  const settled = events.find((e) => e.type === "bet.settled")!;
  assert.equal(settled.userId, "p");
  const d = settled.data;
  for (const key of [
    "game", "requestId", "betId", "amount", "target", "direction", "chance", "roll", "won", "winMultiplierBp", "multiplierBp", "payout",
    "bonus", "bonusVip", "bonusVipBp", "bonusFullCardBp", "net", "balanceBefore", "balanceAfter", "seedId", "serverHash", "clientSeed",
    "nonce", "houseEdgeBp", "capped", "ip", "autoRun", "autoIndex",
  ]) assert.ok(key in d, key);
  assert.deepEqual([d.game, d.requestId, d.betId, d.amount, d.target, d.direction, d.chance, d.ip, d.houseEdgeBp], ["dice", "req-9", bet.id, 100, 5000, "over", 4999, "203.0.113.7", 200]);
  assert.deepEqual([d.balanceBefore, d.balanceAfter], [10_000, 10_000 - 100 + bet.payout]);
  assert.equal(d.winMultiplierBp, diceMultiplier(4999, 200));
  const rejected = events.find((e) => e.type === "bet.rejected")!;
  assert.deepEqual([rejected.data.game, rejected.data.reason, rejected.data.requestId, rejected.data.ip], ["dice", "target", "req-10", "203.0.113.7"]);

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
  const { casino, dice, store, now } = setup();
  casino.grant(ADMIN, "p", 1_000_000, "test");
  const s = dice.settings();
  assert.deepEqual(s, Object.fromEntries(Object.entries(DICE_SETTINGS).map(([k, v]) => [k, v.default])));
  assert.deepEqual([s.diceEnabled, dice.info("p").houseEdgeBp, s.diceMinBet, s.diceMaxBet, s.diceMaxPayout, s.diceMaxAutoBets, s.diceRollMs], [1, 100, 0, 0, 0, 0, 500]);
  const play = (input: Partial<Parameters<Dice["play"]>[1]> = {}) => {
    now.t += 200;
    return dice.play("p", { amount: 100, target: 5000, direction: "under", ...input });
  };
  const refused = (status: number, reason: string, input: Partial<Parameters<Dice["play"]>[1]> = {}) => {
    assert.throws(() => play(input), (e: CasinoError) => e.status === status, reason);
    assert.equal(store.events(0, 10_000).filter((e) => e.type === "bet.rejected").at(-1)!.data.reason, reason);
  };

  // Bad changes are refused as a whole.
  for (const bad of [{ diceMinChance: 5000, diceMaxChance: 4000 }, { diceMaxChance: 9900 }, { diceMinChance: 0 }, { diceHouseEdgeBp: 200 }, { nope: 1 }, { diceMinBet: 500, diceMaxBet: 100 }]) {
    assert.throws(() => dice.setSettings(ADMIN, bad), (e: CasinoError) => e.status === 400, JSON.stringify(bad));
  }
  assert.deepEqual(dice.settings(), s, "nothing changed");

  dice.setSettings(ADMIN, { diceEnabled: 0 });
  refused(403, "disabled");
  dice.setSettings(ADMIN, { diceEnabled: null });
  play();

  refused(400, "direction", { direction: "sideways" as DiceDirection });
  refused(400, "target", { target: 0 });
  refused(400, "target", { target: 1.5 });

  dice.setSettings(ADMIN, { diceMinChance: 100, diceMaxChance: 5000 });
  refused(400, "target", { target: 99 });
  refused(400, "target", { target: 5001 });
  refused(400, "target", { target: 4998, direction: "over" });
  play({ target: 4999, direction: "over" });
  assert.deepEqual([dice.info("p").minChance, dice.info("p").maxChance], [100, 5000]);

  dice.setSettings(ADMIN, { diceMinBet: 50, diceMaxBet: 200 });
  refused(400, "minBet", { amount: 49 });
  refused(400, "maxBet", { amount: 201 });
  play({ amount: 200 });

  dice.setSettings(ADMIN, { diceAutoBet: 0 });
  refused(403, "auto", { auto: { run: "r", index: 1 } });
  dice.setSettings(ADMIN, { diceAutoBet: 1, diceMaxAutoBets: 3 });
  play({ auto: { run: "r", index: 3 } });
  refused(409, "autoLimit", { auto: { run: "r", index: 4 } });

  // The casino-wide house edge rescales the multiplier, and the bet records the edge it was played at.
  casino.setSettings(ADMIN, { houseEdgeBp: 400 });
  const b = play();
  assert.equal(b.houseEdgeBp, 400);
  assert.equal((b.detail as { winMultiplierBp: number }).winMultiplierBp, diceMultiplier(5000, 400));

  // The max payout caps payout + bonus; off by default. The lower of Dice's and the casino's applies.
  assert.equal(dice.maxPayout(), 0);
  dice.setSettings(ADMIN, { diceMaxPayout: 150, diceMinBet: null, diceMaxBet: null, diceMinChance: null, diceMaxChance: null });
  casino.setSettings(ADMIN, { maxPayout: 120 });
  assert.equal(dice.maxPayout(), 120);
  casino.setSettings(ADMIN, { maxPayout: null });
  let capped = 0;
  for (let i = 0; i < 300; i++) {
    const r = play();
    assert.ok(r.payout + r.bonus <= 150);
    if ((r.detail as { cappedAt?: number }).cappedAt) capped++;
  }
  assert.ok(capped > 100, `${capped} capped`);

  // Every change is an event with before and after.
  const changes = store.events(0, 10_000).filter((e) => e.type.startsWith("settings.dice"));
  assert.ok(changes.length >= 12);
  assert.ok(changes.every((e) => e.userId === ADMIN && "before" in e.data && "after" in e.data));
});

test("a win never pays under 1.01x, at any edge", () => {
  const { casino, dice, now } = setup();
  casino.grant(ADMIN, "p", 100_000, "test");
  casino.setSettings(ADMIN, { houseEdgeBp: 1000 });
  assert.equal(dice.info("p").maxChance, 8910);
  assert.throws(() => dice.play("p", { amount: 100, target: 8911, direction: "under" }), (e: CasinoError) => e.status === 400);
  now.t += 200;
  const b = dice.play("p", { amount: 100, target: 8910, direction: "under" });
  assert.ok((b.detail as { winMultiplierBp: number }).winMultiplierBp >= 10_100);
  casino.setSettings(ADMIN, { houseEdgeBp: 100 });
  assert.equal(dice.info("p").maxChance, 9800);
});

test("VIP and full-card bonuses are paid as their own line, and the roll still verifies", () => {
  const { casino, dice, store, now } = setup();
  casino.enter({ userId: "p", name: "P", avatar: null, nitro: false, booster: false });
  casino.setSettings(ADMIN, { vipSilverXp: 1, vipGoldXp: 2, vipPlatinumXp: 3 });
  store.punch("p", now.t, 7, 10, now.t + 24 * H);
  casino.grant(ADMIN, "p", 1_000_000, "test");
  let bonuses = 0;
  for (let i = 0; i < 300; i++) {
    now.t += 200;
    const b = dice.play("p", { amount: 1000, target: 5000, direction: "under" });
    const expected = b.payout > b.amount ? Math.floor(((b.payout - b.amount) * 1800) / BP) : 0;
    assert.equal(b.bonus, expected);
    const seed = store.seed(b.seedId)!;
    const r = playDice({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: b.nonce }, { amount: 1000, target: 5000, direction: "under" }, b.houseEdgeBp);
    assert.equal(r.payout, b.payout, "the bonus never changes the fair result");
    if (expected) {
      bonuses++;
      assert.deepEqual((b.detail as { bonus: unknown }).bonus, { amount: expected, vip: "Platinum", vipBp: 300, fullCardBp: 1500 });
    }
  }
  assert.ok(bonuses > 100);
  assert.equal(store.events(0, 10_000).filter((e) => e.type === "bet.bonus" && e.data.game === "dice").length, bonuses);
  assert.equal(dice.takings(now.t).bonus, store.books().byKind.bonus);
});

test("no Dice between seasons, and more than 10 bets a second are refused", () => {
  const { casino, dice, store, now } = setup();
  casino.enter({ userId: "p", name: "P", avatar: null, nitro: false, booster: false });
  const bet = { amount: 1, target: 5000, direction: "under" } as const;
  for (let i = 0; i < 10; i++) dice.play("p", bet);
  assert.throws(() => dice.play("p", bet), (e: CasinoError) => e.status === 429);
  now.t += 1001;
  casino.endSeason(ADMIN);
  const before = casino.balance("p");
  assert.throws(() => dice.play("p", bet), (e: CasinoError) => e.status === 409 && /season is over/.test(e.message));
  assert.equal(casino.balance("p"), before);
  assert.equal(store.events(0, 1000).filter((e) => e.type === "bet.rejected").at(-1)!.data.reason, "season");
  assert.equal(dice.info("p").season, false);
  casino.createSeason(ADMIN, { name: "Season 2", endsAt: now.t + 365 * 24 * H });
  now.t += 1001;
  dice.play("p", bet);
});

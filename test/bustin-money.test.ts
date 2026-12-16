import assert from "node:assert/strict";
import { test } from "node:test";
import { pino } from "pino";
import { Bustin, BustinError } from "../src/bustin/bustin.ts";
import { BustinMoney } from "../src/bustin/money.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

const H = 3600_000;
const player = (userId: string) => ({ userId, name: userId.toUpperCase(), avatar: null, nitro: false, booster: false });

function setup({ season = true } = {}) {
  const now = { t: 10_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t });
  // The casino starts with its Test Season running.
  assert.ok(casino.season());
  if (!season) casino.endSeason("admin");
  const bustin = new Bustin({ casino, casinoStore: store, log, now: () => now.t });
  const money = new BustinMoney({ bustin, casinoStore: store, now: () => now.t });
  bustin.createChannel(player("s"), { name: "streamer" });
  casino.enter(player("v"));
  const events = (type: string) => bustin.events(0, 1000).filter((e) => e.type === `bustin.${type}`);
  return { now, store, casino, bustin, money, events };
}

const refused = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: unknown) => e instanceof BustinError && (e as BustinError & { reason: string }).reason === reason, reason);

test("Bustin On moves chips to the streamer less the cut, and the books still balance", () => {
  const { store, money, events } = setup();
  const seen: unknown[] = [];
  money.onDonation((d) => seen.push(d));
  const d = money.donate(player("v"), "s", { amount: 1_005, message: "  nice   shot! " }, { ip: "1.1.1.1" });
  assert.equal(d.cut, 100, "10 %, rounded down");
  assert.equal(d.net, 905);
  assert.equal(d.message, "nice shot!");
  assert.equal(store.balance("v"), 20_000 - 1_005);
  assert.equal(store.balance("s"), 20_000 + 905);
  assert.deepEqual(store.books().mismatched, []);
  assert.equal(store.books().byKind.bustin_give, -1_005);
  assert.equal(store.books().byKind.bustin_get, 905);
  const e = events("donation")[0]!;
  assert.deepEqual(
    [e.data.amount, e.data.cut, e.data.net, e.data.giverBefore, e.data.giverAfter, e.data.streamerBefore, e.data.streamerAfter, e.data.ip],
    [1_005, 100, 905, 20_000, 18_995, 20_000, 20_905, "1.1.1.1"],
  );
  assert.equal(seen.length, 1);
});

test("donations are refused, and logged, for every rule", () => {
  const { money, bustin, events } = setup();
  refused(() => money.donate(player("s"), "s", { amount: 500 }), "self");
  refused(() => money.donate(player("v"), "s", { amount: 99 }), "minDonation");
  refused(() => money.donate(player("v"), "s", { amount: 1.5 }), "amount");
  refused(() => money.donate(player("v"), "s", { amount: 500, message: "x".repeat(201) }), "amount");
  refused(() => money.donate(player("v"), "nobody", { amount: 500 }), "channel");
  refused(() => money.donate(player("v"), "s", { amount: 20_001 }), "funds");
  bustin.setSettings("admin", { bustinMinDonation: 1 });
  const reasons = events("give.rejected").map((e) => e.data.reason);
  assert.deepEqual(reasons, ["self", "minDonation", "amount", "amount", "channel", "funds"]);
});

test("the daily give limit covers donations and subs together, over a rolling 24 hours", () => {
  const { money, bustin, casino, now } = setup();
  bustin.setSettings("admin", { bustinDailyGiveLimit: 10_000 });
  bustin.createChannel(player("s2"), { name: "second" });
  bustin.editChannel("s2", { subPrice: 4_000 });
  casino.grant("admin", "v", 50_000, "test");
  money.donate(player("v"), "s", { amount: 5_000 });
  money.subscribe(player("v"), "s2");
  assert.equal(money.allowance("v"), 1_000);
  refused(() => money.donate(player("v"), "s", { amount: 1_001 }), "limit");
  money.donate(player("v"), "s", { amount: 1_000 });
  refused(() => money.donate(player("v"), "s", { amount: 100 }), "limit");
  now.t += 24 * H + 1;
  assert.equal(money.allowance("v"), 10_000);
  money.donate(player("v"), "s", { amount: 100 });
  bustin.setSettings("admin", { bustinDailyGiveLimit: 0 });
  assert.equal(money.allowance("v"), Infinity);
});

test("a sub lasts until the season ends, once per season, at the channel's price", () => {
  const { money, bustin, casino, store, now, events } = setup();
  bustin.editChannel("s", { subPrice: 3_000 });
  const s = money.subscribe(player("v"), "s");
  assert.deepEqual([s.price, s.cut, s.net], [3_000, 300, 2_700]);
  assert.equal(money.isSub("v", "s"), true);
  assert.deepEqual(money.subscriptions("v"), ["s"]);
  refused(() => money.subscribe(player("v"), "s"), "already");
  refused(() => money.subscribe(player("s"), "s"), "self");
  bustin.editChannel("s", { subPrice: 9_000 });
  assert.equal(money.isSub("v", "s"), true, "a price change doesn't touch existing subs");
  assert.equal(events("sub")[0]!.data.price, 3_000);
  assert.deepEqual(store.books().mismatched, []);

  casino.endSeason("admin");
  assert.equal(money.isSub("v", "s"), false, "ended with the season");
  refused(() => money.subscribe(player("v"), "s"), "season");
  refused(() => money.donate(player("v"), "s", { amount: 500 }), "season");
  now.t += H;
  casino.createSeason("admin", { name: "S2", endsAt: now.t + 30 * 24 * H, startingCredits: 20_000 });
  assert.equal(money.isSub("v", "s"), false, "not carried into the next season");
  money.subscribe(player("v"), "s");
  assert.equal(money.isSub("v", "s"), true);
});

test("giving is rate limited", () => {
  const { money } = setup();
  for (let i = 0; i < 5; i++) money.donate(player("v"), "s", { amount: 100 });
  refused(() => money.donate(player("v"), "s", { amount: 100 }), "rate");
});

test("earnings and sub counts for the dashboard", () => {
  const { money, bustin, casino } = setup();
  casino.enter(player("w"));
  money.donate(player("v"), "s", { amount: 1_000 });
  money.donate(player("w"), "s", { amount: 2_000 });
  money.subscribe(player("w"), "s");
  const season = casino.season()!;
  assert.deepEqual(bustin.store.earnings("s", season.id), { donations: 2, donated: 2_700, subs: 1, subbed: 4_500 });
  assert.equal(bustin.store.subCount("s", season.id), 1);
});

test("with no season running nothing can be given", () => {
  const { money } = setup({ season: false });
  refused(() => money.donate(player("v"), "s", { amount: 500 }), "season");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { floats, hashSeed } from "../src/casino/fair.ts";
import { BP, drop, expectedReturn, MAX_ROWS, MIN_ROWS, payoutTable, RISKS, slotOdds } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { log } from "./helpers.ts";

const ADMIN = "admin";

/** `draws` feeds the casino's random numbers in order; when empty, it returns the highest (so no surprise bonus). */
function casino(now = { t: 1_000_000 }, draws: number[] = []) {
  const store = new CasinoStore(":memory:");
  const random = (_min: number, max: number) => draws.shift() ?? max - 1;
  return { store, now, draws, casino: new Casino({ store, log, now: () => now.t, random }) };
}

test("every table returns 1 - house edge (never more), and is symmetric with the edges paying most", () => {
  for (const edge of [0, 100, 250, 500]) {
    for (const risk of RISKS) {
      for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) {
        const t = payoutTable(rows, risk, edge);
        assert.equal(t.length, rows + 1);
        const target = 1 - edge / BP;
        const rtp = expectedReturn(t);
        assert.ok(rtp <= target + 1e-12 && rtp > target - 5e-5, `${risk} ${rows} rows at ${edge} bp: ${rtp}`);
        assert.deepEqual(t, [...t].reverse(), "symmetric");
        assert.ok(t.every((m) => Number.isInteger(m) && m >= 0));
        assert.equal(Math.max(...t), t[0], "the edge pays most");
      }
    }
  }
});

test("higher risk means a bigger top prize", () => {
  for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) {
    const [low, medium, high] = RISKS.map((r) => payoutTable(rows, r, 100)[0]!);
    assert.ok(low! < medium! && medium! < high!, `${rows} rows`);
  }
});

test("the randomness is fixed by the seeds, in range, and anyone can repeat it", () => {
  const a = floats("server", "client", 7, 40);
  assert.deepEqual(a, floats("server", "client", 7, 40));
  assert.notDeepEqual(a, floats("server", "client", 8, 40));
  assert.ok(a.every((f) => f >= 0 && f < 1));
  assert.equal(hashSeed("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const d = drop({ serverSeed: "server", clientSeed: "client", nonce: 7 }, { amount: 100, rows: 16, risk: "high" }, 100);
  assert.equal(d.path.length, 16);
  assert.equal(d.slot, d.path.filter((x) => x === 1).length);
});

test("a million simulated drops land where the odds say and return about 99 %", () => {
  const rows = 12;
  const n = 1_000_000;
  const counts = new Array(rows + 1).fill(0);
  let paid = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const d = drop({ serverSeed: "sim-seed", clientSeed: "sim", nonce }, { amount: 1000, rows, risk: "low" }, 100);
    counts[d.slot]++;
    paid += d.payout;
  }
  const odds = slotOdds(rows);
  // Chi-squared against the binomial; 12 degrees of freedom, 99.9 % critical value 32.9.
  const chi = counts.reduce((s, c, k) => s + (c - n * odds[k]!) ** 2 / (n * odds[k]!), 0);
  assert.ok(chi < 32.9, `chi-squared ${chi}`);
  const rtp = paid / (n * 1000);
  assert.ok(Math.abs(rtp - 0.99) < 0.005, `return ${rtp}`);
});

test("the books always balance: balance = grants - bets + payouts, and nothing goes below zero", () => {
  const { casino: c, store, now } = casino();
  const players = ["p1", "p2", "p3"];
  let settled = 0;
  for (const p of players) c.grant(ADMIN, p, 100_000, "test credits");
  let wagered = 0;
  let paid = 0;
  for (let i = 0; i < 3000; i++) {
    const p = players[i % 3]!;
    const amount = 1 + (i % 50);
    now.t += 50;
    try {
      const bet = c.playPlinkko(p, { amount, rows: MIN_ROWS + (i % 9), risk: RISKS[i % 3]! });
      wagered += bet.amount;
      paid += bet.payout;
      settled++;
    } catch (error) {
      assert.ok(error instanceof CasinoError);
    }
  }
  assert.ok(settled > 2900, `${settled} settled`);
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.balances, books.ledger);
  assert.equal(books.byKind.grant, 300_000);
  assert.equal(books.byKind.bet, -wagered);
  assert.equal(books.byKind.payout ?? 0, paid);
  assert.equal(books.balances, 300_000 - wagered + paid);
  const takings = store.takings(0)[0]!;
  assert.deepEqual([takings.wagered, takings.paid], [wagered, paid]);
});

test("a bet bigger than the balance is refused and changes nothing", () => {
  const { casino: c, store } = casino();
  c.grant(ADMIN, "p", 50, "test");
  const before = c.seeds("p").nonce;
  assert.throws(() => c.playPlinkko("p", { amount: 51, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 409);
  assert.equal(c.balance("p"), 50);
  assert.equal(c.seeds("p").nonce, before, "the nonce isn't used up");
  assert.equal(store.events(0, 100).at(-1)!.type, "bet.rejected");
  for (const bad of [{ amount: 0, rows: 8 }, { amount: 1.5, rows: 8 }, { amount: 1, rows: 7 }, { amount: 1, rows: 17 }]) {
    assert.throws(() => c.playPlinkko("p", { ...bad, risk: "low" }), (e: CasinoError) => e.status === 400);
  }
  assert.throws(() => c.grant(ADMIN, "p", -51, "too much"), (e: CasinoError) => e.status === 409);
});

test("more than 10 drops a second are refused", () => {
  const { casino: c, now } = casino();
  c.grant(ADMIN, "p", 1000, "test");
  for (let i = 0; i < 10; i++) c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
  assert.throws(() => c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 429);
  now.t += 1001;
  c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
});

test("rotating the seed reveals it, and every bet made with it can be checked", () => {
  const { casino: c, store, now } = casino();
  c.grant(ADMIN, "p", 10_000, "test");
  const shown = c.seeds("p");
  c.rotateSeed("p", "my-lucky-seed");
  const mine = c.seeds("p");
  assert.equal(mine.clientSeed, "my-lucky-seed");
  for (let i = 0; i < 20; i++) {
    now.t += 200;
    c.playPlinkko("p", { amount: 10, rows: 16, risk: "medium" });
  }
  const { revealed } = c.rotateSeed("p");
  assert.notEqual(shown.serverHash, mine.serverHash);
  assert.equal(hashSeed(revealed!.serverSeed), mine.serverHash, "the revealed seed matches the hash shown before");
  for (const bet of store.bets("p", 100)) {
    const d = drop({ serverSeed: revealed!.serverSeed, clientSeed: revealed!.clientSeed, nonce: bet.nonce }, { amount: bet.amount, rows: 16, risk: "medium" }, bet.houseEdgeBp);
    assert.deepEqual([d.payout, d.multiplierBp, d.path], [bet.payout, bet.multiplierBp, (bet.detail as { path: number[] }).path]);
  }
  assert.throws(() => c.rotateSeed("p", "has spaces"), (e: CasinoError) => e.status === 400);
});

test("every action is recorded as an ordered event with the full detail", () => {
  const { casino: c, store } = casino();
  c.grant(ADMIN, "p", 1000, "welcome");
  c.setHouseEdge(ADMIN, 150);
  const bet = c.playPlinkko("p", { amount: 100, rows: 10, risk: "high" }, { requestId: "req-1", ip: "203.0.113.9" });
  const events = store.events(0, 100);
  assert.deepEqual(events.map((e) => e.type), ["season.start", "wallet.grant", "settings.houseEdgeBp", "seed.rotate", "bet.settled"]);
  const settled = events.find((e) => e.type === "bet.settled")!;
  assert.equal(settled.data.requestId, "req-1");
  assert.equal(settled.data.betId, bet.id);
  assert.equal(settled.data.houseEdgeBp, 150);
  assert.equal(settled.data.balanceAfter, 1000 - 100 + bet.payout);
  assert.equal(settled.data.ip, "203.0.113.9");
  for (const key of ["path", "slot", "multiplierBp", "payout", "net", "balanceBefore", "serverHash", "clientSeed", "nonce", "seedId"]) {
    assert.ok(key in settled.data, key);
  }
  // A collector pages through by ID and never misses or repeats one.
  const firstTwo = store.events(0, 2);
  const rest = store.events(firstTwo.at(-1)!.id, 100);
  assert.deepEqual([...firstTwo, ...rest].map((e) => e.id), events.map((e) => e.id));
  assert.throws(() => c.setHouseEdge(ADMIN, 5000), (e: CasinoError) => e.status === 400);
});

const player = (id: string, extra: Partial<{ booster: boolean; nitro: boolean }> = {}) => ({
  userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false, ...extra,
});

/** Swaps the Test Season for one where everyone starts with `chips`. */
function evenSeason(c: Casino, chips: number) {
  c.endSeason(ADMIN);
  c.createSeason(ADMIN, { name: "Even", endsAt: Date.UTC(2100, 0, 1), startingCredits: chips });
}

test("new players start the season with the season's starting chips, once", () => {
  const { casino: c, store } = casino();
  c.enter(player("q"));
  assert.equal(c.balance("q"), 20_000, "the default is 20,000");
  evenSeason(c, 5000);
  c.enter(player("p"));
  c.enter(player("p"));
  assert.equal(c.balance("p"), 5000);
  assert.equal(c.settings().startingCredits, 5000, "the next season's form starts from the last amount");
  assert.deepEqual(store.books().mismatched, []);
  assert.throws(() => c.setSetting(ADMIN, "startingCredits", -1), (e: CasinoError) => e.status === 400);
});

const H = 3600_000;

test("the punch card: once per 24 hours, days pay more, over 25 hours restarts it, and day 7 gives +15 % for 24 hours", () => {
  const { casino: c, now, store, draws } = casino({ t: Date.UTC(2026, 11, 12, 10) });
  evenSeason(c, 0);
  c.enter(player("p"));
  const first = c.punch("p");
  assert.deepEqual([first.day, first.reward, first.surprise, first.total, first.xp, first.balance], [1, 2000, 0, 2000, 100, 2000]);
  assert.throws(() => c.punch("p"), (e: CasinoError) => e.status === 409 && /ready in 24h 0m/.test(e.message));
  now.t += 24 * H - 60_000;
  assert.throws(() => c.punch("p"), (e: CasinoError) => e.status === 409 && /ready in 1m 0s/.test(e.message), "not before 24 hours");
  assert.equal(c.dailyTimer("p").ready, false);
  now.t += 60_000;
  assert.equal(c.dailyTimer("p").ready, true);
  assert.deepEqual([c.punch("p").day, c.balance("p")], [2, 6000], "24 hours later: day 2 pays 4,000");
  now.t += 25 * H;
  assert.equal(c.dailyTimer("p").keepBy, now.t, "exactly 25 hours still keeps the card");
  assert.equal(c.punch("p").day, 3);
  now.t += 25 * H + 1;
  assert.equal(c.dailyTimer("p").day, 0, "the card has lapsed");
  const restarted = c.punch("p");
  assert.deepEqual([restarted.day, restarted.reward, restarted.restarted], [1, 2000, true], "more than 25 hours starts over at day 1");
  for (let day = 2; day <= 7; day++) {
    now.t += 24 * H;
    const r = c.punch("p");
    assert.deepEqual([r.day, r.reward], [day, day * 2000]);
    if (day < 7) assert.equal(r.fullCardUntil, null);
  }
  const timer = c.dailyTimer("p");
  assert.deepEqual([timer.day, timer.nextDay, timer.keepBy, timer.fullCard.until, timer.fullCard.bonusBp], [7, 1, null, now.t + 24 * H, 1500]);
  assert.ok(store.events(0, 100).some((e) => e.type === "daily.fullcard"));
  now.t += 24 * H;
  assert.equal(c.dailyTimer("p").fullCard.until, null, "the full-card bonus lasts 24 hours");
  assert.equal(c.punch("p").day, 1, "a finished card starts a new one");

  // The surprise bonus: a 1-in-4 roll, then the amount, both drawn on the server and logged.
  now.t += 24 * H;
  draws.push(2499, 1234);
  const lucky = c.punch("p");
  assert.deepEqual([lucky.surprise, lucky.total, lucky.surpriseRoll], [1234, 4000 + 1234, { roll: 2499, chanceBp: 2500, hit: true }]);
  now.t += 24 * H;
  draws.push(2500);
  assert.equal(c.punch("p").surprise, 0, "a roll of 2500 or more misses");
  const punches = store.events(0, 200).filter((e) => e.type === "daily.punch");
  assert.equal(punches.at(-2)!.data.surprise, 1234);
  assert.deepEqual(store.books().mismatched, []);
  assert.equal(store.books().byKind.daily, c.balance("p"));
});

test("Server Boosters get the booster bonus and double XP on each punch, and admins can change every amount", () => {
  const { casino: c } = casino();
  evenSeason(c, 0);
  c.enter(player("b", { booster: true }));
  c.setSettings(ADMIN, { punchDay1: 500, boosterBonus: 250, punchXp: 40 });
  const r = c.punch("b");
  assert.deepEqual([r.reward, r.boosterBonus, r.total, r.xp], [500, 250, 750, 80]);
  assert.throws(() => c.setSettings(ADMIN, { punchSurpriseMin: 5000 }), (e: CasinoError) => e.status === 400, "min above max");
  assert.throws(() => c.setSettings(ADMIN, { punchSurpriseChanceBp: 10_001 }), (e: CasinoError) => e.status === 400);
});

test("VIP levels pay a flat bonus on winnings as their own line, and drops still verify", () => {
  const { casino: c, store, now } = casino();
  c.enter(player("p"));
  c.punch("p"); // 100 XP
  assert.equal(c.lobby("p").me!.vip.level, "Bronze");
  // Admins move the thresholds together; out-of-order ones are refused as a whole.
  assert.throws(() => c.setSettings(ADMIN, { vipSilverXp: 5000 }), (e: CasinoError) => e.status === 400);
  assert.equal(c.settings().vipSilverXp, 1000, "nothing changed");
  c.setSettings(ADMIN, { vipSilverXp: 50, vipGoldXp: 80, vipPlatinumXp: 100 });
  assert.deepEqual(c.lobby("p").me!.vip, { level: "Platinum", bonusBp: 300, xp: 100, next: null });
  c.grant(ADMIN, "p", 1_000_000, "test");
  let bonuses = 0;
  const check = (bp: number, drops: number) => {
    for (let i = 0; i < drops; i++) {
      now.t += 200;
      const bet = c.playPlinkko("p", { amount: 1000, rows: 8, risk: "high" });
      const seed = store.seed(bet.seedId)!;
      const d = drop({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: bet.nonce }, { amount: 1000, rows: 8, risk: "high" }, bet.houseEdgeBp);
      assert.deepEqual([d.payout, d.multiplierBp], [bet.payout, bet.multiplierBp], "the bonus never changes the fair result");
      const expected = bet.payout > bet.amount ? Math.floor(((bet.payout - bet.amount) * bp) / BP) : 0;
      assert.equal(bet.bonus, expected);
      if (expected) {
        bonuses++;
        assert.deepEqual((bet.detail as { bonus: unknown }).bonus, { amount: expected, vip: "Platinum", vipBp: 300, fullCardBp: bp - 300 });
      }
    }
  };
  check(300, 200);
  // A full card adds +15 % on top.
  store.punch("p", now.t, 7, 0, now.t + 24 * H);
  check(1800, 200);
  assert.ok(bonuses > 20, `${bonuses} bonuses`);
  const events = store.events(0, 2000);
  const bonusEvents = events.filter((e) => e.type === "bet.bonus");
  assert.equal(bonusEvents.length, bonuses);
  const settled = events.filter((e) => e.type === "bet.settled" && (e.data.bonus as number) > 0).at(-1)!;
  assert.deepEqual([settled.data.bonusVip, settled.data.bonusVipBp, settled.data.bonusFullCardBp], ["Platinum", 300, 1500]);
  const books = store.books();
  assert.deepEqual(books.mismatched, []);
  assert.equal(books.byKind.bonus, store.takings(0)[0]!.bonus);
  // Bronze is 0 % by default: no bonus line at all.
  c.setSettings(ADMIN, { vipSilverXp: null, vipGoldXp: null, vipPlatinumXp: null });
  store.punch("p", now.t, 1, 0, now.t);
  check(0, 50);
});

test("seasons: players tied on the most chips share the win, whatever their XP", () => {
  const { casino: c, store, now } = casino({ t: Date.UTC(2026, 11, 12) });
  for (const id of ["p", "q", "r"]) c.enter(player(id));
  c.punch("q"); // q gets XP (and chips)...
  c.grant(ADMIN, "p", c.balance("q") - c.balance("p"), "tie"); // ...and p is brought level on chips
  assert.equal(c.balance("p"), c.balance("q"));
  now.t += H;
  const ended = c.endSeason(ADMIN);
  assert.deepEqual(ended.season.winners.map((w) => w.userId).sort(), ["p", "q"]);
  assert.equal(ended.season.winnerName, "Player p & Player q");
  assert.deepEqual(ended.standings.map((s) => [s.userId, s.place, s.winner]), [["p", 1, true], ["q", 1, true], ["r", 3, false]]);
  assert.deepEqual(store.standings(ended.season.id, 10).map((s) => [s.place, s.winner]), [[1, true], [1, true], [3, false]]);
  assert.deepEqual(c.lobby("r").lastSeason!.winners.map((w) => w.name), ["Player p", "Player q"]);
  const logged = store.events(0, 500).find((e) => e.type === "season.end")!.data;
  assert.equal((logged.winners as unknown[]).length, 2);
  assert.equal(logged.tied, true);
});

test("seasons: stopping one early saves the standings and the winner and pauses play; the next start resets all but XP", () => {
  const { casino: c, store, now } = casino({ t: Date.UTC(2026, 11, 12) });
  const test = c.season()!;
  assert.deepEqual([test.name, test.state, test.endsAt], ["Test Season", "active", Date.UTC(2026, 11, 31, 23, 59, 59)]);
  c.enter(player("p"));
  c.enter(player("q"));
  c.grant(ADMIN, "p", 5000, "test");
  c.grant(ADMIN, "stray", 70, "not a player");
  c.punch("p"); // +2,000 chips, +100 XP, day 1 of the card
  store.punch("p", now.t, 7, 0, now.t + 24 * H); // and a full-card bonus running
  now.t += 1000;
  c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" });
  const pBefore = c.balance("p");
  assert.throws(() => c.createSeason(ADMIN, { name: "Too soon", endsAt: now.t + 30 * 24 * H }), (e: CasinoError) => e.status === 409, "one season at a time");

  now.t += H;
  const ended = c.endSeason(ADMIN);
  assert.deepEqual([ended.season.winnerName, ended.season.winnerBalance, ended.season.endReason], ["Player p", pBefore, "admin"]);
  assert.deepEqual(ended.standings.map((s) => [s.rank, s.userId]), [[1, "p"], [2, "q"]]);
  assert.equal(c.season(), null);
  assert.throws(() => c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 409);
  assert.throws(() => c.punch("p"), (e: CasinoError) => e.status === 409);
  assert.throws(() => c.endSeason(ADMIN), (e: CasinoError) => e.status === 409);
  c.enter(player("r"));
  assert.equal(c.balance("r"), 0, "no starting chips between seasons");
  assert.equal(c.lobby("p").lastSeason!.winnerName, "Player p");
  assert.equal(c.bets("p", 50).length, 1, "between seasons, history shows the last season");

  now.t += H;
  assert.throws(() => c.createSeason(ADMIN, { name: "  ", endsAt: now.t + H }), (e: CasinoError) => e.status === 400);
  assert.throws(() => c.createSeason(ADMIN, { name: "Past", endsAt: now.t - 1 }), (e: CasinoError) => e.status === 400);
  const next = c.createSeason(ADMIN, { name: "January", endsAt: Date.UTC(2027, 0, 31), startingCredits: 1000 });
  assert.equal(next.state, "active");
  assert.deepEqual(["p", "q", "r", "stray"].map((id) => c.balance(id)), [1000, 1000, 1000, 0], "everyone starts even");
  const me = c.lobby("p").me!;
  assert.equal(me.vip.xp, 100, "XP carries over, and so does the VIP level");
  assert.deepEqual([me.daily.day, me.daily.ready, me.daily.fullCard.until], [0, true, null], "the punch card and the full-card bonus reset");
  assert.equal(c.bets("p", 50).length, 0, "history shows this season only");
  assert.equal(c.lobby("p").me!.dropsToday, 0);
  assert.deepEqual(me.gamesPlayed, ["plinkko"], "games tried carry over, for the lobby's Featured Game");
  assert.deepEqual(c.lobby("q").me!.gamesPlayed, []);
  c.enter(player("s"));
  assert.equal(c.balance("s"), 1000, "players who join mid-season get the starting chips");
  assert.equal(c.punch("p").day, 1);

  assert.deepEqual(c.seasons().past.map((s) => s.name), ["Test Season"]);
  assert.deepEqual(c.standings(test.id).standings.map((s) => s.userId), ["p", "q"]);
  assert.throws(() => c.standings(next.id), (e: CasinoError) => e.status === 404, "the running season has no final standings yet");
  assert.deepEqual(store.books().mismatched, []);
  const seasonEvents = store.events(0, 300).filter((e) => e.type.startsWith("season."));
  assert.deepEqual(seasonEvents.map((e) => e.type), ["season.start", "season.end", "season.create", "season.start"]);
  assert.deepEqual([seasonEvents[3]!.userId, seasonEvents[3]!.data.accountsReset], [ADMIN, 4]);
});

test("seasons end by themselves at their end time, and a scheduled one starts by itself with the reset", () => {
  const { casino: c, store, now } = casino({ t: Date.UTC(2026, 11, 30) });
  c.enter(player("p"));
  const endOfYear = Date.UTC(2026, 11, 31, 23, 59, 59);
  assert.throws(() => c.createSeason(ADMIN, { name: "Overlaps", startsAt: Date.UTC(2026, 11, 31), endsAt: Date.UTC(2027, 1, 1) }), (e: CasinoError) => e.status === 400);
  const jan = c.createSeason(ADMIN, { name: "January", startsAt: Date.UTC(2027, 0, 1), endsAt: Date.UTC(2027, 1, 1), startingCredits: 500 });
  assert.equal(jan.state, "scheduled");
  assert.throws(() => c.createSeason(ADMIN, { name: "Another", startsAt: Date.UTC(2027, 1, 1), endsAt: Date.UTC(2027, 2, 1) }), (e: CasinoError) => e.status === 409, "one waiting at a time");
  assert.equal(c.seasons().next!.name, "January");
  assert.equal(c.lobby("p").nextSeason!.startsAt, Date.UTC(2027, 0, 1));

  now.t = endOfYear - 1;
  c.tick();
  assert.equal(c.season()!.name, "Test Season", "still running one second before the end");
  now.t = endOfYear + 500;
  c.tick();
  assert.equal(c.season(), null, "ended at its end time");
  const test = c.seasons().past[0]!;
  assert.deepEqual([test.endedAt, test.endReason, test.winnerName], [endOfYear, "time", "Player p"]);
  assert.throws(() => c.playPlinkko("p", { amount: 1, rows: 8, risk: "low" }), (e: CasinoError) => e.status === 409, "paused until January starts");
  assert.equal(c.balance("p"), 20_000, "balances stay as they were until the reset");

  now.t = Date.UTC(2027, 0, 1) + 10;
  const lobby = c.lobby("p"); // anything that touches the casino moves seasons on
  assert.deepEqual([lobby.season!.name, lobby.me!.balance, lobby.nextSeason], ["January", 500, null]);
  assert.equal(c.seasons().current!.startedBy, null, "started by the schedule");

  // Changing the end of the running season, then stopping it on time.
  c.editSeason(ADMIN, jan.id, { name: "January 2027", endsAt: Date.UTC(2027, 1, 2) });
  now.t = Date.UTC(2027, 1, 1, 12);
  c.tick();
  assert.equal(c.season()!.name, "January 2027", "the new end time counts");
  now.t = Date.UTC(2027, 1, 2);
  c.tick();
  assert.equal(c.season(), null);
  assert.deepEqual(c.seasons().past.map((s) => [s.name, s.endReason]), [["January 2027", "time"], ["Test Season", "time"]]);

  // A waiting season can be started now, or cancelled.
  assert.throws(() => c.startNow(ADMIN), (e: CasinoError) => e.status === 404);
  c.createSeason(ADMIN, { name: "March", startsAt: Date.UTC(2027, 2, 1), endsAt: Date.UTC(2027, 3, 1) });
  c.cancelScheduled(ADMIN);
  assert.equal(c.seasons().next, null);
  c.createSeason(ADMIN, { name: "February", startsAt: Date.UTC(2027, 2, 1), endsAt: Date.UTC(2027, 3, 1), startingCredits: 700 });
  assert.equal(c.startNow(ADMIN).state, "active");
  assert.equal(c.balance("p"), 700);
  const types = store.events(0, 300).map((e) => e.type).filter((t) => t.startsWith("season."));
  assert.deepEqual(types, ["season.start", "season.create", "season.end", "season.start", "season.edit", "season.end", "season.create", "season.cancel", "season.create", "season.start"]);
});

test("season-end reminders: 7 days, 24 hours and 12 hours by default, each shown once per player", () => {
  const { casino: c, store, now } = casino({ t: Date.UTC(2027, 0, 1) });
  c.endSeason(ADMIN);
  const end = Date.UTC(2027, 1, 1);
  c.createSeason(ADMIN, { name: "January", endsAt: end });
  c.enter(player("p"));
  c.enter(player("q"));
  const at = (left: number) => (now.t = end - left);
  at(8 * 24 * H);
  assert.deepEqual(c.seasonNotice("p"), { banner: null, notice: null });
  assert.equal(c.lobby("p").reminder, null);
  at(7 * 24 * H);
  assert.equal(c.seasonNotice("p").notice!.hours, 168);
  assert.equal(c.seasonNotice("p").notice, null, "once");
  assert.equal(c.seasonNotice("p").banner!.hours, 168, "the banner stays up");
  assert.equal(c.lobby("p").reminder!.hours, 168);
  at(20 * H);
  assert.equal(c.seasonNotice("p").notice!.hours, 24);
  at(10 * H);
  assert.equal(c.seasonNotice("q").notice!.hours, 12, "someone who missed the earlier ones gets only the nearest");
  assert.equal(c.seasonNotice("q").notice, null);
  assert.equal(c.seasonNotice("p").notice!.hours, 12);
  assert.equal(c.seasonNotice("stranger").notice, null, "only casino players");

  c.setReminderHours(ADMIN, [2, 48]);
  assert.deepEqual(c.reminderHours(), [48, 2]);
  assert.throws(() => c.setReminderHours(ADMIN, [0]), (e: CasinoError) => e.status === 400);
  at(H);
  assert.equal(c.seasonNotice("p").notice!.hours, 2);
  c.setReminderHours(ADMIN, null);
  assert.deepEqual(c.reminderHours(), [168, 24, 12]);
  now.t = end;
  assert.equal(c.seasonNotice("p").banner, null, "the season has ended");
  const reminders = store.events(0, 300).filter((e) => e.type === "season.reminder");
  assert.deepEqual(reminders.map((e) => [e.userId, e.data.hours]), [["p", 168], ["p", 24], ["q", 12], ["p", 12], ["p", 2]]);
  assert.deepEqual(reminders[2]!.data.covers, [168, 24, 12]);
});

test("the casino theme is picked by admins, for everyone", () => {
  const { casino: c, store } = casino();
  c.enter(player("p"));
  assert.equal(c.lobby("p").theme, "classic");
  c.setTheme(ADMIN, "christmas");
  assert.equal(c.lobby("p").theme, "christmas");
  assert.throws(() => c.setTheme(ADMIN, "halloween"), (e: CasinoError) => e.status === 400);
  assert.deepEqual(store.events(0, 100).find((e) => e.type === "theme.change")!.data, { before: "classic", after: "christmas" });
});

test("the max payout caps a drop when set, and is off by default", () => {
  const { casino: c, store, now } = casino();
  c.grant(ADMIN, "p", 1_000_000, "test");
  c.setSetting(ADMIN, "maxPayout", 150);
  let capped = 0;
  for (let i = 0; i < 300; i++) {
    now.t += 200;
    const bet = c.playPlinkko("p", { amount: 100, rows: 8, risk: "high" });
    assert.ok(bet.payout <= 150);
    if ((bet.detail as { cappedAt?: number }).cappedAt) capped++;
  }
  assert.ok(capped > 0, "some drops hit the cap");
  assert.deepEqual(store.books().mismatched, []);
  assert.equal(c.settings().maxPayout, 150);
  c.setSetting(ADMIN, "maxPayout", null);
  assert.equal(c.settings().maxPayout, 0);
});

test("visits count once per player per half hour, and the lobby lists winners and who's online", () => {
  const { casino: c, now } = casino();
  c.enter(player("p"));
  c.enter(player("p"));
  c.enter(player("q"));
  assert.equal(c.lobby("p").visits, 2);
  now.t += 31 * 60_000;
  c.enter(player("p"));
  const l = c.lobby("p");
  assert.equal(l.visits, 3);
  assert.equal(l.online.count, 1, "q hasn't been seen for 31 minutes");
});

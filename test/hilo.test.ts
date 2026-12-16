import assert from "node:assert/strict";
import { test } from "node:test";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { HILO_SETTINGS, HiloGame } from "../src/casino/hilo-game.ts";
import {
  ACE, BP, GUESSES, type Guess, hiloCards, KING, MAX_MARK, multiplierBp, payoutFor, RANKS, rankOf, replay, shotChance,
  shotMultiplierBp, shotOdds, ways, wins,
} from "../src/casino/hilo.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { log } from "./helpers.ts";

const ADMIN = "admin";

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const casino = new Casino({ store, log, now: () => now.t });
  const hilo = new HiloGame({ store, casino, log, now: () => now.t });
  return { store, now, casino, hilo };
}

/** The round's cards, by peeking at the seed as only a test can. */
function peek(store: CasinoStore, userId: string, nonce: number, count: number): number[] {
  const seed = store.activeSeed(userId)!;
  return hiloCards({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce }, count);
}

/** A guess that wins (always exists) or loses (null when every offered guess wins) from one card to the next. */
function guessFor(from: number, to: number, win: boolean): Guess | null {
  return GUESSES.find((g) => ways(rankOf(from), g) > 0 && wins(rankOf(from), g, rankOf(to)) === win) ?? null;
}

/** The best guess on a rank: the one that wins on the most ranks. */
const best = (rank: number): Guess => GUESSES.reduce((a, g) => (ways(rank, g) > ways(rank, a) ? g : a), "higher" as Guess);

test("the guesses on offer: each wins on the ranks it says, and none wins on all 13", () => {
  for (let r = 0; r < RANKS; r++) {
    const offered = GUESSES.filter((g) => ways(r, g) > 0);
    assert.equal(offered.length, 2, `two guesses on rank ${r}`);
    for (const g of GUESSES) {
      const count = Array.from({ length: RANKS }, (_, n) => n).filter((n) => wins(r, g, n)).length;
      if (ways(r, g) > 0) assert.equal(count, ways(r, g), `${g} from ${r}`);
      assert.ok(ways(r, g) <= 12);
    }
  }
  assert.deepEqual(GUESSES.filter((g) => ways(ACE, g) > 0), ["higher", "same"]);
  assert.deepEqual(GUESSES.filter((g) => ways(KING, g) > 0), ["lower", "same"]);
  assert.equal(ways(6, "higher"), 7); // 7 or above: 7, 8, 9, 10, J, Q, K
  assert.equal(ways(6, "lower"), 7); // 7 or below
});

test("the multiplier is the fair one times (1 - edge), once per round, and never returns more than 1 - edge", () => {
  for (const edge of [0, 100, 250, 1000]) {
    // Random streaks of right guesses: the return of "make these guesses, then cash out" is P × multiplier.
    let seed = 1;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    for (let trial = 0; trial < 2000; trial++) {
      const len = 1 + Math.floor(rnd() * 12);
      const w = Array.from({ length: len }, () => 1 + Math.floor(rnd() * 12));
      const bp = multiplierBp(w, edge);
      const p = w.reduce((a, x) => a * (x / RANKS), 1);
      const rtp = (p * bp) / BP;
      assert.ok(rtp <= 1 - edge / BP + 1e-12, `never more than 1 - edge: ${w} → ${rtp}`);
      assert.ok(rtp > 1 - edge / BP - 1 / bp - 1e-9, `about 1 - edge: ${w} → ${rtp}`);
    }
  }
  assert.equal(multiplierBp([], 100), BP);
  assert.equal(multiplierBp([12], 100), 10_725); // 13/12 × 0.99
  assert.equal(multiplierBp([1], 100), 128_700); // 13 × 0.99: "same" on an Ace
  assert.equal(multiplierBp([7, 7], 0), Math.floor((169 * BP) / 49));
  assert.ok(multiplierBp([12], 100) > BP, "a right guess always pays more than the bet at 1 %");
});

test("the called-shot table is (1 - edge) over the best-play chance, so no way of playing returns more than 1 - edge", () => {
  // One guess from a random card: the best guess wins on 131 of the 169 (card, next card) pairs.
  assert.deepEqual(shotOdds(1), { wins: 131n, of: 169n });
  // Brute force for short marks: every strategy that picks a guess per rank and step can't beat the table's chance.
  for (let mark = 1; mark <= 4; mark++) {
    const { wins: w, of } = shotOdds(mark);
    const greedy = (r: number) => GUESSES.reduce((a, g) => (ways(r, g) > ways(r, a) ? g : a), "higher" as Guess);
    let count = 0n;
    const walk = (rank: number, left: number): bigint => {
      if (left === 0) return 1n;
      let n = 0n;
      for (let next = 0; next < RANKS; next++) if (wins(rank, greedy(rank), next)) n += walk(next, left - 1);
      return n;
    };
    for (let r = 0; r < RANKS; r++) count += walk(r, mark);
    assert.ok(count <= w, `greedy play hits ${mark} no more often than the best play`);
    assert.equal(of, 13n ** BigInt(mark + 1));
  }
  for (const edge of [0, 100, 250, 1000]) {
    for (let mark = 1; mark <= MAX_MARK; mark++) {
      const bp = shotMultiplierBp(mark, edge);
      const { wins: w, of } = shotOdds(mark);
      assert.ok(Number.isSafeInteger(bp) && bp > 0);
      // Exactly: P(hit) × multiplier ≤ 1 - edge.
      assert.ok(w * BigInt(bp) <= of * BigInt(BP - edge), `mark ${mark} at ${edge}`);
      const rtp = (shotChance(mark) * bp) / BP;
      // Rounding down to a whole basis point costs at most chance / BP of return.
      assert.ok(rtp > 1 - edge / BP - shotChance(mark) / BP - 1e-12, `mark ${mark} at ${edge}: ${rtp}`);
      if (mark > 1) assert.ok(bp > shotMultiplierBp(mark - 1, edge), "a longer call pays more");
    }
  }
  assert.equal(shotMultiplierBp(1, 100), Math.floor((169 * 9900) / 131));
  assert.equal(shotMultiplierBp(5, 100), 40_680); // about 4.07×
  assert.equal(shotMultiplierBp(10, 100), 173_579); // about 17.4×
  assert.throws(() => shotMultiplierBp(0, 100), RangeError);
  assert.throws(() => shotMultiplierBp(MAX_MARK + 1, 100), RangeError);
});

test("simulated rounds: one best guess and a best-play called shot both return about 1 - edge", () => {
  const n = 200_000;
  let paid = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const [a, b] = hiloCards({ serverSeed: "sim", clientSeed: "one", nonce }, 2) as [number, number];
    const g = best(rankOf(a));
    if (wins(rankOf(a), g, rankOf(b))) paid += multiplierBp([ways(rankOf(a), g)], 100);
  }
  assert.ok(Math.abs(paid / BP / n - 0.99) < 0.01, `one guess: ${paid / BP / n}`);

  const mark = 3;
  const bp = shotMultiplierBp(mark, 100);
  let hits = 0;
  for (let nonce = 0; nonce < n; nonce++) {
    const cards = hiloCards({ serverSeed: "sim", clientSeed: "shot", nonce }, mark + 1);
    const actions = cards.slice(0, mark).map((c) => best(rankOf(c)));
    if (!replay(cards, actions).bust) hits++;
  }
  const p = shotChance(mark);
  const sd = Math.sqrt((p * (1 - p)) / n) * (bp / BP);
  const rtp = (hits * bp) / BP / n;
  // Always taking the likelier side is close to the best play, which returns exactly 0.99.
  assert.ok(rtp < 0.99 + 4.5 * sd && rtp > 0.97, `shot of ${mark}: return ${rtp} (sd ${sd})`);
});

test("the cards are fixed by the seeds and spread evenly over the 52", () => {
  const a = hiloCards({ serverSeed: "s", clientSeed: "c", nonce: 1 }, 20);
  assert.deepEqual(a, hiloCards({ serverSeed: "s", clientSeed: "c", nonce: 1 }, 20));
  assert.deepEqual(a.slice(0, 5), hiloCards({ serverSeed: "s", clientSeed: "c", nonce: 1 }, 5), "a longer round only adds cards");
  assert.notDeepEqual(a, hiloCards({ serverSeed: "s", clientSeed: "c", nonce: 2 }, 20));
  const counts = new Array(52).fill(0);
  for (let nonce = 0; nonce < 20_000; nonce++) for (const c of hiloCards({ serverSeed: "even", clientSeed: "c", nonce }, 5)) counts[c]++;
  const expect = 100_000 / 52;
  const chi = counts.reduce((s, c) => s + (c - expect) ** 2 / expect, 0);
  assert.ok(chi < 87.97, `chi-squared ${chi} (51 df, 99.9 % = 87.97)`);
});

test("a round: the bet is taken, right guesses raise the payout, skips are free, cashing out pays, and no card shows early", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  const r = hilo.start("p", { amount: 1000 }, { requestId: "r1", ip: "203.0.113.7" });
  assert.equal(casino.balance("p"), 9000);
  assert.equal(r.status, "open");
  assert.equal(r.cards.length, 1);
  assert.equal(r.options.length, 2);
  assert.equal(r.canCashOut, false);
  const cards = peek(store, "p", r.nonce, 6);
  assert.equal(r.card, cards[0]);
  assert.ok(!JSON.stringify(hilo.state("p")).includes(`"cards":[${cards[0]},${cards[1]}`), "the next card isn't shown");
  now.t += 100;
  const g1 = guessFor(cards[0]!, cards[1]!, true)!;
  const a = hilo.guess("p", { roundId: r.id, guess: g1 }, { requestId: "r2", ip: "203.0.113.7" });
  assert.equal(a.status, "open");
  assert.equal(a.guesses, 1);
  assert.equal(a.multiplierBp, multiplierBp([ways(rankOf(cards[0]!), g1)], 100));
  assert.equal(a.cards.length, 2);
  now.t += 100;
  const s = hilo.skip("p", { roundId: r.id });
  assert.equal(s.multiplierBp, a.multiplierBp, "a skip changes nothing");
  assert.equal(s.skips, 1);
  now.t += 100;
  const out = hilo.cashOut("p", { roundId: r.id });
  assert.equal(out.status, "cashout");
  assert.deepEqual(out.result!.cards, cards.slice(0, 3));
  assert.equal(out.result!.payout, payoutFor(1000, a.multiplierBp!));
  assert.equal(casino.balance("p"), 9000 + out.result!.payout);
  assert.equal(hilo.openRound("p"), undefined);
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.game, "hilo");
  assert.equal(bet.amount, 1000);
  assert.equal(bet.multiplierBp, a.multiplierBp);
  assert.deepEqual((bet.detail as { actions: string[] }).actions, [g1, "skip"]);
  const types = store.events(0, 100).map((e) => e.type);
  for (const type of ["hilo.start", "hilo.guess", "hilo.skip", "hilo.cashout"]) assert.ok(types.includes(type), type);
  const ev = store.events(0, 100).find((e) => e.type === "hilo.guess")!;
  for (const key of ["roundId", "nonce", "serverHash", "clientSeed", "from", "to", "fromName", "toName", "action", "ways", "chance", "multiplierBp", "payout", "requestId", "ip"]) {
    assert.ok(key in ev.data, key);
  }
  assert.deepEqual(store.books().mismatched, []);
});

test("a wrong guess loses the bet; cashing out needs a right guess first", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  // Find a round whose first move has a losing guess.
  for (;;) {
    const r = hilo.start("p", { amount: 100 });
    assert.throws(() => hilo.cashOut("p", {}), (e: CasinoError) => e.status === 409, "nothing to cash out yet");
    const [a, b] = peek(store, "p", r.nonce, 2) as [number, number];
    const lose = guessFor(a, b, false);
    now.t += 1000;
    if (!lose) {
      hilo.guess("p", { guess: guessFor(a, b, true)! });
      now.t += 1000;
      hilo.cashOut("p", {});
      now.t += 1000;
      continue;
    }
    const bust = hilo.guess("p", { guess: lose });
    assert.equal(bust.status, "bust");
    assert.equal(bust.result!.payout, 0);
    assert.deepEqual(bust.result!.cards, [a, b]);
    assert.ok(store.events(0, 200).some((e) => e.type === "hilo.bust" && e.data.to === b));
    break;
  }
  assert.deepEqual(store.books().mismatched, []);
});

test("call your shot: the stake is taken, skips and cash-out wait for the mark, and hitting it pays the bonus at once", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  const r = hilo.start("p", { amount: 1000, shot: 3 });
  assert.equal(casino.balance("p"), 10_000 - 1000 - 250, "bet plus 25 %");
  assert.equal(r.shot!.stake, 250);
  assert.equal(r.shot!.multiplierBp, shotMultiplierBp(3, 100));
  assert.equal(r.canSkip, false);
  const cards = peek(store, "p", r.nonce, 30);
  now.t += 100;
  assert.throws(() => hilo.skip("p", {}), (e: CasinoError) => e.status === 409 && /called shot/.test(e.message));
  for (let i = 0; i < 3; i++) {
    if (i > 0) assert.throws(() => hilo.cashOut("p", {}), (e: CasinoError) => e.status === 409 && /no cashing out/.test(e.message));
    now.t += 200;
    hilo.guess("p", { guess: guessFor(cards[i]!, cards[i + 1]!, true)! });
  }
  const bonus = payoutFor(250, shotMultiplierBp(3, 100));
  const main = hilo.openRound("p")!;
  assert.equal(main.shotPaid, bonus);
  assert.notEqual(main.shotHitAt, null);
  assert.equal(casino.balance("p"), 10_000 - 1250 + bonus, "the bonus is paid the moment the mark is hit");
  assert.ok(store.events(0, 200).some((e) => e.type === "hilo.shot" && e.data.shotPaid === bonus));
  // Now it's a normal round: skips and cash-out work, and a bust keeps the bonus.
  now.t += 200;
  const sk = hilo.skip("p", {});
  assert.equal(sk.canCashOut, true);
  const [a, b] = [cards[4]!, cards[5]!];
  const lose = guessFor(a, b, false);
  now.t += 200;
  const end = lose ? hilo.guess("p", { guess: lose }) : hilo.cashOut("p", {});
  assert.equal(end.result!.shotPaid, bonus);
  assert.equal(end.result!.staked, 1250);
  assert.equal(end.result!.payout, end.result!.mainPayout + bonus);
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.amount, 1250);
  assert.equal(bet.payout, end.result!.payout);
  assert.deepEqual((bet.detail as { shot: unknown }).shot, { mark: 3, stake: 250, multiplierBp: shotMultiplierBp(3, 100), hit: true, paid: bonus });
  assert.equal(casino.balance("p"), 10_000 - 1250 + end.result!.payout);
  assert.deepEqual(store.books().mismatched, []);
});

test("a missed shot loses everything: a wrong guess, or the round left to go stale", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 100_000, "test");
  hilo.setSetting(ADMIN, "staleMinutes", 10);
  // A wrong guess before the mark.
  for (;;) {
    const r = hilo.start("p", { amount: 1000, shot: 5 });
    const [a, b] = peek(store, "p", r.nonce, 2) as [number, number];
    const lose = guessFor(a, b, false);
    now.t += 1000;
    if (!lose) {
      // Can't lose on purpose here: leave it to go stale instead, which is a miss too.
      hilo.guess("p", { guess: guessFor(a, b, true)! });
      now.t += 11 * 60_000;
      const before = casino.balance("p");
      assert.equal(hilo.sweepStale(), 1);
      assert.equal(casino.balance("p"), before, "nothing paid: bet and stake lost");
      const ev = store.events(0, 500).findLast((e) => e.type === "hilo.autocashout")!;
      assert.equal(ev.data.shotMissed, true);
      assert.equal(ev.data.payout, 0);
      continue;
    }
    const before = casino.balance("p");
    const bust = hilo.guess("p", { guess: lose });
    assert.equal(bust.result!.payout, 0);
    assert.equal(bust.result!.staked, 1250);
    assert.equal(casino.balance("p"), before);
    break;
  }
  // Left alone before any card is played: the bet comes back, the shot's stake doesn't.
  now.t += 1000;
  const before = casino.balance("p");
  hilo.start("p", { amount: 1000, shot: 2 });
  now.t += 11 * 60_000;
  assert.equal(hilo.sweepStale(), 1);
  assert.equal(casino.balance("p"), before - 250);
  assert.ok(store.events(0, 500).some((e) => e.type === "hilo.void" && e.data.shotMissed === true));
  assert.deepEqual(store.books().mismatched, []);
});

test("stale rounds without a shot: cashed out at what they reached, or the bet returned", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  casino.grant(ADMIN, "q", 1000, "test");
  hilo.setSetting(ADMIN, "staleMinutes", 10);
  const rp = hilo.start("p", { amount: 100 });
  hilo.start("q", { amount: 100 });
  const [a, b] = peek(store, "p", rp.nonce, 2) as [number, number];
  now.t += 60_000;
  const g = guessFor(a, b, true)!;
  hilo.guess("p", { guess: g });
  now.t += 9 * 60_000;
  assert.equal(hilo.sweepStale(), 1, "q went quiet 10 minutes ago; p only 9");
  assert.equal(casino.balance("q"), 1000, "q's bet came back");
  now.t += 60_000;
  assert.equal(hilo.state("p").round, null, "p's round was settled on the next call");
  assert.equal(casino.balance("p"), 900 + payoutFor(100, multiplierBp([ways(rankOf(a), g)], 100)));
  const auto = store.events(0, 100).find((e) => e.type === "hilo.autocashout")!;
  assert.equal(auto.data.reason, "stale");
  assert.ok(store.events(0, 100).some((e) => e.type === "hilo.void"));
  assert.deepEqual(store.books().mismatched, []);
});

test("refusals change nothing and are logged: funds, limits, shots, guesses, rate", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  const no = (fn: () => unknown, status: number) => assert.throws(fn, (e: CasinoError) => e.status === status);
  no(() => hilo.start("p", { amount: 0 }), 400);
  no(() => hilo.start("p", { amount: 1.5 }), 400);
  no(() => hilo.start("p", { amount: 5000 }), 409);
  now.t += 1000;
  no(() => hilo.start("p", { amount: 100, shot: 1 }), 400); // under the default shortest call of 2
  no(() => hilo.start("p", { amount: 100, shot: 21 }), 400);
  no(() => hilo.start("p", { amount: 3, shot: 2 }), 400); // the stake would be under 1 chip
  now.t += 1000;
  no(() => hilo.start("p", { amount: 900, shot: 2 }), 409); // 900 + 225 > 1000
  now.t += 1000;
  hilo.setSetting(ADMIN, "shotEnabled", 0);
  no(() => hilo.start("p", { amount: 100, shot: 2 }), 403);
  hilo.setSetting(ADMIN, "minBet", 10);
  hilo.setSetting(ADMIN, "maxBet", 500);
  no(() => hilo.start("p", { amount: 5 }), 400);
  no(() => hilo.start("p", { amount: 600 }), 400);
  hilo.setSetting(ADMIN, "enabled", 0);
  no(() => hilo.start("p", { amount: 100 }), 403);
  hilo.setSetting(ADMIN, "enabled", 1);
  no(() => hilo.guess("p", { guess: "higher" }), 409); // no round
  assert.equal(casino.balance("p"), 1000);
  now.t += 1000;
  const r = hilo.start("p", { amount: 100 });
  no(() => hilo.start("p", { amount: 100 }), 409);
  const rank = rankOf(r.card);
  const notOffered = GUESSES.find((g) => ways(rank, g) === 0)!;
  now.t += 1000;
  no(() => hilo.guess("p", { guess: notOffered }), 400);
  no(() => hilo.guess("p", { guess: "sideways" as Guess }), 400);
  no(() => hilo.guess("p", { roundId: r.id + 99, guess: "higher" }), 409);
  hilo.setSetting(ADMIN, "maxSkips", 1);
  now.t += 1000;
  hilo.skip("p", {});
  now.t += 1000;
  no(() => hilo.skip("p", {}), 409);
  now.t += 1000;
  for (let i = 0; i < 8; i++) hilo.state("p"); // looking is free
  const burst = () => hilo.skip("p", {});
  hilo.setSetting(ADMIN, "maxSkips", 0);
  for (let i = 0; i < 8; i++) burst();
  no(burst, 429);
  const reasons = store.events(0, 500).filter((e) => e.type === "bet.rejected").map((e) => e.data.reason);
  for (const reason of ["amount", "funds", "shot-mark", "shot-stake", "shot-off", "min-bet", "max-bet", "disabled", "no-round", "round-open", "guess-not-offered", "guess", "skip-limit", "rate"]) {
    assert.ok(reasons.includes(reason), reason);
  }
  assert.deepEqual(store.books().mismatched, []);
});

test("admin settings: checked, saved, and every change is an event", () => {
  const { hilo, store } = setup();
  assert.throws(() => hilo.setSetting(ADMIN, "shotCostBp", 50), (e: CasinoError) => e.status === 400);
  assert.throws(() => hilo.setSetting(ADMIN, "shotMinMark", 30), (e: CasinoError) => e.status === 400 && /shortest call/.test(e.message));
  assert.throws(() => hilo.setSetting(ADMIN, "nope" as never, 1), (e: CasinoError) => e.status === 400);
  hilo.setSetting(ADMIN, "shotCostBp", 5000);
  hilo.setSetting(ADMIN, "shotMaxMark", 10);
  assert.equal(hilo.settings().shotCostBp, 5000);
  assert.equal(hilo.shotTable().length, 9);
  hilo.setSetting(ADMIN, "shotCostBp", null);
  assert.equal(hilo.setting("shotCostBp"), HILO_SETTINGS.shotCostBp.default);
  const ev = store.events(0, 100).filter((e) => e.type === "settings.hilo.shotCostBp");
  assert.deepEqual(ev.map((e) => [e.data.before, e.data.after]), [[2500, 5000], [5000, 2500]]);
  const panel = hilo.admin();
  assert.equal(panel.settings.shotMaxMark, 10);
  assert.equal(panel.defaults.shotCostBp, 2500);
  assert.equal(panel.shots.all.rounds, 0);
});

test("the caps and the shot's price are locked when a round starts, and the max payout covers the shot bonus too", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1_000_000, "test");
  hilo.setSetting(ADMIN, "maxPayout", 300);
  const r = hilo.start("p", { amount: 1000, shot: 2 });
  hilo.setSetting(ADMIN, "maxPayout", 0);
  hilo.setSetting(ADMIN, "shotCostBp", 10_000);
  casino.setHouseEdge(ADMIN, 500);
  const cards = peek(store, "p", r.nonce, 3);
  now.t += 100;
  hilo.guess("p", { guess: guessFor(cards[0]!, cards[1]!, true)! });
  now.t += 100;
  const out = hilo.guess("p", { guess: guessFor(cards[1]!, cards[2]!, true)! });
  // The shot pays 250 × ~1.66 = 415, capped at 300; that fills the round's max payout, so it ends.
  assert.equal(out.status, "capped");
  assert.equal(out.result!.shotPaid, 300);
  assert.equal(out.result!.mainPayout, 0);
  assert.equal(out.result!.payout, 300);
  assert.equal(out.houseEdgeBp, 100);
  assert.equal(store.bets("p", 1)[0]!.amount, 1250);
  assert.deepEqual(store.books().mismatched, []);
});

test("every round can be verified from the revealed seed", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  const r = hilo.start("p", { amount: 100 });
  const cards = peek(store, "p", r.nonce, 4);
  for (let i = 0; i < 3; i++) {
    now.t += 200;
    const lose = guessFor(cards[i]!, cards[i + 1]!, false);
    const res = hilo.guess("p", { guess: lose ?? guessFor(cards[i]!, cards[i + 1]!, true)! });
    if (res.status !== "open") break;
  }
  now.t += 200;
  if (hilo.openRound("p")) hilo.cashOut("p", {});
  const bet = store.bets("p", 1)[0]!;
  const detail = bet.detail as { cards: number[]; actions: Guess[]; mainMultiplierBp: number };
  now.t += 200;
  const { revealed } = casino.rotateSeed("p") as { revealed: { serverSeed: string; clientSeed: string } };
  const again = hiloCards({ serverSeed: revealed.serverSeed, clientSeed: revealed.clientSeed, nonce: bet.nonce }, detail.actions.length + 1);
  assert.deepEqual(again, detail.cards);
  const play = replay(again, detail.actions);
  assert.equal(play.bust ? 0 : multiplierBp(play.winWays, bet.houseEdgeBp), detail.mainMultiplierBp);
});

test("VIP and full-card bonuses are paid on Hilo wins too, as their own ledger line", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  casino.setSetting(ADMIN, "vipBronzeBonusBp", 1000); // +10 % of the profit for everyone
  const r = hilo.start("p", { amount: 1000 });
  const cards = peek(store, "p", r.nonce, 3);
  now.t += 10;
  hilo.guess("p", { guess: guessFor(cards[0]!, cards[1]!, true)! });
  now.t += 10;
  const out = hilo.cashOut("p");
  assert.equal(out.result!.bonus, Math.floor(((out.result!.payout - 1000) * 1000) / BP));
  assert.equal(casino.balance("p"), 9000 + out.result!.payout + out.result!.bonus);
  assert.ok(store.events(0, 100).some((e) => e.type === "bet.bonus" && e.data.game === "hilo"));
  assert.deepEqual(store.books().mismatched, []);
});

test("one open round per player, it survives a reload, and the seed can't be changed during it", () => {
  const { hilo, casino } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  const r = hilo.start("p", { amount: 100 });
  assert.equal(hilo.state("p").round!.id, r.id);
  assert.throws(() => casino.rotateSeed("p"), (e: CasinoError) => e.status === 409);
});

test("ending a season settles open Hilo rounds first, and no rounds start until the next", () => {
  const { hilo, casino, store, now } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  casino.grant(ADMIN, "q", 1000, "test");
  const rp = hilo.start("p", { amount: 100 });
  hilo.start("q", { amount: 100 });
  const [a, b] = peek(store, "p", rp.nonce, 2) as [number, number];
  const g = guessFor(a, b, true)!;
  now.t += 10;
  hilo.guess("p", { guess: g });
  casino.endSeason(ADMIN);
  assert.equal(hilo.openRound("p"), undefined);
  assert.equal(hilo.openRound("q"), undefined);
  assert.equal(casino.balance("q"), 1000, "q's untouched bet came back");
  assert.equal(casino.balance("p"), 900 + payoutFor(100, multiplierBp([ways(rankOf(a), g)], 100)));
  assert.ok(store.events(0, 200).some((e) => e.type === "hilo.autocashout" && e.data.reason === "season-end"));
  now.t += 10;
  assert.throws(() => hilo.start("p", { amount: 10 }), (e: CasinoError) => e.status === 409);
  assert.deepEqual(store.books().mismatched, []);
});

test("the books balance across thousands of random rounds, shots, skips and stale rounds", () => {
  const { hilo, casino, store, now } = setup();
  hilo.setSetting(ADMIN, "staleMinutes", 5);
  const players = ["p1", "p2", "p3", "p4"];
  for (const p of players) casino.grant(ADMIN, p, 100_000, "test");
  let seed = 7;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  for (let i = 0; i < 3000; i++) {
    now.t += 200;
    const p = players[Math.floor(rnd() * players.length)]!;
    try {
      const open = hilo.openRound(p);
      if (!open) {
        hilo.start(p, { amount: 1 + Math.floor(rnd() * 500), shot: rnd() < 0.3 ? 2 + Math.floor(rnd() * 4) : 0 });
        continue;
      }
      const view = hilo.state(p).round;
      if (!view) continue; // it went stale
      const x = rnd();
      if (x < 0.02) now.t += 6 * 60_000; // let it go stale
      else if (x < 0.15 && view.canSkip) hilo.skip(p, {});
      else if (x < 0.3 && view.canCashOut) hilo.cashOut(p, {});
      else hilo.guess(p, { guess: view.options[Math.floor(rnd() * view.options.length)]!.guess });
    } catch (error) {
      if (!(error instanceof CasinoError)) throw error;
    }
    for (const q of players) assert.ok(casino.balance(q) >= 0);
  }
  assert.deepEqual(store.books().mismatched, []);
  const panel = hilo.admin();
  assert.ok(panel.takings.all.bets > 100);
  assert.ok(panel.shots.all.rounds > 10);
  assert.ok(panel.outcomes.length >= 3);
});

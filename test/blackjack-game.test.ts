import assert from "node:assert/strict";
import { test } from "node:test";
import { BlackjackGame, BLACKJACK_SETTINGS } from "../src/casino/blackjack-game.ts";
import type { Deck } from "../src/casino/blackjack.ts";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { BP } from "../src/casino/plinkko.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { log } from "./helpers.ts";

const ADMIN = "admin";

/** A card for tests: rank 0 = A, 1 = 2, …, 9 = 10, 10 = J, 11 = Q, 12 = K; suit 0 ♠, 1 ♥, 2 ♦, 3 ♣. */
const c = (rank: number, suit = 0) => suit * 13 + rank;
/** A deck that deals exactly these cards in order, and fails the test if more are drawn. */
const fixed = (cards: number[]): Deck => (i) => {
  const x = cards[i];
  if (x === undefined) throw new Error(`deck ran out at card ${i}`);
  return x;
};
/** Player 19, dealer 16, who draws a ten and busts: standing wins 1:1. */
const W = [c(9), c(9, 1), c(8), c(5), c(9, 2)];

function setup(now = { t: 1_000_000 }) {
  const store = new CasinoStore(":memory:");
  const casino = new Casino({ store, log, now: () => now.t });
  // The game reads the deck again on every action: set deck.cards before a start, and leave it while that round is open.
  const deck = { cards: [] as number[] };
  const blackjack = new BlackjackGame({ store, casino, log, now: () => now.t, deckFor: () => fixed(deck.cards) });
  return { store, now, casino, blackjack, deck };
}

const status = (n: number) => (e: unknown) => e instanceof CasinoError && e.status === n;
const detail = (store: CasinoStore) => store.bets("p", 1)[0]!.detail as Record<string, unknown>;
const hasEvent = (store: CasinoStore, type: string, data: Record<string, unknown> = {}) =>
  store.events(0, 1000).some((e) => e.type === type && Object.entries(data).every(([k, v]) => e.data[k] === v));

test("a round: the bet is taken, the hole card stays hidden, standing settles it", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = [c(9), c(9, 1), c(8), c(5), c(4)];
  const v = blackjack.start("p", { amount: 100 });
  assert.equal(v.balance, 900);
  assert.equal(v.phase, "player");
  assert.equal(v.dealer.length, 1, "the hole card isn't sent");
  assert.deepEqual(v.actions, ["hit", "stand", "double"]);
  assert.equal(blackjack.state("p").round!.id, v.id, "a reload brings the round back");
  assert.throws(() => casino.rotateSeed("p"), status(409));
  now.t += 1000;
  const end = blackjack.act("p", { roundId: v.id, action: "stand" });
  assert.equal(end.result!.outcome, "done");
  assert.deepEqual(end.result!.hands, [{ result: "lose", payout: 0 }]);
  assert.equal(end.dealer.length, 3);
  assert.equal(casino.balance("p"), 900);
  const bet = store.bets("p", 1)[0]!;
  assert.equal(bet.game, "blackjack");
  assert.equal(bet.amount, 100);
  assert.equal(bet.payout, 0);
  assert.equal(bet.houseEdgeBp, 0);
  assert.deepEqual(detail(store).cards, deck.cards);
  assert.deepEqual(store.books().mismatched, []);
});

test("a blackjack is paid when dealt", () => {
  const { blackjack, casino, store, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = [c(0), c(8), c(12), c(6)];
  const v = blackjack.start("p", { amount: 100 });
  assert.equal(v.result!.hands[0]!.result, "blackjack");
  assert.equal(v.result!.payout, 250);
  assert.equal(casino.balance("p"), 1150);
  assert.equal(blackjack.openRound("p"), undefined);
  assert.deepEqual(store.books().mismatched, []);
});

test("split, double and insurance take more chips", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = [c(7), c(9), c(7), c(6), c(2), c(1), c(9), c(4)];
  blackjack.start("p", { amount: 100 });
  now.t += 1000;
  assert.equal(blackjack.act("p", { action: "split" }).balance, 800);
  now.t += 1000;
  assert.equal(blackjack.act("p", { action: "double" }).balance, 700);
  now.t += 1000;
  const end = blackjack.act("p", { action: "stand" });
  assert.equal(end.result!.payout, 200);
  assert.equal(casino.balance("p"), 900);
  let bet = store.bets("p", 1)[0]!;
  assert.equal(bet.amount, 300);
  assert.equal(bet.payout, 200);
  assert.equal(bet.multiplierBp, 6666);

  deck.cards = [c(9), c(0), c(9), c(12)];
  now.t += 1000;
  blackjack.start("p", { amount: 100 });
  now.t += 1000;
  assert.equal(blackjack.act("p", { action: "insure" }).result!.payout, 150);
  bet = store.bets("p", 1)[0]!;
  assert.equal(bet.amount, 150);
  assert.deepEqual(store.books().mismatched, []);
});

test("not enough chips refuses and changes nothing", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 150, "test");
  deck.cards = [c(7), c(9), c(7), c(6), c(2)];
  blackjack.start("p", { amount: 100 });
  now.t += 1000;
  assert.throws(() => blackjack.act("p", { action: "split" }), status(409));
  assert.equal(casino.balance("p"), 50);
  assert.equal(blackjack.openRound("p")!.table.hands.length, 1);
  assert.ok(hasEvent(store, "bet.rejected", { reason: "funds" }));
  assert.deepEqual(store.books().mismatched, []);
});

test("refusals are logged and change nothing", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  const tick = () => (now.t += 1000);
  // a) no round
  tick();
  assert.throws(() => blackjack.act("p", { action: "hit" }), status(409));
  assert.ok(hasEvent(store, "bet.rejected", { reason: "no-round" }));
  // b) bad amounts
  tick();
  assert.throws(() => blackjack.start("p", { amount: 0 }), status(400));
  tick();
  assert.throws(() => blackjack.start("p", { amount: 1.5 }), status(400));
  // c) min and max bet
  blackjack.setSetting(ADMIN, "minBet", 5);
  blackjack.setSetting(ADMIN, "maxBet", 20);
  tick();
  assert.throws(() => blackjack.start("p", { amount: 4 }), status(400));
  tick();
  assert.throws(() => blackjack.start("p", { amount: 21 }), status(400));
  assert.throws(() => blackjack.setSetting(ADMIN, "minBet", 30), status(400));
  // d) closed
  blackjack.setSetting(ADMIN, "enabled", 0);
  tick();
  assert.throws(() => blackjack.start("p", { amount: 10 }), status(403));
  blackjack.setSetting(ADMIN, "enabled", 1);
  // e) an action that isn't allowed, and a second round
  deck.cards = [c(9), c(9, 1), c(8), c(5), c(4)];
  tick();
  blackjack.start("p", { amount: 10 });
  tick();
  assert.throws(() => blackjack.act("p", { action: "split" }), status(409));
  assert.ok(hasEvent(store, "bet.rejected", { reason: "not-allowed" }));
  tick();
  assert.throws(() => blackjack.start("p", { amount: 10 }), status(409));
  // f) the rate limit
  blackjack.setSetting(ADMIN, "actionsPerSecond", 1);
  tick();
  assert.throws(() => blackjack.start("p", { amount: 10 }), status(409));
  assert.throws(() => blackjack.start("p", { amount: 10 }), status(429));
  assert.equal(casino.balance("p"), 990, "only the bet in e) was taken");
  assert.deepEqual(store.books().mismatched, []);
});

test("settings: defaults, limits, and an event per change", () => {
  const { blackjack, store } = setup();
  assert.deepEqual(blackjack.settings(), { enabled: 1, minBet: 0, maxBet: 0, maxPayout: 0, staleMinutes: 60, actionsPerSecond: 8 });
  assert.deepEqual(blackjack.settings(), Object.fromEntries(Object.entries(BLACKJACK_SETTINGS).map(([k, v]) => [k, v.default])));
  assert.throws(() => blackjack.setSetting(ADMIN, "nope" as never, 1), status(400));
  assert.throws(() => blackjack.setSetting(ADMIN, "staleMinutes", -1), status(400));
  blackjack.setSetting(ADMIN, "maxBet", 100);
  assert.ok(hasEvent(store, "settings.blackjack.maxBet", { before: 0, after: 100 }));
  // A batch is checked as a whole: raising both bets past the old max works, and a bad batch saves nothing.
  blackjack.setSettings(ADMIN, { minBet: 500, maxBet: 1000 });
  assert.equal(blackjack.setting("minBet"), 500);
  assert.equal(blackjack.setting("maxBet"), 1000);
  assert.throws(() => blackjack.setSettings(ADMIN, { staleMinutes: 5, minBet: 2000 }), status(400));
  assert.equal(blackjack.setting("staleMinutes"), 60, "nothing from the refused batch was saved");
  assert.deepEqual(store.books().mismatched, []);
});

test("the max payout caps a round and is locked when it starts", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  blackjack.setSetting(ADMIN, "maxPayout", 150);
  deck.cards = W;
  blackjack.start("p", { amount: 100 });
  now.t += 1000;
  assert.equal(blackjack.act("p", { action: "stand" }).result!.payout, 150);
  assert.equal(detail(store).capped, true);

  blackjack.setSetting(ADMIN, "maxPayout", 0);
  now.t += 1000;
  blackjack.start("p", { amount: 100 });
  blackjack.setSetting(ADMIN, "maxPayout", 50);
  now.t += 1000;
  assert.equal(blackjack.act("p", { action: "stand" }).result!.payout, 200, "the round kept the cap it started with");
  assert.deepEqual(store.books().mismatched, []);
});

test("VIP bonuses are paid on wins as their own ledger line", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 10_000, "test");
  casino.setSetting(ADMIN, "vipBronzeBonusBp", 1000); // +10 % of the profit for everyone
  deck.cards = W;
  blackjack.start("p", { amount: 1000 });
  now.t += 1000;
  const end = blackjack.act("p", { action: "stand" });
  assert.equal(end.result!.payout, 2000);
  assert.equal(end.result!.bonus, Math.floor((1000 * 1000) / BP));
  assert.equal(casino.balance("p"), 9000 + 2000 + 100);
  assert.equal(store.books().byKind.bonus, 100);
  assert.ok(hasEvent(store, "bet.bonus", { game: "blackjack" }));
  assert.deepEqual(store.books().mismatched, []);
});

test("stale rounds are played out for the player", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = W;
  blackjack.start("p", { amount: 100 });
  now.t += 61 * 60_000;
  assert.equal(blackjack.sweepStale(), 1);
  assert.equal(blackjack.openRound("p"), undefined);
  assert.equal(casino.balance("p"), 1100);
  assert.ok(hasEvent(store, "blackjack.end", { outcome: "stale", reason: "stale" }));

  // An open insurance offer is declined, then the hand stands (20 against the dealer's soft 17).
  deck.cards = [c(9), c(0), c(9), c(5)];
  now.t += 1000;
  blackjack.start("p", { amount: 100 });
  now.t += 61 * 60_000;
  blackjack.sweepStale();
  assert.equal(casino.balance("p"), 1200);
  assert.deepEqual(detail(store).actions, ["decline", "stand"]);
  assert.deepEqual(store.books().mismatched, []);
});

test("an admin can close a round", () => {
  const { blackjack, casino, store, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = W;
  const v = blackjack.start("p", { amount: 100 });
  const a = blackjack.admin();
  assert.equal(a.open.length, 1);
  assert.equal(a.open[0]!.dealer.length, 1, "no hole card in the Control Panel either");
  assert.equal(a.atRisk, 100);
  const out = blackjack.adminClose(ADMIN, v.id)!;
  assert.equal(out.result!.outcome, "admin");
  assert.equal(out.result!.payout, 200);
  assert.throws(() => blackjack.adminClose(ADMIN, v.id), status(404));
  assert.deepEqual(store.books().mismatched, []);
});

test("a season ending plays out open rounds", () => {
  const { blackjack, casino, store, now, deck } = setup();
  casino.grant(ADMIN, "p", 1000, "test");
  deck.cards = W;
  blackjack.start("p", { amount: 100 });
  casino.endSeason(ADMIN);
  assert.equal(blackjack.openRound("p"), undefined);
  assert.equal(casino.balance("p"), 1100);
  assert.ok(hasEvent(store, "blackjack.end", { reason: "season-end" }));
  now.t += 1000;
  assert.throws(() => blackjack.start("p", { amount: 10 }), status(409));
  assert.deepEqual(store.books().mismatched, []);
});

test("the books balance over many seeded rounds", () => {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const casino = new Casino({ store, log, now: () => now.t });
  const blackjack = new BlackjackGame({ store, casino, log, now: () => now.t }); // real seeded cards
  casino.grant(ADMIN, "p", 1_000_000, "test");
  let i = 0;
  for (let round = 0; round < 300; round++) {
    now.t += 1000;
    let v = blackjack.start("p", { amount: 100 });
    while (v.result === null) {
      now.t += 1000;
      v = blackjack.act("p", { action: v.actions[i++ % v.actions.length]! });
    }
  }
  const bets = store.bets("p", 1000);
  assert.equal(bets.length, 300);
  const sum = (f: (b: (typeof bets)[number]) => number) => bets.reduce((s, b) => s + f(b), 0);
  assert.equal(casino.balance("p"), 1_000_000 - sum((b) => b.amount) + sum((b) => b.payout) + sum((b) => b.bonus));
  assert.deepEqual(store.books().mismatched, []);
});

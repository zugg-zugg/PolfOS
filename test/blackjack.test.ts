// Tests for the Blackjack rules (src/casino/blackjack.ts): step 2 of docs/specs/blackjack.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedActions,
  applyAction,
  cardFromFloat,
  cardName,
  cardValue,
  deal,
  extraStake,
  handTotal,
  seededDeck,
  settle,
  standAll,
  type Action,
  type Deck,
  type Table,
} from "../src/casino/blackjack.ts";
import { floats } from "../src/casino/fair.ts";

/** A card for tests: rank 0 = A, 1 = 2, …, 9 = 10, 10 = J, 11 = Q, 12 = K; suit 0 ♠, 1 ♥, 2 ♦, 3 ♣. */
const c = (rank: number, suit = 0) => suit * 13 + rank;
/** A deck that deals exactly these cards in order, and fails the test if more are drawn. */
const fixed = (cards: number[]): Deck => (i) => {
  const x = cards[i];
  if (x === undefined) throw new Error(`deck ran out at card ${i}`);
  return x;
};
/** Plays actions in order. */
const play = (t: Table, deck: Deck, ...actions: Action[]): Table => actions.reduce((s, a) => applyAction(s, deck, a), t);
const cards = (t: Table) => t.hands.map((h) => h.cards);

test("cards come from floats", () => {
  assert.equal(cardFromFloat(0), 0);
  assert.equal(cardFromFloat(0.9999999), 51);
  assert.equal(cardName(0), "A♠");
  assert.equal(cardName(c(12, 1)), "K♥");
  assert.equal(cardName(c(9, 3)), "10♣");
  assert.equal(cardValue(c(0)), 11);
  assert.equal(cardValue(c(9)), 10);
  assert.equal(cardValue(c(12)), 10);
  assert.equal(cardValue(c(4)), 5);
});

test("hand totals", () => {
  assert.deepEqual(handTotal([c(0), c(12)]), { total: 21, soft: true });
  assert.deepEqual(handTotal([c(0), c(0, 1), c(8)]), { total: 21, soft: true });
  assert.deepEqual(handTotal([c(0), c(8), c(4)]), { total: 15, soft: false });
  assert.deepEqual(handTotal([c(12), c(11), c(4)]), { total: 25, soft: false });
});

test("blackjack pays 3:2 at once", () => {
  const deck = fixed([c(0), c(8), c(12), c(6)]);
  const t = deal(deck, 10);
  assert.equal(t.phase, "done");
  assert.deepEqual(settle(t), { hands: [{ result: "blackjack", payout: 25 }], insurancePayout: 0, staked: 10, payout: 25 });
  assert.equal(settle(deal(deck, 1)).payout, 2);
});

test("insurance", () => {
  const deck = fixed([c(9), c(0), c(9), c(12)]);
  const t = deal(deck, 10);
  assert.equal(t.phase, "insurance");
  assert.deepEqual(allowedActions(t), ["insure", "decline"]);
  assert.equal(extraStake(t, "insure"), 5);

  const insured = applyAction(t, deck, "insure");
  assert.equal(insured.phase, "done");
  assert.equal(insured.insurance, 5);
  assert.deepEqual(settle(insured), { hands: [{ result: "lose", payout: 0 }], insurancePayout: 15, staked: 15, payout: 15 });

  const declined = settle(applyAction(t, deck, "decline"));
  assert.equal(declined.staked, 10);
  assert.equal(declined.payout, 0);

  assert.equal(deal(deck, 1).phase, "done");
});

test("dealer stands on soft 17 and insurance is lost", () => {
  const deck = fixed([c(9), c(0), c(9), c(5)]);
  const t = play(deal(deck, 10), deck, "insure", "stand");
  assert.deepEqual(t.dealer, [c(0), c(5)]);
  assert.deepEqual(settle(t), { hands: [{ result: "win", payout: 20 }], insurancePayout: 0, staked: 15, payout: 20 });
});

test("the dealer peeks under a ten", () => {
  const t = deal(fixed([c(7), c(12), c(8), c(0)]), 10);
  assert.equal(t.phase, "done");
  assert.deepEqual(settle(t).hands, [{ result: "lose", payout: 0 }]);

  const deck = fixed([c(0), c(0, 1), c(12), c(12, 1)]);
  const both = deal(deck, 10);
  assert.equal(both.phase, "insurance");
  const done = applyAction(both, deck, "decline");
  assert.equal(done.phase, "done");
  assert.deepEqual(settle(done).hands, [{ result: "push", payout: 10 }]);
});

test("the dealer draws to 17", () => {
  const deck = fixed([c(9), c(9, 1), c(8), c(5), c(4)]);
  const t = play(deal(deck, 10), deck, "stand");
  assert.deepEqual(t.dealer, [c(9, 1), c(5), c(4)]);
  assert.deepEqual(settle(t).hands, [{ result: "lose", payout: 0 }]);
});

test("split and double after split", () => {
  const deck = fixed([c(7), c(9), c(7), c(6), c(2), c(1), c(9), c(4)]);
  let t = deal(deck, 10);
  assert.deepEqual(allowedActions(t), ["hit", "stand", "double", "split"]);
  t = applyAction(t, deck, "split");
  assert.deepEqual(cards(t), [[c(7), c(2)], [c(7)]]);
  assert.deepEqual(allowedActions(t), ["hit", "stand", "double"]);
  assert.equal(extraStake(t, "double"), 10);
  t = applyAction(t, deck, "double");
  assert.equal(t.active, 1);
  assert.deepEqual(cards(t), [[c(7), c(2), c(1)], [c(7), c(9)]]);
  t = applyAction(t, deck, "stand");
  assert.equal(t.phase, "done");
  assert.deepEqual(t.dealer, [c(9), c(6)]);
  assert.deepEqual(settle(t), {
    hands: [{ result: "lose", payout: 0 }, { result: "win", payout: 20 }],
    insurancePayout: 0,
    staked: 30,
    payout: 20,
  });
});

test("split aces get one card each, and 21 pays 1:1", () => {
  const deck = fixed([c(0), c(9), c(0, 1), c(5), c(12), c(4), c(0, 2)]);
  const t = applyAction(deal(deck, 10), deck, "split");
  assert.equal(t.phase, "done");
  assert.deepEqual(cards(t), [[c(0), c(12)], [c(0, 1), c(4)]]);
  assert.deepEqual(t.dealer, [c(9), c(5), c(0, 2)]);
  const s = settle(t);
  assert.deepEqual(s.hands, [{ result: "win", payout: 20 }, { result: "lose", payout: 0 }]);
  assert.equal(s.staked, 20);
});

test("resplit up to 4 hands", () => {
  const deck = fixed(Array.from({ length: 30 }, (_, i) => (i === 1 ? c(9) : i === 3 ? c(6) : c(7))));
  let t = deal(deck, 10);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(t.hands[t.active]!.cards, [c(7), c(7)]);
    t = applyAction(t, deck, "split");
  }
  assert.equal(t.hands.length, 4);
  assert.ok(!allowedActions(t).includes("split"));
  t = play(t, deck, "stand", "stand", "stand", "stand");
  assert.equal(t.phase, "done");
  const s = settle(t);
  assert.equal(s.staked, 40);
  assert.equal(s.payout, 0);
});

test("no dealer draws when every hand busts", () => {
  const deck = fixed([c(9), c(9, 1), c(5), c(5, 1), c(9, 2)]);
  const t = applyAction(deal(deck, 10), deck, "hit");
  assert.equal(t.phase, "done");
  assert.equal(t.dealer.length, 2);
  assert.deepEqual(settle(t).hands, [{ result: "bust", payout: 0 }]);
});

test("21 stands by itself", () => {
  const deck = fixed([c(4), c(9), c(5), c(8), c(9, 1)]);
  const t = applyAction(deal(deck, 10), deck, "hit");
  assert.equal(t.phase, "done");
  assert.deepEqual(settle(t).hands, [{ result: "win", payout: 20 }]);
});

test("standAll declines insurance and stands", () => {
  const deck = fixed([c(9), c(0), c(9), c(5)]);
  const t = standAll(deal(deck, 10), deck);
  assert.equal(t.phase, "done");
  assert.deepEqual(t.actions, ["decline", "stand"]);
  assert.deepEqual(settle(t).hands, [{ result: "win", payout: 20 }]);
});

test("actions that aren't allowed throw, and applyAction never changes its input", () => {
  const insDeck = fixed([c(9), c(0), c(9), c(12)]);
  const ins = deal(insDeck, 10);
  assert.throws(() => applyAction(ins, insDeck, "hit"), RangeError);
  const done = applyAction(ins, insDeck, "decline");
  assert.throws(() => applyAction(done, insDeck, "hit"), RangeError);

  const deck = fixed([c(7), c(9), c(7), c(6), c(2), c(1), c(9), c(4)]);
  const t = deal(deck, 10);
  const before = JSON.stringify(t);
  applyAction(t, deck, "split");
  assert.equal(JSON.stringify(t), before);
});

test("the seeded deck is the fair stream", () => {
  const seeds = { serverSeed: "a", clientSeed: "b", nonce: 1 };
  const fs = floats("a", "b", 1, 40);
  const deck = seededDeck(seeds);
  for (let i = 0; i < 40; i++) assert.equal(deck(i), cardFromFloat(fs[i]!));
  const other = seededDeck(seeds);
  const late = other(30);
  assert.equal(other(0), deck(0));
  assert.equal(late, deck(30));
});

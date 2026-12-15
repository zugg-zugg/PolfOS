import { floats } from "./fair.ts";

/**
 * Blackjack: infinite deck, S17, peek, 3:2, DAS, resplit to 4, split aces one card,
 * insurance 2:1, no surrender, the edge comes from the rules.
 */
export const MAX_HANDS = 4;
export const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"] as const;
export const SUITS = ["♠", "♥", "♦", "♣"] as const;
export const ACTIONS = ["hit", "stand", "double", "split", "insure", "decline"] as const;
export type Action = (typeof ACTIONS)[number];
export type Phase = "insurance" | "player" | "done";
/** Card number at a position in the round's stream. */
export type Deck = (index: number) => number;

export interface Hand {
  cards: number[];
  bet: number;
  doubled: boolean;
  fromSplit: boolean;
  splitAces: boolean;
  done: boolean;
}

/** A whole round. Stored as JSON on the server while it is open. */
export interface Table {
  /** The opening bet. */
  amount: number;
  hands: Hand[];
  /** Index of the hand being played. */
  active: number;
  /** dealer[0] is the up card, dealer[1] the hole card. */
  dealer: number[];
  /** Every card dealt, in the order it came from the stream. The verifier checks these. */
  dealt: number[];
  /** Chips staked on insurance (0 = none). */
  insurance: number;
  phase: Phase;
  actions: Action[];
}

export type HandResult = "blackjack" | "win" | "push" | "lose" | "bust";
export interface Settlement {
  hands: { result: HandResult; payout: number }[];
  insurancePayout: number;
  staked: number;
  payout: number;
}

export const cardFromFloat = (f: number): number => Math.floor(f * 52);
export const rankOf = (card: number): number => card % 13;
export const cardName = (card: number): string => `${RANKS[rankOf(card)]}${SUITS[Math.floor(card / 13)]}`;

/** Ace 11 (handTotal lowers it to 1 when needed), 10/J/Q/K 10, the rest their number. */
export function cardValue(card: number): number {
  const r = rankOf(card);
  return r === 0 ? 11 : r >= 9 ? 10 : r + 1;
}

/** The best total, and whether an ace still counts 11 (a soft hand). */
export function handTotal(cards: readonly number[]): { total: number; soft: boolean } {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    total += cardValue(c);
    if (rankOf(c) === 0) aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return { total, soft: aces > 0 };
}

export const isBlackjack = (cards: readonly number[]): boolean => cards.length === 2 && handTotal(cards).total === 21;
export const insuranceCost = (amount: number): number => Math.floor(amount / 2);

/** The round's card stream from the seeds. Pure: the verifier repeats it. */
export function seededDeck(seeds: { serverSeed: string; clientSeed: string; nonce: number }): Deck {
  let fs: number[] = [];
  return (index) => {
    if (index >= fs.length) fs = floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, Math.max(index + 1, fs.length * 2, 16));
    return cardFromFloat(fs[index]!);
  };
}

function draw(t: Table, deck: Deck): number {
  const c = deck(t.dealt.length);
  t.dealt.push(c);
  return c;
}

/** Deals a new round: player, dealer up, player, dealer hole. */
export function deal(deck: Deck, amount: number): Table {
  const t: Table = { amount, hands: [], active: 0, dealer: [], dealt: [], insurance: 0, phase: "player", actions: [] };
  const p1 = draw(t, deck);
  const d1 = draw(t, deck);
  const p2 = draw(t, deck);
  const d2 = draw(t, deck);
  t.hands.push({ cards: [p1, p2], bet: amount, doubled: false, fromSplit: false, splitAces: false, done: false });
  t.dealer = [d1, d2];
  if (rankOf(d1) === 0 && insuranceCost(amount) >= 1) {
    t.phase = "insurance";
    return t;
  }
  return peek(t, deck);
}

/** After any insurance decision: a dealer or player blackjack ends the round at once. */
function peek(t: Table, deck: Deck): Table {
  const hand = t.hands[0]!;
  if (isBlackjack(t.dealer) || isBlackjack(hand.cards)) {
    hand.done = true;
    t.phase = "done";
    return t;
  }
  t.phase = "player";
  return advance(t, deck);
}

/** Moves to the next unfinished hand (dealing a split hand its second card), or plays the dealer. */
function advance(t: Table, deck: Deck): Table {
  while (t.active < t.hands.length) {
    const hand = t.hands[t.active]!;
    if (hand.cards.length === 1) {
      hand.cards.push(draw(t, deck));
      if (hand.splitAces || handTotal(hand.cards).total === 21) hand.done = true;
    }
    if (!hand.done) return t;
    t.active++;
  }
  // The dealer stands on soft 17, and doesn't draw when every hand is bust.
  if (t.hands.some((h) => handTotal(h.cards).total <= 21)) {
    while (handTotal(t.dealer).total < 17) t.dealer.push(draw(t, deck));
  }
  t.phase = "done";
  return t;
}

/** What the player may do now. The server checks chips separately. */
export function allowedActions(t: Table): Action[] {
  if (t.phase === "insurance") return ["insure", "decline"];
  const hand = t.hands[t.active];
  if (t.phase !== "player" || !hand || hand.done) return [];
  const out: Action[] = ["hit", "stand"];
  if (hand.cards.length === 2) {
    out.push("double");
    if (rankOf(hand.cards[0]!) === rankOf(hand.cards[1]!) && t.hands.length < MAX_HANDS) out.push("split");
  }
  return out;
}

/** Chips an action adds to the round: a double or split matches the hand's bet; insurance is half the opening bet. */
export function extraStake(t: Table, action: Action): number {
  if (action === "insure") return insuranceCost(t.amount);
  if (action === "double" || action === "split") return t.hands[t.active]?.bet ?? 0;
  return 0;
}

/** Plays one action and returns the new table. Never changes `table`. */
export function applyAction(table: Table, deck: Deck, action: Action): Table {
  if (!allowedActions(table).includes(action)) throw new RangeError(`${action} isn't allowed now`);
  const t: Table = structuredClone(table);
  t.actions.push(action);
  if (action === "insure" || action === "decline") {
    if (action === "insure") t.insurance = insuranceCost(t.amount);
    return peek(t, deck);
  }
  const hand = t.hands[t.active]!;
  if (action === "hit") {
    hand.cards.push(draw(t, deck));
    if (handTotal(hand.cards).total >= 21) hand.done = true;
  } else if (action === "stand") {
    hand.done = true;
  } else if (action === "double") {
    hand.bet *= 2;
    hand.doubled = true;
    hand.cards.push(draw(t, deck));
    hand.done = true;
  } else {
    const [a, b] = hand.cards as [number, number];
    const aces = rankOf(a) === 0;
    hand.cards = [a];
    hand.fromSplit = true;
    hand.splitAces = aces;
    t.hands.splice(t.active + 1, 0, { cards: [b], bet: hand.bet, doubled: false, fromSplit: true, splitAces: aces, done: false });
  }
  return advance(t, deck);
}

/** Finishes a round for the player (stale, admin, season end): decline insurance, stand every hand. */
export function standAll(table: Table, deck: Deck): Table {
  let t = table;
  if (t.phase === "insurance") t = applyAction(t, deck, "decline");
  while (t.phase === "player") t = applyAction(t, deck, "stand");
  return t;
}

/** What a finished round pays. */
export function settle(t: Table): Settlement {
  if (t.phase !== "done") throw new RangeError("the round isn't over");
  const dealerBj = isBlackjack(t.dealer);
  const dealer = handTotal(t.dealer).total;
  const hands = t.hands.map((h): { result: HandResult; payout: number } => {
    const total = handTotal(h.cards).total;
    const natural = !h.fromSplit && isBlackjack(h.cards);
    if (dealerBj) return natural ? { result: "push", payout: h.bet } : { result: "lose", payout: 0 };
    if (natural) return { result: "blackjack", payout: h.bet + Math.floor((h.bet * 3) / 2) };
    if (total > 21) return { result: "bust", payout: 0 };
    if (dealer > 21 || total > dealer) return { result: "win", payout: h.bet * 2 };
    if (total === dealer) return { result: "push", payout: h.bet };
    return { result: "lose", payout: 0 };
  });
  const insurancePayout = dealerBj ? t.insurance * 3 : 0;
  const staked = t.hands.reduce((s, h) => s + h.bet, 0) + t.insurance;
  return { hands, insurancePayout, staked, payout: hands.reduce((s, h) => s + h.payout, 0) + insurancePayout };
}

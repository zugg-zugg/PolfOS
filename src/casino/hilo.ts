import { floats } from "./fair.ts";

/**
 * Hilo: a card is face up; guess whether the next is higher or lower. Every
 * right guess raises the multiplier, a wrong one loses the bet, and the player
 * can cash out after any right guess or skip a card for free. Cards come from
 * an endless 52-card deck (one float per card), so earlier cards never change
 * the odds. Aces are low, Kings high.
 *
 * The guesses on offer, by the face-up rank:
 * - 2 to Queen: "higher" means higher or the same, "lower" means lower or the same.
 * - Ace: "higher" (strictly) or "same". - King: "lower" (strictly) or "same".
 * So no guess ever wins on all 13 ranks, and each right guess pays more.
 *
 * The fair multiplier after right guesses winning on w1, w2, … of the 13 ranks
 * is 13/w1 × 13/w2 × …. We pay that times (1 - house edge) once per round,
 * rounded down to a basis point, so the return of any way of playing (guess,
 * skip, cash out whenever) is 1 - edge and never more.
 *
 * Call your shot: before the first card, the player names how many right
 * guesses in a row they will make (the mark) and stakes a share of their bet
 * on it. Skips are off until the mark is hit. Right guesses aren't independent
 * (winning "higher" from a 2 tends to leave a high card face up), so the chance
 * of hitting the mark with the best possible play is worked out exactly over
 * the 13 ranks (shotOdds). The shot pays its stake times (1 - edge) over that
 * chance, so no way of playing gets back more than 1 - edge.
 */

export const RANKS = 13;
export const DECK = 52;
export const ACE = 0;
export const KING = 12;
/** Multipliers are in basis points, like the other games: 10_000 = 1x. */
export const BP = 10_000;
export const RANK_NAMES = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"] as const;
export const SUIT_NAMES = ["♠", "♥", "♦", "♣"] as const;

export const GUESSES = ["higher", "lower", "same"] as const;
export type Guess = (typeof GUESSES)[number];
export type Action = Guess | "skip";
export const ACTIONS: readonly Action[] = [...GUESSES, "skip"];

/** The highest mark a player may call: a call of 50 pays about 1.9 million times its stake. */
export const MAX_MARK = 50;

/** A card is 0-51: rank = card % 13 (0 = Ace … 12 = King), suit = card / 13. */
export const rankOf = (card: number): number => card % RANKS;
export const cardName = (card: number): string => `${RANK_NAMES[rankOf(card)]}${SUIT_NAMES[Math.floor(card / RANKS)]}`;

/** How many of the 13 ranks win a guess from this rank. 0 = that guess isn't offered on it. */
export function ways(rank: number, guess: Guess): number {
  if (guess === "same") return rank === ACE || rank === KING ? 1 : 0;
  if (guess === "higher") return rank === KING ? 0 : rank === ACE ? RANKS - 1 : RANKS - rank;
  return rank === ACE ? 0 : rank === KING ? RANKS - 1 : rank + 1;
}

/** Whether a guess from `rank` wins when `next` comes up. */
export function wins(rank: number, guess: Guess, next: number): boolean {
  if (guess === "same") return next === rank;
  if (guess === "higher") return rank === ACE ? next > rank : next >= rank;
  return rank === KING ? next < rank : next <= rank;
}

/** The multiplier, in basis points, after right guesses winning on these numbers of ranks. None = 1x. */
export function multiplierBp(winWays: readonly number[], houseEdgeBp: number): number {
  if (winWays.length === 0) return BP;
  let num = BigInt(BP - houseEdgeBp);
  let den = 1n;
  for (const w of winWays) {
    if (!Number.isInteger(w) || w < 1 || w > RANKS - 1) throw new RangeError("ways must be 1-12");
    num *= BigInt(RANKS);
    den *= BigInt(w);
  }
  return toSafe(num / den);
}

/**
 * The chance of making `mark` right guesses in a row from a random first card,
 * playing as well as possible: wins / of, exactly. best[r] counts the ways
 * (out of 13^n cards to come) to make n more right guesses from rank r when
 * every guess is the one that keeps the most ways open: best_0 = 1, and
 * best_n[r] = max over guesses of the sum of best_{n-1}[next] over the ranks
 * the guess wins on. A random first card adds one more factor of 13.
 */
export function shotOdds(mark: number): { wins: bigint; of: bigint } {
  checkMark(mark);
  const known = oddsCache.get(mark);
  if (known) return known;
  let best = Array.from({ length: RANKS }, () => 1n);
  for (let n = 0; n < mark; n++) {
    const prev = best;
    best = prev.map((_, r) => {
      let top = 0n;
      for (const g of GUESSES) {
        if (ways(r, g) === 0) continue;
        let sum = 0n;
        for (let next = 0; next < RANKS; next++) if (wins(r, g, next)) sum += prev[next]!;
        if (sum > top) top = sum;
      }
      return top;
    });
  }
  const odds = { wins: best.reduce((a, b) => a + b, 0n), of: BigInt(RANKS) ** BigInt(mark + 1) };
  oddsCache.set(mark, odds);
  return odds;
}
/** The odds never change, and the table is shown on every window load. */
const oddsCache = new Map<number, { wins: bigint; of: bigint }>();

/** What a called shot of `mark` right guesses pays per chip staked on it, in basis points: (1 - edge) / its best-play chance. */
export function shotMultiplierBp(mark: number, houseEdgeBp: number): number {
  const { wins, of } = shotOdds(mark);
  return toSafe((of * BigInt(BP - houseEdgeBp)) / wins);
}

/** The best-play chance of hitting a mark, as a float, for players. */
export function shotChance(mark: number): number {
  const { wins, of } = shotOdds(mark);
  return Number(wins) / Number(of);
}

export function checkMark(mark: number): void {
  if (!Number.isInteger(mark) || mark < 1 || mark > MAX_MARK) throw new RangeError(`mark must be 1-${MAX_MARK}`);
}

/** Whole chips paid for a stake at a multiplier, rounded down. Big numbers stay exact. */
export function payoutFor(amount: number, bp: number): number {
  return toSafe((BigInt(amount) * BigInt(bp)) / BigInt(BP));
}

/** Astronomically long streaks could pass 2^53: stop there rather than lose precision. */
function toSafe(x: bigint): number {
  return x > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(x);
}

/**
 * The round's cards from the seeds: card i is float i times 52, rounded down.
 * Card 0 is the first face-up card; each guess or skip turns the next. Pure:
 * the verifier runs it too.
 */
export function hiloCards(seeds: { serverSeed: string; clientSeed: string; nonce: number }, count: number): number[] {
  return floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, count).map((f) => Math.floor(f * DECK));
}

export interface Step {
  action: Action;
  /** The face-up card, and the one turned next. */
  from: number;
  to: number;
  /** Ranks the guess won on (0 for a skip). */
  ways: number;
  win: boolean;
}

/**
 * Plays actions over cards (cards[i] face up when action i is taken; needs
 * actions.length + 1 cards). Stops at the first wrong guess. Pure.
 */
export function replay(cards: readonly number[], actions: readonly Action[]) {
  const steps: Step[] = [];
  const winWays: number[] = [];
  let bust = false;
  for (const [i, action] of actions.entries()) {
    const from = cards[i]!;
    const to = cards[i + 1]!;
    if (action === "skip") {
      steps.push({ action, from, to, ways: 0, win: true });
      continue;
    }
    const w = ways(rankOf(from), action);
    if (w === 0) throw new RangeError(`${action} isn't offered on ${cardName(from)}`);
    const win = wins(rankOf(from), action, rankOf(to));
    steps.push({ action, from, to, ways: w, win });
    if (!win) {
      bust = true;
      break;
    }
    winWays.push(w);
  }
  return { steps, winWays, bust };
}

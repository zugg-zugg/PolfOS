import { floats } from "./fair.ts";

/**
 * Mines: a 5×5 board hides 1-24 mines. The player turns tiles over one at a
 * time; every safe tile raises the multiplier, a mine loses the bet, and they
 * can cash out after any safe tile. The layout is fixed before the first tile
 * is turned, by the provably fair seeds.
 *
 * The fair multiplier after k safe tiles with m mines is 1 / P(k safe in a row)
 * = C(25, k) / C(25 - m, k) = prod_{i<k} (25 - i) / (25 - m - i). We pay that
 * times (1 - house edge), rounded down to a basis point, so the return of any
 * strategy ("turn k tiles, then cash out") is 1 - edge and never more.
 */

export const TILES = 25;
export const MIN_MINES = 1;
export const MAX_MINES = 24;
/** Multipliers are in basis points, like Plinkko: 10_000 = 1x. */
export const BP = 10_000;

/** n choose k, exactly. */
function choose(n: number, k: number): bigint {
  let r = 1n;
  for (let i = 0; i < k; i++) r = (r * BigInt(n - i)) / BigInt(i + 1);
  return r;
}

/** The multiplier, in basis points, for `safe` safe tiles with `mines` mines. 0 safe tiles = 1x. */
export function multiplierBp(mines: number, safe: number, houseEdgeBp: number): number {
  checkMines(mines);
  if (!Number.isInteger(safe) || safe < 0 || safe > TILES - mines) throw new RangeError(`safe must be 0-${TILES - mines}`);
  if (safe === 0) return BP;
  // floor(C(25,k) / C(25-m,k) * (BP - edge)), exactly, in whole numbers.
  return Number((choose(TILES, safe) * BigInt(BP - houseEdgeBp)) / choose(TILES - mines, safe));
}

/** P(the first `safe` tiles turned are all safe), as a float, for the odds shown to players. */
export function safeChance(mines: number, safe: number): number {
  let p = 1;
  for (let i = 0; i < safe; i++) p *= (TILES - mines - i) / (TILES - i);
  return p;
}

/** Every multiplier for a mine count: index = safe tiles turned. */
export function multiplierTable(mines: number, houseEdgeBp: number): number[] {
  return Array.from({ length: TILES - mines + 1 }, (_, k) => multiplierBp(mines, k, houseEdgeBp));
}

/** Whole credits paid for a bet at a multiplier, rounded down. Big numbers stay exact. */
export function payoutFor(amount: number, bp: number): number {
  return Number((BigInt(amount) * BigInt(bp)) / BigInt(BP));
}

/**
 * The mine layout from the seeds: a Fisher-Yates shuffle of tiles 0-24 driven
 * by the HMAC stream (float i picks one of the 25 - i tiles left), and the
 * first `mines` tiles drawn are mines. Sorted. Pure: the verifier runs it too.
 */
export function mineTiles(seeds: { serverSeed: string; clientSeed: string; nonce: number }, mines: number): number[] {
  checkMines(mines);
  const left = Array.from({ length: TILES }, (_, i) => i);
  const picked: number[] = [];
  const fs = floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, mines);
  for (let i = 0; i < mines; i++) {
    const j = Math.floor(fs[i]! * left.length);
    picked.push(left.splice(j, 1)[0]!);
  }
  return picked.sort((a, b) => a - b);
}

export function checkMines(mines: number): void {
  if (!Number.isInteger(mines) || mines < MIN_MINES || mines > MAX_MINES) throw new RangeError(`mines must be ${MIN_MINES}-${MAX_MINES}`);
}

export const validTile = (tile: number) => Number.isInteger(tile) && tile >= 0 && tile < TILES;

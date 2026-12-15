import { randomUUID } from "node:crypto";
import { type Casino, CasinoError } from "./casino.ts";
import { floats } from "./fair.ts";
import { BP } from "./plinkko.ts";

/**
 * Dice: the casino rolls a whole number from 0 to 9,999, shown as 0.00 to
 * 99.99. The player picks a target and Roll Under (wins when roll < target)
 * or Roll Over (wins when roll > target). The win chance is the number of
 * winning rolls out of 10,000, and the multiplier is (1 - house edge) / chance,
 * rounded down to a basis point, so the return is 1 - edge and never more.
 * A win always pays at least 1.01x: higher chances are refused.
 */

export const DICE_OUTCOMES = 10_000;
export const DICE_DIRECTIONS = ["under", "over"] as const;
export type DiceDirection = (typeof DICE_DIRECTIONS)[number];
/** The widest range admins may allow, in winning rolls out of 10,000 (0.01 % to 98 %). */
export const DICE_MIN_CHANCE = 1;
export const DICE_MAX_CHANCE = 9800;
/** A win must pay at least 1.01x. */
export const DICE_MIN_MULTIPLIER_BP = 10_100;

/** How many of the 10,000 rolls win for this target and direction. */
export function winChance(target: number, direction: DiceDirection): number {
  return direction === "under" ? target : DICE_OUTCOMES - 1 - target;
}

/** The target that gives this chance: the reverse of winChance. */
export function targetFor(chance: number, direction: DiceDirection): number {
  return direction === "under" ? chance : DICE_OUTCOMES - 1 - chance;
}

/** The win multiplier in basis points: (1 - edge) / chance, rounded down. */
export function diceMultiplier(chance: number, houseEdgeBp: number): number {
  return Math.floor(((BP - houseEdgeBp) * DICE_OUTCOMES) / chance);
}

/** The expected return of a bet at this chance, as a fraction of the bet. */
export function expectedReturn(chance: number, houseEdgeBp: number): number {
  return (chance / DICE_OUTCOMES) * (diceMultiplier(chance, houseEdgeBp) / BP);
}

/** The highest chance whose multiplier is still at least 1.01x at this edge, and never above 98 %. */
export function highestChance(houseEdgeBp: number): number {
  return Math.min(DICE_MAX_CHANCE, Math.floor(((BP - houseEdgeBp) * DICE_OUTCOMES) / DICE_MIN_MULTIPLIER_BP));
}

/** The roll, 0-9,999, from the first float of the seeds. Pure: the verifier in the browser does the same. */
export function roll(seeds: { serverSeed: string; clientSeed: string; nonce: number }): number {
  return Math.floor(floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, 1)[0]! * DICE_OUTCOMES);
}

export interface DiceRound {
  roll: number;
  won: boolean;
  chance: number;
  /** What a win at this chance pays, won or not. */
  winMultiplierBp: number;
  /** What this bet paid: winMultiplierBp on a win, 0 on a loss. */
  multiplierBp: number;
  payout: number;
}

/** The outcome of one bet. Pure: the verifier runs this too. */
export function playDice(
  seeds: { serverSeed: string; clientSeed: string; nonce: number },
  bet: { amount: number; target: number; direction: DiceDirection },
  houseEdgeBp: number,
): DiceRound {
  const r = roll(seeds);
  const chance = winChance(bet.target, bet.direction);
  const won = bet.direction === "under" ? r < bet.target : r > bet.target;
  const winMultiplierBp = diceMultiplier(chance, houseEdgeBp);
  const multiplierBp = won ? winMultiplierBp : 0;
  return { roll: r, won, chance, winMultiplierBp, multiplierBp, payout: Math.floor((bet.amount * multiplierBp) / BP) };
}

// ================================================================ the game's rules and settings

/** Dice's settings in the Control Panel, with their defaults. Stored in the casino's settings table. */
export const DICE_SETTINGS = {
  /** 1 = players can play Dice, 0 = the game is closed. */
  diceEnabled: { default: 1, min: 0, max: 1 },
  /** The lowest and highest win chance players may pick, in hundredths of a percent. */
  diceMinChance: { default: DICE_MIN_CHANCE, min: DICE_MIN_CHANCE, max: DICE_MAX_CHANCE },
  diceMaxChance: { default: DICE_MAX_CHANCE, min: DICE_MIN_CHANCE, max: DICE_MAX_CHANCE },
  /** Smallest and largest bet; 0 = no limit (off). */
  diceMinBet: { default: 0, min: 0, max: 1e12 },
  diceMaxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout one Dice bet may pay, bonuses included; 0 = off (the casino-wide cap still applies if set). */
  diceMaxPayout: { default: 0, min: 0, max: 1e12 },
  /** Auto-bet on or off, and the most bets one auto run may place (0 = no limit). */
  diceAutoBet: { default: 1, min: 0, max: 1 },
  diceMaxAutoBets: { default: 0, min: 0, max: 1e6 },
  /** How long the roll takes to show, in milliseconds, and whether players may skip it with Instant bet. */
  diceRollMs: { default: 500, min: 0, max: 5000 },
  diceInstantBet: { default: 1, min: 0, max: 1 },
} as const;
export type DiceSetting = keyof typeof DICE_SETTINGS;
export type DiceSettings = Record<DiceSetting, number>;

export interface DiceBetInput {
  amount: number;
  target: number;
  direction: DiceDirection;
  /** Set by the auto-bet: which run, and which bet of it (from 1). */
  auto?: { run: string; index: number };
}

const pct = (chance: number) => `${(chance / 100).toFixed(2)} %`;

/**
 * Dice's place in the casino: its settings, the checks before a bet, and the
 * bet itself, which the casino takes and settles like every other bet (one
 * transaction, the same ledger, bonuses, seeds, limits and events).
 */
export class Dice {
  readonly #casino: Casino;

  constructor(casino: Casino) {
    this.#casino = casino;
  }

  setting(key: DiceSetting): number {
    const v = this.#casino.gameSetting(key);
    return typeof v === "number" ? v : DICE_SETTINGS[key].default;
  }

  settings(): DiceSettings {
    return Object.fromEntries(Object.keys(DICE_SETTINGS).map((k) => [k, this.setting(k as DiceSetting)])) as DiceSettings;
  }

  /** Changes several settings at once, all or none. `null` goes back to the default. Each change is an event. */
  setSettings(adminId: string, changes: Partial<Record<string, number | null>>): DiceSettings {
    const before = this.settings();
    const next = { ...before };
    for (const [key, value] of Object.entries(changes)) {
      const spec = DICE_SETTINGS[key as DiceSetting];
      if (!spec) throw new CasinoError(400, `Unknown Dice setting: ${key}`);
      const v = value ?? spec.default;
      if (!Number.isSafeInteger(v) || v < spec.min || v > spec.max) throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      next[key as DiceSetting] = v;
    }
    if (next.diceMinChance > next.diceMaxChance) throw new CasinoError(400, "The lowest win chance can't be above the highest.");
    if (next.diceMinBet > 0 && next.diceMaxBet > 0 && next.diceMinBet > next.diceMaxBet) throw new CasinoError(400, "The min bet can't be above the max bet.");
    for (const key of Object.keys(changes) as DiceSetting[]) {
      if (before[key] === next[key]) continue;
      this.#casino.saveGameSetting(adminId, key, before[key], next[key]);
    }
    return next;
  }

  /** The highest chance players may pick: the admin's, lowered so a win still pays at least 1.01x at today's edge. */
  maxChance(s = this.settings()): number {
    return Math.min(s.diceMaxChance, highestChance(this.#casino.houseEdgeBp()));
  }

  /** The cap on one bet's payout plus bonus: Dice's own, the casino-wide one, or the lower of the two. 0 = none. */
  maxPayout(s = this.settings()): number {
    const caps = [s.diceMaxPayout, this.#casino.setting("maxPayout")].filter((c) => c > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** What the Dice window needs: the limits for today's settings and edge. */
  info(userId: string) {
    const s = this.settings();
    return {
      enabled: s.diceEnabled === 1,
      // The casino-wide edge, the same for every game: the multipliers rescale to it.
      houseEdgeBp: this.#casino.houseEdgeBp(),
      outcomes: DICE_OUTCOMES,
      minChance: s.diceMinChance,
      maxChance: this.maxChance(s),
      minMultiplierBp: DICE_MIN_MULTIPLIER_BP,
      minBet: s.diceMinBet,
      maxBet: s.diceMaxBet,
      maxPayout: this.maxPayout(s),
      autoBet: s.diceAutoBet === 1,
      maxAutoBets: s.diceMaxAutoBets,
      rollMs: s.diceRollMs,
      instantBet: s.diceInstantBet === 1,
      balance: this.#casino.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      season: this.#casino.season() !== null,
      theme: this.#casino.theme(),
    };
  }

  /** Dice's takings since a time: wagered, paid, bonuses and the real edge. */
  takings(sinceMs: number) {
    const row = this.#casino.takings(sinceMs).find((r) => r.game === "dice");
    return row ?? { game: "dice", bets: 0, wagered: 0, paid: 0, bonus: 0, edge: 0 };
  }

  /** One Dice bet: checks it against the settings, then the casino takes and settles it in one transaction. */
  play(userId: string, input: DiceBetInput, context: { requestId?: string; ip?: string } = {}) {
    const requestId = context.requestId ?? randomUUID();
    const ctx = { requestId, ip: context.ip };
    const s = this.settings();
    const { amount, target, direction } = input;
    const fields = { amount, target, direction, ...(input.auto ? { autoRun: input.auto.run, autoIndex: input.auto.index } : {}) };
    const reject = (status: number, message: string, reason: string): never => this.#casino.rejectBet(userId, "dice", status, message, reason, fields, ctx);

    if (s.diceEnabled !== 1) reject(403, "Dice is closed right now.", "disabled");
    if (!Number.isSafeInteger(amount) || amount < 1) reject(400, "Bet a whole number of credits, 1 or more.", "amount");
    if (s.diceMinBet > 0 && amount < s.diceMinBet) reject(400, `The smallest Dice bet is ${s.diceMinBet.toLocaleString("en")}.`, "minBet");
    if (s.diceMaxBet > 0 && amount > s.diceMaxBet) reject(400, `The largest Dice bet is ${s.diceMaxBet.toLocaleString("en")}.`, "maxBet");
    if (!DICE_DIRECTIONS.includes(direction)) reject(400, "Pick Roll Under or Roll Over.", "direction");
    const lo = s.diceMinChance;
    const hi = this.maxChance(s);
    const chance = winChance(target, direction);
    if (!Number.isSafeInteger(target) || target < 0 || target > DICE_OUTCOMES - 1 || chance < lo || chance > hi) {
      reject(400, `Pick a win chance from ${pct(lo)} to ${pct(hi)}.`, "target");
    }
    if (input.auto) {
      if (s.diceAutoBet !== 1) reject(403, "Auto-bet is turned off for Dice.", "auto");
      if (!Number.isSafeInteger(input.auto.index) || input.auto.index < 1) reject(400, "Bad auto-bet count.", "auto");
      if (s.diceMaxAutoBets > 0 && input.auto.index > s.diceMaxAutoBets) reject(409, `Auto-bet stops at ${s.diceMaxAutoBets.toLocaleString("en")} bets.`, "autoLimit");
    }

    const edge = this.#casino.houseEdgeBp();
    return this.#casino.settleBet(
      userId,
      { game: "dice", amount, houseEdgeBp: edge, maxPayout: this.maxPayout(s), fields },
      (seeds) => {
        const r = playDice(seeds, { amount, target, direction }, edge);
        return {
          multiplierBp: r.multiplierBp,
          payout: r.payout,
          result: r,
          detail: { target, direction, chance: r.chance, roll: r.roll, won: r.won, winMultiplierBp: r.winMultiplierBp, ...(input.auto ? { auto: input.auto } : {}) },
          log: {
            target,
            direction,
            chance: r.chance,
            roll: r.roll,
            won: r.won,
            winMultiplierBp: r.winMultiplierBp,
            ...(input.auto ? { autoRun: input.auto.run, autoIndex: input.auto.index } : {}),
          },
        };
      },
      ctx,
    );
  }
}

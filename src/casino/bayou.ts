import { randomUUID } from "node:crypto";
import { type Casino, CasinoError } from "./casino.ts";
import { floats } from "./fair.ts";
import { BP } from "./plinkko.ts";

/**
 * Bayou Big Wheel: a 54-segment money wheel on a riverboat. Players put chips
 * on one or more symbols and the wheel picks one segment. Each symbol pays by
 * how many segments it has, scaled to the casino-wide house edge.
 *
 * - Free Spin (one segment) re-spins the same bet 3 times for free. A Free Spin
 *   landed during those re-spins pays nothing, so it never retriggers.
 * - The Polfwack Belle (one segment) spins the bonus wheel, and chips on the
 *   Belle pay whatever the bonus wheel lands on (about 20x to 200x).
 * - Once every 24 hours a player gets a daily free spin: no stake, a fixed
 *   chip prize per symbol (the Belle's prize times the bonus wheel), not capped.
 *
 * Everything below the settings is pure: the browser verifier repeats it.
 */

export const BAYOU_SYMBOLS = ["crawfish", "catfish", "gator", "fleur", "banjo", "moon", "belle", "freespin"] as const;
export type BayouSymbol = (typeof BAYOU_SYMBOLS)[number];
/** The symbols chips can go on (Free Spin pays re-spins, not chips). */
export const BAYOU_BET_SYMBOLS = ["crawfish", "catfish", "gator", "fleur", "banjo", "moon", "belle"] as const;
export type BayouBetSymbol = (typeof BAYOU_BET_SYMBOLS)[number];

/** The wheel, clockwise from the flapper at segment 0. 23 crawfish, 15 catfish, 7 gators, 4 fleurs-de-lis, 2 banjos and one each of moon, Belle and Free Spin. */
export const BAYOU_WHEEL: readonly BayouSymbol[] = [
  "belle", "catfish", "gator", "fleur", "crawfish", "catfish", "crawfish", "banjo", "catfish", "crawfish",
  "gator", "crawfish", "catfish", "crawfish", "freespin", "catfish", "crawfish", "fleur", "gator", "catfish",
  "crawfish", "crawfish", "crawfish", "catfish", "crawfish", "gator", "catfish", "moon", "crawfish", "crawfish",
  "fleur", "catfish", "crawfish", "gator", "banjo", "catfish", "crawfish", "catfish", "crawfish", "crawfish",
  "gator", "catfish", "crawfish", "crawfish", "fleur", "catfish", "crawfish", "crawfish", "gator", "catfish",
  "crawfish", "catfish", "crawfish", "crawfish",
];
export const BAYOU_SEGMENTS = BAYOU_WHEEL.length;
/** Re-spins a Free Spin gives. */
export const BAYOU_RESPINS = 3;

/** The bonus wheel's shape at a 1 % edge, in x. The 200x top stays put; the rest scale so the Belle returns exactly 1 - edge. */
const BONUS_SHAPE = [20, 50, 25, 200, 20, 30, 40, 20, 100, 25, 30, 20];
const BONUS_TOP = 200;
export const BAYOU_BONUS_SEGMENTS = BONUS_SHAPE.length;

/** How many segments a symbol has. */
export const segmentsOf = (s: BayouSymbol) => BAYOU_WHEEL.filter((w) => w === s).length;

/**
 * Spins a bet sees on average: the spin itself, plus 3 re-spins one time in 54.
 * Every spin pays the same, so each symbol's multiplier is its fair price for
 * one spin divided by this.
 */
const SPINS_PER_BET = 1 + BAYOU_RESPINS / BAYOU_SEGMENTS;

/** What the Belle's chips must average on the bonus wheel, in x. */
const belleMean = (houseEdgeBp: number) => ((1 - houseEdgeBp / BP) * BAYOU_SEGMENTS) / SPINS_PER_BET;

/** The bonus wheel's multipliers, in basis points, in wheel order. */
export function bonusWheel(houseEdgeBp: number): number[] {
  const target = 1 - houseEdgeBp / BP;
  const top = (BONUS_TOP * target) / 0.99;
  const restShape = BONUS_SHAPE.filter((m) => m !== BONUS_TOP).reduce((a, b) => a + b, 0);
  const scale = (belleMean(houseEdgeBp) * BONUS_SHAPE.length - top) / restShape;
  return BONUS_SHAPE.map((m) => Math.floor((m === BONUS_TOP ? top : m * scale) * BP));
}

/** Each betting symbol's multiplier in basis points (the Belle's is the bonus wheel's average, for show). */
export function bayouMultipliers(houseEdgeBp: number): Record<BayouBetSymbol, number> {
  const target = 1 - houseEdgeBp / BP;
  const out = {} as Record<BayouBetSymbol, number>;
  for (const s of BAYOU_BET_SYMBOLS) {
    out[s] = s === "belle" ? Math.floor(bonusWheel(houseEdgeBp).reduce((a, b) => a + b, 0) / BAYOU_BONUS_SEGMENTS) : Math.floor(((target * BAYOU_SEGMENTS) / segmentsOf(s) / SPINS_PER_BET) * BP);
  }
  return out;
}

/** The expected return of chips on one symbol, as a fraction of those chips. For tests and the Control Panel. */
export function expectedReturn(symbol: BayouBetSymbol, houseEdgeBp: number): number {
  const m = symbol === "belle" ? bonusWheel(houseEdgeBp).reduce((a, b) => a + b, 0) / BAYOU_BONUS_SEGMENTS : bayouMultipliers(houseEdgeBp)[symbol];
  return (segmentsOf(symbol) / BAYOU_SEGMENTS) * (m / BP) * SPINS_PER_BET;
}

export type BayouSeeds = { serverSeed: string; clientSeed: string; nonce: number };

export interface BayouSpin {
  /** The segment under the flapper, 0-53. */
  segment: number;
  symbol: BayouSymbol;
  /** The bonus wheel's segment and multiplier, when the Belle came up. */
  bonus: { segment: number; multiplierBp: number } | null;
  /** True for the 3 re-spins after a Free Spin. */
  respin: boolean;
}

/**
 * The spins one bet gets, from 8 floats: [0] the spin, [1-3] the re-spins
 * (used only after a Free Spin), [4-7] the bonus wheel for spin 0-3 (used only
 * when that spin is the Belle). Pure: the browser verifier does the same.
 */
export function bayouSpins(seeds: BayouSeeds, houseEdgeBp: number): BayouSpin[] {
  const f = floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, 1 + BAYOU_RESPINS + 1 + BAYOU_RESPINS);
  const bonus = bonusWheel(houseEdgeBp);
  const spin = (i: number): BayouSpin => {
    const segment = Math.floor(f[i]! * BAYOU_SEGMENTS);
    const symbol = BAYOU_WHEEL[segment]!;
    const b = symbol === "belle" ? Math.floor(f[1 + BAYOU_RESPINS + i]! * BAYOU_BONUS_SEGMENTS) : -1;
    return { segment, symbol, bonus: b >= 0 ? { segment: b, multiplierBp: bonus[b]! } : null, respin: i > 0 };
  };
  const first = spin(0);
  if (first.symbol !== "freespin") return [first];
  return [first, ...Array.from({ length: BAYOU_RESPINS }, (_, i) => spin(i + 1))];
}

export type BayouChips = Partial<Record<BayouBetSymbol, number>>;

export interface BayouRound {
  spins: (BayouSpin & { payout: number })[];
  multiplierBp: number;
  payout: number;
}

/** A bet's outcome: each spin pays every chip stack on the symbol it lands on. Pure. */
export function playBayou(seeds: BayouSeeds, chips: BayouChips, houseEdgeBp: number): BayouRound {
  const m = bayouMultipliers(houseEdgeBp);
  const amount = BAYOU_BET_SYMBOLS.reduce((s, k) => s + (chips[k] ?? 0), 0);
  const spins = bayouSpins(seeds, houseEdgeBp).map((s) => {
    const on = s.symbol === "freespin" ? 0 : (chips[s.symbol] ?? 0);
    const bp = s.symbol === "freespin" ? 0 : s.bonus ? s.bonus.multiplierBp : m[s.symbol];
    return { ...s, payout: Math.floor((on * bp) / BP) };
  });
  const payout = spins.reduce((a, s) => a + s.payout, 0);
  return { spins, payout, multiplierBp: amount > 0 ? Math.floor((payout * BP) / amount) : 0 };
}

/** The daily free spin's outcome: each spin pays its symbol's fixed prize (the Belle's times the bonus wheel). Pure. */
export function playFreeSpin(seeds: BayouSeeds, prizes: Record<BayouBetSymbol, number>, houseEdgeBp: number): { spins: (BayouSpin & { payout: number })[]; payout: number } {
  const spins = bayouSpins(seeds, houseEdgeBp).map((s) => ({
    ...s,
    payout: s.symbol === "freespin" ? 0 : s.bonus ? Math.floor((prizes.belle * s.bonus.multiplierBp) / BP) : prizes[s.symbol],
  }));
  return { spins, payout: spins.reduce((a, s) => a + s.payout, 0) };
}

// ================================================================ the game's rules and settings

/** Bayou Big Wheel's settings in the Control Panel, with their defaults. Stored in the casino's settings table. */
export const BAYOU_SETTINGS = {
  /** 1 = players can play, 0 = the game is closed (the daily free spin too). */
  bayouEnabled: { default: 1, min: 0, max: 1 },
  /** Smallest and largest bet (all the chips on one spin together); 0 = no limit (off). */
  bayouMinBet: { default: 0, min: 0, max: 1e12 },
  bayouMaxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout one bet may pay, bonuses included; 0 = off (the casino-wide cap still applies if set). Never applies to the daily free spin. */
  bayouMaxPayout: { default: 0, min: 0, max: 1e12 },
  /** How long the wheel spins, in milliseconds. */
  bayouSpinMs: { default: 6000, min: 1000, max: 15_000 },
  /** The daily free spin: on or off, and the hours between them. */
  bayouFreeSpin: { default: 1, min: 0, max: 1 },
  bayouFreeHours: { default: 24, min: 1, max: 168 },
  /** The lobby's pop-up when a free spin is waiting. */
  bayouPopup: { default: 1, min: 0, max: 1 },
  /** The daily free spin's prize for each symbol, in chips. The Belle's is multiplied by the bonus wheel. */
  bayouFreeCrawfish: { default: 250, min: 0, max: 1e9 },
  bayouFreeCatfish: { default: 500, min: 0, max: 1e9 },
  bayouFreeGator: { default: 1_000, min: 0, max: 1e9 },
  bayouFreeFleur: { default: 2_500, min: 0, max: 1e9 },
  bayouFreeBanjo: { default: 5_000, min: 0, max: 1e9 },
  bayouFreeMoon: { default: 10_000, min: 0, max: 1e9 },
  bayouFreeBelle: { default: 10_000, min: 0, max: 1e9 },
} as const;
export type BayouSetting = keyof typeof BAYOU_SETTINGS;
export type BayouSettings = Record<BayouSetting, number>;

const PRIZE_SETTING: Record<BayouBetSymbol, BayouSetting> = {
  crawfish: "bayouFreeCrawfish",
  catfish: "bayouFreeCatfish",
  gator: "bayouFreeGator",
  fleur: "bayouFreeFleur",
  banjo: "bayouFreeBanjo",
  moon: "bayouFreeMoon",
  belle: "bayouFreeBelle",
};

const HOUR_MS = 3600_000;

/** The casino's settings rows hold every game's settings; the free spin's last time is on the player. */
export class BayouWheel {
  readonly #casino: Casino;

  constructor(casino: Casino) {
    this.#casino = casino;
  }

  setting(key: BayouSetting): number {
    const v = this.#casino.gameSetting(key);
    return typeof v === "number" ? v : BAYOU_SETTINGS[key].default;
  }

  settings(): BayouSettings {
    return Object.fromEntries(Object.keys(BAYOU_SETTINGS).map((k) => [k, this.setting(k as BayouSetting)])) as BayouSettings;
  }

  /** Changes several settings at once, all or none. `null` goes back to the default. Each change is an event. */
  setSettings(adminId: string, changes: Partial<Record<string, number | null>>): BayouSettings {
    const before = this.settings();
    const next = { ...before };
    for (const [key, value] of Object.entries(changes)) {
      const spec = BAYOU_SETTINGS[key as BayouSetting];
      if (!spec) throw new CasinoError(400, `Unknown Bayou Big Wheel setting: ${key}`);
      const v = value ?? spec.default;
      if (!Number.isSafeInteger(v) || v < spec.min || v > spec.max) throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      next[key as BayouSetting] = v;
    }
    if (next.bayouMinBet > 0 && next.bayouMaxBet > 0 && next.bayouMinBet > next.bayouMaxBet) throw new CasinoError(400, "The min bet can't be above the max bet.");
    for (const key of Object.keys(changes) as BayouSetting[]) {
      if (before[key] === next[key]) continue;
      this.#casino.saveGameSetting(adminId, key, before[key], next[key]);
    }
    return next;
  }

  /** The daily free spin's prizes by symbol. */
  prizes(s = this.settings()): Record<BayouBetSymbol, number> {
    return Object.fromEntries(BAYOU_BET_SYMBOLS.map((k) => [k, s[PRIZE_SETTING[k]]])) as Record<BayouBetSymbol, number>;
  }

  /** The cap on one bet's payout plus bonus: the game's own, the casino-wide one, or the lower of the two. 0 = none. */
  maxPayout(s = this.settings()): number {
    const caps = [s.bayouMaxPayout, this.#casino.setting("maxPayout")].filter((c) => c > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** Whether a player's daily free spin is waiting, and when the next one is. */
  freeSpin(userId: string, s = this.settings()) {
    const t = this.#casino.now();
    const last = this.#casino.freeSpinAt(userId);
    const on = s.bayouEnabled === 1 && s.bayouFreeSpin === 1 && this.#casino.season() !== null;
    const readyAt = last === null ? t : last + s.bayouFreeHours * HOUR_MS;
    return { enabled: on, ready: on && readyAt <= t, readyAt, hours: s.bayouFreeHours, popup: s.bayouPopup === 1, prizes: this.prizes(s), now: t };
  }

  /** What the window needs: the wheel, the multipliers for today's edge, and the free spin. */
  info(userId: string) {
    const s = this.settings();
    const edge = this.#casino.houseEdgeBp();
    return {
      enabled: s.bayouEnabled === 1,
      houseEdgeBp: edge,
      wheel: BAYOU_WHEEL,
      multipliers: bayouMultipliers(edge),
      bonusWheel: bonusWheel(edge),
      respins: BAYOU_RESPINS,
      minBet: s.bayouMinBet,
      maxBet: s.bayouMaxBet,
      maxPayout: this.maxPayout(s),
      spinMs: s.bayouSpinMs,
      freeSpin: this.freeSpin(userId, s),
      balance: this.#casino.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      season: this.#casino.season() !== null,
      theme: this.#casino.theme(),
    };
  }

  /** Takings since a time: the paid wheel, and the daily free spins (paid, never wagered) on their own. */
  takings(sinceMs: number) {
    const rows = this.#casino.takings(sinceMs);
    const empty = (game: string) => ({ game, bets: 0, wagered: 0, paid: 0, bonus: 0, edge: 0 });
    return { wheel: rows.find((r) => r.game === "bayou") ?? empty("bayou"), free: rows.find((r) => r.game === "bayou-free") ?? empty("bayou-free") };
  }

  /** One bet: checks it against the settings, then the casino takes and settles it in one transaction. */
  play(userId: string, input: { chips: BayouChips }, context: { requestId?: string; ip?: string } = {}) {
    const requestId = context.requestId ?? randomUUID();
    const ctx = { requestId, ip: context.ip };
    const s = this.settings();
    const raw = input.chips && typeof input.chips === "object" ? input.chips : {};
    const fields = { chips: raw };
    const reject = (status: number, message: string, reason: string): never => this.#casino.rejectBet(userId, "bayou", status, message, reason, fields, ctx);

    if (s.bayouEnabled !== 1) reject(403, "Bayou Big Wheel is closed right now.", "disabled");
    const chips: BayouChips = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!(BAYOU_BET_SYMBOLS as readonly string[]).includes(k)) reject(400, `Chips go on ${BAYOU_BET_SYMBOLS.join(", ")}.`, "symbol");
      if (!Number.isSafeInteger(v) || (v as number) < 0) reject(400, "Bet whole numbers of credits.", "amount");
      if ((v as number) > 0) chips[k as BayouBetSymbol] = v as number;
    }
    const amount = Object.values(chips).reduce((a, b) => a + b, 0);
    if (amount < 1) reject(400, "Put chips on at least one symbol.", "amount");
    if (!Number.isSafeInteger(amount)) reject(400, "That bet is too large.", "amount");
    if (s.bayouMinBet > 0 && amount < s.bayouMinBet) reject(400, `The smallest Bayou Big Wheel bet is ${s.bayouMinBet.toLocaleString("en")}.`, "minBet");
    if (s.bayouMaxBet > 0 && amount > s.bayouMaxBet) reject(400, `The largest Bayou Big Wheel bet is ${s.bayouMaxBet.toLocaleString("en")}.`, "maxBet");

    const edge = this.#casino.houseEdgeBp();
    return this.#casino.settleBet(
      userId,
      { game: "bayou", amount, houseEdgeBp: edge, maxPayout: this.maxPayout(s), fields: { chips } },
      (seeds) => {
        const r = playBayou(seeds, chips, edge);
        const landed = r.spins.map((x) => x.symbol);
        return {
          multiplierBp: r.multiplierBp,
          payout: r.payout,
          result: r,
          detail: { chips, spins: r.spins },
          log: { chips, landed, bonusBp: r.spins.filter((x) => x.bonus).map((x) => x.bonus!.multiplierBp), respins: r.spins.length - 1 },
        };
      },
      ctx,
    );
  }

  /** The daily free spin: once per `bayouFreeHours`, fixed prizes, no cap, its own ledger line. */
  claimFreeSpin(userId: string, context: { requestId?: string; ip?: string } = {}) {
    const s = this.settings();
    if (s.bayouEnabled !== 1) throw new CasinoError(403, "Bayou Big Wheel is closed right now.");
    if (s.bayouFreeSpin !== 1) throw new CasinoError(403, "The daily free spin is turned off.");
    const edge = this.#casino.houseEdgeBp();
    const prizes = this.prizes(s);
    return this.#casino.settleFreeSpin(
      userId,
      { game: "bayou-free", gapMs: s.bayouFreeHours * HOUR_MS, houseEdgeBp: edge, fields: { prizes } },
      (seeds) => {
        const r = playFreeSpin(seeds, prizes, edge);
        return {
          payout: r.payout,
          result: r,
          detail: { free: true, prizes, spins: r.spins },
          log: { landed: r.spins.map((x) => x.symbol), bonusBp: r.spins.filter((x) => x.bonus).map((x) => x.bonus!.multiplierBp) },
        };
      },
      context,
    );
  }
}

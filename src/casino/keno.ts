import { randomUUID } from "node:crypto";
import { type Casino, CasinoError } from "./casino.ts";
import { floats } from "./fair.ts";
import { BP } from "./plinkko.ts";

/**
 * Keno: the player picks 1-10 numbers from 1-40, the casino draws 10, and
 * the payout depends on how many picks were hit. The tables are our own: for
 * every (picks, risk) they are built from the exact (hypergeometric) odds and
 * scaled so the expected return is 1 - house edge, never more. Risk only
 * changes how that return is spread: low pays small amounts often, high pays
 * nothing for most hit counts and a lot for the rare top ones.
 */

export const KENO_NUMBERS = 40;
export const KENO_DRAWN = 10;
export const KENO_MAX_PICKS = 10;
export const KENO_RISKS = ["classic", "low", "medium", "high"] as const;
export type KenoRisk = (typeof KENO_RISKS)[number];

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
}

/** Ways to draw 10 of 40: 847,660,528. */
const DRAWS = choose(KENO_NUMBERS, KENO_DRAWN);

/** P(h hits) for h = 0..picks: C(picks, h) · C(40 - picks, 10 - h) / C(40, 10). */
export function hitOdds(picks: number): number[] {
  checkPicks(picks);
  return Array.from({ length: picks + 1 }, (_, h) => (choose(picks, h) * choose(KENO_NUMBERS - picks, KENO_DRAWN - h)) / DRAWS);
}

/** The expected return of a table (indexed by hits), as a fraction of the bet. */
export function expectedReturn(table: readonly number[]): number {
  const odds = hitOdds(table.length - 1);
  return table.reduce((sum, bp, h) => sum + (odds[h]! * bp) / BP, 0);
}

/**
 * The shape of each risk level, per number of picks (index 0 = 1 pick):
 * `first` is the fewest hits that pay anything, `top` the multiplier for
 * hitting every pick (at a 1 % edge), and `curve` how steeply the payouts
 * climb between the two. When `first` equals the picks, only a full hit
 * pays, and it pays whatever makes the return right.
 */
const SHAPES: Record<KenoRisk, { first: number[]; top: number[]; curve: number }> = {
  classic: { first: [1, 1, 2, 2, 2, 3, 3, 3, 4, 4], top: [0, 9, 40, 90, 250, 500, 800, 1000, 1500, 2000], curve: 1.6 },
  low: { first: [0, 1, 1, 1, 2, 2, 2, 2, 2, 2], top: [1.8, 4, 10, 22, 40, 60, 100, 150, 200, 300], curve: 1.8 },
  medium: { first: [0, 1, 2, 2, 3, 3, 3, 4, 4, 4], top: [2.8, 13, 50, 140, 400, 800, 1500, 2500, 3500, 5000], curve: 1.5 },
  high: { first: [1, 2, 3, 3, 3, 4, 4, 5, 5, 6], top: [0, 0, 0, 250, 800, 1500, 3000, 5000, 7500, 10000], curve: 1.3 },
};

const cache = new Map<string, number[]>();

/**
 * The table in basis points, indexed by hits (0..picks). Paying entries are
 * rounded to tidy numbers, then what rounding lost is put back into the
 * smaller prizes, most likely first, in whole basis points, so the return is
 * 1 - edge to within 0.005 % of the bet (one basis point of a multiplier
 * times its odds), and never above it.
 */
export function kenoTable(picks: number, risk: KenoRisk, houseEdgeBp: number): number[] {
  checkPicks(picks);
  if (!KENO_RISKS.includes(risk)) throw new RangeError(`risk must be one of ${KENO_RISKS.join(", ")}`);
  const key = `${picks}:${risk}:${houseEdgeBp}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const target = 1 - houseEdgeBp / BP;
  const odds = hitOdds(picks);
  const shape = SHAPES[risk];
  const first = shape.first[picks - 1]!;
  const raw = new Array<number>(picks + 1).fill(0);
  if (first === picks) {
    raw[picks] = target / odds[picks]!;
  } else {
    // Tops move with the edge; the lowest paying entry is found so the return comes out right.
    const top = (shape.top[picks - 1]! * target) / 0.99;
    const fill = (low: number) => {
      for (let h = first; h <= picks; h++) raw[h] = low * (top / low) ** (((h - first) / (picks - first)) ** shape.curve);
      return raw.reduce((s, m, h) => s + odds[h]! * m, 0);
    };
    let lo = 1e-9;
    let hi = top;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2;
      if (fill(mid) < target) lo = mid;
      else hi = mid;
    }
    fill(lo);
    // No partial refunds: anything under 1x pays nothing, and its share of the return goes to the
    // other paying hit counts (scaled up together, so the curve keeps its shape). The top prize
    // only takes it when nothing else pays.
    const refunds = raw.map((m, h) => (h < picks && m > 0 && m < 1 ? h : -1)).filter((h) => h >= 0);
    if (refunds.length) {
      for (const h of refunds) raw[h] = 0;
      const middle = raw.map((m, h) => (h < picks && m > 0 ? h : -1)).filter((h) => h >= 0);
      const short = target - raw.reduce((s, m, h) => s + odds[h]! * m, 0);
      const into = middle.length ? middle : [picks];
      const base = into.reduce((s, h) => s + odds[h]! * raw[h]!, 0);
      for (const h of into) raw[h] = raw[h]! * (1 + short / base);
    }
  }
  const table = raw.map((m) => (m > 0 ? Math.max(BP, tidy(m * BP)) : 0));
  // Over the target after rounding: take it back from the most likely paying entry.
  const paying = table.map((_, h) => h).filter((h) => table[h]! > 0).sort((a, b) => odds[b]! - odds[a]!);
  const over = ((expectedReturn(table) - target) * BP) / odds[paying[0]!]!;
  if (over > 0) table[paying[0]!] = Math.max(BP, table[paying[0]!]! - Math.ceil(over));
  // Prizes of 10x and up stay tidy (40x, not 40.0008x): only the most likely entry and those under 10x take the fix.
  for (const h of paying.filter((h, i) => i === 0 || table[h]! < 10 * BP)) {
    const add = Math.floor(((target - expectedReturn(table)) * BP) / odds[h]! + 1e-9);
    if (add > 0) table[h] = table[h]! + add;
  }
  // Guard against floating point: never above the target.
  while (expectedReturn(table) > target + 1e-12) table[paying.at(-1)!] = table[paying.at(-1)!]! - 1;
  cache.set(key, table);
  return table;
}

/** Every table for an edge: tables[risk][picks] = multipliers in bp by hits. */
export function kenoTables(houseEdgeBp: number): Record<KenoRisk, Record<number, number[]>> {
  const out = {} as Record<KenoRisk, Record<number, number[]>>;
  for (const risk of KENO_RISKS) {
    out[risk] = {};
    for (let picks = 1; picks <= KENO_MAX_PICKS; picks++) out[risk][picks] = kenoTable(picks, risk, houseEdgeBp);
  }
  return out;
}

/** 0.01x steps under 10x, 0.1x under 100x, whole x above. */
function tidy(bp: number): number {
  const step = bp < 10 * BP ? 100 : bp < 100 * BP ? 1000 : BP;
  return Math.max(100, Math.round(bp / step) * step);
}

/**
 * The 10 drawn numbers, in the order they are drawn: a partial Fisher-Yates
 * shuffle of 1..40, one provably fair float per draw. Pure: the verifier in
 * the browser does the same.
 */
export function draw(seeds: { serverSeed: string; clientSeed: string; nonce: number }): number[] {
  const pool = Array.from({ length: KENO_NUMBERS }, (_, i) => i + 1);
  const f = floats(seeds.serverSeed, seeds.clientSeed, seeds.nonce, KENO_DRAWN);
  for (let i = 0; i < KENO_DRAWN; i++) {
    const j = i + Math.floor(f[i]! * (KENO_NUMBERS - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, KENO_DRAWN);
}

export interface KenoRound {
  drawn: number[];
  /** The picks that were drawn, in the order they came out. */
  hits: number[];
  multiplierBp: number;
  payout: number;
}

/** The outcome of one bet. Pure: the verifier runs this too. */
export function playKeno(
  seeds: { serverSeed: string; clientSeed: string; nonce: number },
  bet: { amount: number; picks: readonly number[]; risk: KenoRisk },
  houseEdgeBp: number,
): KenoRound {
  const drawn = draw(seeds);
  const picked = new Set(bet.picks);
  const hits = drawn.filter((n) => picked.has(n));
  const multiplierBp = kenoTable(bet.picks.length, bet.risk, houseEdgeBp)[hits.length]!;
  return { drawn, hits, multiplierBp, payout: Math.floor((bet.amount * multiplierBp) / BP) };
}

function checkPicks(picks: number): void {
  if (!Number.isInteger(picks) || picks < 1 || picks > KENO_MAX_PICKS) throw new RangeError(`picks must be 1-${KENO_MAX_PICKS}`);
}

// ================================================================ the game's rules and settings

/** Keno's settings in the Control Panel, with their defaults. Stored in the casino's settings table. */
export const KENO_SETTINGS = {
  /** 1 = players can play Keno, 0 = the game is closed. */
  kenoEnabled: { default: 1, min: 0, max: 1 },
  /** Which risk levels players may pick (1 = offered). */
  kenoRiskClassic: { default: 1, min: 0, max: 1 },
  kenoRiskLow: { default: 1, min: 0, max: 1 },
  kenoRiskMedium: { default: 1, min: 0, max: 1 },
  kenoRiskHigh: { default: 1, min: 0, max: 1 },
  /** How many numbers a player may pick. */
  kenoMinPicks: { default: 1, min: 1, max: KENO_MAX_PICKS },
  kenoMaxPicks: { default: KENO_MAX_PICKS, min: 1, max: KENO_MAX_PICKS },
  /** Smallest and largest bet; 0 = no limit (off). */
  kenoMinBet: { default: 0, min: 0, max: 1e12 },
  kenoMaxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout one Keno bet may pay, bonuses included; 0 = off (the casino-wide cap still applies if set). */
  kenoMaxPayout: { default: 0, min: 0, max: 1e12 },
  /** Auto-bet on or off, and the most bets one auto run may place (0 = no limit). */
  kenoAutoBet: { default: 1, min: 0, max: 1 },
  kenoMaxAutoBets: { default: 0, min: 0, max: 1e6 },
  /** How long the draw takes to reveal, in milliseconds (all 10 balls), and whether players may skip it with Instant bet. */
  kenoDrawMs: { default: 1500, min: 0, max: 10_000 },
  kenoInstantBet: { default: 1, min: 0, max: 1 },
} as const;
export type KenoSetting = keyof typeof KENO_SETTINGS;
export type KenoSettings = Record<KenoSetting, number>;

const RISK_SETTING: Record<KenoRisk, KenoSetting> = { classic: "kenoRiskClassic", low: "kenoRiskLow", medium: "kenoRiskMedium", high: "kenoRiskHigh" };

export interface KenoBetInput {
  amount: number;
  picks: number[];
  risk: KenoRisk;
  /** Set by the auto-bet: which run, and which bet of it (from 1). */
  auto?: { run: string; index: number };
}

/**
 * Keno's place in the casino: its settings, the checks before a bet, and the
 * bet itself, which the casino takes and settles exactly like a Plinkko drop
 * (one transaction, the same ledger, bonuses, seeds, limits and events).
 */
export class Keno {
  readonly #casino: Casino;

  constructor(casino: Casino) {
    this.#casino = casino;
  }

  setting(key: KenoSetting): number {
    const v = this.#casino.gameSetting(key);
    return typeof v === "number" ? v : KENO_SETTINGS[key].default;
  }

  settings(): KenoSettings {
    return Object.fromEntries(Object.keys(KENO_SETTINGS).map((k) => [k, this.setting(k as KenoSetting)])) as KenoSettings;
  }

  /** Changes several settings at once, all or none. `null` goes back to the default. Each change is an event. */
  setSettings(adminId: string, changes: Partial<Record<string, number | null>>): KenoSettings {
    const before = this.settings();
    const next = { ...before };
    for (const [key, value] of Object.entries(changes)) {
      const spec = KENO_SETTINGS[key as KenoSetting];
      if (!spec) throw new CasinoError(400, `Unknown Keno setting: ${key}`);
      const v = value ?? spec.default;
      if (!Number.isSafeInteger(v) || v < spec.min || v > spec.max) throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      next[key as KenoSetting] = v;
    }
    if (next.kenoMinPicks > next.kenoMaxPicks) throw new CasinoError(400, "The fewest picks can't be more than the most picks.");
    if (next.kenoMinBet > 0 && next.kenoMaxBet > 0 && next.kenoMinBet > next.kenoMaxBet) throw new CasinoError(400, "The min bet can't be above the max bet.");
    if (!KENO_RISKS.some((r) => next[RISK_SETTING[r]] === 1)) throw new CasinoError(400, "Offer at least one risk level.");
    for (const key of Object.keys(changes) as KenoSetting[]) {
      if (before[key] === next[key]) continue;
      this.#casino.saveGameSetting(adminId, key, before[key], next[key]);
    }
    return next;
  }

  /** The risk levels players may pick. */
  risks(s = this.settings()): KenoRisk[] {
    return KENO_RISKS.filter((r) => s[RISK_SETTING[r]] === 1);
  }

  /** The cap on one bet's payout plus bonus: Keno's own, the casino-wide one, or the lower of the two. 0 = none. */
  maxPayout(s = this.settings()): number {
    const caps = [s.kenoMaxPayout, this.#casino.setting("maxPayout")].filter((c) => c > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** What the Keno window needs: the rules and tables for today's settings. */
  info(userId: string) {
    const s = this.settings();
    return {
      enabled: s.kenoEnabled === 1,
      // The casino-wide edge, the same for every game: the tables rescale to it.
      houseEdgeBp: this.#casino.houseEdgeBp(),
      tables: kenoTables(this.#casino.houseEdgeBp()),
      risks: this.risks(s),
      minPicks: s.kenoMinPicks,
      maxPicks: s.kenoMaxPicks,
      minBet: s.kenoMinBet,
      maxBet: s.kenoMaxBet,
      maxPayout: this.maxPayout(s),
      autoBet: s.kenoAutoBet === 1,
      maxAutoBets: s.kenoMaxAutoBets,
      drawMs: s.kenoDrawMs,
      instantBet: s.kenoInstantBet === 1,
      balance: this.#casino.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      season: this.#casino.season() !== null,
      theme: this.#casino.theme(),
    };
  }

  /** Keno's takings since a time: wagered, paid, bonuses and the real edge. */
  takings(sinceMs: number) {
    const row = this.#casino.takings(sinceMs).find((r) => r.game === "keno");
    return row ?? { game: "keno", bets: 0, wagered: 0, paid: 0, bonus: 0, edge: 0 };
  }

  /** One Keno bet: checks it against the settings, then the casino takes and settles it in one transaction. */
  play(userId: string, input: KenoBetInput, context: { requestId?: string; ip?: string } = {}) {
    const requestId = context.requestId ?? randomUUID();
    const ctx = { requestId, ip: context.ip };
    const s = this.settings();
    const fields = { amount: input.amount, picks: input.picks, risk: input.risk, ...(input.auto ? { autoRun: input.auto.run, autoIndex: input.auto.index } : {}) };
    const reject = (status: number, message: string, reason: string): never => this.#casino.rejectBet(userId, "keno", status, message, reason, fields, ctx);

    if (s.kenoEnabled !== 1) reject(403, "Keno is closed right now.", "disabled");
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of credits, 1 or more.", "amount");
    if (s.kenoMinBet > 0 && input.amount < s.kenoMinBet) reject(400, `The smallest Keno bet is ${s.kenoMinBet.toLocaleString("en")}.`, "minBet");
    if (s.kenoMaxBet > 0 && input.amount > s.kenoMaxBet) reject(400, `The largest Keno bet is ${s.kenoMaxBet.toLocaleString("en")}.`, "maxBet");
    const picks = Array.isArray(input.picks) ? input.picks : [];
    if (
      !picks.every((n) => Number.isInteger(n) && n >= 1 && n <= KENO_NUMBERS) ||
      new Set(picks).size !== picks.length ||
      picks.length < s.kenoMinPicks ||
      picks.length > s.kenoMaxPicks
    ) {
      reject(400, `Pick ${s.kenoMinPicks === s.kenoMaxPicks ? s.kenoMinPicks : `${s.kenoMinPicks}-${s.kenoMaxPicks}`} different numbers from 1 to ${KENO_NUMBERS}.`, "picks");
    }
    if (!KENO_RISKS.includes(input.risk) || !this.risks(s).includes(input.risk)) reject(400, `Pick a risk level: ${this.risks(s).join(", ")}.`, "risk");
    if (input.auto) {
      if (s.kenoAutoBet !== 1) reject(403, "Auto-bet is turned off for Keno.", "auto");
      if (!Number.isSafeInteger(input.auto.index) || input.auto.index < 1) reject(400, "Bad auto-bet count.", "auto");
      if (s.kenoMaxAutoBets > 0 && input.auto.index > s.kenoMaxAutoBets) reject(409, `Auto-bet stops at ${s.kenoMaxAutoBets.toLocaleString("en")} bets.`, "autoLimit");
    }

    const sorted = [...picks].sort((a, b) => a - b);
    const edge = this.#casino.houseEdgeBp();
    const bet = this.#casino.settleBet(
      userId,
      { game: "keno", amount: input.amount, houseEdgeBp: edge, maxPayout: this.maxPayout(s), fields },
      (seeds) => {
        const r = playKeno(seeds, { amount: input.amount, picks: sorted, risk: input.risk }, edge);
        return {
          multiplierBp: r.multiplierBp,
          payout: r.payout,
          result: r,
          detail: { picks: sorted, risk: input.risk, drawn: r.drawn, hits: r.hits, ...(input.auto ? { auto: input.auto } : {}) },
          log: {
            picks: sorted,
            pickCount: sorted.length,
            risk: input.risk,
            drawn: r.drawn,
            hits: r.hits,
            hitCount: r.hits.length,
            ...(input.auto ? { autoRun: input.auto.run, autoIndex: input.auto.index } : {}),
          },
        };
      },
      ctx,
    );
    return bet;
  }
}

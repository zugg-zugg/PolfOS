import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { bonusOn, type Casino, CasinoError, vipLevel, vipLevels } from "./casino.ts";
import {
  type Action, ACTIONS, BP, cardName, GUESSES, type Guess, hiloCards, MAX_MARK, multiplierBp, payoutFor, RANKS, rankOf, replay,
  shotChance, shotMultiplierBp, ways, wins,
} from "./hilo.ts";
import { type CasinoStore, InsufficientFunds, type Seed } from "./store.ts";

/**
 * Hilo on the casino's books. The server holds each round: the bet (and a
 * called shot's stake) is taken when it starts, the cards come from the
 * player's seeds and one nonce, and no card is shown before it is turned.
 * One open round per player, which survives a reload. Every action writes an
 * event and a log line.
 *
 * Call your shot: the player names a mark (right guesses in a row) and stakes
 * `shotCostBp` of their bet on it. Until the mark is hit they can't skip or
 * cash out; missing it in any way (a wrong guess, or the round being closed
 * for them) loses the bet and the stake. Hitting it pays the shot's table
 * bonus at once, and that bonus is theirs whatever happens next.
 */

/** Settings admins change in the Control Panel (Casino tab, Hilo), with their defaults. Stored as `hilo.<key>`. */
export const HILO_SETTINGS = {
  /** 1 = open, 0 = closed to new rounds (open rounds can still be finished). */
  enabled: { default: 1, min: 0, max: 1 },
  /** 0 = off. */
  minBet: { default: 0, min: 0, max: 1e12 },
  /** 0 = off. */
  maxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout of one round, called-shot bonus included. 0 = off. Reaching it cashes the round out. Locked on each round when it starts. */
  maxPayout: { default: 0, min: 0, max: 1e12 },
  /** Highest multiplier paid on the main bet, in whole x. 0 = off. Reaching it cashes the round out. Locked on each round when it starts. */
  maxMultiplier: { default: 0, min: 0, max: 1e8 },
  /** Most cards skipped in one round. 0 = no limit. */
  maxSkips: { default: 0, min: 0, max: 10_000 },
  /** A round with no action for this long is settled for the player. 0 = never. */
  staleMinutes: { default: 60, min: 0, max: 7 * 24 * 60 },
  /** Starts, guesses, skips and cash-outs per player per second. */
  actionsPerSecond: { default: 8, min: 1, max: 100 },
  /** 1 = players may call their shot. */
  shotEnabled: { default: 1, min: 0, max: 1 },
  /** A called shot's stake, as a share of the bet, in basis points (2500 = 25 %). */
  shotCostBp: { default: 2500, min: 100, max: 10_000 },
  /** The fewest and most right guesses a player may call. */
  shotMinMark: { default: 2, min: 1, max: MAX_MARK },
  shotMaxMark: { default: 20, min: 1, max: MAX_MARK },
} as const;
export type HiloSetting = keyof typeof HILO_SETTINGS;

export type RoundStatus =
  | "open"
  | "cashout" // the player cashed out
  | "capped" // reached the max multiplier or max payout: cashed out for them
  | "bust" // a wrong guess
  | "stale" // left too long: settled by the stale rule
  | "void" // left too long before any card was played: the bet returned
  | "admin"; // closed by an admin or a season end, by the same rule as stale

export interface Round {
  id: number;
  userId: string;
  amount: number;
  seedId: number;
  nonce: number;
  /** The casino-wide house edge when the round started. */
  houseEdgeBp: number;
  /** The caps when the round started (0 = off), so changing settings never changes an open round. */
  maxMultiplier: number;
  maxPayout: number;
  /** The called shot: 0 = none. Its stake and table multiplier are locked at the start. */
  shotMark: number;
  shotStake: number;
  shotBp: number;
  /** The bonus paid when the mark was hit (0 until then). */
  shotPaid: number;
  shotHitAt: number | null;
  /** Guesses and skips, in order. Card i is face up for action i. */
  actions: Action[];
  status: RoundStatus;
  requestId: string | null;
  ip: string | null;
  betId: number | null;
  startedAt: number;
  updatedAt: number;
  endedAt: number | null;
}

/** How a round ended, sent to the player with every card once it's over. */
export interface RoundResult {
  outcome: Exclude<RoundStatus, "open">;
  cards: number[];
  /** The main bet's multiplier and payout. */
  multiplierBp: number;
  mainPayout: number;
  /** The called-shot bonus (paid when the mark was hit), and whether a pending shot was missed. */
  shotPaid: number;
  shotMissed: boolean;
  /** Everything paid: main payout plus the shot bonus. */
  payout: number;
  /** Everything staked: the bet plus the shot's stake. */
  staked: number;
  /** VIP and full-card bonus paid on top. */
  bonus: number;
  net: number;
  capped: boolean;
  betId: number;
}

interface Context {
  requestId?: string;
  ip?: string;
}

type Pending = [type: string, userId: string | null, data: Record<string, unknown>];

const DAY_MS = 24 * 3600_000;
const shotPending = (r: Pick<Round, "shotMark" | "shotHitAt">) => r.shotMark > 0 && r.shotHitAt === null;

export class HiloGame {
  readonly #store: CasinoStore;
  readonly #casino: Casino;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #recent = new Map<string, number[]>();
  #sweeper: NodeJS.Timeout | undefined;

  constructor(o: { store: CasinoStore; casino: Casino; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#casino = o.casino;
    this.#log = o.log.child({ component: "casino" });
    this.#now = o.now ?? Date.now;
    // Revealing the server seed mid-round would show the cards to come.
    this.#casino.guardSeed((userId) => {
      const open = this.openRound(userId);
      if (!open) return null;
      this.#emit([["bet.rejected", userId, { game: "hilo", action: "seed-rotate", reason: "round-open", roundId: open.id }]]);
      return "Finish your Hilo round before changing seeds.";
    });
    // A season ending settles every open round by the stale rule, so the standings include it.
    this.#casino.onSeasonEnd((at) => {
      for (const r of this.#rounds("WHERE status = 'open'")) this.#close(r.id, "admin", { reason: "season-end" }, at);
    });
  }

  // ---- settings ----

  setting(key: HiloSetting): number {
    const v = this.#store.setting(`hilo.${key}`);
    return typeof v === "number" ? v : HILO_SETTINGS[key].default;
  }

  settings(): Record<HiloSetting, number> {
    return Object.fromEntries(Object.keys(HILO_SETTINGS).map((k) => [k, this.setting(k as HiloSetting)])) as Record<HiloSetting, number>;
  }

  /** Changes a setting. `null` goes back to the default. */
  setSetting(adminId: string, key: HiloSetting, value: number | null): void {
    const spec = HILO_SETTINGS[key];
    if (!spec) throw new CasinoError(400, "Unknown Hilo setting.");
    const next = value ?? spec.default;
    if (!Number.isSafeInteger(next) || next < spec.min || next > spec.max) throw new CasinoError(400, `Hilo ${key} must be a whole number from ${spec.min} to ${spec.max}.`);
    const s = { ...this.settings(), [key]: next };
    if (s.shotMinMark > s.shotMaxMark) throw new CasinoError(400, "The shortest call can't be more than the longest call.");
    if (s.maxBet > 0 && s.minBet > s.maxBet) throw new CasinoError(400, "The min bet can't be more than the max bet.");
    const before = this.setting(key);
    this.#store.setSetting(`hilo.${key}`, next);
    this.#emit([[`settings.hilo.${key}`, adminId, { game: "hilo", key, before, after: next }]]);
  }

  /** The max payout a new round gets: the lower of Hilo's own and the casino-wide one, as for every bet. 0 = off. */
  maxPayout(): number {
    const caps = [this.setting("maxPayout"), this.#casino.setting("maxPayout")].filter((x) => x > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** The called-shot table at today's edge: what each mark pays per chip staked, and the best-play chance of hitting it. */
  shotTable(edge = this.#casino.houseEdgeBp()) {
    const s = this.settings();
    return Array.from({ length: s.shotMaxMark - s.shotMinMark + 1 }, (_, i) => {
      const mark = s.shotMinMark + i;
      return { mark, multiplierBp: shotMultiplierBp(mark, edge), chance: shotChance(mark) };
    });
  }

  /** What the game window needs: the rules, the called-shot table at today's edge, and the player's open round. */
  state(userId: string) {
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const s = this.settings();
    const open = this.openRound(userId);
    return {
      enabled: s.enabled === 1,
      houseEdgeBp: this.#casino.houseEdgeBp(),
      minBet: s.minBet,
      maxBet: s.maxBet,
      maxPayout: this.maxPayout(),
      maxMultiplier: s.maxMultiplier,
      maxSkips: s.maxSkips,
      staleMinutes: s.staleMinutes,
      shot: { enabled: s.shotEnabled === 1, costBp: s.shotCostBp, minMark: s.shotMinMark, maxMark: s.shotMaxMark, table: this.shotTable() },
      balance: this.#store.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      round: open ? this.#view(open) : null,
    };
  }

  // ---- playing ----

  /** Takes the bet (and the called shot's stake) and turns the first card. */
  start(userId: string, input: { amount: number; shot?: number }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const reject = this.#rejecter(userId, "start", requestId, ctx, input);
    const s = this.settings();
    const mark = input.shot ?? 0;
    if (s.enabled !== 1) reject(403, "Hilo is closed right now. Try again later.", "disabled");
    if (!this.#store.activeSeason()) reject(409, "This season is over. The next one starts soon!", "season");
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of chips, 1 or more.", "amount");
    if (s.minBet > 0 && input.amount < s.minBet) reject(400, `The smallest bet is ${s.minBet.toLocaleString("en")} chips.`, "min-bet");
    if (s.maxBet > 0 && input.amount > s.maxBet) reject(400, `The biggest bet is ${s.maxBet.toLocaleString("en")} chips.`, "max-bet");
    if (mark !== 0) {
      if (s.shotEnabled !== 1) reject(403, "Calling your shot is switched off right now.", "shot-off");
      if (!Number.isInteger(mark) || mark < s.shotMinMark || mark > s.shotMaxMark) reject(400, `Call ${s.shotMinMark} to ${s.shotMaxMark} right guesses.`, "shot-mark");
      if (payoutFor(input.amount, s.shotCostBp) < 1) reject(400, "Bet more to call your shot: its stake would be under 1 chip.", "shot-stake");
    }
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many rounds at once.", "rate");
    if (this.openRound(userId)) reject(409, "You already have a round going. Finish it first.", "round-open");
    this.#casino.seeds(userId); // makes sure the player has seeds
    const pending: Pending[] = [];
    const round = this.#guarded(userId, "start", requestId, ctx, input, () =>
      this.#store.tx(() => this.#begin(userId, input.amount, mark, requestId, ctx, t, pending)),
    );
    this.#emit(pending);
    return this.#view(round);
  }

  /** Guesses the next card. A wrong guess ends the round; so do the caps. Hitting a called mark pays its bonus. */
  guess(userId: string, input: { roundId?: number; guess: Guess }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick();
    this.sweepStale();
    const reject = this.#rejecter(userId, "guess", requestId, ctx, input);
    const refuse = this.#rejecter(userId, "guess", requestId, ctx, input, true);
    if (!(GUESSES as readonly string[]).includes(input.guess)) reject(400, "Guess higher, lower or same.", "guess");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "guess", requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.#mine(userId, input.roundId, refuse);
        const cards = this.#cards(round, round.actions.length + 2);
        const from = cards.at(-2)!;
        const to = cards.at(-1)!;
        const w = ways(rankOf(from), input.guess);
        if (w === 0) return refuse(400, `You can't guess ${input.guess} on ${cardName(from)}.`, "guess-not-offered");
        return this.#play(round, input.guess, from, to, w, requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  /** Turns the next card without a guess. Off while a called shot is pending. */
  skip(userId: string, input: { roundId?: number } = {}, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick();
    this.sweepStale();
    const reject = this.#rejecter(userId, "skip", requestId, ctx, input);
    const refuse = this.#rejecter(userId, "skip", requestId, ctx, input, true);
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "skip", requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.#mine(userId, input.roundId, refuse);
        if (shotPending(round)) return refuse(409, `No skipping until you hit your called shot (${this.#rightGuesses(round)}/${round.shotMark}).`, "skip-shot");
        const most = this.setting("maxSkips");
        const skips = round.actions.filter((a) => a === "skip").length;
        if (most > 0 && skips >= most) return refuse(409, `You can skip at most ${most.toLocaleString("en")} cards in one round.`, "skip-limit");
        const cards = this.#cards(round, round.actions.length + 2);
        return this.#play(round, "skip", cards.at(-2)!, cards.at(-1)!, 0, requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  /** Cashes out at the multiplier reached. Needs one right guess, and a called shot hit first. */
  cashOut(userId: string, input: { roundId?: number } = {}, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick();
    this.sweepStale();
    const reject = this.#rejecter(userId, "cashout", requestId, ctx, input);
    const refuse = this.#rejecter(userId, "cashout", requestId, ctx, input, true);
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "cashout", requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.#mine(userId, input.roundId, refuse);
        if (shotPending(round)) return refuse(409, `You called ${round.shotMark}: no cashing out until you hit it (${this.#rightGuesses(round)}/${round.shotMark}).`, "cashout-shot");
        if (this.#rightGuesses(round) === 0) return refuse(409, "Make at least one right guess before cashing out.", "no-guesses");
        return this.#settle(round, "cashout", requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  // ---- stale rounds and admins ----

  /**
   * Settles rounds left alone past the stale timeout. With nothing played the
   * bet is returned; with right guesses, they get the cash-out they had
   * reached (no more risk is taken for them). A called shot not yet hit is
   * missed: the bet and the stake are lost, as the player agreed when calling it.
   */
  sweepStale(): number {
    const minutes = this.setting("staleMinutes");
    if (minutes <= 0) return 0;
    const t = this.#now();
    const stale = this.#rounds("WHERE status = 'open' AND updated_at <= ?", t - minutes * 60_000);
    for (const r of stale) this.#close(r.id, "stale", { reason: "stale", idleMs: t - r.updatedAt });
    return stale.length;
  }

  /** Settles a player's open round now, by the stale rule. */
  adminClose(adminId: string, roundId: number) {
    const r = this.#rounds("WHERE id = ?", roundId)[0];
    if (!r || r.status !== "open") throw new CasinoError(404, "That round isn't open.");
    return this.#close(roundId, "admin", { reason: "admin", adminId });
  }

  /** Checks for stale rounds every minute. Call once, from the portal's main. */
  startSweeper(everyMs = 60_000): void {
    this.#sweeper ??= setInterval(() => {
      try {
        this.sweepStale();
      } catch (error) {
        this.#log.error({ err: error, event: "hilo.sweep.error" }, "casino: hilo sweep failed");
      }
    }, everyMs);
    this.#sweeper.unref();
  }

  stopSweeper(): void {
    clearInterval(this.#sweeper);
    this.#sweeper = undefined;
  }

  /** For the Control Panel: the settings, Hilo takings, called-shot results and the open rounds. */
  admin() {
    this.#casino.tick();
    this.sweepStale();
    const t = this.#now();
    const takings = (since: number) => {
      const r = this.#store.takings(since).find((x) => x.game === "hilo") ?? { game: "hilo", bets: 0, wagered: 0, paid: 0, bonus: 0 };
      return { ...r, edge: r.wagered ? 1 - (r.paid + r.bonus) / r.wagered : 0 };
    };
    const shots = (since: number) => {
      const r = this.#store.db
        .prepare(
          `SELECT count(*) AS rounds, coalesce(sum(shot_hit_at IS NOT NULL), 0) AS hits, coalesce(sum(shot_stake), 0) AS staked, coalesce(sum(shot_paid), 0) AS paid
           FROM hilo_rounds WHERE shot_mark > 0 AND status != 'open' AND started_at >= ?`,
        )
        .get(since) as { rounds: number; hits: number; staked: number; paid: number };
      return { ...r, edge: r.staked ? 1 - r.paid / r.staked : 0 };
    };
    const seasonStart = this.#store.activeSeason()?.startsAt ?? t;
    const open = this.#rounds("WHERE status = 'open' ORDER BY started_at");
    const s = this.settings();
    return {
      settings: s,
      defaults: Object.fromEntries(Object.entries(HILO_SETTINGS).map(([k, v]) => [k, v.default])),
      houseEdgeBp: this.#casino.houseEdgeBp(),
      shotTable: this.shotTable(),
      takings: { day: takings(t - DAY_MS), week: takings(t - 7 * DAY_MS), season: takings(seasonStart), all: takings(0) },
      shots: { day: shots(t - DAY_MS), week: shots(t - 7 * DAY_MS), season: shots(seasonStart), all: shots(0) },
      outcomes: this.#store.db
        .prepare("SELECT status, count(*) AS rounds FROM hilo_rounds WHERE status != 'open' GROUP BY status")
        .all() as { status: string; rounds: number }[],
      open: open.map((r) => ({ ...this.#view(r), userId: r.userId, name: this.#store.player(r.userId)?.name ?? r.userId })),
      atRisk: open.reduce((sum, r) => sum + r.amount + (shotPending(r) ? r.shotStake : 0), 0),
    };
  }

  openRound(userId: string): Round | undefined {
    return this.#rounds("WHERE user_id = ? AND status = 'open'", userId)[0];
  }

  round(id: number): Round | undefined {
    return this.#rounds("WHERE id = ?", id)[0];
  }

  // ---- inside ----

  /** The player's open round, or a refusal if it's gone (stale, another tab) or isn't the one they mean. */
  #mine(userId: string, roundId: number | undefined, refuse: (s: number, m: string, r: string) => never): Round {
    const round = this.openRound(userId);
    if (!round || (roundId !== undefined && round.id !== roundId)) return refuse(409, "That round is over. Start a new one.", "no-round");
    return round;
  }

  #begin(userId: string, amount: number, mark: number, requestId: string, ctx: Context, t: number, pending: Pending[]): Round {
    const seed = this.#store.activeSeed(userId)!;
    // The casino-wide edge, the caps and the shot's price and table are locked on the round now.
    const edge = this.#casino.houseEdgeBp();
    const maxMultiplier = this.setting("maxMultiplier");
    const maxPayout = this.maxPayout();
    const shotStake = mark > 0 ? payoutFor(amount, this.setting("shotCostBp")) : 0;
    const shotBp = mark > 0 ? shotMultiplierBp(mark, edge) : 0;
    const before = this.#store.balance(userId);
    const nonce = this.#store.takeNonce(seed.id);
    const id = Number(
      this.#store.db
        .prepare(
          `INSERT INTO hilo_rounds (user_id, amount, seed_id, nonce, house_edge_bp, max_multiplier, max_payout, shot_mark, shot_stake, shot_bp, status, request_id, ip, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
        )
        .run(userId, amount, seed.id, nonce, edge, maxMultiplier, maxPayout, mark, shotStake, shotBp, requestId, ctx.ip ?? null, t, t).lastInsertRowid,
    );
    let after = this.#store.move(userId, -amount, "bet", `hilo:${id}`, t);
    if (shotStake > 0) after = this.#store.move(userId, -shotStake, "bet", `hilo:${id}:shot`, t);
    const round = this.round(id)!;
    const first = this.#cards(round, 1)[0]!;
    pending.push([
      "hilo.start",
      userId,
      {
        ...this.#fields(round, seed), requestId, card: first, cardName: cardName(first), multiplierBp: BP,
        ...(mark > 0 ? { shotPayout: this.#shotPayout(round) } : {}), staked: amount + shotStake, balanceBefore: before, balanceAfter: after, ip: ctx.ip,
      },
    ]);
    return round;
  }

  /** Plays a guess or a skip from `from` to `to`. Returns the round's view (with the result if it ended). Call inside tx(). */
  #play(round: Round, action: Action, from: number, to: number, w: number, requestId: string, ctx: Context, t: number, pending: Pending[]) {
    const seed = this.#store.seed(round.seedId)!;
    const actions = [...round.actions, action];
    const win = action === "skip" || wins(rankOf(from), action, rankOf(to));
    const step = { action, from, to, fromName: cardName(from), toName: cardName(to), ways: w, chance: w / RANKS, win };
    if (!win) return this.#settle({ ...round, actions }, "bust", requestId, ctx, t, pending, { ...step, card: actions.length });

    this.#store.db.prepare("UPDATE hilo_rounds SET actions = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(actions), t, round.id);
    let next: Round = { ...round, actions, updatedAt: t };
    const balance = this.#store.balance(round.userId);
    const winWays = this.#replay(next).winWays;
    const right = winWays.length;
    const now = this.#pay(next, winWays);
    pending.push([
      action === "skip" ? "hilo.skip" : "hilo.guess",
      round.userId,
      {
        ...this.#fields(next, seed), requestId, ...step, card: actions.length, guesses: right, skips: actions.length - right,
        multiplierBp: now.bp, payout: now.payout, capped: now.capped, balanceBefore: balance, balanceAfter: balance, ip: ctx.ip,
      },
    ]);
    // The called mark is hit: its bonus is paid now and kept whatever happens next.
    if (action !== "skip" && shotPending(next) && right >= next.shotMark) {
      const bonus = this.#shotPayout(next);
      const after = this.#store.move(round.userId, bonus, "payout", `hilo:${round.id}:shot`, t);
      this.#store.db.prepare("UPDATE hilo_rounds SET shot_paid = ?, shot_hit_at = ? WHERE id = ?").run(bonus, t, round.id);
      next = { ...next, shotPaid: bonus, shotHitAt: t };
      pending.push([
        "hilo.shot",
        round.userId,
        {
          ...this.#fields(next, seed), requestId, guesses: right, shotPaid: bonus, shotNet: bonus - next.shotStake,
          durationMs: t - round.startedAt, balanceBefore: balance, balanceAfter: after, ip: ctx.ip,
        },
      ]);
    }
    // At a cap, more cards can only add risk, so the round is cashed out for the player (once any shot is decided).
    const capped = this.#pay(next, winWays);
    if (capped.capped && !shotPending(next)) return this.#settle(next, "capped", requestId, ctx, t, pending);
    return this.#view(next);
  }

  /** What the shot pays when its mark is hit, within the round's max payout. */
  #shotPayout(round: Pick<Round, "shotStake" | "shotBp" | "maxPayout">): number {
    const pay = payoutFor(round.shotStake, round.shotBp);
    return round.maxPayout > 0 ? Math.min(pay, round.maxPayout) : pay;
  }

  /** The main bet's multiplier and payout after right guesses winning on `winWays` ranks, with the caps locked on the round. */
  #pay(round: Round, winWays: readonly number[]) {
    let bp = multiplierBp(winWays, round.houseEdgeBp);
    let capped = false;
    const capX = round.maxMultiplier;
    if (capX > 0 && bp >= capX * BP) {
      bp = capX * BP;
      capped = true;
    }
    let payout = payoutFor(round.amount, bp);
    // The max payout covers the whole round: what the shot already paid comes off it.
    if (round.maxPayout > 0) {
      const room = Math.max(0, round.maxPayout - round.shotPaid);
      if (payout >= room) {
        payout = room;
        capped = true;
      }
    }
    return { bp, payout, capped };
  }

  /** Ends a round, pays what it earned, and records it as one bet. Call inside tx(). */
  #settle(round: Round, status: Exclude<RoundStatus, "open">, requestId: string, ctx: Context, t: number, pending: Pending[], extra: Record<string, unknown> = {}) {
    const seed = this.#store.seed(round.seedId)!;
    const { steps, winWays } = this.#replay(round);
    const cards = this.#cards(round, round.actions.length + 1);
    // A called shot still pending when the round ends was missed: the main bet goes with it.
    const shotMissed = shotPending(round);
    let bp = 0;
    let mainPayout = 0;
    let capped = false;
    if (status === "void") {
      bp = BP;
      mainPayout = round.amount;
    } else if (status !== "bust" && !shotMissed) {
      ({ bp, payout: mainPayout, capped } = this.#pay(round, winWays));
    }
    const staked = round.amount + round.shotStake;
    const payout = mainPayout + round.shotPaid;
    const before = this.#store.balance(round.userId);
    let after = mainPayout > 0 ? this.#store.move(round.userId, mainPayout, "payout", `hilo:${round.id}${status === "void" ? ":void" : ""}`, t) : before;
    // VIP and full-card bonuses on a win, as in the other games: a share of the round's profit, paid as
    // its own ledger line (so the round itself still verifies), and within the max payout.
    const cs = this.#casino.settings();
    const p = this.#store.player(round.userId);
    const vip = vipLevel(p?.xp ?? 0, vipLevels(cs));
    const fullCardBp = p?.bonusUntil != null && p.bonusUntil > t ? cs.fullCardBonusBp : 0;
    let bonus = bonusOn(payout - staked, vip.bonusBp + fullCardBp);
    if (round.maxPayout > 0) bonus = Math.min(bonus, Math.max(0, round.maxPayout - payout));
    const bonusDetail = bonus > 0 ? { amount: bonus, vip: vip.level, vipBp: vip.bonusBp, fullCardBp } : null;
    if (bonus > 0) after = this.#store.move(round.userId, bonus, "bonus", `hilo:${round.id}`, t);
    const shot = round.shotMark > 0
      ? { mark: round.shotMark, stake: round.shotStake, multiplierBp: round.shotBp, hit: round.shotHitAt !== null, paid: round.shotPaid }
      : null;
    // With a called shot the bet is the bet plus the stake, so its multiplier is the whole round's.
    const betBp = shot ? Number((BigInt(payout) * BigInt(BP)) / BigInt(staked)) : bp;
    const bet = this.#store.addBet({
      userId: round.userId,
      game: "hilo",
      amount: staked,
      payout,
      multiplierBp: betBp,
      detail: {
        roundId: round.id, amount: round.amount, cards, actions: round.actions, outcome: status, guesses: winWays.length,
        mainMultiplierBp: bp, mainPayout, ...(shot ? { shot } : {}), ...(shotMissed ? { shotMissed: true } : {}),
        ...(capped ? { capped: true } : {}), ...(bonusDetail ? { bonus: bonusDetail } : {}),
      },
      seedId: round.seedId,
      nonce: round.nonce,
      houseEdgeBp: round.houseEdgeBp,
      bonus,
      balanceAfter: after,
      at: t,
    });
    this.#store.db
      .prepare("UPDATE hilo_rounds SET status = ?, actions = ?, bet_id = ?, updated_at = ?, ended_at = ? WHERE id = ?")
      .run(status, JSON.stringify(round.actions), bet.id, t, t, round.id);
    const type = status === "bust" ? "hilo.bust" : status === "void" ? "hilo.void" : status === "cashout" ? "hilo.cashout" : "hilo.autocashout";
    pending.push([
      type,
      round.userId,
      {
        ...this.#fields(round, seed), requestId, betId: bet.id, outcome: status, cards, cardNames: cards.map(cardName), actions: round.actions,
        guesses: winWays.length, skips: steps.filter((s) => s.action === "skip").length, multiplierBp: bp, mainPayout, shotPaid: round.shotPaid, shotMissed,
        payout, staked, bonus, bonusVip: bonusDetail?.vip ?? null, bonusVipBp: bonusDetail?.vipBp ?? 0, bonusFullCardBp: bonusDetail?.fullCardBp ?? 0,
        net: payout + bonus - staked, capped, balanceBefore: before, balanceAfter: after, durationMs: t - round.startedAt, ip: ctx.ip, ...extra,
      },
    ]);
    if (bonusDetail) pending.push(["bet.bonus", round.userId, { game: "hilo", requestId, roundId: round.id, betId: bet.id, profit: payout - staked, ...bonusDetail }]);
    const ended: Round = { ...round, status, betId: bet.id, endedAt: t, updatedAt: t };
    const result: RoundResult = {
      outcome: status, cards, multiplierBp: bp, mainPayout, shotPaid: round.shotPaid, shotMissed, payout, staked, bonus,
      net: payout + bonus - staked, capped, betId: bet.id,
    };
    return { ...this.#view(ended), result, balance: after };
  }

  /** Settles an open round by the stale rule, in its own transaction. */
  #close(roundId: number, status: "stale" | "admin", extra: Record<string, unknown>, at?: number) {
    const pending: Pending[] = [];
    const t = at ?? this.#now();
    const out = this.#store.tx(() => {
      const r = this.round(roundId);
      if (!r || r.status !== "open") return null;
      return this.#settle(r, r.actions.length === 0 ? "void" : status, randomUUID(), { ip: r.ip ?? undefined }, t, pending, extra);
    });
    this.#emit(pending);
    return out;
  }

  /** The round's cards so far: never one past the face-up card while it's open. */
  #cards(r: Round, count: number): number[] {
    const seed = this.#store.seed(r.seedId)!;
    return hiloCards({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: r.nonce }, count);
  }

  #replay(r: Round) {
    return replay(this.#cards(r, r.actions.length + 1), r.actions);
  }

  #rightGuesses(r: Round): number {
    return this.#replay(r).winWays.length;
  }

  /** The round as the player may see it: the cards turned so far, and the odds and multiplier of each guess on offer. */
  #view(r: Round) {
    const cards = this.#cards(r, r.actions.length + 1);
    const { steps, winWays } = replay(cards, r.actions);
    const open = r.status === "open";
    const card = cards.at(-1)!;
    const now = this.#pay(r, winWays);
    const pendingShot = shotPending(r);
    const stale = this.setting("staleMinutes");
    const maxSkips = this.setting("maxSkips");
    const skips = steps.filter((s) => s.action === "skip").length;
    // The main multiplier after each step, for the card trail.
    let acc: number[] = [];
    const trail = steps.map((s) => {
      if (s.action !== "skip" && s.win) acc = [...acc, s.ways];
      return { ...s, multiplierBp: multiplierBp(acc, r.houseEdgeBp) };
    });
    return {
      id: r.id,
      amount: r.amount,
      status: r.status,
      nonce: r.nonce,
      /** Locked when the round started. */
      houseEdgeBp: r.houseEdgeBp,
      maxMultiplier: r.maxMultiplier,
      maxPayout: r.maxPayout,
      /** Every card turned so far; the last is face up. */
      cards,
      card,
      steps: trail,
      guesses: winWays.length,
      skips,
      multiplierBp: open ? now.bp : null,
      payout: open ? now.payout : null,
      /** The guesses on offer on the face-up card, with their chance and the multiplier a right one would bring. */
      options: open
        ? GUESSES.flatMap((g) => {
          const w = ways(rankOf(card), g);
          return w === 0 ? [] : [{ guess: g, ways: w, chance: w / RANKS, multiplierBp: this.#pay(r, [...winWays, w]).bp }];
        })
        : [],
      canSkip: open && !pendingShot && (maxSkips === 0 || skips < maxSkips),
      canCashOut: open && !pendingShot && winWays.length > 0,
      shot: r.shotMark > 0
        ? { mark: r.shotMark, stake: r.shotStake, multiplierBp: r.shotBp, payout: this.#shotPayout(r), chance: shotChance(r.shotMark), hit: r.shotHitAt !== null, paid: r.shotPaid, progress: Math.min(winWays.length, r.shotMark) }
        : null,
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
      staleAt: open && stale > 0 ? r.updatedAt + stale * 60_000 : null,
      result: null as RoundResult | null,
      balance: this.#store.balance(r.userId),
    };
  }

  #fields(r: Round, seed: Seed) {
    return {
      game: "hilo", roundId: r.id, amount: r.amount, seedId: seed.id, serverHash: seed.serverHash, clientSeed: seed.clientSeed, nonce: r.nonce,
      houseEdgeBp: r.houseEdgeBp, maxMultiplier: r.maxMultiplier, maxPayout: r.maxPayout,
      shotMark: r.shotMark, shotStake: r.shotStake, shotBp: r.shotBp,
    };
  }

  /**
   * Refuses an action and records why. Inside a transaction pass `deferred`:
   * the event is written after the rollback, by #guarded, so it isn't lost.
   */
  #rejecter(userId: string, action: string, requestId: string, ctx: Context, input: object, deferred = false) {
    return (status: number, message: string, reason: string): never => {
      const event: Pending = ["bet.rejected", userId, { game: "hilo", action, requestId, reason, ...input, ip: ctx.ip }];
      if (deferred) throw new Rejection(status, message, event);
      this.#emit([event]);
      throw new CasinoError(status, message);
    };
  }

  /** Runs a transaction, turning a short balance into a refusal and logging anything unexpected. */
  #guarded<T>(userId: string, action: string, requestId: string, ctx: Context, input: object, fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof Rejection) {
        this.#emit([error.event]);
        throw new CasinoError(error.status, error.message);
      }
      if (error instanceof CasinoError) throw error;
      if (error instanceof InsufficientFunds) return this.#rejecter(userId, action, requestId, ctx, input)(409, "Not enough chips.", "funds");
      if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
        return this.#rejecter(userId, action, requestId, ctx, input)(409, "You already have a round going. Finish it first.", "round-open");
      }
      this.#emit([["bet.error", userId, { game: "hilo", action, requestId, error: (error as Error).message, ...input, ip: ctx.ip }]]);
      throw error;
    }
  }

  #tooFast(userId: string, t: number): boolean {
    const limit = this.setting("actionsPerSecond");
    const recent = (this.#recent.get(userId) ?? []).filter((at) => t - at < 1000);
    if (recent.length >= limit) return true;
    recent.push(t);
    this.#recent.set(userId, recent);
    if (this.#recent.size > 10_000) this.#recent.clear();
    return false;
  }

  #rounds(rest: string, ...args: unknown[]): Round[] {
    return (
      this.#store.db
        .prepare(
          `SELECT id, user_id AS userId, amount, seed_id AS seedId, nonce, house_edge_bp AS houseEdgeBp, max_multiplier AS maxMultiplier, max_payout AS maxPayout,
                  shot_mark AS shotMark, shot_stake AS shotStake, shot_bp AS shotBp, shot_paid AS shotPaid, shot_hit_at AS shotHitAt, actions, status,
                  request_id AS requestId, ip, bet_id AS betId, started_at AS startedAt, updated_at AS updatedAt, ended_at AS endedAt
           FROM hilo_rounds ${rest}`,
        )
        .all(...args) as (Omit<Round, "actions"> & { actions: string })[]
    ).map((r) => ({ ...r, actions: (JSON.parse(r.actions) as string[]).filter((a): a is Action => ACTIONS.includes(a as Action)) }));
  }

  /** Every event goes to the database and to the log, with the same fields (as in casino.ts). */
  #emit(pending: Pending[]): void {
    for (const [type, userId, data] of pending) {
      const id = this.#store.addEvent(this.#now(), type, userId, data);
      this.#log.info({ event: type, eventId: id, user: userId, ...data }, `casino: ${type}`);
    }
  }
}

/** A refusal from inside a transaction: its event is written once the transaction has rolled back. */
class Rejection extends CasinoError {
  readonly event: Pending;
  constructor(status: number, message: string, event: Pending) {
    super(status, message);
    this.event = event;
  }
}

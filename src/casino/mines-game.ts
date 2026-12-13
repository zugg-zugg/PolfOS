import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { bonusOn, type Casino, CasinoError, vipLevel, vipLevels } from "./casino.ts";
import { BP, MAX_MINES, MIN_MINES, mineTiles, multiplierBp, multiplierTable, payoutFor, safeChance, TILES, validTile } from "./mines.ts";
import { type CasinoStore, InsufficientFunds, type Seed } from "./store.ts";

/**
 * Mines on the casino's books. The server holds each round: the bet is taken
 * when it starts, the layout comes from the player's seeds and one nonce, and
 * it never leaves the server until the round ends. One open round per player,
 * which survives a reload. Every action writes an event and a log line.
 */

/** Settings admins change in the Control Panel (Casino tab, Mines), with their defaults. Stored as `mines.<key>`. */
export const MINES_SETTINGS = {
  /** 1 = open, 0 = closed to new rounds (open rounds can still be finished). */
  enabled: { default: 1, min: 0, max: 1 },
  minMines: { default: MIN_MINES, min: MIN_MINES, max: MAX_MINES },
  maxMines: { default: MAX_MINES, min: MIN_MINES, max: MAX_MINES },
  /** What the mines picker starts on. */
  defaultMines: { default: 3, min: MIN_MINES, max: MAX_MINES },
  /** 0 = off. */
  minBet: { default: 0, min: 0, max: 1e12 },
  /** 0 = off. */
  maxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout of one round. 0 = off. Reaching it cashes the round out. Locked on each round when it starts. */
  maxPayout: { default: 0, min: 0, max: 1e12 },
  /** Highest multiplier paid, in whole x. 0 = off. Reaching it cashes the round out. Locked on each round when it starts. */
  maxMultiplier: { default: 0, min: 0, max: 1e8 },
  /** A round with no action for this long is settled for the player. 0 = never. */
  staleMinutes: { default: 60, min: 0, max: 7 * 24 * 60 },
  /** 1 = players may use auto-bet. */
  autoBet: { default: 1, min: 0, max: 1 },
  /** Most rounds one auto-bet run may play. */
  maxAutoRounds: { default: 1000, min: 1, max: 100_000 },
  /** Starts, reveals and cash-outs per player per second. */
  actionsPerSecond: { default: 8, min: 1, max: 100 },
} as const;
export type MinesSetting = keyof typeof MINES_SETTINGS;

export type RoundStatus =
  | "open"
  | "cashout" // the player cashed out
  | "cleared" // every safe tile turned: cashed out for them
  | "capped" // reached the max multiplier or max payout: cashed out for them
  | "bust" // hit a mine
  | "stale" // left too long: cashed out at the multiplier reached
  | "void" // left too long before any tile: bet returned
  | "admin"; // closed by an admin, by the same rule as stale

export interface Round {
  id: number;
  userId: string;
  amount: number;
  mines: number;
  seedId: number;
  nonce: number;
  /** The casino-wide house edge when the round started. */
  houseEdgeBp: number;
  /** The caps when the round started (0 = off), so changing settings never changes an open round. */
  maxMultiplier: number;
  maxPayout: number;
  /** Tiles turned, in order. */
  revealed: number[];
  status: RoundStatus;
  auto: boolean;
  requestId: string | null;
  ip: string | null;
  betId: number | null;
  startedAt: number;
  updatedAt: number;
  endedAt: number | null;
}

/** How a round ended, sent to the player with the board once it's over. */
export interface RoundResult {
  outcome: Exclude<RoundStatus, "open">;
  mineTiles: number[];
  bustTile: number | null;
  multiplierBp: number;
  payout: number;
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

export class MinesGame {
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
    // Revealing the server seed mid-round would show where the mines are.
    this.#casino.guardSeed((userId) => {
      const open = this.openRound(userId);
      if (!open) return null;
      this.#emit([["bet.rejected", userId, { game: "mines", action: "seed-rotate", reason: "round-open", roundId: open.id }]]);
      return "Finish your Mines round before changing seeds.";
    });
    // A season ending settles every open round by the stale rule, so the standings include it.
    this.#casino.onSeasonEnd((at) => {
      for (const r of this.#rounds("WHERE status = 'open'")) this.#close(r.id, "admin", { reason: "season-end" }, at);
    });
  }

  // ---- settings ----

  setting(key: MinesSetting): number {
    const v = this.#store.setting(`mines.${key}`);
    return typeof v === "number" ? v : MINES_SETTINGS[key].default;
  }

  settings(): Record<MinesSetting, number> {
    return Object.fromEntries(Object.keys(MINES_SETTINGS).map((k) => [k, this.setting(k as MinesSetting)])) as Record<MinesSetting, number>;
  }

  /** Changes a setting. `null` goes back to the default. */
  setSetting(adminId: string, key: MinesSetting, value: number | null): void {
    const spec = MINES_SETTINGS[key];
    if (!spec) throw new CasinoError(400, "Unknown Mines setting.");
    const next = value ?? spec.default;
    if (!Number.isSafeInteger(next) || next < spec.min || next > spec.max) throw new CasinoError(400, `Mines ${key} must be a whole number from ${spec.min} to ${spec.max}.`);
    const s = { ...this.settings(), [key]: next };
    if (s.minMines > s.maxMines) throw new CasinoError(400, "The fewest mines can't be more than the most mines.");
    if (s.maxBet > 0 && s.minBet > s.maxBet) throw new CasinoError(400, "The min bet can't be more than the max bet.");
    const before = this.setting(key);
    this.#store.setSetting(`mines.${key}`, next);
    this.#emit([[`settings.mines.${key}`, adminId, { game: "mines", key, before, after: next }]]);
  }

  /** The max payout a new round gets: the lower of Mines' own and the casino-wide one, as for every bet. 0 = off. */
  maxPayout(): number {
    const caps = [this.setting("maxPayout"), this.#casino.setting("maxPayout")].filter((x) => x > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** What the game window needs: the rules, the multipliers at today's edge, and the player's open round. */
  state(userId: string) {
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const s = this.settings();
    const edge = this.#casino.houseEdgeBp();
    const open = this.openRound(userId);
    return {
      enabled: s.enabled === 1,
      houseEdgeBp: edge,
      minMines: s.minMines,
      maxMines: s.maxMines,
      defaultMines: Math.min(s.maxMines, Math.max(s.minMines, s.defaultMines)),
      minBet: s.minBet,
      maxBet: s.maxBet,
      maxPayout: this.maxPayout(),
      maxMultiplier: s.maxMultiplier,
      staleMinutes: s.staleMinutes,
      autoBet: s.autoBet === 1,
      maxAutoRounds: s.maxAutoRounds,
      tables: Object.fromEntries(Array.from({ length: MAX_MINES }, (_, i) => [i + 1, multiplierTable(i + 1, edge)])),
      balance: this.#store.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      round: open ? this.#view(open) : null,
    };
  }

  // ---- playing ----

  /** Takes the bet and starts a round. */
  start(userId: string, input: { amount: number; mines: number }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    this.#checkStart(userId, input, "start", requestId, ctx, t);
    this.#casino.seeds(userId); // makes sure the player has seeds
    const pending: Pending[] = [];
    const round = this.#guarded(userId, "start", requestId, ctx, input, () =>
      this.#store.tx(() => this.#begin(userId, input, false, requestId, ctx, t, pending)),
    );
    this.#emit(pending);
    return this.#view(round);
  }

  /** Turns one tile. A mine ends the round; so do the last safe tile and the caps. */
  reveal(userId: string, input: { roundId?: number; tile: number }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const reject = this.#rejecter(userId, "reveal", requestId, ctx, input);
    const refuse = this.#rejecter(userId, "reveal", requestId, ctx, input, true);
    if (!validTile(input.tile)) reject(400, `Pick a tile from 0 to ${TILES - 1}.`, "tile");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "reveal", requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.openRound(userId);
        if (!round || (input.roundId !== undefined && round.id !== input.roundId)) return refuse(409, "That round is over. Start a new one.", "no-round");
        if (round.revealed.includes(input.tile)) return refuse(409, "That tile is already turned over.", "repeat-tile");
        return this.#turn(round, input.tile, requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  /** Cashes out at the multiplier reached. At least one tile must be turned first. */
  cashOut(userId: string, input: { roundId?: number } = {}, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const reject = this.#rejecter(userId, "cashout", requestId, ctx, input);
    const refuse = this.#rejecter(userId, "cashout", requestId, ctx, input, true);
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "cashout", requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.openRound(userId);
        if (!round || (input.roundId !== undefined && round.id !== input.roundId)) return refuse(409, "That round is over. Start a new one.", "no-round");
        if (round.revealed.length === 0) return refuse(409, "Turn over at least one tile before cashing out.", "no-tiles");
        return this.#settle(round, "cashout", requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  /**
   * One auto-bet round: start, turn the chosen tiles in order, and cash out if
   * they were all safe. All in one transaction, so it can't be left half done.
   */
  auto(userId: string, input: { amount: number; mines: number; tiles: number[] }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const reject = this.#rejecter(userId, "auto", requestId, ctx, input);
    if (this.setting("autoBet") !== 1) reject(403, "Auto-bet is switched off right now.", "auto-off");
    const tiles = input.tiles;
    if (!Array.isArray(tiles) || tiles.length === 0 || !tiles.every(validTile) || new Set(tiles).size !== tiles.length) {
      reject(400, "Pick the tiles to turn: each once, 0-24.", "tiles");
    }
    if (Number.isInteger(input.mines) && tiles.length > TILES - input.mines) reject(400, `With ${input.mines} mines, pick at most ${TILES - input.mines} tiles.`, "tiles");
    this.#checkStart(userId, input, "auto", requestId, ctx, t);
    this.#casino.seeds(userId);
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "auto", requestId, ctx, input, () =>
      this.#store.tx(() => {
        let round = this.#begin(userId, input, true, requestId, ctx, t, pending);
        for (const tile of tiles) {
          const r = this.#turn(round, tile, requestId, ctx, t, pending);
          if (r.status !== "open") return r;
          round = this.openRound(userId)!;
        }
        return this.#settle(round, "cashout", requestId, ctx, t, pending);
      }),
    );
    this.#emit(pending);
    return result;
  }

  // ---- stale rounds and admins ----

  /**
   * Settles rounds left alone past the stale timeout. Fairest for the player:
   * with tiles turned, they get the cash-out they had reached (no more risk is
   * taken for them); with none turned, the bet is returned.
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
        this.#log.error({ err: error, event: "mines.sweep.error" }, "casino: mines sweep failed");
      }
    }, everyMs);
    this.#sweeper.unref();
  }

  stopSweeper(): void {
    clearInterval(this.#sweeper);
    this.#sweeper = undefined;
  }

  /** For the Control Panel: the settings, Mines takings and the open rounds. */
  admin() {
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const t = this.#now();
    const takings = (since: number) => {
      const r = this.#store.takings(since).find((x) => x.game === "mines") ?? { game: "mines", bets: 0, wagered: 0, paid: 0, bonus: 0 };
      return { ...r, edge: r.wagered ? 1 - (r.paid + r.bonus) / r.wagered : 0 };
    };
    const open = this.#rounds("WHERE status = 'open' ORDER BY started_at");
    const s = this.settings();
    return {
      settings: s,
      defaults: Object.fromEntries(Object.entries(MINES_SETTINGS).map(([k, v]) => [k, v.default])),
      takings: { day: takings(t - DAY_MS), week: takings(t - 7 * DAY_MS), season: takings(this.#store.activeSeason()?.startsAt ?? t), all: takings(0) },
      outcomes: this.#store.db
        .prepare("SELECT status, count(*) AS rounds FROM mines_rounds WHERE status != 'open' GROUP BY status")
        .all() as { status: string; rounds: number }[],
      open: open.map((r) => ({
        ...this.#view(r),
        userId: r.userId,
        name: this.#store.player(r.userId)?.name ?? r.userId,
        auto: r.auto,
      })),
      atRisk: open.reduce((sum, r) => sum + r.amount, 0),
    };
  }

  openRound(userId: string): Round | undefined {
    return this.#rounds("WHERE user_id = ? AND status = 'open'", userId)[0];
  }

  round(id: number): Round | undefined {
    return this.#rounds("WHERE id = ?", id)[0];
  }

  // ---- inside ----

  #checkStart(userId: string, input: { amount: number; mines: number }, action: string, requestId: string, ctx: Context, t: number): void {
    const reject = this.#rejecter(userId, action, requestId, ctx, input);
    const s = this.settings();
    if (s.enabled !== 1) reject(403, "Mines is closed right now. Try again later.", "disabled");
    if (!this.#store.activeSeason()) reject(409, "This season is over. The next one starts soon!", "season");
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of chips, 1 or more.", "amount");
    if (s.minBet > 0 && input.amount < s.minBet) reject(400, `The smallest bet is ${s.minBet.toLocaleString("en")} chips.`, "min-bet");
    if (s.maxBet > 0 && input.amount > s.maxBet) reject(400, `The biggest bet is ${s.maxBet.toLocaleString("en")} chips.`, "max-bet");
    if (!Number.isInteger(input.mines) || input.mines < s.minMines || input.mines > s.maxMines) reject(400, `Pick ${s.minMines}-${s.maxMines} mines.`, "mines");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many rounds at once.", "rate");
    const open = this.openRound(userId);
    if (open) reject(409, "You already have a round going. Finish it first.", "round-open");
  }

  #begin(userId: string, input: { amount: number; mines: number }, auto: boolean, requestId: string, ctx: Context, t: number, pending: Pending[]): Round {
    const seed = this.#store.activeSeed(userId)!;
    // The casino-wide edge and the caps are locked on the round now: changing them later never changes it.
    const edge = this.#casino.houseEdgeBp();
    const maxMultiplier = this.setting("maxMultiplier");
    const maxPayout = this.maxPayout();
    const before = this.#store.balance(userId);
    const nonce = this.#store.takeNonce(seed.id);
    const id = Number(
      this.#store.db
        .prepare(
          `INSERT INTO mines_rounds (user_id, amount, mines, seed_id, nonce, house_edge_bp, max_multiplier, max_payout, status, auto, request_id, ip, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
        )
        .run(userId, input.amount, input.mines, seed.id, nonce, edge, maxMultiplier, maxPayout, auto ? 1 : 0, requestId, ctx.ip ?? null, t, t).lastInsertRowid,
    );
    const after = this.#store.move(userId, -input.amount, "bet", `mines:${id}`, t);
    const round = this.round(id)!;
    pending.push([
      "mines.start",
      userId,
      { ...this.#fields(round, seed), requestId, tiles: 0, multiplierBp: BP, payout: 0, balanceBefore: before, balanceAfter: after, ip: ctx.ip },
    ]);
    return round;
  }

  /** Turns a tile on an open round. Returns the round's view (with the result if it ended). */
  #turn(round: Round, tile: number, requestId: string, ctx: Context, t: number, pending: Pending[]) {
    const seed = this.#store.seed(round.seedId)!;
    const mines = mineTiles({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: round.nonce }, round.mines);
    const balance = this.#store.balance(round.userId);
    if (mines.includes(tile)) {
      return this.#settle({ ...round, revealed: [...round.revealed, tile] }, "bust", requestId, ctx, t, pending, tile);
    }
    const revealed = [...round.revealed, tile];
    this.#store.db.prepare("UPDATE mines_rounds SET revealed = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(revealed), t, round.id);
    const next = { ...round, revealed, updatedAt: t };
    const now = this.#pay(next, revealed.length);
    pending.push([
      "mines.reveal",
      round.userId,
      {
        ...this.#fields(next, seed), requestId, tile, safe: true, tiles: revealed.length, revealed,
        multiplierBp: now.bp, payout: now.payout, capped: now.capped, balanceBefore: balance, balanceAfter: balance, ip: ctx.ip,
      },
    ]);
    // At a cap, more tiles can only add risk, so the round is cashed out for the player.
    if (now.capped) return this.#settle(next, "capped", requestId, ctx, t, pending);
    if (revealed.length === TILES - round.mines) return this.#settle(next, "cleared", requestId, ctx, t, pending);
    return this.#view(next);
  }

  /** The multiplier and payout after `safe` tiles, with the caps locked on the round. */
  #pay(round: Pick<Round, "amount" | "mines" | "houseEdgeBp" | "maxMultiplier" | "maxPayout">, safe: number) {
    let bp = multiplierBp(round.mines, safe, round.houseEdgeBp);
    let capped = false;
    const capX = round.maxMultiplier;
    if (capX > 0 && bp >= capX * BP) {
      bp = capX * BP;
      capped = true;
    }
    let payout = payoutFor(round.amount, bp);
    const max = round.maxPayout;
    if (max > 0 && payout >= max) {
      payout = max;
      capped = true;
    }
    return { bp, payout, capped };
  }

  /** Ends a round, pays what it earned, and records it as a bet. Call inside tx(). */
  #settle(round: Round, status: Exclude<RoundStatus, "open">, requestId: string, ctx: Context, t: number, pending: Pending[], bustTile?: number, extra: Record<string, unknown> = {}) {
    const seed = this.#store.seed(round.seedId)!;
    const mines = mineTiles({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce: round.nonce }, round.mines);
    const safe = round.revealed.filter((x) => !mines.includes(x)).length;
    let bp = 0;
    let payout = 0;
    let capped = false;
    if (status === "void") {
      bp = BP;
      payout = round.amount;
    } else if (status !== "bust") {
      ({ bp, payout, capped } = this.#pay(round, safe));
    }
    const before = this.#store.balance(round.userId);
    let after = payout > 0 ? this.#store.move(round.userId, payout, "payout", `mines:${round.id}${status === "void" ? ":void" : ""}`, t) : before;
    // VIP and full-card bonuses on a win, as in Plinkko: a share of the profit, paid as its own
    // ledger line (so the round itself still verifies), and within the max payout.
    const cs = this.#casino.settings();
    const p = this.#store.player(round.userId);
    const vip = vipLevel(p?.xp ?? 0, vipLevels(cs));
    const fullCardBp = p?.bonusUntil != null && p.bonusUntil > t ? cs.fullCardBonusBp : 0;
    let bonus = bonusOn(payout - round.amount, vip.bonusBp + fullCardBp);
    if (round.maxPayout > 0) bonus = Math.min(bonus, Math.max(0, round.maxPayout - payout));
    const bonusDetail = bonus > 0 ? { amount: bonus, vip: vip.level, vipBp: vip.bonusBp, fullCardBp } : null;
    if (bonus > 0) after = this.#store.move(round.userId, bonus, "bonus", `mines:${round.id}`, t);
    const bet = this.#store.addBet({
      userId: round.userId,
      game: "mines",
      amount: round.amount,
      payout,
      multiplierBp: bp,
      detail: {
        roundId: round.id, mines: round.mines, revealed: round.revealed, mineTiles: mines, outcome: status,
        ...(bustTile !== undefined ? { bustTile } : {}), ...(capped ? { capped: true } : {}), ...(round.auto ? { auto: true } : {}),
        ...(bonusDetail ? { bonus: bonusDetail } : {}),
      },
      seedId: round.seedId,
      nonce: round.nonce,
      houseEdgeBp: round.houseEdgeBp,
      bonus,
      balanceAfter: after,
      at: t,
    });
    this.#store.db
      .prepare("UPDATE mines_rounds SET status = ?, revealed = ?, bet_id = ?, updated_at = ?, ended_at = ? WHERE id = ?")
      .run(status, JSON.stringify(round.revealed), bet.id, t, t, round.id);
    const type = status === "bust" ? "mines.bust" : status === "void" ? "mines.void" : status === "cashout" ? "mines.cashout" : "mines.autocashout";
    pending.push([
      type,
      round.userId,
      {
        ...this.#fields(round, seed), requestId, betId: bet.id, outcome: status, tiles: safe, revealed: round.revealed, mineTiles: mines,
        ...(bustTile !== undefined ? { tile: bustTile } : {}), multiplierBp: bp, payout, bonus, bonusVip: bonusDetail?.vip ?? null, bonusVipBp: bonusDetail?.vipBp ?? 0,
        bonusFullCardBp: bonusDetail?.fullCardBp ?? 0, net: payout + bonus - round.amount, capped, balanceBefore: before, balanceAfter: after, durationMs: t - round.startedAt, ip: ctx.ip, ...extra,
      },
    ]);
    if (bonusDetail) pending.push(["bet.bonus", round.userId, { game: "mines", requestId, roundId: round.id, betId: bet.id, profit: payout - round.amount, ...bonusDetail }]);
    const ended = { ...round, status, betId: bet.id, endedAt: t, updatedAt: t };
    const result: RoundResult = { outcome: status, mineTiles: mines, bustTile: bustTile ?? null, multiplierBp: bp, payout, bonus, net: payout + bonus - round.amount, capped, betId: bet.id };
    return { ...this.#view(ended), result, balance: after };
  }

  /** Settles an open round by the stale rule, in its own transaction. */
  #close(roundId: number, status: "stale" | "admin", extra: Record<string, unknown>, at?: number) {
    const pending: Pending[] = [];
    const t = at ?? this.#now();
    const out = this.#store.tx(() => {
      const r = this.round(roundId);
      if (!r || r.status !== "open") return null;
      return this.#settle(r, r.revealed.length === 0 ? "void" : status, randomUUID(), { ip: r.ip ?? undefined }, t, pending, undefined, extra);
    });
    this.#emit(pending);
    return out;
  }

  /** The round as the player may see it: never the mines while it's open. */
  #view(r: Round) {
    const safe = r.revealed.length;
    const left = TILES - r.mines - safe;
    const now = r.status === "open" ? this.#pay(r, safe) : null;
    const next = r.status === "open" && left > 0 ? this.#pay(r, safe + 1) : null;
    const stale = this.setting("staleMinutes");
    return {
      id: r.id,
      amount: r.amount,
      mines: r.mines,
      revealed: r.revealed,
      status: r.status,
      nonce: r.nonce,
      /** Locked when the round started. */
      houseEdgeBp: r.houseEdgeBp,
      maxMultiplier: r.maxMultiplier,
      maxPayout: r.maxPayout,
      multiplierBp: now?.bp ?? null,
      payout: now?.payout ?? null,
      nextMultiplierBp: next?.bp ?? null,
      nextChance: r.status === "open" && left > 0 ? left / (TILES - safe) : null,
      chanceSoFar: safeChance(r.mines, safe),
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
      staleAt: r.status === "open" && stale > 0 ? r.updatedAt + stale * 60_000 : null,
      result: null as RoundResult | null,
      balance: this.#store.balance(r.userId),
    };
  }

  #fields(r: Round, seed: Seed) {
    return {
      game: "mines", roundId: r.id, amount: r.amount, mines: r.mines, auto: r.auto,
      seedId: seed.id, serverHash: seed.serverHash, clientSeed: seed.clientSeed, nonce: r.nonce, houseEdgeBp: r.houseEdgeBp,
      maxMultiplier: r.maxMultiplier, maxPayout: r.maxPayout,
    };
  }

  /**
   * Refuses an action and records why. Inside a transaction pass `deferred`:
   * the event is written after the rollback, by #guarded, so it isn't lost.
   */
  #rejecter(userId: string, action: string, requestId: string, ctx: Context, input: object, deferred = false) {
    return (status: number, message: string, reason: string): never => {
      const event: Pending = ["bet.rejected", userId, { game: "mines", action, requestId, reason, ...input, ip: ctx.ip }];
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
      this.#emit([["bet.error", userId, { game: "mines", action, requestId, error: (error as Error).message, ...input, ip: ctx.ip }]]);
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
          `SELECT id, user_id AS userId, amount, mines, seed_id AS seedId, nonce, house_edge_bp AS houseEdgeBp, max_multiplier AS maxMultiplier, max_payout AS maxPayout, revealed, status, auto,
                  request_id AS requestId, ip, bet_id AS betId, started_at AS startedAt, updated_at AS updatedAt, ended_at AS endedAt
           FROM mines_rounds ${rest}`,
        )
        .all(...args) as (Omit<Round, "revealed" | "auto" | "maxMultiplier" | "maxPayout"> & { revealed: string; auto: number; maxMultiplier: number | null; maxPayout: number | null })[]
    ).map((r) => ({
      ...r,
      // Rounds opened before the caps were locked (no value stored) use today's settings.
      maxMultiplier: r.maxMultiplier ?? this.setting("maxMultiplier"),
      maxPayout: r.maxPayout ?? this.setting("maxPayout"),
      revealed: JSON.parse(r.revealed),
      auto: r.auto === 1,
    }));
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

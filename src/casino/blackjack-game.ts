import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import {
  ACTIONS,
  type Action,
  allowedActions,
  applyAction,
  deal,
  type Deck,
  extraStake,
  handTotal,
  type HandResult,
  insuranceCost,
  seededDeck,
  settle,
  standAll,
  type Table,
} from "./blackjack.ts";
import { bonusOn, type Casino, CasinoError, vipLevel, vipLevels } from "./casino.ts";
import { BP } from "./plinkko.ts";
import { type CasinoStore, InsufficientFunds, type Seed } from "./store.ts";

/**
 * Blackjack on the casino's books. The server holds each round: the bet is taken
 * when it starts, the cards come from the player's seeds and one nonce, and the
 * dealer's hole card never leaves the server until the round ends. One open round
 * per player, which survives a reload. Every action writes an event and a log line.
 * Blackjack pays the classic 3:2, 1:1 and 2:1: its edge comes from the rules, not the
 * casino-wide house edge (the owner's exception to AGENTS.md rule 4).
 */

/** Settings admins change in the Control Panel (Casino tab, Blackjack), with their defaults. Stored as `blackjack.<key>`. */
export const BLACKJACK_SETTINGS = {
  /** 1 = open, 0 = closed to new rounds (open rounds can still be finished). */
  enabled: { default: 1, min: 0, max: 1 },
  /** Smallest opening bet. 0 = off. */
  minBet: { default: 0, min: 0, max: 1e12 },
  /** Biggest opening bet (doubles, splits and insurance may go past it). 0 = off. */
  maxBet: { default: 0, min: 0, max: 1e12 },
  /** Largest payout of one round. 0 = off. Locked on each round when it starts. */
  maxPayout: { default: 0, min: 0, max: 1e12 },
  /** A round with no action for this long is played out for the player. 0 = never. */
  staleMinutes: { default: 60, min: 0, max: 7 * 24 * 60 },
  /** Starts and actions per player per second. */
  actionsPerSecond: { default: 8, min: 1, max: 100 },
} as const;
export type BlackjackSetting = keyof typeof BLACKJACK_SETTINGS;

export type RoundStatus =
  | "open"
  | "done" // played to the end
  | "stale" // left too long: played out for the player
  | "admin"; // closed by an admin or a season end, by the same rule as stale

export interface Round {
  id: number;
  userId: string;
  amount: number;
  seedId: number;
  nonce: number;
  /** The max payout when the round started (0 = off), so changing settings never changes an open round. */
  maxPayout: number;
  table: Table;
  /** Every chip staked so far: the opening bet, doubles, splits and insurance. */
  staked: number;
  status: RoundStatus;
  requestId: string | null;
  ip: string | null;
  betId: number | null;
  startedAt: number;
  updatedAt: number;
  endedAt: number | null;
}

/** How a round ended, sent to the player with the table once it's over. */
export interface RoundResult {
  outcome: Exclude<RoundStatus, "open">;
  hands: { result: HandResult; payout: number }[];
  dealer: number[];
  insurancePayout: number;
  staked: number;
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
type Seeds = { serverSeed: string; clientSeed: string; nonce: number };

const DAY_MS = 24 * 3600_000;

export class BlackjackGame {
  readonly #store: CasinoStore;
  readonly #casino: Casino;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #deckFor: (seeds: Seeds) => Deck;
  readonly #recent = new Map<string, number[]>();
  #sweeper: NodeJS.Timeout | undefined;

  constructor(o: { store: CasinoStore; casino: Casino; log: Log; now?: () => number; deckFor?: (seeds: Seeds) => Deck }) {
    this.#store = o.store;
    this.#casino = o.casino;
    this.#log = o.log.child({ component: "casino" });
    this.#now = o.now ?? Date.now;
    this.#deckFor = o.deckFor ?? seededDeck; // tests pass a fixed deck
    // Revealing the server seed mid-round would show the dealer's hole card and the cards to come.
    this.#casino.guardSeed((userId) => {
      const open = this.openRound(userId);
      if (!open) return null;
      this.#emit([["bet.rejected", userId, { game: "blackjack", action: "seed-rotate", reason: "round-open", roundId: open.id }]]);
      return "Finish your Blackjack round before changing seeds.";
    });
    // A season ending plays out every open round by the stale rule, so the standings include it.
    this.#casino.onSeasonEnd((at) => {
      for (const r of this.#rounds("WHERE status = 'open'")) this.#close(r.id, "admin", { reason: "season-end" }, at);
    });
  }

  // ---- settings ----

  setting(key: BlackjackSetting): number {
    const v = this.#store.setting(`blackjack.${key}`);
    return typeof v === "number" ? v : BLACKJACK_SETTINGS[key].default;
  }

  settings(): Record<BlackjackSetting, number> {
    return Object.fromEntries(Object.keys(BLACKJACK_SETTINGS).map((k) => [k, this.setting(k as BlackjackSetting)])) as Record<BlackjackSetting, number>;
  }

  /** Changes a setting. `null` goes back to the default. */
  setSetting(adminId: string, key: BlackjackSetting, value: number | null): void {
    this.setSettings(adminId, { [key]: value });
  }

  /** Changes several settings at once: all are checked together first, then saved together (or none are). */
  setSettings(adminId: string, changes: Partial<Record<BlackjackSetting, number | null>>): void {
    const before = this.settings();
    const s = { ...before };
    for (const [key, value] of Object.entries(changes) as [BlackjackSetting, number | null][]) {
      const spec = BLACKJACK_SETTINGS[key];
      if (!spec) throw new CasinoError(400, "Unknown Blackjack setting.");
      const next = value ?? spec.default;
      if (!Number.isSafeInteger(next) || next < spec.min || next > spec.max) throw new CasinoError(400, `Blackjack ${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      s[key] = next;
    }
    if (s.maxBet > 0 && s.minBet > s.maxBet) throw new CasinoError(400, "The min bet can't be more than the max bet.");
    const keys = Object.keys(changes) as BlackjackSetting[];
    this.#store.tx(() => {
      for (const key of keys) this.#store.setSetting(`blackjack.${key}`, s[key]);
    });
    this.#emit(keys.map((key): Pending => [`settings.blackjack.${key}`, adminId, { game: "blackjack", key, before: before[key], after: s[key] }]));
  }

  /** The max payout a new round gets: the lower of Blackjack's own and the casino-wide one, as for every bet. 0 = off. */
  maxPayout(): number {
    const caps = [this.setting("maxPayout"), this.#casino.setting("maxPayout")].filter((x) => x > 0);
    return caps.length ? Math.min(...caps) : 0;
  }

  /** What the game window needs: the rules and the player's open round. */
  state(userId: string) {
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const s = this.settings();
    const open = this.openRound(userId);
    return {
      enabled: s.enabled === 1,
      minBet: s.minBet,
      maxBet: s.maxBet,
      maxPayout: this.maxPayout(),
      staleMinutes: s.staleMinutes,
      balance: this.#store.balance(userId),
      seeds: this.#casino.seeds(userId),
      bonus: this.#casino.winBonus(userId),
      round: open ? this.#view(open) : null,
    };
  }

  // ---- playing ----

  /** Takes the bet and deals. A blackjack on either side ends the round at once. */
  start(userId: string, input: { amount: number }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    this.#checkStart(userId, input, requestId, ctx, t);
    this.#casino.seeds(userId); // makes sure the player has seeds
    const pending: Pending[] = [];
    const result = this.#guarded(userId, "start", requestId, ctx, input, () =>
      this.#store.tx(() => this.#begin(userId, input, requestId, ctx, t, pending)),
    );
    this.#emit(pending);
    return result;
  }

  /** Plays one action on the open round: hit, stand, double, split, insure or decline. */
  act(userId: string, input: { roundId?: number; action: Action }, ctx: Context = {}) {
    const requestId = ctx.requestId ?? randomUUID();
    const t = this.#now();
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const reject = this.#rejecter(userId, input.action, requestId, ctx, input);
    const refuse = this.#rejecter(userId, input.action, requestId, ctx, input, true);
    if (!ACTIONS.includes(input.action)) reject(400, "Pick hit, stand, double, split, insure or decline.", "action");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many clicks at once.", "rate");
    const pending: Pending[] = [];
    const result = this.#guarded(userId, input.action, requestId, ctx, input, () =>
      this.#store.tx(() => {
        const round = this.openRound(userId);
        if (!round || (input.roundId !== undefined && round.id !== input.roundId)) return refuse(409, "That round is over. Start a new one.", "no-round");
        if (!allowedActions(round.table).includes(input.action)) return refuse(409, "You can't do that right now.", "not-allowed");
        const seed = this.#store.seed(round.seedId)!;
        const extra = extraStake(round.table, input.action);
        const before = this.#store.balance(userId);
        // Not enough chips throws InsufficientFunds, which #guarded turns into "Not enough chips."
        const after = extra > 0 ? this.#store.move(userId, -extra, "bet", `blackjack:${round.id}`, t) : before;
        const table = applyAction(round.table, this.#deck(round), input.action);
        const staked = round.staked + extra;
        this.#store.db.prepare("UPDATE blackjack_rounds SET state = ?, staked = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(table), staked, t, round.id);
        const next: Round = { ...round, table, staked, updatedAt: t };
        pending.push([
          "blackjack.action",
          userId,
          {
            ...this.#fields(next, seed), requestId, action: input.action, extra, hand: round.table.active,
            playerCards: table.hands.map((h) => h.cards), balanceBefore: before, balanceAfter: after, ip: ctx.ip,
          },
        ]);
        if (table.phase === "done") return this.#settle(next, "done", requestId, ctx, t, pending);
        return this.#view(next);
      }),
    );
    this.#emit(pending);
    return result;
  }

  // ---- stale rounds and admins ----

  /** Plays out rounds left alone past the stale timeout: insurance declined, every hand stands. */
  sweepStale(): number {
    const minutes = this.setting("staleMinutes");
    if (minutes <= 0) return 0;
    const t = this.#now();
    const stale = this.#rounds("WHERE status = 'open' AND updated_at <= ?", t - minutes * 60_000);
    for (const r of stale) this.#close(r.id, "stale", { reason: "stale", idleMs: t - r.updatedAt });
    return stale.length;
  }

  /** Plays out a player's open round now, by the stale rule. */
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
        this.#log.error({ err: error, event: "blackjack.sweep.error" }, "casino: blackjack sweep failed");
      }
    }, everyMs);
    this.#sweeper.unref();
  }

  stopSweeper(): void {
    clearInterval(this.#sweeper);
    this.#sweeper = undefined;
  }

  /** For the Control Panel: the settings, Blackjack takings and the open rounds. */
  admin() {
    this.#casino.tick(); // a season past its end time ends first (and settles open rounds)
    this.sweepStale();
    const t = this.#now();
    const takings = (since: number) => {
      const r = this.#store.takings(since).find((x) => x.game === "blackjack") ?? { game: "blackjack", bets: 0, wagered: 0, paid: 0, bonus: 0 };
      return { ...r, edge: r.wagered ? 1 - (r.paid + r.bonus) / r.wagered : 0 };
    };
    const open = this.#rounds("WHERE status = 'open' ORDER BY started_at");
    const s = this.settings();
    return {
      settings: s,
      defaults: Object.fromEntries(Object.entries(BLACKJACK_SETTINGS).map(([k, v]) => [k, v.default])),
      takings: { day: takings(t - DAY_MS), week: takings(t - 7 * DAY_MS), season: takings(this.#store.activeSeason()?.startsAt ?? t), all: takings(0) },
      outcomes: this.#store.db
        .prepare("SELECT status, count(*) AS rounds FROM blackjack_rounds WHERE status != 'open' GROUP BY status")
        .all() as { status: string; rounds: number }[],
      open: open.map((r) => ({ ...this.#view(r), userId: r.userId, name: this.#store.player(r.userId)?.name ?? r.userId })),
      atRisk: open.reduce((sum, r) => sum + r.staked, 0),
    };
  }

  openRound(userId: string): Round | undefined {
    return this.#rounds("WHERE user_id = ? AND status = 'open'", userId)[0];
  }

  round(id: number): Round | undefined {
    return this.#rounds("WHERE id = ?", id)[0];
  }

  // ---- inside ----

  #deck(round: Round): Deck {
    const s = this.#store.seed(round.seedId)!;
    return this.#deckFor({ serverSeed: s.serverSeed, clientSeed: s.clientSeed, nonce: round.nonce });
  }

  #checkStart(userId: string, input: { amount: number }, requestId: string, ctx: Context, t: number): void {
    const reject = this.#rejecter(userId, "start", requestId, ctx, input);
    const s = this.settings();
    if (s.enabled !== 1) reject(403, "Blackjack is closed right now. Try again later.", "disabled");
    if (!this.#store.activeSeason()) reject(409, "This season is over. The next one starts soon!", "season");
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of chips, 1 or more.", "amount");
    if (s.minBet > 0 && input.amount < s.minBet) reject(400, `The smallest bet is ${s.minBet.toLocaleString("en")} chips.`, "min-bet");
    if (s.maxBet > 0 && input.amount > s.maxBet) reject(400, `The biggest bet is ${s.maxBet.toLocaleString("en")} chips.`, "max-bet");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many rounds at once.", "rate");
    if (this.openRound(userId)) reject(409, "You already have a round going. Finish it first.", "round-open");
  }

  /** Takes the bet and deals. Call inside tx(). */
  #begin(userId: string, input: { amount: number }, requestId: string, ctx: Context, t: number, pending: Pending[]) {
    const seed = this.#store.activeSeed(userId)!;
    // The max payout is locked on the round now: changing it later never changes it.
    const maxPayout = this.maxPayout();
    const before = this.#store.balance(userId);
    const nonce = this.#store.takeNonce(seed.id);
    const table = deal(this.#deckFor({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce }), input.amount);
    const id = Number(
      this.#store.db
        .prepare(
          `INSERT INTO blackjack_rounds (user_id, amount, seed_id, nonce, max_payout, state, staked, status, request_id, ip, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
        )
        .run(userId, input.amount, seed.id, nonce, maxPayout, JSON.stringify(table), input.amount, requestId, ctx.ip ?? null, t, t).lastInsertRowid,
    );
    const after = this.#store.move(userId, -input.amount, "bet", `blackjack:${id}`, t);
    const round = this.round(id)!;
    pending.push([
      "blackjack.start",
      userId,
      {
        ...this.#fields(round, seed), requestId, playerCards: table.hands[0]!.cards, dealerUp: table.dealer[0],
        balanceBefore: before, balanceAfter: after, ip: ctx.ip,
      },
    ]);
    if (table.phase === "done") return this.#settle(round, "done", requestId, ctx, t, pending);
    return this.#view(round);
  }

  /** Ends a round (playing it out for the player if needed), pays it, and records it as one bet. Call inside tx(). */
  #settle(round: Round, status: Exclude<RoundStatus, "open">, requestId: string, ctx: Context, t: number, pending: Pending[], extra: Record<string, unknown> = {}) {
    const seed = this.#store.seed(round.seedId)!;
    const table = round.table.phase === "done" ? round.table : standAll(round.table, this.#deck(round));
    const s = settle(table);
    const capped = round.maxPayout > 0 && s.payout > round.maxPayout;
    const payout = capped ? round.maxPayout : s.payout;
    const bp = s.staked > 0 ? Number((BigInt(payout) * BigInt(BP)) / BigInt(s.staked)) : 0;
    const before = this.#store.balance(round.userId);
    let after = payout > 0 ? this.#store.move(round.userId, payout, "payout", `blackjack:${round.id}`, t) : before;
    // VIP and full-card bonuses on a win, as in Plinkko: a share of the profit, paid as its own
    // ledger line (so the round itself still verifies), and within the max payout.
    const cs = this.#casino.settings();
    const p = this.#store.player(round.userId);
    const vip = vipLevel(p?.xp ?? 0, vipLevels(cs));
    const fullCardBp = p?.bonusUntil != null && p.bonusUntil > t ? cs.fullCardBonusBp : 0;
    let bonus = bonusOn(payout - s.staked, vip.bonusBp + fullCardBp);
    if (round.maxPayout > 0) bonus = Math.min(bonus, Math.max(0, round.maxPayout - payout));
    const bonusDetail = bonus > 0 ? { amount: bonus, vip: vip.level, vipBp: vip.bonusBp, fullCardBp } : null;
    if (bonus > 0) after = this.#store.move(round.userId, bonus, "bonus", `blackjack:${round.id}`, t);
    const hands = table.hands.map((h, i) => ({
      cards: h.cards, bet: h.bet, doubled: h.doubled, fromSplit: h.fromSplit, result: s.hands[i]!.result, payout: s.hands[i]!.payout,
    }));
    const bet = this.#store.addBet({
      userId: round.userId,
      game: "blackjack",
      amount: s.staked,
      payout,
      multiplierBp: bp,
      detail: {
        roundId: round.id, outcome: status, cards: table.dealt, hands, dealer: table.dealer, insurance: table.insurance,
        insurancePayout: s.insurancePayout, actions: table.actions,
        ...(capped ? { capped: true, cappedAt: round.maxPayout } : {}), ...(bonusDetail ? { bonus: bonusDetail } : {}),
      },
      seedId: round.seedId,
      nonce: round.nonce,
      houseEdgeBp: 0, // the edge comes from the rules (see the header)
      bonus,
      balanceAfter: after,
      at: t,
    });
    this.#store.db
      .prepare("UPDATE blackjack_rounds SET status = ?, state = ?, staked = ?, bet_id = ?, updated_at = ?, ended_at = ? WHERE id = ?")
      .run(status, JSON.stringify(table), s.staked, bet.id, t, t, round.id);
    const net = payout + bonus - s.staked;
    pending.push([
      "blackjack.end",
      round.userId,
      {
        ...this.#fields(round, seed), requestId, betId: bet.id, outcome: status, hands, dealer: table.dealer,
        dealerTotal: handTotal(table.dealer).total, insurance: table.insurance, insurancePayout: s.insurancePayout, staked: s.staked,
        multiplierBp: bp, payout, bonus, bonusVip: bonusDetail?.vip ?? null, bonusVipBp: bonusDetail?.vipBp ?? 0,
        bonusFullCardBp: bonusDetail?.fullCardBp ?? 0, net, capped, balanceBefore: before, balanceAfter: after,
        durationMs: t - round.startedAt, ip: ctx.ip, ...extra,
      },
    ]);
    if (bonusDetail) pending.push(["bet.bonus", round.userId, { game: "blackjack", requestId, roundId: round.id, betId: bet.id, profit: payout - s.staked, ...bonusDetail }]);
    const ended: Round = { ...round, table, staked: s.staked, status, betId: bet.id, endedAt: t, updatedAt: t };
    const result: RoundResult = {
      outcome: status, hands: s.hands, dealer: table.dealer, insurancePayout: s.insurancePayout, staked: s.staked,
      multiplierBp: bp, payout, bonus, net, capped, betId: bet.id,
    };
    return { ...this.#view(ended), result, balance: after };
  }

  /** Plays out an open round by the stale rule, in its own transaction. */
  #close(roundId: number, status: "stale" | "admin", extra: Record<string, unknown>, at?: number) {
    const pending: Pending[] = [];
    const t = at ?? this.#now();
    const out = this.#store.tx(() => {
      const r = this.round(roundId);
      if (!r || r.status !== "open") return null;
      return this.#settle(r, status, randomUUID(), { ip: r.ip ?? undefined }, t, pending, extra);
    });
    this.#emit(pending);
    return out;
  }

  /** The round as the player may see it: never the dealer's hole card while it's open. */
  #view(r: Round) {
    const t = r.table;
    const open = r.status === "open";
    const dealer = open ? t.dealer.slice(0, 1) : t.dealer;
    const stale = this.setting("staleMinutes");
    return {
      id: r.id,
      amount: r.amount,
      staked: r.staked,
      status: r.status,
      nonce: r.nonce,
      maxPayout: r.maxPayout,
      phase: t.phase,
      active: t.active,
      hands: t.hands.map((h) => ({ cards: h.cards, bet: h.bet, doubled: h.doubled, fromSplit: h.fromSplit, done: h.done, ...handTotal(h.cards) })),
      dealer,
      dealerTotal: handTotal(dealer).total,
      insurance: t.insurance,
      insuranceCost: t.phase === "insurance" ? insuranceCost(t.amount) : 0,
      actions: open ? allowedActions(t) : [],
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
      staleAt: open && stale > 0 ? r.updatedAt + stale * 60_000 : null,
      result: null as RoundResult | null,
      balance: this.#store.balance(r.userId),
    };
  }

  #fields(r: Round, seed: Seed) {
    return {
      game: "blackjack", roundId: r.id, amount: r.amount, staked: r.staked, seedId: seed.id, serverHash: seed.serverHash,
      clientSeed: seed.clientSeed, nonce: r.nonce, maxPayout: r.maxPayout,
    };
  }

  /**
   * Refuses an action and records why. Inside a transaction pass `deferred`:
   * the event is written after the rollback, by #guarded, so it isn't lost.
   */
  #rejecter(userId: string, action: string, requestId: string, ctx: Context, input: object, deferred = false) {
    return (status: number, message: string, reason: string): never => {
      const event: Pending = ["bet.rejected", userId, { game: "blackjack", action, requestId, reason, ...input, ip: ctx.ip }];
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
      this.#emit([["bet.error", userId, { game: "blackjack", action, requestId, error: (error as Error).message, ...input, ip: ctx.ip }]]);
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
          `SELECT id, user_id AS userId, amount, seed_id AS seedId, nonce, max_payout AS maxPayout, state, staked, status,
                  request_id AS requestId, ip, bet_id AS betId, started_at AS startedAt, updated_at AS updatedAt, ended_at AS endedAt
           FROM blackjack_rounds ${rest}`,
        )
        .all(...args) as (Omit<Round, "table"> & { state: string })[]
    ).map(({ state, ...r }) => ({ ...r, table: JSON.parse(state) as Table }));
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

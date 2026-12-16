import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { type BackshotGame, type MatchView, SHOW_UP_MINUTES } from "./backshot-game.ts";
import type { BackshotStats } from "./backshot-stats.ts";
import { type Casino, CasinoError } from "./casino.ts";
import { floats, hashSeed, newServerSeed } from "./fair.ts";
import { type CasinoStore, InsufficientFunds } from "./store.ts";

/**
 * Backshot Billiards tournaments (owner's rules, 2026-12-15/16):
 *
 * - Only admins create them. Each one is either house-paid (the admin sets the
 *   prize pool and the house pays it) or has an entry fee (the pool is every fee;
 *   the house takes nothing).
 * - Players sign up until an admin starts it. Single elimination, one rack a
 *   match. The bracket is a random draw from the tournament's server seed, so
 *   anyone can check it. Byes, when entrants aren't a power of 2, go to the
 *   first seeds drawn.
 * - The two semi-final losers play off for 3rd. 1st to 4th are decided exactly.
 * - 1 to 4 places are paid. By default the split depends on entrants (PRIZE_SPLITS);
 *   the admin can set their own when creating it. A place nobody finished in
 *   (too few players) goes to the winner, as does any rounding.
 * - A player still in the tournament can't play casual tables until they're out.
 * - Calling it off, or the season ending, hands every entry fee back.
 */

/** Default prize splits by number of entrants, in basis points of the pool. */
export const PRIZE_SPLITS = [
  { minPlayers: 2, maxPlayers: 4, sharesBp: [10_000] },
  { minPlayers: 5, maxPlayers: 8, sharesBp: [7_000, 3_000] },
  { minPlayers: 9, maxPlayers: null, sharesBp: [5_000, 3_000, 2_000] },
] as const;
export const MAX_PLACES = 4;
export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 64;
const BP = 10_000;
const NAME_MAX = 60;

export type Funding = "house" | "entry";
export type TournamentStatus = "signup" | "running" | "done" | "cancelled";

/** One match in the bracket. `players` are in bracket order; byes and players not known yet are null. */
export type BracketMatch = {
  key: string;
  round: number;
  players: [string | null, string | null];
  bye: boolean;
  matchId: string | null;
  winner: string | null;
  loser: string | null;
};
export type Bracket = {
  size: number;
  /** Seed n is `seeds[n - 1]`: the draw's order. */
  seeds: string[];
  rounds: BracketMatch[][];
  /** The 3rd-place playoff, if both semi-finals had two players. */
  third: BracketMatch | null;
};
export type Result = { placings: string[]; prizes: Record<string, number> };

type Row = {
  id: string;
  name: string;
  status: TournamentStatus;
  funding: Funding;
  amount: number;
  max_players: number;
  split: string | null;
  server_seed: string;
  server_hash: string;
  season_id: number | null;
  bracket: string | null;
  result: string | null;
  created_by: string;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
};

/** The default split for this many entrants. */
export function defaultSplit(entrants: number): number[] {
  const s = PRIZE_SPLITS.find((x) => entrants >= x.minPlayers && (x.maxPlayers === null || entrants <= x.maxPlayers)) ?? PRIZE_SPLITS[0];
  return [...s.sharesBp];
}

/**
 * Bracket positions for each seed: for 8, [1, 8, 4, 5, 2, 7, 3, 6]. Seed 1 and 2
 * can only meet in the final, and byes (the seeds past the entrants) meet the top seeds.
 */
export function seedOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const n = order.length * 2;
    order = order.flatMap((s) => [s, n + 1 - s]);
  }
  return order;
}

/**
 * The draw: entrants sorted by user ID, shuffled (Fisher–Yates, from the end) with
 * floats(serverSeed, "id1,id2,…", 0). The result is the seeding, seed 1 first.
 */
export function drawSeeds(serverSeed: string, entrants: readonly string[]): string[] {
  const order = [...entrants].sort();
  const f = floats(serverSeed, order.join(","), 0, order.length);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(f[order.length - 1 - i]! * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

/** An empty bracket for these seeds, with the first round filled in and byes settled. */
export function buildBracket(seeds: readonly string[]): Bracket {
  let size = 2;
  while (size < seeds.length) size *= 2;
  const positions = seedOrder(size);
  const rounds: BracketMatch[][] = [];
  for (let r = 0, n = size / 2; n >= 1; r++, n /= 2) {
    rounds.push(Array.from({ length: n }, (_, i) => ({ key: `r${r}m${i}`, round: r, players: [null, null], bye: false, matchId: null, winner: null, loser: null })));
  }
  const first = rounds[0]!;
  first.forEach((m, i) => {
    m.players = [seeds[positions[2 * i]! - 1] ?? null, seeds[positions[2 * i + 1]! - 1] ?? null];
    if (m.players[0] === null || m.players[1] === null) {
      m.bye = true;
      m.winner = m.players[0] ?? m.players[1];
    }
  });
  const bracket: Bracket = { size, seeds: [...seeds], rounds, third: null };
  advance(bracket);
  return bracket;
}

/** Moves every decided winner (and semi-final loser) on to their next match. Pure, and safe to repeat. */
export function advance(b: Bracket): void {
  for (let r = 0; r < b.rounds.length - 1; r++) {
    b.rounds[r]!.forEach((m, i) => {
      if (m.winner) b.rounds[r + 1]![Math.floor(i / 2)]!.players[i % 2] = m.winner;
    });
  }
  // Both semi-finals played between two players: their losers play off for 3rd.
  const semis = b.rounds.length >= 2 ? b.rounds[b.rounds.length - 2]! : null;
  if (semis && !b.third && semis.every((m) => !m.bye && m.loser)) {
    b.third = { key: "third", round: b.rounds.length - 1, players: [semis[0]!.loser, semis[1]!.loser], bye: false, matchId: null, winner: null, loser: null };
  }
}

/** Every match in the bracket, the 3rd-place playoff last. */
const allMatches = (b: Bracket): BracketMatch[] => [...b.rounds.flat(), ...(b.third ? [b.third] : [])];

/** Done when the final is decided and the 3rd place too, if there is one to play. */
export function finished(b: Bracket): boolean {
  const final = b.rounds.at(-1)![0]!;
  if (!final.winner) return false;
  const semis = b.rounds.length >= 2 ? b.rounds[b.rounds.length - 2]! : null;
  const playoff = semis !== null && semis.every((m) => !m.bye);
  return !playoff || Boolean(b.third?.winner);
}

/** 1st to 4th, as far as the bracket decides them. */
export function placings(b: Bracket): string[] {
  const final = b.rounds.at(-1)![0]!;
  const out = [final.winner!, final.loser!].filter(Boolean);
  if (b.third?.winner) out.push(b.third.winner, b.third.loser!);
  else if (b.rounds.length >= 2) {
    // A bye in a semi-final: only one semi-final loser, who is 3rd.
    const lone = b.rounds[b.rounds.length - 2]!.find((m) => !m.bye && m.loser)?.loser;
    if (lone) out.push(lone);
  }
  return out;
}

/** Splits the pool over the places. Places nobody finished in, and rounding, go to 1st. */
export function prizesFor(pool: number, splitBp: readonly number[], placed: readonly string[]): Record<string, number> {
  const prizes: Record<string, number> = {};
  let paid = 0;
  splitBp.forEach((bp, i) => {
    const who = placed[i];
    if (!who) return;
    const chips = Math.floor((pool * bp) / BP);
    prizes[who] = (prizes[who] ?? 0) + chips;
    paid += chips;
  });
  if (placed[0]) prizes[placed[0]] = (prizes[placed[0]] ?? 0) + pool - paid;
  return prizes;
}

export type TournamentView = ReturnType<BackshotTournaments["view"]>;

export class BackshotTournaments {
  readonly #store: CasinoStore;
  readonly #game: BackshotGame;
  readonly #stats: BackshotStats;
  readonly #log: Log;
  readonly #now: () => number;
  #clock: ReturnType<typeof setInterval> | undefined;
  #syncing = false;
  readonly #pending = new Set<string>();

  constructor(o: { store: CasinoStore; casino: Casino; game: BackshotGame; stats: BackshotStats; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#game = o.game;
    this.#stats = o.stats;
    this.#log = o.log;
    this.#now = o.now ?? (() => o.casino.now());
    // Players still in a running tournament wait for their next match instead of sitting at casual tables.
    o.game.setCasualGuard((userId) => (this.#stillIn(userId) ? "You're still in a tournament. Casual tables open up for you once you're out." : null));
    // A tournament match ending moves its bracket on straight away.
    o.game.subscribe((_id, e) => {
      if (e.type === "match" && e.match.tournamentId && e.match.status !== "playing") this.#sync(e.match.tournamentId);
    });
    // The season ending calls off every tournament that isn't over, and hands the entry fees back.
    o.casino.onSeasonEnd(() => {
      for (const r of this.#rows("WHERE status IN ('signup', 'running')")) this.#cancel(r, "season", "season-end");
    });
  }

  /** Runs `tick()` every second: it starts matches whose players are free. */
  startClock(everyMs = 1000): void {
    this.#clock ??= setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.#log.error({ err: error, event: "backshot.tourney.tick.error" }, "casino: backshot tournament clock failed");
      }
    }, everyMs);
    this.#clock.unref();
  }

  tick(): void {
    for (const r of this.#rows("WHERE status = 'running'")) this.#sync(r.id);
  }

  // ---- reading ----

  /** Tournaments taking sign-ups or being played, then the latest finished ones. */
  list(viewerId: string | null): TournamentView[] {
    const on = this.#rows("WHERE status IN ('signup', 'running') ORDER BY created_at DESC");
    const over = this.#rows("WHERE status IN ('done', 'cancelled') ORDER BY ended_at DESC LIMIT 10");
    return [...on, ...over].map((r) => this.view(r.id, viewerId));
  }

  view(id: string, viewerId: string | null) {
    const r = this.#get(id);
    const entrants = this.#entrants(id);
    const bracket = r.bracket ? (JSON.parse(r.bracket) as Bracket) : null;
    const result = r.result ? (JSON.parse(r.result) as Result) : null;
    const split = this.#split(r, entrants.length);
    const pool = this.#pool(r, entrants.length);
    const names = new Map<string, string | null>();
    const name = (u: string | null) => {
      if (u === null) return null;
      if (!names.has(u)) names.set(u, this.#name(u));
      return names.get(u)!;
    };
    const match = (m: BracketMatch) => {
      const live = m.matchId ? this.#game.match(m.matchId, null) : null;
      return {
        key: m.key,
        round: m.round,
        players: m.players.map((u) => (u === null ? null : { userId: u, name: name(u), seed: bracket!.seeds.indexOf(u) + 1 })),
        bye: m.bye,
        matchId: m.matchId,
        status: live?.status ?? null,
        showBy: live?.showBy ?? null,
        winner: m.winner,
        endReason: live?.endReason ?? null,
      };
    };
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      funding: r.funding,
      /** House-paid: the prize pool. Entry fee: each player's fee. */
      amount: r.amount,
      entryFee: r.funding === "entry" ? r.amount : 0,
      pool,
      maxPlayers: r.max_players,
      customSplit: r.split !== null,
      splitBp: split,
      prizePreview: split.map((bp) => Math.floor((pool * bp) / BP)),
      entrants: entrants.map((u) => ({ userId: u, name: name(u) })),
      entered: viewerId !== null && entrants.includes(viewerId),
      stillIn: viewerId !== null && r.status === "running" && this.#stillIn(viewerId, r),
      serverHash: r.server_hash,
      // Revealed when the draw is made: nothing else in the tournament depends on it.
      serverSeed: r.status === "signup" ? null : r.bracket ? r.server_seed : null,
      bracket: bracket
        ? { size: bracket.size, seeds: bracket.seeds.map((u) => ({ userId: u, name: name(u) })), rounds: bracket.rounds.map((round) => round.map(match)), third: bracket.third ? match(bracket.third) : null }
        : null,
      result: result ? { placings: result.placings.map((u) => ({ userId: u, name: name(u) })), prizes: result.prizes } : null,
      showUpMinutes: SHOW_UP_MINUTES,
      createdAt: r.created_at,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    };
  }

  // ---- admins ----

  create(adminId: string, input: { name: string; funding: Funding; amount: number; maxPlayers: number; splitBp: number[] | null }): TournamentView {
    const name = input.name.replace(/\s+/g, " ").trim();
    if (!name || name.length > NAME_MAX) throw new CasinoError(400, `Give the tournament a name, up to ${NAME_MAX} characters.`);
    if (input.funding !== "house" && input.funding !== "entry") throw new CasinoError(400, "Pick house-paid or entry fee.");
    if (!Number.isSafeInteger(input.amount) || input.amount < 0) throw new CasinoError(400, "Chips must be a whole number, 0 or more.");
    if (!Number.isSafeInteger(input.maxPlayers) || input.maxPlayers < MIN_PLAYERS || input.maxPlayers > MAX_PLAYERS) {
      throw new CasinoError(400, `Allow ${MIN_PLAYERS} to ${MAX_PLAYERS} players.`);
    }
    if (input.splitBp !== null) {
      const s = input.splitBp;
      if (s.length < 1 || s.length > MAX_PLACES || s.some((bp) => !Number.isSafeInteger(bp) || bp <= 0) || s.reduce((a, b) => a + b, 0) !== BP) {
        throw new CasinoError(400, `Pay 1 to ${MAX_PLACES} places, each more than 0 %, adding up to 100 %.`);
      }
    }
    if (!this.#store.activeSeason()) throw new CasinoError(409, "There's no season on right now.");
    const t = this.#now();
    const id = randomUUID();
    const seed = newServerSeed();
    this.#store.db
      .prepare(
        `INSERT INTO backshot_tournaments (id, name, status, funding, amount, max_players, split, server_seed, server_hash, season_id, created_by, created_at, updated_at)
         VALUES (?, ?, 'signup', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, input.funding, input.amount, input.maxPlayers, input.splitBp ? JSON.stringify(input.splitBp) : null, seed, hashSeed(seed), this.#store.activeSeason()!.id, adminId, t, t);
    this.#event("create", adminId, { tournamentId: id, name, funding: input.funding, amount: input.amount, maxPlayers: input.maxPlayers, splitBp: input.splitBp });
    this.#changed(id);
    return this.view(id, adminId);
  }

  /** Closes sign-ups, draws the bracket and starts the first matches. */
  start(adminId: string, id: string): TournamentView {
    const t = this.#now();
    this.#store.tx(() => {
      const r = this.#get(id);
      if (r.status !== "signup") throw new CasinoError(409, "That tournament has already started or ended.");
      const entrants = this.#entrants(id);
      if (entrants.length < MIN_PLAYERS) throw new CasinoError(409, `It needs at least ${MIN_PLAYERS} players.`);
      const bracket = buildBracket(drawSeeds(r.server_seed, entrants));
      this.#store.db
        .prepare("UPDATE backshot_tournaments SET status = 'running', bracket = ?, started_at = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(bracket), t, t, id);
      this.#event("start", adminId, { tournamentId: id, entrants: entrants.length, seeds: bracket.seeds, serverSeed: r.server_seed });
    });
    // Entrants' casual tables still waiting for an opponent close, so they're free to play.
    for (const table of this.#game.tables()) {
      const owner = table.players[0].userId;
      if (this.#stillIn(owner)) this.#game.cancel(owner, table.id);
    }
    this.#sync(id);
    return this.view(id, adminId);
  }

  /** Calls a tournament off: matches on are ended with nobody going through, and entry fees go back. */
  cancel(adminId: string, id: string): TournamentView {
    const r = this.#get(id);
    if (r.status !== "signup" && r.status !== "running") throw new CasinoError(409, "That tournament is already over.");
    this.#cancel(r, adminId, "admin");
    return this.view(id, adminId);
  }

  // ---- players ----

  signup(userId: string, id: string): TournamentView {
    const t = this.#now();
    this.#store.tx(() => {
      const r = this.#get(id);
      if (r.status !== "signup") throw new CasinoError(409, "Sign-ups for that tournament are closed.");
      if (!this.#store.activeSeason()) throw new CasinoError(409, "There's no season on right now.");
      if (!this.#store.db.prepare("SELECT 1 FROM players WHERE user_id = ?").get(userId)) throw new CasinoError(409, "Open the casino lobby once first.");
      const entrants = this.#entrants(id);
      if (entrants.includes(userId)) throw new CasinoError(409, "You're already signed up.");
      if (entrants.length >= r.max_players) throw new CasinoError(409, "That tournament is full.");
      const fee = r.funding === "entry" ? r.amount : 0;
      if (fee > 0) {
        try {
          this.#store.move(userId, -fee, "backshot_entry", `backshot-tourney:${id}`, t);
        } catch (error) {
          if (error instanceof InsufficientFunds) throw new CasinoError(400, `The entry fee is ${fee.toLocaleString("en-US")} chips.`);
          throw error;
        }
      }
      this.#store.db.prepare("INSERT INTO backshot_tournament_entries (tournament_id, user_id, fee, at) VALUES (?, ?, ?, ?)").run(id, userId, fee, t);
      this.#event("signup", userId, { tournamentId: id, fee });
    });
    this.#changed(id);
    return this.view(id, userId);
  }

  /** Leaves before it starts, and gets the entry fee back. */
  withdraw(userId: string, id: string): TournamentView {
    const t = this.#now();
    this.#store.tx(() => {
      const r = this.#get(id);
      if (r.status !== "signup") throw new CasinoError(409, "It has started: you can't withdraw now.");
      const e = this.#store.db.prepare("SELECT fee FROM backshot_tournament_entries WHERE tournament_id = ? AND user_id = ?").get(id, userId) as { fee: number } | undefined;
      if (!e) throw new CasinoError(409, "You're not signed up.");
      if (e.fee > 0) this.#store.move(userId, e.fee, "backshot_entry", `backshot-tourney:${id}`, t);
      this.#store.db.prepare("DELETE FROM backshot_tournament_entries WHERE tournament_id = ? AND user_id = ?").run(id, userId);
      this.#event("withdraw", userId, { tournamentId: id, refund: e.fee });
    });
    this.#changed(id);
    return this.view(id, userId);
  }

  // ---- inside ----

  /**
   * Brings a running tournament up to date. The game's own calls in here can end
   * another match and so ask for a sync again: that one waits its turn, so no
   * pass ever writes a bracket it read before another pass changed it.
   */
  #sync(id: string): void {
    this.#pending.add(id);
    if (this.#syncing) return;
    this.#syncing = true;
    try {
      for (const next of this.#pending) {
        this.#pending.delete(next);
        this.#syncOnce(next);
      }
    } finally {
      this.#syncing = false;
    }
  }

  /** Records finished matches, moves winners on, starts matches whose two players are known and free, and pays out at the end. */
  #syncOnce(id: string): void {
    const r = this.#get(id);
    if (r.status !== "running" || !r.bracket) return;
    const b = JSON.parse(r.bracket) as Bracket;
    let changed = false;
    for (const m of allMatches(b)) {
      if (!m.matchId || m.winner) continue;
      const live = this.#game.match(m.matchId, null);
      if (live.status === "playing" || !live.winner) continue;
      m.winner = live.winner;
      m.loser = m.players.find((u) => u !== live.winner) ?? null;
      changed = true;
      this.#event("advance", m.winner, { tournamentId: id, match: m.key, matchId: m.matchId, loser: m.loser, reason: live.endReason });
    }
    advance(b);
    for (const m of allMatches(b)) {
      if (m.matchId || m.winner || !m.players[0] || !m.players[1]) continue;
      // The higher seed (lower number) takes seat a: they go through if nobody shows up.
      const [a, c] = [...(m.players as [string, string])].sort((x, y) => b.seeds.indexOf(x) - b.seeds.indexOf(y)) as [string, string];
      let started: MatchView;
      try {
        started = this.#game.startTournamentMatch(id, a, c);
      } catch (error) {
        // One of them is still at another table; try again next tick.
        if (error instanceof CasinoError && error.status === 409) continue;
        throw error;
      }
      m.matchId = started.id;
      changed = true;
    }
    if (changed || finished(b)) {
      this.#store.db.prepare("UPDATE backshot_tournaments SET bracket = ?, updated_at = ? WHERE id = ? AND status = 'running'").run(JSON.stringify(b), this.#now(), id);
      if (finished(b)) this.#finish(this.#get(id), b);
      this.#changed(id);
    }
  }

  #finish(r: Row, b: Bracket): void {
    const t = this.#now();
    const done = this.#store.tx(() => {
      const cur = this.#get(r.id);
      if (cur.status !== "running") return null;
      const entrants = this.#entrants(r.id);
      const placed = placings(b);
      const prizes = prizesFor(this.#pool(cur, entrants.length), this.#split(cur, entrants.length), placed);
      for (const [userId, chips] of Object.entries(prizes)) {
        if (chips > 0) this.#store.move(userId, chips, "backshot_prize", `backshot-tourney:${r.id}`, t);
      }
      const result: Result = { placings: placed, prizes };
      this.#store.db
        .prepare("UPDATE backshot_tournaments SET status = 'done', result = ?, ended_at = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(result), t, t, r.id);
      this.#stats.recordTournament({ tournamentId: r.id, winner: placed[0]!, entrants, prizes });
      return result;
    });
    if (done) this.#event("finish", done.placings[0]!, { tournamentId: r.id, ...done });
  }

  #cancel(r: Row, by: string, reason: "admin" | "season-end"): void {
    const t = this.#now();
    if (r.bracket) {
      for (const m of allMatches(JSON.parse(r.bracket) as Bracket)) if (m.matchId && !m.winner) this.#game.callOffTournamentMatch(by, m.matchId);
    }
    this.#store.tx(() => {
      const cur = this.#get(r.id);
      if (cur.status !== "signup" && cur.status !== "running") return;
      const entries = this.#store.db.prepare("SELECT user_id, fee FROM backshot_tournament_entries WHERE tournament_id = ?").all(r.id) as { user_id: string; fee: number }[];
      for (const e of entries) if (e.fee > 0) this.#store.move(e.user_id, e.fee, "backshot_entry", `backshot-tourney:${r.id}`, t);
      this.#store.db.prepare("UPDATE backshot_tournaments SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE id = ?").run(t, t, r.id);
      this.#event("cancel", by, { tournamentId: r.id, reason, refunds: entries.filter((e) => e.fee > 0).length });
    });
    this.#changed(r.id);
  }

  /**
   * Whether a player is in a running tournament and not knocked out: they haven't
   * lost yet, or they lost a semi-final and the 3rd-place playoff is still to come.
   */
  #stillIn(userId: string, only?: Row): boolean {
    for (const r of only ? [only] : this.#rows("WHERE status = 'running'")) {
      if (!r.bracket) continue;
      const b = JSON.parse(r.bracket) as Bracket;
      if (!b.seeds.includes(userId) || finished(b)) continue;
      const lost = allMatches(b).filter((m) => m.loser === userId);
      if (lost.length === 0) return true;
      const semis = b.rounds.length >= 2 ? b.rounds[b.rounds.length - 2]! : [];
      const playoff = semis.length === 2 && semis.every((m) => !m.bye);
      if (lost.length === 1 && playoff && semis.some((m) => m.loser === userId)) return true;
    }
    return false;
  }

  #split(r: Row, entrants: number): number[] {
    return r.split ? (JSON.parse(r.split) as number[]) : defaultSplit(Math.max(MIN_PLAYERS, entrants));
  }

  #pool(r: Row, entrants: number): number {
    return r.funding === "house" ? r.amount : r.amount * entrants;
  }

  #entrants(id: string): string[] {
    return (this.#store.db.prepare("SELECT user_id FROM backshot_tournament_entries WHERE tournament_id = ? ORDER BY at, user_id").all(id) as { user_id: string }[]).map((x) => x.user_id);
  }

  #get(id: string): Row {
    const r = this.#rows("WHERE id = ?", id)[0];
    if (!r) throw new CasinoError(404, "No such tournament.");
    return r;
  }

  #rows(where: string, ...args: unknown[]): Row[] {
    return this.#store.db.prepare(`SELECT * FROM backshot_tournaments ${where}`).all(...args) as Row[];
  }

  #name(userId: string): string | null {
    return (this.#store.db.prepare("SELECT name FROM players WHERE user_id = ?").get(userId) as { name: string } | undefined)?.name ?? null;
  }

  /** Lobby streams hear that this tournament changed. */
  #changed(id: string): void {
    this.#game.publish(null, { type: "tournaments", id });
  }

  #event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const id = this.#store.addEvent(this.#now(), `backshot.tourney.${type}`, userId, data);
    this.#log.info({ component: "backshot", event: `tourney.${type}`, eventId: id, user: userId, ...data }, `backshot: tourney ${type}`);
  }
}

import { randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import type { ChatLine } from "./backshot-chat.ts";
import {
  BALL_RADIUS,
  FRAME_RATE,
  HEAD_STRING_X,
  MAX_TIP_OFFSET,
  POCKETS,
  RACK_FLOATS,
  TABLE_LENGTH,
  TABLE_WIDTH,
  type BallSpot,
  type Shot,
  type ShotResult,
  rack,
} from "./backshot-physics.ts";
import {
  DISCONNECT_FORFEIT_SECONDS,
  type EndReason,
  type RackState,
  RuleError,
  SHOT_CLOCK_SECONDS,
  type Seat,
  type ShotOutcome,
  ballsPotted,
  forfeit,
  newRack,
  onTheEight,
  placeCueBall,
  shotClockFoul,
  takeShot,
} from "./backshot-rules.ts";
import type { BackshotStats } from "./backshot-stats.ts";
import { type Casino, CasinoError } from "./casino.ts";
import { floats, hashSeed, newServerSeed } from "./fair.ts";
import { type CasinoStore, InsufficientFunds } from "./store.ts";

/**
 * Backshot Billiards: tables and matches. Player against player, one rack of
 * 8-ball per casual match. The house takes nothing and pays no bonuses.
 *
 * A player opens a table with a wager; another player joins it and the match
 * starts. Both players' chips are held for the whole match (ledger kind
 * `backshot_hold`) and paid back out when it ends (`backshot_pay`), so the books
 * balance at every step and nobody can walk away owing.
 *
 * Each match has its own server seed. Its hash is shown when the match starts,
 * and the seed is revealed when it ends. Rack n uses
 * floats(serverSeed, "clientSeedA:clientSeedB", n); the first rack's last float
 * picks who breaks. So both players can check every rack.
 */

export type Wager = "winner" | "ball";
export type MatchStatus = "open" | "playing" | "done" | "cancelled" | "void";
/** Why a match ended, past the rack's own reasons. */
export type MatchEnd = EndReason | "concede" | "away" | "both-away" | "admin" | "season-end" | "cancelled" | "expired" | "no-show";

export const BACKSHOT_SETTINGS = {
  /** 1 = players can open and join tables, 0 = closed (matches already on play out). */
  backshotEnabled: { default: 1, min: 0, max: 1 },
  /**
   * Possible chip dumping: when one player's net winnings from the same opponent
   * over 24 hours reach this many chips, it goes in the admin history. 0 = off.
   */
  backshotFlagChips: { default: 10_000, min: 0, max: 1e12 },
  /**
   * XP for a chip match that ends with a winner, as basis points of the chips each
   * player put up: 25 = 0.25 %. Friendly 0-chip matches and draws earn none.
   */
  backshotXpBp: { default: 25, min: 0, max: 10_000 },
} as const;
export type BackshotSetting = keyof typeof BACKSHOT_SETTINGS;
export type BackshotSettings = Record<BackshotSetting, number>;

/** In a per-ball match each player stakes 7 balls plus the win: the most they can lose. */
export const BALL_HOLD = 8;
const DAY_MS = 24 * 3600_000;
const CLOCK_MS = SHOT_CLOCK_SECONDS * 1000;
const AWAY_MS = DISCONNECT_FORFEIT_SECONDS * 1000;
/** A table nobody joins closes by itself after this long, and its stake goes back. */
export const OPEN_TABLE_MINUTES = 30;
const OPEN_TABLE_MS = OPEN_TABLE_MINUTES * 60_000;
/** A tournament match waits this long for both players to come to the table (the owner's choice). */
export const SHOW_UP_MINUTES = 10;
const SHOW_UP_MS = SHOW_UP_MINUTES * 60_000;

/** XP for putting up `hold` chips, rounded down. */
export const xpFor = (hold: number, xpBp: number): number => Math.floor((hold * xpBp) / 10_000);

export type PlayerRef = { userId: string; name: string | null };

/** A match as players and spectators see it. The server seed shows only once it's over. */
export type MatchView = {
  id: string;
  status: MatchStatus;
  wager: Wager;
  amount: number;
  players: [PlayerRef, PlayerRef | null];
  /** The viewer's seat, or null for a spectator. */
  you: Seat | null;
  serverHash: string;
  serverSeed: string | null;
  clientSeeds: [string | null, string | null];
  rackNo: number;
  /** Shots taken so far, so a browser knows whether it has already shown one. */
  shots: number;
  breaker: Seat | null;
  rack: {
    balls: BallSpot[];
    turn: Seat;
    groups: RackState["groups"];
    ballInHand: RackState["ballInHand"];
    breakShot: boolean;
    potted: [number, number];
    onEight: [boolean, boolean];
  } | null;
  deadline: number | null;
  /** A tournament match waiting for its players: when the wait runs out. Null once both are here. */
  showBy: number | null;
  away: [number | null, number | null];
  holds: [number, number];
  pays: [number | null, number | null];
  winner: string | null;
  endReason: string | null;
  tournamentId: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
};

/** What every browser at the table gets after an action. */
export type TableEvent =
  | { type: "tables" }
  | { type: "match"; match: MatchView }
  | { type: "shot"; match: MatchView; seat: Seat; result: Pick<ShotResult, "frames" | "events" | "duration">; outcome: ShotOutcome }
  | { type: "chat"; line: ChatLine }
  | { type: "chat-delete"; id: number }
  | { type: "tournaments"; id: string }
  | { type: "aim"; seat: Seat; angle: number; power: number }
  | { type: "crowd"; people: CrowdPerson[] };

/** Someone at a match's table, for the list beside the chat. `seat` is null for a spectator. */
export type CrowdPerson = { userId: string; name: string; rating: number; seat: Seat | null };

/** The shooter's cue goes out to the table at most this often. */
export const AIM_EVERY_MS = 50;

export type DumpFlag = { matchId: string; winner: string; loser: string; netChips: number; threshold: number };

type Row = {
  id: string;
  status: MatchStatus;
  wager: Wager;
  amount: number;
  player_a: string;
  player_b: string | null;
  season_id: number | null;
  tournament_id: string | null;
  server_seed: string;
  server_hash: string;
  client_seed_a: string | null;
  client_seed_b: string | null;
  breaker: number | null;
  rack_no: number;
  state: string | null;
  shots: number;
  deadline: number | null;
  show_by: number | null;
  away_a: number | null;
  away_b: number | null;
  hold_a: number;
  hold_b: number;
  pay_a: number | null;
  pay_b: number | null;
  winner: string | null;
  end_reason: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number;
};

const other = (s: Seat): Seat => (s === 0 ? 1 : 0);

/** The floats for rack `n` of a match. One more than a rack needs: on rack 0 it picks the breaker. */
export function rackFloats(serverSeed: string, clientSeeds: [string, string], n: number): number[] {
  return floats(serverSeed, `${clientSeeds[0]}:${clientSeeds[1]}`, n, RACK_FLOATS + 1);
}

/** Who breaks the first rack, from its floats: seat 0 below one half. */
export const firstBreaker = (f: readonly number[]): Seat => (f[RACK_FLOATS]! < 0.5 ? 0 : 1);

/** How much each player puts up. */
export const holdFor = (wager: Wager, amount: number): number => (wager === "ball" ? amount * BALL_HOLD : amount);

/**
 * What each seat is paid back at the end. A draw or a void hands back the holds.
 * Winner takes all pays the winner both stakes. Per ball pays the ball price for
 * each of your group's balls you potted on your own shot, and one more for the
 * win, from your opponent's stake.
 */
export function payouts(wager: Wager, amount: number, holds: [number, number], winner: Seat | null, state: RackState | null): [number, number] {
  if (winner === null) return [holds[0], holds[1]];
  if (wager === "winner") return winner === 0 ? [holds[0] + holds[1], 0] : [0, holds[0] + holds[1]];
  const potted = state ? [ballsPotted(state, 0), ballsPotted(state, 1)] : [0, 0];
  const net0 = amount * (potted[0]! - potted[1]!) + amount * (winner === 0 ? 1 : -1);
  return [holds[0] + net0, holds[1] - net0];
}

export class BackshotGame {
  readonly #casino: Casino;
  readonly #store: CasinoStore;
  readonly #stats: BackshotStats;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #listeners: ((matchId: string | null, e: TableEvent) => void)[] = [];
  /** When each match's cue last went out (aim), so a busy browser can't flood the streams. */
  readonly #lastAim = new Map<string, number>();
  readonly #flagListeners: ((f: DumpFlag) => void)[] = [];
  #clock: ReturnType<typeof setInterval> | undefined;
  /** Whether a player has a stream open on a match. Without one (tests), everyone counts as here. */
  #here: (userId: string, matchId: string) => boolean = () => true;
  /** Why a player can't sit at a casual table right now (a tournament they're still in), or null. */
  #casualGuard: (userId: string) => string | null = () => null;

  constructor(o: { store: CasinoStore; casino: Casino; stats: BackshotStats; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#casino = o.casino;
    this.#stats = o.stats;
    this.#log = o.log;
    this.#now = o.now ?? (() => o.casino.now());
    // Tables and matches still on when a season ends are called off and every chip goes back.
    this.#casino.onSeasonEnd((at) => {
      for (const r of this.#rows("WHERE status IN ('open', 'playing')")) this.#end(r, null, "season-end", at, { rated: false });
    });
  }

  /** Runs `tick()` every second, for the shot clocks and forfeits. */
  startClock(everyMs = 1000): void {
    this.#clock ??= setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.#log.error({ err: error, event: "backshot.tick.error" }, "casino: backshot clock failed");
      }
    }, everyMs);
    this.#clock.unref();
  }

  // ---- settings ----

  setting(key: BackshotSetting): number {
    const v = this.#casino.gameSetting(key);
    return typeof v === "number" ? v : BACKSHOT_SETTINGS[key].default;
  }

  settings(): BackshotSettings {
    return Object.fromEntries(Object.keys(BACKSHOT_SETTINGS).map((k) => [k, this.setting(k as BackshotSetting)])) as BackshotSettings;
  }

  setSettings(adminId: string, changes: Partial<Record<string, number>>): BackshotSettings {
    for (const [key, value] of Object.entries(changes)) {
      const spec = BACKSHOT_SETTINGS[key as BackshotSetting];
      if (!spec) throw new CasinoError(400, `Unknown setting: ${key}`);
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
        throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      }
    }
    for (const [key, value] of Object.entries(changes)) {
      const before = this.setting(key as BackshotSetting);
      if (before !== value) this.#casino.saveGameSetting(adminId, key, before, value);
    }
    return this.settings();
  }

  /** Tournaments keep their players away from casual tables until they're out. */
  setCasualGuard(fn: (userId: string) => string | null): void {
    this.#casualGuard = fn;
  }

  /** The streams tell the game who is at which table, so a match starting with a player gone starts their away clock. */
  setPresence(fn: (userId: string, matchId: string) => boolean): void {
    this.#here = fn;
  }

  // ---- listening ----

  /** Every change at a table. `matchId` is null for changes to the list of open tables. */
  subscribe(fn: (matchId: string | null, e: TableEvent) => void): void {
    this.#listeners.push(fn);
  }

  /** Possible chip dumping, for the admin history. */
  onFlag(fn: (f: DumpFlag) => void): void {
    this.#flagListeners.push(fn);
  }

  // ---- reading ----

  /** Everything the Backshot window needs. */
  info(userId: string) {
    this.tick();
    const mine = this.#active(userId);
    return {
      enabled: this.setting("backshotEnabled") === 1,
      season: this.#casino.season(),
      balance: this.#casino.balance(userId),
      seeds: this.#casino.seeds(userId),
      shotClockSeconds: SHOT_CLOCK_SECONDS,
      forfeitSeconds: DISCONNECT_FORFEIT_SECONDS,
      openTableMinutes: OPEN_TABLE_MINUTES,
      xpBp: this.setting("backshotXpBp"),
      ballHold: BALL_HOLD,
      table: { length: TABLE_LENGTH, width: TABLE_WIDTH, ballRadius: BALL_RADIUS, headStringX: HEAD_STRING_X, pockets: POCKETS, frameRate: FRAME_RATE, maxTipOffset: MAX_TIP_OFFSET },
      tables: this.tables(userId),
      match: mine ? this.#view(mine, userId) : null,
      stats: this.#stats.stats(userId),
      theme: this.#casino.theme(),
    };
  }

  /** Open tables waiting for a second player, newest first. */
  tables(viewerId: string | null = null): MatchView[] {
    return this.#rows("WHERE status = 'open' ORDER BY created_at DESC LIMIT 100").map((r) => this.#view(r, viewerId));
  }

  /** Tables being played right now, for spectators. */
  live(): MatchView[] {
    return this.#rows("WHERE status = 'playing' ORDER BY started_at DESC LIMIT 100").map((r) => this.#view(r, null));
  }

  /** One match, seen by `viewerId` (a player or a spectator). */
  match(id: string, viewerId: string | null): MatchView {
    this.tick();
    return this.#view(this.#get(id), viewerId);
  }

  /** A player's latest finished matches. */
  recent(userId: string, limit = 20): MatchView[] {
    return this.#rows(
      "WHERE (player_a = ? OR player_b = ?) AND status IN ('done', 'void') ORDER BY ended_at DESC LIMIT ?",
      userId,
      userId,
      limit,
    ).map((r) => this.#view(r, userId));
  }

  /** Every shot, placement and clock foul in a match, for replays and checking. */
  log(id: string): { n: number; rackNo: number; seat: Seat; kind: string; input: unknown; outcome: unknown; at: number }[] {
    this.#get(id);
    return (this.#store.db.prepare("SELECT * FROM backshot_shots WHERE match_id = ? ORDER BY n").all(id) as {
      n: number; rack_no: number; seat: Seat; kind: string; input: string; outcome: string | null; at: number;
    }[]).map((r) => ({ n: r.n, rackNo: r.rack_no, seat: r.seat, kind: r.kind, input: JSON.parse(r.input), outcome: r.outcome ? JSON.parse(r.outcome) : null, at: r.at }));
  }

  // ---- tables ----

  /** Opens a table. The player's stake is held now, so they can't promise chips they don't have. */
  open(userId: string, input: { wager: Wager; amount: number }): MatchView {
    this.tick();
    const { wager, amount } = input;
    if (wager !== "winner" && wager !== "ball") throw new CasinoError(400, "Pick winner takes all or per ball.");
    if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(holdFor(wager, amount))) {
      throw new CasinoError(400, "Wager a whole number of chips, 0 or more.");
    }
    this.#checkOpen();
    const t = this.#now();
    const id = randomUUID();
    const serverSeed = newServerSeed();
    const hold = holdFor(wager, amount);
    this.#store.tx(() => {
      this.#checkFree(userId);
      this.#checkCasual(userId);
      const season = this.#store.activeSeason();
      this.#store.db
        .prepare(
          `INSERT INTO backshot_matches (id, status, wager, amount, player_a, season_id, server_seed, server_hash, hold_a, created_at, updated_at)
           VALUES (?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, wager, amount, userId, season?.id ?? null, serverSeed, hashSeed(serverSeed), hold, t, t);
      this.#hold(userId, hold, id, t);
    });
    this.#event("open", userId, { matchId: id, wager, amount, hold });
    this.#emit(null, { type: "tables" });
    return this.match(id, userId);
  }

  /** Closes your own table before anyone joins, and hands back your stake. */
  cancel(userId: string, id: string): MatchView {
    const r = this.#get(id);
    if (r.player_a !== userId) throw new CasinoError(403, "That's not your table.");
    if (r.status !== "open") throw new CasinoError(409, "Someone already joined. Concede instead.");
    this.#end(r, null, "cancelled", this.#now(), { rated: false });
    return this.match(id, userId);
  }

  /** Takes the second seat. Holds the same stake and starts the match. */
  join(userId: string, id: string): MatchView {
    this.tick();
    this.#checkOpen();
    const t = this.#now();
    const started = this.#store.tx(() => {
      const r = this.#get(id);
      if (r.status !== "open") throw new CasinoError(409, "That table is no longer open.");
      if (r.player_a === userId) throw new CasinoError(409, "You can't join your own table.");
      if (r.tournament_id !== null) throw new CasinoError(409, "That's a tournament table.");
      this.#checkFree(userId);
      this.#checkCasual(userId);
      const hold = holdFor(r.wager, r.amount);
      this.#hold(userId, hold, id, t);
      const seeds: [string, string] = [this.#casino.seeds(r.player_a).clientSeed, this.#casino.seeds(userId).clientSeed];
      const f = rackFloats(r.server_seed, seeds, 0);
      const breaker = firstBreaker(f);
      const state = newRack(rack(f), breaker);
      // Whoever opened the table may have left since: their away clock starts now. The joiner's
      // browser opens the match's stream right after joining, which stops theirs.
      const awayA = this.#here(r.player_a, id) ? null : t;
      const awayB = this.#here(userId, id) ? null : t;
      this.#store.db
        .prepare(
          `UPDATE backshot_matches SET status = 'playing', player_b = ?, client_seed_a = ?, client_seed_b = ?, breaker = ?,
             state = ?, hold_b = ?, deadline = ?, away_a = ?, away_b = ?, started_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(userId, seeds[0], seeds[1], breaker, JSON.stringify(state), hold, t + CLOCK_MS, awayA, awayB, t, t, id);
      return { breaker, hold };
    });
    this.#event("join", userId, { matchId: id, ...started });
    this.#emit(null, { type: "tables" });
    this.#emit(id, { type: "match", match: this.match(id, null) });
    return this.match(id, userId);
  }

  /**
   * Starts a tournament match between two players: no chips at stake (the prizes
   * are the tournament's), one rack. Seat a is the higher seed. Both players get
   * SHOW_UP_MINUTES to come to the table before the shot clock starts.
   */
  startTournamentMatch(tournamentId: string, a: string, b: string): MatchView {
    const t = this.#now();
    const id = randomUUID();
    const serverSeed = newServerSeed();
    this.#store.tx(() => {
      this.#checkFree(a);
      this.#checkFree(b);
      const seeds: [string, string] = [this.#casino.seeds(a).clientSeed, this.#casino.seeds(b).clientSeed];
      const f = rackFloats(serverSeed, seeds, 0);
      const breaker = firstBreaker(f);
      const state = newRack(rack(f), breaker);
      this.#store.db
        .prepare(
          `INSERT INTO backshot_matches (id, status, wager, amount, player_a, player_b, season_id, tournament_id, server_seed, server_hash,
             client_seed_a, client_seed_b, breaker, state, show_by, created_at, started_at, updated_at)
           VALUES (?, 'playing', 'winner', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, a, b, this.#store.activeSeason()?.id ?? null, tournamentId, serverSeed, hashSeed(serverSeed), seeds[0], seeds[1], breaker, JSON.stringify(state), t + SHOW_UP_MS, t, t, t);
    });
    this.#event("tourney.match", null, { matchId: id, tournamentId, players: [a, b] });
    return this.match(id, null);
  }

  // ---- play ----

  /** Puts the cue ball down while you have ball in hand. */
  place(userId: string, id: string, x: number, y: number): MatchView {
    this.tick();
    const t = this.#now();
    this.#store.tx(() => {
      const { r, seat, state } = this.#playing(id, userId);
      const next = this.#rule(() => placeCueBall(state, seat, x, y));
      this.#save(r, next, {});
      this.#record(r, seat, "place", { x, y }, null, t);
    });
    this.#emit(id, { type: "match", match: this.match(id, null) });
    return this.match(id, userId);
  }

  /**
   * Where the shooter's cue is right now (`power` is how far it's pulled back, 0 to 1),
   * so the opponent and spectators see it move. Nothing is stored: it only goes out on
   * the match's stream, and a stream that misses one just shows the next.
   */
  aim(userId: string, id: string, angle: number, power: number): boolean {
    const { seat, state } = this.#playing(id, userId);
    if (state.turn !== seat) throw new CasinoError(409, "It's not your turn.");
    const t = this.#now();
    if (t - (this.#lastAim.get(id) ?? -Infinity) < AIM_EVERY_MS) return false;
    this.#lastAim.set(id, t);
    this.#emit(id, { type: "aim", seat, angle, power });
    return true;
  }

  /** Takes a shot. `calledPocket` is needed on the 8 only. */
  shoot(userId: string, id: string, shot: Shot, calledPocket: number | null = null) {
    this.tick();
    const t = this.#now();
    const done = this.#store.tx(() => {
      const { r, seat, state } = this.#playing(id, userId);
      const played = this.#rule(() => takeShot(state, seat, shot, calledPocket));
      this.#record(r, seat, "shot", { shot, calledPocket }, played.outcome, t);
      if (played.outcome.rerack) {
        const rackNo = r.rack_no + 1;
        const f = rackFloats(r.server_seed, [r.client_seed_a!, r.client_seed_b!], rackNo);
        this.#save(r, newRack(rack(f), r.breaker as Seat), { rack_no: rackNo, deadline: t + CLOCK_MS });
      } else if (played.state.winner !== null) {
        this.#save(r, played.state, {});
        this.#end(this.#get(id), played.state.winner, played.state.endReason!, t, { rated: true, state: played.state });
      } else {
        this.#save(r, played.state, { deadline: t + CLOCK_MS });
      }
      return { seat, played };
    });
    const result = { frames: done.played.result.frames, events: done.played.result.events, duration: done.played.result.duration };
    this.#emit(id, { type: "shot", match: this.match(id, null), seat: done.seat, result, outcome: done.played.outcome });
    return { match: this.match(id, userId), result, outcome: done.played.outcome };
  }

  /** Gives up the match: the opponent wins. */
  concede(userId: string, id: string): MatchView {
    const t = this.#now();
    this.#store.tx(() => {
      const { r, seat, state } = this.#playing(id, userId);
      this.#record(r, seat, "concede", {}, null, t);
      this.#end(r, other(seat), "concede", t, { rated: true, state: forfeit(state, seat) });
    });
    this.#emit(id, { type: "match", match: this.match(id, null) });
    return this.match(id, userId);
  }

  /**
   * Whether a player is at their table, from their open event streams. Away for
   * `DISCONNECT_FORFEIT_SECONDS` forfeits the match.
   */
  present(userId: string, here: boolean): void {
    const r = this.#active(userId);
    if (!r || r.status !== "playing") return;
    // While a tournament match waits for its players, coming and going isn't timed: tick() checks who's here.
    if (r.show_by !== null) {
      this.tick();
      return;
    }
    const col = r.player_a === userId ? "away_a" : "away_b";
    const was = r.player_a === userId ? r.away_a : r.away_b;
    const t = this.#now();
    if (here && was !== null) this.#store.db.prepare(`UPDATE backshot_matches SET ${col} = NULL, updated_at = ? WHERE id = ?`).run(t, r.id);
    else if (!here && was === null) this.#store.db.prepare(`UPDATE backshot_matches SET ${col} = ?, updated_at = ? WHERE id = ?`).run(t, t, r.id);
    else return;
    this.#emit(r.id, { type: "match", match: this.#view(this.#get(r.id), null) });
  }

  /**
   * Runs the clocks: a table nobody joined in time closes, a shot clock that ran
   * out is a foul, a player away too long forfeits, and both away too long is a
   * draw. Called every second, and before every action.
   */
  tick(): void {
    this.#casino.tick();
    const t = this.#now();
    for (const r of this.#rows("WHERE status = 'open' AND created_at <= ?", t - OPEN_TABLE_MS)) {
      this.#end(r, null, "expired", t, { rated: false });
    }
    for (const r of this.#rows("WHERE status = 'playing' AND show_by IS NOT NULL")) this.#showUp(r, t);
    const due = this.#rows(
      "WHERE status = 'playing' AND show_by IS NULL AND (deadline <= ? OR away_a <= ? OR away_b <= ?)",
      t,
      t - AWAY_MS,
      t - AWAY_MS,
    );
    for (const r of due) {
      const changed = this.#store.tx(() => {
        const cur = this.#get(r.id);
        if (cur.status !== "playing") return false;
        const state = JSON.parse(cur.state!) as RackState;
        const awayA = cur.away_a !== null && cur.away_a <= t - AWAY_MS;
        const awayB = cur.away_b !== null && cur.away_b <= t - AWAY_MS;
        if (awayA && awayB) {
          this.#end(cur, null, "both-away", t, { rated: true, state });
        } else if (awayA || awayB) {
          const gone: Seat = awayA ? 0 : 1;
          this.#record(cur, gone, "away", {}, null, t);
          this.#end(cur, other(gone), "away", t, { rated: true, state: forfeit(state, gone) });
        } else if (cur.deadline !== null && cur.deadline <= t) {
          this.#record(cur, state.turn, "clock", {}, null, t);
          this.#save(cur, shotClockFoul(state), { deadline: t + CLOCK_MS });
        } else {
          return false;
        }
        return true;
      });
      if (changed) this.#emit(r.id, { type: "match", match: this.#view(this.#get(r.id), null) });
    }
  }

  /**
   * A tournament match waiting for its players: it starts once both are at the
   * table. When the wait runs out, whoever came wins; if nobody did, the higher
   * seed (seat a) goes through, unrated.
   */
  #showUp(r: Row, t: number): void {
    const here = [this.#here(r.player_a, r.id), this.#here(r.player_b!, r.id)];
    if (here[0] && here[1]) {
      this.#store.db.prepare("UPDATE backshot_matches SET show_by = NULL, deadline = ?, updated_at = ? WHERE id = ? AND show_by IS NOT NULL").run(t + CLOCK_MS, t, r.id);
      this.#emit(r.id, { type: "match", match: this.#view(this.#get(r.id), null) });
      return;
    }
    if (r.show_by! > t) return;
    const state = JSON.parse(r.state!) as RackState;
    if (here[0] || here[1]) {
      const gone: Seat = here[0] ? 1 : 0;
      this.#store.tx(() => {
        this.#record(r, gone, "no-show", {}, null, t);
        this.#end(r, other(gone), "no-show", t, { rated: true, state: forfeit(state, gone) });
      });
    } else {
      this.#end(r, 0, "no-show", t, { rated: false });
    }
  }

  /** An admin settles a stuck tournament match: `seat` goes through. Unrated. */
  adminAward(adminId: string, id: string, seat: Seat): MatchView {
    const r = this.#get(id);
    if (r.tournament_id === null) throw new CasinoError(409, "Only tournament matches can be awarded. Call this one off instead.");
    if (r.status !== "playing") throw new CasinoError(409, "That match is already over.");
    this.#end(r, seat, "admin", this.#now(), { rated: false, by: adminId });
    return this.match(id, adminId);
  }

  /** Ends a tournament match with nobody going through, when its tournament is called off. Unrated. */
  callOffTournamentMatch(adminId: string, id: string): void {
    const r = this.#get(id);
    if (r.tournament_id === null || r.status !== "playing") return;
    this.#end(r, null, "admin", this.#now(), { rated: false, by: adminId });
  }

  /** An admin calls a match off: every chip goes back and it counts as a draw. */
  adminVoid(adminId: string, id: string): MatchView {
    const r = this.#get(id);
    if (r.status !== "open" && r.status !== "playing") throw new CasinoError(409, "That match is already over.");
    if (r.tournament_id !== null) throw new CasinoError(409, "A tournament match needs a winner: award it to one player instead.");
    this.#end(r, null, "admin", this.#now(), { rated: r.status === "playing", by: adminId });
    return this.match(id, adminId);
  }

  // ---- inside ----

  #checkOpen(): void {
    if (this.setting("backshotEnabled") !== 1) throw new CasinoError(409, "Backshot Billiards is closed right now.");
    if (!this.#store.activeSeason()) throw new CasinoError(409, "This season is over. The next one starts soon!");
  }

  /** One table or match at a time. Call inside tx(). */
  #checkFree(userId: string): void {
    if (this.#active(userId)) throw new CasinoError(409, "Finish or close your other table first.");
  }

  #checkCasual(userId: string): void {
    const why = this.#casualGuard(userId);
    if (why) throw new CasinoError(409, why);
  }

  #active(userId: string): Row | undefined {
    return this.#rows("WHERE status IN ('open', 'playing') AND (player_a = ? OR player_b = ?) LIMIT 1", userId, userId)[0];
  }

  #hold(userId: string, chips: number, matchId: string, t: number): void {
    if (chips === 0) return;
    try {
      this.#store.move(userId, -chips, "backshot_hold", `backshot:${matchId}`, t);
    } catch (error) {
      if (error instanceof InsufficientFunds) throw new CasinoError(400, `You need ${chips.toLocaleString("en-US")} chips for this table.`);
      throw error;
    }
  }

  #playing(id: string, userId: string): { r: Row; seat: Seat; state: RackState } {
    const r = this.#get(id);
    const seat: Seat | null = r.player_a === userId ? 0 : r.player_b === userId ? 1 : null;
    if (seat === null) throw new CasinoError(403, "You're not playing at this table.");
    if (r.status !== "playing") throw new CasinoError(409, "This match isn't being played.");
    if (r.show_by !== null) throw new CasinoError(409, "Waiting for both players to come to the table.");
    return { r, seat, state: JSON.parse(r.state!) as RackState };
  }

  #rule<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof RuleError) throw new CasinoError(409, error.message);
      throw error;
    }
  }

  #save(r: Row, state: RackState, extra: { rack_no?: number; deadline?: number }): void {
    this.#store.db
      .prepare("UPDATE backshot_matches SET state = ?, rack_no = ?, deadline = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(state), extra.rack_no ?? r.rack_no, extra.deadline ?? r.deadline, this.#now(), r.id);
  }

  #record(r: Row, seat: Seat, kind: string, input: unknown, outcome: unknown, t: number): void {
    const n = (this.#store.db.prepare("SELECT coalesce(max(n), 0) + 1 AS n FROM backshot_shots WHERE match_id = ?").get(r.id) as { n: number }).n;
    this.#store.db
      .prepare("INSERT INTO backshot_shots VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, n, r.rack_no, seat, kind, JSON.stringify(input), outcome === null ? null : JSON.stringify(outcome), t);
    if (kind === "shot") this.#store.db.prepare("UPDATE backshot_matches SET shots = shots + 1 WHERE id = ?").run(r.id);
  }

  /**
   * Ends a match and pays everyone back in one transaction. `winner` null is a
   * draw (or, unrated, a void). Rated matches go into both players' stats.
   */
  #end(r: Row, winner: Seat | null, reason: MatchEnd, t: number, o: { rated: boolean; state?: RackState; by?: string }): void {
    const flags: DumpFlag[] = [];
    this.#lastAim.delete(r.id);
    this.#store.tx(() => {
      const cur = this.#get(r.id);
      if (cur.status !== "open" && cur.status !== "playing") return;
      const holds: [number, number] = [cur.hold_a, cur.hold_b];
      const state = o.state ?? (cur.state ? (JSON.parse(cur.state) as RackState) : null);
      const pays = payouts(cur.wager, cur.amount, holds, winner, state);
      if (cur.player_b === null && pays[1] !== 0) throw new Error("an open table can't pay seat b");
      const ref = `backshot:${cur.id}`;
      if (pays[0] > 0) this.#store.move(cur.player_a, pays[0], "backshot_pay", ref, t);
      if (pays[1] > 0) this.#store.move(cur.player_b!, pays[1], "backshot_pay", ref, t);
      const status: MatchStatus = cur.status === "open" ? "cancelled" : o.rated ? "done" : "void";
      const winnerId = winner === null ? null : winner === 0 ? cur.player_a : cur.player_b;
      this.#store.db
        .prepare(
          `UPDATE backshot_matches SET status = ?, state = coalesce(?, state), pay_a = ?, pay_b = ?, winner = ?, end_reason = ?,
             deadline = NULL, show_by = NULL, ended_at = ?, updated_at = ? WHERE id = ?`,
        )
        .run(status, state ? JSON.stringify(state) : null, pays[0], pays[1], winnerId, reason, t, t, cur.id);
      if (status === "done") {
        const early: [number, number] = [0, 0];
        if (reason === "early-eight" && winner !== null) early[other(winner)] = 1;
        this.#stats.recordMatch({ matchId: cur.id, players: [cur.player_a, cur.player_b!], winner: winnerId, earlyEights: early, tournamentId: cur.tournament_id });
        if (winnerId && cur.amount > 0) {
          // XP on the chips each player put up; a draw hands every chip back, so it earns none.
          const xpBp = this.setting("backshotXpBp");
          const xp: [number, number] = [xpFor(cur.hold_a, xpBp), xpFor(cur.hold_b, xpBp)];
          this.#store.addXp(cur.player_a, xp[0]);
          this.#store.addXp(cur.player_b!, xp[1]);
          if (xp[0] + xp[1] > 0) this.#event("xp", winnerId, { matchId: cur.id, players: [cur.player_a, cur.player_b], xp, xpBp });
          const loserId = winnerId === cur.player_a ? cur.player_b! : cur.player_a;
          const flag = this.#flagCheck(cur.id, winnerId, loserId, t);
          if (flag) flags.push(flag);
        }
      }
      this.#event("end", winnerId, { matchId: cur.id, status, reason, winner: winnerId, players: [cur.player_a, cur.player_b], holds, pays, by: o.by });
    });
    for (const f of flags) {
      this.#event("flag", f.winner, f);
      for (const fn of this.#flagListeners) fn(f);
    }
    this.#emit(null, { type: "tables" });
    this.#emit(r.id, { type: "match", match: this.#view(this.#get(r.id), null) });
  }

  /**
   * Possible chip dumping: the winner's net chips from this opponent over the
   * last 24 hours just reached the flag amount. Flagged once as it crosses, not
   * on every match after.
   */
  #flagCheck(matchId: string, winner: string, loser: string, t: number): DumpFlag | null {
    const threshold = this.setting("backshotFlagChips");
    if (threshold <= 0) return null;
    const rows = this.#rows(
      `WHERE status = 'done' AND ended_at > ? AND amount > 0
         AND ((player_a = ? AND player_b = ?) OR (player_a = ? AND player_b = ?))`,
      t - DAY_MS,
      winner,
      loser,
      loser,
      winner,
    );
    const netOf = (row: Row) => (row.player_a === winner ? row.pay_a! - row.hold_a : row.pay_b! - row.hold_b);
    const net = rows.reduce((sum, row) => sum + netOf(row), 0);
    const thisMatch = rows.find((row) => row.id === matchId);
    const before = net - (thisMatch ? netOf(thisMatch) : 0);
    return before < threshold && net >= threshold ? { matchId, winner, loser, netChips: net, threshold } : null;
  }

  #get(id: string): Row {
    const r = this.#rows("WHERE id = ?", id)[0];
    if (!r) throw new CasinoError(404, "No such table.");
    return r;
  }

  #rows(where: string, ...args: unknown[]): Row[] {
    return this.#store.db.prepare(`SELECT * FROM backshot_matches ${where}`).all(...args) as Row[];
  }

  #name(userId: string): string | null {
    return (this.#store.db.prepare("SELECT name FROM players WHERE user_id = ?").get(userId) as { name: string } | undefined)?.name ?? null;
  }

  #view(r: Row, viewerId: string | null): MatchView {
    const state = r.state ? (JSON.parse(r.state) as RackState) : null;
    const over = r.status !== "open" && r.status !== "playing";
    return {
      id: r.id,
      status: r.status,
      wager: r.wager,
      amount: r.amount,
      players: [{ userId: r.player_a, name: this.#name(r.player_a) }, r.player_b ? { userId: r.player_b, name: this.#name(r.player_b) } : null],
      you: viewerId === r.player_a ? 0 : viewerId !== null && viewerId === r.player_b ? 1 : null,
      serverHash: r.server_hash,
      serverSeed: over ? r.server_seed : null,
      clientSeeds: [r.client_seed_a, r.client_seed_b],
      rackNo: r.rack_no,
      shots: r.shots,
      breaker: r.breaker as Seat | null,
      rack: state
        ? {
            balls: state.balls,
            turn: state.turn,
            groups: state.groups,
            ballInHand: state.ballInHand,
            breakShot: state.breakShot,
            potted: [ballsPotted(state, 0), ballsPotted(state, 1)],
            onEight: [onTheEight(state, 0), onTheEight(state, 1)],
          }
        : null,
      deadline: r.deadline,
      showBy: r.show_by,
      away: [r.away_a, r.away_b],
      holds: [r.hold_a, r.hold_b],
      pays: [r.pay_a, r.pay_b],
      winner: r.winner,
      endReason: r.end_reason,
      tournamentId: r.tournament_id,
      createdAt: r.created_at,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    };
  }

  #event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const id = this.#store.addEvent(this.#now(), `backshot.${type}`, userId, data);
    this.#log.info({ component: "backshot", event: type, eventId: id, user: userId, ...data }, `backshot: ${type}`);
  }

  /** Sends an event to a match's streams (null: the lobby's), for parts that aren't the game: its chat, tournaments. */
  publish(matchId: string | null, e: TableEvent): void {
    this.#emit(matchId, e);
  }

  /** Tells the streams. A match in an event is seen by nobody (`you` is null): each stream fills in its own seat. */
  #emit(matchId: string | null, e: TableEvent): void {
    for (const fn of this.#listeners) {
      try {
        fn(matchId, e);
      } catch (error) {
        this.#log.error({ component: "backshot", err: error }, "backshot: listener failed");
      }
    }
  }
}

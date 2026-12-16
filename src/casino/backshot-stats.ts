import type { CasinoStore } from "./store.ts";

/**
 * Backshot Billiards: Elo ratings and lifetime stats. These are bragging rights
 * only. They pay nothing, and no season reset touches them, so they stay with a
 * player's account for good.
 *
 * Each player has a rating, match wins, losses and draws, how many times they
 * sank the 8 too early, tournament wins and losses (every tournament entered and
 * not won is a loss), and the total chips won in tournament prizes.
 *
 * A match is rated once, whoever won it. A draw is a match that ended with no
 * winner, such as both players leaving or an admin calling it off.
 */

/** Every player starts here (the owner's choice). */
export const START_RATING = 1000;
/** The most a rating can move in one match. */
export const K_FACTOR = 32;

export type PoolStats = {
  userId: string;
  name: string | null;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
  earlyEights: number;
  tourneyWins: number;
  tourneyLosses: number;
  tourneyPrizes: number;
};

export type RatedMatch = {
  matchId: string;
  opponent: string;
  opponentName: string | null;
  /** "win", "loss" or "draw", for the player asked about. */
  result: "win" | "loss" | "draw";
  ratingBefore: number;
  change: number;
  tournamentId: string | null;
  at: number;
};

/** The chance the first player wins, from the two ratings (the Elo formula). */
export function expectedScore(rating: number, opponent: number): number {
  return 1 / (1 + 10 ** ((opponent - rating) / 400));
}

/**
 * How much the first player's rating moves after a match. `score` is 1 for a
 * win, 0.5 for a draw and 0 for a loss. The opponent moves by the same amount
 * the other way, so rating points are never made or lost.
 */
export function ratingChange(rating: number, opponent: number, score: 0 | 0.5 | 1): number {
  return Math.round(K_FACTOR * (score - expectedScore(rating, opponent)));
}

type Row = {
  user_id: string;
  name: string | null;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
  early_eights: number;
  tourney_wins: number;
  tourney_losses: number;
  tourney_prizes: number;
};

const toStats = (r: Row): PoolStats => ({
  userId: r.user_id,
  name: r.name,
  rating: r.rating,
  wins: r.wins,
  losses: r.losses,
  draws: r.draws,
  earlyEights: r.early_eights,
  tourneyWins: r.tourney_wins,
  tourneyLosses: r.tourney_losses,
  tourneyPrizes: r.tourney_prizes,
});

const SELECT = `SELECT s.*, p.name FROM backshot_stats s LEFT JOIN players p ON p.user_id = s.user_id`;

export class BackshotStats {
  readonly #store: CasinoStore;
  readonly #now: () => number;

  constructor(o: { store: CasinoStore; now?: () => number }) {
    this.#store = o.store;
    this.#now = o.now ?? Date.now;
  }

  /** A player's stats. Someone who has never played gets the starting rating and zeros. */
  stats(userId: string): PoolStats {
    const row = this.#store.db.prepare(`${SELECT} WHERE s.user_id = ?`).get(userId) as Row | undefined;
    if (row) return toStats(row);
    const name = (this.#store.db.prepare("SELECT name FROM players WHERE user_id = ?").get(userId) as { name: string } | undefined)?.name ?? null;
    return { userId, name, rating: START_RATING, wins: 0, losses: 0, draws: 0, earlyEights: 0, tourneyWins: 0, tourneyLosses: 0, tourneyPrizes: 0 };
  }

  /** The highest-rated players who have finished at least one match. Ties go to more wins. */
  leaderboard(limit = 50): (PoolStats & { place: number })[] {
    const rows = this.#store.db
      .prepare(`${SELECT} WHERE s.wins + s.losses + s.draws > 0 ORDER BY s.rating DESC, s.wins DESC, s.user_id LIMIT ?`)
      .all(limit) as Row[];
    // Equal ratings share a place.
    let place = 0;
    return rows.map((r, i) => {
      if (i === 0 || r.rating !== rows[i - 1]!.rating) place = i + 1;
      return { ...toStats(r), place };
    });
  }

  /** A player's latest rated matches, newest first. */
  history(userId: string, limit = 20): RatedMatch[] {
    const rows = this.#store.db
      .prepare(
        `SELECT r.*, pa.name AS name_a, pb.name AS name_b FROM backshot_results r
         LEFT JOIN players pa ON pa.user_id = r.player_a LEFT JOIN players pb ON pb.user_id = r.player_b
         WHERE r.player_a = ? OR r.player_b = ? ORDER BY r.at DESC, r.rowid DESC LIMIT ?`,
      )
      .all(userId, userId, limit) as {
      match_id: string;
      player_a: string;
      player_b: string;
      winner: string | null;
      rating_a: number;
      rating_b: number;
      change_a: number;
      tournament_id: string | null;
      at: number;
      name_a: string | null;
      name_b: string | null;
    }[];
    return rows.map((r) => {
      const isA = r.player_a === userId;
      return {
        matchId: r.match_id,
        opponent: isA ? r.player_b : r.player_a,
        opponentName: isA ? r.name_b : r.name_a,
        result: r.winner === null ? "draw" : r.winner === userId ? "win" : "loss",
        ratingBefore: isA ? r.rating_a : r.rating_b,
        change: isA ? r.change_a : -r.change_a,
        tournamentId: r.tournament_id,
        at: r.at,
      };
    });
  }

  /**
   * Rates a finished match and adds it to both players' stats. `winner` is a
   * player's id, or null for a draw. `earlyEights` counts the racks each player
   * lost by sinking the 8 too early. Recording the same match twice changes
   * nothing, so a retry after a crash is safe. Returns each player's change.
   */
  recordMatch(m: {
    matchId: string;
    players: [string, string];
    winner: string | null;
    earlyEights?: [number, number];
    tournamentId?: string | null;
  }): { changes: [number, number]; recorded: boolean } {
    const [a, b] = m.players;
    if (a === b) throw new Error("A match needs two different players.");
    if (m.winner !== null && m.winner !== a && m.winner !== b) throw new Error("The winner must be one of the players.");
    const eights = m.earlyEights ?? [0, 0];
    if (!eights.every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error("earlyEights must be whole numbers, 0 or more.");
    const db = this.#store.db;
    return this.#store.tx(() => {
      const done = db.prepare("SELECT change_a FROM backshot_results WHERE match_id = ?").get(m.matchId) as { change_a: number } | undefined;
      if (done) return { changes: [done.change_a, -done.change_a], recorded: false };
      const t = this.#now();
      const ra = this.#ensure(a, t);
      const rb = this.#ensure(b, t);
      const score = m.winner === null ? 0.5 : m.winner === a ? 1 : 0;
      const change = ratingChange(ra, rb, score);
      const bump = db.prepare(
        `UPDATE backshot_stats SET rating = rating + ?, wins = wins + ?, losses = losses + ?, draws = draws + ?,
           early_eights = early_eights + ?, updated_at = ? WHERE user_id = ?`,
      );
      bump.run(change, score === 1 ? 1 : 0, score === 0 ? 1 : 0, score === 0.5 ? 1 : 0, eights[0], t, a);
      bump.run(-change, score === 0 ? 1 : 0, score === 1 ? 1 : 0, score === 0.5 ? 1 : 0, eights[1], t, b);
      db.prepare("INSERT INTO backshot_results VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(m.matchId, a, b, m.winner, ra, rb, change, m.tournamentId ?? null, t);
      return { changes: [change, -change], recorded: true };
    });
  }

  /**
   * Adds a finished tournament to everyone's stats: a tournament win for the
   * winner, a loss for every other entrant, and each player's prize chips.
   * Recording the same tournament twice changes nothing.
   */
  recordTournament(t: { tournamentId: string; winner: string; entrants: string[]; prizes: Record<string, number> }): boolean {
    const entrants = [...new Set(t.entrants)];
    if (!entrants.includes(t.winner)) throw new Error("The winner must be an entrant.");
    for (const [id, chips] of Object.entries(t.prizes)) {
      if (!entrants.includes(id)) throw new Error("Only entrants can win prizes.");
      if (!Number.isSafeInteger(chips) || chips < 0) throw new Error("Prizes must be whole chips, 0 or more.");
    }
    const db = this.#store.db;
    return this.#store.tx(() => {
      if (db.prepare("SELECT 1 FROM backshot_tournament_results WHERE tournament_id = ?").get(t.tournamentId)) return false;
      const at = this.#now();
      const add = db.prepare("INSERT INTO backshot_tournament_results VALUES (?, ?, ?, ?, ?)");
      const bump = db.prepare(
        `UPDATE backshot_stats SET tourney_wins = tourney_wins + ?, tourney_losses = tourney_losses + ?,
           tourney_prizes = tourney_prizes + ?, updated_at = ? WHERE user_id = ?`,
      );
      for (const id of entrants) {
        const won = id === t.winner ? 1 : 0;
        const prize = t.prizes[id] ?? 0;
        this.#ensure(id, at);
        add.run(t.tournamentId, id, won, prize, at);
        bump.run(won, 1 - won, prize, at, id);
      }
      return true;
    });
  }

  /** Makes sure a player has a stats row and returns their rating. Call inside tx(). */
  #ensure(userId: string, t: number): number {
    const db = this.#store.db;
    db.prepare("INSERT OR IGNORE INTO backshot_stats (user_id, rating, updated_at) VALUES (?, ?, ?)").run(userId, START_RATING, t);
    return (db.prepare("SELECT rating FROM backshot_stats WHERE user_id = ?").get(userId) as { rating: number }).rating;
  }
}

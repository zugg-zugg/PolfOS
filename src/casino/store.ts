import Database from "better-sqlite3";

/**
 * Polfwack Casino's own database, kept apart from the streamer's and from the
 * Discord casino bot's economy until the January cutover. Balances are whole
 * credits. Every change to a balance is a ledger row, so the books can always
 * be checked: balance = sum of the user's ledger deltas.
 */

const MIGRATIONS = [
  `
CREATE TABLE wallets (user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK (balance >= 0), updated_at INTEGER NOT NULL);
CREATE TABLE ledger (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX ledger_user ON ledger (user_id, id);
CREATE TABLE seeds (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  server_seed TEXT NOT NULL,
  server_hash TEXT NOT NULL,
  client_seed TEXT NOT NULL,
  nonce INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revealed_at INTEGER
);
CREATE UNIQUE INDEX seeds_active ON seeds (user_id) WHERE revealed_at IS NULL;
CREATE TABLE bets (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  amount INTEGER NOT NULL,
  payout INTEGER NOT NULL,
  multiplier_bp INTEGER NOT NULL,
  detail TEXT NOT NULL,
  seed_id INTEGER NOT NULL REFERENCES seeds (id),
  nonce INTEGER NOT NULL,
  house_edge_bp INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX bets_user ON bets (user_id, id);
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  user_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX events_type ON events (type, id);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`,
  // 2: players (their Discord name, picture and perks), daily check-ins, the visit counter
  `
CREATE TABLE players (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  nitro INTEGER NOT NULL DEFAULT 0,
  booster INTEGER NOT NULL DEFAULT 0,
  xp INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  checkin_day TEXT,
  joined_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE INDEX players_seen ON players (seen_at);
CREATE INDEX bets_at ON bets (at);
CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`,
  // 3: the daily punch card (rolling 24 hours, like the Discord bot), win bonuses, and seasons
  `
ALTER TABLE players ADD COLUMN punch_at INTEGER;
ALTER TABLE players ADD COLUMN bonus_until INTEGER;
ALTER TABLE players ADD COLUMN season_id INTEGER;
UPDATE players SET streak = 0;
ALTER TABLE bets ADD COLUMN bonus INTEGER NOT NULL DEFAULT 0;
CREATE TABLE seasons (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('scheduled', 'active', 'ended')),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT,
  starting_credits INTEGER NOT NULL,
  created_by TEXT,
  started_by TEXT,
  ended_by TEXT,
  winner_id TEXT,
  winner_name TEXT,
  winner_balance INTEGER
);
CREATE UNIQUE INDEX seasons_one_each ON seasons (state) WHERE state != 'ended';
CREATE TABLE season_notices (
  season_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  hours INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (season_id, user_id, hours)
);
CREATE TABLE standings (
  season_id INTEGER NOT NULL REFERENCES seasons (id),
  rank INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  balance INTEGER NOT NULL,
  xp INTEGER NOT NULL,
  PRIMARY KEY (season_id, rank)
);
`,
  // 4: Mines rounds. Open rounds live here; the layout never leaves the server until the round ends.
  `
CREATE TABLE mines_rounds (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  mines INTEGER NOT NULL,
  seed_id INTEGER NOT NULL REFERENCES seeds (id),
  nonce INTEGER NOT NULL,
  house_edge_bp INTEGER NOT NULL,
  revealed TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  auto INTEGER NOT NULL DEFAULT 0,
  request_id TEXT,
  ip TEXT,
  bet_id INTEGER REFERENCES bets (id),
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX mines_open_round ON mines_rounds (user_id) WHERE status = 'open';
CREATE INDEX mines_rounds_status ON mines_rounds (status, updated_at);
`,
  // 5: Mines caps locked on each round at its start, and every winner of a season (ties share the win)
  `
ALTER TABLE mines_rounds ADD COLUMN max_multiplier INTEGER;
ALTER TABLE mines_rounds ADD COLUMN max_payout INTEGER;
ALTER TABLE seasons ADD COLUMN winners TEXT;
`,
  // 6: Blackjack rounds. The table (cards, hole card included) never leaves the server until the round ends.
  `
CREATE TABLE blackjack_rounds (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  seed_id INTEGER NOT NULL REFERENCES seeds (id),
  nonce INTEGER NOT NULL,
  max_payout INTEGER NOT NULL,
  state TEXT NOT NULL,
  staked INTEGER NOT NULL,
  status TEXT NOT NULL,
  request_id TEXT,
  ip TEXT,
  bet_id INTEGER REFERENCES bets (id),
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX blackjack_open_round ON blackjack_rounds (user_id) WHERE status = 'open';
CREATE INDEX blackjack_rounds_status ON blackjack_rounds (status, updated_at);
`,
  // 7: Bayou Big Wheel's daily free spin: when each player last took it (cleared by the season reset).
  `
ALTER TABLE players ADD COLUMN free_spin_at INTEGER;
`,
  // 8: Bustin.tv. Here rather than in its own file so chips and their records move in one transaction.
  `
CREATE TABLE bustin_channels (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  key_hash TEXT NOT NULL,
  overlay_hash TEXT NOT NULL UNIQUE,
  sub_price INTEGER NOT NULL,
  emote_prefix TEXT UNIQUE,
  slow_s INTEGER NOT NULL DEFAULT 0,
  sub_only INTEGER NOT NULL DEFAULT 0,
  disabled_at INTEGER,
  disabled_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_live_at INTEGER
);
CREATE TABLE bustin_broadcasts (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  conn_id TEXT,
  ip TEXT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  tracks TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_reason TEXT,
  peak_viewers INTEGER NOT NULL DEFAULT 0,
  bytes_received INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX bustin_live ON bustin_broadcasts (channel) WHERE ended_at IS NULL;
CREATE INDEX bustin_broadcasts_channel ON bustin_broadcasts (channel, id);
CREATE TABLE bustin_follows (
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel)
);
CREATE INDEX bustin_followers ON bustin_follows (channel);
CREATE TABLE bustin_mods (
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  user_id TEXT NOT NULL,
  added_by TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (channel, user_id)
);
CREATE TABLE bustin_bans (
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  user_id TEXT NOT NULL,
  until INTEGER,
  by TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (channel, user_id)
);
CREATE TABLE bustin_chat (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  user_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  amount INTEGER,
  at INTEGER NOT NULL,
  deleted_at INTEGER,
  deleted_by TEXT
);
CREATE INDEX bustin_chat_channel ON bustin_chat (channel, id);
CREATE INDEX bustin_chat_at ON bustin_chat (at);
CREATE TABLE bustin_emotes (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  code TEXT NOT NULL,
  tier TEXT NOT NULL,
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  deleted_by TEXT
);
CREATE UNIQUE INDEX bustin_emote_code ON bustin_emotes (code) WHERE deleted_at IS NULL;
CREATE TABLE bustin_emote_reports (
  id INTEGER PRIMARY KEY,
  emote_id INTEGER NOT NULL REFERENCES bustin_emotes (id),
  user_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT,
  UNIQUE (emote_id, user_id)
);
CREATE TABLE bustin_donations (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  from_user TEXT NOT NULL,
  amount INTEGER NOT NULL,
  cut INTEGER NOT NULL,
  net INTEGER NOT NULL,
  message TEXT NOT NULL,
  season_id INTEGER NOT NULL REFERENCES seasons (id),
  at INTEGER NOT NULL
);
CREATE INDEX bustin_donations_from ON bustin_donations (from_user, at);
CREATE INDEX bustin_donations_channel ON bustin_donations (channel, id);
CREATE TABLE bustin_subs (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL REFERENCES bustin_channels (user_id),
  user_id TEXT NOT NULL,
  season_id INTEGER NOT NULL REFERENCES seasons (id),
  price INTEGER NOT NULL,
  cut INTEGER NOT NULL,
  net INTEGER NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (channel, user_id, season_id)
);
CREATE INDEX bustin_subs_user ON bustin_subs (user_id, at);
`,
  // 9: Backshot Billiards ratings and stats. Bragging rights only: no season
  // reset touches these tables, so they stay with a player for good.
  `
CREATE TABLE backshot_stats (
  user_id TEXT PRIMARY KEY,
  rating INTEGER NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  early_eights INTEGER NOT NULL DEFAULT 0,
  tourney_wins INTEGER NOT NULL DEFAULT 0,
  tourney_losses INTEGER NOT NULL DEFAULT 0,
  tourney_prizes INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX backshot_stats_rating ON backshot_stats (rating DESC);
CREATE TABLE backshot_results (
  match_id TEXT PRIMARY KEY,
  player_a TEXT NOT NULL,
  player_b TEXT NOT NULL,
  winner TEXT,
  rating_a INTEGER NOT NULL,
  rating_b INTEGER NOT NULL,
  change_a INTEGER NOT NULL,
  tournament_id TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX backshot_results_a ON backshot_results (player_a, at);
CREATE INDEX backshot_results_b ON backshot_results (player_b, at);
CREATE TABLE backshot_tournament_results (
  tournament_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  won INTEGER NOT NULL,
  prize INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tournament_id, user_id)
);
`,
  // 10: Backshot Billiards tables and matches. Seat a is whoever opened the table.
  // Chips are held (ledger kind backshot_hold) while a match is on and paid back
  // out (backshot_pay) when it ends, so the books balance at every step.
  `
CREATE TABLE backshot_matches (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  wager TEXT NOT NULL,
  amount INTEGER NOT NULL,
  player_a TEXT NOT NULL,
  player_b TEXT,
  season_id INTEGER,
  tournament_id TEXT,
  server_seed TEXT NOT NULL,
  server_hash TEXT NOT NULL,
  client_seed_a TEXT,
  client_seed_b TEXT,
  breaker INTEGER,
  rack_no INTEGER NOT NULL DEFAULT 0,
  state TEXT,
  shots INTEGER NOT NULL DEFAULT 0,
  deadline INTEGER,
  away_a INTEGER,
  away_b INTEGER,
  hold_a INTEGER NOT NULL DEFAULT 0,
  hold_b INTEGER NOT NULL DEFAULT 0,
  pay_a INTEGER,
  pay_b INTEGER,
  winner TEXT,
  end_reason TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX backshot_matches_status ON backshot_matches (status, updated_at);
CREATE INDEX backshot_matches_a ON backshot_matches (player_a, ended_at);
CREATE INDEX backshot_matches_b ON backshot_matches (player_b, ended_at);
CREATE TABLE backshot_shots (
  match_id TEXT NOT NULL REFERENCES backshot_matches (id),
  n INTEGER NOT NULL,
  rack_no INTEGER NOT NULL,
  seat INTEGER NOT NULL,
  kind TEXT NOT NULL,
  input TEXT NOT NULL,
  outcome TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (match_id, n)
);
`,
  // 11: Backshot Billiards table chat, kept 7 days (deleted lines too, for the record),
  // and chat timeouts, which cover every table's chat.
  `
CREATE TABLE backshot_chat (
  id INTEGER PRIMARY KEY,
  match_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  deleted_by TEXT,
  deleted_at INTEGER
);
CREATE INDEX backshot_chat_match ON backshot_chat (match_id, id);
CREATE INDEX backshot_chat_at ON backshot_chat (at);
CREATE TABLE backshot_chat_timeouts (
  user_id TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  by TEXT NOT NULL,
  at INTEGER NOT NULL
);
`,  // 12: Backshot Billiards tournaments. Admins create them; players sign up (paying the
  // entry fee, ledger kind backshot_entry, if there is one); the bracket is drawn from the
  // tournament's server seed when it starts and kept as JSON. Prizes are backshot_prize.
  // Tournament matches wait for their players (show_by) before the shot clock starts.
  `
CREATE TABLE backshot_tournaments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  funding TEXT NOT NULL,
  amount INTEGER NOT NULL,
  max_players INTEGER NOT NULL,
  split TEXT,
  server_seed TEXT NOT NULL,
  server_hash TEXT NOT NULL,
  season_id INTEGER,
  bracket TEXT,
  result TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE backshot_tournament_entries (
  tournament_id TEXT NOT NULL REFERENCES backshot_tournaments (id),
  user_id TEXT NOT NULL,
  fee INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tournament_id, user_id)
);
ALTER TABLE backshot_matches ADD COLUMN show_by INTEGER;
`,
  // 13: Hilo rounds. The cards to come never leave the server until the round ends. A called shot's
  // stake, table multiplier and bonus are kept on the round; the bonus is paid the moment the mark is hit.
  `
CREATE TABLE hilo_rounds (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  seed_id INTEGER NOT NULL REFERENCES seeds (id),
  nonce INTEGER NOT NULL,
  house_edge_bp INTEGER NOT NULL,
  max_multiplier INTEGER NOT NULL,
  max_payout INTEGER NOT NULL,
  shot_mark INTEGER NOT NULL DEFAULT 0,
  shot_stake INTEGER NOT NULL DEFAULT 0,
  shot_bp INTEGER NOT NULL DEFAULT 0,
  shot_paid INTEGER NOT NULL DEFAULT 0,
  shot_hit_at INTEGER,
  actions TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  request_id TEXT,
  ip TEXT,
  bet_id INTEGER REFERENCES bets (id),
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX hilo_open_round ON hilo_rounds (user_id) WHERE status = 'open';
CREATE INDEX hilo_rounds_status ON hilo_rounds (status, updated_at);
`,
];

export interface Player {
  userId: string;
  name: string;
  avatar: string | null;
  nitro: boolean;
  booster: boolean;
  xp: number;
  /** The punch card's last punched day, 1-7 (0 = never punched). */
  streak: number;
  /** When they last punched the daily card. */
  punchAt: number | null;
  /** Their full-card win bonus runs until this time. */
  bonusUntil: number | null;
  /** When they last took Bayou Big Wheel's daily free spin. */
  freeSpinAt: number | null;
  /** The season their balance belongs to. */
  seasonId: number | null;
  joinedAt: number;
  seenAt: number;
}

export interface Season {
  id: number;
  name: string;
  /** Scheduled (waiting for its start), active, or ended. At most one of each of the first two. */
  state: "scheduled" | "active" | "ended";
  /** The planned start; once active, when it really started. */
  startsAt: number;
  /** When it ends by itself. */
  endsAt: number;
  endedAt: number | null;
  /** "time" (it reached its end) or "admin" (stopped early). */
  endReason: string | null;
  startingCredits: number;
  createdBy: string | null;
  startedBy: string | null;
  endedBy: string | null;
  /** The first winner (kept for old readers); `winners` has everyone tied for the most chips. */
  winnerId: string | null;
  /** Every winner's name, joined with " & " when they tied. */
  winnerName: string | null;
  winnerBalance: number | null;
  /** Everyone who finished with the most chips: a tie shares the win. Empty when nobody had chips. */
  winners: { userId: string; name: string }[];
}

export interface Standing {
  /** Position in the list (unique). */
  rank: number;
  /** Shared place: players with the same chips share it (1, 1, 3). */
  place: number;
  /** Finished with the most chips (and more than none). */
  winner: boolean;
  userId: string;
  name: string;
  balance: number;
  xp: number;
}

export interface Seed {
  id: number;
  userId: string;
  serverSeed: string;
  serverHash: string;
  clientSeed: string;
  nonce: number;
  createdAt: number;
  revealedAt: number | null;
}

export interface Bet {
  id: number;
  userId: string;
  game: string;
  amount: number;
  payout: number;
  multiplierBp: number;
  detail: unknown;
  seedId: number;
  nonce: number;
  houseEdgeBp: number;
  /** Paid on top of the payout (VIP and full-card bonuses), outside the provably fair result. */
  bonus: number;
  balanceAfter: number;
  at: number;
}

export interface CasinoEvent {
  id: number;
  at: number;
  type: string;
  userId: string | null;
  data: Record<string, unknown>;
}

export type LedgerKind = "grant" | "bet" | "payout" | "bonus" | "daily" | "freespin" | "season" | "adjust" | "bustin_give" | "bustin_get" | "backshot_hold" | "backshot_pay" | "backshot_entry" | "backshot_prize";

export class CasinoStore {
  readonly #db: Database.Database;

  constructor(file: string) {
    this.#db = new Database(file, { timeout: 10_000 });
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("foreign_keys = ON");
    this.tx(() => {
      const version = this.#db.pragma("user_version", { simple: true }) as number;
      for (const [i, sql] of MIGRATIONS.entries()) {
        if (i < version) continue;
        this.#db.exec(sql);
        this.#db.pragma(`user_version = ${i + 1}`);
      }
    });
  }

  /** For games that keep their own tables (src/casino/mines-game.ts). Use inside tx() for writes. */
  get db(): Database.Database {
    return this.#db;
  }

  close(): void {
    this.#db.close();
  }

  /** Takes the write lock first, so two bets from one player can never interleave. */
  tx<T>(fn: () => T): T {
    return this.#db.transaction(fn).immediate();
  }

  #run(sql: string, ...args: unknown[]) {
    return this.#db.prepare(sql).run(...args);
  }

  #all<T>(sql: string, ...args: unknown[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }

  // ---- balances ----

  balance(userId: string): number {
    return this.#all<{ balance: number }>("SELECT balance FROM wallets WHERE user_id = ?", userId)[0]?.balance ?? 0;
  }

  /** Changes a balance and records why. Throws if it would go below zero. Call inside tx(). */
  move(userId: string, delta: number, kind: LedgerKind, ref: string | null, now: number): number {
    if (!Number.isSafeInteger(delta)) throw new RangeError("delta must be a whole number of credits");
    const after = this.balance(userId) + delta;
    if (after < 0) throw new InsufficientFunds();
    this.#run(
      `INSERT INTO wallets VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at`,
      userId,
      after,
      now,
    );
    this.#run("INSERT INTO ledger (user_id, delta, balance_after, kind, ref, at) VALUES (?, ?, ?, ?, ?, ?)", userId, delta, after, kind, ref, now);
    return after;
  }

  /** Totals for checking the books: every balance should equal the sum of its ledger. */
  books(): { balances: number; ledger: number; byKind: Record<string, number>; mismatched: string[] } {
    const balances = this.#all<{ s: number | null }>("SELECT sum(balance) AS s FROM wallets")[0]!.s ?? 0;
    const ledger = this.#all<{ s: number | null }>("SELECT sum(delta) AS s FROM ledger")[0]!.s ?? 0;
    const byKind = Object.fromEntries(
      this.#all<{ kind: string; s: number }>("SELECT kind, sum(delta) AS s FROM ledger GROUP BY kind").map((r) => [r.kind, r.s]),
    );
    const mismatched = this.#all<{ id: string }>(
      `SELECT w.user_id AS id FROM wallets w
       WHERE w.balance != (SELECT coalesce(sum(delta), 0) FROM ledger l WHERE l.user_id = w.user_id)`,
    ).map((r) => r.id);
    return { balances, ledger, byKind, mismatched };
  }

  // ---- provably fair seeds ----

  activeSeed(userId: string): Seed | undefined {
    return this.#seeds("WHERE user_id = ? AND revealed_at IS NULL", userId)[0];
  }

  seed(id: number): Seed | undefined {
    return this.#seeds("WHERE id = ?", id)[0];
  }

  addSeed(userId: string, serverSeed: string, serverHash: string, clientSeed: string, now: number): Seed {
    const id = Number(
      this.#run("INSERT INTO seeds (user_id, server_seed, server_hash, client_seed, created_at) VALUES (?, ?, ?, ?, ?)", userId, serverSeed, serverHash, clientSeed, now)
        .lastInsertRowid,
    );
    return this.seed(id)!;
  }

  revealSeed(id: number, now: number): void {
    this.#run("UPDATE seeds SET revealed_at = ? WHERE id = ? AND revealed_at IS NULL", now, id);
  }

  /** Returns the nonce to use, and moves the seed on to the next. */
  takeNonce(id: number): number {
    const nonce = this.seed(id)!.nonce;
    this.#run("UPDATE seeds SET nonce = nonce + 1 WHERE id = ?", id);
    return nonce;
  }

  #seeds(where: string, ...args: unknown[]): Seed[] {
    return this.#all<Seed>(
      `SELECT id, user_id AS userId, server_seed AS serverSeed, server_hash AS serverHash, client_seed AS clientSeed,
              nonce, created_at AS createdAt, revealed_at AS revealedAt FROM seeds ${where}`,
      ...args,
    );
  }

  // ---- bets ----

  addBet(b: Omit<Bet, "id">): Bet {
    const id = Number(
      this.#run(
        `INSERT INTO bets (user_id, game, amount, payout, multiplier_bp, detail, seed_id, nonce, house_edge_bp, bonus, balance_after, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        b.userId, b.game, b.amount, b.payout, b.multiplierBp, JSON.stringify(b.detail), b.seedId, b.nonce, b.houseEdgeBp, b.bonus, b.balanceAfter, b.at,
      ).lastInsertRowid,
    );
    return { ...b, id };
  }

  /** A player's bets, newest first, made since a time (the season's start). */
  bets(userId: string, limit: number, before = Number.MAX_SAFE_INTEGER, since = 0): Bet[] {
    return this.#all<Omit<Bet, "detail"> & { detail: string }>(
      `SELECT id, user_id AS userId, game, amount, payout, multiplier_bp AS multiplierBp, detail, seed_id AS seedId, nonce,
              house_edge_bp AS houseEdgeBp, bonus, balance_after AS balanceAfter, at
       FROM bets WHERE user_id = ? AND id < ? AND at >= ? ORDER BY id DESC LIMIT ?`,
      userId,
      before,
      since,
      limit,
    ).map((b) => ({ ...b, detail: JSON.parse(b.detail) }));
  }

  /** Wagered, paid, bonuses and bet count, per game, since a time: the edge actually achieved. */
  takings(since: number): { game: string; bets: number; wagered: number; paid: number; bonus: number }[] {
    return this.#all(
      "SELECT game, count(*) AS bets, sum(amount) AS wagered, sum(payout) AS paid, sum(bonus) AS bonus FROM bets WHERE at >= ? GROUP BY game",
      since,
    );
  }

  // ---- players ----

  player(userId: string): Player | undefined {
    return this.#players("WHERE user_id = ?", userId)[0];
  }

  /** Adds or refreshes a player. Returns true if they are new. */
  upsertPlayer(p: Pick<Player, "userId" | "name" | "avatar" | "nitro" | "booster">, now: number, seasonId: number | null): boolean {
    const isNew = this.player(p.userId) === undefined;
    this.#run(
      `INSERT INTO players (user_id, name, avatar, nitro, booster, joined_at, seen_at, season_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, nitro = excluded.nitro,
         booster = excluded.booster, seen_at = excluded.seen_at`,
      p.userId, p.name, p.avatar, p.nitro ? 1 : 0, p.booster ? 1 : 0, now, now, seasonId,
    );
    return isNew;
  }

  /** Records a punch of the daily card: the card's day, the XP earned, and the full-card bonus if it was day 7. */
  punch(userId: string, at: number, day: number, xp: number, bonusUntil: number | null): void {
    this.#run(
      "UPDATE players SET punch_at = ?, streak = ?, xp = xp + ?, bonus_until = coalesce(?, bonus_until) WHERE user_id = ?",
      at, day, xp, bonusUntil, userId,
    );
  }

  /** Records a daily free spin (Bayou Big Wheel). Call inside tx(). */
  setFreeSpinAt(userId: string, at: number): void {
    this.#run("UPDATE players SET free_spin_at = ? WHERE user_id = ?", at, userId);
  }

  /** Players seen since a time, newest first. */
  online(since: number): Player[] {
    return this.#players("WHERE seen_at >= ? ORDER BY seen_at DESC", since);
  }

  /** Everyone, for the Control Panel. */
  players(): (Player & { balance: number })[] {
    return this.#players("ORDER BY name COLLATE NOCASE").map((p) => ({ ...p, balance: this.balance(p.userId) }));
  }

  #players(rest: string, ...args: unknown[]): Player[] {
    return this.#all<Omit<Player, "nitro" | "booster"> & { nitro: number; booster: number }>(
      `SELECT user_id AS userId, name, avatar, nitro, booster, xp, streak, punch_at AS punchAt, bonus_until AS bonusUntil,
              free_spin_at AS freeSpinAt, season_id AS seasonId, joined_at AS joinedAt, seen_at AS seenAt FROM players ${rest}`,
      ...args,
    ).map((p) => ({ ...p, nitro: p.nitro === 1, booster: p.booster === 1 }));
  }

  /** The biggest single wins since a time, one row per player, largest first. */
  topWins(since: number, limit: number): { userId: string; name: string; game: string; payout: number; multiplierBp: number }[] {
    return this.#all(
      `SELECT b.user_id AS userId, coalesce(p.name, b.user_id) AS name, b.game, max(b.payout) AS payout,
              b.multiplier_bp AS multiplierBp
       FROM bets b LEFT JOIN players p ON p.user_id = b.user_id
       WHERE b.at >= ? AND b.payout > b.amount GROUP BY b.user_id ORDER BY payout DESC LIMIT ?`,
      since,
      limit,
    );
  }

  /** Drops and best multiplier since a time, for one player. */
  dayStats(userId: string, since: number): { drops: number; bestBp: number | null } {
    return this.#all<{ drops: number; bestBp: number | null }>(
      "SELECT count(*) AS drops, max(multiplier_bp) AS bestBp FROM bets WHERE user_id = ? AND at >= ?",
      userId,
      since,
    )[0]!;
  }

  /** Every game the player has ever bet on, in any season. */
  gamesPlayed(userId: string): string[] {
    return this.#all<{ game: string }>("SELECT DISTINCT game FROM bets WHERE user_id = ?", userId).map((r) => r.game);
  }

  /** The richest players right now, for the season leaderboard. */
  richest(limit: number): { userId: string; name: string; balance: number }[] {
    return this.#all(
      `SELECT p.user_id AS userId, p.name, coalesce(w.balance, 0) AS balance FROM players p
       LEFT JOIN wallets w ON w.user_id = p.user_id ORDER BY balance DESC, p.name COLLATE NOCASE LIMIT ?`,
      limit,
    );
  }

  // ---- seasons ----

  activeSeason(): Season | undefined {
    return this.#seasons("WHERE state = 'active'")[0];
  }

  scheduledSeason(): Season | undefined {
    return this.#seasons("WHERE state = 'scheduled'")[0];
  }

  season(id: number): Season | undefined {
    return this.#seasons("WHERE id = ?", id)[0];
  }

  /** Every season, newest first. */
  seasons(): Season[] {
    return this.#seasons("ORDER BY id DESC");
  }

  addSeason(s: { name: string; state: "scheduled" | "active"; startsAt: number; endsAt: number; startingCredits: number; createdBy: string | null }): Season {
    const id = Number(
      this.#run(
        "INSERT INTO seasons (name, state, starts_at, ends_at, starting_credits, created_by, started_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
        s.name, s.state, s.startsAt, s.endsAt, s.startingCredits, s.createdBy, s.state === "active" ? s.createdBy : null,
      ).lastInsertRowid,
    );
    return this.season(id)!;
  }

  /** A scheduled season starts. */
  beginSeason(id: number, at: number, by: string | null): void {
    this.#run("UPDATE seasons SET state = 'active', starts_at = ?, started_by = ? WHERE id = ? AND state = 'scheduled'", at, by, id);
  }

  editSeason(id: number, s: { name: string; startsAt: number; endsAt: number; startingCredits: number }): void {
    this.#run("UPDATE seasons SET name = ?, starts_at = ?, ends_at = ?, starting_credits = ? WHERE id = ?", s.name, s.startsAt, s.endsAt, s.startingCredits, id);
  }

  deleteScheduledSeason(id: number): void {
    this.#run("DELETE FROM seasons WHERE id = ? AND state = 'scheduled'", id);
  }

  /**
   * Ends a season with its final standings, richest first. Players with the same chips share a
   * place, and everyone tied for the most chips is a winner (listed by name). Call inside tx().
   */
  endSeason(id: number, at: number, by: string | null, reason: "time" | "admin"): Standing[] {
    const rows = this.#all<Omit<Standing, "rank" | "place" | "winner">>(
      `SELECT p.user_id AS userId, p.name, coalesce(w.balance, 0) AS balance, p.xp FROM players p
       LEFT JOIN wallets w ON w.user_id = p.user_id ORDER BY balance DESC, p.name COLLATE NOCASE, p.user_id`,
    );
    const standings = withPlaces(rows.map((r, i) => ({ rank: i + 1, ...r })));
    for (const s of standings) {
      this.#run("INSERT INTO standings VALUES (?, ?, ?, ?, ?, ?)", id, s.rank, s.userId, s.name, s.balance, s.xp);
    }
    const winners = standings.filter((s) => s.winner);
    this.#run(
      `UPDATE seasons SET state = 'ended', ended_at = ?, ended_by = ?, end_reason = ?, winner_id = ?, winner_name = ?, winner_balance = ?, winners = ?
       WHERE id = ?`,
      at, by, reason, winners[0]?.userId ?? null, winners.length ? winners.map((w) => w.name).join(" & ") : null, winners[0]?.balance ?? null,
      JSON.stringify(winners.map((w) => ({ userId: w.userId, name: w.name }))), id,
    );
    return standings;
  }

  standings(seasonId: number, limit: number): Standing[] {
    // Places are worked out over the whole season, so a tie at the cut-off still shows the right place.
    const all = this.#all<Omit<Standing, "place" | "winner">>(
      "SELECT rank, user_id AS userId, name, balance, xp FROM standings WHERE season_id = ? ORDER BY rank",
      seasonId,
    );
    return withPlaces(all).slice(0, limit);
  }

  /** Adds XP to a player (Backshot Billiards pays some for chip matches). Call inside tx(). */
  addXp(userId: string, xp: number): void {
    if (!Number.isSafeInteger(xp) || xp < 0) throw new RangeError("xp must be a whole number, 0 or more");
    if (xp > 0) this.#run("UPDATE players SET xp = xp + ? WHERE user_id = ?", xp, userId);
  }

  /** The new season's reset for everything but XP: punch cards, full-card bonuses and daily free spins. Call inside tx(). */
  resetPlayers(seasonId: number): void {
    this.#run("UPDATE players SET streak = 0, punch_at = NULL, bonus_until = NULL, free_spin_at = NULL, season_id = ?", seasonId);
  }

  /** The season-end reminders (in hours before the end) a player has already been shown. */
  noticesSent(seasonId: number, userId: string): number[] {
    return this.#all<{ hours: number }>("SELECT hours FROM season_notices WHERE season_id = ? AND user_id = ?", seasonId, userId).map((r) => r.hours);
  }

  addNotice(seasonId: number, userId: string, hours: number, at: number): void {
    this.#run("INSERT OR IGNORE INTO season_notices VALUES (?, ?, ?, ?)", seasonId, userId, hours, at);
  }

  /** Everyone with a wallet or a player record, for a new season's reset. */
  accounts(): { userId: string; isPlayer: boolean; balance: number }[] {
    return this.#all<{ userId: string; isPlayer: number; balance: number }>(
      `SELECT a.id AS userId, max(a.isPlayer) AS isPlayer, coalesce(w.balance, 0) AS balance FROM (
         SELECT user_id AS id, 1 AS isPlayer FROM players UNION ALL SELECT user_id AS id, 0 AS isPlayer FROM wallets
       ) a LEFT JOIN wallets w ON w.user_id = a.id GROUP BY a.id`,
    ).map((a) => ({ ...a, isPlayer: a.isPlayer === 1 }));
  }

  #seasons(rest: string, ...args: unknown[]): Season[] {
    return this.#all<Omit<Season, "winners"> & { winners: string | null }>(
      `SELECT id, name, state, starts_at AS startsAt, ends_at AS endsAt, ended_at AS endedAt, end_reason AS endReason,
              starting_credits AS startingCredits, created_by AS createdBy, started_by AS startedBy, ended_by AS endedBy, winner_id AS winnerId, winner_name AS winnerName, winner_balance AS winnerBalance,
              winners
       FROM seasons ${rest}`,
      ...args,
    ).map((s) => ({
      ...s,
      // Seasons that ended before ties were shared have one winner and no list.
      winners: s.winners ? JSON.parse(s.winners) : s.winnerId ? [{ userId: s.winnerId, name: s.winnerName ?? s.winnerId }] : [],
    }));
  }

  bump(counter: string): number {
    this.#run("INSERT INTO counters VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1", counter);
    return this.counter(counter);
  }

  counter(name: string): number {
    return this.#all<{ value: number }>("SELECT value FROM counters WHERE name = ?", name)[0]?.value ?? 0;
  }

  // ---- the event log, for monitoring ----

  addEvent(at: number, type: string, userId: string | null, data: Record<string, unknown>): number {
    return Number(this.#run("INSERT INTO events (at, type, user_id, data) VALUES (?, ?, ?, ?)", at, type, userId, JSON.stringify(data)).lastInsertRowid);
  }

  /** Events after an ID, oldest first: a collector pages through with the last ID it saw. */
  events(afterId: number, limit: number): CasinoEvent[] {
    return this.#all<Omit<CasinoEvent, "data"> & { data: string }>(
      "SELECT id, at, type, user_id AS userId, data FROM events WHERE id > ? ORDER BY id LIMIT ?",
      afterId,
      limit,
    ).map((e) => ({ ...e, data: JSON.parse(e.data) }));
  }

  // ---- settings ----

  setting(key: string): unknown {
    const row = this.#all<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)[0];
    return row === undefined ? undefined : JSON.parse(row.value);
  }

  setSetting(key: string, value: unknown): void {
    this.#run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }
}

/** Shared places (1, 1, 3) by chips, and who won: everyone on the most chips, if that's more than none. */
function withPlaces<T extends { balance: number }>(rows: T[]): (T & { place: number; winner: boolean })[] {
  const top = rows[0]?.balance ?? 0;
  return rows.map((r, i) => {
    const first = rows.findIndex((x) => x.balance === r.balance);
    return { ...r, place: (first === -1 ? i : first) + 1, winner: top > 0 && r.balance === top };
  });
}

export class InsufficientFunds extends Error {
  constructor() {
    super("Not enough credits.");
  }
}

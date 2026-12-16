import type { Log } from "../core/log.ts";
import type { BackshotGame } from "./backshot-game.ts";
import { CasinoError } from "./casino.ts";
import type { CasinoStore } from "./store.ts";

/**
 * Backshot Billiards table chat: one chat per match, shared by both players and
 * everyone watching (the owner's choice), open while the table is open or the
 * match is on, and for a short "gg" window after a match that was played ends.
 * Lines go out on the match's stream. Admins can delete a line or
 * time someone out of every table's chat. Every line and action is in the
 * casino's event log, and chat is kept 7 days.
 */

export const CHAT_MAX = 300;
/** How long a played match's chat stays open after it ends, for a "gg". */
export const CHAT_AFTER_MATCH_SECONDS = 120;
export const CHAT_PAGE = 50;
export const KEEP_CHAT_MS = 7 * 24 * 3600_000;
/** The timeouts an admin can pick from, in seconds; 0 lifts one. */
export const CHAT_TIMEOUTS_S = [60, 600, 3600, 86_400] as const;
const SENDS_PER_WINDOW = 20;
const SEND_WINDOW_MS = 20_000;
const PRUNE_MS = 3600_000;

/** A chat line as browsers get it. */
export type ChatLine = { id: number; matchId: string; userId: string; name: string; body: string; at: number };

type ChatRow = { id: number; match_id: string; user_id: string; name: string; body: string; at: number; deleted_by: string | null };

export class BackshotChat {
  readonly #store: CasinoStore;
  readonly #game: BackshotGame;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #sends = new Map<string, number[]>();
  #timer: NodeJS.Timeout | undefined;

  constructor(o: { store: CasinoStore; game: BackshotGame; log: Log; now?: () => number }) {
    this.#store = o.store;
    this.#game = o.game;
    this.#log = o.log;
    this.#now = o.now ?? Date.now;
  }

  /** Deletes old chat now and every hour. */
  start(): void {
    this.prune();
    this.#timer ??= setInterval(() => this.prune(), PRUNE_MS);
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  prune(): void {
    const cut = this.#now() - KEEP_CHAT_MS;
    const n = this.#store.db.prepare("DELETE FROM backshot_chat WHERE at < ?").run(cut).changes;
    this.#store.db.prepare("DELETE FROM backshot_chat_timeouts WHERE until < ?").run(this.#now());
    if (n > 0) this.#log.info({ component: "backshot", messages: n }, "backshot: old chat deleted");
  }

  /** The latest lines at a table, oldest first. Deleted lines are left out. */
  history(matchId: string): ChatLine[] {
    this.#match(matchId);
    const rows = this.#store.db
      .prepare("SELECT * FROM backshot_chat WHERE match_id = ? AND deleted_by IS NULL ORDER BY id DESC LIMIT ?")
      .all(matchId, CHAT_PAGE) as ChatRow[];
    return rows.reverse().map(line);
  }

  /** When a timeout ends, if this player has one. */
  timedOutUntil(userId: string): number | null {
    const r = this.#store.db.prepare("SELECT until FROM backshot_chat_timeouts WHERE user_id = ?").get(userId) as { until: number } | undefined;
    return r && r.until > this.#now() ? r.until : null;
  }

  say(who: { userId: string; name: string; admin: boolean }, matchId: string, text: string): ChatLine {
    const body = text.replace(/\s+/g, " ").trim();
    const t = this.#now();
    try {
      if (!this.#open(this.#match(matchId), t)) throw new Refused(409, "closed", "This table's chat has closed.");
      if (body === "") throw new Refused(400, "length", "Type a message first.");
      if (body.length > CHAT_MAX) throw new Refused(400, "length", `Messages can be up to ${CHAT_MAX} characters.`);
      const until = who.admin ? null : this.timedOutUntil(who.userId);
      if (until !== null) throw new Refused(403, "timeout", `You're timed out of table chat for ${Math.ceil((until - t) / 60_000)} more minute(s).`);
      if (this.#tooMany(who.userId, t)) throw new Refused(429, "rate", "Slow down: you're sending messages too fast.");
    } catch (error) {
      if (error instanceof Refused) this.#event("chat.rejected", who.userId, { matchId, reason: error.reason, length: body.length });
      throw error;
    }
    const id = Number(
      this.#store.db.prepare("INSERT INTO backshot_chat (match_id, user_id, name, body, at) VALUES (?, ?, ?, ?, ?)").run(matchId, who.userId, who.name, body, t).lastInsertRowid,
    );
    this.#event("chat", who.userId, { matchId, messageId: id, name: who.name, text: body });
    const out: ChatLine = { id, matchId, userId: who.userId, name: who.name, body, at: t };
    this.#game.publish(matchId, { type: "chat", line: out });
    return out;
  }

  /** An admin takes a line down. It stays in the database (marked deleted) until the 7 days are up. */
  remove(adminId: string, messageId: number): ChatLine {
    const r = this.#store.db.prepare("SELECT * FROM backshot_chat WHERE id = ?").get(messageId) as ChatRow | undefined;
    if (!r) throw new CasinoError(404, "No such message.");
    if (r.deleted_by === null) {
      this.#store.db.prepare("UPDATE backshot_chat SET deleted_by = ?, deleted_at = ? WHERE id = ?").run(adminId, this.#now(), messageId);
      this.#event("chat.delete", adminId, { matchId: r.match_id, messageId, author: r.user_id, authorName: r.name, text: r.body });
      this.#game.publish(r.match_id, { type: "chat-delete", id: messageId });
    }
    return line(r);
  }

  /** An admin keeps a player out of every table's chat for a while. 0 seconds lifts a timeout. */
  timeout(adminId: string, userId: string, seconds: number): { userId: string; until: number | null } {
    if (seconds !== 0 && !(CHAT_TIMEOUTS_S as readonly number[]).includes(seconds)) throw new CasinoError(400, "Pick a timeout from the list.");
    if (userId === adminId) throw new CasinoError(400, "You can't time yourself out.");
    const t = this.#now();
    if (seconds === 0) {
      this.#store.db.prepare("DELETE FROM backshot_chat_timeouts WHERE user_id = ?").run(userId);
      this.#event("chat.timeout", adminId, { userId, seconds: 0 });
      return { userId, until: null };
    }
    const until = t + seconds * 1000;
    this.#store.db
      .prepare("INSERT INTO backshot_chat_timeouts (user_id, until, by, at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET until = excluded.until, by = excluded.by, at = excluded.at")
      .run(userId, until, adminId, t);
    this.#event("chat.timeout", adminId, { userId, seconds, until });
    return { userId, until };
  }

  #match(matchId: string): { status: string; ended_at: number | null } {
    const r = this.#store.db.prepare("SELECT status, ended_at FROM backshot_matches WHERE id = ?").get(matchId) as { status: string; ended_at: number | null } | undefined;
    if (!r) throw new CasinoError(404, "No such table.");
    return r;
  }

  /** Open while the table waits or the match is on, and for the "gg" window after a match that was played. */
  #open(m: { status: string; ended_at: number | null }, t: number): boolean {
    if (m.status === "open" || m.status === "playing") return true;
    const played = m.status === "done" || m.status === "void";
    return played && m.ended_at !== null && t < m.ended_at + CHAT_AFTER_MATCH_SECONDS * 1000;
  }

  #tooMany(userId: string, t: number): boolean {
    const recent = (this.#sends.get(userId) ?? []).filter((at) => t - at < SEND_WINDOW_MS);
    if (recent.length >= SENDS_PER_WINDOW) {
      this.#sends.set(userId, recent);
      return true;
    }
    recent.push(t);
    this.#sends.set(userId, recent);
    return false;
  }

  #event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const id = this.#store.addEvent(this.#now(), `backshot.${type}`, userId, data);
    this.#log.info({ component: "backshot", event: type, eventId: id, user: userId, ...data }, `backshot: ${type}`);
  }
}

class Refused extends CasinoError {
  readonly reason: string;
  constructor(status: number, reason: string, message: string) {
    super(status, message);
    this.reason = reason;
  }
}

const line = (r: ChatRow): ChatLine => ({ id: r.id, matchId: r.match_id, userId: r.user_id, name: r.name, body: r.body, at: r.at });

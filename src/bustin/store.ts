import type Database from "better-sqlite3";
import type { CasinoEvent } from "../casino/store.ts";

/**
 * Bustin.tv's tables. They live in the casino's database (migration 8), so a
 * donation's chips and its record commit together: call these inside casino.tx().
 */

export interface Channel {
  userId: string;
  name: string;
  title: string;
  category: string;
  about: string;
  keyHash: string;
  overlayHash: string;
  subPrice: number;
  emotePrefix: string | null;
  slowS: number;
  subOnly: boolean;
  disabledAt: number | null;
  disabledBy: string | null;
  createdAt: number;
  updatedAt: number;
  lastLiveAt: number | null;
}

export interface Broadcast {
  id: number;
  channel: string;
  connId: string | null;
  ip: string | null;
  title: string;
  category: string;
  tracks: string[];
  startedAt: number;
  endedAt: number | null;
  endReason: string | null;
  peakViewers: number;
  bytesReceived: number;
}

type Row = Record<string, unknown>;

const channelOf = (r: Row): Channel => ({
  userId: r.user_id as string,
  name: r.name as string,
  title: r.title as string,
  category: r.category as string,
  about: r.about as string,
  keyHash: r.key_hash as string,
  overlayHash: r.overlay_hash as string,
  subPrice: r.sub_price as number,
  emotePrefix: (r.emote_prefix as string | null) ?? null,
  slowS: r.slow_s as number,
  subOnly: r.sub_only === 1,
  disabledAt: (r.disabled_at as number | null) ?? null,
  disabledBy: (r.disabled_by as string | null) ?? null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
  lastLiveAt: (r.last_live_at as number | null) ?? null,
});

const broadcastOf = (r: Row): Broadcast => ({
  id: r.id as number,
  channel: r.channel as string,
  connId: (r.conn_id as string | null) ?? null,
  ip: (r.ip as string | null) ?? null,
  title: r.title as string,
  category: r.category as string,
  tracks: r.tracks ? (JSON.parse(r.tracks as string) as string[]) : [],
  startedAt: r.started_at as number,
  endedAt: (r.ended_at as number | null) ?? null,
  endReason: (r.end_reason as string | null) ?? null,
  peakViewers: r.peak_viewers as number,
  bytesReceived: r.bytes_received as number,
});

export class BustinStore {
  readonly #db: Database.Database;

  constructor(db: Database.Database) {
    this.#db = db;
  }

  #all<T = Row>(sql: string, ...args: unknown[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[];
  }

  #run(sql: string, ...args: unknown[]) {
    return this.#db.prepare(sql).run(...args);
  }

  // ---- channels ----

  channel(userId: string): Channel | undefined {
    const r = this.#all("SELECT * FROM bustin_channels WHERE user_id = ?", userId)[0];
    return r && channelOf(r);
  }

  channelByName(name: string): Channel | undefined {
    const r = this.#all("SELECT * FROM bustin_channels WHERE name = ?", name)[0];
    return r && channelOf(r);
  }

  channelByOverlay(hash: string): Channel | undefined {
    const r = this.#all("SELECT * FROM bustin_channels WHERE overlay_hash = ?", hash)[0];
    return r && channelOf(r);
  }

  channels(): Channel[] {
    return this.#all("SELECT * FROM bustin_channels ORDER BY name").map(channelOf);
  }

  prefixTaken(prefix: string): boolean {
    return this.#all("SELECT 1 FROM bustin_channels WHERE emote_prefix = ?", prefix).length > 0;
  }

  addChannel(c: { userId: string; name: string; title: string; category: string; about: string; keyHash: string; overlayHash: string; subPrice: number }, at: number): void {
    this.#run(
      `INSERT INTO bustin_channels (user_id, name, title, category, about, key_hash, overlay_hash, sub_price, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.userId, c.name, c.title, c.category, c.about, c.keyHash, c.overlayHash, c.subPrice, at, at,
    );
  }

  /** Changes the given fields only. */
  updateChannel(userId: string, changes: Partial<Pick<Channel, "title" | "category" | "about" | "subPrice" | "emotePrefix" | "slowS" | "subOnly" | "keyHash" | "overlayHash" | "disabledAt" | "disabledBy" | "lastLiveAt">>, at: number): void {
    const columns: Record<string, string> = {
      title: "title", category: "category", about: "about", subPrice: "sub_price", emotePrefix: "emote_prefix",
      slowS: "slow_s", subOnly: "sub_only", keyHash: "key_hash", overlayHash: "overlay_hash",
      disabledAt: "disabled_at", disabledBy: "disabled_by", lastLiveAt: "last_live_at",
    };
    const sets: string[] = [];
    const args: unknown[] = [];
    for (const [k, v] of Object.entries(changes)) {
      const column = columns[k];
      if (!column || v === undefined) continue;
      sets.push(`${column} = ?`);
      args.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
    }
    if (sets.length === 0) return;
    this.#run(`UPDATE bustin_channels SET ${sets.join(", ")}, updated_at = ? WHERE user_id = ?`, ...args, at, userId);
  }

  // ---- broadcasts ----

  openBroadcasts(): Broadcast[] {
    return this.#all("SELECT * FROM bustin_broadcasts WHERE ended_at IS NULL ORDER BY started_at").map(broadcastOf);
  }

  openBroadcast(channel: string): Broadcast | undefined {
    const r = this.#all("SELECT * FROM bustin_broadcasts WHERE channel = ? AND ended_at IS NULL", channel)[0];
    return r && broadcastOf(r);
  }

  startBroadcast(b: { channel: string; connId: string | null; ip: string | null; title: string; category: string; tracks: string[] }, at: number): Broadcast {
    const id = Number(this.#run(
      `INSERT INTO bustin_broadcasts (channel, conn_id, ip, title, category, tracks, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      b.channel, b.connId, b.ip, b.title, b.category, JSON.stringify(b.tracks), at,
    ).lastInsertRowid);
    return broadcastOf(this.#all("SELECT * FROM bustin_broadcasts WHERE id = ?", id)[0]!);
  }

  updateBroadcast(id: number, o: { connId?: string | null; peakViewers?: number; bytesReceived?: number }): void {
    if (o.connId !== undefined) this.#run("UPDATE bustin_broadcasts SET conn_id = ? WHERE id = ?", o.connId, id);
    if (o.peakViewers !== undefined) this.#run("UPDATE bustin_broadcasts SET peak_viewers = max(peak_viewers, ?) WHERE id = ?", o.peakViewers, id);
    if (o.bytesReceived !== undefined) this.#run("UPDATE bustin_broadcasts SET bytes_received = ? WHERE id = ?", o.bytesReceived, id);
  }

  endBroadcast(id: number, reason: string, at: number): Broadcast {
    this.#run("UPDATE bustin_broadcasts SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL", at, reason, id);
    return broadcastOf(this.#all("SELECT * FROM bustin_broadcasts WHERE id = ?", id)[0]!);
  }

  broadcasts(channel: string, limit: number): Broadcast[] {
    return this.#all("SELECT * FROM bustin_broadcasts WHERE channel = ? ORDER BY id DESC LIMIT ?", channel, limit).map(broadcastOf);
  }

  // ---- follows ----

  follow(userId: string, channel: string, at: number): boolean {
    return this.#run("INSERT OR IGNORE INTO bustin_follows (user_id, channel, at) VALUES (?, ?, ?)", userId, channel, at).changes > 0;
  }

  unfollow(userId: string, channel: string): boolean {
    return this.#run("DELETE FROM bustin_follows WHERE user_id = ? AND channel = ?", userId, channel).changes > 0;
  }

  follows(userId: string, channel: string): boolean {
    return this.#all("SELECT 1 FROM bustin_follows WHERE user_id = ? AND channel = ?", userId, channel).length > 0;
  }

  following(userId: string): string[] {
    return this.#all<{ channel: string }>("SELECT channel FROM bustin_follows WHERE user_id = ? ORDER BY at", userId).map((r) => r.channel);
  }

  followers(channel: string): string[] {
    return this.#all<{ user_id: string }>("SELECT user_id FROM bustin_follows WHERE channel = ?", channel).map((r) => r.user_id);
  }

  followerCount(channel: string): number {
    return this.#all<{ n: number }>("SELECT count(*) AS n FROM bustin_follows WHERE channel = ?", channel)[0]!.n;
  }

  // ---- chips: donations and subs ----

  /** Chips this person gave (donations and subs) since then. */
  givenSince(userId: string, since: number): number {
    return this.#all<{ s: number }>(
      `SELECT coalesce((SELECT sum(amount) FROM bustin_donations WHERE from_user = ? AND at > ?), 0)
            + coalesce((SELECT sum(price) FROM bustin_subs WHERE user_id = ? AND at > ?), 0) AS s`,
      userId, since, userId, since,
    )[0]!.s;
  }

  addDonation(d: { channel: string; fromUser: string; amount: number; cut: number; net: number; message: string; seasonId: number }, at: number): number {
    return Number(this.#run(
      "INSERT INTO bustin_donations (channel, from_user, amount, cut, net, message, season_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      d.channel, d.fromUser, d.amount, d.cut, d.net, d.message, d.seasonId, at,
    ).lastInsertRowid);
  }

  addSub(s: { channel: string; userId: string; seasonId: number; price: number; cut: number; net: number }, at: number): number {
    return Number(this.#run(
      "INSERT INTO bustin_subs (channel, user_id, season_id, price, cut, net, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      s.channel, s.userId, s.seasonId, s.price, s.cut, s.net, at,
    ).lastInsertRowid);
  }

  isSub(userId: string, channel: string, seasonId: number): boolean {
    return this.#all("SELECT 1 FROM bustin_subs WHERE user_id = ? AND channel = ? AND season_id = ?", userId, channel, seasonId).length > 0;
  }

  /** The channels this person subscribes to this season. */
  subscriptions(userId: string, seasonId: number): string[] {
    return this.#all<{ channel: string }>("SELECT channel FROM bustin_subs WHERE user_id = ? AND season_id = ?", userId, seasonId).map((r) => r.channel);
  }

  subCount(channel: string, seasonId: number): number {
    return this.#all<{ n: number }>("SELECT count(*) AS n FROM bustin_subs WHERE channel = ? AND season_id = ?", channel, seasonId)[0]!.n;
  }

  /** What a channel took in this season, for its dashboard. */
  earnings(channel: string, seasonId: number): { donations: number; donated: number; subs: number; subbed: number } {
    const d = this.#all<{ n: number; s: number }>("SELECT count(*) AS n, coalesce(sum(net), 0) AS s FROM bustin_donations WHERE channel = ? AND season_id = ?", channel, seasonId)[0]!;
    const s = this.#all<{ n: number; s: number }>("SELECT count(*) AS n, coalesce(sum(net), 0) AS s FROM bustin_subs WHERE channel = ? AND season_id = ?", channel, seasonId)[0]!;
    return { donations: d.n, donated: d.s, subs: s.n, subbed: s.s };
  }

  // ---- names, from the casino's players ----

  name(userId: string): string | undefined {
    return this.#all<{ name: string }>("SELECT name FROM players WHERE user_id = ?", userId)[0]?.name;
  }

  avatar(userId: string): string | null {
    return this.#all<{ avatar: string | null }>("SELECT avatar FROM players WHERE user_id = ?", userId)[0]?.avatar ?? null;
  }

  // ---- events ----

  events(afterId: number, limit: number): CasinoEvent[] {
    return this.#all("SELECT * FROM events WHERE id > ? AND type LIKE 'bustin.%' ORDER BY id LIMIT ?", afterId, limit).map((r) => ({
      id: r.id as number,
      at: r.at as number,
      type: r.type as string,
      userId: (r.user_id as string | null) ?? null,
      data: JSON.parse(r.data as string) as Record<string, unknown>,
    }));
  }
}

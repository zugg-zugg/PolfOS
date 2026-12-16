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

/** A chat line: someone's message, a Bustin On, a sub, or the site's notice. */
export type ChatKind = "message" | "donation" | "sub" | "notice";

export interface ChatRow {
  id: number;
  channel: string;
  userId: string | null;
  name: string;
  kind: ChatKind;
  body: string;
  amount: number | null;
  at: number;
  deletedAt: number | null;
  deletedBy: string | null;
}

export type EmoteTier = "free" | "sub";

export interface Emote {
  id: number;
  channel: string;
  code: string;
  tier: EmoteTier;
  type: "png" | "gif";
  bytes: number;
  width: number;
  height: number;
  sha256: string;
  createdAt: number;
  deletedAt: number | null;
  deletedBy: string | null;
}

type Row = Record<string, unknown>;

const emoteOf = (r: Row): Emote => ({
  id: r.id as number,
  channel: r.channel as string,
  code: r.code as string,
  tier: r.tier as EmoteTier,
  type: r.type as "png" | "gif",
  bytes: r.bytes as number,
  width: r.width as number,
  height: r.height as number,
  sha256: r.sha256 as string,
  createdAt: r.created_at as number,
  deletedAt: (r.deleted_at as number | null) ?? null,
  deletedBy: (r.deleted_by as string | null) ?? null,
});

const chatOf = (r: Row): ChatRow => ({
  id: r.id as number,
  channel: r.channel as string,
  userId: (r.user_id as string | null) ?? null,
  name: r.name as string,
  kind: r.kind as ChatKind,
  body: r.body as string,
  amount: (r.amount as number | null) ?? null,
  at: r.at as number,
  deletedAt: (r.deleted_at as number | null) ?? null,
  deletedBy: (r.deleted_by as string | null) ?? null,
});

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

  // ---- chat ----

  addChat(m: { channel: string; userId: string | null; name: string; kind: ChatKind; body: string; amount?: number | null }, at: number): ChatRow {
    const id = Number(this.#run(
      "INSERT INTO bustin_chat (channel, user_id, name, kind, body, amount, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      m.channel, m.userId, m.name, m.kind, m.body, m.amount ?? null, at,
    ).lastInsertRowid);
    return this.chatMessage(id)!;
  }

  chatMessage(id: number): ChatRow | undefined {
    const r = this.#all("SELECT * FROM bustin_chat WHERE id = ?", id)[0];
    return r && chatOf(r);
  }

  /** The newest messages still shown, oldest first. */
  chatRecent(channel: string, limit: number, before?: number): ChatRow[] {
    return this.#all("SELECT * FROM bustin_chat WHERE channel = ? AND deleted_at IS NULL AND id < ? ORDER BY id DESC LIMIT ?", channel, before ?? Number.MAX_SAFE_INTEGER, limit)
      .map(chatOf)
      .reverse();
  }

  deleteChat(id: number, by: string, at: number): boolean {
    return this.#run("UPDATE bustin_chat SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL", at, by, id).changes > 0;
  }

  lastChatAt(channel: string, userId: string): number | null {
    return this.#all<{ at: number }>("SELECT max(at) AS at FROM bustin_chat WHERE channel = ? AND user_id = ? AND kind = 'message'", channel, userId)[0]?.at ?? null;
  }

  pruneChat(before: number): number {
    return this.#run("DELETE FROM bustin_chat WHERE at < ?", before).changes;
  }

  /** The chat log for admins: deleted messages included, newest first. */
  searchChat(o: { channel: string; userId?: string; text?: string; from?: number; to?: number; before?: number; limit: number }): ChatRow[] {
    const where = ["channel = ?"];
    const args: unknown[] = [o.channel];
    if (o.userId) (where.push("user_id = ?"), args.push(o.userId));
    if (o.text) (where.push("body LIKE ? ESCAPE '\\'"), args.push(`%${o.text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`));
    if (o.from !== undefined) (where.push("at >= ?"), args.push(o.from));
    if (o.to !== undefined) (where.push("at < ?"), args.push(o.to));
    if (o.before !== undefined) (where.push("id < ?"), args.push(o.before));
    return this.#all(`SELECT * FROM bustin_chat WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, o.limit).map(chatOf);
  }

  // ---- mods and bans ----

  isMod(channel: string, userId: string): boolean {
    return this.#all("SELECT 1 FROM bustin_mods WHERE channel = ? AND user_id = ?", channel, userId).length > 0;
  }

  mods(channel: string): { userId: string; name: string }[] {
    return this.#all<{ user_id: string; name: string | null }>(
      "SELECT m.user_id, p.name FROM bustin_mods m LEFT JOIN players p ON p.user_id = m.user_id WHERE m.channel = ? ORDER BY m.at",
      channel,
    ).map((r) => ({ userId: r.user_id, name: r.name ?? r.user_id }));
  }

  addMod(channel: string, userId: string, by: string, at: number): boolean {
    return this.#run("INSERT OR IGNORE INTO bustin_mods (channel, user_id, added_by, at) VALUES (?, ?, ?, ?)", channel, userId, by, at).changes > 0;
  }

  removeMod(channel: string, userId: string): boolean {
    return this.#run("DELETE FROM bustin_mods WHERE channel = ? AND user_id = ?", channel, userId).changes > 0;
  }

  /** A ban (until null) or a timeout (until a time). */
  ban(channel: string, userId: string, until: number | null, by: string, at: number): void {
    this.#run(
      `INSERT INTO bustin_bans (channel, user_id, until, by, at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (channel, user_id) DO UPDATE SET until = excluded.until, by = excluded.by, at = excluded.at`,
      channel, userId, until, by, at,
    );
  }

  unban(channel: string, userId: string): boolean {
    return this.#run("DELETE FROM bustin_bans WHERE channel = ? AND user_id = ?", channel, userId).changes > 0;
  }

  /** The ban or timeout in force, if any. */
  banOf(channel: string, userId: string, now: number): { until: number | null } | undefined {
    const r = this.#all<{ until: number | null }>("SELECT until FROM bustin_bans WHERE channel = ? AND user_id = ?", channel, userId)[0];
    if (!r || (r.until !== null && r.until <= now)) return undefined;
    return { until: r.until };
  }

  bans(channel: string, now: number): { userId: string; name: string; until: number | null }[] {
    return this.#all<{ user_id: string; name: string | null; until: number | null }>(
      `SELECT b.user_id, p.name, b.until FROM bustin_bans b LEFT JOIN players p ON p.user_id = b.user_id
       WHERE b.channel = ? AND (b.until IS NULL OR b.until > ?) ORDER BY b.at DESC`,
      channel, now,
    ).map((r) => ({ userId: r.user_id, name: r.name ?? r.user_id, until: r.until }));
  }

  /** A channel's moderation history, from the event log, newest first. */
  modLog(channelName: string, limit: number): CasinoEvent[] {
    return this.#all(
      `SELECT * FROM events WHERE type IN ('bustin.chat.delete', 'bustin.chat.timeout', 'bustin.chat.ban', 'bustin.chat.unban',
         'bustin.chat.slow', 'bustin.chat.subonly', 'bustin.chat.mod.add', 'bustin.chat.mod.remove')
       AND json_extract(data, '$.channel') = ? ORDER BY id DESC LIMIT ?`,
      channelName, limit,
    ).map((r) => ({
      id: r.id as number,
      at: r.at as number,
      type: r.type as string,
      userId: (r.user_id as string | null) ?? null,
      data: JSON.parse(r.data as string) as Record<string, unknown>,
    }));
  }

  // ---- emotes ----

  addEmote(e: { channel: string; code: string; tier: EmoteTier; type: "png" | "gif"; bytes: number; width: number; height: number; sha256: string }, at: number): Emote {
    const id = Number(this.#run(
      "INSERT INTO bustin_emotes (channel, code, tier, type, bytes, width, height, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      e.channel, e.code, e.tier, e.type, e.bytes, e.width, e.height, e.sha256, at,
    ).lastInsertRowid);
    return this.emote(id)!;
  }

  emote(id: number): Emote | undefined {
    const r = this.#all("SELECT * FROM bustin_emotes WHERE id = ?", id)[0];
    return r && emoteOf(r);
  }

  /** A channel's emotes in use. */
  emotes(channel: string): Emote[] {
    return this.#all("SELECT * FROM bustin_emotes WHERE channel = ? AND deleted_at IS NULL ORDER BY tier, code", channel).map(emoteOf);
  }

  codeTaken(code: string): boolean {
    return this.#all("SELECT 1 FROM bustin_emotes WHERE code = ? AND deleted_at IS NULL", code).length > 0;
  }

  /** Emotes this person may use in this channel: its free ones, and sub ones of channels they sub to (or own). */
  usableEmotes(userId: string | null, channel: string, seasonId: number | null): Emote[] {
    return this.#all(
      `SELECT * FROM bustin_emotes WHERE deleted_at IS NULL AND (
         (tier = 'free' AND channel = ?)
         OR (tier = 'sub' AND (channel = ? OR channel IN (SELECT channel FROM bustin_subs WHERE user_id = ? AND season_id = ?)))
       )`,
      channel, userId ?? "", userId ?? "", seasonId ?? -1,
    ).map(emoteOf);
  }

  deleteEmote(id: number, by: string, at: number): boolean {
    return this.#run("UPDATE bustin_emotes SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL", at, by, id).changes > 0;
  }

  addEmoteReport(emoteId: number, userId: string, reason: string, at: number): boolean {
    return this.#run("INSERT OR IGNORE INTO bustin_emote_reports (emote_id, user_id, reason, at) VALUES (?, ?, ?, ?)", emoteId, userId, reason, at).changes > 0;
  }

  /** Emotes with open reports, most reported first, for admins. */
  reportedEmotes(): (Emote & { channelName: string; reports: { userId: string; name: string; reason: string; at: number }[] })[] {
    const rows = this.#all<{ emote_id: number; user_id: string; name: string | null; reason: string; at: number }>(
      `SELECT r.emote_id, r.user_id, p.name, r.reason, r.at FROM bustin_emote_reports r
       LEFT JOIN players p ON p.user_id = r.user_id WHERE r.resolved_at IS NULL ORDER BY r.at`,
    );
    const byEmote = new Map<number, { userId: string; name: string; reason: string; at: number }[]>();
    for (const r of rows) {
      const list = byEmote.get(r.emote_id) ?? [];
      list.push({ userId: r.user_id, name: r.name ?? r.user_id, reason: r.reason, at: r.at });
      byEmote.set(r.emote_id, list);
    }
    return [...byEmote].map(([id, reports]) => {
      const e = this.emote(id)!;
      return { ...e, channelName: this.channel(e.channel)?.name ?? "?", reports };
    }).sort((a, b) => b.reports.length - a.reports.length);
  }

  resolveEmoteReports(emoteId: number, by: string, at: number): number {
    return this.#run("UPDATE bustin_emote_reports SET resolved_at = ?, resolved_by = ? WHERE emote_id = ? AND resolved_at IS NULL", at, by, emoteId).changes;
  }

  // ---- names, from the casino's players ----

  /** Members by name, for choosing mods. */
  people(query: string, limit: number): { userId: string; name: string; avatar: string | null }[] {
    const q = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.#all<{ user_id: string; name: string; avatar: string | null }>(
      "SELECT user_id, name, avatar FROM players WHERE name LIKE ? ESCAPE '\\' ORDER BY name COLLATE NOCASE LIMIT ?",
      q, limit,
    ).map((r) => ({ userId: r.user_id, name: r.name, avatar: r.avatar }));
  }

  name(userId: string): string | undefined {
    return this.#all<{ name: string }>("SELECT name FROM players WHERE user_id = ?", userId)[0]?.name;
  }

  avatar(userId: string): string | null {
    return this.#all<{ avatar: string | null }>("SELECT avatar FROM players WHERE user_id = ?", userId)[0]?.avatar ?? null;
  }

  // ---- events ----

  events(afterId: number, limit: number): CasinoEvent[] {
    return this.#eventRows(this.#all("SELECT * FROM events WHERE id > ? AND type LIKE 'bustin.%' ORDER BY id LIMIT ?", afterId, limit));
  }

  /** The newest events first, older than `beforeId` (0 = from the newest): for paging back in the Control Panel. */
  recentEvents(beforeId: number, limit: number): CasinoEvent[] {
    return this.#eventRows(this.#all("SELECT * FROM events WHERE (? = 0 OR id < ?) AND type LIKE 'bustin.%' ORDER BY id DESC LIMIT ?", beforeId, beforeId, limit));
  }

  #eventRows(rows: Row[]): CasinoEvent[] {
    return rows.map((r) => ({
      id: r.id as number,
      at: r.at as number,
      type: r.type as string,
      userId: (r.user_id as string | null) ?? null,
      data: JSON.parse(r.data as string) as Record<string, unknown>,
    }));
  }
}

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Log } from "../core/log.ts";
import { type Bustin, BustinError } from "./bustin.ts";
import type { BustinMoney, Donation, Sub } from "./money.ts";
import type { Channel, ChatRow } from "./store.ts";

/**
 * Each channel's chat: an event stream per open channel page (built like the
 * messenger's), moderation, and the channel's splats, subs and live changes on
 * the same stream. The OBS overlay gets splats and subs only. Every message and
 * moderation action is logged, and messages are kept for 180 days, deleted ones too.
 */

export const CHAT_MAX = 300;
export const KEEP_CHAT_MS = 180 * 24 * 3600_000;
export const CHAT_PAGE = 50;
export const TIMEOUTS_S = [60, 600, 3600, 86_400] as const;
export const SLOW_S = [0, 3, 10, 30, 60, 120] as const;
const SENDS_PER_WINDOW = 20;
const SEND_WINDOW_MS = 20_000;
const KEEPALIVE_MS = 25_000;
const RECHECK_STREAM_MS = 5 * 60_000;
const STREAMS_PER_USER = 5;
const STREAMS_TOTAL = 2000;
const PRUNE_MS = 3600_000;

/** Who is chatting, from their portal session. */
export interface Chatter {
  userId: string;
  name: string;
  admin: boolean;
  session: string;
}

export type Badge = "streamer" | "mod" | "sub" | "admin";

/** A chat line as browsers get it. */
export interface ChatLine {
  id: number;
  kind: ChatRow["kind"];
  userId: string | null;
  name: string;
  badges: Badge[];
  body: string;
  amount: number | null;
  /** Emote codes in the body the sender may use, with their image IDs. */
  emotes: Record<string, number>;
  at: number;
}

/** Emote codes this person may use in this channel's chat → emote IDs. Filled in by emotes.ts. */
export type EmoteLookup = (userId: string | null, channelId: string) => Map<string, number>;

interface Stream {
  res: ServerResponse;
  channel: string;
  userId: string | null;
  session: string | null;
  overlay: boolean;
}

class ChatRefused extends BustinError {
  readonly reason: string;
  constructor(status: number, reason: string, message: string) {
    super(status, message);
    this.reason = reason;
  }
}

export class BustinChat {
  readonly #bustin: Bustin;
  readonly #money: BustinMoney;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #recheck: ((cookie: string | undefined) => Promise<boolean>) | undefined;
  #emotes: EmoteLookup = () => new Map();
  readonly #streams = new Map<string, Set<Stream>>();
  readonly #sends = new Map<string, number[]>();
  readonly #timers: NodeJS.Timeout[];

  constructor(o: {
    bustin: Bustin;
    money: BustinMoney;
    log: Log;
    now?: () => number;
    /** Long-lived streams check the session again, so a lost role ends them. */
    recheck?: (cookie: string | undefined) => Promise<boolean>;
  }) {
    this.#bustin = o.bustin;
    this.#money = o.money;
    this.#log = o.log;
    this.#now = o.now ?? Date.now;
    this.#recheck = o.recheck;
    this.#timers = [
      setInterval(() => this.#broadcastAll(": keepalive\n\n"), KEEPALIVE_MS),
      setInterval(() => this.prune(), PRUNE_MS),
    ];
    for (const t of this.#timers) t.unref();
    this.prune();

    o.money.onDonation((d) => this.#donation(d));
    o.money.onSub((s) => this.#sub(s));
    o.bustin.onLive((e) => {
      const text = e.type === "start" ? `${e.channel.name} went live: ${e.broadcast.title || "untitled"}` : `${e.channel.name} went offline.`;
      const row = this.#bustin.store.addChat({ channel: e.channel.userId, userId: null, name: "Bustin.tv", kind: "notice", body: text }, this.#now());
      this.#send(e.channel.userId, "chat", this.#line(row));
      this.#send(e.channel.userId, "live", { live: e.type === "start", title: e.broadcast.title, category: e.broadcast.category });
    });
  }

  setEmotes(lookup: EmoteLookup): void {
    this.#emotes = lookup;
  }

  close(): void {
    for (const t of this.#timers) clearInterval(t);
    for (const set of this.#streams.values()) for (const s of set) s.res.end();
    this.#streams.clear();
  }

  prune(): void {
    const n = this.#bustin.store.pruneChat(this.#now() - KEEP_CHAT_MS);
    if (n > 0) this.#log.info({ component: "bustin", messages: n }, "bustin: old chat deleted");
  }

  // ---- roles ----

  canModerate(who: Chatter, c: Channel): boolean {
    return who.admin || who.userId === c.userId || this.#bustin.store.isMod(c.userId, who.userId);
  }

  badges(userId: string | null, c: Channel, admin = false): Badge[] {
    if (userId === null) return [];
    const out: Badge[] = [];
    if (userId === c.userId) out.push("streamer");
    else if (this.#bustin.store.isMod(c.userId, userId)) out.push("mod");
    if (this.#money.isSub(userId, c.userId)) out.push("sub");
    if (admin) out.push("admin");
    return out;
  }

  #channel(channelId: string): Channel {
    const c = this.#bustin.channel(channelId);
    if (!c) throw new BustinError(404, "No such channel.");
    return c;
  }

  #line(row: ChatRow, admin = false): ChatLine {
    const c = this.#bustin.channel(row.channel)!;
    const usable = row.kind === "notice" ? new Map<string, number>() : this.#emotes(row.userId, row.channel);
    const emotes: Record<string, number> = {};
    for (const word of row.body.split(/\s+/)) {
      const id = usable.get(word);
      if (id !== undefined) emotes[word] = id;
    }
    return { id: row.id, kind: row.kind, userId: row.userId, name: row.name, badges: this.badges(row.userId, c, admin), body: row.body, amount: row.amount, emotes, at: row.at };
  }

  // ---- reading and sending ----

  history(channelId: string, before?: number): ChatLine[] {
    this.#channel(channelId);
    return this.#bustin.store.chatRecent(channelId, CHAT_PAGE, before).map((r) => this.#line(r));
  }

  say(who: Chatter, channelId: string, text: string): ChatLine {
    const c = this.#channel(channelId);
    const body = text.replace(/\s+/g, " ").trim();
    const t = this.#now();
    try {
      if (body === "") throw new ChatRefused(400, "length", "Type a message first.");
      if (body.length > CHAT_MAX) throw new ChatRefused(400, "length", `Messages can be up to ${CHAT_MAX} characters.`);
      const mod = this.canModerate(who, c);
      if (!mod) {
        const ban = this.#bustin.store.banOf(c.userId, who.userId, t);
        if (ban?.until === null) throw new ChatRefused(403, "banned", "You're banned from this chat.");
        if (ban) throw new ChatRefused(403, "timeout", `You're timed out for ${Math.ceil((ban.until! - t) / 60_000)} more minute(s).`);
      }
      if (this.#tooMany(who.userId)) throw new ChatRefused(429, "rate", "Slow down: you're sending messages too fast.");
      if (!mod && c.subOnly && !this.#money.isSub(who.userId, c.userId)) throw new ChatRefused(403, "subonly", "This chat is in sub-only mode.");
      if (!mod && c.slowS > 0) {
        const last = this.#bustin.store.lastChatAt(c.userId, who.userId);
        if (last !== null && t - last < c.slowS * 1000) {
          throw new ChatRefused(429, "slow", `Slow mode: wait ${Math.ceil((c.slowS * 1000 - (t - last)) / 1000)} s.`);
        }
      }
    } catch (error) {
      if (error instanceof ChatRefused) {
        this.#bustin.event("chat.rejected", who.userId, { channel: c.name, reason: error.reason, length: body.length });
      }
      throw error;
    }
    const row = this.#bustin.store.addChat({ channel: c.userId, userId: who.userId, name: who.name, kind: "message", body }, t);
    this.#bustin.event("chat.message", who.userId, { channel: c.name, messageId: row.id, name: who.name, text: body });
    const line = this.#line(row, who.admin);
    this.#send(c.userId, "chat", line);
    return line;
  }

  #donation(d: Donation): void {
    const row = this.#bustin.store.addChat({ channel: d.channel, userId: d.from, name: d.fromName, kind: "donation", body: d.message, amount: d.amount }, d.at);
    const line = this.#line(row);
    this.#send(d.channel, "chat", line);
    this.#send(d.channel, "splat", { id: d.id, name: d.fromName, amount: d.amount, message: d.message, emotes: line.emotes }, true);
  }

  #sub(s: Sub): void {
    const row = this.#bustin.store.addChat({ channel: s.channel, userId: s.userId, name: s.name, kind: "sub", body: "", amount: s.price }, s.at);
    this.#send(s.channel, "chat", this.#line(row));
    this.#send(s.channel, "sub", { id: s.id, name: s.name }, true);
  }

  // ---- moderation ----

  #modCheck(who: Chatter, channelId: string, target?: string): Channel {
    const c = this.#channel(channelId);
    if (!this.canModerate(who, c)) throw new BustinError(403, "Only the streamer and mods can do that.");
    if (target !== undefined) {
      if (target === c.userId) throw new BustinError(403, "The streamer can't be moderated in their own chat.");
      if (target === who.userId) throw new BustinError(400, "You can't do that to yourself.");
      const lead = who.admin || who.userId === c.userId;
      if (!lead && this.#bustin.store.isMod(c.userId, target)) throw new BustinError(403, "Mods can't moderate other mods.");
    }
    return c;
  }

  deleteMessage(who: Chatter, channelId: string, messageId: number): void {
    const row = this.#bustin.store.chatMessage(messageId);
    if (!row || row.channel !== channelId) throw new BustinError(404, "No such message.");
    const c = this.#modCheck(who, channelId, row.userId !== null && row.userId !== who.userId ? row.userId : undefined);
    if (!this.#bustin.store.deleteChat(messageId, who.userId, this.#now())) return;
    this.#bustin.event("chat.delete", who.userId, { channel: c.name, messageId, author: row.userId, authorName: row.name, text: row.body });
    this.#send(c.userId, "delete", { id: messageId });
  }

  timeout(who: Chatter, channelId: string, userId: string, seconds: number): void {
    if (!(TIMEOUTS_S as readonly number[]).includes(seconds)) throw new BustinError(400, "Pick a timeout from the list.");
    const c = this.#modCheck(who, channelId, userId);
    const t = this.#now();
    this.#bustin.store.ban(c.userId, userId, t + seconds * 1000, who.userId, t);
    this.#bustin.event("chat.timeout", who.userId, { channel: c.name, target: userId, targetName: this.#bustin.store.name(userId) ?? null, seconds });
    this.#send(c.userId, "purge", { userId });
  }

  ban(who: Chatter, channelId: string, userId: string): void {
    const c = this.#modCheck(who, channelId, userId);
    const t = this.#now();
    this.#bustin.store.ban(c.userId, userId, null, who.userId, t);
    this.#bustin.event("chat.ban", who.userId, { channel: c.name, target: userId, targetName: this.#bustin.store.name(userId) ?? null });
    this.#send(c.userId, "purge", { userId });
  }

  unban(who: Chatter, channelId: string, userId: string): void {
    const c = this.#modCheck(who, channelId, userId);
    if (this.#bustin.store.unban(c.userId, userId)) {
      this.#bustin.event("chat.unban", who.userId, { channel: c.name, target: userId, targetName: this.#bustin.store.name(userId) ?? null });
    }
  }

  setSlow(who: Chatter, channelId: string, seconds: number): void {
    if (!(SLOW_S as readonly number[]).includes(seconds)) throw new BustinError(400, "Pick a slow mode from the list.");
    const c = this.#modCheck(who, channelId);
    if (c.slowS === seconds) return;
    this.#bustin.store.updateChannel(c.userId, { slowS: seconds }, this.#now());
    this.#bustin.event("chat.slow", who.userId, { channel: c.name, before: c.slowS, after: seconds });
    this.#modes(c.userId);
  }

  setSubOnly(who: Chatter, channelId: string, on: boolean): void {
    const c = this.#modCheck(who, channelId);
    if (c.subOnly === on) return;
    this.#bustin.store.updateChannel(c.userId, { subOnly: on }, this.#now());
    this.#bustin.event("chat.subonly", who.userId, { channel: c.name, on });
    this.#modes(c.userId);
  }

  /** Only the streamer (or an admin) names mods. */
  setMod(who: Chatter, channelId: string, userId: string, on: boolean): void {
    const c = this.#channel(channelId);
    if (!who.admin && who.userId !== c.userId) throw new BustinError(403, "Only the streamer can choose mods.");
    if (userId === c.userId) throw new BustinError(400, "The streamer is already in charge.");
    if (on && !this.#bustin.store.name(userId)) throw new BustinError(404, "That person hasn't used the casino or Bustin.tv yet.");
    const t = this.#now();
    const changed = on ? this.#bustin.store.addMod(c.userId, userId, who.userId, t) : this.#bustin.store.removeMod(c.userId, userId);
    if (changed) this.#bustin.event(on ? "chat.mod.add" : "chat.mod.remove", who.userId, { channel: c.name, target: userId, targetName: this.#bustin.store.name(userId) ?? null });
  }

  #modes(channelId: string): void {
    const c = this.#bustin.channel(channelId)!;
    this.#send(channelId, "modes", { slowS: c.slowS, subOnly: c.subOnly });
  }

  // ---- event streams ----

  /** A channel page's stream. Returns false if too many are open. */
  connect(who: Chatter, channelId: string, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): boolean {
    this.#channel(channelId);
    const mine = [...this.#streams.values()].reduce((n, set) => n + [...set].filter((s) => s.userId === who.userId).length, 0);
    if (mine >= STREAMS_PER_USER || this.#total() >= STREAMS_TOTAL) return false;
    this.#open({ res, channel: channelId, userId: who.userId, session: who.session, overlay: false }, headers, req.headers.cookie);
    return true;
  }

  /** The OBS overlay's stream: splats and subs only, signed in by its overlay key. */
  connectOverlay(channelId: string, res: ServerResponse, headers: Record<string, string>): boolean {
    if (this.#total() >= STREAMS_TOTAL) return false;
    this.#open({ res, channel: channelId, userId: null, session: null, overlay: true }, headers, undefined);
    return true;
  }

  /** Closes the streams of one session, after logging off. */
  endSession(session: string): void {
    for (const set of this.#streams.values()) for (const s of set) if (s.session === session) s.res.end();
  }

  /** Test splats for the overlay, from the dashboard. Not logged as chips: nothing moves. */
  testSplat(who: Chatter): void {
    const c = this.#bustin.channel(who.userId);
    if (!c) throw new BustinError(404, "Make your channel first.");
    this.#send(c.userId, "splat", { id: 0, name: "Bustin.tv", amount: 1000, message: "This is a test splat!", emotes: {}, test: true }, true);
  }

  #total(): number {
    return [...this.#streams.values()].reduce((n, s) => n + s.size, 0);
  }

  #open(stream: Stream, headers: Record<string, string>, cookie: string | undefined): void {
    const { res } = stream;
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.write("retry: 5000\n\n");
    const set = this.#streams.get(stream.channel) ?? new Set<Stream>();
    set.add(stream);
    this.#streams.set(stream.channel, set);
    const recheck = this.#recheck && !stream.overlay
      ? setInterval(async () => {
          if (!(await this.#recheck!(cookie).catch(() => false))) res.end();
        }, RECHECK_STREAM_MS)
      : undefined;
    recheck?.unref();
    const done = () => {
      clearInterval(recheck);
      const s = this.#streams.get(stream.channel);
      if (s?.delete(stream) && s.size === 0) this.#streams.delete(stream.channel);
    };
    res.on("close", done);
    res.on("error", done);
  }

  /** To everyone on a channel's page, and its overlays too when `overlay` is set. */
  #send(channelId: string, event: string, data: unknown, overlay = false): void {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const s of this.#streams.get(channelId) ?? []) if (!s.overlay || overlay) s.res.write(chunk);
  }

  #broadcastAll(chunk: string): void {
    for (const set of this.#streams.values()) for (const s of set) s.res.write(chunk);
  }

  #tooMany(userId: string): boolean {
    const t = this.#now();
    const recent = (this.#sends.get(userId) ?? []).filter((at) => t - at < SEND_WINDOW_MS);
    if (recent.length >= SENDS_PER_WINDOW) return true;
    recent.push(t);
    this.#sends.set(userId, recent);
    if (this.#sends.size > 10_000) this.#sends.clear();
    return false;
  }
}

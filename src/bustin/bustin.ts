import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Casino, CasinoPlayer } from "../casino/casino.ts";
import type { CasinoStore } from "../casino/store.ts";
import type { Log } from "../core/log.ts";
import type { Decision, PublishCheck } from "../portal/relay-auth.ts";
import { BUSTIN_PATH } from "../portal/relay-auth.ts";
import { type Broadcast, BustinStore, type Channel } from "./store.ts";

/**
 * Bustin.tv: members' live channels from OBS. This file holds channels, stream
 * keys, the relay's publish check, live state (from MediaMTX's API), viewer counts
 * and follows. Chips are in money.ts and chat in chat.ts. Every action is logged
 * as a `bustin.<event>` row in the casino's events table and a pino line with
 * component "bustin".
 */

export const CATEGORIES = ["Just Chatting", "Casino", "Games", "Music", "Art", "IRL", "Movies & TV", "Other"] as const;
export const NAME = /^[a-z0-9_]{3,25}$/;
/** Names that are pages of the site, so no channel may take them. */
export const RESERVED_NAMES = new Set([
  "about", "admin", "api", "dashboard", "directory", "following", "help", "live", "login", "logout", "overlay", "search", "settings", "bustin",
]);
export const TITLE_MAX = 140;
export const ABOUT_MAX = 500;

/** Admin settings, stored flat in the casino's settings like the games'. */
export const BUSTIN_SETTINGS = {
  /** Channels that may be live at once. */
  bustinMaxLive: { default: 5, min: 1, max: 20 },
  /** The house's share of donations and subs, in basis points (1000 = 10 %). */
  bustinHouseCutBp: { default: 1_000, min: 0, max: 5_000 },
  /** Chips one person may give (donations and subs together) in any 24 hours. 0 = no limit. */
  bustinDailyGiveLimit: { default: 25_000, min: 0, max: 1e12 },
  bustinMinDonation: { default: 100, min: 1, max: 1e12 },
  bustinSubMin: { default: 1_000, min: 1, max: 1e12 },
  bustinSubMax: { default: 50_000, min: 1, max: 1e12 },
} as const;
export type BustinSetting = keyof typeof BUSTIN_SETTINGS;
export type BustinSettings = Record<BustinSetting, number>;

/** How often MediaMTX's API is read for live streams. */
export const POLL_MS = 5_000;
/** A viewer counts while their page beats at least this often (it beats every 30 s). */
export const VIEWER_GAP_MS = 75_000;
/** A publish the relay allowed counts toward the live limit this long, until the poller sees it. */
const PENDING_MS = 15_000;
/** Relay API failures are logged at most this often. */
const API_ERROR_LOG_MS = 60_000;

export class BustinError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A path from MediaMTX's API. */
export interface RelayPath {
  name: string;
  ready: boolean;
  /** The publisher's connection, to kick it. */
  source: { type: string; id: string } | null;
  tracks: string[];
  bytesReceived: number;
}

export interface RelayApi {
  paths(): Promise<RelayPath[]>;
  kick(source: { type: string; id: string }): Promise<void>;
}

/** MediaMTX's API over Tailscale, signed in as the portal. */
export function mediamtxApi(baseUrl: string, secret: string, fetcher: typeof fetch = fetch): RelayApi {
  const auth = `Basic ${Buffer.from(`portal:${secret}`).toString("base64")}`;
  const base = baseUrl.replace(/\/+$/, "");
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetcher(base + path, { ...init, headers: { Authorization: auth }, signal: AbortSignal.timeout(4_000) });
    if (!res.ok) throw new Error(`relay API ${path}: HTTP ${res.status}`);
    return res;
  };
  const kinds: Record<string, string> = { rtmpConn: "rtmpconns", rtmpsConn: "rtmpconns", srtConn: "srtconns", webRTCSession: "webrtcsessions", rtspSession: "rtspsessions" };
  return {
    async paths() {
      const body = (await (await call("/v3/paths/list?itemsPerPage=1000")).json()) as { items?: Record<string, unknown>[] };
      return (body.items ?? []).map((p) => {
        const source = p.source as { type?: unknown; id?: unknown } | null | undefined;
        return {
          name: String(p.name ?? ""),
          ready: p.ready === true,
          source: source && typeof source.type === "string" && typeof source.id === "string" ? { type: source.type, id: source.id } : null,
          tracks: Array.isArray(p.tracks) ? p.tracks.map(String) : [],
          bytesReceived: Number(p.bytesReceived) || 0,
        };
      });
    },
    async kick(source) {
      const kind = kinds[source.type];
      if (!kind) throw new Error(`relay API: can't kick a ${source.type}`);
      await call(`/v3/${kind}/kick/${encodeURIComponent(source.id)}`, { method: "POST" });
    },
  };
}

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export interface LiveChannel {
  channel: Channel;
  broadcast: Broadcast;
  viewers: number;
}

type LiveListener = (e: { type: "start" | "end"; channel: Channel; broadcast: Broadcast }) => void;

export class Bustin {
  readonly store: BustinStore;
  readonly casino: Casino;
  readonly #casinoStore: CasinoStore;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #relay: RelayApi | undefined;
  /** Channel (user ID) → viewer (user ID) → their last beat. */
  readonly #viewers = new Map<string, Map<string, number>>();
  /** Publishes allowed but not yet seen by the poller: channel → when. */
  readonly #pending = new Map<string, number>();
  /** Why a stream is about to end, when we ended it: channel → reason. */
  readonly #ending = new Map<string, string>();
  /** The relay's latest view of each live path, for kicking. */
  readonly #sources = new Map<string, { type: string; id: string }>();
  readonly #listeners: LiveListener[] = [];
  #polling = false;
  #pollTimer: NodeJS.Timeout | undefined;
  #apiErrorAt = -Infinity;

  constructor(o: { casino: Casino; casinoStore: CasinoStore; log: Log; relay?: RelayApi; now?: () => number }) {
    this.casino = o.casino;
    this.#casinoStore = o.casinoStore;
    this.store = new BustinStore(o.casinoStore.db);
    this.#log = o.log;
    this.#relay = o.relay;
    this.#now = o.now ?? Date.now;
  }

  // ---- logging ----

  /** One append-only event row and one log line, like the casino's. */
  event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const id = this.#casinoStore.addEvent(this.#now(), `bustin.${type}`, userId, data);
    this.#log.info({ component: "bustin", event: type, eventId: id, user: userId, ...data }, `bustin: ${type}`);
  }

  events(afterId: number, limit: number) {
    return this.store.events(afterId, limit);
  }

  // ---- settings ----

  setting(key: BustinSetting): number {
    const v = this.casino.gameSetting(key);
    return typeof v === "number" && Number.isFinite(v) ? v : BUSTIN_SETTINGS[key].default;
  }

  settings(): BustinSettings {
    return Object.fromEntries(Object.keys(BUSTIN_SETTINGS).map((k) => [k, this.setting(k as BustinSetting)])) as BustinSettings;
  }

  setSettings(adminId: string, changes: Partial<Record<BustinSetting, number>>): BustinSettings {
    const before = this.settings();
    const next = { ...before };
    for (const [k, v] of Object.entries(changes)) {
      const rule = BUSTIN_SETTINGS[k as BustinSetting];
      if (!rule) throw new BustinError(400, `Unknown setting ${k}.`);
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < rule.min || v > rule.max) {
        throw new BustinError(400, `${k} must be a whole number from ${rule.min} to ${rule.max}.`);
      }
      next[k as BustinSetting] = v;
    }
    if (next.bustinSubMin > next.bustinSubMax) throw new BustinError(400, "The lowest sub price can't be above the highest.");
    for (const k of Object.keys(next) as BustinSetting[]) {
      if (next[k] !== before[k]) this.casino.saveGameSetting(adminId, k, before[k], next[k]);
    }
    return next;
  }

  // ---- channels ----

  channel(userId: string): Channel | undefined {
    return this.store.channel(userId);
  }

  channelByName(name: string): Channel | undefined {
    return NAME.test(name) ? this.store.channelByName(name) : undefined;
  }

  /** Makes a member's channel. Returns the stream key and overlay key, shown once. */
  createChannel(player: CasinoPlayer, input: { name: string; title?: string; category?: string; about?: string }) {
    if (this.store.channel(player.userId)) throw new BustinError(409, "You already have a channel.");
    const name = input.name.trim().toLowerCase();
    if (!NAME.test(name)) throw new BustinError(400, "Channel names are 3 to 25 letters, numbers or _.");
    if (RESERVED_NAMES.has(name)) throw new BustinError(400, "That name is taken by the site. Pick another.");
    if (this.store.channelByName(name)) throw new BustinError(409, "That channel name is taken.");
    const fields = this.#fields({ title: input.title ?? "", category: input.category ?? "Just Chatting", about: input.about ?? "" });
    // Streamers always have a wallet, so donations and subs can reach them.
    this.casino.enter(player);
    const key = newSecret();
    const overlay = newSecret();
    const t = this.#now();
    const subPrice = Math.min(Math.max(5_000, this.setting("bustinSubMin")), this.setting("bustinSubMax"));
    this.store.addChannel({ userId: player.userId, name, ...fields, keyHash: hash(key), overlayHash: hash(overlay), subPrice }, t);
    this.event("channel.create", player.userId, { channel: name, ...fields, subPrice });
    return { channel: this.store.channel(player.userId)!, streamKey: `${name}?key=${key}`, overlayKey: overlay };
  }

  #fields(input: { title?: string; category?: string; about?: string }) {
    const out: { title?: string; category?: string; about?: string } = {};
    if (input.title !== undefined) {
      const title = input.title.replace(/\s+/g, " ").trim();
      if (title.length > TITLE_MAX) throw new BustinError(400, `Titles can be up to ${TITLE_MAX} characters.`);
      out.title = title;
    }
    if (input.category !== undefined) {
      if (!(CATEGORIES as readonly string[]).includes(input.category)) throw new BustinError(400, "Pick a category from the list.");
      out.category = input.category;
    }
    if (input.about !== undefined) {
      const about = input.about.replace(/\r\n?/g, "\n").trim();
      if (about.length > ABOUT_MAX) throw new BustinError(400, `About text can be up to ${ABOUT_MAX} characters.`);
      out.about = about;
    }
    return out as { title: string; category: string; about: string };
  }

  #mine(userId: string): Channel {
    const c = this.store.channel(userId);
    if (!c) throw new BustinError(404, "Make your channel first.");
    return c;
  }

  /** The streamer's own changes: title, category, about, sub price, emote prefix (once). */
  editChannel(userId: string, input: { title?: string; category?: string; about?: string; subPrice?: number; emotePrefix?: string }): Channel {
    const c = this.#mine(userId);
    const changes: Parameters<BustinStore["updateChannel"]>[1] = { ...this.#fields(input) };
    if (input.subPrice !== undefined) {
      const min = this.setting("bustinSubMin");
      const max = this.setting("bustinSubMax");
      if (!Number.isSafeInteger(input.subPrice) || input.subPrice < min || input.subPrice > max) {
        throw new BustinError(400, `Sub prices are from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} chips.`);
      }
      changes.subPrice = input.subPrice;
    }
    if (input.emotePrefix !== undefined && input.emotePrefix !== c.emotePrefix) {
      if (c.emotePrefix !== null) throw new BustinError(409, "Your emote prefix is already set.");
      if (!/^[a-z]{2,6}$/.test(input.emotePrefix)) throw new BustinError(400, "Emote prefixes are 2 to 6 lowercase letters.");
      if (this.store.prefixTaken(input.emotePrefix)) throw new BustinError(409, "That emote prefix is taken.");
      changes.emotePrefix = input.emotePrefix;
    }
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(changes)) {
      const old = c[k as keyof Channel];
      if (old !== v) {
        before[k] = old;
        after[k] = v;
      }
    }
    if (Object.keys(after).length === 0) return c;
    this.store.updateChannel(userId, changes, this.#now());
    this.event("channel.edit", userId, { channel: c.name, before, after });
    return this.store.channel(userId)!;
  }

  /** A new stream key. A stream using the old one is ended. */
  async resetKey(userId: string): Promise<string> {
    const c = this.#mine(userId);
    const key = newSecret();
    this.store.updateChannel(userId, { keyHash: hash(key) }, this.#now());
    this.event("channel.key.reset", userId, { channel: c.name });
    await this.#kick(c, "key-reset");
    return `${c.name}?key=${key}`;
  }

  /** A new overlay link. The old one stops working. */
  resetOverlay(userId: string): string {
    const c = this.#mine(userId);
    const overlay = newSecret();
    this.store.updateChannel(userId, { overlayHash: hash(overlay) }, this.#now());
    this.event("channel.overlay.reset", userId, { channel: c.name });
    return overlay;
  }

  channelForOverlay(key: string): Channel | undefined {
    return key ? this.store.channelByOverlay(hash(key)) : undefined;
  }

  /** Admins: stop a channel from going live (and end its stream), or allow it again. */
  async setDisabled(adminId: string, userId: string, disabled: boolean): Promise<Channel> {
    const c = this.store.channel(userId);
    if (!c) throw new BustinError(404, "No such channel.");
    if ((c.disabledAt !== null) === disabled) return c;
    const t = this.#now();
    this.store.updateChannel(userId, disabled ? { disabledAt: t, disabledBy: adminId } : { disabledAt: null, disabledBy: null }, t);
    this.event(disabled ? "channel.disable" : "channel.enable", userId, { channel: c.name, adminId });
    if (disabled) await this.#kick(c, "admin");
    return this.store.channel(userId)!;
  }

  /** Admins: end a live stream now. The streamer can go live again. */
  async endStream(adminId: string, userId: string): Promise<void> {
    const c = this.store.channel(userId);
    if (!c) throw new BustinError(404, "No such channel.");
    if (!this.store.openBroadcast(userId)) throw new BustinError(409, "That channel isn't live.");
    this.event("stream.kick", userId, { channel: c.name, adminId });
    await this.#kick(c, "admin");
  }

  async #kick(c: Channel, reason: string): Promise<void> {
    this.#pending.delete(c.userId);
    const source = this.#sources.get(c.userId);
    if (!this.store.openBroadcast(c.userId) || !source || !this.#relay) return;
    this.#ending.set(c.userId, reason);
    try {
      await this.#relay.kick(source);
    } catch (error) {
      this.event("relay.api.error", c.userId, { channel: c.name, action: "kick", error: (error as Error).message });
    }
  }

  // ---- the relay's publish check ----

  /** MediaMTX asks this (through the relay-auth listener) when OBS connects. */
  readonly publish: PublishCheck = ({ channel: name, key, ip, protocol, id }): Decision => {
    const c = this.store.channelByName(name);
    const log = (allowed: boolean, reason?: string) =>
      this.event("relay.publish", c?.userId ?? null, { channel: name, allowed, reason, ip, protocol, connId: id });
    if (!c) {
      log(false, "unknown-channel");
      return { allow: false, status: 404, reason: "unknown-channel" };
    }
    if (!key || !sameHash(hash(key), c.keyHash)) {
      log(false, "key");
      return { allow: false, status: 401, reason: "key" };
    }
    if (c.disabledAt !== null) {
      log(false, "disabled");
      return { allow: false, status: 403, reason: "disabled" };
    }
    const t = this.#now();
    for (const [ch, at] of this.#pending) if (t - at > PENDING_MS) this.#pending.delete(ch);
    const live = new Set([...this.store.openBroadcasts().map((b) => b.channel), ...this.#pending.keys()]);
    live.delete(c.userId);
    if (live.size >= this.setting("bustinMaxLive")) {
      log(false, "full");
      return { allow: false, status: 403, reason: "full" };
    }
    this.#pending.set(c.userId, t);
    log(true);
    return { allow: true };
  };

  // ---- live state ----

  onLive(fn: LiveListener): void {
    this.#listeners.push(fn);
  }

  startPoller(): void {
    if (!this.#relay || this.#pollTimer) return;
    this.#pollTimer = setInterval(() => void this.poll(), POLL_MS);
    this.#pollTimer.unref();
    void this.poll();
  }

  stop(): void {
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
  }

  /** Reads the relay and starts or ends broadcasts to match. API failures leave things as they are. */
  async poll(): Promise<void> {
    if (!this.#relay || this.#polling) return;
    this.#polling = true;
    try {
      const paths = await this.#relay.paths();
      this.sync(paths);
    } catch (error) {
      const t = this.#now();
      if (t - this.#apiErrorAt >= API_ERROR_LOG_MS) {
        this.#apiErrorAt = t;
        this.event("relay.api.error", null, { action: "paths", error: (error as Error).message });
      }
    } finally {
      this.#polling = false;
    }
  }

  sync(paths: RelayPath[]): void {
    const t = this.#now();
    const ready = new Map<string, RelayPath>();
    for (const p of paths) {
      const m = BUSTIN_PATH.exec(p.name);
      if (m && p.ready) ready.set(m[1]!, p);
    }
    // Ended streams.
    for (const b of this.store.openBroadcasts()) {
      const c = this.store.channel(b.channel)!;
      const p = ready.get(c.name);
      if (p) {
        this.store.updateBroadcast(b.id, { bytesReceived: p.bytesReceived, connId: p.source?.id ?? b.connId });
        if (p.source) this.#sources.set(c.userId, p.source);
        continue;
      }
      const reason = this.#ending.get(c.userId) ?? "ended";
      this.#ending.delete(c.userId);
      this.#sources.delete(c.userId);
      const ended = this.store.endBroadcast(b.id, reason, t);
      this.store.updateChannel(c.userId, { lastLiveAt: t }, t);
      const peak = Math.max(ended.peakViewers, this.viewers(c.userId));
      this.#viewers.delete(c.userId);
      this.event("stream.end", c.userId, {
        channel: c.name, broadcastId: b.id, reason, durationMs: t - b.startedAt, peakViewers: peak,
        bytesReceived: ended.bytesReceived, title: b.title,
      });
      for (const fn of this.#listeners) fn({ type: "end", channel: c, broadcast: ended });
    }
    // New streams.
    for (const [name, p] of ready) {
      const c = this.store.channelByName(name);
      if (!c || this.store.openBroadcast(c.userId)) continue;
      this.#pending.delete(c.userId);
      if (p.source) this.#sources.set(c.userId, p.source);
      const b = this.store.startBroadcast({ channel: c.userId, connId: p.source?.id ?? null, ip: null, title: c.title, category: c.category, tracks: p.tracks }, t);
      this.store.updateChannel(c.userId, { lastLiveAt: t }, t);
      this.event("stream.start", c.userId, { channel: c.name, broadcastId: b.id, path: p.name, tracks: p.tracks, title: c.title, category: c.category, connId: p.source?.id ?? null });
      for (const fn of this.#listeners) fn({ type: "start", channel: c, broadcast: b });
    }
  }

  /** Everything live now, most viewers first. */
  live(): LiveChannel[] {
    return this.store.openBroadcasts()
      .map((broadcast) => ({ channel: this.store.channel(broadcast.channel)!, broadcast, viewers: this.viewers(broadcast.channel) }))
      .sort((a, b) => b.viewers - a.viewers || a.broadcast.startedAt - b.broadcast.startedAt);
  }

  // ---- viewers ----

  /** A viewer's page says it is playing this channel. */
  beat(userId: string, channelId: string): void {
    const b = this.store.openBroadcast(channelId);
    if (!b) return;
    const t = this.#now();
    const map = this.#viewers.get(channelId) ?? new Map<string, number>();
    map.set(userId, t);
    this.#viewers.set(channelId, map);
    const n = this.viewers(channelId);
    if (n > b.peakViewers) this.store.updateBroadcast(b.id, { peakViewers: n });
  }

  viewers(channelId: string): number {
    const map = this.#viewers.get(channelId);
    if (!map) return 0;
    const t = this.#now();
    for (const [u, at] of map) if (t - at > VIEWER_GAP_MS) map.delete(u);
    return map.size;
  }

  // ---- follows ----

  follow(userId: string, channelId: string, on: boolean): boolean {
    const c = this.store.channel(channelId);
    if (!c) throw new BustinError(404, "No such channel.");
    if (on && channelId === userId) throw new BustinError(400, "You can't follow your own channel.");
    const changed = on ? this.store.follow(userId, channelId, this.#now()) : this.store.unfollow(userId, channelId);
    if (changed) this.event(on ? "follow" : "unfollow", userId, { channel: c.name });
    return on;
  }
}

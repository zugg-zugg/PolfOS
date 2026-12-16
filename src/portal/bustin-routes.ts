import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type Bustin, BUSTIN_SETTINGS, BustinError, CATEGORIES, type BustinSetting } from "../bustin/bustin.ts";
import { type BustinChat, SLOW_S, TIMEOUTS_S } from "../bustin/chat.ts";
import { type BustinEmotes, EMOTE_MAX_BYTES, EMOTE_SLOTS } from "../bustin/emotes.ts";
import { type BustinMoney, MESSAGE_MAX } from "../bustin/money.ts";
import type { Channel } from "../bustin/store.ts";
import { relayToken, type SigningKey } from "../core/jwt.ts";
import type { Store } from "../core/store.ts";
import type { Messenger } from "./messenger.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";
import type { Viewer } from "./viewers.ts";

/** Everything Bustin.tv needs on the portal. */
export interface BustinDeps {
  bustin: Bustin;
  money: BustinMoney;
  chat: BustinChat;
  emotes: BustinEmotes;
  /** What OBS's Server field gets, such as rtmp://relay.polfwack.com/bustin. */
  rtmpUrl: string;
}

/** Viewer tokens for a channel last as long as PolfwackTV's. */
const TOKEN_TTL_S = 3600;
const EVENTS_PAGE = 500;
const CHAT_LOG_PAGE = 200;
/** Upload bodies carry the image as base64: a third larger, plus the JSON around it. */
const UPLOAD_BODY_BYTES = Math.ceil((EMOTE_MAX_BYTES * 4) / 3) + 4096;

const userId = z.string().regex(/^\d{5,25}$/, "Not a Discord user ID.");
const channelName = z.string().max(40);
const Bodies = {
  channel: z.object({ channel: channelName }),
  watching: z.object({ channel: channelName }),
  say: z.object({ channel: channelName, body: z.string().max(2000) }),
  messageId: z.object({ channel: channelName, id: z.int() }),
  timeout: z.object({ channel: channelName, userId, seconds: z.int() }),
  ban: z.object({ channel: channelName, userId, on: z.boolean() }),
  modes: z.object({ channel: channelName, slowS: z.int().optional(), subOnly: z.boolean().optional() }),
  follow: z.object({ channel: channelName, on: z.boolean() }),
  donate: z.object({ channel: channelName, amount: z.int(), message: z.string().max(MESSAGE_MAX * 2).optional() }),
  report: z.object({ id: z.int(), reason: z.string().max(1000) }),
  create: z.object({ name: z.string().max(40), title: z.string().max(1000).optional(), category: z.string().max(40).optional(), about: z.string().max(2000).optional() }),
  edit: z.object({
    title: z.string().max(1000).optional(),
    category: z.string().max(40).optional(),
    about: z.string().max(2000).optional(),
    subPrice: z.int().optional(),
    emotePrefix: z.string().max(20).optional(),
  }),
  mod: z.object({ userId, on: z.boolean() }),
  upload: z.object({ name: z.string().max(20), tier: z.enum(["free", "sub"]), data: z.string().max(UPLOAD_BODY_BYTES) }),
  emoteId: z.object({ id: z.int(), reason: z.string().max(400).optional() }),
  settings: z.record(z.string(), z.int()),
  disable: z.object({ channel: channelName, disabled: z.boolean() }),
};

const player = (v: Viewer) => ({ userId: v.userId, name: v.name, avatar: v.avatar, nitro: v.nitro, booster: v.booster });
const chatter = (v: Viewer) => ({ userId: v.userId, name: v.name, admin: v.admin, session: v.session });

/** Turns Bustin.tv's refusals into HTTP errors. */
function wrap(fn: PortalHandler): PortalHandler {
  return async (ctx) => {
    try {
      return await fn(ctx);
    } catch (error) {
      if (error instanceof BustinError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };
}

export function bustinRoutes(o: BustinDeps & {
  key: SigningKey;
  store: Store;
  messenger: Messenger;
  streamUrl: string;
  headers: Record<string, string>;
  now: () => number;
  streaming: symbol;
}): Record<string, PortalHandler> {
  const { bustin, money, chat, emotes, now } = o;
  const relayOrigin = new URL(o.streamUrl).origin;

  // Followers with PolfOS open get a balloon when a channel goes live.
  bustin.onLive((e) => {
    if (e.type !== "start") return;
    o.messenger.notify(bustin.store.followers(e.channel.userId), "bustin-live", {
      channel: e.channel.name, name: bustin.store.name(e.channel.userId) ?? e.channel.name, title: e.broadcast.title, category: e.broadcast.category,
    });
  });

  const named = (name: string): Channel => {
    const c = bustin.channelByName(String(name ?? "").toLowerCase());
    if (!c) throw new BustinError(404, "No such channel.");
    return c;
  };

  /** A channel as cards and pages show it. */
  /** Every change made from the Control Panel goes in the admin history too. */
  const audit = (viewer: Viewer, action: string, detail: Record<string, unknown>) =>
    o.store.logAdmin(viewer.userId, viewer.name, action, JSON.stringify(detail), o.now());

  const card = (c: Channel) => {
    const b = bustin.store.openBroadcast(c.userId);
    return {
      name: c.name,
      streamer: bustin.store.name(c.userId) ?? c.name,
      avatar: bustin.store.avatar(c.userId),
      title: c.title,
      category: c.category,
      live: b !== undefined,
      startedAt: b?.startedAt ?? null,
      viewers: b ? bustin.viewers(c.userId) : 0,
      lastLiveAt: c.lastLiveAt,
    };
  };

  const routes: Record<string, PortalHandler> = {
    // ---- the site ----

    "GET /api/bustin/home": ({ viewer }) => {
      const following = bustin.store.following(viewer.userId).map((id) => bustin.channel(id)).filter((c): c is Channel => c !== undefined);
      const mine = bustin.channel(viewer.userId);
      return {
        live: bustin.live().map((l) => card(l.channel)),
        following: following.map(card).sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name)),
        channels: bustin.store.channels().filter((c) => c.disabledAt === null).length,
        mine: mine?.name ?? null,
        maxLive: bustin.setting("bustinMaxLive"),
      };
    },

    "GET /api/bustin/channel": ({ url, viewer }) => {
      const c = named(url.searchParams.get("name") ?? "");
      const season = bustin.casino.season();
      return {
        ...card(c),
        about: c.about,
        disabled: c.disabledAt !== null,
        followers: bustin.store.followerCount(c.userId),
        following: bustin.store.follows(viewer.userId, c.userId),
        owner: c.userId === viewer.userId,
        canModerate: chat.canModerate(chatter(viewer), c),
        modes: { slowS: c.slowS, subOnly: c.subOnly },
        sub: { price: c.subPrice, mine: money.isSub(viewer.userId, c.userId), season: season ? { name: season.name, endsAt: season.endsAt } : null },
        give: {
          minDonation: bustin.setting("bustinMinDonation"),
          cutBp: bustin.setting("bustinHouseCutBp"),
          allowance: Number.isFinite(money.allowance(viewer.userId)) ? money.allowance(viewer.userId) : null,
          balance: bustin.casino.balance(viewer.userId),
        },
        emotes: emotes.list(c.userId),
        usableEmotes: emotes.usable(viewer.userId, c.userId),
        timeouts: TIMEOUTS_S,
        slowModes: SLOW_S,
      };
    },

    "GET /api/bustin/stream": ({ url, viewer }) => {
      const c = named(url.searchParams.get("name") ?? "");
      const path = `bustin/${c.name}`;
      return {
        url: `${relayOrigin}/${path}/index.m3u8`,
        token: relayToken(o.key, viewer.userId, [{ action: "read", path }], TOKEN_TTL_S, now()),
        expiresAt: now() + TOKEN_TTL_S * 1000,
      };
    },

    "POST /api/bustin/watching": async ({ req, viewer }) => {
      const c = named(parse(Bodies.watching, await readJson(req)).channel);
      bustin.beat(viewer.userId, c.userId);
      // Also counts as watching for the desktop's "watching" status.
      o.store.watching(viewer.session, now());
      return { viewers: bustin.viewers(c.userId) };
    },

    "POST /api/bustin/follow": async ({ req, viewer }) => {
      const { channel, on } = parse(Bodies.follow, await readJson(req));
      return { following: bustin.follow(viewer.userId, named(channel).userId, on) };
    },

    // ---- chat ----

    "GET /api/bustin/chat": ({ url }) => {
      const c = named(url.searchParams.get("channel") ?? "");
      return chat.history(c.userId, Number(url.searchParams.get("before")) || undefined);
    },

    "GET /api/bustin/chat/events": ({ req, res, url, viewer }) => {
      const c = named(url.searchParams.get("channel") ?? "");
      if (!chat.connect(chatter(viewer), c.userId, req, res, o.headers)) throw new HttpError(429, "Too many chats open.");
      return o.streaming;
    },

    "POST /api/bustin/chat/say": async ({ req, viewer }) => {
      const { channel, body } = parse(Bodies.say, await readJson(req));
      return chat.say(chatter(viewer), named(channel).userId, body);
    },

    "POST /api/bustin/chat/delete": async ({ req, viewer }) => {
      const { channel, id } = parse(Bodies.messageId, await readJson(req));
      chat.deleteMessage(chatter(viewer), named(channel).userId, id);
      return { ok: true };
    },

    "POST /api/bustin/chat/timeout": async ({ req, viewer }) => {
      const { channel, userId: target, seconds } = parse(Bodies.timeout, await readJson(req));
      chat.timeout(chatter(viewer), named(channel).userId, target, seconds);
      return { ok: true };
    },

    "POST /api/bustin/chat/ban": async ({ req, viewer }) => {
      const { channel, userId: target, on } = parse(Bodies.ban, await readJson(req));
      const c = named(channel);
      if (on) chat.ban(chatter(viewer), c.userId, target);
      else chat.unban(chatter(viewer), c.userId, target);
      return { ok: true };
    },

    "POST /api/bustin/chat/modes": async ({ req, viewer }) => {
      const { channel, slowS, subOnly } = parse(Bodies.modes, await readJson(req));
      const c = named(channel);
      if (slowS !== undefined) chat.setSlow(chatter(viewer), c.userId, slowS);
      if (subOnly !== undefined) chat.setSubOnly(chatter(viewer), c.userId, subOnly);
      const after = bustin.channel(c.userId)!;
      return { slowS: after.slowS, subOnly: after.subOnly };
    },

    // ---- chips ----

    "POST /api/bustin/donate": async ({ req, viewer, client }) => {
      const { channel, amount, message } = parse(Bodies.donate, await readJson(req));
      const d = money.donate(player(viewer), named(channel).userId, { amount, message }, { ip: client.address });
      return { donation: d, balance: bustin.casino.balance(viewer.userId) };
    },

    "POST /api/bustin/subscribe": async ({ req, viewer, client }) => {
      const { channel } = parse(Bodies.channel, await readJson(req));
      const s = money.subscribe(player(viewer), named(channel).userId, { ip: client.address });
      return { sub: s, balance: bustin.casino.balance(viewer.userId) };
    },

    "POST /api/bustin/emote/report": async ({ req, viewer }) => {
      const { id, reason } = parse(Bodies.report, await readJson(req));
      emotes.report(viewer.userId, id, reason);
      return { ok: true };
    },

    // ---- the streamer's dashboard ----

    "GET /api/bustin/dashboard": ({ viewer }) => {
      const c = bustin.channel(viewer.userId);
      const base = {
        rtmpUrl: o.rtmpUrl,
        categories: CATEGORIES,
        subMin: bustin.setting("bustinSubMin"),
        subMax: bustin.setting("bustinSubMax"),
        slots: EMOTE_SLOTS,
      };
      if (!c) return { ...base, channel: null };
      const season = bustin.casino.season();
      return {
        ...base,
        channel: { ...card(c), about: c.about, subPrice: c.subPrice, emotePrefix: c.emotePrefix, disabled: c.disabledAt !== null, modes: { slowS: c.slowS, subOnly: c.subOnly } },
        emotes: emotes.list(c.userId),
        mods: bustin.store.mods(c.userId),
        bans: bustin.store.bans(c.userId, now()),
        modLog: bustin.store.modLog(c.name, 50).map((e) => ({ at: e.at, type: e.type.replace(/^bustin\.chat\./, ""), by: bustin.store.name(e.userId ?? "") ?? e.userId, data: e.data })),
        broadcasts: bustin.store.broadcasts(c.userId, 20),
        followers: bustin.store.followerCount(c.userId),
        season: season ? { name: season.name, endsAt: season.endsAt, ...bustin.store.earnings(c.userId, season.id) } : null,
      };
    },

    "POST /api/bustin/channel/create": async ({ req, viewer }) => {
      const input = parse(Bodies.create, await readJson(req));
      const made = bustin.createChannel(player(viewer), input);
      return { name: made.channel.name, streamKey: made.streamKey, overlayKey: made.overlayKey };
    },

    "POST /api/bustin/channel/edit": async ({ req, viewer }) => {
      const c = bustin.editChannel(viewer.userId, parse(Bodies.edit, await readJson(req)));
      return { ...card(c), about: c.about, subPrice: c.subPrice, emotePrefix: c.emotePrefix };
    },

    "POST /api/bustin/channel/reset-key": async ({ viewer }) => ({ streamKey: await bustin.resetKey(viewer.userId) }),

    "POST /api/bustin/channel/reset-overlay": ({ viewer }) => ({ overlayKey: bustin.resetOverlay(viewer.userId) }),

    "POST /api/bustin/channel/mod": async ({ req, viewer }) => {
      const { userId: target, on } = parse(Bodies.mod, await readJson(req));
      chat.setMod(chatter(viewer), viewer.userId, target, on);
      return { mods: bustin.store.mods(viewer.userId) };
    },

    "GET /api/bustin/people": ({ url }) => {
      const q = (url.searchParams.get("q") ?? "").trim();
      return q.length < 2 ? [] : bustin.store.people(q.slice(0, 40), 10);
    },

    "POST /api/bustin/emote/upload": async ({ req, viewer }) => {
      const { name, tier, data } = parse(Bodies.upload, await readJson(req, UPLOAD_BODY_BYTES));
      const bytes = Buffer.from(data.replace(/^data:image\/\w+;base64,/, ""), "base64");
      const e = emotes.upload(viewer.userId, { name, tier, data: bytes });
      return { id: e.id, code: e.code, tier: e.tier, width: e.width, height: e.height };
    },

    "POST /api/bustin/emote/delete": async ({ req, viewer }) => {
      const { id } = parse(Bodies.emoteId, await readJson(req));
      emotes.delete({ userId: viewer.userId, admin: false }, id);
      return { ok: true };
    },

    "POST /api/bustin/test-splat": ({ viewer }) => {
      chat.testSplat(chatter(viewer));
      return { ok: true };
    },

    // ---- Control Panel ----

    "GET /api/admin/bustin": () => ({
      settings: bustin.settings(),
      limits: BUSTIN_SETTINGS,
      live: bustin.live().map((l) => ({ ...card(l.channel), bytesReceived: l.broadcast.bytesReceived, tracks: l.broadcast.tracks })),
      channels: bustin.store.channels().map((c) => ({ ...card(c), disabled: c.disabledAt !== null, followers: bustin.store.followerCount(c.userId), createdAt: c.createdAt })),
      reportedEmotes: emotes.reported(),
    }),

    "POST /api/admin/bustin/settings": async ({ req, viewer }) => {
      const changes = parse(Bodies.settings, await readJson(req));
      const settings = bustin.setSettings(viewer.userId, changes as Partial<Record<BustinSetting, number>>);
      for (const [key, value] of Object.entries(changes)) audit(viewer, "bustin setting", { key, value });
      return settings;
    },

    "POST /api/admin/bustin/end-stream": async ({ req, viewer }) => {
      const { channel } = parse(Bodies.channel, await readJson(req));
      await bustin.endStream(viewer.userId, named(channel).userId);
      audit(viewer, "bustin end stream", { channel });
      return { ok: true };
    },

    "POST /api/admin/bustin/disable": async ({ req, viewer }) => {
      const { channel, disabled } = parse(Bodies.disable, await readJson(req));
      const c = await bustin.setDisabled(viewer.userId, named(channel).userId, disabled);
      audit(viewer, disabled ? "bustin disable channel" : "bustin enable channel", { channel });
      return { disabled: c.disabledAt !== null };
    },

    "POST /api/admin/bustin/emote/delete": async ({ req, viewer }) => {
      const { id, reason } = parse(Bodies.emoteId, await readJson(req));
      emotes.delete({ userId: viewer.userId, admin: true }, id, reason ?? "");
      audit(viewer, "bustin delete emote", { id, reason: reason ?? "" });
      return { ok: true };
    },

    "POST /api/admin/bustin/emote/dismiss": async ({ req, viewer }) => {
      const { id } = parse(Bodies.emoteId, await readJson(req));
      emotes.dismissReports(viewer.userId, id);
      audit(viewer, "bustin dismiss emote reports", { id });
      return { ok: true };
    },

    "GET /api/admin/bustin/chat-log": ({ url }) => {
      const p = url.searchParams;
      const c = named(p.get("channel") ?? "");
      const num = (k: string) => (p.get(k) ? Number(p.get(k)) || undefined : undefined);
      return bustin.store.searchChat({
        channel: c.userId,
        userId: p.get("user") || undefined,
        text: (p.get("q") ?? "").slice(0, 100) || undefined,
        from: num("from"),
        to: num("to"),
        before: num("before"),
        limit: CHAT_LOG_PAGE,
      });
    },

    // `after` pages forward (oldest first); otherwise the newest come first, paging back with `before`.
    "GET /api/admin/bustin/events": ({ url }) => {
      const p = url.searchParams;
      if (p.has("after")) return bustin.events(Number(p.get("after")) || 0, EVENTS_PAGE);
      return bustin.store.recentEvents(Number(p.get("before")) || 0, EVENTS_PAGE);
    },
  };

  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

/**
 * Pages outside /api that need no login: emote images (also shown on the OBS
 * overlay) and the overlay's event stream, which its secret key opens.
 * Returns false when the request isn't one of them.
 */
export function bustinPublic(
  o: BustinDeps & { headers: Record<string, string> },
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): boolean {
  if (req.method !== "GET") return false;
  const emote = /^\/bustin\/emote\/(\d{1,10})$/.exec(url.pathname);
  if (emote) {
    const img = o.emotes.image(Number(emote[1]));
    if (!img) {
      res.writeHead(404, { ...o.headers, "Content-Type": "text/plain" });
      res.end("Not found.");
      return true;
    }
    // An emote's ID never gets another image, so it may be kept for long.
    res.writeHead(200, { ...o.headers, "Content-Type": img.type, "Cache-Control": "public, max-age=86400, immutable" });
    res.end(img.body);
    return true;
  }
  if (url.pathname === "/bustin/overlay/events") {
    const c = o.bustin.channelForOverlay(url.searchParams.get("key") ?? "");
    if (!c) {
      res.writeHead(404, { ...o.headers, "Content-Type": "text/plain" });
      res.end("Unknown overlay link. Copy it again from your Bustin.tv dashboard.");
      return true;
    }
    if (!o.chat.connectOverlay(c.userId, res, o.headers)) {
      res.writeHead(429, { ...o.headers, "Content-Type": "text/plain" });
      res.end("Too many streams open.");
    }
    return true;
  }
  return false;
}

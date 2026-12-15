import { z } from "zod";
import { Casino, CASINO_SETTINGS, type CasinoSetting, CasinoError, THEMES } from "../casino/casino.ts";
import { RISKS } from "../casino/plinkko.ts";
import type { Store } from "../core/store.ts";
import { bayouRoutes } from "./bayou-routes.ts";
import { diceRoutes } from "./dice-routes.ts";
import { kenoRoutes } from "./keno-routes.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const HISTORY_PAGE = 50;
const EVENTS_PAGE = 500;

const Bodies = {
  plinkko: z.object({ amount: z.int().min(1), rows: z.int(), risk: z.enum(RISKS), requestId: z.string().max(64).optional() }),
  seed: z.object({ clientSeed: z.string().max(200).optional() }),
  grant: z.object({ userId: z.string().regex(/^\d{5,25}$/), amount: z.int(), reason: z.string().trim().min(1).max(200) }),
  settings: z.record(z.string(), z.int().nullable()),
  theme: z.object({ theme: z.string() }),
  /** startsAt null = start now (with the season reset). Changing a season needs its id. */
  season: z.object({ id: z.int().optional(), name: z.string().max(200), startsAt: z.int().nullable().optional(), endsAt: z.int(), startingCredits: z.int().optional() }),
  confirm: z.object({ confirm: z.literal(true) }),
  reminders: z.object({ hours: z.array(z.int()).max(20).nullable() }),
};

/** Turns the casino's refusals into HTTP errors. */
function wrap(fn: PortalHandler): PortalHandler {
  return async (ctx) => {
    try {
      return await fn(ctx);
    } catch (error) {
      if (error instanceof CasinoError) throw new HttpError(error.status, error.message);
      throw error;
    }
  };
}

/**
 * Polfwack Casino on the portal. Players are the portal's viewers, so their
 * Discord name and picture. The admin routes sit under /api/admin/, so only
 * the admin role reaches them, and each change also goes in the admin history.
 */
export function casinoRoutes(o: { casino: Casino; store: Store; now: () => number }): Record<string, PortalHandler> {
  const { casino } = o;
  const routes: Record<string, PortalHandler> = {
    "POST /api/casino/enter": ({ viewer, client }) => {
      casino.enter(
        { userId: viewer.userId, name: viewer.name, avatar: viewer.avatar, nitro: viewer.nitro, booster: viewer.booster },
        { ip: client.address },
      );
      return casino.lobby(viewer.userId);
    },

    "GET /api/casino/lobby": ({ viewer }) => casino.lobby(viewer.userId),

    /** The bot's /daily and /dailytimer. */
    "POST /api/casino/daily": ({ viewer }) => casino.punch(viewer.userId),
    "GET /api/casino/daily": ({ viewer }) => casino.dailyTimer(viewer.userId),

    /** The look admins picked, for everyone. */
    "GET /api/casino/theme": () => ({ theme: casino.theme() }),

    /** Past seasons and their final standings. */
    "GET /api/casino/seasons": () => casino.seasons(),
    /** The desktop asks every few minutes: a season-end reminder to show once, and the banner. */
    "POST /api/casino/notices": ({ viewer }) => casino.seasonNotice(viewer.userId),
    "GET /api/casino/season": ({ url }) => casino.standings(Number(url.searchParams.get("id"))),

    "GET /api/casino/plinkko": ({ viewer }) => ({
      ...casino.plinkkoTables(),
      balance: casino.balance(viewer.userId),
      maxPayout: casino.setting("maxPayout"),
      seeds: casino.seeds(viewer.userId),
      bonus: casino.winBonus(viewer.userId),
      season: casino.season() !== null,
      theme: casino.theme(),
    }),

    "POST /api/casino/plinkko/drop": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.plinkko, await readJson(req));
      const b = casino.playPlinkko(viewer.userId, bet, { requestId, ip: client.address });
      const bonus = (b.detail as { bonus?: unknown }).bonus ?? null;
      return { id: b.id, path: b.path, slot: b.slot, multiplierBp: b.multiplierBp, payout: b.payout, bonus, balance: b.balanceAfter, nonce: b.nonce };
    },

    "GET /api/casino/seeds": ({ viewer }) => casino.seeds(viewer.userId),

    "POST /api/casino/seeds/rotate": async ({ req, viewer }) =>
      casino.rotateSeed(viewer.userId, parse(Bodies.seed, await readJson(req)).clientSeed),

    "GET /api/casino/bets": ({ viewer, url }) =>
      casino.bets(viewer.userId, HISTORY_PAGE, Number(url.searchParams.get("before")) || undefined),

    // ---- Control Panel ----

    "GET /api/admin/casino": () => ({
      settings: casino.settings(),
      defaults: Object.fromEntries(Object.entries(CASINO_SETTINGS).map(([k, v]) => [k, v.default])),
      vipLevels: casino.vipLevels(),
      theme: casino.theme(),
      themes: THEMES,
      seasons: casino.seasons(),
      takings: { day: casino.takings(24 * 3600_000), week: casino.takings(7 * 24 * 3600_000), all: casino.takings(o.now()) },
      books: casino.books(),
      players: casino.players(),
    }),

    "POST /api/admin/casino/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in CASINO_SETTINGS)) throw new HttpError(400, `Unknown setting: ${key}`);
      const settings = casino.setSettings(viewer.userId, input as Partial<Record<CasinoSetting, number | null>>);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "casino setting", JSON.stringify({ key, value }), o.now());
      }
      return settings;
    },

    "POST /api/admin/casino/theme": async ({ req, viewer }) => {
      const { theme } = parse(Bodies.theme, await readJson(req));
      casino.setTheme(viewer.userId, theme);
      o.store.logAdmin(viewer.userId, viewer.name, "casino theme", theme, o.now());
      return { theme };
    },

    /**
     * Creates a season, or changes one (with an id). Creating one that starts now
     * runs the season reset, so it needs { confirm: true } too.
     */
    "POST /api/admin/casino/season": async ({ req, viewer }) => {
      const body = (await readJson(req)) as Record<string, unknown> | null;
      const { id, ...input } = parse(Bodies.season, body);
      const startsNow = id === undefined && (input.startsAt == null || input.startsAt <= o.now());
      if (startsNow && body?.confirm !== true) throw new HttpError(400, "Starting a season resets everyone's chips: confirm it first.");
      const season = id === undefined ? casino.createSeason(viewer.userId, input) : casino.editSeason(viewer.userId, id, input);
      const action = id === undefined ? (season.state === "active" ? "casino season start" : "casino season schedule") : "casino season change";
      o.store.logAdmin(viewer.userId, viewer.name, action, JSON.stringify({ id: season.id, name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, startingCredits: season.startingCredits }), o.now());
      return season;
    },

    /** Starts the waiting season now, with the season reset. */
    "POST /api/admin/casino/season/start-now": async ({ req, viewer }) => {
      parse(Bodies.confirm, await readJson(req));
      const season = casino.startNow(viewer.userId);
      o.store.logAdmin(viewer.userId, viewer.name, "casino season start", JSON.stringify({ id: season.id, name: season.name }), o.now());
      return season;
    },

    "POST /api/admin/casino/season/cancel": async ({ viewer }) => {
      casino.cancelScheduled(viewer.userId);
      o.store.logAdmin(viewer.userId, viewer.name, "casino season cancel", "", o.now());
      return {};
    },

    /** Stops the season early. Needs { confirm: true }: it stops play and records the final standings. */
    "POST /api/admin/casino/season/end": async ({ req, viewer }) => {
      parse(Bodies.confirm, await readJson(req));
      const r = casino.endSeason(viewer.userId);
      o.store.logAdmin(viewer.userId, viewer.name, "casino season end", JSON.stringify({ id: r.season.id, name: r.season.name, winner: r.season.winnerName, winners: r.season.winners, balance: r.season.winnerBalance }), o.now());
      return r;
    },

    /** Season-end reminders, in hours before the end. null = the defaults. */
    "POST /api/admin/casino/reminders": async ({ req, viewer }) => {
      const { hours } = parse(Bodies.reminders, await readJson(req));
      const next = casino.setReminderHours(viewer.userId, hours);
      o.store.logAdmin(viewer.userId, viewer.name, "casino reminders", JSON.stringify(next), o.now());
      return { hours: next };
    },

    "POST /api/admin/casino/grant": async ({ req, viewer }) => {
      const { userId, amount, reason } = parse(Bodies.grant, await readJson(req));
      const balance = casino.grant(viewer.userId, userId, amount, reason);
      o.store.logAdmin(viewer.userId, viewer.name, "casino grant", JSON.stringify({ userId, amount, reason }), o.now());
      return { balance };
    },

    /** For a monitoring collector: events after an ID, oldest first. Page with the last ID seen. */
    "GET /api/admin/casino/events": ({ url }) =>
      casino.events(Number(url.searchParams.get("after")) || 0, Math.min(EVENTS_PAGE, Number(url.searchParams.get("limit")) || EVENTS_PAGE)),

    ...kenoRoutes(o),
    ...bayouRoutes(o),
    ...diceRoutes(o),
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

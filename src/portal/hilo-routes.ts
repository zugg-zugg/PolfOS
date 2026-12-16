import { z } from "zod";
import { CasinoError } from "../casino/casino.ts";
import { HILO_SETTINGS, type HiloGame, type HiloSetting } from "../casino/hilo-game.ts";
import { GUESSES } from "../casino/hilo.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  start: z.object({ amount: z.int().min(1), shot: z.int().min(0).optional(), requestId: z.string().max(64).optional() }),
  guess: z.object({ roundId: z.int().optional(), guess: z.enum(GUESSES), requestId: z.string().max(64).optional() }),
  round: z.object({ roundId: z.int().optional(), requestId: z.string().max(64).optional() }),
  settings: z.record(z.string(), z.int().nullable()),
  close: z.object({ roundId: z.int() }),
};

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
 * Hilo on the portal. Players' routes under /api/casino/hilo; the Control
 * Panel's under /api/admin/casino/hilo, which only the admin role reaches,
 * and each change also goes in the admin history.
 */
export function hiloRoutes(o: { hilo: HiloGame; store: Store; now: () => number }): Record<string, PortalHandler> {
  const { hilo } = o;
  const routes: Record<string, PortalHandler> = {
    "GET /api/casino/hilo": ({ viewer }) => hilo.state(viewer.userId),

    "POST /api/casino/hilo/start": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.start, await readJson(req));
      return hilo.start(viewer.userId, bet, { requestId, ip: client.address });
    },

    "POST /api/casino/hilo/guess": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.guess, await readJson(req));
      return hilo.guess(viewer.userId, input, { requestId, ip: client.address });
    },

    "POST /api/casino/hilo/skip": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.round, await readJson(req));
      return hilo.skip(viewer.userId, input, { requestId, ip: client.address });
    },

    "POST /api/casino/hilo/cashout": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.round, await readJson(req));
      return hilo.cashOut(viewer.userId, input, { requestId, ip: client.address });
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/hilo": () => hilo.admin(),

    "POST /api/admin/casino/hilo/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const [key, value] of Object.entries(input)) {
        if (!(key in HILO_SETTINGS)) throw new HttpError(400, `Unknown Hilo setting: ${key}`);
        const before = hilo.setting(key as HiloSetting);
        hilo.setSetting(viewer.userId, key as HiloSetting, value);
        o.store.logAdmin(viewer.userId, viewer.name, "hilo setting", JSON.stringify({ key, before, value }), o.now());
      }
      return hilo.settings();
    },

    "POST /api/admin/casino/hilo/close": async ({ req, viewer }) => {
      const { roundId } = parse(Bodies.close, await readJson(req));
      const r = hilo.adminClose(viewer.userId, roundId);
      o.store.logAdmin(viewer.userId, viewer.name, "hilo close round", JSON.stringify({ roundId }), o.now());
      return r;
    },
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

import { z } from "zod";
import { CasinoError } from "../casino/casino.ts";
import { MINES_SETTINGS, type MinesGame, type MinesSetting } from "../casino/mines-game.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  start: z.object({ amount: z.int().min(1), mines: z.int(), requestId: z.string().max(64).optional() }),
  reveal: z.object({ roundId: z.int().optional(), tile: z.int(), requestId: z.string().max(64).optional() }),
  cashout: z.object({ roundId: z.int().optional(), requestId: z.string().max(64).optional() }),
  auto: z.object({ amount: z.int().min(1), mines: z.int(), tiles: z.array(z.int()).min(1).max(25), requestId: z.string().max(64).optional() }),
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
 * Mines on the portal. Players' routes under /api/casino/mines; the Control
 * Panel's under /api/admin/casino/mines, which only the admin role reaches,
 * and each change also goes in the admin history.
 */
export function minesRoutes(o: { mines: MinesGame; store: Store; now: () => number }): Record<string, PortalHandler> {
  const { mines } = o;
  const routes: Record<string, PortalHandler> = {
    "GET /api/casino/mines": ({ viewer }) => mines.state(viewer.userId),

    "POST /api/casino/mines/start": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.start, await readJson(req));
      return mines.start(viewer.userId, bet, { requestId, ip: client.address });
    },

    "POST /api/casino/mines/reveal": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.reveal, await readJson(req));
      return mines.reveal(viewer.userId, input, { requestId, ip: client.address });
    },

    "POST /api/casino/mines/cashout": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.cashout, await readJson(req));
      return mines.cashOut(viewer.userId, input, { requestId, ip: client.address });
    },

    "POST /api/casino/mines/auto": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.auto, await readJson(req));
      return mines.auto(viewer.userId, input, { requestId, ip: client.address });
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/mines": () => mines.admin(),

    "POST /api/admin/casino/mines/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const [key, value] of Object.entries(input)) {
        if (!(key in MINES_SETTINGS)) throw new HttpError(400, `Unknown Mines setting: ${key}`);
        mines.setSetting(viewer.userId, key as MinesSetting, value);
        o.store.logAdmin(viewer.userId, viewer.name, "mines setting", JSON.stringify({ key, value }), o.now());
      }
      return mines.settings();
    },

    "POST /api/admin/casino/mines/close": async ({ req, viewer }) => {
      const { roundId } = parse(Bodies.close, await readJson(req));
      const r = mines.adminClose(viewer.userId, roundId);
      o.store.logAdmin(viewer.userId, viewer.name, "mines close round", JSON.stringify({ roundId }), o.now());
      return r;
    },
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

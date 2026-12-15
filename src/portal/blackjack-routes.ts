import { z } from "zod";
import { ACTIONS } from "../casino/blackjack.ts";
import { BLACKJACK_SETTINGS, type BlackjackGame, type BlackjackSetting } from "../casino/blackjack-game.ts";
import { CasinoError } from "../casino/casino.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  start: z.object({ amount: z.int().min(1), requestId: z.string().max(64).optional() }),
  act: z.object({ roundId: z.int().optional(), action: z.enum(ACTIONS), requestId: z.string().max(64).optional() }),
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
 * Blackjack on the portal. Players' routes under /api/casino/blackjack; the Control
 * Panel's under /api/admin/casino/blackjack, which only the admin role reaches,
 * and each change also goes in the admin history.
 */
export function blackjackRoutes(o: { blackjack: BlackjackGame; store: Store; now: () => number }): Record<string, PortalHandler> {
  const { blackjack } = o;
  const routes: Record<string, PortalHandler> = {
    "GET /api/casino/blackjack": ({ viewer }) => blackjack.state(viewer.userId),

    "POST /api/casino/blackjack/start": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.start, await readJson(req));
      return blackjack.start(viewer.userId, bet, { requestId, ip: client.address });
    },

    "POST /api/casino/blackjack/act": async ({ req, viewer, client }) => {
      const { requestId, ...input } = parse(Bodies.act, await readJson(req));
      return blackjack.act(viewer.userId, input, { requestId, ip: client.address });
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/blackjack": () => blackjack.admin(),

    "POST /api/admin/casino/blackjack/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in BLACKJACK_SETTINGS)) throw new HttpError(400, `Unknown Blackjack setting: ${key}`);
      // Checked together and saved together, so a batch like a new min and max bet can't fail halfway.
      blackjack.setSettings(viewer.userId, input as Partial<Record<BlackjackSetting, number | null>>);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "blackjack setting", JSON.stringify({ key, value }), o.now());
      }
      return blackjack.settings();
    },

    "POST /api/admin/casino/blackjack/close": async ({ req, viewer }) => {
      const { roundId } = parse(Bodies.close, await readJson(req));
      const r = blackjack.adminClose(viewer.userId, roundId);
      o.store.logAdmin(viewer.userId, viewer.name, "blackjack close round", JSON.stringify({ roundId }), o.now());
      return r;
    },
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

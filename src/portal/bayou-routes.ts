import { z } from "zod";
import { BAYOU_BET_SYMBOLS, BAYOU_SETTINGS, BayouWheel, bayouMultipliers, bonusWheel, expectedReturn } from "../casino/bayou.ts";
import type { Casino } from "../casino/casino.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  bet: z.object({
    chips: z.partialRecord(z.enum(BAYOU_BET_SYMBOLS), z.int().min(0)),
    requestId: z.string().max(64).optional(),
  }),
  free: z.object({ requestId: z.string().max(64).optional() }),
  settings: z.record(z.string(), z.int().nullable()),
};

const HOUR = 3600_000;

/** What the window animates after a bet or a free spin. */
const spun = (b: { id: number; result: { spins: unknown[] }; multiplierBp: number; payout: number; balanceAfter: number; nonce: number; detail: unknown }) => ({
  id: b.id,
  spins: b.result.spins,
  multiplierBp: b.multiplierBp,
  payout: b.payout,
  bonus: (b.detail as { bonus?: unknown }).bonus ?? null,
  balance: b.balanceAfter,
  nonce: b.nonce,
});

/**
 * Bayou Big Wheel on the portal: the game under /api/casino/bayou (the daily
 * free spin too), and its Control Panel section under /api/admin/casino/bayou.
 * Wired in by casinoRoutes.
 */
export function bayouRoutes(o: { casino: Casino; bayou?: BayouWheel; store: Store; now: () => number }): Record<string, PortalHandler> {
  const bayou = o.bayou ?? new BayouWheel(o.casino);
  return {
    "GET /api/casino/bayou": ({ viewer }) => bayou.info(viewer.userId),

    /** Just the free spin's state, for the lobby's pop-up. */
    "GET /api/casino/bayou/free": ({ viewer }) => bayou.freeSpin(viewer.userId),

    "POST /api/casino/bayou/bet": async ({ req, viewer, client }) => {
      const { requestId, chips } = parse(Bodies.bet, await readJson(req));
      return spun(bayou.play(viewer.userId, { chips }, { requestId, ip: client.address }));
    },

    "POST /api/casino/bayou/free": async ({ req, viewer, client }) => {
      const { requestId } = parse(Bodies.free, await readJson(req));
      const b = bayou.claimFreeSpin(viewer.userId, { requestId, ip: client.address });
      return { ...spun(b), freeSpin: bayou.freeSpin(viewer.userId) };
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/bayou": () => {
      const s = bayou.settings();
      const season = o.casino.season();
      const edge = o.casino.houseEdgeBp();
      return {
        settings: s,
        defaults: Object.fromEntries(Object.entries(BAYOU_SETTINGS).map(([k, v]) => [k, v.default])),
        limits: BAYOU_SETTINGS,
        casinoMaxPayout: o.casino.setting("maxPayout"),
        houseEdgeBp: edge,
        multipliers: bayouMultipliers(edge),
        bonusWheel: bonusWheel(edge),
        returns: Object.fromEntries(BAYOU_BET_SYMBOLS.map((k) => [k, expectedReturn(k, edge)])),
        takings: {
          day: bayou.takings(24 * HOUR),
          week: bayou.takings(7 * 24 * HOUR),
          season: season ? { name: season.name, ...bayou.takings(o.now() - season.startsAt) } : null,
          all: bayou.takings(o.now()),
        },
      };
    },

    "POST /api/admin/casino/bayou/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in BAYOU_SETTINGS)) throw new HttpError(400, `Unknown Bayou Big Wheel setting: ${key}`);
      const settings = bayou.setSettings(viewer.userId, input);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "bayou setting", JSON.stringify({ key, value }), o.now());
      }
      return settings;
    },
  };
}

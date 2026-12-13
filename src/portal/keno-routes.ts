import { z } from "zod";
import type { Casino } from "../casino/casino.ts";
import { Keno, KENO_MAX_PICKS, KENO_RISKS, KENO_SETTINGS, kenoTables } from "../casino/keno.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  bet: z.object({
    amount: z.int().min(1),
    picks: z.array(z.int()).min(1).max(KENO_MAX_PICKS),
    risk: z.enum(KENO_RISKS),
    requestId: z.string().max(64).optional(),
    auto: z.object({ run: z.string().min(1).max(64), index: z.int().min(1) }).optional(),
  }),
  settings: z.record(z.string(), z.int().nullable()),
};

const HOUR = 3600_000;

/**
 * Keno on the portal: the game for players under /api/casino/keno, and its
 * Control Panel section under /api/admin/casino/keno (admin role only, and
 * every change also goes in the admin history). Wired in by casinoRoutes.
 */
export function kenoRoutes(o: { casino: Casino; keno?: Keno; store: Store; now: () => number }): Record<string, PortalHandler> {
  const keno = o.keno ?? new Keno(o.casino);
  return {
    "GET /api/casino/keno": ({ viewer }) => keno.info(viewer.userId),

    "POST /api/casino/keno/bet": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.bet, await readJson(req));
      const b = keno.play(viewer.userId, bet, { requestId, ip: client.address });
      const bonus = (b.detail as { bonus?: unknown }).bonus ?? null;
      return {
        id: b.id,
        drawn: b.result.drawn,
        hits: b.result.hits,
        multiplierBp: b.multiplierBp,
        payout: b.payout,
        bonus,
        balance: b.balanceAfter,
        nonce: b.nonce,
      };
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/keno": () => {
      const s = keno.settings();
      const season = o.casino.season();
      return {
        settings: s,
        defaults: Object.fromEntries(Object.entries(KENO_SETTINGS).map(([k, v]) => [k, v.default])),
        limits: KENO_SETTINGS,
        casinoMaxPayout: o.casino.setting("maxPayout"),
        houseEdgeBp: o.casino.houseEdgeBp(),
        tops: Object.fromEntries(Object.entries(kenoTables(o.casino.houseEdgeBp())).map(([risk, byPicks]) => [risk, Object.values(byPicks).map((t) => Math.max(...t))])),
        takings: {
          day: keno.takings(24 * HOUR),
          week: keno.takings(7 * 24 * HOUR),
          season: season ? { name: season.name, ...keno.takings(o.now() - season.startsAt) } : null,
          all: keno.takings(o.now()),
        },
      };
    },

    "POST /api/admin/casino/keno/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in KENO_SETTINGS)) throw new HttpError(400, `Unknown Keno setting: ${key}`);
      const settings = keno.setSettings(viewer.userId, input);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "keno setting", JSON.stringify({ key, value }), o.now());
      }
      return settings;
    },
  };
}

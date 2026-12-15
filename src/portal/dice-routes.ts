import { z } from "zod";
import type { Casino } from "../casino/casino.ts";
import { Dice, DICE_DIRECTIONS, DICE_OUTCOMES, DICE_SETTINGS, diceMultiplier } from "../casino/dice.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";

const Bodies = {
  bet: z.object({
    amount: z.int().min(1),
    target: z.int().min(0).max(DICE_OUTCOMES - 1),
    direction: z.enum(DICE_DIRECTIONS),
    requestId: z.string().max(64).optional(),
    auto: z.object({ run: z.string().min(1).max(64), index: z.int().min(1) }).optional(),
  }),
  settings: z.record(z.string(), z.int().nullable()),
};

const HOUR = 3600_000;

/**
 * Dice on the portal: the game for players under /api/casino/dice, and its
 * Control Panel section under /api/admin/casino/dice (admin role only, and
 * every change also goes in the admin history). Wired in by casinoRoutes.
 */
export function diceRoutes(o: { casino: Casino; dice?: Dice; store: Store; now: () => number }): Record<string, PortalHandler> {
  const dice = o.dice ?? new Dice(o.casino);
  return {
    "GET /api/casino/dice": ({ viewer }) => dice.info(viewer.userId),

    "POST /api/casino/dice/bet": async ({ req, viewer, client }) => {
      const { requestId, ...bet } = parse(Bodies.bet, await readJson(req));
      const b = dice.play(viewer.userId, bet, { requestId, ip: client.address });
      const bonus = (b.detail as { bonus?: unknown }).bonus ?? null;
      return {
        id: b.id,
        roll: b.result.roll,
        won: b.result.won,
        target: bet.target,
        direction: bet.direction,
        chance: b.result.chance,
        winMultiplierBp: b.result.winMultiplierBp,
        multiplierBp: b.multiplierBp,
        payout: b.payout,
        bonus,
        balance: b.balanceAfter,
        nonce: b.nonce,
      };
    },

    // ---- Control Panel ----

    "GET /api/admin/casino/dice": () => {
      const s = dice.settings();
      const season = o.casino.season();
      return {
        settings: s,
        defaults: Object.fromEntries(Object.entries(DICE_SETTINGS).map(([k, v]) => [k, v.default])),
        limits: DICE_SETTINGS,
        casinoMaxPayout: o.casino.setting("maxPayout"),
        houseEdgeBp: o.casino.houseEdgeBp(),
        maxChance: dice.maxChance(s),
        topMultiplierBp: diceMultiplier(s.diceMinChance, o.casino.houseEdgeBp()),
        takings: {
          day: dice.takings(24 * HOUR),
          week: dice.takings(7 * 24 * HOUR),
          season: season ? { name: season.name, ...dice.takings(o.now() - season.startsAt) } : null,
          all: dice.takings(o.now()),
        },
      };
    },

    "POST /api/admin/casino/dice/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in DICE_SETTINGS)) throw new HttpError(400, `Unknown Dice setting: ${key}`);
      const settings = dice.setSettings(viewer.userId, input);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "dice setting", JSON.stringify({ key, value }), o.now());
      }
      return settings;
    },
  };
}

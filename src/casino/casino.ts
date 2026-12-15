import { randomInt, randomUUID } from "node:crypto";
import type { Log } from "../core/log.ts";
import { hashSeed, newClientSeed, newServerSeed } from "./fair.ts";
import { BP, drop, MAX_ROWS, MIN_ROWS, payoutTable, RISKS, type Risk } from "./plinkko.ts";
import { type Bet, type CasinoStore, InsufficientFunds, type Player, type Season } from "./store.ts";

export const DEFAULT_HOUSE_EDGE_BP = 100; // 1 %
export const MAX_HOUSE_EDGE_BP = 1000;
const CLIENT_SEED_MAX = 64;
/** Per player, to stop scripts and double-clicks from flooding the books. */
const BETS_PER_SECOND = 10;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** Seen in the casino this recently = online. */
const ONLINE_MS = 5 * 60_000;
/** One visit per player per this long, so refreshing doesn't count. */
const VISIT_GAP_MS = 30 * 60_000;

/** The daily punch card, as on the Discord casino bot: one punch per 24 hours, and the card restarts after 25. */
export const PUNCH_GAP_MS = 24 * HOUR_MS;
export const PUNCH_RESET_MS = 25 * HOUR_MS;
export const CARD_DAYS = 7;
/** Season-end reminders: 7 days, 24 hours and 12 hours before the end. */
export const DEFAULT_REMINDER_HOURS = [7 * 24, 24, 12];

/** Settings admins change in the Control Panel, with their defaults. */
export const CASINO_SETTINGS = {
  houseEdgeBp: { default: DEFAULT_HOUSE_EDGE_BP, min: 0, max: MAX_HOUSE_EDGE_BP },
  /** Largest payout one bet may pay (any game), bonuses included. 0 = no limit (off). */
  maxPayout: { default: 0, min: 0, max: 1e12 },
  /** Chips each player starts the season with (and new players get when they join mid-season). */
  startingCredits: { default: 20_000, min: 0, max: 1e12 },
  /** The daily punch card: chips for each day of the card. */
  punchDay1: { default: 2_000, min: 0, max: 1e9 },
  punchDay2: { default: 4_000, min: 0, max: 1e9 },
  punchDay3: { default: 6_000, min: 0, max: 1e9 },
  punchDay4: { default: 8_000, min: 0, max: 1e9 },
  punchDay5: { default: 10_000, min: 0, max: 1e9 },
  punchDay6: { default: 12_000, min: 0, max: 1e9 },
  punchDay7: { default: 14_000, min: 0, max: 1e9 },
  /** The surprise bonus: its chance (in basis points: 2500 = 1 in 4) and its range. */
  punchSurpriseChanceBp: { default: 2_500, min: 0, max: BP },
  punchSurpriseMin: { default: 100, min: 0, max: 1e9 },
  punchSurpriseMax: { default: 3_000, min: 0, max: 1e9 },
  /** Finishing all 7 days: a bonus on every win (1500 = +15 %), for this many hours. */
  fullCardBonusBp: { default: 1_500, min: 0, max: BP },
  fullCardHours: { default: 24, min: 1, max: 24 * 7 },
  /** Extra chips per punch for Server Boosters, and XP per punch (boosters get double). */
  boosterBonus: { default: 1_000, min: 0, max: 1e9 },
  punchXp: { default: 100, min: 0, max: 1e6 },
  /** VIP levels: the XP each needs (Bronze is everyone), and each level's bonus on winnings (100 = +1 %). */
  vipSilverXp: { default: 1_000, min: 1, max: 1e9 },
  vipGoldXp: { default: 3_000, min: 1, max: 1e9 },
  vipPlatinumXp: { default: 7_500, min: 1, max: 1e9 },
  vipBronzeBonusBp: { default: 0, min: 0, max: 5_000 },
  vipSilverBonusBp: { default: 100, min: 0, max: 5_000 },
  vipGoldBonusBp: { default: 200, min: 0, max: 5_000 },
  vipPlatinumBonusBp: { default: 300, min: 0, max: 5_000 },
} as const;
export type CasinoSetting = keyof typeof CASINO_SETTINGS;
type Settings = Record<CasinoSetting, number>;

export const VIP_NAMES = ["Bronze", "Silver", "Gold", "Platinum"] as const;
export interface VipLevel {
  name: string;
  xp: number;
  bonusBp: number;
}

/** The VIP levels from the settings, lowest first. */
export function vipLevels(s: Settings): VipLevel[] {
  return [
    { name: "Bronze", xp: 0, bonusBp: s.vipBronzeBonusBp },
    { name: "Silver", xp: s.vipSilverXp, bonusBp: s.vipSilverBonusBp },
    { name: "Gold", xp: s.vipGoldXp, bonusBp: s.vipGoldBonusBp },
    { name: "Platinum", xp: s.vipPlatinumXp, bonusBp: s.vipPlatinumBonusBp },
  ];
}

export function vipLevel(xp: number, levels: VipLevel[]) {
  let i = 0;
  while (i + 1 < levels.length && xp >= levels[i + 1]!.xp) i++;
  const next = levels[i + 1];
  return { level: levels[i]!.name, bonusBp: levels[i]!.bonusBp, xp, next: next ? { name: next.name, xp: next.xp, bonusBp: next.bonusBp } : null };
}

/** Casino looks. Add a theme here and in casino.css (`.pc-theme-<id>`). */
export const THEMES = { classic: "Classic", christmas: "Christmas" } as const;
export type Theme = keyof typeof THEMES;

/** Bonus on a win: a share of the profit (payout - bet), never of the stake. */
export const bonusOn = (profit: number, bp: number) => (profit > 0 && bp > 0 ? Math.floor((profit * bp) / BP) : 0);

export interface CasinoPlayer {
  userId: string;
  name: string;
  avatar: string | null;
  nitro: boolean;
  booster: boolean;
}

/**
 * The casino's rules around the games: balances, seeds, limits, and a full
 * record of everything that happens. Every action writes an event to the
 * database (for monitoring tools to collect later, in order, by ID) and a
 * structured log line with the same fields.
 */
export class Casino {
  readonly #store: CasinoStore;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #recent = new Map<string, number[]>();
  readonly #visits = new Map<string, number>();
  readonly #seedGuards: ((userId: string) => string | null)[] = [];
  readonly #seasonEndHooks: ((at: number) => void)[] = [];

  /** Draws a whole number from min up to (not including) max. Server-side and from crypto; replaceable in tests. */
  readonly #random: (min: number, max: number) => number;

  constructor(o: { store: CasinoStore; log: Log; now?: () => number; random?: (min: number, max: number) => number }) {
    this.#store = o.store;
    this.#log = o.log.child({ component: "casino" });
    this.#now = o.now ?? Date.now;
    this.#random = o.random ?? randomInt;
    // The first run has a season to play in: the test season, until an admin creates a real one.
    if (this.#store.seasons().length === 0) {
      const t = this.#now();
      const s = this.#store.addSeason({ name: "Test Season", state: "active", startsAt: t, endsAt: Date.UTC(new Date(t).getUTCFullYear(), 11, 31, 23, 59, 59), startingCredits: this.setting("startingCredits"), createdBy: null });
      this.#store.tx(() => this.#store.resetPlayers(s.id));
      this.#event("season.start", null, { seasonId: s.id, name: s.name, endsAt: s.endsAt, startingCredits: s.startingCredits, by: "system" });
    }
  }

  setting(key: CasinoSetting): number {
    const v = this.#store.setting(key);
    return typeof v === "number" ? v : CASINO_SETTINGS[key].default;
  }

  settings(): Settings {
    return Object.fromEntries(Object.keys(CASINO_SETTINGS).map((k) => [k, this.setting(k as CasinoSetting)])) as Settings;
  }

  /** Changes a setting. `null` goes back to the default. */
  setSetting(adminId: string, key: CasinoSetting, value: number | null): void {
    this.setSettings(adminId, { [key]: value } as Partial<Record<CasinoSetting, number | null>>);
  }

  /**
   * Changes several settings at once, all or none, so related ones (like the VIP
   * thresholds) can move together. `null` goes back to the default.
   */
  setSettings(adminId: string, changes: Partial<Record<CasinoSetting, number | null>>): Settings {
    const before = this.settings();
    const next = { ...before };
    for (const [key, value] of Object.entries(changes)) {
      const spec = CASINO_SETTINGS[key as CasinoSetting];
      if (!spec) throw new CasinoError(400, `Unknown setting: ${key}`);
      const v = value ?? spec.default;
      if (!Number.isSafeInteger(v) || v < spec.min || v > spec.max) throw new CasinoError(400, `${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      next[key as CasinoSetting] = v;
    }
    if (!(next.vipSilverXp < next.vipGoldXp && next.vipGoldXp < next.vipPlatinumXp)) {
      throw new CasinoError(400, "VIP levels need more XP each: Silver < Gold < Platinum.");
    }
    if (next.punchSurpriseMin > next.punchSurpriseMax) throw new CasinoError(400, "The surprise bonus's lowest amount can't be above its highest.");
    for (const key of Object.keys(changes) as CasinoSetting[]) {
      if (before[key] === next[key]) continue;
      this.#store.setSetting(key, next[key]);
      this.#event(`settings.${key}`, adminId, { key, before: before[key], after: next[key] });
    }
    return next;
  }

  vipLevels(): VipLevel[] {
    return vipLevels(this.settings());
  }

  // ---- theme ----

  theme(): Theme {
    const t = this.#store.setting("theme");
    return typeof t === "string" && t in THEMES ? (t as Theme) : "classic";
  }

  setTheme(adminId: string, theme: string): void {
    if (!(theme in THEMES)) throw new CasinoError(400, `Pick a theme: ${Object.keys(THEMES).join(", ")}.`);
    const before = this.theme();
    this.#store.setSetting("theme", theme);
    this.#event("theme.change", adminId, { before, after: theme });
  }

  // ---- seasons ----
  //
  // Admins create a season with a start and an end. It starts at its start time
  // (or straight away), and starting is the season reset: everyone's chips go to
  // the season's starting chips, and punch cards and full-card bonuses are
  // cleared. XP, and so VIP levels, carry over. At its end time it ends by
  // itself: final standings, the winner, and play pauses until the next starts.

  season(): Season | null {
    this.tick();
    return this.#store.activeSeason() ?? null;
  }

  /** The current and next seasons, past ones with their winners (newest first), and the reminders. */
  seasons() {
    this.tick();
    const all = this.#store.seasons();
    return {
      current: all.find((s) => s.state === "active") ?? null,
      next: all.find((s) => s.state === "scheduled") ?? null,
      past: all.filter((s) => s.state === "ended"),
      reminderHours: this.reminderHours(),
      now: this.#now(),
    };
  }

  standings(seasonId: number, limit = 100) {
    const season = this.#store.season(seasonId);
    if (!season || season.state !== "ended") throw new CasinoError(404, "No finished season with that number.");
    return { season, standings: this.#store.standings(seasonId, limit) };
  }

  /**
   * Starts and ends seasons on time. Runs before anything that depends on the
   * season, and on a timer, so a season ends at its end time even when no one is playing.
   */
  tick(): void {
    const t = this.#now();
    const active = this.#store.activeSeason();
    if (active && t >= active.endsAt) this.#finish(active, active.endsAt, null, "time");
    const next = this.#store.scheduledSeason();
    if (next && !this.#store.activeSeason() && t >= next.startsAt) this.#begin(next, t, null);
  }

  /**
   * Creates a season. With no start time (or one in the past) it starts now,
   * which resets everyone; otherwise it waits for its start time and resets then.
   * A new season can't overlap the current one, and there's at most one waiting.
   */
  createSeason(adminId: string, input: { name: string; startsAt?: number | null; endsAt: number; startingCredits?: number }): Season {
    this.tick();
    const t = this.#now();
    const v = this.#validSeason(input, t);
    const active = this.#store.activeSeason();
    if (this.#store.scheduledSeason()) throw new CasinoError(409, "A season is already waiting to start. Change or cancel it instead.");
    const now = v.startsAt <= t;
    if (now && active) throw new CasinoError(409, `${active.name} is still running. Stop it first, or start the new season after it ends.`);
    if (active && v.startsAt < active.endsAt) throw new CasinoError(400, `It must start after ${active.name} ends.`);
    const season = this.#store.addSeason({ name: v.name, state: "scheduled", startsAt: now ? t : v.startsAt, endsAt: v.endsAt, startingCredits: v.startingCredits, createdBy: adminId });
    this.#event("season.create", adminId, { seasonId: season.id, name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, startingCredits: season.startingCredits });
    if (now) this.#begin(season, t, adminId);
    return this.#store.season(season.id)!;
  }

  /** Changes the name and times of the waiting season, or the name and end of the current one. */
  editSeason(adminId: string, id: number, input: { name: string; startsAt?: number | null; endsAt: number; startingCredits?: number }): Season {
    this.tick();
    const t = this.#now();
    const s = this.#store.season(id);
    if (!s || s.state === "ended") throw new CasinoError(404, "That season has ended or doesn't exist.");
    const v = this.#validSeason({ ...input, startsAt: s.state === "active" ? s.startsAt : input.startsAt }, t, s.state === "active");
    if (s.state === "scheduled") {
      // Starting runs the reset, so it's never a side effect of an edit.
      if (v.startsAt <= t) throw new CasinoError(400, "Pick a start time in the future, or use Start now.");
      const active = this.#store.activeSeason();
      if (active && v.startsAt < active.endsAt) throw new CasinoError(400, `It must start after ${active.name} ends.`);
    }
    const next = { name: v.name, startsAt: s.state === "active" ? s.startsAt : v.startsAt, endsAt: v.endsAt, startingCredits: s.state === "active" ? s.startingCredits : v.startingCredits };
    this.#store.editSeason(id, next);
    this.#event("season.edit", adminId, { seasonId: id, before: { name: s.name, startsAt: s.startsAt, endsAt: s.endsAt, startingCredits: s.startingCredits }, after: next });
    this.tick();
    return this.#store.season(id)!;
  }

  /** Starts the waiting season now, with its reset. */
  startNow(adminId: string): Season {
    this.tick();
    const next = this.#store.scheduledSeason();
    if (!next) throw new CasinoError(404, "No season is waiting to start.");
    const active = this.#store.activeSeason();
    if (active) throw new CasinoError(409, `${active.name} is still running. Stop it first.`);
    if (next.endsAt <= this.#now()) throw new CasinoError(400, "Its end time has already passed. Change it first.");
    this.#begin(next, this.#now(), adminId);
    return this.#store.season(next.id)!;
  }

  cancelScheduled(adminId: string): void {
    const next = this.#store.scheduledSeason();
    if (!next) throw new CasinoError(404, "No season is waiting to start.");
    this.#store.deleteScheduledSeason(next.id);
    this.#event("season.cancel", adminId, { seasonId: next.id, name: next.name, startsAt: next.startsAt, endsAt: next.endsAt });
  }

  /** Stops the current season early: final standings are kept, and whoever holds the most chips wins. */
  endSeason(adminId: string) {
    this.tick();
    const active = this.#store.activeSeason();
    if (!active) throw new CasinoError(409, "No season is running.");
    return this.#finish(active, this.#now(), adminId, "admin");
  }

  #validSeason(input: { name: string; startsAt?: number | null; endsAt: number; startingCredits?: number }, t: number, running = false) {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 60) throw new CasinoError(400, "Give the season a name of 1-60 characters.");
    const startsAt = input.startsAt ?? t;
    if (!Number.isSafeInteger(startsAt)) throw new CasinoError(400, "Pick a start time.");
    if (!Number.isSafeInteger(input.endsAt) || input.endsAt <= Math.max(startsAt, t)) {
      throw new CasinoError(400, running ? "The end must be in the future." : "The end must be after the start, and in the future.");
    }
    const startingCredits = input.startingCredits ?? this.setting("startingCredits");
    const spec = CASINO_SETTINGS.startingCredits;
    if (!Number.isSafeInteger(startingCredits) || startingCredits < spec.min || startingCredits > spec.max) throw new CasinoError(400, "Starting chips must be a whole number, 0 or more.");
    return { name, startsAt, endsAt: input.endsAt, startingCredits };
  }

  /** The season reset, then the season is on. */
  #begin(season: Season, t: number, by: string | null): void {
    const start = season.startingCredits;
    const { reset, cleared } = this.#store.tx(() => {
      let reset = 0;
      let cleared = 0;
      for (const a of this.#store.accounts()) {
        const target = a.isPlayer ? start : 0;
        if (a.balance !== target) {
          this.#store.move(a.userId, target - a.balance, "season", `season:${season.id}`, t);
          reset++;
        }
        cleared += a.balance;
      }
      this.#store.resetPlayers(season.id);
      this.#store.beginSeason(season.id, t, by);
      return { reset, cleared };
    });
    if (this.setting("startingCredits") !== start) this.#store.setSetting("startingCredits", start);
    this.#event("season.start", by, { seasonId: season.id, name: season.name, startedAt: t, endsAt: season.endsAt, startingCredits: start, accountsReset: reset, chipsCleared: cleared, by: by ?? "schedule" });
  }

  #finish(active: Season, at: number, by: string | null, reason: "time" | "admin") {
    // Games with rounds in play (Mines) settle them first, so the standings count those chips.
    for (const fn of this.#seasonEndHooks) fn(at);
    const standings = this.#store.tx(() => this.#store.endSeason(active.id, at, by, reason));
    const season = this.#store.season(active.id)!;
    this.#event("season.end", by, {
      seasonId: season.id,
      name: season.name,
      startedAt: season.startsAt,
      endedAt: at,
      reason,
      players: standings.length,
      winner: season.winnerId ? { userId: season.winnerId, name: season.winnerName, balance: season.winnerBalance } : null,
      // A tie for the most chips shares the win: every one of them is a winner.
      winners: season.winners.map((w) => ({ ...w, balance: season.winnerBalance })),
      tied: season.winners.length > 1,
      top: standings.slice(0, 10),
    });
    return { season, standings: standings.slice(0, 100) };
  }

  #requireSeason(): Season {
    this.tick();
    const s = this.#store.activeSeason();
    if (!s) throw new CasinoError(409, "This season is over. The next one starts soon!");
    return s;
  }

  // ---- season-end reminders ----

  /** Hours before the end of a season when players are warned, largest first. */
  reminderHours(): number[] {
    const v = this.#store.setting("seasonReminderHours");
    return Array.isArray(v) && v.every((h) => Number.isInteger(h)) ? (v as number[]) : DEFAULT_REMINDER_HOURS;
  }

  /** `null` goes back to the defaults (7 days, 24 hours, 12 hours). */
  setReminderHours(adminId: string, hours: number[] | null): number[] {
    const next = hours === null ? DEFAULT_REMINDER_HOURS : [...new Set(hours)].sort((a, b) => b - a);
    if (next.length > 10 || !next.every((h) => Number.isInteger(h) && h >= 1 && h <= 24 * 366)) {
      throw new CasinoError(400, "Reminders are up to 10 whole numbers of hours, from 1 to 8784.");
    }
    const before = this.reminderHours();
    this.#store.setSetting("seasonReminderHours", next);
    this.#event("settings.seasonReminderHours", adminId, { key: "seasonReminderHours", before, after: next });
    return next;
  }

  /** The banner to show: the nearest reminder reached, or null. Doesn't count as shown. */
  #reminder(season: Season | undefined, t: number) {
    if (!season) return null;
    const left = season.endsAt - t;
    const reached = this.reminderHours().filter((h) => left <= h * HOUR_MS);
    if (left <= 0 || reached.length === 0) return null;
    return { hours: Math.min(...reached), endsAt: season.endsAt, name: season.name };
  }

  /**
   * The desktop asks for this every few minutes. When a reminder is reached
   * that the player hasn't been shown, it's returned (once) and logged. Reaching
   * several at once (say, coming back with 10 hours left) shows only the nearest.
   */
  seasonNotice(userId: string) {
    this.tick();
    const t = this.#now();
    const season = this.#store.activeSeason();
    const banner = this.#reminder(season, t);
    if (!banner || !season || !this.#store.player(userId)) return { banner, notice: null };
    const sent = new Set(this.#store.noticesSent(season.id, userId));
    const reached = this.reminderHours().filter((h) => season.endsAt - t <= h * HOUR_MS && !sent.has(h));
    if (reached.length === 0) return { banner, notice: null };
    for (const h of reached) this.#store.addNotice(season.id, userId, h, t);
    this.#event("season.reminder", userId, { seasonId: season.id, hours: banner.hours, covers: reached, endsAt: season.endsAt, leftMs: season.endsAt - t });
    return { banner, notice: { hours: banner.hours, endsAt: season.endsAt, name: season.name } };
  }

  houseEdgeBp(): number {
    return this.setting("houseEdgeBp");
  }

  setHouseEdge(adminId: string, bp: number): void {
    if (!Number.isInteger(bp) || bp < 0 || bp > MAX_HOUSE_EDGE_BP) throw new CasinoError(400, `The house edge must be 0-${MAX_HOUSE_EDGE_BP / 100} %.`);
    this.setSetting(adminId, "houseEdgeBp", bp);
  }

  // ---- players ----

  /**
   * Someone opened the casino. New players get the season's starting credits.
   * Name, picture and perks are refreshed from Discord every time.
   */
  enter(p: CasinoPlayer, context: { ip?: string } = {}): void {
    this.tick();
    const t = this.#now();
    const season = this.#store.activeSeason();
    const start = season ? season.startingCredits : 0;
    const isNew = this.#store.tx(() => {
      const isNew = this.#store.upsertPlayer(p, t, season?.id ?? null);
      if (isNew && start > 0) this.#store.move(p.userId, start, "season", `season:${season!.id}`, t);
      return isNew;
    });
    if (isNew) this.#event("player.join", p.userId, { name: p.name, seasonId: season?.id ?? null, startingCredits: start, nitro: p.nitro, booster: p.booster, ip: context.ip });
    const last = this.#visits.get(p.userId) ?? -Infinity;
    if (t - last > VISIT_GAP_MS) {
      this.#visits.set(p.userId, t);
      const total = this.#store.bump("visits");
      this.#event("site.visit", p.userId, { total, ip: context.ip });
    }
  }

  /** What the lobby shows the player. */
  lobby(userId: string) {
    this.tick();
    const t = this.#now();
    const p = this.#store.player(userId);
    const s = this.settings();
    const levels = vipLevels(s);
    const season = this.#store.activeSeason();
    const next = this.#store.scheduledSeason();
    const last = this.#store.seasons().find((x) => x.state === "ended");
    // "Today" never reaches back into the last season.
    const since = Math.max(t - DAY_MS, season?.startsAt ?? last?.startsAt ?? 0);
    const stats = this.#store.dayStats(userId, since);
    const online = this.#store.online(t - ONLINE_MS);
    const top = this.#store.topWins(since, 5);
    return {
      me: p && {
        name: p.name,
        avatar: p.avatar,
        nitro: p.nitro,
        booster: p.booster,
        balance: this.#store.balance(userId),
        vip: vipLevel(p.xp, levels),
        daily: this.#daily(p, t, s),
        dropsToday: stats.drops,
        bestTodayBp: stats.bestBp,
        /** For the lobby's Featured Game, which starts on a game the player hasn't tried. */
        gamesPlayed: this.#store.gamesPlayed(userId),
      },
      vipLevels: levels,
      season: season ? { name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, startingCredits: season.startingCredits } : null,
      nextSeason: next ? { name: next.name, startsAt: next.startsAt, endsAt: next.endsAt, startingCredits: next.startingCredits } : null,
      lastSeason: last ? { id: last.id, name: last.name, endedAt: last.endedAt, winnerName: last.winnerName, winnerBalance: last.winnerBalance, winners: last.winners } : null,
      reminder: this.#reminder(season, t),
      reminderHours: this.reminderHours(),
      richest: this.#store.richest(20),
      topWins: top,
      online: { count: online.length, names: online.slice(0, 5).map((o) => o.name) },
      visits: this.#store.counter("visits"),
      theme: this.theme(),
    };
  }

  /** The punch card as the player sees it, like the bot's /dailytimer. */
  #daily(p: Player, t: number, s: Settings) {
    const alive = p.punchAt !== null && t - p.punchAt <= PUNCH_RESET_MS;
    const nextDay = !alive || p.streak >= CARD_DAYS ? 1 : p.streak + 1;
    const rewards = Array.from({ length: CARD_DAYS }, (_, i) => s[`punchDay${i + 1}` as CasinoSetting]);
    return {
      /** Squares punched on the current card. */
      day: alive ? p.streak : 0,
      nextDay,
      nextReward: rewards[nextDay - 1]!,
      ready: p.punchAt === null || t - p.punchAt >= PUNCH_GAP_MS,
      readyAt: p.punchAt === null ? t : p.punchAt + PUNCH_GAP_MS,
      /** Punch before this to keep the card going (null when there's nothing to keep). */
      keepBy: alive && p.streak < CARD_DAYS ? p.punchAt! + PUNCH_RESET_MS : null,
      rewards,
      surprise: { chanceBp: s.punchSurpriseChanceBp, min: s.punchSurpriseMin, max: s.punchSurpriseMax },
      boosterBonus: p.booster ? s.boosterBonus : 0,
      xp: s.punchXp * (p.booster ? 2 : 1),
      fullCard: { bonusBp: s.fullCardBonusBp, hours: s.fullCardHours, until: p.bonusUntil !== null && p.bonusUntil > t ? p.bonusUntil : null },
      now: t,
    };
  }

  /** The bonus a player's next win gets, for the game windows. */
  winBonus(userId: string) {
    const t = this.#now();
    const s = this.settings();
    const p = this.#store.player(userId);
    const vip = vipLevel(p?.xp ?? 0, vipLevels(s));
    const fullCard = p?.bonusUntil != null && p.bonusUntil > t;
    return { vip: vip.level, vipBp: vip.bonusBp, fullCardBp: fullCard ? s.fullCardBonusBp : 0, fullCardUntil: fullCard ? p!.bonusUntil : null };
  }

  /** The bot's /dailytimer: when the next punch is ready and whether the full-card bonus is on. */
  dailyTimer(userId: string) {
    const p = this.#store.player(userId);
    if (!p) throw new CasinoError(404, "Open the casino first.");
    return this.#daily(p, this.#now(), this.settings());
  }

  /**
   * The bot's /daily: punch the card once per 24 hours. Each day in a row pays
   * more; more than 25 hours between punches starts the card over; a 1-in-4
   * surprise bonus; and finishing day 7 gives a bonus on every win for 24 hours.
   * Server Boosters also get the booster bonus and double XP.
   */
  punch(userId: string) {
    const t = this.#now();
    const s = this.settings();
    const season = this.#requireSeason();
    const result = this.#store.tx(() => {
      const p = this.#store.player(userId);
      if (!p) throw new CasinoError(404, "Open the casino first.");
      const card = this.#daily(p, t, s);
      if (!card.ready) throw new CasinoError(409, `Your next punch is ready in ${until(card.readyAt - t)}.`);
      const day = card.nextDay;
      const reward = card.rewards[day - 1]!;
      // The surprise bonus: drawn here, on the server, from crypto randomness.
      const roll = this.#random(0, BP);
      const hit = roll < s.punchSurpriseChanceBp;
      const surprise = hit ? this.#random(s.punchSurpriseMin, s.punchSurpriseMax + 1) : 0;
      const boosterBonus = p.booster ? s.boosterBonus : 0;
      const xp = s.punchXp * (p.booster ? 2 : 1);
      const fullCardUntil = day === CARD_DAYS ? t + s.fullCardHours * HOUR_MS : null;
      const total = reward + surprise + boosterBonus;
      this.#store.punch(userId, t, day, xp, fullCardUntil);
      const balance = total > 0 ? this.#store.move(userId, total, "daily", `daily:day${day}`, t) : this.#store.balance(userId);
      return {
        day,
        reward,
        surprise,
        surpriseRoll: { roll, chanceBp: s.punchSurpriseChanceBp, hit },
        boosterBonus,
        total,
        xp,
        restarted: day === 1 && p.punchAt !== null && t - p.punchAt > PUNCH_RESET_MS && p.streak < CARD_DAYS,
        fullCardUntil,
        fullCardBonusBp: fullCardUntil ? s.fullCardBonusBp : 0,
        balance,
      };
    });
    this.#event("daily.punch", userId, { seasonId: season.id, ...result });
    if (result.fullCardUntil) this.#event("daily.fullcard", userId, { bonusBp: result.fullCardBonusBp, until: result.fullCardUntil });
    return { ...result, daily: this.dailyTimer(userId) };
  }

  /** A player's bets, newest first, each with its seeds: the server seed only once it's revealed. */
  bets(userId: string, limit: number, before?: number) {
    const seeds = new Map<number, { serverHash: string; clientSeed: string; serverSeed: string | null }>();
    // Only this season's bets (or the last one's, between seasons).
    const season = this.#store.activeSeason() ?? this.#store.seasons().find((s) => s.state === "ended");
    return this.#store.bets(userId, limit, before, season?.startsAt ?? 0).map((b) => {
      let seed = seeds.get(b.seedId);
      if (!seed) {
        const s = this.#store.seed(b.seedId)!;
        seed = { serverHash: s.serverHash, clientSeed: s.clientSeed, serverSeed: s.revealedAt === null ? null : s.serverSeed };
        seeds.set(b.seedId, seed);
      }
      return { ...b, ...seed };
    });
  }

  /** Every player and balance, for the Control Panel. */
  players(): (Player & { balance: number; vip: string })[] {
    const levels = this.vipLevels();
    return this.#store.players().map((p) => ({ ...p, vip: vipLevel(p.xp, levels).level }));
  }

  /** Wagered, paid (bonuses too) and the real edge, for the Control Panel. */
  takings(sinceMs: number) {
    return this.#store.takings(this.#now() - sinceMs).map((r) => ({ ...r, edge: r.wagered ? 1 - (r.paid + r.bonus) / r.wagered : 0 }));
  }

  events(afterId: number, limit: number) {
    return this.#store.events(afterId, limit);
  }

  books() {
    return this.#store.books();
  }

  /** Test credits, from an admin, until the January cutover to the real economy. */
  grant(adminId: string, userId: string, amount: number, reason: string): number {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new CasinoError(400, "Give a whole number of credits.");
    const t = this.#now();
    try {
      const balance = this.#store.tx(() => this.#store.move(userId, amount, amount > 0 ? "grant" : "adjust", `admin:${adminId}`, t));
      this.#event("wallet.grant", userId, { adminId, amount, reason, balance });
      return balance;
    } catch (error) {
      if (error instanceof InsufficientFunds) throw new CasinoError(409, "That would take them below zero.");
      throw error;
    }
  }

  balance(userId: string): number {
    return this.#store.balance(userId);
  }

  /** The player's current seeds. The server seed is shown only as its hash until rotated. */
  seeds(userId: string) {
    const s = this.#activeSeed(userId);
    return { serverHash: s.serverHash, clientSeed: s.clientSeed, nonce: s.nonce };
  }

  /** Games with a round in play (Mines) refuse to let its seed be revealed until it ends: return why, or null. */
  guardSeed(fn: (userId: string) => string | null): void {
    this.#seedGuards.push(fn);
  }

  /** Runs just before a season ends, with its end time (Mines settles open rounds). */
  onSeasonEnd(fn: (at: number) => void): void {
    this.#seasonEndHooks.push(fn);
  }

  /** Reveals the old server seed, so its bets can be checked, and starts a new one. */
  rotateSeed(userId: string, clientSeed?: string) {
    for (const guard of this.#seedGuards) {
      const why = guard(userId);
      if (why) throw new CasinoError(409, why);
    }
    const next = clientSeed?.trim() || newClientSeed();
    if (next.length > CLIENT_SEED_MAX || !/^[\x21-\x7e]+$/.test(next)) {
      throw new CasinoError(400, `Client seeds are 1-${CLIENT_SEED_MAX} letters, digits or symbols, without spaces.`);
    }
    const t = this.#now();
    const { old, fresh } = this.#store.tx(() => {
      const old = this.#store.activeSeed(userId);
      if (old) this.#store.revealSeed(old.id, t);
      const server = newServerSeed();
      return { old, fresh: this.#store.addSeed(userId, server, hashSeed(server), next, t) };
    });
    this.#event("seed.rotate", userId, {
      revealed: old ? { seedId: old.id, serverSeed: old.serverSeed, serverHash: old.serverHash, clientSeed: old.clientSeed, bets: old.nonce } : null,
      next: { seedId: fresh.id, serverHash: fresh.serverHash, clientSeed: fresh.clientSeed },
    });
    return {
      revealed: old ? { serverSeed: old.serverSeed, serverHash: old.serverHash, clientSeed: old.clientSeed, bets: old.nonce } : null,
      serverHash: fresh.serverHash,
      clientSeed: fresh.clientSeed,
      nonce: 0,
    };
  }

  /** One Plinkko drop. Takes the bet and pays out in one transaction. */
  playPlinkko(userId: string, input: { amount: number; rows: number; risk: Risk }, context: { requestId?: string; ip?: string } = {}): Bet & { path: number[]; slot: number } {
    const requestId = context.requestId ?? randomUUID();
    const t = this.#now();
    const reject = (status: number, message: string, reason: string): never => {
      this.#event("bet.rejected", userId, { game: "plinkko", requestId, reason, ...input, ip: context.ip });
      throw new CasinoError(status, message);
    };
    if (!Number.isSafeInteger(input.amount) || input.amount < 1) reject(400, "Bet a whole number of credits, 1 or more.", "amount");
    if (!Number.isInteger(input.rows) || input.rows < MIN_ROWS || input.rows > MAX_ROWS) reject(400, `Pick ${MIN_ROWS}-${MAX_ROWS} rows.`, "rows");
    if (!RISKS.includes(input.risk)) reject(400, "Pick low, medium or high risk.", "risk");
    this.tick();
    if (!this.#store.activeSeason()) reject(409, "This season is over. The next one starts soon!", "season");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many drops at once.", "rate");

    const s = this.settings();
    const edge = s.houseEdgeBp;
    this.#activeSeed(userId);
    try {
      const result = this.#store.tx(() => {
        const seed = this.#store.activeSeed(userId)!;
        const before = this.#store.balance(userId);
        this.#store.move(userId, -input.amount, "bet", `plinkko:${requestId}`, t);
        const nonce = this.#store.takeNonce(seed.id);
        const d = drop({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce }, input, edge);
        const cap = s.maxPayout;
        const capped = cap > 0 && d.payout > cap;
        if (capped) d.payout = cap;
        let after = d.payout > 0 ? this.#store.move(userId, d.payout, "payout", `plinkko:${requestId}`, t) : before - input.amount;
        // Bonuses on a win are paid on top, as their own ledger line, so the drop itself still verifies.
        const p = this.#store.player(userId);
        const vip = vipLevel(p?.xp ?? 0, vipLevels(s));
        const fullCardBp = p?.bonusUntil != null && p.bonusUntil > t ? s.fullCardBonusBp : 0;
        let bonus = bonusOn(d.payout - input.amount, vip.bonusBp + fullCardBp);
        if (cap > 0) bonus = Math.min(bonus, Math.max(0, cap - d.payout));
        const bonusDetail = bonus > 0 ? { amount: bonus, vip: vip.level, vipBp: vip.bonusBp, fullCardBp } : null;
        if (bonus > 0) after = this.#store.move(userId, bonus, "bonus", `plinkko:${requestId}`, t);
        const bet = this.#store.addBet({
          userId,
          game: "plinkko",
          amount: input.amount,
          payout: d.payout,
          multiplierBp: d.multiplierBp,
          detail: { rows: input.rows, risk: input.risk, path: d.path, slot: d.slot, ...(capped ? { cappedAt: cap } : {}), ...(bonusDetail ? { bonus: bonusDetail } : {}) },
          seedId: seed.id,
          nonce,
          houseEdgeBp: edge,
          bonus,
          balanceAfter: after,
          at: t,
        });
        return { bet, d, before, seed, capped, bonusDetail };
      });
      this.#event("bet.settled", userId, {
        game: "plinkko",
        requestId,
        betId: result.bet.id,
        amount: input.amount,
        rows: input.rows,
        risk: input.risk,
        path: result.d.path.join(""),
        slot: result.d.slot,
        multiplierBp: result.d.multiplierBp,
        payout: result.d.payout,
        bonus: result.bet.bonus,
        bonusVip: result.bonusDetail?.vip ?? null,
        bonusVipBp: result.bonusDetail?.vipBp ?? 0,
        bonusFullCardBp: result.bonusDetail?.fullCardBp ?? 0,
        net: result.d.payout + result.bet.bonus - input.amount,
        balanceBefore: result.before,
        balanceAfter: result.bet.balanceAfter,
        seedId: result.seed.id,
        serverHash: result.seed.serverHash,
        clientSeed: result.seed.clientSeed,
        nonce: result.bet.nonce,
        houseEdgeBp: edge,
        capped: result.capped,
        ip: context.ip,
      });
      if (result.bonusDetail) {
        this.#event("bet.bonus", userId, { game: "plinkko", requestId, betId: result.bet.id, profit: result.d.payout - input.amount, ...result.bonusDetail });
      }
      return { ...result.bet, path: result.d.path, slot: result.d.slot };
    } catch (error) {
      if (error instanceof InsufficientFunds) return reject(409, "Not enough credits.", "funds");
      this.#event("bet.error", userId, { game: "plinkko", requestId, error: (error as Error).message, ...input });
      throw error;
    }
  }

  /** The tables players see, for the current house edge. */
  plinkkoTables() {
    const edge = this.houseEdgeBp();
    const tables: Record<string, Record<number, number[]>> = {};
    for (const risk of RISKS) {
      tables[risk] = {};
      for (let rows = MIN_ROWS; rows <= MAX_ROWS; rows++) tables[risk][rows] = payoutTable(rows, risk, edge);
    }
    return { houseEdgeBp: edge, tables };
  }

  // ---- for games kept in their own files (keno.ts) ----

  /** A setting a game keeps in the casino's settings table (undefined = default). */
  gameSetting(key: string): unknown {
    return this.#store.setting(key);
  }

  /** Saves a game's setting and records the change like any other setting. */
  saveGameSetting(adminId: string, key: string, before: unknown, after: unknown): void {
    this.#store.setSetting(key, after);
    this.#event(`settings.${key}`, adminId, { key, before, after });
  }

  /** The casino's clock (replaced in tests). */
  now(): number {
    return this.#now();
  }

  /** When a player last took their daily free spin (Bayou Big Wheel), or null. The season reset clears it. */
  freeSpinAt(userId: string): number | null {
    return this.#store.player(userId)?.freeSpinAt ?? null;
  }

  /**
   * A daily free spin: no stake, so no bet line, no cap and no VIP bonus. It
   * still uses the player's seeds and a nonce, so it verifies like a bet, and
   * it's saved as a bet of 0 (its own game name, so the paid game's takings
   * stay true). The prize is a `freespin` ledger line. `outcome` must be pure.
   */
  settleFreeSpin<R>(
    userId: string,
    spin: { game: string; gapMs: number; houseEdgeBp: number; fields: Record<string, unknown> },
    outcome: (seeds: { serverSeed: string; clientSeed: string; nonce: number }) => {
      payout: number;
      result: R;
      detail: Record<string, unknown>;
      log: Record<string, unknown>;
    },
    context: { requestId?: string; ip?: string } = {},
  ): Bet & { result: R } {
    const requestId = context.requestId ?? randomUUID();
    const t = this.#now();
    const { game } = spin;
    const refuse = (status: number, message: string, reason: string): never => {
      this.#event("freespin.rejected", userId, { game, requestId, reason, ip: context.ip });
      throw new CasinoError(status, message);
    };
    this.tick();
    if (!this.#store.activeSeason()) refuse(409, "This season is over. The next one starts soon!", "season");
    const p = this.#store.player(userId);
    if (!p) return refuse(404, "Open the casino first.", "player");
    // Checked before the transaction (nothing can run in between: it's all synchronous), so the refusal's event is kept.
    if (p.freeSpinAt !== null && t - p.freeSpinAt < spin.gapMs) refuse(409, `Your next free spin is ready in ${until(p.freeSpinAt + spin.gapMs - t)}.`, "notReady");
    this.#activeSeed(userId);
    try {
      const r = this.#store.tx(() => {
        const seed = this.#store.activeSeed(userId)!;
        this.#store.setFreeSpinAt(userId, t);
        const nonce = this.#store.takeNonce(seed.id);
        const o = outcome({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce });
        const after = o.payout > 0 ? this.#store.move(userId, o.payout, "freespin", `${game}:${requestId}`, t) : this.#store.balance(userId);
        const saved = this.#store.addBet({
          userId,
          game,
          amount: 0,
          payout: o.payout,
          multiplierBp: 0,
          detail: o.detail,
          seedId: seed.id,
          nonce,
          houseEdgeBp: spin.houseEdgeBp,
          bonus: 0,
          balanceAfter: after,
          at: t,
        });
        return { saved, o, seed };
      });
      this.#event("freespin.settled", userId, {
        game,
        requestId,
        betId: r.saved.id,
        ...spin.fields,
        ...r.o.log,
        payout: r.saved.payout,
        balanceAfter: r.saved.balanceAfter,
        seedId: r.seed.id,
        serverHash: r.seed.serverHash,
        clientSeed: r.seed.clientSeed,
        nonce: r.saved.nonce,
        houseEdgeBp: spin.houseEdgeBp,
        ip: context.ip,
      });
      return { ...r.saved, result: r.o.result };
    } catch (error) {
      this.#event("freespin.error", userId, { game, requestId, error: (error as Error).message });
      throw error;
    }
  }

  /** Refuses a bet: a `bet.rejected` event with the reason, then the error for the player. */
  rejectBet(userId: string, game: string, status: number, message: string, reason: string, fields: Record<string, unknown>, context: { requestId?: string; ip?: string } = {}): never {
    this.#event("bet.rejected", userId, { game, requestId: context.requestId, reason, ...fields, ip: context.ip });
    throw new CasinoError(status, message);
  }

  /**
   * Takes a bet and settles it in one transaction, under the same rules as a
   * Plinkko drop: a running season, at most 10 bets a second, never below zero,
   * the max payout, VIP and full-card bonuses as their own ledger line, and the
   * same `bet.settled` / `bet.bonus` / `bet.rejected` / `bet.error` events.
   * `outcome` gets the seeds and nonce and must be pure, so the bet verifies.
   * Its `log` fields go in `bet.settled`, and `detail` is stored on the bet.
   */
  settleBet<R>(
    userId: string,
    bet: { game: string; amount: number; houseEdgeBp: number; maxPayout: number; fields: Record<string, unknown> },
    outcome: (seeds: { serverSeed: string; clientSeed: string; nonce: number }) => {
      multiplierBp: number;
      payout: number;
      result: R;
      detail: Record<string, unknown>;
      log: Record<string, unknown>;
    },
    context: { requestId?: string; ip?: string } = {},
  ): Bet & { result: R } {
    const requestId = context.requestId ?? randomUUID();
    const ctx = { requestId, ip: context.ip };
    const t = this.#now();
    const { game, amount } = bet;
    const reject = (status: number, message: string, reason: string) => this.rejectBet(userId, game, status, message, reason, bet.fields, ctx);
    if (!Number.isSafeInteger(amount) || amount < 1) reject(400, "Bet a whole number of credits, 1 or more.", "amount");
    this.tick();
    if (!this.#store.activeSeason()) reject(409, "This season is over. The next one starts soon!", "season");
    if (this.#tooFast(userId, t)) reject(429, "Slow down: too many bets at once.", "rate");

    const s = this.settings();
    this.#activeSeed(userId);
    try {
      const r = this.#store.tx(() => {
        const seed = this.#store.activeSeed(userId)!;
        const before = this.#store.balance(userId);
        this.#store.move(userId, -amount, "bet", `${game}:${requestId}`, t);
        const nonce = this.#store.takeNonce(seed.id);
        const o = outcome({ serverSeed: seed.serverSeed, clientSeed: seed.clientSeed, nonce });
        const cap = bet.maxPayout;
        const capped = cap > 0 && o.payout > cap;
        const payout = capped ? cap : o.payout;
        let after = payout > 0 ? this.#store.move(userId, payout, "payout", `${game}:${requestId}`, t) : before - amount;
        const p = this.#store.player(userId);
        const vip = vipLevel(p?.xp ?? 0, vipLevels(s));
        const fullCardBp = p?.bonusUntil != null && p.bonusUntil > t ? s.fullCardBonusBp : 0;
        let bonus = bonusOn(payout - amount, vip.bonusBp + fullCardBp);
        if (cap > 0) bonus = Math.min(bonus, Math.max(0, cap - payout));
        const bonusDetail = bonus > 0 ? { amount: bonus, vip: vip.level, vipBp: vip.bonusBp, fullCardBp } : null;
        if (bonus > 0) after = this.#store.move(userId, bonus, "bonus", `${game}:${requestId}`, t);
        const saved = this.#store.addBet({
          userId,
          game,
          amount,
          payout,
          multiplierBp: o.multiplierBp,
          detail: { ...o.detail, ...(capped ? { cappedAt: cap } : {}), ...(bonusDetail ? { bonus: bonusDetail } : {}) },
          seedId: seed.id,
          nonce,
          houseEdgeBp: bet.houseEdgeBp,
          bonus,
          balanceAfter: after,
          at: t,
        });
        return { saved, o, payout, before, seed, capped, bonusDetail };
      });
      this.#event("bet.settled", userId, {
        game,
        requestId,
        betId: r.saved.id,
        amount,
        ...r.o.log,
        multiplierBp: r.o.multiplierBp,
        payout: r.payout,
        bonus: r.saved.bonus,
        bonusVip: r.bonusDetail?.vip ?? null,
        bonusVipBp: r.bonusDetail?.vipBp ?? 0,
        bonusFullCardBp: r.bonusDetail?.fullCardBp ?? 0,
        net: r.payout + r.saved.bonus - amount,
        balanceBefore: r.before,
        balanceAfter: r.saved.balanceAfter,
        seedId: r.seed.id,
        serverHash: r.seed.serverHash,
        clientSeed: r.seed.clientSeed,
        nonce: r.saved.nonce,
        houseEdgeBp: bet.houseEdgeBp,
        capped: r.capped,
        ip: context.ip,
      });
      if (r.bonusDetail) this.#event("bet.bonus", userId, { game, requestId, betId: r.saved.id, profit: r.payout - amount, ...r.bonusDetail });
      return { ...r.saved, result: r.o.result };
    } catch (error) {
      if (error instanceof InsufficientFunds) return reject(409, "Not enough credits.", "funds");
      this.#event("bet.error", userId, { game, requestId, error: (error as Error).message, ...bet.fields });
      throw error;
    }
  }

  #activeSeed(userId: string) {
    const s = this.#store.activeSeed(userId);
    if (s) return s;
    this.rotateSeed(userId);
    return this.#store.activeSeed(userId)!;
  }

  #tooFast(userId: string, t: number): boolean {
    const recent = (this.#recent.get(userId) ?? []).filter((at) => t - at < 1000);
    if (recent.length >= BETS_PER_SECOND) return true;
    recent.push(t);
    this.#recent.set(userId, recent);
    if (this.#recent.size > 10_000) this.#recent.clear();
    return false;
  }

  /** Every event goes to the database and to the log, with the same fields. */
  #event(type: string, userId: string | null, data: Record<string, unknown>): void {
    const at = this.#now();
    const id = this.#store.addEvent(at, type, userId, data);
    this.#log.info({ event: type, eventId: id, user: userId, ...data }, `casino: ${type}`);
  }
}

/** 5h 12m, 12m 30s, 40s. */
function until(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export class CasinoError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

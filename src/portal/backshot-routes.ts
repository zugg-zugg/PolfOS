import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type BackshotChat, CHAT_AFTER_MATCH_SECONDS, CHAT_MAX, CHAT_TIMEOUTS_S } from "../casino/backshot-chat.ts";
import { BACKSHOT_SETTINGS, type BackshotGame, type CrowdPerson, type MatchView, type TableEvent } from "../casino/backshot-game.ts";
import type { Seat } from "../casino/backshot-rules.ts";
import { type BackshotStats, START_RATING } from "../casino/backshot-stats.ts";
import { type BackshotTournaments, MAX_PLACES, MAX_PLAYERS, MIN_PLAYERS, PRIZE_SPLITS } from "../casino/backshot-tournament.ts";
import { CasinoError } from "../casino/casino.ts";
import type { Store } from "../core/store.ts";
import { HttpError, type PortalHandler, parse, readJson } from "./server.ts";
import type { Viewer } from "./viewers.ts";

const matchId = z.string().uuid();
const Bodies = {
  open: z.object({ wager: z.enum(["winner", "ball"]), amount: z.int().min(0) }),
  id: z.object({ id: matchId }),
  place: z.object({ id: matchId, x: z.number(), y: z.number() }),
  aim: z.object({ id: matchId, angle: z.number(), power: z.number().min(0).max(1) }),
  shoot: z.object({
    id: matchId,
    angle: z.number(),
    power: z.number(),
    spinX: z.number(),
    spinY: z.number(),
    calledPocket: z.int().min(0).max(5).nullable().optional(),
  }),
  settings: z.record(z.string(), z.int()),
  say: z.object({ id: matchId, text: z.string().max(2000) }),
  deleteLine: z.object({ messageId: z.int().positive() }),
  timeout: z.object({ userId: z.string().regex(/^\d{1,25}$/), seconds: z.int().min(0) }),
  award: z.object({ id: matchId, seat: z.union([z.literal(0), z.literal(1)]) }),
  create: z.object({
    name: z.string().max(200),
    funding: z.enum(["house", "entry"]),
    amount: z.int().min(0),
    maxPlayers: z.int().min(MIN_PLAYERS).max(MAX_PLAYERS),
    splitBp: z.array(z.int().positive()).min(1).max(MAX_PLACES).nullable(),
  }),
};

const STREAMS_PER_USER = 6;
const STREAMS_TOTAL = 2000;
/** Streams check the viewer is still signed in this often. */
const RECHECK_STREAM_MS = 5 * 60_000;
const LEADERBOARD_MAX = 100;

type Stream = { res: ServerResponse; userId: string; name: string; session: string; matchId: string | null };

/** What the streams need to list who is at a table: ratings, and who is in PolfIM's invisible mode. */
export type CrowdLookup = { rating: (userId: string) => number; hidden: (userId: string) => boolean };

/**
 * Live updates for Backshot Billiards. A browser opens one stream for the
 * lobby (the list of open tables) or one per match, as a player or spectator.
 * A player's streams on their own match are how the game knows they're still
 * at the table: when the last one closes, their away time starts.
 */
export class BackshotStreams {
  readonly #game: BackshotGame;
  readonly #recheck: ((cookie: string | undefined) => Promise<boolean>) | undefined;
  readonly #streams = new Set<Stream>();
  readonly #lookup: CrowdLookup | undefined;

  constructor(game: BackshotGame, recheck?: (cookie: string | undefined) => Promise<boolean>, lookup?: CrowdLookup) {
    this.#game = game;
    this.#recheck = recheck;
    this.#lookup = lookup;
    game.subscribe((id, e) => this.#send(id, e));
    game.setPresence((userId, matchId) => [...this.#streams].some((s) => s.userId === userId && s.matchId === matchId));
  }

  connect(viewer: Viewer, matchId: string | null, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): boolean {
    const mine = [...this.#streams].filter((s) => s.userId === viewer.userId).length;
    if (mine >= STREAMS_PER_USER || this.#streams.size >= STREAMS_TOTAL) return false;
    const view = matchId ? this.#game.match(matchId, viewer.userId) : null;
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.write("retry: 5000\n\n");
    const stream: Stream = { res, userId: viewer.userId, name: viewer.name, session: viewer.session, matchId };
    this.#streams.add(stream);
    const playing = view !== null && view.you !== null;
    if (playing) this.#game.present(viewer.userId, true);
    // Arriving can change the match (a tournament match starts once both players are here),
    // so the first state sent is read after that, not before.
    if (view) res.write(`event: match\ndata: ${JSON.stringify({ type: "match", match: this.#game.match(view.id, viewer.userId) })}\n\n`);
    if (matchId) this.#crowd(matchId);

    const cookie = req.headers.cookie;
    const recheck = this.#recheck
      ? setInterval(async () => {
          if (!(await this.#recheck!(cookie).catch(() => false))) res.end();
        }, RECHECK_STREAM_MS)
      : undefined;
    recheck?.unref();
    const done = () => {
      clearInterval(recheck);
      if (!this.#streams.delete(stream)) return;
      if (stream.matchId) this.#crowd(stream.matchId);
      const stillHere = [...this.#streams].some((s) => s.userId === stream.userId && s.matchId === stream.matchId);
      if (!playing || stillHere) return;
      try {
        this.#game.present(stream.userId, false);
      } catch {
        // Shutting down: the database is already closed. The away clock only matters while running.
      }
    };
    res.on("close", done);
    res.on("error", done);
    return true;
  }

  /** Closes a session's streams, after logging off. */
  endSession(session: string): void {
    for (const s of this.#streams) if (s.session === session) s.res.end();
  }

  /**
   * Tells a match's streams who is at its table: the players first, then spectators by name.
   * Spectators in invisible mode stay off the list; players are always on it.
   */
  #crowd(matchId: string): void {
    let m: MatchView;
    try {
      m = this.#game.match(matchId, null);
    } catch {
      return; // Gone, or shutting down: nobody to tell.
    }
    const people = new Map<string, CrowdPerson>();
    for (const s of this.#streams) {
      if (s.matchId !== matchId || people.has(s.userId)) continue;
      const seat = seatOf(m, s.userId);
      if (seat === null && this.#lookup?.hidden(s.userId)) continue;
      people.set(s.userId, { userId: s.userId, name: s.name, rating: this.#lookup?.rating(s.userId) ?? START_RATING, seat });
    }
    const list = [...people.values()].sort((a, b) => (a.seat ?? 2) - (b.seat ?? 2) || a.name.localeCompare(b.name));
    this.#send(matchId, { type: "crowd", people: list });
  }

  #send(matchId: string | null, e: TableEvent): void {
    const chunks = new Map<number | null, string>();
    for (const s of this.#streams) {
      // Lobby streams hear about the table list; match streams hear about their match.
      if (s.matchId !== matchId) continue;
      // The game sends the match as nobody sees it; each player gets theirs with their own seat.
      const seat = "match" in e ? seatOf(e.match, s.userId) : null;
      let chunk = chunks.get(seat);
      if (chunk === undefined) {
        const event = "match" in e && seat !== null ? { ...e, match: { ...e.match, you: seat } } : e;
        chunk = `event: ${e.type}\ndata: ${JSON.stringify(event)}\n\n`;
        chunks.set(seat, chunk);
      }
      s.res.write(chunk);
    }
  }
}

function seatOf(m: MatchView, userId: string): Seat | null {
  if (m.players[0]?.userId === userId) return 0;
  return m.players[1]?.userId === userId ? 1 : null;
}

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
 * Backshot Billiards on the portal: the game under /api/casino/backshot, and
 * its Control Panel section under /api/admin/casino/backshot (admin role only;
 * every change also goes in the admin history, as does possible chip dumping).
 */
export function backshotRoutes(o: {
  backshot: BackshotGame;
  stats: BackshotStats;
  streams: BackshotStreams;
  chat: BackshotChat;
  tournaments: BackshotTournaments;
  store: Store;
  headers: Record<string, string>;
  now: () => number;
  streaming: unknown;
}): Record<string, PortalHandler> {
  const { backshot: game, stats, chat, tournaments } = o;
  game.onFlag((f) => {
    o.store.logAdmin("system", "Backshot Billiards", "backshot chip dumping flag", JSON.stringify(f), o.now());
  });

  const routes: Record<string, PortalHandler> = {
    "GET /api/casino/backshot": ({ viewer }) => ({ ...game.info(viewer.userId), chatAfterSeconds: CHAT_AFTER_MATCH_SECONDS }),
    "GET /api/casino/backshot/live": () => game.live(),
    "GET /api/casino/backshot/match": ({ url, viewer }) => game.match(parse(matchId, url.searchParams.get("id")), viewer.userId),
    "GET /api/casino/backshot/match/log": ({ url }) => game.log(parse(matchId, url.searchParams.get("id"))),

    "GET /api/casino/backshot/events": ({ req, res, url, viewer }) => {
      const id = url.searchParams.get("id");
      if (!o.streams.connect(viewer, id ? parse(matchId, id) : null, req, res, o.headers)) throw new HttpError(429, "Too many tables open.");
      return o.streaming;
    },

    "GET /api/casino/backshot/stats": ({ url, viewer }) => {
      const who = url.searchParams.get("user") || viewer.userId;
      return { stats: stats.stats(who), history: stats.history(who), recent: game.recent(who) };
    },
    "GET /api/casino/backshot/leaderboard": ({ url }) =>
      stats.leaderboard(Math.min(LEADERBOARD_MAX, Number(url.searchParams.get("limit")) || LEADERBOARD_MAX)),

    "POST /api/casino/backshot/open": async ({ req, viewer }) => game.open(viewer.userId, parse(Bodies.open, await readJson(req))),
    "POST /api/casino/backshot/cancel": async ({ req, viewer }) => game.cancel(viewer.userId, parse(Bodies.id, await readJson(req)).id),
    "POST /api/casino/backshot/join": async ({ req, viewer }) => game.join(viewer.userId, parse(Bodies.id, await readJson(req)).id),
    "POST /api/casino/backshot/concede": async ({ req, viewer }) => game.concede(viewer.userId, parse(Bodies.id, await readJson(req)).id),
    "POST /api/casino/backshot/place": async ({ req, viewer }) => {
      const { id, x, y } = parse(Bodies.place, await readJson(req));
      return game.place(viewer.userId, id, x, y);
    },
    "POST /api/casino/backshot/aim": async ({ req, viewer }) => {
      const { id, angle, power } = parse(Bodies.aim, await readJson(req));
      return { sent: game.aim(viewer.userId, id, angle, power) };
    },

    "POST /api/casino/backshot/shoot": async ({ req, viewer }) => {
      const { id, calledPocket, ...shot } = parse(Bodies.shoot, await readJson(req));
      return game.shoot(viewer.userId, id, shot, calledPocket ?? null);
    },

    // ---- tournaments ----

    "GET /api/casino/backshot/tournaments": ({ viewer }) => ({
      tournaments: tournaments.list(viewer.userId),
      prizeSplits: PRIZE_SPLITS,
    }),
    "GET /api/casino/backshot/tournament": ({ url, viewer }) => tournaments.view(parse(matchId, url.searchParams.get("id")), viewer.userId),
    "POST /api/casino/backshot/tournament/signup": async ({ req, viewer }) => tournaments.signup(viewer.userId, parse(Bodies.id, await readJson(req)).id),
    "POST /api/casino/backshot/tournament/withdraw": async ({ req, viewer }) => tournaments.withdraw(viewer.userId, parse(Bodies.id, await readJson(req)).id),

    // ---- table chat ----

    "GET /api/casino/backshot/chat": ({ url, viewer }) => ({
      lines: chat.history(parse(matchId, url.searchParams.get("id"))),
      max: CHAT_MAX,
      timedOutUntil: viewer.admin ? null : chat.timedOutUntil(viewer.userId),
      moderator: viewer.admin,
      timeouts: CHAT_TIMEOUTS_S,
    }),
    "POST /api/casino/backshot/chat": async ({ req, viewer }) => {
      const { id, text } = parse(Bodies.say, await readJson(req));
      return chat.say(viewer, id, text);
    },

    // ---- Control Panel ----

    "POST /api/admin/casino/backshot/chat/delete": async ({ req, viewer }) => {
      const { messageId } = parse(Bodies.deleteLine, await readJson(req));
      const line = chat.remove(viewer.userId, messageId);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot chat delete", JSON.stringify({ messageId, matchId: line.matchId, author: line.userId, authorName: line.name, text: line.body }), o.now());
      return { ok: true };
    },

    "POST /api/admin/casino/backshot/chat/timeout": async ({ req, viewer }) => {
      const { userId, seconds } = parse(Bodies.timeout, await readJson(req));
      const done = chat.timeout(viewer.userId, userId, seconds);
      o.store.logAdmin(viewer.userId, viewer.name, seconds ? "backshot chat timeout" : "backshot chat timeout lifted", JSON.stringify({ userId, seconds }), o.now());
      return done;
    },

    "POST /api/admin/casino/backshot/tournament/create": async ({ req, viewer }) => {
      const input = parse(Bodies.create, await readJson(req));
      const t = tournaments.create(viewer.userId, input);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot tournament create", JSON.stringify({ id: t.id, ...input }), o.now());
      return t;
    },
    "POST /api/admin/casino/backshot/tournament/start": async ({ req, viewer }) => {
      const { id } = parse(Bodies.id, await readJson(req));
      const t = tournaments.start(viewer.userId, id);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot tournament start", JSON.stringify({ id, name: t.name, entrants: t.entrants.length }), o.now());
      return t;
    },
    "POST /api/admin/casino/backshot/tournament/cancel": async ({ req, viewer }) => {
      const { id } = parse(Bodies.id, await readJson(req));
      const t = tournaments.cancel(viewer.userId, id);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot tournament cancel", JSON.stringify({ id, name: t.name }), o.now());
      return t;
    },
    "POST /api/admin/casino/backshot/award": async ({ req, viewer }) => {
      const { id, seat } = parse(Bodies.award, await readJson(req));
      const m = game.adminAward(viewer.userId, id, seat);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot award match", JSON.stringify({ id, tournamentId: m.tournamentId, winner: m.winner }), o.now());
      return m;
    },

    "GET /api/admin/casino/backshot": () => ({
      settings: game.settings(),
      defaults: Object.fromEntries(Object.entries(BACKSHOT_SETTINGS).map(([k, v]) => [k, v.default])),
      limits: BACKSHOT_SETTINGS,
      tables: game.tables(),
      live: game.live(),
      tournaments: tournaments.list(null),
      prizeSplits: PRIZE_SPLITS,
      maxPlayers: MAX_PLAYERS,
      maxPlaces: MAX_PLACES,
    }),

    "POST /api/admin/casino/backshot/settings": async ({ req, viewer }) => {
      const input = parse(Bodies.settings, await readJson(req));
      for (const key of Object.keys(input)) if (!(key in BACKSHOT_SETTINGS)) throw new HttpError(400, `Unknown Backshot setting: ${key}`);
      const settings = game.setSettings(viewer.userId, input);
      for (const [key, value] of Object.entries(input)) {
        o.store.logAdmin(viewer.userId, viewer.name, "backshot setting", JSON.stringify({ key, value }), o.now());
      }
      return settings;
    },

    "POST /api/admin/casino/backshot/void": async ({ req, viewer }) => {
      const { id } = parse(Bodies.id, await readJson(req));
      const match = game.adminVoid(viewer.userId, id);
      o.store.logAdmin(viewer.userId, viewer.name, "backshot void match", JSON.stringify({ id, players: match.players.map((p) => p?.userId ?? null) }), o.now());
      return match;
    },
  };
  return Object.fromEntries(Object.entries(routes).map(([k, fn]) => [k, wrap(fn)]));
}

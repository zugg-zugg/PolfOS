import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { pino } from "pino";
import { AIM_EVERY_MS, BALL_HOLD, BackshotGame, type DumpFlag, type TableEvent, firstBreaker, holdFor, payouts, rackFloats, xpFor } from "../src/casino/backshot-game.ts";
import { type BallSpot, HEAD_STRING_X, POCKETS, type Shot, rack } from "../src/casino/backshot-physics.ts";
import type { RackState } from "../src/casino/backshot-rules.ts";
import { BackshotStats } from "../src/casino/backshot-stats.ts";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { hashSeed } from "../src/casino/fair.ts";
import { BackshotStreams } from "../src/portal/backshot-routes.ts";
import type { Viewer } from "../src/portal/viewers.ts";
import { CasinoStore } from "../src/casino/store.ts";

const ADMIN = "admin";
const START = 20_000;

function setup() {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t, random: (_min, max) => max - 1 });
  const stats = new BackshotStats({ store, now: () => now.t });
  const game = new BackshotGame({ store, casino, stats, log, now: () => now.t });
  for (const id of ["a", "b", "c"]) casino.enter({ userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false });
  const events: [string | null, TableEvent][] = [];
  game.subscribe((id, e) => events.push([id, e]));
  const flags: DumpFlag[] = [];
  game.onFlag((f) => flags.push(f));
  const row = (id: string) => store.db.prepare("SELECT * FROM backshot_matches WHERE id = ?").get(id) as Record<string, unknown>;
  /** Puts a rack on the table directly, to test endings without playing a whole rack. */
  const setRack = (id: string, state: RackState) =>
    store.db.prepare("UPDATE backshot_matches SET state = ? WHERE id = ?").run(JSON.stringify(state), id);
  const books = () => assert.deepEqual(store.books().mismatched, []);
  return { now, store, casino, stats, game, events, flags, row, setRack, books };
}

const status = (n: number) => (e: unknown) => e instanceof CasinoError && e.status === n;

/** Seat 0 or 1 lined up on the 8 into the bottom-right corner, with their group gone. */
const CORNER = POCKETS[5]!;
const AIM = Math.atan2(CORNER.y - 0.3, CORNER.x - 0.7);
const POT: Shot = { angle: AIM, power: 0.2, spinX: 0, spinY: -0.4 };
function onEight(turn: 0 | 1, over: Partial<RackState> = {}): RackState {
  const onCloth: BallSpot[] = [
    { id: 0, x: 0.7 - Math.cos(AIM) * 0.3, y: 0.3 - Math.sin(AIM) * 0.3 },
    { id: 8, x: 0.7, y: 0.3 },
    { id: 12, x: -0.8, y: -0.3 },
  ];
  const balls: BallSpot[] = [];
  for (let id = 0; id < 16; id++) balls.push(onCloth.find((b) => b.id === id) ?? { id, potted: true });
  // The shooter has solids, all gone; the other seat still has stripe 12 left.
  const groups: RackState["groups"] = turn === 0 ? ["solids", "stripes"] : ["stripes", "solids"];
  return { balls, turn, groups, ballInHand: null, breakShot: false, winner: null, endReason: null, sunk: [[], []], ...over };
}

function started(s: ReturnType<typeof setup>, wager: "winner" | "ball" = "winner", amount = 1000) {
  const t = s.game.open("a", { wager, amount });
  return s.game.join("b", t.id);
}

// ================================================================ tables

test("opening a table holds the stake; cancelling hands it back", () => {
  const s = setup();
  const t = s.game.open("a", { wager: "winner", amount: 1500 });
  assert.equal(t.status, "open");
  assert.equal(t.you, 0);
  assert.equal(s.casino.balance("a"), START - 1500);
  assert.deepEqual(s.game.tables().map((x) => x.id), [t.id]);
  assert.equal(t.serverSeed, null, "the seed stays secret");
  assert.equal(t.serverHash, hashSeed(s.row(t.id).server_seed as string));
  assert.throws(() => s.game.open("a", { wager: "ball", amount: 1 }), status(409), "one table at a time");
  assert.throws(() => s.game.cancel("b", t.id), status(403));

  const c = s.game.cancel("a", t.id);
  assert.equal(c.status, "cancelled");
  assert.equal(s.casino.balance("a"), START);
  assert.deepEqual(s.game.tables(), []);
  assert.ok(s.events.some(([id, e]) => id === null && e.type === "tables"));
  s.books();
});

test("bad tables are refused", () => {
  const s = setup();
  assert.throws(() => s.game.open("a", { wager: "winner", amount: -1 }), status(400));
  assert.throws(() => s.game.open("a", { wager: "winner", amount: 1.5 }), status(400));
  assert.throws(() => s.game.open("a", { wager: "slots" as "winner", amount: 1 }), status(400));
  assert.throws(() => s.game.open("a", { wager: "winner", amount: START + 1 }), status(400), "more chips than they have");
  assert.throws(() => s.game.open("a", { wager: "ball", amount: START / BALL_HOLD + 1 }), status(400), "a per-ball table holds 8 prices");
  s.game.setSettings(ADMIN, { backshotEnabled: 0 });
  assert.throws(() => s.game.open("a", { wager: "winner", amount: 1 }), status(409));
  s.game.setSettings(ADMIN, { backshotEnabled: 1 });
  s.casino.endSeason(ADMIN);
  assert.throws(() => s.game.open("a", { wager: "winner", amount: 1 }), status(409), "no play between seasons");
  assert.equal(s.casino.balance("a"), START);
  assert.throws(() => s.game.setSettings(ADMIN, { backshotFlagChips: -1 }), status(400));
  assert.throws(() => s.game.setSettings(ADMIN, { nope: 1 }), status(400));
});

test("joining holds the same stake, picks the breaker and racks from the seeds", () => {
  const s = setup();
  const t = s.game.open("a", { wager: "ball", amount: 100 });
  assert.throws(() => s.game.join("a", t.id), status(409), "not your own table");
  const m = s.game.join("b", t.id);
  assert.equal(m.status, "playing");
  assert.equal(m.you, 1);
  assert.deepEqual(m.holds, [800, 800]);
  assert.equal(s.casino.balance("b"), START - 800);
  const seeds: [string, string] = [s.casino.seeds("a").clientSeed, s.casino.seeds("b").clientSeed];
  assert.deepEqual(m.clientSeeds, seeds);
  const f = rackFloats(s.row(m.id).server_seed as string, seeds, 0);
  assert.equal(m.breaker, firstBreaker(f));
  assert.equal(m.rack!.turn, m.breaker);
  assert.deepEqual(m.rack!.balls, rack(f));
  assert.equal(m.rack!.ballInHand, "kitchen");
  assert.equal(m.deadline, s.now.t + 45_000);
  assert.throws(() => s.game.join("c", t.id), status(409), "the table is full");
  assert.throws(() => s.game.open("b", { wager: "winner", amount: 1 }), status(409), "b is busy");
  assert.deepEqual(s.game.live().map((x) => x.id), [m.id]);
  s.books();
});

// ================================================================ play

test("only the shooter can place and shoot; every action is logged", () => {
  const s = setup();
  const m = started(s);
  const shooter = m.breaker === 0 ? "a" : "b";
  const waiting = shooter === "a" ? "b" : "a";
  assert.throws(() => s.game.shoot(waiting, m.id, { angle: 0, power: 1, spinX: 0, spinY: 0 }), status(409));
  assert.throws(() => s.game.shoot("c", m.id, { angle: 0, power: 1, spinX: 0, spinY: 0 }), status(403));
  assert.throws(() => s.game.place(shooter, m.id, 0.5, 0), status(409), "behind the line only");
  s.game.place(shooter, m.id, HEAD_STRING_X - 0.05, 0.05);
  s.now.t += 1000;
  const r = s.game.shoot(shooter, m.id, { angle: 0, power: 1, spinX: 0, spinY: 0 });
  assert.ok(r.result.frames.length > 10);
  assert.equal(r.match.rack!.breakShot, false);
  assert.ok(s.events.some(([id, e]) => id === m.id && e.type === "shot"));
  const log = s.game.log(m.id);
  assert.deepEqual(log.map((l) => l.kind), ["place", "shot"]);
  assert.deepEqual(log[0]!.input, { x: HEAD_STRING_X - 0.05, y: 0.05 });
});

test("the shooter's cue goes out to the table, no more than every 50 ms, and isn't stored", () => {
  const s = setup();
  const m = started(s);
  const shooter = m.breaker === 0 ? "a" : "b";
  const waiting = shooter === "a" ? "b" : "a";
  const aims = () => s.events.filter(([id, e]) => id === m.id && e.type === "aim").map(([, e]) => e);
  assert.equal(s.game.aim(shooter, m.id, 0.5, 0.3), true);
  assert.deepEqual(aims(), [{ type: "aim", seat: m.breaker, angle: 0.5, power: 0.3 }]);
  s.now.t += AIM_EVERY_MS - 1;
  assert.equal(s.game.aim(shooter, m.id, 0.6, 0.4), false, "too soon: dropped");
  s.now.t += 1;
  assert.equal(s.game.aim(shooter, m.id, 0.7, 0.5), true);
  assert.equal(aims().length, 2);
  assert.throws(() => s.game.aim(waiting, m.id, 0, 0), status(409), "not their turn");
  assert.throws(() => s.game.aim("c", m.id, 0, 0), status(403), "spectators can't");
  assert.deepEqual(s.game.log(m.id), [], "aiming isn't a logged action");
});

test("potting the 8 in the called pocket wins the pot and reveals the seed", () => {
  const s = setup();
  const m = started(s, "winner", 2000);
  s.setRack(m.id, onEight(0));
  assert.throws(() => s.game.shoot("a", m.id, POT), status(409), "call a pocket first");
  const r = s.game.shoot("a", m.id, POT, 5);
  assert.equal(r.match.status, "done");
  assert.equal(r.match.winner, "a");
  assert.equal(r.match.endReason, "eight");
  assert.deepEqual(r.match.pays, [4000, 0]);
  assert.equal(s.casino.balance("a"), START + 2000);
  assert.equal(s.casino.balance("b"), START - 2000);
  assert.equal(r.match.serverSeed, s.row(m.id).server_seed);
  assert.deepEqual([s.stats.stats("a").wins, s.stats.stats("b").losses], [1, 1]);
  assert.equal(s.stats.stats("a").rating, 1016);
  assert.equal(s.game.info("a").match, null, "free to play again");
  s.books();
});

test("an early 8 loses and counts on the loser's stats", () => {
  const s = setup();
  const m = started(s, "winner", 500);
  // Seat 0 still has a solid on the table.
  const state = onEight(0);
  state.balls[3] = { id: 3, x: -0.8, y: 0.3 };
  s.setRack(m.id, state);
  const r = s.game.shoot("a", m.id, POT);
  assert.equal(r.match.winner, "b");
  assert.equal(r.match.endReason, "early-eight");
  assert.equal(s.stats.stats("a").earlyEights, 1);
  assert.equal(s.stats.stats("b").earlyEights, 0);
  s.books();
});

test("the 8 on the break re-racks from the next nonce, same breaker", () => {
  const s = setup();
  const m = started(s);
  const breaker = m.breaker!;
  const shooter = breaker === 0 ? "a" : "b";
  s.setRack(m.id, onEight(breaker, { breakShot: true, groups: [null, null] }));
  const r = s.game.shoot(shooter, m.id, POT);
  assert.equal(r.outcome.rerack, true);
  assert.equal(r.match.status, "playing");
  assert.equal(r.match.rackNo, 1);
  assert.equal(r.match.rack!.turn, breaker);
  const f = rackFloats(s.row(m.id).server_seed as string, m.clientSeeds as [string, string], 1);
  assert.deepEqual(r.match.rack!.balls, rack(f));
});

// ================================================================ per ball

test("per ball pays for your own balls potted on your own shots, plus one for the win", () => {
  const holds: [number, number] = [800, 800];
  const state = onEight(0, { sunk: [[1, 2, 3, 4, 5, 6, 7], [9, 10, 1]] });
  // Seat 0: 7 solids. Seat 1 has stripes: 9 and 10 count, the solid they sank doesn't.
  assert.deepEqual(payouts("ball", 100, holds, 0, state), [800 + 500 + 100, 800 - 600]);
  assert.deepEqual(payouts("ball", 100, holds, 1, state), [800 + 500 - 100, 800 - 400]);
  assert.deepEqual(payouts("ball", 100, holds, null, state), holds, "a draw hands back the holds");
  assert.deepEqual(payouts("winner", 100, [100, 100], 1, null), [0, 200]);
  // The most anyone can lose is their hold.
  const worst = onEight(0, { sunk: [[1, 2, 3, 4, 5, 6, 7], []] });
  assert.deepEqual(payouts("ball", 100, holds, 0, worst), [1600, 0]);
  assert.equal(holdFor("ball", 100), 800);
  assert.equal(holdFor("winner", 100), 100);
});

test("conceding a per-ball match pays the opponent the win and settles the balls", () => {
  const s = setup();
  const m = started(s, "ball", 100);
  s.setRack(m.id, onEight(0, { sunk: [[1, 2], [9]] }));
  const r = s.game.concede("a", m.id);
  assert.equal(r.winner, "b");
  assert.equal(r.endReason, "concede");
  // a: +2 balls, b: +1 ball, b wins: a nets 200 - 100 - 100 = 0.
  assert.deepEqual(r.pays, [800, 800]);
  s.books();
});

// ================================================================ clocks

test("the shot clock is a foul: ball in hand for the other player", () => {
  const s = setup();
  const m = started(s);
  s.now.t += 44_000;
  s.game.tick();
  assert.equal(s.game.match(m.id, null).rack!.turn, m.breaker);
  s.now.t += 1_000;
  s.game.tick();
  const after = s.game.match(m.id, null);
  assert.equal(after.rack!.turn, m.breaker === 0 ? 1 : 0);
  assert.equal(after.rack!.ballInHand, "anywhere");
  assert.equal(after.deadline, s.now.t + 45_000);
  assert.deepEqual(s.game.log(m.id).map((l) => l.kind), ["clock"]);
});

test("away for 3 minutes forfeits; coming back in time doesn't", () => {
  const s = setup();
  const m = started(s, "winner", 1000);
  s.game.present("a", false);
  s.now.t += 170_000;
  s.game.present("a", true);
  s.now.t += 20_000;
  s.game.tick();
  assert.equal(s.game.match(m.id, null).status, "playing");

  s.game.present("a", false);
  s.now.t += 180_000;
  s.game.tick();
  const done = s.game.match(m.id, null);
  assert.equal(done.status, "done");
  assert.equal(done.winner, "b");
  assert.equal(done.endReason, "away");
  assert.equal(s.casino.balance("b"), START + 1000);
  s.books();
});

test("a table owner who left before anyone joined starts the match away", () => {
  const s = setup();
  const here = new Set(["b"]);
  s.game.setPresence((userId) => here.has(userId));
  const m = started(s, "winner", 1000);
  assert.equal(s.game.match(m.id, null).away[0], s.now.t);
  assert.equal(s.game.match(m.id, null).away[1], null, "the joiner is here");
  s.now.t += 180_000;
  s.game.tick();
  assert.equal(s.game.match(m.id, null).winner, "b");
});

test("both away is a draw: chips back, a draw each", () => {
  const s = setup();
  const m = started(s, "winner", 1000);
  s.game.present("a", false);
  s.game.present("b", false);
  s.now.t += 180_000;
  s.game.tick();
  const done = s.game.match(m.id, null);
  assert.equal(done.endReason, "both-away");
  assert.equal(done.winner, null);
  assert.deepEqual([s.casino.balance("a"), s.casino.balance("b")], [START, START]);
  assert.deepEqual([s.stats.stats("a").draws, s.stats.stats("b").draws], [1, 1]);
  s.books();
});

// ================================================================ admins and seasons

test("an admin can call a match off: chips back and a draw", () => {
  const s = setup();
  const m = started(s, "winner", 700);
  const v = s.game.adminVoid(ADMIN, m.id);
  assert.equal(v.endReason, "admin");
  assert.deepEqual([s.casino.balance("a"), s.casino.balance("b")], [START, START]);
  assert.equal(s.stats.stats("a").draws, 1);
  assert.throws(() => s.game.adminVoid(ADMIN, m.id), status(409));
  s.books();
});

test("a season ending hands back every held chip, unrated", () => {
  const s = setup();
  const m = started(s, "winner", 3000);
  const t = s.game.open("c", { wager: "winner", amount: 2000 });
  s.casino.endSeason(ADMIN);
  assert.equal(s.game.match(m.id, null).status, "void");
  assert.equal(s.game.match(t.id, null).status, "cancelled");
  assert.deepEqual([s.casino.balance("a"), s.casino.balance("b"), s.casino.balance("c")], [START, START, START]);
  assert.equal(s.stats.stats("a").draws, 0, "not rated");
  s.books();
});

// ================================================================ chip dumping

test("possible chip dumping is flagged once, when one player's winnings from another reach the flag amount in 24 hours", () => {
  const s = setup();
  s.casino.grant(ADMIN, "b", 100_000, "test");
  const win = (amount: number) => {
    const m = started(s, "winner", amount);
    s.setRack(m.id, onEight(0));
    s.game.shoot("a", m.id, POT, 5);
    s.now.t += 1000;
  };
  win(6000);
  assert.equal(s.flags.length, 0);
  win(6000);
  assert.equal(s.flags.length, 1);
  assert.deepEqual(s.flags[0], { matchId: s.flags[0]!.matchId, winner: "a", loser: "b", netChips: 12_000, threshold: 10_000 });
  win(1000);
  assert.equal(s.flags.length, 1, "not again while still over");

  s.now.t += 25 * 3600_000;
  win(6000);
  assert.equal(s.flags.length, 1, "older wins drop out after 24 hours");

  s.game.setSettings(ADMIN, { backshotFlagChips: 0 });
  win(6000);
  win(6000);
  assert.equal(s.flags.length, 1, "0 turns it off");
  s.books();
});

// ================================================================ XP and old tables

const xpOf = (s: ReturnType<typeof setup>, id: string) => (s.store.db.prepare("SELECT xp FROM players WHERE user_id = ?").get(id) as { xp: number }).xp;

test("a chip match with a winner gives both players 0.25 % of their stake as XP; friendlies and draws give none", () => {
  const s = setup();
  const before = [xpOf(s, "a"), xpOf(s, "b")];
  const win = (wager: "winner" | "ball", amount: number) => {
    const m = started(s, wager, amount);
    s.setRack(m.id, onEight(0));
    s.game.shoot("a", m.id, POT, 5);
  };
  win("winner", 2000);
  assert.deepEqual([xpOf(s, "a") - before[0]!, xpOf(s, "b") - before[1]!], [5, 5], "0.25 % of 2,000, win or lose");
  win("ball", 100);
  assert.deepEqual([xpOf(s, "a") - before[0]!, xpOf(s, "b") - before[1]!], [7, 7], "per ball: 0.25 % of the 800 put up");
  win("winner", 0);
  assert.equal(xpOf(s, "a") - before[0]!, 7, "friendly: none");
  const draw = started(s, "winner", 4000);
  s.game.adminVoid(ADMIN, draw.id);
  assert.equal(xpOf(s, "a") - before[0]!, 7, "draw: none");
  s.game.setSettings(ADMIN, { backshotXpBp: 0 });
  win("winner", 4000);
  assert.equal(xpOf(s, "a") - before[0]!, 7, "0 turns it off");
  assert.equal(xpFor(399, 25), 0, "rounded down");
  assert.equal(xpFor(400, 25), 1);
});

test("a table nobody joins closes after 30 minutes and hands the stake back", () => {
  const s = setup();
  const t = s.game.open("a", { wager: "winner", amount: 900 });
  s.now.t += 29 * 60_000;
  s.game.tick();
  assert.equal(s.game.match(t.id, null).status, "open");
  s.now.t += 60_000;
  s.game.tick();
  const closed = s.game.match(t.id, null);
  assert.deepEqual([closed.status, closed.endReason], ["cancelled", "expired"]);
  assert.equal(s.casino.balance("a"), START);
  assert.throws(() => s.game.join("b", t.id), status(409));
  s.books();
});


test("each match stream hears who is at the table: players first, spectators by name, invisible ones left out", () => {
  const s = setup();
  const m = started(s);
  const streams = new BackshotStreams(s.game, undefined, {
    rating: (userId) => (userId === "a" ? 1040 : 1000),
    hidden: (userId) => userId === "ghost",
  });
  /** A fake browser: what it was sent, and a way to close it. */
  const open = (userId: string, name: string) => {
    const sent: string[] = [];
    const on: Record<string, () => void> = {};
    const res = { writeHead() {}, write: (c: string) => sent.push(c), on: (ev: string, fn: () => void) => { on[ev] = fn; }, end() {} };
    const viewer = { session: `s-${userId}`, userId, name, avatar: null, watchingAt: null, admin: false, nitro: false } as unknown as Viewer;
    assert.ok(streams.connect(viewer, m.id, { headers: {} } as IncomingMessage, res as unknown as ServerResponse, {}));
    const crowd = () => {
      const last = sent.filter((c) => c.startsWith("event: crowd")).at(-1)!;
      return (JSON.parse(last.split("data: ")[1]!) as { people: { name: string; rating: number; seat: number | null }[] }).people;
    };
    return { crowd, close: () => on.close!() };
  };
  const a = open("a", "Alice");
  open("b", "Bob");
  open("ghost", "Ghost");
  const zed = open("zed", "Zed");
  open("dee", "Dee");
  const seatA = m.players[0]!.userId === "a" ? 0 : 1;
  assert.deepEqual(a.crowd().map((p) => p.name), seatA === 0 ? ["Alice", "Bob", "Dee", "Zed"] : ["Bob", "Alice", "Dee", "Zed"]);
  assert.equal(a.crowd().find((p) => p.name === "Alice")!.rating, 1040);
  assert.equal(a.crowd().find((p) => p.name === "Dee")!.seat, null);
  zed.close();
  assert.deepEqual(a.crowd().map((p) => p.name).includes("Zed"), false, "leaving updates the list");
});

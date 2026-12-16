import assert from "node:assert/strict";
import { test } from "node:test";
import { pino } from "pino";
import { BackshotGame, SHOW_UP_MINUTES } from "../src/casino/backshot-game.ts";
import { BackshotStats } from "../src/casino/backshot-stats.ts";
import {
  BackshotTournaments,
  type Bracket,
  advance,
  buildBracket,
  defaultSplit,
  drawSeeds,
  finished,
  placings,
  prizesFor,
  seedOrder,
} from "../src/casino/backshot-tournament.ts";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

const START = 20_000;
const status = (n: number) => (e: unknown) => e instanceof CasinoError && e.status === n;

function setup(players = ["a", "b", "c", "d", "e", "f"]) {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t });
  const stats = new BackshotStats({ store, now: () => now.t });
  const game = new BackshotGame({ store, casino, stats, log, now: () => now.t });
  const tourneys = new BackshotTournaments({ store, casino, game, stats, log, now: () => now.t });
  for (const id of players) casino.enter({ userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false });
  const books = () => assert.deepEqual(store.books().mismatched, []);
  /** The bracket's matches being played right now. */
  const live = (id: string) => {
    const b = tourneys.view(id, null).bracket!;
    return [...b.rounds.flat(), ...(b.third ? [b.third] : [])].filter((m) => m.status === "playing");
  };
  /** Ends a live tournament match: `winner` goes through (the other player concedes). */
  const win = (id: string, winner: string) => {
    const m = live(id).find((x) => x.players.some((p) => p?.userId === winner));
    assert.ok(m, `${winner} has a match on`);
    const loser = m.players.find((p) => p!.userId !== winner)!.userId;
    game.concede(loser, m.matchId!);
  };
  return { now, store, casino, stats, game, tourneys, books, live, win };
}

const house = { name: "Friday Night 8-Ball", funding: "house" as const, amount: 10_000, maxPlayers: 16, splitBp: null };

// ================================================================ the bracket on its own

test("seed order keeps the top seeds apart and gives byes to them", () => {
  assert.deepEqual(seedOrder(2), [1, 2]);
  assert.deepEqual(seedOrder(4), [1, 4, 2, 3]);
  assert.deepEqual(seedOrder(8), [1, 8, 4, 5, 2, 7, 3, 6]);
});

test("the draw is a shuffle of the entrants that only the seed decides", () => {
  const ids = ["p1", "p2", "p3", "p4", "p5"];
  const one = drawSeeds("seed-one", ids);
  assert.deepEqual([...one].sort(), ids);
  assert.deepEqual(drawSeeds("seed-one", [...ids].reverse()), one, "sign-up order doesn't matter");
  const other = ["seed-two", "seed-three", "seed-four"].map((s) => drawSeeds(s, ids).join());
  assert.ok(other.some((o) => o !== one.join()), "another seed gives another draw");
});

test("three players: the top seed gets a bye, there's no playoff, and the lone semi-final loser is 3rd", () => {
  const b = buildBracket(["s1", "s2", "s3"]);
  assert.equal(b.size, 4);
  assert.deepEqual(b.rounds[0]!.map((m) => [m.players, m.bye]), [[["s1", null], true], [["s2", "s3"], false]]);
  assert.deepEqual(b.rounds[1]![0]!.players, ["s1", null], "the bye goes straight through");
  const semi = b.rounds[0]![1]!;
  [semi.winner, semi.loser] = ["s3", "s2"];
  advance(b);
  assert.equal(b.third, null);
  const final = b.rounds[1]![0]!;
  [final.winner, final.loser] = ["s3", "s1"];
  assert.ok(finished(b));
  assert.deepEqual(placings(b), ["s3", "s1", "s2"]);
});

test("four players: the semi-final losers play off for 3rd before it's finished", () => {
  const b: Bracket = buildBracket(["s1", "s2", "s3", "s4"]);
  const [sa, sb] = b.rounds[0]!;
  [sa!.winner, sa!.loser] = ["s1", "s4"];
  [sb!.winner, sb!.loser] = ["s3", "s2"];
  advance(b);
  assert.deepEqual(b.third?.players, ["s4", "s2"]);
  const final = b.rounds[1]![0]!;
  [final.winner, final.loser] = ["s3", "s1"];
  assert.ok(!finished(b), "the playoff is still to come");
  [b.third!.winner, b.third!.loser] = ["s2", "s4"];
  assert.ok(finished(b));
  assert.deepEqual(placings(b), ["s3", "s1", "s2", "s4"]);
});

test("prize splits: defaults by entrants, rounding and unfilled places go to 1st", () => {
  assert.deepEqual(defaultSplit(2), [10_000]);
  assert.deepEqual(defaultSplit(4), [10_000]);
  assert.deepEqual(defaultSplit(5), [7_000, 3_000]);
  assert.deepEqual(defaultSplit(8), [7_000, 3_000]);
  assert.deepEqual(defaultSplit(9), [5_000, 3_000, 2_000]);
  assert.deepEqual(defaultSplit(64), [5_000, 3_000, 2_000]);
  assert.deepEqual(prizesFor(1001, [5_000, 3_000, 2_000], ["x", "y", "z"]), { x: 501, y: 300, z: 200 });
  assert.deepEqual(prizesFor(1000, [5_000, 3_000, 2_000], ["x", "y"]), { x: 700, y: 300 }, "no 3rd: their share goes to 1st");
});

// ================================================================ a whole tournament

test("a house-paid tournament: sign-ups, the draw, a 3rd-place playoff, prizes from the house and stats", () => {
  const s = setup();
  const t = s.tourneys.create("admin", house);
  assert.equal(t.status, "signup");
  assert.equal(t.serverSeed, null, "the seed stays secret until the draw");
  for (const p of ["a", "b", "c", "d"]) s.tourneys.signup(p, t.id);
  assert.throws(() => s.tourneys.signup("a", t.id), status(409));
  assert.deepEqual(s.tourneys.view(t.id, "a").prizePreview, [10_000], "2 to 4 players: winner takes all");

  // A casual table open when it starts closes, so its owner is free to play.
  const table = s.game.open("a", { wager: "winner", amount: 500 });
  const started = s.tourneys.start("admin", t.id);
  assert.equal(s.game.match(table.id, null).status, "cancelled");
  assert.equal(s.casino.balance("a"), START);
  assert.ok(started.serverSeed);
  assert.deepEqual(started.bracket!.seeds.map((x) => x.userId), drawSeeds(started.serverSeed!, ["a", "b", "c", "d"]));
  assert.equal(s.live(t.id).length, 2, "both semi-finals start");
  for (const m of s.live(t.id)) assert.equal(m.players[0]!.seed < m.players[1]!.seed, true, "the higher seed takes seat a");

  // Players still in can't sit at casual tables.
  assert.throws(() => s.game.open("a", { wager: "winner", amount: 1 }), status(409));
  s.game.open("e", { wager: "winner", amount: 0 });
  assert.throws(() => s.game.join("b", s.game.tables()[0]!.id), status(409));
  s.game.cancel("e", s.game.tables()[0]!.id);

  const seeds = started.bracket!.seeds.map((x) => x.userId);
  const [s1, s2, s3, s4] = seeds as [string, string, string, string];
  s.win(t.id, s1); // s1 beat s4
  s.win(t.id, s3); // s3 beat s2
  const next = s.live(t.id);
  assert.deepEqual(next.map((m) => m.key).sort(), ["r1m0", "third"]);
  // A semi-final loser waits for the playoff; nobody's out yet.
  assert.throws(() => s.game.open(s4, { wager: "winner", amount: 1 }), status(409));
  s.win(t.id, s3); // the final
  s.win(t.id, s4); // 3rd place
  const done = s.tourneys.view(t.id, null);
  assert.equal(done.status, "done");
  assert.deepEqual(done.result!.placings.map((x) => x.userId), [s3, s1, s4, s2]);
  assert.equal(s.casino.balance(s3), START + 10_000);
  assert.equal(s.stats.stats(s3).tourneyWins, 1);
  assert.equal(s.stats.stats(s1).tourneyLosses, 1);
  assert.equal(s.stats.stats(s3).tourneyPrizes, 10_000);
  s.game.open(s1, { wager: "winner", amount: 1 }); // out of it: casual tables are open again
  s.books();
});

test("an entry-fee tournament: fees are held, withdrawing refunds, and the pool is shared out with a custom split", () => {
  const s = setup();
  const t = s.tourneys.create("admin", { ...house, funding: "entry", amount: 1_000, maxPlayers: 5, splitBp: [6_000, 2_500, 1_000, 500] });
  for (const p of ["a", "b", "c", "d", "e"]) s.tourneys.signup(p, t.id);
  assert.throws(() => s.tourneys.signup("f", t.id), status(409), "full");
  assert.equal(s.casino.balance("a"), START - 1_000);
  s.tourneys.withdraw("e", t.id);
  assert.equal(s.casino.balance("e"), START);
  assert.throws(() => s.tourneys.withdraw("e", t.id), status(409));
  s.tourneys.signup("f", t.id);
  assert.deepEqual(s.tourneys.view(t.id, null).prizePreview, [3_000, 1_250, 500, 250]);

  const started = s.tourneys.start("admin", t.id);
  assert.throws(() => s.tourneys.withdraw("a", t.id), status(409));
  const seeds = started.bracket!.seeds.map((x) => x.userId);
  // 5 players in a bracket of 8: seeds 1 to 3 get byes and 4 plays 5. Seeds 2 and 3 meet straight away.
  assert.deepEqual(s.live(t.id).map((m) => m.players.map((p) => p!.seed)), [[4, 5], [2, 3]]);
  s.win(t.id, seeds[3]!);
  s.win(t.id, seeds[0]!);
  s.win(t.id, seeds[1]!);
  s.win(t.id, seeds[0]!); // the final
  s.win(t.id, seeds[2]!); // the 3rd-place playoff, between the semi-final losers (seeds 3 and 4)
  const done = s.tourneys.view(t.id, null);
  assert.equal(done.status, "done");
  const [first, second, third, fourth] = done.result!.placings.map((x) => x.userId) as [string, string, string, string];
  assert.deepEqual([first, second, third, fourth], [seeds[0], seeds[1], seeds[2], seeds[3]]);
  assert.deepEqual(done.result!.prizes, { [first]: 3_000, [second]: 1_250, [third]: 500, [fourth]: 250 });
  assert.equal(Object.values(done.result!.prizes).reduce((a, b) => a + b, 0), 5_000, "every fee goes back out");
  s.books();
});

test("calling it off, or the season ending, hands every entry fee back", () => {
  const s = setup();
  const t = s.tourneys.create("admin", { ...house, funding: "entry", amount: 2_000 });
  for (const p of ["a", "b", "c"]) s.tourneys.signup(p, t.id);
  s.tourneys.start("admin", t.id);
  const match = s.live(t.id)[0]!;
  s.tourneys.cancel("admin", t.id);
  assert.equal(s.tourneys.view(t.id, null).status, "cancelled");
  assert.equal(s.game.match(match.matchId!, null).status, "void");
  for (const p of ["a", "b", "c"]) assert.equal(s.casino.balance(p), START);
  assert.throws(() => s.tourneys.cancel("admin", t.id), status(409));

  const u = s.tourneys.create("admin", { ...house, funding: "entry", amount: 2_000 });
  s.tourneys.signup("d", u.id);
  s.casino.endSeason("admin");
  assert.equal(s.tourneys.view(u.id, null).status, "cancelled");
  s.books();
});

test("a tournament match waits 10 minutes for its players: whoever came goes through, or the higher seed if nobody did", () => {
  const s = setup();
  const here = new Set<string>();
  s.game.setPresence((userId) => here.has(userId));
  const t = s.tourneys.create("admin", house);
  for (const p of ["a", "b", "c", "d"]) s.tourneys.signup(p, t.id);
  const seeds = s.tourneys.start("admin", t.id).bracket!.seeds.map((x) => x.userId);
  const [m1, m2] = s.live(t.id);
  assert.ok(m1!.showBy, "waiting for its players");
  assert.throws(() => s.game.shoot(m1!.players[0]!.userId, m1!.matchId!, { angle: 0, power: 1, spinX: 0, spinY: 0 }), status(409));

  // Match 1: only the lower seed turns up. Match 2: nobody does.
  const lower = m1!.players[1]!.userId;
  here.add(lower);
  s.now.t += SHOW_UP_MINUTES * 60_000 - 1;
  s.tourneys.tick();
  assert.equal(s.live(t.id).length, 2, "not yet");
  s.now.t += 1;
  s.game.tick();
  const g1 = s.game.match(m1!.matchId!, null);
  assert.deepEqual([g1.winner, g1.endReason, g1.status], [lower, "no-show", "done"]);
  const g2 = s.game.match(m2!.matchId!, null);
  assert.deepEqual([g2.winner, g2.status], [m2!.players[0]!.userId, "void"], "nobody came: the higher seed goes through, unrated");
  assert.equal(seeds.includes(g2.winner!), true);

  // Both players at the table: the shot clock starts.
  here.add(g1.winner!).add(g2.winner!);
  s.tourneys.tick();
  s.game.tick();
  const final = s.live(t.id).find((m) => m.key === "r1m0")!;
  assert.equal(s.game.match(final.matchId!, null).showBy, null);
  assert.ok(s.game.match(final.matchId!, null).deadline);
});

test("admins award a stuck tournament match instead of calling it off", () => {
  const s = setup();
  const t = s.tourneys.create("admin", house);
  for (const p of ["a", "b"]) s.tourneys.signup(p, t.id);
  s.tourneys.start("admin", t.id);
  const m = s.live(t.id)[0]!;
  assert.throws(() => s.game.adminVoid("admin", m.matchId!), status(409));
  s.game.adminAward("admin", m.matchId!, 1);
  const done = s.tourneys.view(t.id, null);
  assert.equal(done.status, "done");
  assert.equal(done.result!.placings[0]!.userId, m.players[1]!.userId);
});

test("creating checks its input, and only a running season takes tournaments", () => {
  const s = setup();
  assert.throws(() => s.tourneys.create("admin", { ...house, name: " " }), status(400));
  assert.throws(() => s.tourneys.create("admin", { ...house, maxPlayers: 1 }), status(400));
  assert.throws(() => s.tourneys.create("admin", { ...house, maxPlayers: 65 }), status(400));
  assert.throws(() => s.tourneys.create("admin", { ...house, amount: -1 }), status(400));
  assert.throws(() => s.tourneys.create("admin", { ...house, splitBp: [5_000, 4_000] }), status(400), "must add up to 100 %");
  assert.throws(() => s.tourneys.create("admin", { ...house, splitBp: [4_000, 3_000, 2_000, 500, 500] }), status(400), "4 places at most");
  const t = s.tourneys.create("admin", house);
  s.tourneys.signup("a", t.id);
  assert.throws(() => s.tourneys.start("admin", t.id), status(409), "needs 2 players");
  assert.throws(() => s.tourneys.signup("zz", t.id), status(409), "never opened the casino");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { pino } from "pino";
import { BackshotStats, K_FACTOR, START_RATING, expectedScore, ratingChange } from "../src/casino/backshot-stats.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

const ADMIN = "admin";

function setup() {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const casino = new Casino({ store, log: pino({ level: "silent" }), now: () => now.t, random: (_min, max) => max - 1 });
  const stats = new BackshotStats({ store, now: () => now.t });
  for (const id of ["a", "b", "c", "d"]) casino.enter({ userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false });
  return { now, store, casino, stats };
}

// ================================================================ the Elo maths

test("Elo: even players split 50/50, and the stronger player is favoured", () => {
  assert.equal(expectedScore(1200, 1200), 0.5);
  assert.ok(Math.abs(expectedScore(1600, 1200) - 0.909) < 0.001, "400 points ahead wins about 10 to 1");
  for (const [r, o] of [[1200, 1200], [1500, 1100], [900, 1700]] as const) {
    assert.ok(Math.abs(expectedScore(r, o) + expectedScore(o, r) - 1) < 1e-12);
  }
  assert.equal(ratingChange(1200, 1200, 1), K_FACTOR / 2);
  assert.equal(ratingChange(1200, 1200, 0), -K_FACTOR / 2);
  assert.equal(ratingChange(1200, 1200, 0.5), 0);
  assert.ok(ratingChange(1600, 1200, 1) < 5, "beating a much weaker player earns little");
  assert.ok(ratingChange(1200, 1600, 1) > 27, "an upset earns a lot");
  assert.ok(ratingChange(1600, 1200, 0.5) < 0, "a draw costs the favourite");
});

// ================================================================ matches

test("a new player starts at the starting rating with nothing on the board", () => {
  const { stats } = setup();
  assert.deepEqual(stats.stats("a"), {
    userId: "a", name: "Player a", rating: START_RATING, wins: 0, losses: 0, draws: 0, earlyEights: 0, tourneyWins: 0, tourneyLosses: 0, tourneyPrizes: 0,
  });
  assert.equal(stats.stats("nobody").name, null);
  assert.deepEqual(stats.leaderboard(), []);
});

test("a match moves both ratings the same amount in opposite directions and counts the result", () => {
  const { stats, now } = setup();
  const r = stats.recordMatch({ matchId: "m1", players: ["a", "b"], winner: "a", earlyEights: [0, 1] });
  assert.deepEqual(r, { changes: [16, -16], recorded: true });
  assert.deepEqual([stats.stats("a").rating, stats.stats("a").wins, stats.stats("a").losses], [1216, 1, 0]);
  assert.deepEqual([stats.stats("b").rating, stats.stats("b").losses, stats.stats("b").earlyEights], [1184, 1, 1]);

  now.t += 1000;
  stats.recordMatch({ matchId: "m2", players: ["b", "a"], winner: null });
  assert.equal(stats.stats("a").draws, 1);
  assert.equal(stats.stats("b").draws, 1);
  assert.ok(stats.stats("b").rating > 1184, "a draw against a stronger player gains");
  assert.equal(stats.stats("a").rating + stats.stats("b").rating, 2 * START_RATING, "points are never made or lost");

  const hist = stats.history("b");
  assert.deepEqual(hist.map((h) => [h.matchId, h.result, h.opponent, h.opponentName]), [["m2", "draw", "a", "Player a"], ["m1", "loss", "a", "Player a"]]);
  assert.deepEqual([hist[1]!.ratingBefore, hist[1]!.change], [1200, -16]);
  assert.equal(stats.history("a")[1]!.change, 16);
});

test("recording the same match twice changes nothing", () => {
  const { stats } = setup();
  stats.recordMatch({ matchId: "m1", players: ["a", "b"], winner: "b" });
  const again = stats.recordMatch({ matchId: "m1", players: ["a", "b"], winner: "b" });
  assert.deepEqual(again, { changes: [-16, 16], recorded: false });
  assert.equal(stats.stats("b").wins, 1);
  assert.equal(stats.stats("b").rating, 1216);
});

test("bad matches are refused", () => {
  const { stats } = setup();
  assert.throws(() => stats.recordMatch({ matchId: "x", players: ["a", "a"], winner: "a" }), /two different/);
  assert.throws(() => stats.recordMatch({ matchId: "x", players: ["a", "b"], winner: "c" }), /one of the players/);
  assert.throws(() => stats.recordMatch({ matchId: "x", players: ["a", "b"], winner: "a", earlyEights: [-1, 0] }), /whole numbers/);
  assert.equal(stats.stats("a").rating, START_RATING);
});

test("the leaderboard ranks by rating, shares places on equal ratings and skips players with no matches", () => {
  const { stats } = setup();
  stats.recordMatch({ matchId: "1", players: ["a", "b"], winner: "a" });
  stats.recordMatch({ matchId: "2", players: ["c", "d"], winner: "c" });
  stats.stats("nobody");
  const board = stats.leaderboard();
  assert.deepEqual(board.map((p) => [p.place, p.userId, p.rating]), [[1, "a", 1216], [1, "c", 1216], [3, "b", 1184], [3, "d", 1184]]);
  assert.equal(stats.leaderboard(1).length, 1);
});

// ================================================================ tournaments

test("a tournament gives the winner a win, everyone else a loss, and adds up prize chips", () => {
  const { stats } = setup();
  assert.equal(stats.recordTournament({ tournamentId: "t1", winner: "c", entrants: ["a", "b", "c", "d"], prizes: { c: 7000, a: 3000 } }), true);
  assert.deepEqual([stats.stats("c").tourneyWins, stats.stats("c").tourneyLosses, stats.stats("c").tourneyPrizes], [1, 0, 7000]);
  assert.deepEqual([stats.stats("a").tourneyWins, stats.stats("a").tourneyLosses, stats.stats("a").tourneyPrizes], [0, 1, 3000]);
  assert.deepEqual([stats.stats("d").tourneyLosses, stats.stats("d").tourneyPrizes], [1, 0]);
  assert.equal(stats.recordTournament({ tournamentId: "t1", winner: "c", entrants: ["a", "b", "c", "d"], prizes: { c: 7000 } }), false, "once only");
  assert.equal(stats.stats("c").tourneyPrizes, 7000);

  stats.recordTournament({ tournamentId: "t2", winner: "a", entrants: ["a", "c"], prizes: { a: 500 } });
  assert.deepEqual([stats.stats("a").tourneyWins, stats.stats("a").tourneyLosses, stats.stats("a").tourneyPrizes], [1, 1, 3500]);
  assert.equal(stats.stats("a").rating, START_RATING, "tournaments alone don't change ratings: their matches do");

  assert.throws(() => stats.recordTournament({ tournamentId: "t3", winner: "z", entrants: ["a"], prizes: {} }), /entrant/);
  assert.throws(() => stats.recordTournament({ tournamentId: "t3", winner: "a", entrants: ["a"], prizes: { b: 1 } }), /Only entrants/);
  assert.throws(() => stats.recordTournament({ tournamentId: "t3", winner: "a", entrants: ["a"], prizes: { a: 1.5 } }), /whole chips/);
});

// ================================================================ seasons

test("ratings and stats survive a season reset", () => {
  const { stats, casino, now } = setup();
  stats.recordMatch({ matchId: "m1", players: ["a", "b"], winner: "a", earlyEights: [0, 2] });
  stats.recordTournament({ tournamentId: "t1", winner: "a", entrants: ["a", "b"], prizes: { a: 4000 } });
  const before = [stats.stats("a"), stats.stats("b")];

  now.t += 3600_000;
  casino.endSeason(ADMIN);
  casino.createSeason(ADMIN, { name: "Next", endsAt: Date.UTC(2100, 0, 1) });
  assert.ok(casino.season(), "the new season started, which is the reset");
  assert.deepEqual([stats.stats("a"), stats.stats("b")], before);
  assert.equal(stats.history("a").length, 1);
});

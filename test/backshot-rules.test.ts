import assert from "node:assert/strict";
import { test } from "node:test";
import { type BallSpot, HEAD_STRING_X, POCKETS, RACK_FLOATS, type Shot, rack } from "../src/casino/backshot-physics.ts";
import {
  type RackState,
  RuleError,
  ballsPotted,
  forfeit,
  groupBallsDown,
  newRack,
  onTheEight,
  placeCueBall,
  shotClockFoul,
  takeShot,
} from "../src/casino/backshot-rules.ts";
import { floats } from "../src/casino/fair.ts";

const shot = (s: Partial<Shot>): Shot => ({ angle: 0, power: 0.4, spinX: 0, spinY: 0, ...s });

/** A rack in play with the given balls on the table and every other ball down. */
function table(onCloth: BallSpot[], over: Partial<RackState> = {}): RackState {
  const balls: BallSpot[] = [];
  for (let id = 0; id < 16; id++) balls.push(onCloth.find((b) => b.id === id) ?? { id, potted: true });
  return { balls, turn: 0, groups: [null, null], ballInHand: null, breakShot: false, winner: null, endReason: null, sunk: [[], []], ...over };
}

/** `id` sitting 0.3 m from the bottom-right corner, with the cue ball lined up behind it for a straight pot. */
const CORNER = POCKETS[5]!;
const AIM = Math.atan2(CORNER.y - 0.3, CORNER.x - 0.7);
function lineUp(id: number): BallSpot[] {
  return [
    { id: 0, x: 0.7 - Math.cos(AIM) * 0.3, y: 0.3 - Math.sin(AIM) * 0.3 },
    { id, x: 0.7, y: 0.3 },
  ];
}
const POT = shot({ angle: AIM, power: 0.2, spinY: -0.4 });
/** Balls kept out of the way so a group is not cleared. */
const parked = (...ids: number[]) => ids.map((id, i) => ({ id, x: -0.8, y: -0.4 + i * 0.07 }));

// ================================================================ the break

test("the breaker places the cue ball behind the head string, then breaks", () => {
  const start = newRack(rack(floats("s", "c", 3, RACK_FLOATS)), 1);
  assert.equal(start.ballInHand, "kitchen");
  assert.throws(() => placeCueBall(start, 0, HEAD_STRING_X - 0.1, 0), /not your shot/);
  assert.throws(() => placeCueBall(start, 1, 0, 0), RuleError);
  const placed = placeCueBall(start, 1, HEAD_STRING_X - 0.05, 0.1);
  assert.deepEqual(placed.balls[0], { id: 0, x: HEAD_STRING_X - 0.05, y: 0.1 });

  const { state, outcome } = takeShot(placed, 1, shot({ power: 1, angle: Math.atan2(-0.1, -HEAD_STRING_X * 2 + 0.05) }));
  assert.equal(state.breakShot, false);
  assert.deepEqual(state.groups, [null, null], "the table is open after the break");
  if (outcome.rerack) return;
  const legal = outcome.fouls.length === 0;
  assert.equal(outcome.again, legal && outcome.potted.length > 0);
  assert.equal(state.turn, outcome.again ? 1 : 0);
  assert.equal(state.ballInHand, legal ? null : "anywhere");
});

test("the 8 on the break re-racks", () => {
  const s = table(lineUp(8), { breakShot: true });
  const { outcome, state } = takeShot(s, 0, POT);
  assert.equal(outcome.rerack, true);
  assert.equal(state.winner, null);
});

// ================================================================ groups and fouls

test("the first ball potted on an open table gives the shooter its group", () => {
  const { state, outcome } = takeShot(table([...lineUp(3), ...parked(9)]), 0, POT);
  assert.deepEqual(outcome.fouls, []);
  assert.deepEqual(outcome.potted, [3]);
  assert.equal(outcome.tookGroup, "solids");
  assert.deepEqual(state.groups, ["solids", "stripes"]);
  assert.equal(state.turn, 0, "the shooter goes again");

  const s2 = takeShot(table([...lineUp(12), ...parked(1)], { turn: 1 }), 1, POT).state;
  assert.deepEqual(s2.groups, ["solids", "stripes"]);
});

test("hitting the other group first is a foul: ball in hand for the other player", () => {
  const { state, outcome } = takeShot(table([...lineUp(3), ...parked(9)], { groups: ["stripes", "solids"] }), 0, POT);
  assert.deepEqual(outcome.fouls, ["wrong-ball"]);
  assert.equal(outcome.again, false);
  assert.equal(state.turn, 1);
  assert.equal(state.ballInHand, "anywhere");
});

test("hitting the 8 first on an open table is a foul", () => {
  const { outcome } = takeShot(table([{ id: 0, x: -0.4, y: 0 }, { id: 8, x: 0, y: 0 }, ...parked(1, 9)]), 0, shot({ power: 0.3 }));
  assert.ok(outcome.fouls.includes("wrong-ball"));
});

test("potting your own ball keeps the table; potting theirs off a wrong hit is a foul", () => {
  const { outcome } = takeShot(table([...lineUp(3), ...parked(9)], { groups: ["solids", "stripes"] }), 0, POT);
  assert.deepEqual(outcome.fouls, []);
  assert.equal(outcome.again, true, "own ball potted, so shoot again");
  const s = takeShot(table([...lineUp(9), ...parked(3)], { groups: ["solids", "stripes"] }), 0, POT);
  assert.ok(s.outcome.fouls.includes("wrong-ball"));
});

test("a shot that pots nothing and reaches no cushion is a foul", () => {
  const s = table([{ id: 0, x: -0.1, y: 0 }, { id: 9, x: 0, y: 0 }, ...parked(1)], { groups: ["stripes", "solids"] });
  const { outcome, state } = takeShot(s, 0, shot({ power: 0.02 }));
  assert.deepEqual(outcome.fouls, ["no-cushion"]);
  assert.equal(state.ballInHand, "anywhere");
});

test("missing every ball is a foul", () => {
  const { outcome } = takeShot(table([{ id: 0, x: 0, y: 0 }, ...parked(1)]), 0, shot({ angle: Math.PI / 2, power: 0.1 }));
  assert.ok(outcome.fouls.includes("no-contact"));
});

test("a scratch leaves the cue ball off until the other player places it", () => {
  const y = 0.991 / 2 - 0.028575;
  const { state, outcome } = takeShot(table([{ id: 0, x: 0.3, y }, ...parked(1, 9)]), 0, shot({ power: 0.3 }));
  assert.ok(outcome.fouls.includes("scratch"));
  assert.ok("potted" in state.balls[0]!);
  assert.equal(state.turn, 1);
  assert.throws(() => takeShot(state, 1, shot({})), /Place the cue ball/);
  const placed = placeCueBall(state, 1, 0.5, 0.2);
  assert.doesNotThrow(() => takeShot(placed, 1, shot({ power: 0.1 })));
});

// ================================================================ the 8

const onEight = (over: Partial<RackState> = {}) => table([...lineUp(8), ...parked(9)], { groups: ["solids", "stripes"], ...over });

test("a player whose group is gone must call a pocket, and only then", () => {
  const s = onEight();
  assert.equal(onTheEight(s, 0), true);
  assert.equal(groupBallsDown(s, 0), 7);
  assert.equal(groupBallsDown(s, 1), 6);
  assert.throws(() => takeShot(s, 0, POT), /Call a pocket/);
  assert.throws(() => takeShot(s, 0, POT, 9), /Call a pocket/);
  assert.throws(() => takeShot(table([...lineUp(3), ...parked(9)], { groups: ["solids", "stripes"] }), 0, POT, 5), /only call the pocket/);
});

test("the 8 in the called pocket wins", () => {
  const { state } = takeShot(onEight(), 0, POT, 5);
  assert.equal(state.winner, 0);
  assert.equal(state.endReason, "eight");
  assert.throws(() => takeShot(state, 1, POT), /rack is over/);
});

test("the 8 in another pocket loses", () => {
  const { state } = takeShot(onEight(), 0, POT, 2);
  assert.equal(state.winner, 1);
  assert.equal(state.endReason, "wrong-pocket");
});

test("the 8 with a scratch loses", () => {
  const { state, outcome } = takeShot(onEight(), 0, shot({ angle: AIM, power: 0.5, spinY: 1 }), 5);
  assert.ok(outcome.fouls.includes("scratch"), "the cue ball follows the 8 in");
  assert.equal(state.winner, 1);
  assert.equal(state.endReason, "eight-foul");
});

test("the 8 before your group is gone loses", () => {
  const { state } = takeShot(table([...lineUp(8), ...parked(1, 9)], { groups: ["solids", "stripes"] }), 0, POT);
  assert.equal(state.winner, 1);
  assert.equal(state.endReason, "early-eight");
});

// ================================================================ per-ball counts

test("per ball counts only your own group's balls that you potted on your own shots", () => {
  // Seat 0 pots a solid on an open table and takes solids.
  let s = takeShot(table([...lineUp(3), ...parked(1, 9, 10)]), 0, POT).state;
  assert.deepEqual(s.sunk, [[3], []]);
  assert.equal(ballsPotted(s, 0), 1);
  assert.equal(ballsPotted(s, 1), 0);

  // Seat 1 shoots and knocks in one of seat 0's solids: it counts for nobody.
  s = takeShot({ ...s, ...table([...lineUp(1), ...parked(9, 10)], { groups: s.groups, sunk: s.sunk, turn: 1 }) }, 1, POT).state;
  assert.deepEqual(s.sunk, [[3], [1]]);
  assert.equal(ballsPotted(s, 0), 1, "the solid seat 1 sank doesn't pay seat 0");
  assert.equal(ballsPotted(s, 1), 0, "nor seat 1, who has stripes");

  // A stripe seat 0 pots before groups are decided counts for seat 0 only if stripes are theirs.
  const open = table([], { sunk: [[9, 3], []], groups: ["stripes", "solids"] });
  assert.equal(ballsPotted(open, 0), 1);
  assert.equal(ballsPotted(table([], { sunk: [[9, 3], []] }), 0), 0, "nothing counts while the table is open");
});

test("a new rack starts with nothing potted", () => {
  assert.deepEqual(newRack(rack(floats("s", "c", 1, RACK_FLOATS)), 0).sunk, [[], []]);
});

// ================================================================ clock and forfeits

test("the shot clock is a foul, and a forfeit ends the rack", () => {
  const s = table([...lineUp(3), ...parked(9)]);
  const late = shotClockFoul(s);
  assert.equal(late.turn, 1);
  assert.equal(late.ballInHand, "anywhere");
  const gone = forfeit(late, 1);
  assert.equal(gone.winner, 0);
  assert.equal(gone.endReason, "forfeit");
  assert.equal(forfeit(gone, 0), gone, "an ended rack stays ended");
  assert.throws(() => shotClockFoul(gone), RuleError);
});

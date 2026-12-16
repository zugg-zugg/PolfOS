import {
  BALL_COUNT,
  type BallSpot,
  CUE_BALL,
  EIGHT_BALL,
  POCKETS,
  type Shot,
  type ShotResult,
  canPlaceCueBall,
  shotProblem,
  simulate,
} from "./backshot-physics.ts";

/**
 * Backshot Billiards: the rules of one rack of 8-ball. Pure functions over a
 * plain state object, so a game can be stored, replayed and tested. The match
 * (two players, chips, the shot clock, who breaks next) is built on top of this.
 *
 * The owner's rules (2026-12-15):
 * - The table is open after the break. The first ball potted on a legal shot
 *   gives that player its group (solids 1–7 or stripes 9–15).
 * - Every shot must hit a ball of your group first (any ball but the 8 while the
 *   table is open, the 8 once your group is gone), then pot a ball or send a
 *   ball to a cushion.
 * - Any foul (scratch, wrong ball first, no cushion, the shot clock) gives the
 *   other player ball in hand anywhere.
 * - You call the pocket on the 8 only. Pot it in the called pocket on a legal
 *   shot once your group is gone to win. Pot it any other way and you lose.
 * - The 8 on the break re-racks, and the same player breaks again.
 */

export type Seat = 0 | 1;
export type Group = "solids" | "stripes";

export type RackState = {
  balls: BallSpot[];
  /** Whose shot it is. */
  turn: Seat;
  /** Each seat's group, or null while the table is open. */
  groups: [Group | null, Group | null];
  /** Where the shooter may put the cue ball first: behind the head string, anywhere, or not at all. */
  ballInHand: "kitchen" | "anywhere" | null;
  /** True until the break has been taken. */
  breakShot: boolean;
  /** Set once the rack is over. */
  winner: Seat | null;
  endReason: EndReason | null;
  /** The balls each seat potted on their own shots, in order, for per-ball wagers. */
  sunk: [number[], number[]];
};

export type EndReason = "eight" | "early-eight" | "wrong-pocket" | "eight-foul" | "forfeit";

export type Foul = "scratch" | "no-contact" | "wrong-ball" | "no-cushion" | "shot-clock";

export type ShotOutcome = {
  /** Every foul on the shot; empty if it was legal. */
  fouls: Foul[];
  /** Balls potted, in order (not the cue ball). */
  potted: number[];
  /** The group the shooter took on this shot, if any. */
  tookGroup: Group | null;
  /** The shooter keeps the table. */
  again: boolean;
  /** The 8 dropped on the break: rack again and the same player breaks. */
  rerack: boolean;
};

/** Players get this long for each shot. Running out is a foul. */
export const SHOT_CLOCK_SECONDS = 45;
/** A player away from the table this long forfeits the match. */
export const DISCONNECT_FORFEIT_SECONDS = 180;

export class RuleError extends Error {}

const isSolid = (id: number) => id >= 1 && id <= 7;
const isStripe = (id: number) => id >= 9 && id <= 15;
const groupOf = (id: number): Group | null => (isSolid(id) ? "solids" : isStripe(id) ? "stripes" : null);
const other = (seat: Seat): Seat => (seat === 0 ? 1 : 0);
const opposite = (g: Group): Group => (g === "solids" ? "stripes" : "solids");
const onTable = (balls: readonly BallSpot[], id: number) => balls.some((b) => b.id === id && !("potted" in b));

/** A new rack. `balls` is the opening rack from `rack()`; `breaker` takes the break. */
export function newRack(balls: BallSpot[], breaker: Seat): RackState {
  return { balls, turn: breaker, groups: [null, null], ballInHand: "kitchen", breakShot: true, winner: null, endReason: null, sunk: [[], []] };
}

/** How many balls of `seat`'s group are off the table. 0 while the table is open. */
export function groupBallsDown(state: RackState, seat: Seat): number {
  const g = state.groups[seat];
  if (!g) return 0;
  let n = 0;
  for (let id = 1; id < BALL_COUNT; id++) if (groupOf(id) === g && !onTable(state.balls, id)) n++;
  return n;
}

/**
 * How many of their own group's balls `seat` potted on their own shots: what a
 * per-ball wager pays (the owner's rule). A ball the opponent knocked in
 * doesn't count. Balls potted before groups were decided count once the
 * group is known. 0 while the table is open.
 */
export function ballsPotted(state: RackState, seat: Seat): number {
  const g = state.groups[seat];
  return g ? state.sunk[seat].filter((id) => groupOf(id) === g).length : 0;
}

/** Whether `seat` has cleared their group and is now shooting at the 8. */
export function onTheEight(state: RackState, seat: Seat): boolean {
  return state.groups[seat] !== null && groupBallsDown(state, seat) === 7;
}

/** Moves the cue ball while the shooter has ball in hand. Returns the new state. */
export function placeCueBall(state: RackState, seat: Seat, x: number, y: number): RackState {
  checkTurn(state, seat);
  if (!state.ballInHand) throw new RuleError("You don't have ball in hand.");
  if (!canPlaceCueBall(state.balls, x, y, state.ballInHand === "kitchen")) {
    throw new RuleError(state.ballInHand === "kitchen" ? "Put the cue ball behind the line, clear of other balls." : "Put the cue ball on the cloth, clear of other balls.");
  }
  const balls = state.balls.filter((b) => b.id !== CUE_BALL);
  balls.push({ id: CUE_BALL, x, y });
  balls.sort((a, b) => a.id - b.id);
  return { ...state, balls };
}

/**
 * Plays a shot for `seat` and applies the rules. `calledPocket` (0–5) is
 * needed, and only allowed, when the shooter is on the 8. Returns the new state,
 * the physics result for the browsers, and what happened.
 */
export function takeShot(
  state: RackState,
  seat: Seat,
  shot: Shot,
  calledPocket: number | null = null,
): { state: RackState; result: ShotResult; outcome: ShotOutcome } {
  checkTurn(state, seat);
  const problem = shotProblem(shot);
  if (problem) throw new RuleError(problem);
  if (!onTable(state.balls, CUE_BALL)) throw new RuleError("Place the cue ball first.");
  const onEight = !state.breakShot && onTheEight(state, seat);
  if (onEight && (calledPocket === null || !Number.isInteger(calledPocket) || calledPocket < 0 || calledPocket >= POCKETS.length)) {
    throw new RuleError("Call a pocket for the 8.");
  }
  if (!onEight && calledPocket !== null) throw new RuleError("You only call the pocket on the 8.");

  const result = simulate(state.balls, shot);
  const outcome = judge(state, seat, result, onEight);
  const sunk: [number[], number[]] = [[...state.sunk[0]], [...state.sunk[1]]];
  sunk[seat].push(...outcome.potted);
  const next: RackState = { ...state, balls: result.balls, breakShot: false, ballInHand: null, sunk };

  if (outcome.rerack) return { state: next, result, outcome };

  const eight = result.events.find((e) => e.type === "pot" && e.ball === EIGHT_BALL);
  if (eight && eight.type === "pot") {
    const reason: EndReason = !onEight ? "early-eight" : outcome.fouls.length > 0 ? "eight-foul" : eight.pocket !== calledPocket ? "wrong-pocket" : "eight";
    return { state: { ...next, winner: reason === "eight" ? seat : other(seat), endReason: reason }, result, outcome: { ...outcome, again: false } };
  }

  if (outcome.tookGroup) {
    const groups: [Group | null, Group | null] = [null, null];
    groups[seat] = outcome.tookGroup;
    groups[other(seat)] = opposite(outcome.tookGroup);
    next.groups = groups;
  }
  if (!outcome.again) {
    next.turn = other(seat);
    if (outcome.fouls.length > 0) next.ballInHand = "anywhere";
  }
  // A scratched cue ball comes back with ball in hand; it waits off the table until placed.
  return { state: next, result, outcome };
}

/** The shot clock ran out: a foul, and the other player gets ball in hand. */
export function shotClockFoul(state: RackState): RackState {
  if (state.winner !== null) throw new RuleError("This rack is over.");
  return { ...state, turn: other(state.turn), ballInHand: "anywhere", breakShot: false };
}

/** `seat` forfeits the rack (they left, or gave up). */
export function forfeit(state: RackState, seat: Seat): RackState {
  if (state.winner !== null) return state;
  return { ...state, winner: other(seat), endReason: "forfeit" };
}

function checkTurn(state: RackState, seat: Seat): void {
  if (state.winner !== null) throw new RuleError("This rack is over.");
  if (state.turn !== seat) throw new RuleError("It's not your shot.");
}

/** Works out the fouls and what the shot earned, from the physics events. */
function judge(state: RackState, seat: Seat, result: ShotResult, onEight: boolean): ShotOutcome {
  const events = result.events;
  const potted = events.flatMap((e) => (e.type === "pot" && e.ball !== CUE_BALL ? [e.ball] : []));
  const fouls: Foul[] = [];

  if (state.breakShot && potted.includes(EIGHT_BALL)) {
    return { fouls, potted, tookGroup: null, again: false, rerack: true };
  }

  const firstIndex = events.findIndex((e) => e.type === "ball" && (e.ball === CUE_BALL || e.other === CUE_BALL));
  const first = events[firstIndex];
  const firstBall = first?.type === "ball" ? (first.ball === CUE_BALL ? first.other : first.ball) : null;

  if (events.some((e) => e.type === "pot" && e.ball === CUE_BALL)) fouls.push("scratch");
  if (firstBall === null) {
    fouls.push("no-contact");
  } else if (!state.breakShot) {
    const mine = state.groups[seat];
    const legal = onEight ? firstBall === EIGHT_BALL : mine ? groupOf(firstBall) === mine : firstBall !== EIGHT_BALL;
    if (!legal) fouls.push("wrong-ball");
    const after = events.slice(firstIndex + 1);
    if (potted.length === 0 && !after.some((e) => e.type === "cushion")) fouls.push("no-cushion");
  }

  if (fouls.length > 0) return { fouls, potted, tookGroup: null, again: false, rerack: false };

  // The table stays open after the break, so the breaker keeps shooting but takes no group.
  if (state.breakShot) return { fouls, potted, tookGroup: null, again: potted.length > 0, rerack: false };

  const mine = state.groups[seat];
  if (mine) return { fouls, potted, tookGroup: null, again: potted.some((id) => groupOf(id) === mine), rerack: false };
  const firstGroup = potted.map(groupOf).find((g) => g !== null) ?? null;
  return { fouls, potted, tookGroup: firstGroup, again: firstGroup !== null, rerack: false };
}

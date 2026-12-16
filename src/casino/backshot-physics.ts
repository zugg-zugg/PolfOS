/**
 * Backshot Billiards: the table physics. Only the server runs this. A player
 * sends a shot (aim, power, tip offset), the server plays it out here, and every
 * browser at the table animates the frames it returns. Nothing the browser sends
 * can move a ball, so nobody can cheat by editing positions.
 *
 * The model is a top-down 2D table with a fixed time step. Each ball has a
 * velocity `v` and a roll velocity `u` (its spin about a horizontal axis, as the
 * speed the ball would have if it rolled without slipping). While `v` and `u`
 * differ the ball slides on the cloth and friction pulls them together, which is
 * what gives follow and draw. `side` is the spin about the vertical axis
 * (english), as surface speed, and changes how the ball comes off a cushion.
 *
 * Units are metres, seconds and radians. x runs along the table, y across it,
 * and (0, 0) is the centre. Balls are numbered 0 (the cue ball) to 15.
 */

/** A 7-foot table's playing surface: 78 × 39 inches. */
export const TABLE_LENGTH = 1.981;
export const TABLE_WIDTH = 0.991;
/** A 2¼-inch ball. */
export const BALL_RADIUS = 0.028575;
export const BALL_COUNT = 16;
export const CUE_BALL = 0;
export const EIGHT_BALL = 8;

/** The fastest a cue can send the cue ball, at full power (about a hard break). */
export const MAX_SPEED = 8;
/** The furthest the tip can strike from the centre of the ball, as a share of its radius. */
export const MAX_TIP_OFFSET = 0.5;

const HALF_L = TABLE_LENGTH / 2;
const HALF_W = TABLE_WIDTH / 2;
/** The head string: the cue ball starts behind it for the break and after some fouls. */
export const HEAD_STRING_X = -TABLE_LENGTH / 4;
/** The foot spot: where the front ball of the rack sits. */
export const FOOT_SPOT_X = TABLE_LENGTH / 4;

/** How far each cushion stops short of a corner, so the corner mouth is about 4½ inches wide. */
const CORNER_GAP = 0.116 / Math.SQRT2;
/** Half the width of a side pocket's mouth (about 5 inches wide). */
const SIDE_GAP = 0.065;

const G = 9.81;
/** Cloth friction while a ball slides. */
const SLIDE_FRICTION = 0.2;
/** Cloth friction while a ball rolls. */
const ROLL_FRICTION = 0.012;
/** How fast english wears off on the cloth, as surface speed per second. */
const SIDE_SPIN_DECAY = 1;
/** Share of speed into the cushion that comes back out. */
const CUSHION_RESTITUTION = 0.8;
/** Share of speed along the cushion kept after hitting it. */
const CUSHION_GRIP = 0.95;
/** How strongly english turns into speed along the cushion. */
const CUSHION_SPIN_TRANSFER = 0.5;
/** Share of the closing speed kept when two balls hit. */
const BALL_RESTITUTION = 0.94;

/** Frames sent to the browser per second; it interpolates between them. */
export const FRAME_RATE = 30;
const STEPS_PER_FRAME = 60;
/** Simulation step: 1/1800 s. At full power a ball moves under 5 mm a step, far less than its radius. */
const DT = 1 / (FRAME_RATE * STEPS_PER_FRAME);
/** A shot never runs longer than this, even if a ball somehow keeps moving. */
const MAX_SECONDS = 40;
/** Below this speed a ball counts as stopped. */
const REST = 1e-3;

export type Pocket = { x: number; y: number; corner: boolean };

/** Pocket centres, numbered 0–5: top-left, top-side, top-right, bottom-left, bottom-side, bottom-right. */
export const POCKETS: readonly Pocket[] = [
  { x: -HALF_L, y: -HALF_W, corner: true },
  { x: 0, y: -HALF_W, corner: false },
  { x: HALF_L, y: -HALF_W, corner: true },
  { x: -HALF_L, y: HALF_W, corner: true },
  { x: 0, y: HALF_W, corner: false },
  { x: HALF_L, y: HALF_W, corner: true },
];

type Segment = { ax: number; ay: number; bx: number; by: number };

/**
 * The six cushions, as the lines a ball's edge touches. Their ends are the
 * pocket jaws: a ball that clips one bounces off it, which is how a shot
 * rattles in the jaws instead of dropping.
 */
const CUSHIONS: readonly Segment[] = [
  // Long cushions, split by the side pockets.
  { ax: -HALF_L + CORNER_GAP, ay: -HALF_W, bx: -SIDE_GAP, by: -HALF_W },
  { ax: SIDE_GAP, ay: -HALF_W, bx: HALF_L - CORNER_GAP, by: -HALF_W },
  { ax: -HALF_L + CORNER_GAP, ay: HALF_W, bx: -SIDE_GAP, by: HALF_W },
  { ax: SIDE_GAP, ay: HALF_W, bx: HALF_L - CORNER_GAP, by: HALF_W },
  // Short cushions.
  { ax: -HALF_L, ay: -HALF_W + CORNER_GAP, bx: -HALF_L, by: HALF_W - CORNER_GAP },
  { ax: HALF_L, ay: -HALF_W + CORNER_GAP, bx: HALF_L, by: HALF_W - CORNER_GAP },
];

export type BallState = {
  id: number;
  x: number;
  y: number;
  /** Velocity. */
  vx: number;
  vy: number;
  /** Roll velocity: the velocity the ball's spin alone would carry it at. */
  ux: number;
  uy: number;
  /** English, as surface speed; positive is anticlockwise seen from above. */
  side: number;
  potted: boolean;
};

/** Where a ball sits between shots. A potted ball has no position. */
export type BallSpot = { id: number; x: number; y: number } | { id: number; potted: true };

/**
 * What the player sends. `angle` is the aim in radians (0 points along +x).
 * `power` is 0–1 of `MAX_SPEED`. `spinX` (right is positive) and `spinY` (top
 * is positive) say where the tip strikes, each −1 to 1 of `MAX_TIP_OFFSET`,
 * inside a circle.
 */
export type Shot = { angle: number; power: number; spinX: number; spinY: number };

export type ShotEvent =
  | { t: number; type: "ball"; ball: number; other: number }
  | { t: number; type: "cushion"; ball: number }
  | { t: number; type: "pot"; ball: number; pocket: number };

export type ShotResult = {
  /** Where every ball ends up. */
  balls: BallSpot[];
  /** Ball contacts, cushion hits and pots, in the order they happened. `t` is in milliseconds. */
  events: ShotEvent[];
  /**
   * Positions for the browser to animate, `FRAME_RATE` a second. Each frame has
   * x then y for each ball 0–15 (by ball number), in millimetres, or `null`
   * for both when the ball is not on the table.
   */
  frames: (number | null)[][];
  /** How long the shot took, in milliseconds. */
  duration: number;
};

/** Checks a shot from the player. Returns a message for the player, or null if it is fine. */
export function shotProblem(shot: Shot): string | null {
  const { angle, power, spinX, spinY } = shot;
  if (![angle, power, spinX, spinY].every(Number.isFinite)) return "That shot is not valid.";
  if (power <= 0 || power > 1) return "Power must be above 0 and at most 100%.";
  if (spinX * spinX + spinY * spinY > 1 + 1e-9) return "Hit the cue ball inside its edge.";
  return null;
}

/**
 * Plays out one shot from a still table and returns the result. The input is
 * not changed. Throws if the shot is not valid or the cue ball is not on the
 * table, so callers check those first.
 */
export function simulate(start: readonly BallSpot[], shot: Shot): ShotResult {
  const problem = shotProblem(shot);
  if (problem) throw new Error(problem);
  const balls: BallState[] = start.map((b) =>
    "potted" in b
      ? { id: b.id, x: 0, y: 0, vx: 0, vy: 0, ux: 0, uy: 0, side: 0, potted: true }
      : { id: b.id, x: b.x, y: b.y, vx: 0, vy: 0, ux: 0, uy: 0, side: 0, potted: false },
  );
  const cue = balls.find((b) => b.id === CUE_BALL && !b.potted);
  if (!cue) throw new Error("The cue ball is not on the table.");
  strike(cue, shot);

  const events: ShotEvent[] = [];
  const frames: (number | null)[][] = [frame(balls)];
  const maxSteps = Math.round(MAX_SECONDS / DT);
  let step = 0;
  while (step < maxSteps) {
    step++;
    const t = Math.round(step * DT * 1000);
    for (const b of balls) if (!b.potted) move(b);
    collideBalls(balls, t, events);
    for (const b of balls) {
      if (b.potted) continue;
      collideCushions(b, t, events);
      const pocket = droppedInto(b);
      if (pocket >= 0) {
        b.potted = true;
        b.vx = b.vy = b.ux = b.uy = b.side = 0;
        events.push({ t, type: "pot", ball: b.id, pocket });
      }
    }
    const still = balls.every((b) => b.potted || isStill(b));
    if (step % STEPS_PER_FRAME === 0 || still) frames.push(frame(balls));
    if (still) break;
  }
  for (const b of balls) b.vx = b.vy = b.ux = b.uy = b.side = 0;
  return {
    balls: balls.map((b) => (b.potted ? { id: b.id, potted: true } : { id: b.id, x: b.x, y: b.y })),
    events,
    frames,
    duration: Math.round(step * DT * 1000),
  };
}

/**
 * The cue hits the cue ball. A tip struck at height h above centre gives a
 * solid ball spin of (5/2)(h/R) times its speed; at 0.4 R it rolls straight
 * away, above that it follows, below it draws. Side offsets give english the
 * same way.
 */
function strike(cue: BallState, shot: Shot): void {
  const speed = shot.power * MAX_SPEED;
  const dx = Math.cos(shot.angle);
  const dy = Math.sin(shot.angle);
  cue.vx = dx * speed;
  cue.vy = dy * speed;
  const roll = 2.5 * shot.spinY * MAX_TIP_OFFSET * speed;
  cue.ux = dx * roll;
  cue.uy = dy * roll;
  // Striking right of centre pushes the ball's right side forward: anticlockwise
  // seen from above (positive here), so it comes off a cushion to the right.
  cue.side = 2.5 * shot.spinX * MAX_TIP_OFFSET * speed;
}

/** One step of travel and cloth friction for a ball. */
function move(b: BallState): void {
  b.x += b.vx * DT;
  b.y += b.vy * DT;

  const sx = b.vx - b.ux;
  const sy = b.vy - b.uy;
  const slip = Math.hypot(sx, sy);
  const dv = SLIDE_FRICTION * G * DT;
  if (slip > 1e-6) {
    // Friction acts on the slip: it slows the ball and changes its spin 5/2 as
    // much (a solid sphere), until the two match and it rolls.
    if (3.5 * dv >= slip) {
      // Rolling speed reached this step: angular momentum about the contact point is kept.
      const rx = (5 * b.vx + 2 * b.ux) / 7;
      const ry = (5 * b.vy + 2 * b.uy) / 7;
      b.vx = b.ux = rx;
      b.vy = b.uy = ry;
    } else {
      const nx = sx / slip;
      const ny = sy / slip;
      b.vx -= nx * dv;
      b.vy -= ny * dv;
      b.ux += nx * 2.5 * dv;
      b.uy += ny * 2.5 * dv;
    }
  } else {
    const speed = Math.hypot(b.vx, b.vy);
    const drop = ROLL_FRICTION * G * DT;
    if (speed <= drop) {
      b.vx = b.vy = b.ux = b.uy = 0;
    } else {
      const k = (speed - drop) / speed;
      b.vx *= k;
      b.vy *= k;
      b.ux = b.vx;
      b.uy = b.vy;
    }
  }

  const spinDrop = SIDE_SPIN_DECAY * DT;
  b.side = Math.abs(b.side) <= spinDrop ? 0 : b.side - Math.sign(b.side) * spinDrop;
}

/**
 * Separates touching balls and bounces any that are closing. Balls have equal
 * mass, so each takes half the impulse along the line between their centres.
 * Spin is not passed between balls: the cue ball keeps its roll, which is what
 * makes it follow or draw after the hit.
 */
function collideBalls(balls: BallState[], t: number, events: ShotEvent[]): void {
  const min = 2 * BALL_RADIUS;
  for (let i = 0; i < balls.length; i++) {
    const a = balls[i]!;
    if (a.potted) continue;
    for (let j = i + 1; j < balls.length; j++) {
      const b = balls[j]!;
      if (b.potted) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= min * min) continue;
      const d = Math.sqrt(d2) || 1e-9;
      const nx = d2 > 0 ? dx / d : 1;
      const ny = d2 > 0 ? dy / d : 0;
      const push = (min - d) / 2;
      a.x -= nx * push;
      a.y -= ny * push;
      b.x += nx * push;
      b.y += ny * push;
      const closing = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
      if (closing <= 0) continue;
      const j2 = ((1 + BALL_RESTITUTION) / 2) * closing;
      a.vx -= nx * j2;
      a.vy -= ny * j2;
      b.vx += nx * j2;
      b.vy += ny * j2;
      if (closing > 0.01) events.push({ t, type: "ball", ball: a.id, other: b.id });
    }
  }
}

/** Bounces a ball off any cushion or jaw it is touching. */
function collideCushions(b: BallState, t: number, events: ShotEvent[]): void {
  for (const s of CUSHIONS) {
    const ex = s.bx - s.ax;
    const ey = s.by - s.ay;
    const len2 = ex * ex + ey * ey;
    const k = Math.max(0, Math.min(1, ((b.x - s.ax) * ex + (b.y - s.ay) * ey) / len2));
    const dx = b.x - (s.ax + ex * k);
    const dy = b.y - (s.ay + ey * k);
    const d = Math.hypot(dx, dy);
    if (d >= BALL_RADIUS || d === 0) continue;
    const nx = dx / d;
    const ny = dy / d;
    b.x += nx * (BALL_RADIUS - d);
    b.y += ny * (BALL_RADIUS - d);
    const vn = b.vx * nx + b.vy * ny;
    if (vn >= 0) continue;
    // Tangent to the cushion; english grips the rubber and pushes the ball along it.
    const tx = -ny;
    const ty = nx;
    const vt = (b.vx * tx + b.vy * ty) * CUSHION_GRIP + CUSHION_SPIN_TRANSFER * b.side;
    b.side *= 1 - CUSHION_SPIN_TRANSFER;
    b.vx = -CUSHION_RESTITUTION * vn * nx + vt * tx;
    b.vy = -CUSHION_RESTITUTION * vn * ny + vt * ty;
    const un = b.ux * nx + b.uy * ny;
    const ut = b.ux * tx + b.uy * ty;
    b.ux = -CUSHION_RESTITUTION * un * nx + ut * tx;
    b.uy = -CUSHION_RESTITUTION * un * ny + ut * ty;
    if (-vn > 0.01) events.push({ t, type: "cushion", ball: b.id });
  }
}

/**
 * A ball drops once its centre passes the cushion line. The cushions keep a
 * ball's centre a radius inside that line everywhere except at a pocket mouth,
 * so this only happens in a pocket. Returns the nearest pocket, or −1.
 */
function droppedInto(b: BallState): number {
  if (Math.abs(b.x) < HALF_L && Math.abs(b.y) < HALF_W) return -1;
  let best = 0;
  let bestD = Infinity;
  POCKETS.forEach((p, i) => {
    const d = Math.hypot(b.x - p.x, b.y - p.y);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

function isStill(b: BallState): boolean {
  return Math.hypot(b.vx, b.vy) < REST && Math.hypot(b.ux, b.uy) < REST;
}

function frame(balls: BallState[]): (number | null)[] {
  const out: (number | null)[] = Array(BALL_COUNT * 2).fill(null);
  for (const b of balls) {
    if (b.potted) continue;
    out[b.id * 2] = Math.round(b.x * 1000);
    out[b.id * 2 + 1] = Math.round(b.y * 1000);
  }
  return out;
}

/** How many fair floats `rack` uses. */
export const RACK_FLOATS = 15;

/**
 * The opening rack for 8-ball, from fair floats in [0, 1). The 8 sits in the
 * middle of the third row, the back corners hold one solid and one stripe, and
 * the other twelve balls go in a shuffled order. The cue ball waits on the head
 * string. The same floats always give the same rack, so players can check it.
 */
export function rack(floats: readonly number[]): BallSpot[] {
  if (floats.length < RACK_FLOATS) throw new Error(`rack needs ${RACK_FLOATS} floats`);
  const f = (i: number) => floats[i]!;
  const pick = <T>(list: T[], r: number): T => list.splice(Math.floor(r * list.length), 1)[0]!;
  const solids = [1, 2, 3, 4, 5, 6, 7];
  const stripes = [9, 10, 11, 12, 13, 14, 15];
  const solidCorner = pick(solids, f(0));
  const stripeCorner = pick(stripes, f(1));
  const [leftCorner, rightCorner] = f(2) < 0.5 ? [solidCorner, stripeCorner] : [stripeCorner, solidCorner];

  // Spots in the triangle, front to back: rows of 1 to 5 balls. A hair of space
  // between balls keeps the start free of overlaps.
  const gap = BALL_RADIUS + 0.00005;
  const spots: { x: number; y: number }[] = [];
  for (let row = 0; row < 5; row++) {
    for (let k = 0; k <= row; k++) spots.push({ x: FOOT_SPOT_X + row * Math.sqrt(3) * gap, y: (2 * k - row) * gap });
  }
  const rest = [...solids, ...stripes];
  let next = 3;
  const order: number[] = [];
  for (let i = 0; i < 15; i++) {
    if (i === 4) order.push(EIGHT_BALL);
    else if (i === 10) order.push(leftCorner);
    else if (i === 14) order.push(rightCorner);
    else order.push(pick(rest, f(next++)));
  }

  const out: BallSpot[] = [{ id: CUE_BALL, x: HEAD_STRING_X, y: 0 }];
  order.forEach((id, i) => out.push({ id, ...spots[i]! }));
  return out.sort((a, b) => a.id - b.id);
}

/**
 * Whether the cue ball can be placed at (x, y): on the cloth, not touching
 * another ball and, if `kitchen` is set, behind the head string.
 */
export function canPlaceCueBall(balls: readonly BallSpot[], x: number, y: number, kitchen: boolean): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (Math.abs(x) > HALF_L - BALL_RADIUS || Math.abs(y) > HALF_W - BALL_RADIUS) return false;
  if (kitchen && x > HEAD_STRING_X) return false;
  return balls.every((b) => b.id === CUE_BALL || "potted" in b || Math.hypot(b.x - x, b.y - y) >= 2 * BALL_RADIUS);
}

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BALL_RADIUS,
  type BallSpot,
  CUE_BALL,
  EIGHT_BALL,
  FOOT_SPOT_X,
  FRAME_RATE,
  HEAD_STRING_X,
  POCKETS,
  RACK_FLOATS,
  type Shot,
  type ShotResult,
  TABLE_LENGTH,
  TABLE_WIDTH,
  canPlaceCueBall,
  rack,
  shotProblem,
  simulate,
} from "../src/casino/backshot-physics.ts";
import { floats } from "../src/casino/fair.ts";

const shot = (s: Partial<Shot>): Shot => ({ angle: 0, power: 0.4, spinX: 0, spinY: 0, ...s });
const spot = (balls: BallSpot[], id: number) => {
  const b = balls.find((x) => x.id === id)!;
  assert.ok(!("potted" in b), `ball ${id} should be on the table`);
  return b as { id: number; x: number; y: number };
};
/** Where a ball was `ms` into a shot, from its frames, in metres. */
function at(r: ShotResult, id: number, ms: number) {
  const f = r.frames[Math.min(r.frames.length - 1, Math.round((ms / 1000) * FRAME_RATE))]!;
  return { x: f[id * 2]! / 1000, y: f[id * 2 + 1]! / 1000 };
}
const firstEvent = (r: ShotResult, type: string, ball: number) => r.events.find((e) => e.type === type && e.ball === ball)!.t;
const onTable = (balls: BallSpot[]) => balls.filter((b): b is { id: number; x: number; y: number } => !("potted" in b));

function assertNoOverlaps(balls: BallSpot[]) {
  const live = onTable(balls);
  for (let i = 0; i < live.length; i++) {
    const a = live[i]!;
    assert.ok(Math.abs(a.x) <= TABLE_LENGTH / 2 - BALL_RADIUS + 1e-6, `ball ${a.id} off the end`);
    assert.ok(Math.abs(a.y) <= TABLE_WIDTH / 2 - BALL_RADIUS + 1e-6, `ball ${a.id} off the side`);
    for (const b of live.slice(i + 1)) {
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= 2 * BALL_RADIUS - 1e-4, `balls ${a.id} and ${b.id} overlap`);
    }
  }
}

// ================================================================ the rack

test("the rack holds all 16 balls, the 8 in the middle, a solid and a stripe in the back corners", () => {
  for (let nonce = 0; nonce < 200; nonce++) {
    const balls = rack(floats("server", "client", nonce, RACK_FLOATS));
    assert.deepEqual(balls.map((b) => b.id), [...Array(16).keys()]);
    assertNoOverlaps(balls);
    const cue = spot(balls, CUE_BALL);
    assert.deepEqual([cue.x, cue.y], [HEAD_STRING_X, 0]);
    const eight = spot(balls, EIGHT_BALL);
    assert.ok(Math.abs(eight.y) < 1e-9 && eight.x > FOOT_SPOT_X);
    const back = onTable(balls).filter((b) => b.x > FOOT_SPOT_X + 0.19);
    assert.equal(back.length, 5);
    const corners = [...back].sort((a, b) => a.y - b.y);
    const ends = [corners[0]!.id, corners[4]!.id];
    assert.equal(ends.filter((id) => id < 8).length, 1, "one corner is a solid");
    assert.equal(ends.filter((id) => id > 8).length, 1, "one corner is a stripe");
    const apex = onTable(balls).find((b) => Math.abs(b.x - FOOT_SPOT_X) < 1e-9);
    assert.ok(apex && apex.y === 0, "a ball sits on the foot spot");
  }
});

test("the same seeds give the same rack, other seeds give other racks", () => {
  const a = rack(floats("s", "c", 1, RACK_FLOATS));
  assert.deepEqual(rack(floats("s", "c", 1, RACK_FLOATS)), a);
  const seen = new Set<string>();
  for (let nonce = 0; nonce < 50; nonce++) seen.add(JSON.stringify(rack(floats("s", "c", nonce, RACK_FLOATS))));
  assert.ok(seen.size > 45);
  assert.throws(() => rack([0.5]));
});

// ================================================================ shots

test("shotProblem accepts real shots and refuses bad ones", () => {
  assert.equal(shotProblem(shot({})), null);
  assert.equal(shotProblem(shot({ power: 1, spinX: 0.6, spinY: -0.8 })), null);
  assert.notEqual(shotProblem(shot({ power: 0 })), null);
  assert.notEqual(shotProblem(shot({ power: 1.01 })), null);
  assert.notEqual(shotProblem(shot({ angle: Number.NaN })), null);
  assert.notEqual(shotProblem(shot({ spinX: 0.8, spinY: 0.8 })), null);
  assert.throws(() => simulate([{ id: 0, potted: true }], shot({})), /cue ball/);
});

// The object ball runs to the far cushion and back, so these look at where the
// cue ball is when the object ball first reaches that cushion.

test("a centre-ball hit stops the cue ball close to where it hit", () => {
  // Short and firm, so the cue ball is still sliding with no spin when it hits.
  const r = simulate([{ id: 0, x: -0.1, y: 0 }, { id: 1, x: 0, y: 0 }], shot({ power: 0.5 }));
  assert.deepEqual(r.events[0], { t: r.events[0]!.t, type: "ball", ball: 0, other: 1 });
  const cue = at(r, 0, firstEvent(r, "cushion", 1));
  assert.ok(Math.abs(cue.x - -2 * BALL_RADIUS) < 0.05, `cue ball at ${cue.x}`);
});

test("top spin follows through and back spin draws back", () => {
  const lineUp: BallSpot[] = [{ id: 0, x: -0.4, y: 0 }, { id: 1, x: 0, y: 0 }];
  const f = simulate(lineUp, shot({ power: 0.3, spinY: 1 }));
  const d = simulate(lineUp, shot({ power: 0.3, spinY: -1 }));
  const follow = at(f, 0, firstEvent(f, "cushion", 1));
  const draw = at(d, 0, firstEvent(d, "cushion", 1));
  assert.ok(follow.x > 0.1, `follow at ${follow.x}`);
  assert.ok(draw.x < -0.2, `draw at ${draw.x}`);
});

test("a straight shot at a corner pocket drops the ball there", () => {
  const corner = POCKETS[5]!;
  const dir = Math.atan2(corner.y - 0.3, corner.x - 0.7);
  const balls: BallSpot[] = [
    { id: 0, x: 0.7 - Math.cos(dir) * 0.3, y: 0.3 - Math.sin(dir) * 0.3 },
    { id: 3, x: 0.7, y: 0.3 },
  ];
  const r = simulate(balls, shot({ angle: dir, power: 0.2 }));
  assert.ok(r.events.some((e) => e.type === "pot" && e.ball === 3 && e.pocket === 5));
  assert.ok("potted" in r.balls.find((b) => b.id === 3)!);
  assert.equal(r.frames[0]![6], 700, "frames are by ball number");
  assert.equal(r.frames.at(-1)![6], null, "the dropped ball leaves the frames");
});

test("a ball sent along a long cushion rolls into the corner", () => {
  const y = TABLE_WIDTH / 2 - BALL_RADIUS;
  const r = simulate([{ id: 0, x: 0.3, y }], shot({ power: 0.3 }));
  assert.ok(r.events.some((e) => e.type === "pot" && e.ball === 0 && e.pocket === 5));
});

test("a ball hit straight at a cushion comes straight back and stays on the table", () => {
  const r = simulate([{ id: 0, x: 0.4, y: 0.2 }], shot({ angle: Math.PI / 2, power: 0.5 }));
  const hit = firstEvent(r, "cushion", 0);
  const back = at(r, 0, hit + 200);
  assert.ok(back.y < TABLE_WIDTH / 2 - 0.2 && Math.abs(back.x - 0.4) < 0.002, `came back to ${back.x}, ${back.y}`);
  assertNoOverlaps(r.balls);
});

test("english changes the angle off a cushion", () => {
  const start: BallSpot[] = [{ id: 0, x: -0.5, y: 0 }];
  const after = (spinX: number) => {
    const r = simulate(start, shot({ angle: Math.PI / 2, power: 0.25, spinX }));
    return at(r, 0, firstEvent(r, "cushion", 0) + 300);
  };
  const plain = after(0);
  const left = after(-0.9);
  const right = after(0.9);
  assert.ok(Math.abs(plain.x - -0.5) < 0.002, "no english comes straight back");
  assert.ok(left.x < -0.55 && right.x > -0.45, `left ${left.x}, right ${right.x}`);
});

test("a full-power break ends with every ball still or dropped, and plays the same twice", () => {
  for (let nonce = 0; nonce < 10; nonce++) {
    const start = rack(floats("break", "test", nonce, RACK_FLOATS));
    const s = shot({ power: 1, angle: (nonce - 5) * 0.002 });
    const r = simulate(start, s);
    assert.ok(r.duration < 40_000, "the shot ends");
    assertNoOverlaps(r.balls);
    const moved = onTable(r.balls).filter((b) => {
      const was = start.find((x) => x.id === b.id) as { x: number; y: number };
      return Math.hypot(b.x - was.x, b.y - was.y) > 0.1;
    });
    assert.ok(moved.length >= 8, `the rack spreads (${moved.length} balls moved)`);
    assert.ok(Math.abs(r.frames.length - (r.duration / 1000) * FRAME_RATE - 1) <= 1, "30 frames a second");
    for (const f of r.frames) assert.equal(f.length, 32);
    assert.deepEqual(simulate(start, s), r);
  }
});

// ================================================================ ball in hand

test("canPlaceCueBall keeps the cue ball on the cloth, off other balls and behind the head string when asked", () => {
  const balls: BallSpot[] = [{ id: 0, x: 0, y: 0 }, { id: 1, x: 0.2, y: 0 }, { id: 2, potted: true }];
  assert.ok(canPlaceCueBall(balls, 0.5, 0.1, false));
  assert.ok(canPlaceCueBall(balls, 0, 0, false), "where the cue ball already is");
  assert.ok(!canPlaceCueBall(balls, 0.21, 0, false), "on top of ball 1");
  assert.ok(!canPlaceCueBall(balls, TABLE_LENGTH / 2, 0, false), "off the end");
  assert.ok(!canPlaceCueBall(balls, 0.5, 0.1, true), "past the head string");
  assert.ok(canPlaceCueBall(balls, HEAD_STRING_X - 0.1, 0.1, true));
  assert.ok(!canPlaceCueBall(balls, Number.NaN, 0, false));
});

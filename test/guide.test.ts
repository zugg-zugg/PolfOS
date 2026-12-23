import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGuide, type GuideInput } from "../src/portal/guide.ts";

const NOW = Date.UTC(2026, 11, 24, 20, 0, 0);
const MIN = 60_000;

function guide(o: Partial<GuideInput> = {}) {
  return buildGuide({
    player: { path: "TV/Show A.mkv", position: 600, duration: 1800, commercial: false },
    queue: ["TV/Show B.mkv", "TV/Show C.mkv"],
    durations: new Map([["TV/Show B.mkv", 1200], ["TV/Show C.mkv", 2400]]),
    breaks: false,
    breakSeconds: 60,
    now: NOW,
    horizonMs: 3 * 3600_000,
    maxEntries: 40,
    ...o,
  });
}
const brief = (entries: ReturnType<typeof guide>) =>
  entries.map((e) => [e.title, e.start === null ? null : (e.start - NOW) / MIN, e.kind, e.now]);

test("times follow on from the show on now", () => {
  assert.deepEqual(brief(guide()), [
    ["Show A", -10, "show", true],
    ["Show B", 20, "show", false],
    ["Show C", 40, "show", false],
  ]);
  assert.equal((guide()[2]!.end! - NOW) / MIN, 80);
});

test("a break follows every show when breaks are on, but not a break", () => {
  assert.deepEqual(brief(guide({ breaks: true })), [
    ["Show A", -10, "show", true],
    ["Commercial break", 20, "break", false],
    ["Show B", 21, "show", false],
    ["Commercial break", 41, "break", false],
    ["Show C", 42, "show", false],
  ]);
  const duringBreak = guide({
    breaks: true,
    player: { path: "Commercials/Cola.mp4", position: 10, duration: 40, commercial: true },
  });
  assert.deepEqual(brief(duringBreak).slice(0, 3), [
    ["Commercial break", -10 / 60, "break", true],
    ["Show B", 0.5, "show", false],
    ["Commercial break", 20.5, "break", false],
  ], "no second break straight after a break, and the ad isn't named");
});

test("after a show of unknown length, later times are left blank", () => {
  const entries = guide({ durations: new Map([["TV/Show C.mkv", 2400]]) });
  assert.deepEqual(brief(entries), [
    ["Show A", -10, "show", true],
    ["Show B", 20, "show", false],
    ["Show C", null, "show", false],
  ]);
  assert.equal(entries[1]!.end, null);
});

test("stops at the horizon and the entry limit, and copes with nothing playing", () => {
  const queue = Array.from({ length: 30 }, (_, i) => `TV/Ep ${i}.mkv`);
  const durations = new Map(queue.map((p) => [p, 1800]));
  const entries = guide({ queue, durations });
  assert.equal(entries.length, 7, "on now, then six half-hour shows reach 3 hours");
  assert.ok(entries.at(-1)!.start! < NOW + 3 * 3600_000);
  assert.equal(guide({ queue, durations, horizonMs: 100 * 3600_000, maxEntries: 5 }).length, 5);

  const idle = guide({ player: { path: null, position: 0, duration: null, commercial: false }, breaks: true });
  assert.deepEqual(brief(idle), [["Show B", 0, "show", false], ["Commercial break", 20, "break", false], ["Show C", 21, "show", false]]);
});

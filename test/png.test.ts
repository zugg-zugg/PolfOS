import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPng } from "../src/core/png.ts";
import { makePng } from "./helpers.ts";

test("a whole PNG passes, with its size and whether it can be see-through", () => {
  assert.deepEqual(checkPng(makePng(2048, 512)), { width: 2048, height: 512, transparent: true });
  assert.deepEqual(checkPng(makePng(600, 150, 2)), { width: 600, height: 150, transparent: false });
});

test("anything else is refused in plain words", () => {
  const good = makePng(400, 100);
  assert.throws(() => checkPng(Buffer.from("GIF89a....")), /isn't a PNG/);
  const damaged = Buffer.from(good);
  damaged[40] = damaged[40]! ^ 0xff;
  assert.throws(() => checkPng(damaged), /damaged/);
  assert.throws(() => checkPng(good.subarray(0, good.length - 12)), /damaged or cut short/);
  assert.throws(() => checkPng(makePng(9000, 10)), /at most 8192/);
});

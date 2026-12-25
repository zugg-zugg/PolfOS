import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings } from "../src/core/config.ts";
import { encoderArgs } from "../src/streamer/ffmpeg.ts";

const settings = parseSettings('{"video":{"width":1280,"height":720,"fps":30}}');
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const inputs = (args: string[]) => args.flatMap((a, i) => (a === "-i" ? [args[i + 1]] : []));
const maps = (args: string[]) => args.flatMap((a, i) => (a === "-map" ? [args[i + 1]] : []));

test("without a logo: the plain filter, the file's picture and sound", () => {
  const args = encoderArgs({ kind: "file", file: "/media/a.mkv", offset: 0, audio: true }, settings);
  assert.deepEqual(inputs(args), ["file:/media/a.mkv"]);
  assert.deepEqual(maps(args), ["0:V:0", "0:a:0"]);
  assert.ok(args.includes("-vf") && !args.includes("-filter_complex"));
  const silent = encoderArgs({ kind: "file", file: "/media/b.mp4", offset: 0, audio: false }, settings);
  assert.deepEqual(maps(silent), ["0:V:0", "1:a"], "silence fills in for missing sound");
});

test("with a logo: one more input, drawn bottom right at a tenth of the height", () => {
  const args = encoderArgs({ kind: "file", file: "/media/a.mkv", offset: 12, audio: true, logo: "/tmp/l.png" }, settings);
  assert.deepEqual(inputs(args), ["file:/media/a.mkv", "file:/tmp/l.png"]);
  assert.deepEqual(maps(args), ["[v]", "0:a:0"]);
  assert.ok(!args.includes("-vf"));
  const graph = after(args, "-filter_complex")!;
  assert.match(graph, /^\[0:V:0\]scale=1280:720:.*\[base\];\[1:v\]scale=426:72:force_original_aspect_ratio=decrease/);
  assert.match(graph, /colorchannelmixer=aa=0\.8\[logo\];\[base\]\[logo\]overlay=W-w-30:H-h-30:.*\[v\]$/);

  const silent = encoderArgs({ kind: "file", file: "/media/b.mp4", offset: 0, audio: false, logo: "/tmp/l.png" }, settings);
  assert.deepEqual(inputs(silent), ["file:/media/b.mp4", "anullsrc=r=48000:cl=stereo", "file:/tmp/l.png"]);
  assert.match(after(silent, "-filter_complex")!, /\[2:v\]scale/, "the logo is input 2 after the silence");
  assert.deepEqual(maps(silent), ["[v]", "1:a"]);
});

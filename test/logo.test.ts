import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MediaError } from "../src/streamer/failures.ts";
import { ChannelLogos } from "../src/streamer/logo.ts";
import { log, makePng, memoryStore, tempDir } from "./helpers.ts";

test("a channel's logo becomes a file for FFmpeg, checked once; one FFmpeg can't read is left off", async (t) => {
  const store = memoryStore();
  const good = makePng(400, 100);
  const bad = makePng(500, 100);
  store.setChannelLogo(null, good);
  store.setChannelLogo("Bad", bad);
  const probed: string[] = [];
  const logos = new ChannelLogos({
    store,
    log,
    dir: tempDir(t),
    probe: async (file) => {
      probed.push(file);
      if (readFileSync(file).equals(bad)) throw new MediaError("Invalid data found");
      return { duration: null, audio: false };
    },
  });

  const file = await logos.forChannel(null);
  assert.ok(file && readFileSync(file).equals(good));
  assert.equal(await logos.forChannel(null), file, "the same file again");
  assert.equal(await logos.forChannel("Bad"), undefined, "played without it");
  assert.equal(await logos.forChannel("Bad"), undefined);
  assert.equal(probed.length, 2, "each logo checked only once");
  assert.equal(await logos.forChannel("No logo"), undefined);
});

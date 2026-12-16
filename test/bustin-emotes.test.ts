import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pino } from "pino";
import { Bustin } from "../src/bustin/bustin.ts";
import { BustinChat } from "../src/bustin/chat.ts";
import { BustinEmotes, EMOTE_MAX_BYTES, imageInfo } from "../src/bustin/emotes.ts";
import { BustinMoney } from "../src/bustin/money.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { tempDir } from "./helpers.ts";

const player = (userId: string) => ({ userId, name: userId.toUpperCase(), avatar: null, nitro: false, booster: false });

/** The start of a PNG: signature and IHDR with this size. Enough for the header check. */
function png(width: number, height: number, pad = 0): Buffer {
  const b = Buffer.alloc(33 + pad);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function gif(width: number, height: number): Buffer {
  const b = Buffer.alloc(16);
  b.write("GIF89a", 0, "ascii");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

function setup(t: Parameters<typeof tempDir>[0]) {
  const now = { t: 10_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t });
  const bustin = new Bustin({ casino, casinoStore: store, log, now: () => now.t });
  const money = new BustinMoney({ bustin, casinoStore: store, now: () => now.t });
  const dir = join(tempDir(t), "emotes");
  const emotes = new BustinEmotes({ bustin, money, dir, now: () => now.t });
  const chat = new BustinChat({ bustin, money, log, now: () => now.t });
  chat.setEmotes(emotes.lookup);
  t.after(() => chat.close());
  bustin.createChannel(player("s"), { name: "streamer" });
  bustin.createChannel(player("s2"), { name: "other" });
  bustin.editChannel("s", { emotePrefix: "str" });
  bustin.editChannel("s2", { emotePrefix: "oth" });
  for (const u of ["v", "w"]) casino.enter(player(u));
  const events = (type: string) => bustin.events(0, 1000).filter((e) => e.type === `bustin.${type}`);
  return { bustin, money, emotes, chat, dir, events };
}

test("imageInfo reads PNG and GIF headers and nothing else", () => {
  assert.deepEqual(imageInfo(png(112, 56)), { type: "png", width: 112, height: 56 });
  assert.deepEqual(imageInfo(gif(28, 28)), { type: "gif", width: 28, height: 28 });
  assert.equal(imageInfo(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  assert.equal(imageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), null, "JPEG");
  assert.equal(imageInfo(png(1, 1).subarray(0, 20)), null, "cut short");
});

test("uploading: prefix first, name rules, size, slots, and a log line with the hash", (t) => {
  const { emotes, bustin, dir, events } = setup(t);
  bustin.createChannel(player("np"), { name: "noprefix" });
  assert.throws(() => emotes.upload("np", { name: "Lol", tier: "free", data: png(28, 28) }), /emote prefix first/);
  const e = emotes.upload("s", { name: "Lol", tier: "free", data: png(28, 28) });
  assert.equal(e.code, "strLol");
  assert.ok(existsSync(join(dir, `${e.id}.png`)));
  assert.deepEqual(emotes.image(e.id)?.type, "image/png");
  assert.equal(events("emote.upload")[0]!.data.sha256, e.sha256);

  assert.throws(() => emotes.upload("s", { name: "Lol", tier: "sub", data: png(28, 28) }), /already have strLol/);
  assert.throws(() => emotes.upload("s", { name: "lol", tier: "free", data: png(28, 28) }), /capital/);
  assert.throws(() => emotes.upload("s", { name: "Big", tier: "free", data: png(113, 28) }), /112×112/);
  assert.throws(() => emotes.upload("s", { name: "Heavy", tier: "free", data: png(28, 28, EMOTE_MAX_BYTES) }), /128 KB/);
  assert.throws(() => emotes.upload("s", { name: "Svg", tier: "free", data: Buffer.from("<svg/>") }), /PNG or GIF/);
  for (const n of ["A", "B", "C", "D"]) emotes.upload("s", { name: n, tier: "free", data: gif(28, 28) });
  assert.throws(() => emotes.upload("s", { name: "E", tier: "free", data: png(28, 28) }), /all 5 free/);
  emotes.upload("s", { name: "E", tier: "sub", data: png(28, 28) });
});

test("who may use which emote in chat", (t) => {
  const { emotes, money, chat } = setup(t);
  emotes.upload("s", { name: "Free", tier: "free", data: png(28, 28) });
  emotes.upload("s", { name: "Sub", tier: "sub", data: png(28, 28) });
  const say = (u: string, ch: string, text: string) => chat.say({ userId: u, name: u, admin: false, session: u }, ch, text).emotes;

  assert.deepEqual(Object.keys(say("v", "s", "strFree strSub")), ["strFree"], "free emotes only, before subbing");
  assert.deepEqual(Object.keys(say("v", "s2", "strFree")), [], "free emotes stay in their channel");
  assert.deepEqual(Object.keys(say("s", "s", "strSub")), ["strSub"], "the streamer has their own sub emotes");
  money.subscribe(player("v"), "s");
  assert.deepEqual(Object.keys(say("v", "s", "strFree strSub")).sort(), ["strFree", "strSub"]);
  assert.deepEqual(Object.keys(say("v", "s2", "strSub")), ["strSub"], "sub emotes work in any chat");
  assert.deepEqual(emotes.usable("v", "s2").map((e) => e.code), ["strSub"]);
});

test("reports, admin deletes and dismissals are logged; deleted emotes stop working", (t) => {
  const { emotes, events, dir } = setup(t);
  const e = emotes.upload("s", { name: "Rude", tier: "free", data: png(28, 28) });
  emotes.report("v", e.id, "  not nice ");
  emotes.report("w", e.id, "bad");
  assert.throws(() => emotes.report("v", e.id, "again"), /already reported/);
  assert.throws(() => emotes.report("v", e.id, " "), /what's wrong/);
  assert.equal(emotes.reported()[0]!.reports.length, 2);
  assert.equal(emotes.reported()[0]!.channelName, "streamer");

  assert.throws(() => emotes.delete({ userId: "s2", admin: false }, e.id), /isn't your emote/);
  emotes.delete({ userId: "admin", admin: true }, e.id, "reported twice");
  assert.equal(emotes.image(e.id), undefined);
  assert.equal(existsSync(join(dir, `${e.id}.png`)), false);
  assert.equal(emotes.reported().length, 0);
  const del = events("emote.delete")[0]!;
  assert.deepEqual([del.data.by, del.data.reportsClosed, del.data.code], ["admin", 2, "strRude"]);
  assert.equal(events("emote.report").length, 2);

  const again = emotes.upload("s", { name: "Rude", tier: "free", data: png(28, 28) });
  emotes.report("v", again.id, "meh");
  emotes.dismissReports("admin", again.id);
  assert.equal(emotes.reported().length, 0);
  assert.ok(emotes.image(again.id), "kept");
  emotes.delete({ userId: "s", admin: false }, again.id);
  assert.equal(events("emote.delete")[1]!.data.by, "streamer");
});

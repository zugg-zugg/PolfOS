import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { pino } from "pino";
import { Bustin, BustinError, type RelayPath } from "../src/bustin/bustin.ts";
import { BustinChat, type Chatter, KEEP_CHAT_MS } from "../src/bustin/chat.ts";
import { BustinMoney } from "../src/bustin/money.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

const player = (userId: string) => ({ userId, name: userId.toUpperCase(), avatar: null, nitro: false, booster: false });
const who = (userId: string, admin = false): Chatter => ({ userId, name: userId.toUpperCase(), admin, session: `sess-${userId}` });

/** A response that keeps what was written, as parsed server-sent events. */
function fakeRes() {
  const res = Object.assign(new EventEmitter(), {
    chunks: [] as string[],
    ended: false,
    writeHead() { return res; },
    write(chunk: string) { res.chunks.push(chunk); return true; },
    end() { res.ended = true; res.emit("close"); },
    events() {
      return res.chunks.filter((c) => c.startsWith("event:")).map((c) => {
        const [, event, data] = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(c)!;
        return { event: event!, data: JSON.parse(data!) as Record<string, unknown> };
      });
    },
  });
  return res;
}
const req = { headers: {} } as IncomingMessage;

function setup() {
  const now = { t: 10_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t });
  let paths: RelayPath[] = [];
  const bustin = new Bustin({ casino, casinoStore: store, log, now: () => now.t, relay: { paths: async () => paths, kick: async () => {} } });
  const money = new BustinMoney({ bustin, casinoStore: store, now: () => now.t });
  const chat = new BustinChat({ bustin, money, log, now: () => now.t });
  bustin.createChannel(player("s"), { name: "streamer", title: "Hi" });
  for (const u of ["v", "w", "m"]) casino.enter(player(u));
  const events = (type: string) => bustin.events(0, 1000).filter((e) => e.type === `bustin.${type}`);
  const goLive = async (on: boolean) => {
    paths = on ? [{ name: "bustin/streamer", ready: true, source: { type: "rtmpConn", id: "c" }, tracks: [], bytesReceived: 0 }] : [];
    await bustin.poll();
  };
  return { now, store, casino, bustin, money, chat, events, goLive };
}

const refusedFor = (fn: () => unknown, reason: string) =>
  assert.throws(fn, (e: unknown) => e instanceof BustinError && (e as BustinError & { reason?: string }).reason === reason, reason);

test("messages are stored, sent to the channel's pages and logged with their text", () => {
  const { chat, events } = setup();
  const page = fakeRes();
  const other = fakeRes();
  assert.equal(chat.connect(who("w"), "s", req, page as unknown as ServerResponse, {}), true);
  chat.say(who("v"), "s", "  hello    there ");
  const sent = page.events().filter((e) => e.event === "chat");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.data.body, "hello there");
  assert.equal(sent[0]!.data.name, "V");
  assert.equal(other.chunks.length, 0);
  assert.deepEqual(chat.history("s").map((l) => l.body), ["hello there"]);
  const e = events("chat.message")[0]!;
  assert.equal(e.data.text, "hello there");
  assert.equal(e.data.channel, "streamer");
  refusedFor(() => chat.say(who("v"), "s", "   "), "length");
  refusedFor(() => chat.say(who("v"), "s", "x".repeat(301)), "length");
  assert.deepEqual(events("chat.rejected").map((x) => x.data.reason), ["length", "length"]);
});

test("timeouts, bans, slow mode and sub-only mode, with mods and the streamer exempt", () => {
  const { chat, now, money, events } = setup();
  chat.setMod(who("s"), "s", "m", true);
  chat.timeout(who("m"), "s", "v", 60);
  refusedFor(() => chat.say(who("v"), "s", "hi"), "timeout");
  now.t += 61_000;
  chat.say(who("v"), "s", "back");

  chat.ban(who("m"), "s", "v");
  refusedFor(() => chat.say(who("v"), "s", "hi"), "banned");
  now.t += 2 * 24 * 3600_000;
  refusedFor(() => chat.say(who("v"), "s", "hi"), "banned"); // bans don't run out
  chat.unban(who("s"), "s", "v");
  chat.say(who("v"), "s", "free");

  chat.setSlow(who("m"), "s", 10);
  refusedFor(() => chat.say(who("v"), "s", "again"), "slow");
  chat.say(who("m"), "s", "mods skip slow mode");
  now.t += 10_000;
  chat.say(who("v"), "s", "again");

  chat.setSlow(who("m"), "s", 0);
  chat.setSubOnly(who("s"), "s", true);
  refusedFor(() => chat.say(who("w"), "s", "hi"), "subonly");
  money.subscribe(player("w"), "s");
  chat.say(who("w"), "s", "subbed!");
  chat.say(who("s"), "s", "streamer always can");

  assert.deepEqual(events("chat.rejected").map((e) => e.data.reason), ["timeout", "banned", "banned", "slow", "subonly"]);
  assert.equal(events("chat.timeout")[0]!.data.seconds, 60);
  assert.equal(events("chat.slow")[0]!.data.after, 10);
  assert.equal(events("chat.subonly")[0]!.data.on, true);
  assert.equal(events("chat.mod.add")[0]!.data.target, "m");
});

test("who may moderate whom", () => {
  const { chat } = setup();
  chat.setMod(who("s"), "s", "m", true);
  const no = (fn: () => unknown, status: number) => assert.throws(fn, (e: unknown) => e instanceof BustinError && e.status === status);
  no(() => chat.timeout(who("v"), "s", "w", 60), 403);
  no(() => chat.ban(who("m"), "s", "s"), 403);
  no(() => chat.setMod(who("m"), "s", "v", true), 403);
  chat.setMod(who("s"), "s", "w", true);
  no(() => chat.ban(who("m"), "s", "w"), 403);
  chat.ban(who("s"), "s", "w");
  chat.ban(who("admin", true), "s", "v");
  no(() => chat.timeout(who("m"), "s", "v", 61), 400);
  no(() => chat.setSlow(who("m"), "s", 7), 400);
  no(() => chat.setMod(who("s"), "s", "nobody", true), 404);
});

test("deleted messages leave the page and the history but stay in the log", () => {
  const { chat, bustin, events } = setup();
  chat.setMod(who("s"), "s", "m", true);
  const page = fakeRes();
  chat.connect(who("w"), "s", req, page as unknown as ServerResponse, {});
  const line = chat.say(who("v"), "s", "something rude");
  chat.deleteMessage(who("m"), "s", line.id);
  assert.deepEqual(page.events().map((e) => e.event), ["chat", "delete"]);
  assert.equal(chat.history("s").length, 0);
  const logged = bustin.store.searchChat({ channel: "s", limit: 10 });
  assert.equal(logged[0]!.body, "something rude");
  assert.equal(logged[0]!.deletedBy, "m");
  assert.equal(events("chat.delete")[0]!.data.text, "something rude");
  assert.throws(() => chat.deleteMessage(who("v"), "s", line.id), /streamer and mods/);
});

test("splats and subs go to pages and overlays, live changes to pages only", async () => {
  const { chat, money, goLive } = setup();
  const page = fakeRes();
  const overlay = fakeRes();
  chat.connect(who("w"), "s", req, page as unknown as ServerResponse, {});
  chat.connectOverlay("s", overlay as unknown as ServerResponse, {});
  await goLive(true);
  money.donate(player("v"), "s", { amount: 500, message: "busted!" });
  money.subscribe(player("w"), "s");
  chat.say(who("w"), "s", "hi");
  await goLive(false);

  assert.deepEqual(overlay.events().map((e) => e.event), ["splat", "sub"]);
  assert.deepEqual(overlay.events()[0]!.data, { id: 1, name: "V", amount: 500, message: "busted!", emotes: {} });
  assert.deepEqual(page.events().map((e) => e.event), ["chat", "live", "chat", "splat", "chat", "sub", "chat", "chat", "live"]);
  const lines = chat.history("s");
  assert.deepEqual(lines.map((l) => l.kind), ["notice", "donation", "sub", "message", "notice"]);
  assert.equal(lines[1]!.amount, 500);
  assert.deepEqual(lines[3]!.badges, ["sub"]);

  chat.testSplat(who("s"));
  assert.equal(overlay.events().at(-1)!.data.test, true);
});

test("emotes in a message are matched for the sender", () => {
  const { chat } = setup();
  chat.setEmotes((userId) => new Map(userId === "v" ? [["strLol", 7]] : []));
  assert.deepEqual(chat.say(who("v"), "s", "haha strLol strLolx").emotes, { strLol: 7 });
  assert.deepEqual(chat.say(who("w"), "s", "strLol").emotes, {});
});

test("stream limits, logging off, and the 180-day prune", () => {
  const { chat, now, bustin } = setup();
  const pages = Array.from({ length: 6 }, () => fakeRes());
  const opened = pages.map((p) => chat.connect(who("v"), "s", req, p as unknown as ServerResponse, {}));
  assert.deepEqual(opened, [true, true, true, true, true, false]);
  chat.endSession("sess-v");
  assert.ok(pages.slice(0, 5).every((p) => p.ended));

  chat.say(who("v"), "s", "old");
  now.t += KEEP_CHAT_MS + 1;
  chat.say(who("v"), "s", "new");
  chat.prune();
  assert.deepEqual(bustin.store.searchChat({ channel: "s", limit: 10 }).map((r) => r.body), ["new"]);
  chat.close();
});

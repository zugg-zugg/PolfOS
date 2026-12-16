import assert from "node:assert/strict";
import { test } from "node:test";
import { pino } from "pino";
import { Bustin, BustinError, mediamtxApi, type RelayApi, type RelayPath } from "../src/bustin/bustin.ts";
import type { Decision } from "../src/portal/relay-auth.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

const player = (userId: string, name = userId.toUpperCase()) => ({ userId, name, avatar: null, nitro: false, booster: false });

function setup(o: { relay?: RelayApi } = {}) {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const lines: Record<string, unknown>[] = [];
  const log = pino({ level: "info" }, { write: (s: string) => void lines.push(JSON.parse(s)) });
  const casino = new Casino({ store, log, now: () => now.t });
  const bustin = new Bustin({ casino, casinoStore: store, log, now: () => now.t, relay: o.relay });
  const events = (type: string) => bustin.events(0, 1000).filter((e) => e.type === `bustin.${type}`);
  return { now, store, casino, bustin, lines, events };
}

/** A fake relay: set `paths` to what MediaMTX would report. */
interface FakeRelay { paths: RelayPath[]; kicked: string[]; fail: boolean; api: RelayApi }

function fakeRelay(): FakeRelay {
  const relay: FakeRelay = {
    paths: [] as RelayPath[],
    kicked: [] as string[],
    fail: false,
    api: {
      paths: async () => {
        if (relay.fail) throw new Error("down");
        return relay.paths;
      },
      kick: async (s: { type: string; id: string }) => {
        relay.kicked.push(s.id);
        relay.paths = relay.paths.filter((p: RelayPath) => p.source?.id !== s.id);
      },
    },
  };
  return relay;
}

const live = (name: string, id = `conn-${name}`): RelayPath => ({
  name: `bustin/${name}`, ready: true, source: { type: "rtmpConn", id }, tracks: ["H264", "MPEG-4 Audio"], bytesReceived: 1000,
});

const why = (d: Decision) => (d.allow ? undefined : d.reason);
const keyOf = (streamKey: string) => streamKey.split("?key=")[1]!;

test("making a channel: name rules, one per member, and a wallet for the streamer", () => {
  const { bustin, store, events } = setup();
  const made = bustin.createChannel(player("u1"), { name: "  Zug_Zug ", title: "  hello   world ", category: "Casino" });
  assert.equal(made.channel.name, "zug_zug");
  assert.equal(made.channel.title, "hello world");
  assert.match(made.streamKey, /^zug_zug\?key=[\w-]{43}$/);
  assert.equal(made.overlayKey.length, 43);
  assert.notEqual(made.channel.keyHash, keyOf(made.streamKey), "only the hash is stored");
  assert.ok(store.player("u1"), "entered in the casino");
  assert.equal(events("channel.create").length, 1);
  assert.equal(JSON.stringify(events("channel.create")), JSON.stringify(events("channel.create")).replace(keyOf(made.streamKey), ""), "the key is never logged");

  const refused = (fn: () => unknown, status: number) => assert.throws(fn, (e) => e instanceof BustinError && e.status === status);
  refused(() => bustin.createChannel(player("u1"), { name: "other" }), 409);
  refused(() => bustin.createChannel(player("u2"), { name: "zug_zug" }), 409);
  refused(() => bustin.createChannel(player("u2"), { name: "ab" }), 400);
  refused(() => bustin.createChannel(player("u2"), { name: "has space" }), 400);
  refused(() => bustin.createChannel(player("u2"), { name: "dashboard" }), 400);
  refused(() => bustin.createChannel(player("u2"), { name: "fine", category: "Cooking" }), 400);
  refused(() => bustin.createChannel(player("u2"), { name: "fine", title: "x".repeat(141) }), 400);
});

test("editing a channel logs what changed, and the emote prefix is set once", () => {
  const { bustin, events } = setup();
  bustin.createChannel(player("u1"), { name: "zug" });
  bustin.createChannel(player("u2"), { name: "bob" });
  bustin.editChannel("u1", { title: "New title", subPrice: 2_000, emotePrefix: "zug" });
  const e = events("channel.edit")[0]!;
  assert.deepEqual(e.data.after, { title: "New title", subPrice: 2_000, emotePrefix: "zug" });
  assert.deepEqual(e.data.before, { title: "", subPrice: 5_000, emotePrefix: null });
  bustin.editChannel("u1", { title: "New title" });
  assert.equal(events("channel.edit").length, 1, "no change, no event");
  assert.throws(() => bustin.editChannel("u1", { emotePrefix: "zz" }), /already set/);
  assert.throws(() => bustin.editChannel("u2", { emotePrefix: "zug" }), /taken/);
  assert.throws(() => bustin.editChannel("u2", { emotePrefix: "Zu1" }), /lowercase/);
  assert.throws(() => bustin.editChannel("u2", { subPrice: 999 }), /Sub prices/);
  assert.throws(() => bustin.editChannel("u2", { subPrice: 50_001 }), /Sub prices/);
  assert.throws(() => bustin.editChannel("u3", { title: "x" }), /Make your channel/);
});

test("the publish check: right key, not disabled, under the live limit", async () => {
  const relay = fakeRelay();
  const { bustin, events } = setup({ relay: relay.api });
  const keys: Record<string, string> = {};
  for (let i = 1; i <= 7; i++) keys[`c${i}x`] = keyOf(bustin.createChannel(player(`u${i}`), { name: `c${i}x` }).streamKey);
  const pub = (channel: string, key = keys[channel]!) => bustin.publish({ channel, key, ip: "9.9.9.9", protocol: "rtmp", id: "x" });

  assert.deepEqual(pub("c1x", "wrong"), { allow: false, status: 401, reason: "key" });
  assert.deepEqual(pub("c1x", ""), { allow: false, status: 401, reason: "key" });
  assert.deepEqual(pub("nope"), { allow: false, status: 404, reason: "unknown-channel" });
  for (const n of ["c1x", "c2x", "c3x", "c4x", "c5x"]) assert.equal(pub(n).allow, true, n);
  assert.deepEqual(pub("c6x"), { allow: false, status: 403, reason: "full" }, "pending ones count before the poller sees them");
  assert.equal(pub("c1x").allow, true, "a channel reconnecting doesn't count against itself");

  relay.paths = ["c1x", "c2x", "c3x", "c4x", "c5x"].map((n) => live(n));
  await bustin.poll();
  assert.equal(bustin.live().length, 5);
  assert.equal(why(pub("c6x")), "full");
  relay.paths = relay.paths.slice(1);
  await bustin.poll();
  assert.equal(pub("c6x").allow, true, "a slot opened");

  await bustin.setDisabled("admin", "u7", true);
  assert.equal(why(pub("c7x")), "disabled");
  const logged = events("relay.publish");
  assert.ok(logged.every((e) => e.data.ip === "9.9.9.9" && typeof e.data.allowed === "boolean"));
  assert.deepEqual(logged.filter((e) => !e.data.allowed).map((e) => e.data.reason), ["key", "key", "unknown-channel", "full", "full", "disabled"]);
});

test("the poller starts and ends broadcasts, and logs both", async () => {
  const relay = fakeRelay();
  const { bustin, events, now } = setup({ relay: relay.api });
  bustin.createChannel(player("u1"), { name: "zug", title: "First stream", category: "Games" });
  const seen: string[] = [];
  bustin.onLive((e) => seen.push(`${e.type}:${e.channel.name}`));

  relay.paths = [live("zug"), { ...live("other"), ready: false }, { name: "live", ready: true, source: null, tracks: [], bytesReceived: 0 }];
  await bustin.poll();
  await bustin.poll();
  assert.equal(events("stream.start").length, 1, "started once");
  assert.deepEqual(events("stream.start")[0]!.data.tracks, ["H264", "MPEG-4 Audio"]);
  assert.equal(events("stream.start")[0]!.data.title, "First stream");

  bustin.beat("v1", "u1");
  bustin.beat("v2", "u1");
  assert.equal(bustin.viewers("u1"), 2);
  now.t += 80_000;
  bustin.beat("v1", "u1");
  assert.equal(bustin.viewers("u1"), 1, "v2 stopped beating");

  relay.paths = [{ ...live("zug"), bytesReceived: 5_000_000 }];
  await bustin.poll();
  relay.paths = [];
  now.t += 10_000;
  await bustin.poll();
  const end = events("stream.end")[0]!;
  assert.equal(end.data.reason, "ended");
  assert.equal(end.data.durationMs, 90_000);
  assert.equal(end.data.peakViewers, 2);
  assert.equal(end.data.bytesReceived, 5_000_000);
  assert.deepEqual(seen, ["start:zug", "end:zug"]);
  assert.equal(bustin.live().length, 0);
  assert.equal(bustin.channel("u1")!.lastLiveAt, now.t);
});

test("resetting the key, disabling and admin ending kick the stream with the reason", async () => {
  const relay = fakeRelay();
  const { bustin, events } = setup({ relay: relay.api });
  const old = keyOf(bustin.createChannel(player("u1"), { name: "zug" }).streamKey);
  relay.paths = [live("zug", "a")];
  await bustin.poll();

  const fresh = keyOf(await bustin.resetKey("u1"));
  assert.deepEqual(relay.kicked, ["a"]);
  await bustin.poll();
  assert.equal(events("stream.end")[0]!.data.reason, "key-reset");
  assert.equal(why(bustin.publish({ channel: "zug", key: old, ip: "", protocol: "rtmp", id: null })), "key");
  assert.equal(bustin.publish({ channel: "zug", key: fresh, ip: "", protocol: "rtmp", id: null }).allow, true);

  relay.paths = [live("zug", "b")];
  await bustin.poll();
  await bustin.endStream("admin", "u1");
  await bustin.poll();
  assert.equal(events("stream.end")[1]!.data.reason, "admin");
  assert.equal(events("stream.kick")[0]!.data.adminId, "admin");
  await assert.rejects(bustin.endStream("admin", "u1"), /isn't live/);

  relay.paths = [live("zug", "c")];
  await bustin.poll();
  await bustin.setDisabled("admin", "u1", true);
  await bustin.poll();
  assert.equal(events("stream.end")[2]!.data.reason, "admin");
  assert.equal(events("channel.disable").length, 1);
});

test("relay API failures keep the live state and are logged once a minute", async () => {
  const relay = fakeRelay();
  const { bustin, events, now } = setup({ relay: relay.api });
  bustin.createChannel(player("u1"), { name: "zug" });
  relay.paths = [live("zug")];
  await bustin.poll();
  relay.fail = true;
  await bustin.poll();
  await bustin.poll();
  assert.equal(bustin.live().length, 1, "still live while the API is down");
  assert.equal(events("relay.api.error").length, 1);
  now.t += 61_000;
  await bustin.poll();
  assert.equal(events("relay.api.error").length, 2);
});

test("overlay keys, follows and settings", () => {
  const { bustin, events } = setup();
  const { overlayKey } = bustin.createChannel(player("u1"), { name: "zug" });
  assert.equal(bustin.channelForOverlay(overlayKey)?.name, "zug");
  const next = bustin.resetOverlay("u1");
  assert.equal(bustin.channelForOverlay(overlayKey), undefined);
  assert.equal(bustin.channelForOverlay(next)?.name, "zug");
  assert.equal(bustin.channelForOverlay(""), undefined);

  bustin.follow("v1", "u1", true);
  bustin.follow("v1", "u1", true);
  assert.deepEqual(bustin.store.followers("u1"), ["v1"]);
  assert.throws(() => bustin.follow("u1", "u1", true), /your own/);
  bustin.follow("v1", "u1", false);
  assert.deepEqual(events("follow").length, 1);
  assert.deepEqual(events("unfollow").length, 1);

  assert.equal(bustin.settings().bustinMaxLive, 5);
  bustin.setSettings("admin", { bustinMaxLive: 3, bustinHouseCutBp: 500 });
  assert.equal(bustin.setting("bustinMaxLive"), 3);
  assert.throws(() => bustin.setSettings("admin", { bustinMaxLive: 0 }), /from 1 to 20/);
  assert.throws(() => bustin.setSettings("admin", { bustinSubMin: 60_000 }), /lowest sub price/);
});

test("the MediaMTX API client reads paths and kicks connections as the portal", async () => {
  const calls: { url: string; method: string; auth: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", auth: (init.headers as Record<string, string>).Authorization! });
    if (url.includes("/paths/list")) {
      return new Response(JSON.stringify({ items: [{ name: "bustin/zug", ready: true, source: { type: "rtmpConn", id: "abc" }, tracks: ["H264"], bytesReceived: 42 }] }));
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;
  const api = mediamtxApi("http://100.1.2.3:9997/", "s3cret", fetcher);
  assert.deepEqual(await api.paths(), [{ name: "bustin/zug", ready: true, source: { type: "rtmpConn", id: "abc" }, tracks: ["H264"], bytesReceived: 42 }]);
  await api.kick({ type: "rtmpConn", id: "abc" });
  assert.equal(calls[0]!.url, "http://100.1.2.3:9997/v3/paths/list?itemsPerPage=1000");
  assert.equal(calls[1]!.url, "http://100.1.2.3:9997/v3/rtmpconns/kick/abc");
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[0]!.auth, `Basic ${Buffer.from("portal:s3cret").toString("base64")}`);
  await assert.rejects(api.kick({ type: "mystery", id: "x" }), /can't kick/);
});

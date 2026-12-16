import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadSigningKey, relayToken, verifyRelayToken } from "../src/core/jwt.ts";
import { createRelayAuthServer, decide, type PublishCheck } from "../src/portal/relay-auth.ts";
import { log, tempDir } from "./helpers.ts";

const SECRET = "a".repeat(64);
const NOW = 1_800_000_000_000;
const now = () => NOW;

function keys(t: Parameters<typeof tempDir>[0]) {
  const dir = tempDir(t);
  return { key: loadSigningKey(join(dir, "k.pem")), other: loadSigningKey(join(dir, "other.pem")) };
}

test("verifyRelayToken accepts our tokens and refuses forged, expired and mangled ones", (t) => {
  const { key, other } = keys(t);
  const good = relayToken(key, "u1", [{ action: "read", path: "live" }], 60, NOW);
  assert.deepEqual(verifyRelayToken(key, good, NOW), { sub: "u1", exp: NOW / 1000 + 60, permissions: [{ action: "read", path: "live" }] });
  assert.equal(verifyRelayToken(key, good, NOW + 60_000), null, "expired");
  assert.equal(verifyRelayToken(other, good, NOW), null, "another key");
  const forged = relayToken(other, "u1", [{ action: "read", path: "live" }], 60, NOW);
  assert.equal(verifyRelayToken(key, forged, NOW), null);
  const [h, , s] = good.split(".");
  const body = Buffer.from(JSON.stringify({ sub: "u1", exp: NOW / 1000 + 9999, mediamtx_permissions: [{ action: "publish", path: "live" }] })).toString("base64url");
  assert.equal(verifyRelayToken(key, `${h}.${body}.${s}`, NOW), null, "changed claims");
  for (const junk of ["", "a.b", "a.b.c", "....", good + "x"]) assert.equal(verifyRelayToken(key, junk, NOW), null, junk);
});

test("reads need a token for that exact path, and expire with it", (t) => {
  const { key } = keys(t);
  const o = { key, secret: SECRET, now };
  const live = relayToken(key, "u1", [{ action: "read", path: "live" }], 60, NOW);
  assert.deepEqual(decide(o, { action: "read", path: "live", token: live, protocol: "hls" }), { allow: true, expireAt: NOW / 1000 + 60 });
  assert.equal(decide(o, { action: "read", path: "live", password: live, protocol: "hls" }).allow, true, "token as password");
  assert.equal(decide(o, { action: "read", path: "bustin/zug", token: live }).allow, false, "other path");
  assert.equal(decide(o, { action: "read", path: "live" }).allow, false, "no token");
  const chan = relayToken(key, "u1", [{ action: "read", path: "bustin/zug" }], 60, NOW);
  assert.equal(decide(o, { action: "read", path: "bustin/zug", token: chan }).allow, true);
  const publishOnly = relayToken(key, "s", [{ action: "publish", path: "live" }], 60, NOW);
  assert.equal(decide(o, { action: "read", path: "live", token: publishOnly }).allow, false);
  assert.equal(decide(o, { action: "read", path: "other", token: live }).allow, false, "unknown path");
});

test("PolfwackTV publishing needs the streamer's token over SRT", (t) => {
  const { key } = keys(t);
  const o = { key, secret: SECRET, now };
  const token = relayToken(key, "streamer", [{ action: "publish", path: "live" }], 60, NOW);
  assert.equal(decide(o, { action: "publish", path: "live", protocol: "srt", user: "streamer", password: token }).allow, true);
  assert.equal(decide(o, { action: "publish", path: "live", protocol: "rtmp", password: token }).allow, false, "RTMP");
  const reader = relayToken(key, "u", [{ action: "read", path: "live" }], 60, NOW);
  assert.equal(decide(o, { action: "publish", path: "live", protocol: "srt", password: reader }).allow, false);
});

test("Bustin.tv publishing goes to the channel check, over RTMP only", (t) => {
  const { key } = keys(t);
  const calls: unknown[] = [];
  const publish: PublishCheck = (p) => {
    calls.push(p);
    return p.key === "right" ? { allow: true } : { allow: false, status: 401, reason: "key" };
  };
  const o = { key, secret: SECRET, now, publish };
  assert.equal(decide(o, { action: "publish", path: "bustin/zug", protocol: "rtmp", query: "key=right", ip: "1.2.3.4", id: "c1" }).allow, true);
  assert.deepEqual(calls[0], { channel: "zug", key: "right", ip: "1.2.3.4", protocol: "rtmp", id: "c1" });
  assert.deepEqual(decide(o, { action: "publish", path: "bustin/zug", protocol: "rtmp", query: "key=wrong" }), { allow: false, status: 401, reason: "key" });
  assert.equal(decide(o, { action: "publish", path: "bustin/zug", protocol: "srt", query: "key=right" }).allow, false, "SRT");
  assert.equal(decide(o, { action: "publish", path: "bustin/Zug", protocol: "rtmp", query: "key=right" }).allow, false, "bad name");
  assert.equal(decide({ key, secret: SECRET, now }, { action: "publish", path: "bustin/zug", protocol: "rtmp", query: "key=right" }).allow, false, "no check");
});

test("the API is only for the portal, and other actions are refused", (t) => {
  const { key } = keys(t);
  const o = { key, secret: SECRET, now };
  assert.equal(decide(o, { action: "api", user: "portal", password: SECRET }).allow, true);
  assert.equal(decide(o, { action: "api", user: "portal", password: "b".repeat(64) }).allow, false);
  assert.equal(decide(o, { action: "api", user: "admin", password: SECRET }).allow, false);
  assert.equal(decide(o, { action: "api" }).allow, false);
  for (const action of ["playback", "metrics", "pprof", "", undefined]) assert.equal(decide(o, { action, path: "live" }).allow, false);
});

test("the listener answers only at its secret address, with MediaMTX's status codes", async (t) => {
  const { key } = keys(t);
  const server = createRelayAuthServer({ key, secret: SECRET, log, now });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(base + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  const token = relayToken(key, "u1", [{ action: "read", path: "live" }], 60, NOW);

  const ok = await post(`/relay-auth/${SECRET}`, { action: "read", path: "live", token });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { expireAt: new Date((NOW / 1000 + 60) * 1000).toISOString() });
  assert.equal((await post(`/relay-auth/${SECRET}`, { action: "read", path: "live" })).status, 401);
  assert.equal((await post(`/relay-auth/${SECRET}`, { action: "api", user: "x" })).status, 403);
  assert.equal((await post(`/relay-auth/${"b".repeat(64)}`, { action: "read", path: "live", token })).status, 404, "wrong secret");
  assert.equal((await post("/relay-auth/", { action: "read" })).status, 404);
  assert.equal((await fetch(`${base}/relay-auth/${SECRET}`)).status, 404, "GET");
  assert.equal((await post(`/relay-auth/${SECRET}`, "{not json")).status, 400);
});

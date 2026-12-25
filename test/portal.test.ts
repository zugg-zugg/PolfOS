import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import Database from "better-sqlite3";
import { parseSettings } from "../src/core/config.ts";
import { loadSigningKey, relayToken } from "../src/core/jwt.ts";
import { Store } from "../src/core/store.ts";
import { Casino } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";
import { BlackjackGame } from "../src/casino/blackjack-game.ts";
import { MinesGame } from "../src/casino/mines-game.ts";
import { BackshotChat } from "../src/casino/backshot-chat.ts";
import { HiloGame } from "../src/casino/hilo-game.ts";
import { BackshotGame } from "../src/casino/backshot-game.ts";
import { BackshotStats } from "../src/casino/backshot-stats.ts";
import { BackshotTournaments } from "../src/casino/backshot-tournament.ts";
import { BackshotStreams } from "../src/portal/backshot-routes.ts";
import { Discord } from "../src/portal/discord.ts";
import { CHANNEL_COOLDOWN_MS, createPortalServer, STREAM_TOKEN_TTL_S } from "../src/portal/server.ts";
import { Bustin, type RelayPath } from "../src/bustin/bustin.ts";
import { BustinChat } from "../src/bustin/chat.ts";
import { BustinEmotes } from "../src/bustin/emotes.ts";
import { BustinMoney } from "../src/bustin/money.ts";
import { RECHECK_MS, Viewers } from "../src/portal/viewers.ts";
import { log, makePng, tempDir } from "./helpers.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Library } from "../src/core/library.ts";

/** A media folder holding empty files at these paths. */
function makeLibrary(dir: string, files: string[]): Library {
  const root = join(dir, "media");
  for (const f of files) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), "");
  }
  return new Library(root);
}

const GUILD = "100000000000000001";
const ROLE = "200000000000000002";
const STREAM = "https://relay.example.test:8443/live/index.m3u8";

interface FakeUser {
  id: string;
  name: string;
  roles: string[];
  member: boolean;
  nitro?: boolean;
  booster?: boolean;
}

/** Discord's token and member endpoints, enough for the login flow. */
async function fakeDiscord(t: TestContext) {
  const users = new Map<string, FakeUser>(); // by code and by access token
  const refresh = new Map<string, FakeUser>(); // refresh tokens, single use like Discord's
  const calls = { refresh: 0, revoke: 0 };
  let down = false;
  let n = 0;
  const issue = (u: FakeUser) => {
    n++;
    users.set(`access-${n}`, u);
    refresh.set(`refresh-${n}`, u);
    return { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer" };
  };
  const read = async (req: IncomingMessage) => {
    let s = "";
    for await (const c of req) s += c;
    return new URLSearchParams(s);
  };
  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (down) return json(503, { message: "down" });
    if (req.headers.authorization?.startsWith("Basic ") !== true && req.url!.startsWith("/oauth2")) {
      return json(401, { error: "invalid_client" });
    }
    if (req.url === "/oauth2/token") {
      const p = await read(req);
      if (p.get("grant_type") === "authorization_code") {
        const u = users.get(p.get("code")!);
        return u ? json(200, issue(u)) : json(400, { error: "invalid_grant" });
      }
      calls.refresh++;
      const u = refresh.get(p.get("refresh_token")!);
      refresh.delete(p.get("refresh_token")!);
      return u ? json(200, issue(u)) : json(400, { error: "invalid_grant" });
    }
    if (req.url === "/oauth2/token/revoke") {
      calls.revoke++;
      refresh.delete((await read(req)).get("token")!);
      return json(200, {});
    }
    if (req.url === `/users/@me/guilds/${GUILD}/member`) {
      const u = users.get(req.headers.authorization!.replace("Bearer ", ""));
      if (!u) return json(401, { message: "401: Unauthorized" });
      if (!u.member) return json(404, { message: "Unknown Guild" });
      return json(200, { nick: null, avatar: null, roles: u.roles, premium_since: u.booster ? "2026-01-01T00:00:00Z" : null, user: { id: u.id, username: u.name, global_name: u.name, avatar: null } });
    }
    if (req.url === "/users/@me") {
      const u = users.get(req.headers.authorization!.replace("Bearer ", ""));
      return u ? json(200, { id: u.id, username: u.name, premium_type: u.nitro ? 2 : 0 }) : json(401, {});
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    setDown: (d: boolean) => void (down = d),
    /** A login code for this user, as Discord would hand the browser. */
    code(u: FakeUser) {
      users.set(`code-${u.id}`, u);
      return `code-${u.id}`;
    },
  };
}

async function start(t: TestContext, adminRoleId?: string, media?: string[], withCasino = false) {
  const discordFake = await fakeDiscord(t);
  // Not tempDir(): on Windows the database must be closed before its folder can go.
  const dir = mkdtempSync(join(tmpdir(), "portal-test-"));
  const dbFile = join(dir, "db.sqlite");
  const store = new Store(dbFile);
  const cleanup: (() => void)[] = [];
  t.after(() => {
    for (const fn of cleanup) fn();
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const clock = { now: Date.now() };
  const discord = new Discord({
    clientId: "300000000000000003",
    clientSecret: "client-secret",
    redirectUri: "https://watch.example.test/auth/callback",
    guildId: GUILD,
    api: discordFake.api,
  });
  const key = loadSigningKey(join(dir, "key.pem"));
  const casinoStore = withCasino ? new CasinoStore(":memory:") : undefined;
  if (casinoStore) cleanup.push(() => casinoStore.close());
  const casino = casinoStore && new Casino({ store: casinoStore, log, now: () => clock.now });
  const mines = casinoStore && casino && new MinesGame({ store: casinoStore, casino, log, now: () => clock.now });
  const hilo = casinoStore && casino && new HiloGame({ store: casinoStore, casino, log, now: () => clock.now });
  const blackjack = casinoStore && casino && new BlackjackGame({ store: casinoStore, casino, log, now: () => clock.now });
  // Bustin.tv rides on the casino. The fake relay reports whatever relayPaths holds.
  const relayPaths: RelayPath[] = [];
  const bustin = casinoStore && casino && new Bustin({ casino, casinoStore, log, now: () => clock.now, relay: { paths: async () => relayPaths, kick: async () => {} } });
  const money = bustin && casinoStore && new BustinMoney({ bustin, casinoStore, now: () => clock.now });
  const chat = bustin && money && new BustinChat({ bustin, money, log, now: () => clock.now });
  const emotes = bustin && money && new BustinEmotes({ bustin, money, dir: join(dir, "emotes"), now: () => clock.now });
  if (chat && emotes) chat.setEmotes(emotes.lookup);
  const backshotStats = casinoStore && new BackshotStats({ store: casinoStore, now: () => clock.now });
  const backshotGame = casinoStore && casino && backshotStats && new BackshotGame({ store: casinoStore, casino, stats: backshotStats, log, now: () => clock.now });
  const backshot =
    backshotGame && backshotStats && casinoStore
      ? {
          game: backshotGame,
          stats: backshotStats,
          streams: new BackshotStreams(backshotGame),
          chat: new BackshotChat({ store: casinoStore, game: backshotGame, log, now: () => clock.now }),
          tournaments: new BackshotTournaments({ store: casinoStore, casino: casino!, game: backshotGame, stats: backshotStats, log, now: () => clock.now }),
        }
      : undefined;
  const server = createPortalServer({
    store,
    discord,
    viewers: new Viewers({ store, discord, roleId: ROLE, adminRoleId, secret: "client-secret", log, now: () => clock.now }),
    key,
    settings: parseSettings("{}"),
    log,
    publicUrl: "https://watch.example.test",
    streamUrl: STREAM,
    now: () => clock.now,
    library: media && makeLibrary(dir, media),
    casino,
    mines,
    hilo,
    blackjack,
    bustin: bustin && money && chat && emotes ? { bustin, money, chat, emotes, rtmpUrl: "rtmp://relay.example.test/bustin" } : undefined,
    backshot,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(path: string, { cookie = "", method = "GET", body = undefined as unknown, xrw = true, headers = {} as Record<string, string> } = {}) {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        cookie,
        ...headers,
        ...(xrw && method !== "GET" ? { "X-Requested-With": "fetch" } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, location: res.headers.get("location"), cookies: res.headers.getSetCookie(), json, text, headers: res.headers };
  }

  /** Logs a user in through the whole flow and returns their session cookie. */
  async function login(u: FakeUser): Promise<string> {
    const start = await call("/auth/login");
    const state = new URL(start.location!).searchParams.get("state")!;
    const stateCookie = start.cookies[0]!.split(";")[0]!;
    const back = await call(`/auth/callback?code=${discordFake.code(u)}&state=${state}`, { cookie: stateCookie });
    assert.equal(back.location, "/");
    return back.cookies.find((c) => c.startsWith("pwtv_session="))!.split(";")[0]!;
  }

  return { store, dbFile, clock, key, call, login, base, discord: discordFake, bustin, relayPaths, backshot, casinoStore };
}

const user = (id: string, roles = [ROLE], member = true): FakeUser => ({ id, name: `User ${id}`, roles, member });

test("logging in sends the viewer to Discord and back, with a session", async (t) => {
  const { call, login } = await start(t);
  const go = await call("/auth/login");
  assert.equal(go.status, 302);
  const url = new URL(go.location!);
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(url.searchParams.get("scope"), "identify guilds.members.read");
  assert.equal(url.searchParams.get("redirect_uri"), "https://watch.example.test/auth/callback");
  assert.match(go.cookies[0]!, /^pwtv_state=[\w-]{32}; HttpOnly; SameSite=Lax; Path=\/auth; Max-Age=600; Secure$/);

  const cookie = await login(user("400000000000000004"));
  assert.match(cookie, /^pwtv_session=[\w-]{43}$/);
  const me = await call("/api/me", { cookie });
  assert.equal(me.status, 200);
  assert.equal(me.json.name, "User 400000000000000004");
  assert.match(me.json.avatar, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/\d\.png$/);
  assert.equal(me.json.watchedSeconds, 0);
});

test("a wrong or missing state is refused, so a login can't be forced on someone", async (t) => {
  const { call, discord } = await start(t);
  const code = discord.code(user("400000000000000004"));
  assert.equal((await call(`/auth/callback?code=${code}&state=abc`)).location, "/?login=expired");
  assert.equal((await call(`/auth/callback?code=${code}&state=abc`, { cookie: "pwtv_state=xyz" })).location, "/?login=expired");
  assert.equal((await call("/auth/callback?error=access_denied")).location, "/?login=cancelled");
});

test("people without the role, or outside the server, can't log in", async (t) => {
  const { call, discord } = await start(t);
  const attempt = async (u: FakeUser) => {
    const go = await call("/auth/login");
    const state = new URL(go.location!).searchParams.get("state")!;
    const back = await call(`/auth/callback?code=${discord.code(u)}&state=${state}`, { cookie: go.cookies[0]!.split(";")[0]! });
    assert.ok(!back.cookies.some((c) => c.startsWith("pwtv_session=") && !c.startsWith("pwtv_session=;")));
    return back.location;
  };
  assert.equal(await attempt(user("500000000000000005", ["999"])), "/?login=no-role");
  assert.equal(await attempt(user("600000000000000006", [ROLE], false)), "/?login=not-member");
  assert.equal(discord.calls.revoke, 2, "Discord's access is handed back straight away");
});

test("every API route needs a session, and changes need the fetch header", async (t) => {
  const { call, login } = await start(t);
  for (const path of ["/api/me", "/api/stream", "/api/now", "/api/guide", "/api/help"]) {
    assert.equal((await call(path)).status, 401, path);
  }
  assert.equal((await call("/api/vote-skip", { method: "POST" })).status, 401);
  const cookie = await login(user("400000000000000004"));
  assert.equal((await call("/api/watching", { method: "POST", cookie, body: { playing: true }, xrw: false })).status, 403);
  assert.equal((await call("/api/nope", { cookie })).status, 404);
});

test("the stream token is signed for the relay, read-only, and lasts an hour", async (t) => {
  const { call, login, clock } = await start(t);
  const cookie = await login(user("400000000000000004"));
  const s = (await call("/api/stream", { cookie })).json;
  assert.equal(s.url, STREAM);
  assert.equal(s.expiresAt, clock.now + STREAM_TOKEN_TTL_S * 1000);

  const jwks = (await call("/.well-known/jwks.json")).json;
  const [header, payload, signature] = s.token.split(".");
  const h = JSON.parse(Buffer.from(header, "base64url").toString());
  const jwk = jwks.keys.find((k: { kid: string }) => k.kid === h.kid);
  assert.equal(h.alg, "ES256");
  assert.equal(jwk.alg, "ES256");
  assert.equal(jwk.d, undefined, "the private part is never published");
  const ok = verify("sha256", Buffer.from(`${header}.${payload}`), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
  assert.ok(ok);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.deepEqual(claims.mediamtx_permissions, [{ action: "read", path: "live" }]);
  assert.equal(claims.sub, "400000000000000004");
  assert.equal(claims.exp - claims.iat, 3600);
});

test("a publish token for the streamer fits in an SRT stream ID", async (t) => {
  const key = loadSigningKey(join(tempDir(t), "key.pem"));
  const token = relayToken(key, "streamer", [{ action: "publish", path: "live" }], 24 * 3600);
  assert.ok(`publish:live:streamer:${token}`.length <= 512);
});

test("the signing key is created once and reused", (t) => {
  const file = join(tempDir(t), "key.pem");
  assert.equal(loadSigningKey(file).kid, loadSigningKey(file).kid);
});

test("the role is checked again, and losing it ends the session", async (t) => {
  const { call, login, clock, discord, store } = await start(t);
  const u = user("400000000000000004");
  const cookie = await login(u);

  clock.now += RECHECK_MS + 1000;
  const [a, b] = await Promise.all([call("/api/me", { cookie }), call("/api/now", { cookie })]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(discord.calls.refresh, 1, "two requests at once refresh the token once");

  clock.now += RECHECK_MS + 1000;
  discord.setDown(true);
  assert.equal((await call("/api/me", { cookie })).status, 200, "Discord down: a recently checked viewer keeps watching");
  clock.now += 61 * 60_000;
  assert.equal((await call("/api/me", { cookie })).status, 401, "but not for more than an hour");

  discord.setDown(false);
  const again = await login(u);
  u.roles = [];
  clock.now += RECHECK_MS + 1000;
  const gone = await call("/api/me", { cookie: again });
  assert.equal(gone.status, 401);
  assert.ok(gone.cookies.some((c) => c.startsWith("pwtv_session=;")), "the browser's cookie is cleared");
  assert.equal(store.portalWatchers(0).length, 0);
});

test("Discord's refresh token is stored encrypted", async (t) => {
  const { login, dbFile } = await start(t);
  await login(user("400000000000000004"));
  const db = new Database(dbFile, { readonly: true });
  const row = db.prepare("SELECT id, refresh_token FROM portal_sessions").get() as { id: string; refresh_token: string };
  db.close();
  assert.doesNotMatch(row.refresh_token, /refresh-/);
  assert.match(row.id, /^[0-9a-f]{64}$/, "the session ID itself is stored only as a hash");
});

test("watch time adds up only while playing, and votes need viewers", async (t) => {
  const { call, login, clock, store } = await start(t);
  store.enqueue("Movies/Alien.mkv", "u");
  store.enqueue("Movies/Heat.mkv", "u");
  store.advance(store.player().playId);
  const cookies = [];
  for (const id of ["400000000000000004", "500000000000000005", "600000000000000006"]) cookies.push(await login(user(id)));
  const [a, b, c] = cookies as [string, string, string];

  assert.equal((await call("/api/vote-skip", { method: "POST", cookie: a })).status, 409, "not watching yet");
  for (const cookie of [a, b, c]) await call("/api/watching", { method: "POST", cookie, body: { playing: true } });
  clock.now += 30_000;
  await call("/api/watching", { method: "POST", cookie: a, body: { playing: true } });
  assert.equal((await call("/api/me", { cookie: a })).json.watchedSeconds, 30);
  clock.now += 5 * 60_000;
  await call("/api/watching", { method: "POST", cookie: a, body: { playing: true } });
  assert.equal((await call("/api/me", { cookie: a })).json.watchedSeconds, 30, "a long gap isn't counted");

  // b and c report again, so all three are watching.
  for (const cookie of [b, c]) await call("/api/watching", { method: "POST", cookie, body: { playing: true } });
  const now = (await call("/api/now", { cookie: a })).json;
  assert.equal(now.title, "Alien");
  assert.deepEqual(now.upNext, ["Heat"]);
  assert.equal(now.viewers, 3);
  assert.deepEqual(now.votes, { votes: 0, needed: 2, mine: false });

  assert.deepEqual((await call("/api/vote-skip", { method: "POST", cookie: a })).json, { votes: 1, needed: 2, passed: false });
  assert.equal((await call("/api/now", { cookie: a })).json.votes.mine, true);
  assert.deepEqual((await call("/api/vote-skip", { method: "POST", cookie: b })).json, { votes: 2, needed: 2, passed: true });
  assert.equal(store.player().path, "Movies/Heat.mkv");
});

test("help lists the bot's commands and who may use them", async (t) => {
  const { call, login } = await start(t);
  const cookie = await login(user("400000000000000004"));
  const help = (await call("/api/help", { cookie })).json as { name: string; who: string; options: unknown[] }[];
  const by = (name: string) => help.find((h) => h.name === name)!;
  assert.equal(by("/vote-skip").who, "watchers");
  assert.equal(by("/skip").who, "dj");
  assert.equal(by("/playlist load").who, "dj");
  assert.equal(by("/flagged list").who, "manage");
  assert.equal(by("/add").who, "everyone");
  assert.deepEqual(by("/add").options, [{ name: "file", description: "Start typing to search", required: true }]);
});

test("pages carry a strict policy that allows only the relay for video", async (t) => {
  const { call } = await start(t);
  const page = await call("/");
  assert.equal(page.status, 200);
  const csp = page.headers.get("content-security-policy")!;
  assert.match(csp, /connect-src 'self' https:\/\/relay\.example\.test:8443/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal((await call("/vendor/hls.min.js")).status, 200);
  assert.equal((await call("/../package.json")).status, 404);
});

test("page files are checked before each use: an ETag, and a 304 when unchanged", async (t) => {
  const { call } = await start(t);
  const first = await call("/app.js");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-cache");
  const etag = first.headers.get("etag")!;
  assert.match(etag, /^"[\w-]{27}"$/);
  const again = await call("/app.js", { headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304);
  assert.equal(again.text, "");
  assert.equal(again.headers.get("etag"), etag);
  assert.equal((await call("/app.js", { headers: { "If-None-Match": '"stale"' } })).status, 200);
  assert.notEqual((await call("/portal.css")).headers.get("etag"), etag, "each file has its own tag");
  assert.ok((await call("/vendor/hls.min.js")).headers.get("etag"));
});

test("every file the watch page refers to is served", async (t) => {
  const { call } = await start(t);
  const paths = new Set<string>();
  for (const file of ["/", "/app.js", "/tv.js", "/help.js", "/portal.css"]) {
    const body = (await call(file)).text;
    for (const m of body.matchAll(/["'(]\.?(\/(?:img|vendor)\/[\w.-]+|\/[\w-]+\.(?:js|css))["')]/g)) paths.add(m[1]!);
    for (const m of body.matchAll(/from "\.\/([\w-]+\.js)"/g)) paths.add(`/${m[1]}`);
    for (const m of body.matchAll(/url\("(img\/[\w.-]+)"\)/g)) paths.add(`/${m[1]}`);
  }
  // The logos are added by the owner; the page falls back to a placeholder without them.
  paths.delete("/img/PWTV.png");
  paths.delete("/img/PWTV-XMAS.png");
  assert.ok(paths.size > 15, `found only ${[...paths].join(" ")}`);
  for (const path of paths) assert.equal((await call(path)).status, 200, path);
});

/** Opens a messenger event stream and collects its events. */
async function events(t: TestContext, base: string, cookie: string, path = "/api/im/events") {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const res = await fetch(`${base}${path}`, { headers: { cookie }, signal: controller.signal });
  const got: { event: string; data: any }[] = [];
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (event) got.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      // aborted
    }
  })();
  const waitFor = async (event: string, count = 1) => {
    for (let i = 0; i < 100; i++) {
      if (got.filter((e) => e.event === event).length >= count) return got.filter((e) => e.event === event);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no ${event} event`);
  };
  return { res, got, waitFor, close: () => controller.abort() };
}

test("the buddy list shows everyone with access, and who is online", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  let list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.me, "400000000000000004");
  assert.deepEqual(list.json.buddies.map((x: any) => [x.id, x.online]), [["400000000000000004", false], ["500000000000000005", false]]);

  const streamB = await events(t, base, b);
  assert.equal(streamB.res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  await streamB.waitFor("buddies");
  list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.buddies.find((x: any) => x.id === "500000000000000005").online, true);

  await call("/api/im/away", { cookie: b, method: "POST", body: { message: "  at the movies  " } });
  list = await call("/api/im/buddies", { cookie: a });
  assert.equal(list.json.buddies.find((x: any) => x.id === "500000000000000005").away, "at the movies");

  // Logging off ends the stream, so they show as offline.
  await call("/api/logout", { cookie: b, method: "POST" });
  for (let i = 0; i < 50 && list.json.buddies.length > 1; i++) {
    await new Promise((r) => setTimeout(r, 20));
    list = await call("/api/im/buddies", { cookie: a });
  }
  // With no session left, they are no longer a buddy at all.
  assert.deepEqual(list.json.buddies.map((x: any) => x.id), ["400000000000000004"]);
});

test("messages are delivered live, kept for later, and marked read", async (t) => {
  const { call, login, base, store, clock } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);

  const sent = await call("/api/im/send", { cookie: a, method: "POST", body: { to: "500000000000000005", body: " hi there\r\nsecond line " } });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.message.body, "hi there\nsecond line");
  assert.equal(sent.json.away, null);
  const [live] = await streamB.waitFor("message");
  assert.deepEqual([live!.data.from, live!.data.body], ["400000000000000004", "hi there\nsecond line"]);

  assert.deepEqual((await call("/api/im/buddies", { cookie: b })).json.unread, [{ from: "400000000000000004", count: 1 }]);
  const convo = await call("/api/im/conversation?with=400000000000000004", { cookie: b });
  assert.deepEqual(convo.json.map((m: any) => m.body), ["hi there\nsecond line"]);
  await call("/api/im/read", { cookie: b, method: "POST", body: { from: "400000000000000004" } });
  assert.deepEqual((await call("/api/im/buddies", { cookie: b })).json.unread, []);

  // An away message comes back to the sender as an automatic reply.
  await call("/api/im/away", { cookie: b, method: "POST", body: { message: "brb" } });
  assert.equal((await call("/api/im/send", { cookie: a, method: "POST", body: { to: "500000000000000005", body: "you there?" } })).json.away, "brb");

  // Old messages are deleted after 30 days.
  clock.now += 31 * 24 * 3600_000;
  assert.equal(store.pruneMessages(clock.now - 30 * 24 * 3600_000), 2);
});

test("messages are checked: length, recipient, rate and the session", async (t) => {
  const { call, login } = await start(t);
  const a = await login(user("400000000000000004"));
  await login(user("500000000000000005"));
  const send = (body: unknown, cookie = a, xrw = true) => call("/api/im/send", { cookie, method: "POST", body, xrw });
  assert.equal((await send({ to: "500000000000000005", body: "   " })).status, 400);
  assert.equal((await send({ to: "500000000000000005", body: "x".repeat(1001) })).status, 400);
  assert.equal((await send({ to: "400000000000000004", body: "me" })).status, 400);
  assert.equal((await send({ to: "600000000000000006", body: "who?" })).status, 404);
  assert.equal((await send({ to: "not-an-id", body: "x" })).status, 400);
  assert.equal((await send({ to: "500000000000000005", body: "x" }, "")).status, 401);
  assert.equal((await send({ to: "500000000000000005", body: "x" }, a, false)).status, 403);
  assert.equal((await call("/api/im/events")).status, 401);
  let last = 200;
  for (let i = 0; i < 21; i++) last = (await send({ to: "500000000000000005", body: `m${i}` })).status;
  assert.equal(last, 429);
});

test("invisible people look offline to others, but not to themselves", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);
  await streamB.waitFor("buddies");
  assert.deepEqual((await call("/api/im/invisible", { cookie: b, method: "POST", body: { invisible: true } })).json, { invisible: true });
  const seenByA = (await call("/api/im/buddies", { cookie: a })).json.buddies.find((x: any) => x.id === "500000000000000005");
  assert.equal(seenByA.online, false);
  assert.equal(seenByA.invisible, false, "others aren't told");
  const self = (await call("/api/im/buddies", { cookie: b })).json.buddies.find((x: any) => x.id === "500000000000000005");
  assert.equal(self.invisible, true);
  assert.equal((await call("/api/me", { cookie: b })).json.invisible, true);
});

test("the lobby keeps history and reaches everyone live", async (t) => {
  const { call, login, base } = await start(t);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const streamB = await events(t, base, b);
  const sent = await call("/api/lobby/say", { cookie: a, method: "POST", body: { body: "  hello room  " } });
  assert.equal(sent.json.body, "hello room");
  assert.equal(sent.json.name, "User 400000000000000004");
  const [got] = await streamB.waitFor("lobby");
  assert.equal(got!.data.body, "hello room");
  assert.deepEqual((await call("/api/lobby", { cookie: b })).json.map((m: any) => m.body), ["hello room"]);
  assert.equal((await call("/api/lobby/say", { cookie: a, method: "POST", body: { body: "  " } })).status, 400);
});

test("anyone can change the channel, once a minute, and it switches right away", async (t) => {
  const { call, login, store, clock } = await start(t);
  store.createPlaylist("Cartoons", ["Toons/Duck.mkv", "Toons/Cat.mkv"]);
  store.createPlaylist("Movies", ["Movies/Alien.mkv"]);
  store.createPlaylist("Empty", []);
  store.enqueue("Shows/Pilot.mkv", "u");
  store.advance(store.player().playId);
  const a = await login(user("400000000000000004"));

  const list = (await call("/api/channels", { cookie: a })).json;
  assert.equal(list.active, null);
  assert.deepEqual(list.channels.map((c: any) => c.name), ["Cartoons", "Movies"], "empty playlists aren't channels");

  assert.equal((await call("/api/channel", { cookie: a, method: "POST", body: { name: "Empty" } })).status, 404);
  assert.equal((await call("/api/channel", { cookie: a, method: "POST", body: { name: "Nope" } })).status, 404);
  assert.deepEqual((await call("/api/channel", { cookie: a, method: "POST", body: { name: "cartoons" } })).json, { active: "Cartoons" });
  assert.equal(store.player().playlist, "Cartoons");
  assert.equal(store.player().path, "Toons/Duck.mkv", "the new channel starts now, not after this video");
  assert.equal((await call("/api/now", { cookie: a })).json.playlist, "Cartoons");

  const b = await login(user("500000000000000005"));
  const soon = await call("/api/channel", { cookie: b, method: "POST", body: { name: "Movies" } });
  assert.equal(soon.status, 429);
  assert.match(soon.json.error, /Try again in 60 seconds/);
  clock.now += CHANNEL_COOLDOWN_MS;
  assert.equal((await call("/api/channel", { cookie: b, method: "POST", body: { name: "Movies" } })).status, 200);
  assert.equal(store.player().path, "Movies/Alien.mkv");
  clock.now += CHANNEL_COOLDOWN_MS;
  assert.equal((await call("/api/channel", { cookie: b, method: "POST", body: { name: "Movies" } })).status, 409, "already on it");
  assert.deepEqual((await call("/api/channel", { cookie: b, method: "POST", body: { name: null } })).json, { active: null });
  assert.equal((await call("/api/lobby", { cookie: a })).json.at(-1).body, "User 500000000000000005 changed the channel to Shuffle (the whole library).");
});

test("reports skip and flag the video, up to the hourly limit, and wait for the bot", async (t) => {
  const { call, login, store, clock } = await start(t);
  for (const f of ["A", "B", "C", "D", "E"]) store.enqueue(`Movies/${f}.mkv`, "u");
  store.advance(store.player().playId);
  const a = await login(user("400000000000000004"));
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Other" } })).status, 400, "Other needs words");
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Bogus" } })).status, 400);
  for (let i = 0; i < 3; i++) {
    const r = await call("/api/report", { cookie: a, method: "POST", body: { reason: "Won't play" } });
    assert.deepEqual(r.json, { skipped: true, limit: 3 });
  }
  const playing = store.player().path;
  const over = await call("/api/report", { cookie: a, method: "POST", body: { reason: "Other", detail: "green faces" } });
  assert.deepEqual(over.json, { skipped: false, limit: 3 });
  assert.equal(store.player().path, playing, "kept playing");
  assert.equal(store.flags().length, 3);
  const reports = store.unpostedReports(10);
  assert.equal(reports.length, 4);
  assert.equal(reports[3]!.reason, "Other: green faces");
  clock.now += 3600_001;
  assert.equal((await call("/api/report", { cookie: a, method: "POST", body: { reason: "Wrong video" } })).json.skipped, true);
});

test("the Control Panel is for the admin role only, and records who did what", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN);
  store.enqueue("Movies/A.mkv", "u");
  store.enqueue("Movies/B.mkv", "u");
  store.advance(store.player().playId);
  const viewer = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  assert.equal((await call("/api/me", { cookie: viewer })).json.admin, false);
  assert.equal((await call("/api/me", { cookie: admin })).json.admin, true);
  assert.equal((await call("/api/admin/overview", { cookie: viewer })).status, 403);
  assert.equal((await call("/api/admin/player", { cookie: viewer, method: "POST", body: { action: "skip" } })).status, 403);
  assert.equal(store.player().path, "Movies/A.mkv");

  assert.equal((await call("/api/admin/overview", { cookie: admin })).json.player.title, "A");
  assert.equal((await call("/api/admin/player", { cookie: admin, method: "POST", body: { action: "skip" } })).status, 200);
  assert.equal(store.player().path, "Movies/B.mkv");
  const set = await call("/api/admin/settings", { cookie: admin, method: "POST", body: { voteSkipRatio: 0.25, reportSkipsPerHour: 1 } });
  assert.deepEqual(set.json, { voteSkipRatio: 0.25, reportSkipsPerHour: 1 });
  const audit = (await call("/api/admin/audit", { cookie: admin })).json;
  assert.deepEqual(audit.map((r: any) => r.action), ["setting", "setting", "skip"]);
  assert.equal(audit[2].name, "User 500000000000000005");
  assert.equal((await call("/api/admin/settings", { cookie: admin, method: "POST", body: { voteSkipRatio: null } })).json.voteSkipRatio, 0.5);
});

test("admins can browse the library's folders and add a whole one to a playlist", async (t) => {
  const ADMIN = "900000000000000009";
  const media = ["TV/Show/S1/E1.mkv", "TV/Show/S1/E2.mkv", "TV/Show/S2/E1.mkv", "TV/Other/A.mp4", "Movies/Heat.mkv"];
  const { call, login, store } = await start(t, ADMIN, media);
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  const viewer = await login(user("400000000000000004"));
  assert.equal((await call("/api/admin/folders", { cookie: viewer })).status, 403);

  const top = (await call("/api/admin/folders", { cookie: admin })).json;
  assert.deepEqual(top.folders.map((f: any) => [f.path, f.videos]), [["Movies", 1], ["TV", 4]]);
  const show = (await call("/api/admin/folders?dir=TV/Show", { cookie: admin })).json;
  assert.deepEqual(show.folders.map((f: any) => [f.name, f.videos]), [["S1", 2], ["S2", 1]]);
  assert.equal(show.videos, 3);
  assert.equal((await call("/api/admin/folders?dir=../etc", { cookie: admin })).status, 404);

  assert.equal((await call("/api/admin/playlists/create", { cookie: admin, method: "POST", body: { name: "Shows", paths: [] } })).status, 200);
  const added = await call("/api/admin/playlists/append-folder", { cookie: admin, method: "POST", body: { name: "Shows", folder: "TV/Show/" } });
  assert.deepEqual(added.json, { added: 3 });
  assert.deepEqual(store.playlistItems("Shows"), ["TV/Show/S1/E1.mkv", "TV/Show/S1/E2.mkv", "TV/Show/S2/E1.mkv"]);
  assert.equal((await call("/api/admin/playlists/append-folder", { cookie: admin, method: "POST", body: { name: "Shows", folder: "Nope" } })).status, 400);
});

test("the casino: Discord name and perks, starting chips, drops, and admin-only settings", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const player = await login({ ...user("400000000000000004"), nitro: true, booster: true });
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));

  const lobby = (await call("/api/casino/enter", { method: "POST", cookie: player })).json;
  assert.equal(lobby.me.name, "User 400000000000000004");
  assert.equal(lobby.me.nitro, true);
  assert.equal(lobby.me.booster, true);
  assert.equal(lobby.me.balance, 20_000);
  assert.equal(lobby.visits, 1);

  const punch = (await call("/api/casino/daily", { method: "POST", cookie: player })).json;
  assert.deepEqual([punch.day, punch.reward, punch.boosterBonus, punch.xp], [1, 2000, 1000, 200], "boosters get the extra bonus and double XP");
  assert.equal((await call("/api/casino/daily", { method: "POST", cookie: player })).status, 409, "once per 24 hours");
  assert.equal((await call("/api/casino/daily", { cookie: player })).json.ready, false);

  const table = (await call("/api/casino/plinkko", { cookie: player })).json;
  assert.equal(table.tables.medium[10].length, 11);
  const drop = (await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 100, rows: 10, risk: "medium" } })).json;
  assert.equal(drop.path.length, 10);
  assert.equal(drop.balance, 20_000 + punch.total - 100 + drop.payout + (drop.bonus?.amount ?? 0));
  assert.equal((await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 10 ** 9, rows: 10, risk: "medium" } })).status, 409);
  assert.equal((await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 1, rows: 20, risk: "medium" } })).status, 400);
  const bets = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(bets[0].serverSeed, null, "the server seed stays secret until rotated");
  await call("/api/casino/seeds/rotate", { method: "POST", cookie: player, body: {} });
  assert.match((await call("/api/casino/bets", { cookie: player })).json[0].serverSeed, /^[0-9a-f]{64}$/);

  for (const path of ["/api/admin/casino", "/api/admin/casino/events"]) assert.equal((await call(path, { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/settings", { method: "POST", cookie: player, body: { maxPayout: 5 } })).status, 403);

  const saved = await call("/api/admin/casino/settings", { method: "POST", cookie: admin, body: { startingCredits: 500, maxPayout: 1000 } });
  assert.equal(saved.json.startingCredits, 500);
  assert.equal((await call("/api/admin/casino/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  const granted = await call("/api/admin/casino/grant", { method: "POST", cookie: admin, body: { userId: "400000000000000004", amount: 50, reason: "test" } });
  assert.equal(granted.status, 200);
  assert.deepEqual(store.adminLog(10).map((a) => a.action).sort(), ["casino grant", "casino setting", "casino setting"]);

  // The theme and seasons: admin only, confirmed, and in the admin history.
  assert.equal((await call("/api/admin/casino/theme", { method: "POST", cookie: player, body: { theme: "christmas" } })).status, 403);
  assert.equal((await call("/api/admin/casino/theme", { method: "POST", cookie: admin, body: { theme: "christmas" } })).status, 200);
  assert.equal((await call("/api/casino/theme", { cookie: player })).json.theme, "christmas");
  assert.equal((await call("/api/admin/casino/season/end", { method: "POST", cookie: player, body: { confirm: true } })).status, 403);
  assert.equal((await call("/api/admin/casino/season/end", { method: "POST", cookie: admin, body: {} })).status, 400, "needs confirming");
  const ended = (await call("/api/admin/casino/season/end", { method: "POST", cookie: admin, body: { confirm: true } })).json;
  assert.equal(ended.season.winnerName, "User 400000000000000004");
  assert.equal((await call("/api/casino/plinkko/drop", { method: "POST", cookie: player, body: { amount: 1, rows: 10, risk: "medium" } })).status, 409);
  const seasons = (await call("/api/casino/seasons", { cookie: player })).json;
  assert.equal(seasons.current, null);
  assert.equal((await call(`/api/casino/season?id=${seasons.past[0].id}`, { cookie: player })).json.standings.length, 1);
  const season = { name: "Season 2027", endsAt: Date.now() + 30 * 24 * 3600_000, startingCredits: 700 };
  assert.equal((await call("/api/admin/casino/season", { method: "POST", cookie: admin, body: season })).status, 400, "starting now resets everyone: needs confirming");
  assert.equal((await call("/api/admin/casino/season", { method: "POST", cookie: player, body: { ...season, confirm: true } })).status, 403);
  const started = await call("/api/admin/casino/season", { method: "POST", cookie: admin, body: { ...season, confirm: true } });
  assert.equal(started.json.state, "active");
  assert.equal((await call("/api/casino/lobby", { cookie: player })).json.me.balance, 700);
  assert.equal((await call("/api/admin/casino/reminders", { method: "POST", cookie: admin, body: { hours: [24, 1] } })).json.hours.join(), "24,1");
  assert.deepEqual((await call("/api/casino/notices", { method: "POST", cookie: player })).json, { banner: null, notice: null });
  assert.deepEqual(store.adminLog(10).map((a) => a.action).filter((a) => /theme|season|reminders/.test(a)).sort(), ["casino reminders", "casino season end", "casino season start", "casino theme"]);
  const panel = (await call("/api/admin/casino", { cookie: admin })).json;
  assert.equal(panel.players.length, 1);
  assert.equal(panel.takings.all[0].bets, 1);
  assert.deepEqual(panel.books.mismatched, []);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  assert.ok(events.some((e: any) => e.type === "bet.settled" && e.data.ip));
});

test("Mines on the portal: a round over HTTP, resume, admin-only settings and takings", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store, clock } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const state = (await call("/api/casino/mines", { cookie: player })).json;
  assert.equal(state.enabled, true);
  assert.equal(state.houseEdgeBp, 100);
  assert.equal(state.tables["3"].length, 23);
  assert.equal(state.round, null);
  const started = await call("/api/casino/mines/start", { method: "POST", cookie: player, body: { amount: 100, mines: 3 } });
  assert.equal(started.status, 200);
  assert.equal(started.json.balance, 19_900);
  assert.equal(started.json.mineTiles, undefined);
  // A reload brings the round back, still without the layout.
  const resumed = (await call("/api/casino/mines", { cookie: player })).json;
  assert.equal(resumed.round.id, started.json.id);
  assert.ok(!JSON.stringify(resumed).includes("mineTiles"));
  assert.equal((await call("/api/casino/mines/start", { method: "POST", cookie: player, body: { amount: 100, mines: 3 } })).status, 409);
  assert.equal((await call("/api/casino/seeds/rotate", { method: "POST", cookie: player, body: {} })).status, 409);
  assert.equal((await call("/api/casino/mines/reveal", { method: "POST", cookie: player, body: { tile: 99 } })).status, 400);
  // Turn tiles until the round ends or two are safe, then cash out.
  let r: any = started.json;
  for (let tile = 0; r.status === "open" && r.revealed.length < 2; tile++) {
    clock.now += 300;
    r = (await call("/api/casino/mines/reveal", { method: "POST", cookie: player, body: { roundId: started.json.id, tile } })).json;
  }
  if (r.status === "open") r = (await call("/api/casino/mines/cashout", { method: "POST", cookie: player, body: {} })).json;
  assert.notEqual(r.status, "open");
  assert.equal(r.result.mineTiles.length, 3);
  const auto = await call("/api/casino/mines/auto", { method: "POST", cookie: player, body: { amount: 10, mines: 1, tiles: [0, 1] } });
  assert.equal(auto.status, 200);
  const bets = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(bets[0].game, "mines");

  for (const path of ["/api/admin/casino/mines"]) assert.equal((await call(path, { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/mines/settings", { method: "POST", cookie: player, body: { enabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/mines/close", { method: "POST", cookie: player, body: { roundId: 1 } })).status, 403);
  const saved = await call("/api/admin/casino/mines/settings", { method: "POST", cookie: admin, body: { enabled: 0, maxBet: 500 } });
  assert.equal(saved.json.enabled, 0);
  assert.equal(saved.json.maxBet, 500);
  assert.equal((await call("/api/admin/casino/mines/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  assert.equal((await call("/api/casino/mines/start", { method: "POST", cookie: player, body: { amount: 10, mines: 3 } })).status, 403);
  assert.deepEqual(store.adminLog(10).map((a) => a.action).sort(), ["mines setting", "mines setting"]);
  const panel = (await call("/api/admin/casino/mines", { cookie: admin })).json;
  assert.equal(panel.takings.all.bets, 2);
  assert.deepEqual(panel.open, []);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  const types = events.map((e: any) => e.type);
  for (const type of ["mines.start", "mines.reveal", "settings.mines.enabled", "bet.rejected"]) assert.ok(types.includes(type), type);
  assert.ok(events.some((e: any) => e.type === "mines.start" && e.data.ip));
});

test("Hilo on the portal: a round over HTTP, a called shot, resume, admin-only settings and takings", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store, clock } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const state = (await call("/api/casino/hilo", { cookie: player })).json;
  assert.equal(state.enabled, true);
  assert.equal(state.shot.costBp, 2500);
  assert.equal(state.shot.table[0].mark, 2);
  assert.equal(state.round, null);
  const started = await call("/api/casino/hilo/start", { method: "POST", cookie: player, body: { amount: 100, shot: 2 } });
  assert.equal(started.status, 200);
  assert.equal(started.json.balance, 20_000 - 125);
  assert.equal(started.json.cards.length, 1);
  // A reload brings the round back, still with only the face-up card.
  const resumed = (await call("/api/casino/hilo", { cookie: player })).json;
  assert.equal(resumed.round.id, started.json.id);
  assert.equal(resumed.round.cards.length, 1);
  assert.equal((await call("/api/casino/hilo/start", { method: "POST", cookie: player, body: { amount: 100 } })).status, 409);
  assert.equal((await call("/api/casino/seeds/rotate", { method: "POST", cookie: player, body: {} })).status, 409);
  assert.equal((await call("/api/casino/hilo/guess", { method: "POST", cookie: player, body: { guess: "sideways" } })).status, 400);
  assert.equal((await call("/api/casino/hilo/skip", { method: "POST", cookie: player, body: {} })).status, 409, "no skips before the mark");
  // Guess the likelier side until the round ends, or the mark is hit and it can be cashed out.
  let r: any = started.json;
  while (r.status === "open" && !r.canCashOut) {
    clock.now += 300;
    const g = r.options.reduce((a: any, o: any) => (o.ways > a.ways ? o : a));
    r = (await call("/api/casino/hilo/guess", { method: "POST", cookie: player, body: { roundId: r.id, guess: g.guess } })).json;
  }
  if (r.status === "open") r = (await call("/api/casino/hilo/cashout", { method: "POST", cookie: player, body: {} })).json;
  assert.notEqual(r.status, "open");
  assert.equal(r.result.staked, 125);
  const bets = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(bets[0].game, "hilo");
  assert.equal(bets[0].detail.shot.mark, 2);

  for (const path of ["/api/admin/casino/hilo"]) assert.equal((await call(path, { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/hilo/settings", { method: "POST", cookie: player, body: { enabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/hilo/close", { method: "POST", cookie: player, body: { roundId: 1 } })).status, 403);
  const saved = await call("/api/admin/casino/hilo/settings", { method: "POST", cookie: admin, body: { enabled: 0, shotCostBp: 5000 } });
  assert.equal(saved.json.enabled, 0);
  assert.equal(saved.json.shotCostBp, 5000);
  assert.equal((await call("/api/admin/casino/hilo/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  assert.equal((await call("/api/casino/hilo/start", { method: "POST", cookie: player, body: { amount: 10 } })).status, 403);
  assert.deepEqual(store.adminLog(10).map((a) => a.action).sort(), ["hilo setting", "hilo setting"]);
  const panel = (await call("/api/admin/casino/hilo", { cookie: admin })).json;
  assert.equal(panel.takings.all.bets, 1);
  assert.equal(panel.shots.all.rounds, 1);
  assert.deepEqual(panel.open, []);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  const types = events.map((e: any) => e.type);
  for (const type of ["hilo.start", "settings.hilo.enabled", "bet.rejected"]) assert.ok(types.includes(type), type);
  assert.ok(types.includes("hilo.guess") || types.includes("hilo.bust"), "the first guess was logged, right or wrong");
  assert.ok(events.some((e: any) => e.type === "hilo.start" && e.data.ip));
});

test("Blackjack on the portal: rounds over HTTP, the hole card stays hidden, admin-only settings", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store, clock } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const state = (await call("/api/casino/blackjack", { cookie: player })).json;
  assert.equal(state.enabled, true);
  assert.equal(state.round, null);
  assert.equal((await call("/api/casino/blackjack/start", { method: "POST", cookie: player, body: { amount: 0 } })).status, 400);
  assert.equal((await call("/api/casino/blackjack/act", { method: "POST", cookie: player, body: { action: "fold" } })).status, 400);
  assert.equal((await call("/api/casino/blackjack/act", { method: "POST", cookie: player, body: { action: "hit" } })).status, 409);
  // Play rounds (standing, declining insurance) until one stays open after the deal, then check the hole card is hidden.
  let sawOpen = false;
  for (let i = 0; i < 20; i++) {
    clock.now += 300;
    let r = (await call("/api/casino/blackjack/start", { method: "POST", cookie: player, body: { amount: 10 } })).json;
    if (r.status === "open") {
      sawOpen = true;
      assert.equal(r.dealer.length, 1);
      const resumed = (await call("/api/casino/blackjack", { cookie: player })).json;
      assert.equal(resumed.round.id, r.id);
      assert.equal(resumed.round.dealer.length, 1, "a reload doesn't show the hole card");
      assert.equal((await call("/api/casino/blackjack/start", { method: "POST", cookie: player, body: { amount: 10 } })).status, 409);
      assert.equal((await call("/api/casino/seeds/rotate", { method: "POST", cookie: player, body: {} })).status, 409);
    }
    while (r.status === "open") {
      clock.now += 300;
      const action = r.actions.includes("decline") ? "decline" : "stand";
      r = (await call("/api/casino/blackjack/act", { method: "POST", cookie: player, body: { roundId: r.id, action } })).json;
    }
    assert.ok(r.result);
    assert.ok(r.dealer.length >= 2, "the hole card shows once the round is over");
    if (sawOpen) break;
  }
  assert.ok(sawOpen);
  const bets = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(bets[0].game, "blackjack");

  assert.equal((await call("/api/admin/casino/blackjack", { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/blackjack/settings", { method: "POST", cookie: player, body: { enabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/blackjack/close", { method: "POST", cookie: player, body: { roundId: 1 } })).status, 403);
  const saved = await call("/api/admin/casino/blackjack/settings", { method: "POST", cookie: admin, body: { enabled: 0, maxBet: 500 } });
  assert.equal(saved.json.enabled, 0);
  assert.equal(saved.json.maxBet, 500);
  assert.equal((await call("/api/admin/casino/blackjack/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  clock.now += 300;
  assert.equal((await call("/api/casino/blackjack/start", { method: "POST", cookie: player, body: { amount: 10 } })).status, 403);
  assert.deepEqual(store.adminLog(10).map((a) => a.action).sort(), ["blackjack setting", "blackjack setting"]);
  const panel = (await call("/api/admin/casino/blackjack", { cookie: admin })).json;
  assert.ok(panel.takings.all.bets >= 1);
  assert.deepEqual(panel.open, []);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  const types = events.map((e: any) => e.type);
  for (const type of ["blackjack.start", "blackjack.end", "settings.blackjack.enabled", "bet.rejected"]) assert.ok(types.includes(type), type);
  // While a round was open, no event carried the hole card: every blackjack.start shows only the up card.
  assert.ok(events.filter((e: any) => e.type === "blackjack.start").every((e: any) => e.data.dealer === undefined && typeof e.data.dealerUp === "number"));
});

test("Keno on the portal: bets settle on the server, and its settings are admin-only and audited", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const info = (await call("/api/casino/keno", { cookie: player })).json;
  assert.equal(info.enabled, true);
  assert.deepEqual(info.risks, ["classic", "low", "medium", "high"]);
  assert.equal(info.tables.high[10].length, 11);
  assert.equal(info.drawMs, 1500);
  const bet = await call("/api/casino/keno/bet", { method: "POST", cookie: player, body: { amount: 100, picks: [1, 2, 3, 4, 5], risk: "high", requestId: "r-1" } });
  assert.equal(bet.status, 200);
  assert.equal(bet.json.drawn.length, 10);
  assert.equal(bet.json.balance, 20_000 - 100 + bet.json.payout);
  assert.equal((await call("/api/casino/keno/bet", { method: "POST", cookie: player, body: { amount: 1, picks: [1, 1], risk: "high" } })).status, 400);
  assert.equal((await call("/api/casino/keno/bet", { method: "POST", cookie: player, body: { amount: 1, picks: [1], risk: "wild" } })).status, 400);
  assert.equal((await call("/api/casino/keno/bet", { method: "POST", cookie: player, body: { amount: 10 ** 9, picks: [1], risk: "low" } })).status, 409);
  const history = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(history[0].game, "keno");
  assert.deepEqual(history[0].detail.drawn, bet.json.drawn);

  assert.equal((await call("/api/admin/casino/keno", { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/keno/settings", { method: "POST", cookie: player, body: { kenoEnabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/keno/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  assert.equal((await call("/api/admin/casino/keno/settings", { method: "POST", cookie: admin, body: { kenoMinPicks: 9, kenoMaxPicks: 2 } })).status, 400);
  const saved = await call("/api/admin/casino/keno/settings", { method: "POST", cookie: admin, body: { kenoEnabled: 0, kenoMaxBet: 500 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.kenoMaxBet, 500);
  assert.deepEqual(store.adminLog(10).map((a) => a.action), ["keno setting", "keno setting"]);
  assert.equal((await call("/api/casino/keno/bet", { method: "POST", cookie: player, body: { amount: 1, picks: [1], risk: "low" } })).status, 403);

  const panel = (await call("/api/admin/casino/keno", { cookie: admin })).json;
  assert.equal(panel.settings.kenoEnabled, 0);
  assert.equal(panel.defaults.kenoEnabled, 1);
  assert.deepEqual([panel.takings.all.bets, panel.takings.all.wagered], [1, 100]);
  assert.equal(panel.tops.high[9], 10_000 * 10_000);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  assert.ok(events.some((e: any) => e.type === "bet.settled" && e.data.game === "keno" && e.data.requestId === "r-1" && e.data.ip));
  assert.ok(events.some((e: any) => e.type === "bet.rejected" && e.data.reason === "disabled"));
  assert.ok(events.some((e: any) => e.type === "settings.kenoMaxBet" && e.userId === "500000000000000005"));
});

test("Bayou Big Wheel on the portal: bets and the daily free spin settle on the server, and its settings are admin-only and audited", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const info = (await call("/api/casino/bayou", { cookie: player })).json;
  assert.equal(info.enabled, true);
  assert.equal(info.wheel.length, 54);
  assert.equal(info.freeSpin.ready, true);
  assert.equal((await call("/api/casino/bayou/free", { cookie: player })).json.ready, true);

  const bet = await call("/api/casino/bayou/bet", { method: "POST", cookie: player, body: { chips: { crawfish: 100, gator: 50 }, requestId: "b-1" } });
  assert.equal(bet.status, 200);
  assert.ok(bet.json.spins.length === 1 || bet.json.spins.length === 4);
  assert.equal(bet.json.balance, 20_000 - 150 + bet.json.payout + (bet.json.bonus?.amount ?? 0));
  assert.equal((await call("/api/casino/bayou/bet", { method: "POST", cookie: player, body: { chips: { freespin: 10 } } })).status, 400);
  assert.equal((await call("/api/casino/bayou/bet", { method: "POST", cookie: player, body: { chips: {} } })).status, 400);
  assert.equal((await call("/api/casino/bayou/bet", { method: "POST", cookie: player, body: { chips: { crawfish: 10 ** 9 } } })).status, 409);

  const free = await call("/api/casino/bayou/free", { method: "POST", cookie: player, body: {} });
  assert.equal(free.status, 200);
  assert.ok(free.json.payout >= 250);
  assert.equal(free.json.freeSpin.ready, false);
  assert.equal((await call("/api/casino/bayou/free", { method: "POST", cookie: player, body: {} })).status, 409);
  const history = (await call("/api/casino/bets", { cookie: player })).json;
  assert.deepEqual(history.slice(0, 2).map((b: any) => b.game), ["bayou-free", "bayou"]);
  assert.equal(history[0].amount, 0);

  assert.equal((await call("/api/admin/casino/bayou", { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/bayou/settings", { method: "POST", cookie: player, body: { bayouEnabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/bayou/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  const saved = await call("/api/admin/casino/bayou/settings", { method: "POST", cookie: admin, body: { bayouEnabled: 0, bayouFreeGator: 1234 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(store.adminLog(10).map((a) => a.action), ["bayou setting", "bayou setting"]);
  assert.equal((await call("/api/casino/bayou/bet", { method: "POST", cookie: player, body: { chips: { crawfish: 1 } } })).status, 403);

  const panel = (await call("/api/admin/casino/bayou", { cookie: admin })).json;
  assert.equal(panel.settings.bayouFreeGator, 1234);
  assert.deepEqual([panel.takings.all.wheel.bets, panel.takings.all.wheel.wagered, panel.takings.all.free.bets], [1, 150, 1]);
  assert.ok(Math.abs(panel.returns.crawfish - 0.99) < 5e-5);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  assert.ok(events.some((e: any) => e.type === "bet.settled" && e.data.game === "bayou" && e.data.requestId === "b-1"));
  assert.ok(events.some((e: any) => e.type === "freespin.settled" && e.data.game === "bayou-free"));
  assert.ok(events.some((e: any) => e.type === "freespin.rejected" && e.data.reason === "notReady"));
});

test("Dice on the portal: bets settle on the server, and its settings are admin-only and audited", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const player = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: player });

  const info = (await call("/api/casino/dice", { cookie: player })).json;
  assert.deepEqual([info.enabled, info.minChance, info.maxChance, info.rollMs, info.outcomes], [true, 1, 9800, 500, 10_000]);
  const bet = await call("/api/casino/dice/bet", { method: "POST", cookie: player, body: { amount: 100, target: 5000, direction: "under", requestId: "r-1" } });
  assert.equal(bet.status, 200);
  assert.ok(Number.isInteger(bet.json.roll) && bet.json.roll >= 0 && bet.json.roll <= 9999);
  assert.equal(bet.json.won, bet.json.roll < 5000);
  assert.equal(bet.json.winMultiplierBp, 19_800);
  assert.equal(bet.json.balance, 20_000 - 100 + bet.json.payout);
  const bad = (body: Record<string, unknown>) => call("/api/casino/dice/bet", { method: "POST", cookie: player, body: { amount: 1, target: 5000, direction: "under", ...body } });
  assert.equal((await bad({ direction: "sideways" })).status, 400);
  assert.equal((await bad({ target: 10_000 })).status, 400);
  assert.equal((await bad({ target: 9999 })).status, 400);
  assert.equal((await bad({ amount: 10 ** 9 })).status, 409);
  const history = (await call("/api/casino/bets", { cookie: player })).json;
  assert.equal(history[0].game, "dice");
  assert.equal(history[0].detail.roll, bet.json.roll);

  assert.equal((await call("/api/admin/casino/dice", { cookie: player })).status, 403);
  assert.equal((await call("/api/admin/casino/dice/settings", { method: "POST", cookie: player, body: { diceEnabled: 0 } })).status, 403);
  assert.equal((await call("/api/admin/casino/dice/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  assert.equal((await call("/api/admin/casino/dice/settings", { method: "POST", cookie: admin, body: { diceMinChance: 9000, diceMaxChance: 100 } })).status, 400);
  const saved = await call("/api/admin/casino/dice/settings", { method: "POST", cookie: admin, body: { diceEnabled: 0, diceMaxBet: 500 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.diceMaxBet, 500);
  assert.deepEqual(store.adminLog(10).map((a) => a.action), ["dice setting", "dice setting"]);
  assert.equal((await bad({})).status, 403);

  const panel = (await call("/api/admin/casino/dice", { cookie: admin })).json;
  assert.equal(panel.settings.diceEnabled, 0);
  assert.equal(panel.defaults.diceEnabled, 1);
  assert.deepEqual([panel.takings.all.bets, panel.takings.all.wagered], [1, 100]);
  assert.equal(panel.maxChance, 9800);
  assert.equal(panel.topMultiplierBp, 99_000_000);
  const events = (await call("/api/admin/casino/events?after=0", { cookie: admin })).json;
  assert.ok(events.some((e: any) => e.type === "bet.settled" && e.data.game === "dice" && e.data.requestId === "r-1" && e.data.ip));
  assert.ok(events.some((e: any) => e.type === "bet.rejected" && e.data.reason === "disabled"));
  assert.ok(events.some((e: any) => e.type === "settings.diceMaxBet" && e.userId === "500000000000000005"));
});

test("Bustin.tv: a channel, its stream token, chat, chips, emotes and the admin routes", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, key, bustin, relayPaths, base } = await start(t, ADMIN, undefined, true);
  const streamer = await login(user("400000000000000004"));
  const viewer = await login(user("500000000000000005"));
  const admin = await login(user("600000000000000006", [ROLE, ADMIN]));
  const post = (path: string, cookie: string, body: unknown = {}) => call(path, { method: "POST", cookie, body });

  assert.equal((await call("/api/bustin/dashboard", { cookie: streamer })).json.channel, null);
  const made = (await post("/api/bustin/channel/create", streamer, { name: "Zug", title: "Hello", category: "Casino" })).json;
  assert.equal(made.name, "zug");
  assert.match(made.streamKey, /^zug\?key=/);
  const dash = (await call("/api/bustin/dashboard", { cookie: streamer })).json;
  assert.equal(dash.rtmpUrl, "rtmp://relay.example.test/bustin");
  assert.equal(dash.channel.title, "Hello");
  assert.equal(JSON.stringify(dash).includes(made.streamKey.split("=")[1]), false, "the key is shown once, at creation");

  const page = (await call("/api/bustin/channel?name=zug", { cookie: viewer })).json;
  assert.deepEqual([page.live, page.owner, page.canModerate, page.sub.price], [false, false, false, 5000]);
  assert.equal((await call("/api/bustin/channel?name=nobody", { cookie: viewer })).status, 404);

  const stream = (await call("/api/bustin/stream?name=zug", { cookie: viewer })).json;
  assert.equal(stream.url, "https://relay.example.test:8443/bustin/zug/index.m3u8");
  const { verifyRelayToken } = await import("../src/core/jwt.ts");
  assert.deepEqual(verifyRelayToken(key, stream.token)?.permissions, [{ action: "read", path: "bustin/zug" }]);

  relayPaths.push({ name: "bustin/zug", ready: true, source: { type: "rtmpConn", id: "c" }, tracks: ["H264"], bytesReceived: 0 });
  await bustin!.poll();
  assert.equal((await post("/api/bustin/watching", viewer, { channel: "zug" })).json.viewers, 1);
  const home = (await call("/api/bustin/home", { cookie: viewer })).json;
  assert.deepEqual(home.live.map((c: { name: string; viewers: number }) => [c.name, c.viewers]), [["zug", 1]]);

  assert.equal((await post("/api/bustin/chat/say", viewer, { channel: "zug", body: "hi!" })).json.body, "hi!");
  assert.equal((await call("/api/bustin/chat?channel=zug", { cookie: viewer })).json.at(-1).body, "hi!");
  assert.equal((await post("/api/bustin/chat/modes", viewer, { channel: "zug", slowS: 10 })).status, 403);
  assert.equal((await post("/api/bustin/chat/modes", streamer, { channel: "zug", slowS: 10 })).json.slowS, 10);

  await call("/api/casino/enter", { method: "POST", cookie: viewer });
  const gave = await post("/api/bustin/donate", viewer, { channel: "zug", amount: 1000, message: "busted" });
  assert.equal(gave.status, 200);
  assert.equal(gave.json.balance, 19_000);
  assert.equal((await post("/api/bustin/donate", streamer, { channel: "zug", amount: 1000 })).status, 400, "not to yourself");
  assert.equal((await post("/api/bustin/subscribe", viewer, { channel: "zug" })).json.sub.price, 5000);

  await post("/api/bustin/channel/edit", streamer, { emotePrefix: "zug" });
  const pngBytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBytes);
  pngBytes.write("IHDR", 12, "ascii");
  pngBytes.writeUInt32BE(28, 16);
  pngBytes.writeUInt32BE(28, 20);
  const up = (await post("/api/bustin/emote/upload", streamer, { name: "Lol", tier: "free", data: pngBytes.toString("base64") })).json;
  assert.equal(up.code, "zugLol");
  const img = await fetch(`${base}/bustin/emote/${up.id}`);
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${base}/bustin/emote/999`)).status, 404);
  assert.equal((await post("/api/bustin/emote/report", viewer, { id: up.id, reason: "meh" })).status, 200);

  assert.equal((await fetch(`${base}/bustin/overlay/events?key=wrong`)).status, 404);

  assert.equal((await call("/api/admin/bustin", { cookie: viewer })).status, 403);
  const panel = (await call("/api/admin/bustin", { cookie: admin })).json;
  assert.equal(panel.live[0].name, "zug");
  assert.equal(panel.reportedEmotes[0].code, "zugLol");
  assert.equal((await post("/api/admin/bustin/settings", admin, { bustinMaxLive: 3 })).json.bustinMaxLive, 3);
  const log = (await call("/api/admin/bustin/chat-log?channel=zug&q=hi", { cookie: admin })).json;
  assert.equal(log[0].body, "hi!");
  const newest = (await call("/api/admin/bustin/events", { cookie: admin })).json as { id: number }[];
  assert.ok(newest.length > 1 && newest[0]!.id > newest[1]!.id, "the newest come first");
  const older = (await call(`/api/admin/bustin/events?before=${newest[0]!.id}`, { cookie: admin })).json as { id: number }[];
  assert.equal(older[0]!.id, newest[1]!.id);
  const events = (await call("/api/admin/bustin/events?after=0", { cookie: admin })).json.map((e: { type: string }) => e.type);
  for (const type of ["bustin.channel.create", "bustin.stream.start", "bustin.chat.message", "bustin.donation", "bustin.sub", "bustin.emote.upload", "bustin.emote.report"]) {
    assert.ok(events.includes(type), type);
  }
  assert.equal((await post("/api/admin/bustin/disable", admin, { channel: "zug", disabled: true })).json.disabled, true);
  const history = (await call("/api/admin/audit", { cookie: admin })).json.map((r: { action: string }) => r.action);
  assert.ok(history.includes("bustin setting"));
  assert.ok(history.includes("bustin disable channel"));
});

test("Backshot Billiards: tables, a live match stream, presence, the clock, and admin-only settings in the admin history", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, base, store, clock, backshot } = await start(t, ADMIN, undefined, true);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const admin = await login(user("600000000000000006", [ROLE, ADMIN]));
  for (const c of [a, b]) await call("/api/casino/enter", { method: "POST", cookie: c });

  const info = (await call("/api/casino/backshot", { cookie: a })).json;
  assert.deepEqual([info.enabled, info.shotClockSeconds, info.forfeitSeconds, info.stats.rating, info.match], [true, 45, 180, 1000, null]);

  assert.equal((await call("/api/casino/backshot/open", { method: "POST", cookie: a, body: { wager: "dice", amount: 1 } })).status, 400);
  const table = (await call("/api/casino/backshot/open", { method: "POST", cookie: a, body: { wager: "winner", amount: 1000 } })).json;
  assert.equal(table.status, "open");
  assert.equal((await call("/api/casino/backshot", { cookie: b })).json.tables[0].id, table.id);

  // a watches their table; b joins and the stream tells a.
  const stream = await events(t, base, a, `/api/casino/backshot/events?id=${table.id}`);
  await stream.waitFor("match");
  const joined = await call("/api/casino/backshot/join", { method: "POST", cookie: b, body: { id: table.id } });
  assert.equal(joined.json.status, "playing");
  const seen = await stream.waitFor("match", 2);
  assert.equal(seen.at(-1)!.data.match.status, "playing");
  assert.equal(seen.at(-1)!.data.match.you, 0, "b joined, but a's stream shows a's own seat");
  const watcher = await events(t, base, admin, `/api/casino/backshot/events?id=${table.id}`);
  assert.equal((await watcher.waitFor("match"))[0]!.data.match.you, null);

  // b has no stream open, so b is away; a is here.
  backshot!.game.present("500000000000000005", false);
  let m = (await call(`/api/casino/backshot/match?id=${table.id}`, { cookie: a })).json;
  assert.equal(m.away[0], null, "a's stream is open");
  assert.notEqual(m.away[1], null);

  // The shooter places and breaks over HTTP; a bad shot is refused.
  const shooter = m.rack.turn === 0 ? a : b;
  assert.equal((await call("/api/casino/backshot/shoot", { method: "POST", cookie: shooter, body: { id: table.id, angle: 0, power: 2, spinX: 0, spinY: 0 } })).status, 409);
  assert.equal((await call("/api/casino/backshot/place", { method: "POST", cookie: shooter, body: { id: table.id, x: -0.6, y: 0 } })).status, 200);
  const shot = (await call("/api/casino/backshot/shoot", { method: "POST", cookie: shooter, body: { id: table.id, angle: 0, power: 1, spinX: 0, spinY: 0 } })).json;
  assert.ok(shot.result.frames.length > 0);
  assert.ok((await stream.waitFor("shot"))[0]!.data.result.frames.length > 0, "the stream gets the frames");
  assert.equal((await stream.waitFor("shot"))[0]!.data.match.you, 0);
  assert.equal((await watcher.waitFor("shot"))[0]!.data.match.you, null, "a spectator has no seat");
  assert.deepEqual((await call(`/api/casino/backshot/match/log?id=${table.id}`, { cookie: b })).json.map((l: { kind: string }) => l.kind), ["place", "shot"]);

  // b stays away for 3 minutes and forfeits.
  clock.now += 181_000;
  backshot!.game.tick();
  m = (await call(`/api/casino/backshot/match?id=${table.id}`, { cookie: a })).json;
  assert.deepEqual([m.status, m.winner, m.endReason], ["done", "400000000000000004", "away"]);
  const stats = (await call("/api/casino/backshot/stats?user=400000000000000004", { cookie: b })).json;
  assert.equal(stats.stats.wins, 1);
  assert.equal(stats.history[0].result, "win");
  assert.equal((await call("/api/casino/backshot/leaderboard", { cookie: b })).json[0].userId, "400000000000000004");

  // Admin only, and in the admin history.
  assert.equal((await call("/api/admin/casino/backshot", { cookie: a })).status, 403);
  assert.equal((await call("/api/admin/casino/backshot/settings", { method: "POST", cookie: a, body: { backshotFlagChips: 1 } })).status, 403);
  assert.equal((await call("/api/admin/casino/backshot/settings", { method: "POST", cookie: admin, body: { nope: 1 } })).status, 400);
  const saved = await call("/api/admin/casino/backshot/settings", { method: "POST", cookie: admin, body: { backshotFlagChips: 500 } });
  assert.equal(saved.json.backshotFlagChips, 500);
  const next = (await call("/api/casino/backshot/open", { method: "POST", cookie: b, body: { wager: "winner", amount: 600 } })).json;
  assert.equal((await call("/api/admin/casino/backshot", { cookie: admin })).json.tables[0].id, next.id);
  const voided = await call("/api/admin/casino/backshot/void", { method: "POST", cookie: admin, body: { id: next.id } });
  assert.equal(voided.json.status, "cancelled");
  assert.deepEqual(store.adminLog(10).map((x) => x.action).filter((x) => x.startsWith("backshot")).sort(), ["backshot setting", "backshot void match"]);
  stream.close();
  watcher.close();
});

test("Backshot table chat: anyone signed in can talk at a table, and only admins moderate, in the admin history", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, base, store } = await start(t, ADMIN, undefined, true);
  const a = await login(user("400000000000000004"));
  const c = await login(user("700000000000000007"));
  const admin = await login(user("600000000000000006", [ROLE, ADMIN]));
  await call("/api/casino/enter", { method: "POST", cookie: a });
  const table = (await call("/api/casino/backshot/open", { method: "POST", cookie: a, body: { wager: "winner", amount: 0 } })).json;

  const stream = await events(t, base, a, `/api/casino/backshot/events?id=${table.id}`);
  const said = await call("/api/casino/backshot/chat", { method: "POST", cookie: c, body: { id: table.id, text: "can I play next?" } });
  assert.equal(said.status, 200, "a spectator who never entered the casino can still chat");
  assert.equal((await stream.waitFor("chat"))[0]!.data.line.body, "can I play next?");
  const got = (await call(`/api/casino/backshot/chat?id=${table.id}`, { cookie: a })).json;
  assert.deepEqual([got.lines.length, got.moderator, got.timedOutUntil], [1, false, null]);
  assert.equal((await call(`/api/casino/backshot/chat?id=${table.id}`, { cookie: admin })).json.moderator, true);

  assert.equal((await call("/api/admin/casino/backshot/chat/delete", { method: "POST", cookie: a, body: { messageId: said.json.id } })).status, 403);
  assert.equal((await call("/api/admin/casino/backshot/chat/delete", { method: "POST", cookie: admin, body: { messageId: said.json.id } })).status, 200);
  assert.equal((await stream.waitFor("chat-delete"))[0]!.data.id, said.json.id);
  assert.equal((await call("/api/admin/casino/backshot/chat/timeout", { method: "POST", cookie: admin, body: { userId: "700000000000000007", seconds: 3600 } })).status, 200);
  const refused = await call("/api/casino/backshot/chat", { method: "POST", cookie: c, body: { id: table.id, text: "hello?" } });
  assert.equal(refused.status, 403);
  assert.ok((await call(`/api/casino/backshot/chat?id=${table.id}`, { cookie: c })).json.timedOutUntil > 0);
  assert.deepEqual(store.adminLog(10).map((x) => x.action).filter((x) => x.startsWith("backshot chat")).sort(), ["backshot chat delete", "backshot chat timeout"]);
  stream.close();
});

test("Backshot tournaments: admins create and start them, players sign up, and it's all in the admin history", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN, undefined, true);
  const a = await login(user("400000000000000004"));
  const b = await login(user("500000000000000005"));
  const admin = await login(user("600000000000000006", [ROLE, ADMIN]));
  for (const c of [a, b]) await call("/api/casino/enter", { method: "POST", cookie: c });
  const body = { name: "Rack Attack", funding: "entry", amount: 500, maxPlayers: 8, splitBp: null };

  assert.equal((await call("/api/admin/casino/backshot/tournament/create", { method: "POST", cookie: a, body })).status, 403);
  assert.equal((await call("/api/admin/casino/backshot/tournament/create", { method: "POST", cookie: admin, body: { ...body, funding: "free" } })).status, 400);
  const created = (await call("/api/admin/casino/backshot/tournament/create", { method: "POST", cookie: admin, body })).json;
  for (const c of [a, b]) assert.equal((await call("/api/casino/backshot/tournament/signup", { method: "POST", cookie: c, body: { id: created.id } })).status, 200);
  const list = (await call("/api/casino/backshot/tournaments", { cookie: a })).json;
  assert.deepEqual([list.tournaments[0].entrants.length, list.tournaments[0].entered, list.tournaments[0].pool], [2, true, 1000]);
  assert.equal(list.prizeSplits.length, 3);

  assert.equal((await call("/api/admin/casino/backshot/tournament/start", { method: "POST", cookie: a, body: { id: created.id } })).status, 403);
  const started = (await call("/api/admin/casino/backshot/tournament/start", { method: "POST", cookie: admin, body: { id: created.id } })).json;
  const final = started.bracket.rounds[0][0];
  assert.equal(final.status, "playing");
  const awarded = await call("/api/admin/casino/backshot/award", { method: "POST", cookie: admin, body: { id: final.matchId, seat: 0 } });
  assert.equal(awarded.status, 200);
  const done = (await call(`/api/casino/backshot/tournament?id=${created.id}`, { cookie: b })).json;
  assert.equal(done.status, "done");
  assert.equal(done.result.prizes[final.players[0].userId], 1000);
  assert.deepEqual(
    store.adminLog(20).map((x) => x.action).filter((x) => x.startsWith("backshot")).sort(),
    ["backshot award match", "backshot tournament create", "backshot tournament start"],
  );
});


test("commercial breaks: set in the Control Panel, shown to viewers without the ad's name", async (t) => {
  const ADMIN = "900000000000000009";
  const media = ["Movies/A.mkv", "Movies/B.mkv", "Commercials/Cola 1987.mp4", "Commercials/Toys.mp4"];
  const { call, login, store } = await start(t, ADMIN, media);
  store.enqueue("Movies/A.mkv", "u");
  store.enqueue("Movies/B.mkv", "u");
  store.advance(store.player().playId);
  const viewer = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  const set = (body: object, cookie = admin) => call("/api/admin/commercials", { cookie, method: "POST", body });

  assert.equal((await set({ on: true }, viewer)).status, 403);
  assert.deepEqual((await call("/api/admin/overview", { cookie: admin })).json.commercials,
    { on: false, folder: "Commercials", defaultFolder: "Commercials", count: 0, checked: true });
  assert.equal((await set({ folder: "../etc" })).status, 400, "stays inside the media folder");
  assert.equal((await set({ on: true, folder: "Nope" })).status, 400, "a folder that can't be read is reported");
  const on = await set({ on: true, folder: " \\Commercials\\ " });
  assert.equal(on.status, 200);
  assert.deepEqual([on.json.on, on.json.folder, on.json.count], [true, "Commercials", 2]);

  assert.deepEqual((await call("/api/now", { cookie: viewer })).json.upNext, ["Commercial break", "B"]);
  assert.equal((await call("/api/admin/player", { cookie: admin, method: "POST", body: { action: "skip" } })).status, 200);
  const now = (await call("/api/now", { cookie: viewer })).json;
  assert.deepEqual([now.title, now.commercial, now.upNext], ["Commercial break", true, ["B"]]);
  assert.ok(store.player().path!.startsWith("Commercials/"));
  await new Promise((r) => setTimeout(r, 2_200)); // past a tick of the lobby announcer (every 2 s)
  const lobby = (await call("/api/lobby", { cookie: viewer })).json.map((m: any) => m.body);
  assert.ok(lobby.includes(`User 500000000000000005 skipped A.`));
  assert.ok(!lobby.some((b: string) => b.includes("Cola") || b.includes("Toys")), "ads aren't named in the lobby");

  const audit = (await call("/api/admin/audit", { cookie: admin })).json;
  assert.ok(audit.some((r: any) => r.detail.includes("commercialsOn")));
  assert.equal((await set({ on: false })).json.on, false);
  assert.deepEqual((await call("/api/now", { cookie: viewer })).json.upNext, ["B"]);
});

test("the TV Guide lists what's on and when, from the files' measured lengths", async (t) => {
  const { call, login, store, clock } = await start(t);
  store.enqueue("TV/A.mkv", "u");
  store.enqueue("TV/B.mkv", "u");
  store.enqueue("TV/C.mkv", "u");
  store.advance(store.player().playId);
  store.saveProgress(store.player().playId, 300, 1200);
  store.saveDuration("TV/B.mkv", 1800);
  const cookie = await login(user("400000000000000004"));
  const g = (await call("/api/guide", { cookie })).json;
  assert.equal(g.now, clock.now);
  assert.deepEqual(g.entries.map((e: any) => [e.title, e.now, e.start === null ? null : (e.start - clock.now) / 60_000]),
    [["A", true, -5], ["B", false, 15], ["C", false, 45]]);
  assert.equal(g.entries[2].end, null, "C hasn't been measured yet");
});

test("channel logos: admins upload, preview and remove them; bad files are refused", async (t) => {
  const ADMIN = "900000000000000009";
  const { call, login, store } = await start(t, ADMIN);
  store.createPlaylist("Movements Midnight Classics", []);
  const viewer = await login(user("400000000000000004"));
  const admin = await login(user("500000000000000005", [ROLE, ADMIN]));
  const send = (name: string | null, png: Buffer, cookie = admin) =>
    call("/api/admin/logo", { cookie, method: "POST", body: { name, png: png.toString("base64") } });
  const logo = makePng(2048, 512);

  assert.equal((await send("Movements Midnight Classics", logo, viewer)).status, 403);
  assert.equal((await send("Nope", logo)).status, 404);
  assert.match((await send(null, Buffer.from("not a png"))).json.error, /isn't a PNG/);
  assert.match((await send(null, makePng(200, 100))).json.error, /at least 300 px wide or 150 px tall/);

  const saved = await send("movements midnight classics", logo);
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.json.width, saved.json.height, saved.json.transparent], [2048, 512, true]);
  assert.ok(store.channelLogo("Movements Midnight Classics")!.png.equals(logo));
  const list = (await call("/api/admin/playlists", { cookie: admin })).json;
  assert.deepEqual([list.libraryLogo, list.playlists[0].logo], [false, true]);

  const preview = (await call(`/api/admin/logo?name=${encodeURIComponent("Movements Midnight Classics")}`, { cookie: admin })).json;
  assert.equal(preview.src, `data:image/png;base64,${logo.toString("base64")}`);
  assert.equal((await call("/api/admin/logo", { cookie: admin })).status, 404, "the whole library has none yet");

  assert.equal((await call("/api/admin/logo/remove", { cookie: admin, method: "POST", body: { name: "Movements Midnight Classics" } })).status, 200);
  assert.equal(store.channelLogo("Movements Midnight Classics"), undefined);
  const audit = (await call("/api/admin/audit", { cookie: admin })).json.map((r: any) => r.action);
  assert.deepEqual(audit.slice(0, 2), ["logo removed", "logo"]);
});

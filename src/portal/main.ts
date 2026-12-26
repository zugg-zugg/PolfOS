import { existsSync, readFileSync } from "node:fs";
import { beat, waitBeating } from "../core/heartbeat.ts";
import { databaseFile, env, loadSettings, mediaDir, snowflake } from "../core/config.ts";
import { Library } from "../core/library.ts";
import { loadSigningKey } from "../core/jwt.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { Casino } from "../casino/casino.ts";
import { CasinoStore } from "../casino/store.ts";
import { BlackjackGame } from "../casino/blackjack-game.ts";
import { BackshotChat } from "../casino/backshot-chat.ts";
import { BackshotGame } from "../casino/backshot-game.ts";
import { BackshotStats } from "../casino/backshot-stats.ts";
import { BackshotTournaments } from "../casino/backshot-tournament.ts";
import { MinesGame } from "../casino/mines-game.ts";
import { HiloGame } from "../casino/hilo-game.ts";
import { securityFromEnv } from "../web/security.ts";
import { Discord } from "./discord.ts";
import { Bustin, mediamtxApi } from "../bustin/bustin.ts";
import { BustinChat } from "../bustin/chat.ts";
import { BustinEmotes } from "../bustin/emotes.ts";
import { BustinMoney } from "../bustin/money.ts";
import { BackshotStreams } from "./backshot-routes.ts";
import { createRelayAuthServer } from "./relay-auth.ts";
import { createPortalServer } from "./server.ts";
import { Viewers } from "./viewers.ts";

const log = createLog("portal");
beat(true, "starting");

const die = (error: unknown) => {
  log.fatal({ err: error }, "portal stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

/** Wrong settings can't be fixed by restarting, so stay up and report them instead. */
async function settingsWrong(error: unknown): Promise<never> {
  log.fatal({ err: error }, "portal settings are wrong: fix them in .env, then run docker compose up -d");
  for (;;) await waitBeating(60_000, false, `settings: ${(error as Error).message}`);
}

let config;
try {
  const publicUrl = new URL(env("PORTAL_PUBLIC_URL")).origin;
  const streamUrl = new URL(env("STREAM_URL")).toString();
  if (!streamUrl.startsWith("https:")) throw new Error("STREAM_URL must start with https://");
  const security = securityFromEnv(process.env, "PORTAL");
  // Default: answer only to the public address's host name.
  if (security.allowedHosts.size === 0) {
    security.allowedHosts = new Set([new URL(publicUrl).hostname, "localhost"]);
  }
  config = {
    publicUrl,
    streamUrl,
    security,
    clientId: snowflake("DISCORD_CLIENT_ID"),
    clientSecret: env("DISCORD_CLIENT_SECRET"),
    guildId: snowflake("GUILD_ID"),
    roleId: snowflake("WATCHER_ROLE_ID"),
    // Optional: the role that gets the Control Panel. Its holders also need the watcher role.
    adminRoleId: env("ADMIN_DISCORD_ROLE", "") ? snowflake("ADMIN_DISCORD_ROLE") : null,
    logDir: env("LOG_DIR", ""),
    // Optional until the relay uses HTTP auth: the secret in the relay-auth listener's address.
    relayAuthSecret: env("RELAY_AUTH_SECRET", ""),
    // The relay's API over Tailscale, for Bustin.tv's live state: http://<VPS Tailscale IP>:9997
    relayApiUrl: env("RELAY_API_URL", ""),
    // What streamers put in OBS's Server field. Default: RTMP on the relay's host.
    rtmpUrl: env("BUSTIN_RTMP_URL", "") || `rtmp://${new URL(streamUrl).hostname}/bustin`,
    tls: security.tls
      ? { cert: readFileSync(security.tls.cert), key: readFileSync(security.tls.key) }
      : undefined,
  };
  if (config.relayAuthSecret && !/^[0-9a-f]{64}$/.test(config.relayAuthSecret)) {
    throw new Error("RELAY_AUTH_SECRET must be 64 hex characters: make one with openssl rand -hex 32");
  }
  if (config.relayApiUrl && !config.relayAuthSecret) throw new Error("RELAY_API_URL needs RELAY_AUTH_SECRET too");
  if (config.relayApiUrl) new URL(config.relayApiUrl);
} catch (error) {
  await settingsWrong(error);
}
const c = config!;

const store = new Store(databaseFile());
const discord = new Discord({
  clientId: c.clientId,
  clientSecret: c.clientSecret,
  redirectUri: `${c.publicUrl}/auth/callback`,
  guildId: c.guildId,
});
// Its own database: kept apart from the streamer's, and from the Discord economy until January.
const casinoStore = new CasinoStore(env("CASINO_DATABASE_FILE", "/data/casino.db"));
const casino = new Casino({ store: casinoStore, log });
// Seasons start and end on time even when no one is in the casino.
setInterval(() => {
  try {
    casino.tick();
  } catch (error) {
    log.error({ err: error }, "casino: season tick failed");
  }
}, 30_000);

// Mines settles rounds left alone past the Control Panel's stale timeout.
const mines = new MinesGame({ store: casinoStore, casino, log });
mines.startSweeper();
// Hilo settles rounds left alone past its stale timeout.
const hilo = new HiloGame({ store: casinoStore, casino, log });
hilo.startSweeper();
// Blackjack plays out rounds left alone past its stale timeout.
const blackjack = new BlackjackGame({ store: casinoStore, casino, log });
blackjack.startSweeper();
// Bustin.tv: live channels from OBS. Live state comes from the relay's API when RELAY_API_URL is set.
const bustin = new Bustin({
  casino,
  casinoStore,
  log,
  relay: c.relayApiUrl ? mediamtxApi(c.relayApiUrl, c.relayAuthSecret) : undefined,
});
bustin.startPoller();
const viewers = new Viewers({ store, discord, roleId: c.roleId, adminRoleId: c.adminRoleId, secret: c.clientSecret, log });
const money = new BustinMoney({ bustin, casinoStore });
// Backshot Billiards: the shot clocks and away forfeits run every second.
const backshotStats = new BackshotStats({ store: casinoStore });
const backshot = new BackshotGame({ store: casinoStore, casino, stats: backshotStats, log });
backshot.startClock();
const backshotChat = new BackshotChat({ store: casinoStore, game: backshot, log });
backshotChat.start();
const backshotTournaments = new BackshotTournaments({ store: casinoStore, casino, game: backshot, stats: backshotStats, log });
backshotTournaments.startClock();
const backshotStreams = new BackshotStreams(backshot, async (cookie) => (await viewers.check(cookie)) !== undefined, {
  rating: (userId) => backshotStats.stats(userId).rating,
  hidden: (userId) => store.isInvisible(userId),
});
const chat = new BustinChat({ bustin, money, log, recheck: async (cookie) => (await viewers.check(cookie)) !== undefined });
const emotes = new BustinEmotes({ bustin, money, dir: env("BUSTIN_EMOTE_DIR", "/data/bustin/emotes") });
chat.setEmotes(emotes.lookup);
const key = loadSigningKey(env("SIGNING_KEY_FILE", "/data/portal-signing-key.pem"));
const server = createPortalServer({
  store,
  discord,
  viewers,
  key,
  settings: loadSettings(),
  log,
  publicUrl: c.publicUrl,
  streamUrl: c.streamUrl,
  security: c.security,
  tls: c.tls,
  logDir: c.logDir || undefined,
  casino,
  mines,
  hilo,
  blackjack,
  bustin: { bustin, money, chat, emotes, rtmpUrl: c.rtmpUrl },
  backshot: { game: backshot, stats: backshotStats, streams: backshotStreams, chat: backshotChat, tournaments: backshotTournaments },
  // Read-only, and only listed: the Control Panel searches it to build playlists.
  library: existsSync(mediaDir()) ? new Library(mediaDir(), () => store.libraryRoots()) : undefined,
});

// The heartbeat proves the event loop and the database both still respond.
setInterval(() => {
  store.player();
  beat(true, "serving");
}, 10_000);

const port = Number(env("PORTAL_LISTEN_PORT", "8080"));
server.listen(port, () =>
  log.info(
    { port, publicUrl: c.publicUrl, streamUrl: c.streamUrl, allowedHosts: [...c.security.allowedHosts] },
    "portal ready",
  ),
);

// The relay asks here about every viewer and streamer. Off until RELAY_AUTH_SECRET is set.
const relayAuth = c.relayAuthSecret ? createRelayAuthServer({ key, secret: c.relayAuthSecret, log, publish: bustin.publish }) : undefined;
if (relayAuth) {
  const authPort = Number(env("RELAY_AUTH_LISTEN_PORT", "8097"));
  relayAuth.listen(authPort, () => log.info({ port: authPort }, "relay-auth listener ready"));
} else {
  log.info("relay-auth listener off: RELAY_AUTH_SECRET isn't set");
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info("stopping");
    server.close();
    server.closeAllConnections();
    relayAuth?.close();
    bustin.stop();
    store.close();
    process.exit(0);
  });
}

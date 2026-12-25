import { beat, waitBeating } from "../core/heartbeat.ts";
import { databaseFile, env, loadSettings, mediaDir } from "../core/config.ts";
import { loadSigningKey, relayToken, STREAM_PATH } from "../core/jwt.ts";
import { Library } from "../core/library.ts";
import { createLog } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { connectDelay } from "./failures.ts";
import { probe } from "./ffmpeg.ts";
import { ChannelLogos } from "./logo.ts";
import { Player } from "./player.ts";
import { RelayOutput } from "./relay-output.ts";

/** Running this long counts as recovered. */
const STABLE_MS = 5 * 60_000;
/**
 * The relay checks the publish token when the stream connects. A new process,
 * and so a new token, starts after every lost connection.
 */
const PUBLISH_TOKEN_TTL_S = 30 * 24 * 3600;
/**
 * How long the relay waits for a lost packet to be sent again, in microseconds.
 * SRT's default of 120 ms is barely one round trip to the VPS (about 110 ms), so
 * almost every resent packet came too late and was dropped (about 5 % of the
 * stream), and viewers saw stutter. 1 second leaves room for several tries and
 * only adds 1 second of delay to a 24/7 channel.
 */
const SRT_LATENCY_US = 1_000_000;
/**
 * Bytes of video in each SRT packet: 6 MPEG-TS packets of 188 bytes.
 * The stream goes to the VPS over Tailscale, whose tunnel MTU is 1280.
 * Each packet also carries 16 bytes of SRT header, 8 of UDP and 20 of IPv4
 * (40 of IPv6). FFmpeg's default of 1316 (7 TS packets) made 1360-byte packets,
 * so every one was split in two and put back together on the VPS, and losing
 * either half lost the whole packet. 1128 makes 1172 bytes (1192 on IPv6),
 * which fits. 7 TS packets can never fit under 1280.
 */
const SRT_PAYLOAD_BYTES = 6 * 188;

const log = createLog("streamer");
beat(true, "starting");

// Any unexpected error: exit and let Docker start a clean process.
const die = (error: unknown) => {
  log.fatal({ err: error }, "streamer stopping, Docker will restart it");
  process.exit(1);
};
process.on("uncaughtException", die);
process.on("unhandledRejection", die);

const settings = loadSettings();
const relay = relayUrl(env("RELAY_SRT_URL"));
const key = loadSigningKey(env("SIGNING_KEY_FILE", "/data/portal-signing-key.pem"));
const token = relayToken(key, "streamer", [{ action: "publish", path: STREAM_PATH }], PUBLISH_TOKEN_TTL_S);
// MediaMTX takes the token as the password in the stream ID.
relay.search = `streamid=publish:${STREAM_PATH}:streamer:${token}&pkt_size=${SRT_PAYLOAD_BYTES}&latency=${SRT_LATENCY_US}`;
const store = new Store(databaseFile());
const output = new RelayOutput(settings, log, { destination: relay.toString(), secret: token });

const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info("stopping");
    stop.abort();
    store.setCrashes(0); // a deliberate stop is not a crash
    setTimeout(() => process.exit(0), 5_000); // in case something hangs
  });
}

// Counted before connecting and cleared once stable, so even a native crash adds to the delay.
const crashes = store.crashes();
store.setCrashes(crashes + 1);
const delay = connectDelay(crashes);
if (delay > 0) {
  log.warn({ crashes, delayMs: delay }, "recent failures: waiting before connecting");
  store.reportStreamer("reconnecting");
  await Promise.race([
    waitBeating(delay, true, "waiting to reconnect"),
    new Promise((r) => stop.signal.addEventListener("abort", r)),
  ]);
  if (stop.signal.aborted) process.exit(0);
}

store.reportStreamer("connecting");
await output.start();
log.info({ relay: `${relay.protocol}//${relay.host}` }, "sending to the relay");

store.streamerStarted();
setTimeout(() => store.setCrashes(0), STABLE_MS).unref();

let reported = 0;
let lastStatus = "";
const logos = new ChannelLogos({ store, log, probe });
const player = new Player({
  store,
  logo: (channel) => logos.forChannel(channel),
  library: new Library(mediaDir(), () => store.libraryRoots()),
  output,
  log,
  probe,
  onAlive(status) {
    beat(true, status);
    if (status === lastStatus && Date.now() - reported < 5_000) return;
    lastStatus = status;
    reported = Date.now();
    store.reportStreamer(status);
  },
});
await player.run(stop.signal);
store.reportStreamer("stopped");
await output.stop();
store.close();
process.exit(0);

/** The relay's stream input, e.g. srt://100.64.0.1:8890. */
function relayUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "srt:" || !url.port || url.pathname.replace("/", "") || url.search) {
    throw new Error(`RELAY_SRT_URL must look like srt://<VPS Tailscale IP>:8890, not "${value}"`);
  }
  return url;
}

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { STREAM_PATH, type SigningKey, verifyRelayToken } from "../core/jwt.ts";
import type { Log } from "../core/log.ts";

/**
 * The relay (MediaMTX, authMethod http) asks this listener about every publish,
 * read and API call. It runs beside the portal on its own port, reached over
 * Tailscale, at /relay-auth/<RELAY_AUTH_SECRET>.
 */

/** What MediaMTX posts. Every field may be empty. */
export interface RelayAuthRequest {
  user?: string;
  password?: string;
  token?: string;
  ip?: string;
  action?: string;
  path?: string;
  protocol?: string;
  id?: string | null;
  query?: string;
}

export type Decision =
  | { allow: true; expireAt?: number }
  | { allow: false; status: number; reason: string };

/** A Bustin.tv channel's publish check, done by the Bustin class. */
export type PublishCheck = (o: { channel: string; key: string; ip: string; protocol: string; id: string | null }) => Decision;

export const BUSTIN_PATH = /^bustin\/([a-z0-9_]{3,25})$/;
/** The user name the portal uses for MediaMTX's API, with the shared secret as password. */
export const API_USER = "portal";
const MAX_BODY_BYTES = 16 * 1024;

const refuse = (reason: string, status = 403): Decision => ({ allow: false, status, reason });

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function decide(
  o: { key: SigningKey; secret: string; publish?: PublishCheck; now?: () => number },
  r: RelayAuthRequest,
): Decision {
  const now = o.now ?? Date.now;
  const path = r.path ?? "";
  const token = r.token || r.password || "";
  const tokenAllows = (action: "read" | "publish") => {
    const claims = token ? verifyRelayToken(o.key, token, now()) : null;
    if (!claims) return null;
    return claims.permissions.some((p) => p.action === action && p.path === path) ? claims : null;
  };

  switch (r.action) {
    case "api":
      return r.user === API_USER && same(r.password ?? "", o.secret) ? { allow: true } : refuse("api");

    case "read": {
      if (path !== STREAM_PATH && !BUSTIN_PATH.test(path)) return refuse("path");
      const claims = tokenAllows("read");
      return claims ? { allow: true, expireAt: claims.exp } : refuse("token", 401);
    }

    case "publish": {
      if (path === STREAM_PATH) {
        if (r.protocol !== "srt") return refuse("protocol");
        return tokenAllows("publish") ? { allow: true } : refuse("token", 401);
      }
      const m = BUSTIN_PATH.exec(path);
      if (!m) return refuse("path");
      if (r.protocol !== "rtmp") return refuse("protocol");
      const key = new URLSearchParams(r.query ?? "").get("key") ?? "";
      if (!o.publish) return refuse("unknown-channel", 404);
      return o.publish({ channel: m[1]!, key, ip: r.ip ?? "", protocol: r.protocol, id: r.id ?? null });
    }

    default:
      return refuse("action");
  }
}

export function createRelayAuthServer(o: {
  key: SigningKey;
  secret: string;
  log: Log;
  publish?: PublishCheck;
  now?: () => number;
}): Server {
  const route = `/relay-auth/${o.secret}`;
  const server = createServer((req, res) => {
    const reply = (status: number, body?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url === undefined || !same(req.url, route)) return reply(404);
    readBody(req)
      .then((text) => {
        let r: RelayAuthRequest;
        try {
          r = JSON.parse(text) as RelayAuthRequest;
        } catch {
          return reply(400);
        }
        const d = decide(o, r);
        // Reads come with every HLS request and API calls every few seconds: only refusals are logged.
        // Bustin.tv publishes that reach the channel check are logged there, as relay.publish events.
        const loggedByBustin = r.action === "publish" && r.protocol === "rtmp" && BUSTIN_PATH.test(r.path ?? "") && o.publish !== undefined;
        if (r.action === "publish" && r.path === STREAM_PATH) {
          o.log.info({ component: "relay", action: r.action, path: r.path, ip: r.ip, protocol: r.protocol, allowed: d.allow, reason: d.allow ? undefined : d.reason }, "relay: publish");
        } else if (!d.allow && !loggedByBustin) {
          o.log.info({ component: "relay", action: r.action, path: r.path, ip: r.ip, protocol: r.protocol, reason: d.reason }, "relay: refused");
        }
        if (!d.allow) return reply(d.status);
        reply(200, d.expireAt === undefined ? {} : { expireAt: new Date(d.expireAt * 1000).toISOString() });
      })
      .catch((error: unknown) => {
        o.log.error({ err: error }, "relay-auth request failed");
        reply(500);
      });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return server;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("relay-auth body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

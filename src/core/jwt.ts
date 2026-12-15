import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";
import { existsSync, linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The key the watch portal signs relay tokens with. The relay (MediaMTX) checks
 * them against the public half, published as a JWKS. ES256 keeps tokens short
 * enough for an SRT stream ID, which allows 512 characters.
 */
export interface SigningKey {
  privateKey: KeyObject;
  /** The public half, to check tokens the relay passes on. */
  publicKey: KeyObject;
  kid: string;
  /** The public key as a JSON Web Key Set, for /.well-known/jwks.json. */
  jwks: { keys: Record<string, string>[] };
}

/** What the relay lets a token do: "read" to watch, "publish" to send the stream. */
export interface Permission {
  action: "read" | "publish";
  path: string;
}

export const STREAM_PATH = "live";

/**
 * Reads the key, creating it on first use. The portal and the streamer may start
 * at the same moment, so the file is created atomically and the loser reads it.
 */
export function loadSigningKey(file: string): SigningKey {
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });
    const tmp = join(dirname(file), `.${process.pid}-${Date.now()}.key.tmp`);
    writeFileSync(tmp, pem, { mode: 0o600 });
    try {
      linkSync(tmp, file); // fails if another process got there first
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  const privateKey = createPrivateKey(readFileSync(file));
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, string>;
  // RFC 7638 thumbprint: the required members in lexical order.
  const kid = createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest("base64url");
  return { privateKey, publicKey, kid, jwks: { keys: [{ ...jwk, kid, alg: "ES256", use: "sig" }] } };
}

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A token the relay accepts for `ttlS` seconds. */
export function relayToken(
  key: SigningKey,
  subject: string,
  permissions: Permission[],
  ttlS: number,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const input = `${b64({ alg: "ES256", typ: "JWT", kid: key.kid })}.${b64({
    sub: subject,
    iat,
    exp: iat + ttlS,
    mediamtx_permissions: permissions,
  })}`;
  const signature = sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
}

/** What a valid relay token says. */
export interface RelayClaims {
  sub: string;
  exp: number;
  permissions: Permission[];
}

/**
 * Checks a token this portal signed: ES256 with our key, not expired. Returns its
 * claims, or null for anything else. The relay asks the portal, so the portal checks
 * the same tokens the relay used to check itself.
 */
export function verifyRelayToken(key: SigningKey, token: string, now = Date.now()): RelayClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [head, body, signature] = parts as [string, string, string];
  let header: { alg?: unknown; kid?: unknown };
  let claims: { sub?: unknown; exp?: unknown; mediamtx_permissions?: unknown };
  try {
    header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (header.alg !== "ES256" || header.kid !== key.kid) return null;
  const ok = verify(
    "sha256",
    Buffer.from(`${head}.${body}`),
    { key: key.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  if (!ok) return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return null;
  if (typeof claims.sub !== "string" || !Array.isArray(claims.mediamtx_permissions)) return null;
  const permissions = claims.mediamtx_permissions.filter(
    (p): p is Permission =>
      typeof p === "object" && p !== null && (p.action === "read" || p.action === "publish") && typeof p.path === "string",
  );
  return { sub: claims.sub, exp: claims.exp, permissions };
}

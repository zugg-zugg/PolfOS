import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Bustin, BustinError } from "./bustin.ts";
import type { BustinMoney } from "./money.ts";
import type { Emote, EmoteTier } from "./store.ts";

/**
 * Channel emotes: up to 5 free ones (anyone, in that channel's chat) and 10 sub
 * ones (that channel's subs, in any chat). PNG or GIF, checked by the file's own
 * header, at most 128 KB and 112×112. They work at once; viewers report them and
 * admins delete them.
 */

export const EMOTE_MAX_BYTES = 128 * 1024;
export const EMOTE_MAX_SIDE = 112;
export const EMOTE_SLOTS: Record<EmoteTier, number> = { free: 5, sub: 10 };
export const EMOTE_NAME = /^[A-Z][A-Za-z0-9]{0,14}$/;
export const REPORT_MAX = 200;
const CACHE_MAX = 500;

/** The type and size from a PNG or GIF header, or null if it is neither. */
export function imageInfo(data: Buffer): { type: "png" | "gif"; width: number; height: number } | null {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length >= 24 && data.subarray(0, 8).equals(png) && data.toString("ascii", 12, 16) === "IHDR") {
    return { type: "png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  const head = data.toString("ascii", 0, 6);
  if (data.length >= 10 && (head === "GIF87a" || head === "GIF89a")) {
    return { type: "gif", width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  return null;
}

export class BustinEmotes {
  readonly #bustin: Bustin;
  readonly #money: BustinMoney;
  readonly #dir: string;
  readonly #now: () => number;
  readonly #cache = new Map<number, Buffer>();

  constructor(o: { bustin: Bustin; money: BustinMoney; dir: string; now?: () => number }) {
    this.#bustin = o.bustin;
    this.#money = o.money;
    this.#dir = o.dir;
    this.#now = o.now ?? Date.now;
    mkdirSync(this.#dir, { recursive: true });
  }

  #file(e: Pick<Emote, "id" | "type">): string {
    return join(this.#dir, `${e.id}.${e.type}`);
  }

  /** A streamer's new emote. The code is their emote prefix plus the name: zugLol. */
  upload(userId: string, input: { name: string; tier: EmoteTier; data: Buffer }): Emote {
    const c = this.#bustin.channel(userId);
    if (!c) throw new BustinError(404, "Make your channel first.");
    if (!c.emotePrefix) throw new BustinError(409, "Choose your emote prefix first.");
    if (input.tier !== "free" && input.tier !== "sub") throw new BustinError(400, "Pick free or sub.");
    if (!EMOTE_NAME.test(input.name)) throw new BustinError(400, "Emote names are 1 to 15 letters or numbers, starting with a capital letter.");
    const used = this.#bustin.store.emotes(userId).filter((e) => e.tier === input.tier).length;
    if (used >= EMOTE_SLOTS[input.tier]) throw new BustinError(409, `You have all ${EMOTE_SLOTS[input.tier]} ${input.tier} emotes. Delete one first.`);
    if (input.data.length > EMOTE_MAX_BYTES) throw new BustinError(413, "Emotes can be up to 128 KB.");
    const info = imageInfo(input.data);
    if (!info) throw new BustinError(400, "Emotes must be PNG or GIF images.");
    if (info.width < 1 || info.height < 1 || info.width > EMOTE_MAX_SIDE || info.height > EMOTE_MAX_SIDE) {
      throw new BustinError(400, `Emotes can be up to ${EMOTE_MAX_SIDE}×${EMOTE_MAX_SIDE} pixels. This one is ${info.width}×${info.height}.`);
    }
    const code = c.emotePrefix + input.name;
    if (this.#bustin.store.codeTaken(code)) throw new BustinError(409, `You already have ${code}.`);
    const sha256 = createHash("sha256").update(input.data).digest("hex");
    const emote = this.#bustin.store.addEmote({ channel: userId, code, tier: input.tier, type: info.type, bytes: input.data.length, width: info.width, height: info.height, sha256 }, this.#now());
    writeFileSync(this.#file(emote), input.data);
    this.#bustin.event("emote.upload", userId, { channel: c.name, emoteId: emote.id, code, tier: emote.tier, type: emote.type, bytes: emote.bytes, width: emote.width, height: emote.height, sha256 });
    return emote;
  }

  /** The streamer deletes their own, or an admin deletes any. */
  delete(who: { userId: string; admin: boolean }, emoteId: number, reason = ""): void {
    const e = this.#bustin.store.emote(emoteId);
    if (!e || e.deletedAt !== null) throw new BustinError(404, "No such emote.");
    if (!who.admin && e.channel !== who.userId) throw new BustinError(403, "That isn't your emote.");
    const t = this.#now();
    this.#bustin.store.deleteEmote(emoteId, who.userId, t);
    const resolved = this.#bustin.store.resolveEmoteReports(emoteId, who.userId, t);
    this.#cache.delete(emoteId);
    rmSync(this.#file(e), { force: true });
    this.#bustin.event("emote.delete", who.userId, {
      channel: this.#bustin.channel(e.channel)?.name ?? null, emoteId, code: e.code, sha256: e.sha256,
      by: who.admin && e.channel !== who.userId ? "admin" : "streamer", reason: reason.slice(0, REPORT_MAX), reportsClosed: resolved,
    });
  }

  report(userId: string, emoteId: number, reason: string): void {
    const e = this.#bustin.store.emote(emoteId);
    if (!e || e.deletedAt !== null) throw new BustinError(404, "No such emote.");
    const why = reason.replace(/\s+/g, " ").trim();
    if (why === "") throw new BustinError(400, "Say what's wrong with it.");
    if (why.length > REPORT_MAX) throw new BustinError(400, `Reports can be up to ${REPORT_MAX} characters.`);
    if (!this.#bustin.store.addEmoteReport(emoteId, userId, why, this.#now())) throw new BustinError(409, "You already reported it.");
    this.#bustin.event("emote.report", userId, { channel: this.#bustin.channel(e.channel)?.name ?? null, emoteId, code: e.code, reason: why });
  }

  /** Admins keep a reported emote. */
  dismissReports(adminId: string, emoteId: number): void {
    const e = this.#bustin.store.emote(emoteId);
    if (!e) throw new BustinError(404, "No such emote.");
    const n = this.#bustin.store.resolveEmoteReports(emoteId, adminId, this.#now());
    if (n > 0) this.#bustin.event("emote.report.dismiss", adminId, { channel: this.#bustin.channel(e.channel)?.name ?? null, emoteId, code: e.code, reports: n });
  }

  reported() {
    return this.#bustin.store.reportedEmotes();
  }

  /** For chat: the codes this person may use in this channel. */
  readonly lookup = (userId: string | null, channelId: string): Map<string, number> => {
    const season = this.#bustin.casino.season();
    return new Map(this.#bustin.store.usableEmotes(userId, channelId, season?.id ?? null).map((e) => [e.code, e.id]));
  };

  /** A channel's emotes, for its page and the emote picker. */
  list(channelId: string): Pick<Emote, "id" | "code" | "tier" | "width" | "height">[] {
    return this.#bustin.store.emotes(channelId).map(({ id, code, tier, width, height }) => ({ id, code, tier, width, height }));
  }

  /** What this person can pick from in this channel's chat. */
  usable(userId: string, channelId: string): { id: number; code: string; channel: string }[] {
    const season = this.#bustin.casino.season();
    return this.#bustin.store.usableEmotes(userId, channelId, season?.id ?? null).map((e) => ({ id: e.id, code: e.code, channel: this.#bustin.channel(e.channel)?.name ?? "" }));
  }

  /** The image, for /bustin/emote/<id>. */
  image(id: number): { body: Buffer; type: string } | undefined {
    const e = this.#bustin.store.emote(id);
    if (!e || e.deletedAt !== null) return undefined;
    let body = this.#cache.get(id);
    if (!body) {
      try {
        body = readFileSync(this.#file(e));
      } catch {
        return undefined;
      }
      if (this.#cache.size >= CACHE_MAX) this.#cache.clear();
      this.#cache.set(id, body);
    }
    return { body, type: e.type === "png" ? "image/png" : "image/gif" };
  }

  /** Whether this person subscribes to the channel (sub emotes in the picker). */
  isSub(userId: string, channelId: string): boolean {
    return this.#money.isSub(userId, channelId);
  }
}

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Log } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import type { MediaInfo } from "./ffmpeg.ts";

/**
 * Channel logos for the encoder. They live in the database, so the portal can
 * save them and renames carry them along; FFmpeg needs a file, so each one is
 * written once to a temporary folder, named by its content.
 *
 * Each new logo is checked with ffprobe before first use. One FFmpeg can't
 * read is left off with an error in the log, rather than failing every video
 * and getting them all flagged as broken.
 */
export class ChannelLogos {
  readonly #store: Store;
  readonly #log: Log;
  readonly #probe: (file: string) => Promise<MediaInfo>;
  readonly #dir: string;
  /** Content name -> usable. */
  readonly #checked = new Map<string, boolean>();

  constructor(o: { store: Store; log: Log; probe: (file: string) => Promise<MediaInfo>; dir?: string }) {
    this.#store = o.store;
    this.#log = o.log;
    this.#probe = o.probe;
    this.#dir = o.dir ?? join(tmpdir(), "pwtv-logos");
  }

  /** The file of a channel's logo, or undefined if it has none or it can't be used. */
  async forChannel(channel: string | null): Promise<string | undefined> {
    const logo = this.#store.channelLogo(channel);
    if (!logo) return undefined;
    const name = `${createHash("sha256").update(logo.png).digest("hex").slice(0, 24)}.png`;
    const file = join(this.#dir, name);
    if (!existsSync(file)) {
      mkdirSync(this.#dir, { recursive: true });
      writeFileSync(file, logo.png);
    }
    let usable = this.#checked.get(name);
    if (usable === undefined) {
      try {
        await this.#probe(file);
        usable = true;
      } catch (error) {
        usable = false;
        this.#log.error({ channel, err: error }, "channel logo can't be read by FFmpeg: playing without it");
      }
      this.#checked.set(name, usable);
    }
    return usable ? file : undefined;
  }
}

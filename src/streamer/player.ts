import { setTimeout as sleep } from "node:timers/promises";
import { commercialsFolder, commercialsOn, inCommercials } from "../core/commercials.ts";
import type { Library } from "../core/library.ts";
import type { Log } from "../core/log.ts";
import type { PlayerState, Store } from "../core/store.ts";
import { endedEarly, MediaError, SYSTEMIC_STREAK } from "./failures.ts";
import type { MediaInfo } from "./ffmpeg.ts";
import type { Output, Source } from "./output.ts";

const SAVE_EVERY_S = 5;
/** Playing this long proves the system works, so earlier failures were the files' fault. */
const HEALTHY_AFTER_S = 10;
const REFILL_SIZE = 50;
/** The commercials folder is read again when older than this, or when the folder setting changes. */
const COMMERCIALS_RESCAN_MS = 5 * 60_000;
/** How far down the queue the TV Guide wants lengths for: well over 3 hours of shows. */
const MEASURE_AHEAD = 40;

export interface PlayerDeps {
  store: Store;
  library: Library;
  output: Output;
  log: Log;
  /** Reads the length and tracks. Throws MediaError if unplayable. */
  probe: (file: string) => Promise<MediaInfo>;
  /** Called regularly while the loop is making progress. */
  onAlive: (status: string) => void;
  /** The file of a channel's logo (null = the whole library), if it has one. */
  logo?: (channel: string | null) => Promise<string | undefined>;
  pollMs?: number;
  retryMs?: number;
}

/** Makes what viewers see match the player state in the store. */
export class Player {
  readonly #d: Required<PlayerDeps>;
  #failed: string[] = [];
  /** The commercials folder last scanned, and when. */
  #adsScanned = { folder: "", at: -Infinity };
  /** A background run measuring queued files is under way. */
  #measuring = false;

  constructor(deps: PlayerDeps) {
    this.#d = { pollMs: 500, retryMs: 30_000, logo: async () => undefined, ...deps };
  }

  async run(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) await this.#step(stop);
  }

  /**
   * Measures the lengths of what's coming up, and of the commercials, for the
   * TV Guide. Runs beside playback, one file at a time, so it never delays it.
   * A file that can't be read is left for playback to flag.
   */
  #measureAhead(stop: AbortSignal): void {
    if (this.#measuring) return;
    const { store, library, probe } = this.#d;
    const wanted = [...store.queue().slice(0, MEASURE_AHEAD).map((q) => q.path), ...store.commercialPaths()];
    const known = store.durations(wanted);
    const missing = [...new Set(wanted)].filter((p) => !known.has(p));
    if (missing.length === 0) return;
    this.#measuring = true;
    void (async () => {
      for (const path of missing) {
        if (stop.aborted) break;
        try {
          const { duration } = await probe(library.absolute(path));
          if (duration !== null) store.saveDuration(path, duration);
        } catch {
          // flagged by playback if it really can't play
        }
      }
    })().finally(() => (this.#measuring = false));
  }

  async #step(stop: AbortSignal): Promise<void> {
    const { store } = this.#d;
    const now = store.player();
    if (now.paused) {
      await this.#slate(stop, "paused", () => !store.player().paused);
    } else if (now.path !== null) {
      await this.#playFile(now, now.path, stop);
    } else {
      await this.#refill(now);
      await this.#scanCommercials();
      store.advance(now.playId);
      if (store.player().path === null) {
        this.#d.log.warn("nothing to play: is the media folder mounted?");
        await this.#slate(stop, "waiting for media", () => store.queue().length > 0, true);
      }
    }
  }

  async #playFile(now: PlayerState, path: string, stop: AbortSignal): Promise<void> {
    const { store, library, log } = this.#d;
    const { playId } = now;
    let position = now.position;
    let saved = position;
    try {
      const file = library.absolute(path);
      const { duration, audio } = await this.#d.probe(file);
      store.saveProgress(playId, position, duration);
      if (duration !== null) store.saveDuration(path, duration);
      log.info({ path, position, commercial: now.commercial }, "playing");
      if (store.queue().length === 0) await this.#refill(now);
      // Ready before this one ends, when the store picks the next break.
      await this.#scanCommercials();
      this.#measureAhead(stop);

      const changed = () => {
        const p = store.player();
        return p.playId !== playId || p.paused;
      };
      const start = position;
      // Commercials go out without the channel's logo, like real TV.
      const logo = now.commercial ? undefined : await this.#logo(now.playlist);
      const reached = await this.#show(
        { kind: "file", file, offset: start, audio, logo },
        stop,
        "playing",
        changed,
        (seconds) => {
          position = seconds;
          if (seconds - start > HEALTHY_AFTER_S) this.#failed = [];
          if (Math.abs(seconds - saved) < SAVE_EVERY_S) return;
          saved = seconds;
          store.saveProgress(playId, seconds, duration);
        },
      );
      if (stop.aborted || changed()) {
        store.saveProgress(playId, position, duration);
        return;
      }
      // Nothing sent after resuming near the end just means it had finished.
      if (reached === undefined && start === 0) throw new MediaError("no video frames");
      if (endedEarly(position, duration)) {
        throw new MediaError(`stopped at ${Math.round(position)}s of ${Math.round(duration!)}s`);
      }
      this.#failed = [];
      store.saveProgress(playId, position, duration);
      store.advance(playId, "finished");
    } catch (error) {
      if (!(error instanceof MediaError)) throw error; // connection or program fault
      store.saveProgress(playId, position, null);
      await this.#mediaFailed(playId, path, error, stop);
    }
  }

  async #mediaFailed(playId: number, path: string, error: MediaError, stop: AbortSignal) {
    const { store, library, log } = this.#d;
    // FFmpeg quotes the full path. Drop it: people read this reason in Discord.
    const file = `file:${library.absolute(path)}`;
    const reason = error.message.replace(`${file}: `, "").replaceAll(file, "file");
    if (!(await library.available())) {
      log.error({ path, reason }, "media folder unavailable, will retry");
      await this.#slate(stop, "media folder unavailable", () => false, true);
      return;
    }
    log.error({ path, reason }, "playback failed: file flagged and skipped");
    store.flag(path, "playback", reason, null);
    store.advance(playId, "failed");

    this.#failed.push(path);
    if (this.#failed.length >= SYSTEMIC_STREAK) {
      log.error({ failures: this.#failed.length }, "many files failing in a row: not blocking them");
      store.unblock(this.#failed);
      const next = store.player().playId;
      await this.#slate(stop, "recovering", () => store.player().playId !== next, true);
    }
  }

  /** A logo that can't be prepared never stops the show. */
  async #logo(channel: string | null): Promise<string | undefined> {
    try {
      return await this.#d.logo(channel);
    } catch (error) {
      this.#d.log.error({ channel, err: error }, "could not prepare the channel logo: playing without it");
      return undefined;
    }
  }

  /** Keeps the store's list of commercials up to date while breaks are on. */
  async #scanCommercials(): Promise<void> {
    const { store, library, log } = this.#d;
    if (!commercialsOn(store)) return;
    const folder = commercialsFolder(store);
    const last = this.#adsScanned;
    if (last.folder === folder && Date.now() - last.at < COMMERCIALS_RESCAN_MS) return;
    this.#adsScanned = { folder, at: Date.now() };
    try {
      const ads = await library.scanFolder(folder);
      store.setCommercials(ads);
      if (ads.length === 0) log.warn({ folder }, "commercial breaks are on, but the folder has no videos");
    } catch (error) {
      // Breaks are skipped until it can be read. The list is kept if the drive
      // just blinked, but not if it belongs to a folder no longer chosen.
      if (last.folder !== folder) store.setCommercials([]);
      log.warn({ folder, err: error }, "could not read the commercials folder");
    }
  }

  async #refill({ playlist }: PlayerState): Promise<void> {
    const { store, library, log } = this.#d;
    let scanned: string[];
    try {
      // A fresh scan lets playlists that follow a folder pick up new videos.
      scanned = await library.scan();
      store.refreshFolderPlaylists(scanned);
    } catch (error) {
      log.error({ err: error }, "could not read the media folder");
      // A playlist can still play from what it already holds.
      if (playlist !== null) store.refill(store.playlistItems(playlist), playlist);
      return;
    }
    if (playlist !== null && store.refill(store.playlistItems(playlist), playlist) > 0) return;
    const current = store.player().path;
    // The store leaves commercials out too; dropping them first keeps the pick full.
    const folder = commercialsFolder(store);
    const files = scanned.filter((f) => !store.isBlocked(f) && !inCommercials(f, folder));
    const others = files.filter((f) => f !== current);
    const pool = others.length > 0 ? others : files;
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j]!, pool[i]!];
    }
    store.refill(pool.slice(0, REFILL_SIZE), playlist);
  }

  /** Black, silent picture, so people who join now still see a live stream. */
  async #slate(stop: AbortSignal, status: string, until: () => boolean, timed = false) {
    const end = timed ? Date.now() + this.#d.retryMs : Number.POSITIVE_INFINITY;
    await this.#show({ kind: "slate" }, stop, status, () => until() || Date.now() >= end);
    // If the slate itself cannot play, do not spin.
    while (!stop.aborted && !until() && Date.now() < end) {
      this.#d.onAlive(status);
      await sleep(this.#d.pollMs);
    }
  }

  /** Plays a source until it ends or `done` says the store wants something else. */
  async #show(
    source: Source,
    stop: AbortSignal,
    status: string,
    done: () => boolean,
    onPosition?: (seconds: number) => void,
  ): Promise<number | undefined> {
    const change = new AbortController();
    this.#d.onAlive(status);
    const timer = setInterval(() => {
      if (change.signal.aborted) return; // no more heartbeats: a stuck shutdown must be noticed
      if (done()) change.abort();
      else this.#d.onAlive(status);
    }, this.#d.pollMs);
    try {
      return await this.#d.output.play(
        source,
        AbortSignal.any([stop, change.signal]),
        onPosition,
      );
    } finally {
      clearInterval(timer);
    }
  }
}

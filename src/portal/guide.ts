import { COMMERCIAL_TITLE } from "../core/commercials.ts";
import { title } from "../core/library.ts";
import type { PlayerState } from "../core/store.ts";

/**
 * The TV Guide: what's on now and next on the channel, with start times worked
 * out from the files' lengths. Times assume each show plays to the end, with a
 * commercial break after it when breaks are on. A show whose length isn't
 * known yet still gets its start time, but what follows it gets none.
 */

export interface GuideEntry {
  title: string;
  /** Milliseconds since 1970, or null when it can't be worked out. */
  start: number | null;
  end: number | null;
  kind: "show" | "break";
  /** On the air now. */
  now: boolean;
}

export interface GuideInput {
  player: Pick<PlayerState, "path" | "position" | "duration" | "commercial">;
  queue: readonly string[];
  /** Known lengths in seconds. */
  durations: ReadonlyMap<string, number>;
  /** Breaks are on and there are commercials to play. */
  breaks: boolean;
  /** Seconds a break is taken to last. */
  breakSeconds: number;
  now: number;
  /** Stop listing this far ahead. */
  horizonMs: number;
  /** And after this many entries. */
  maxEntries: number;
}

/** Used for breaks until some commercials have been measured: they run 20 seconds to 2 minutes. */
export const DEFAULT_BREAK_SECONDS = 60;

export function buildGuide(o: GuideInput): GuideEntry[] {
  const entries: GuideEntry[] = [];
  const until = o.now + o.horizonMs;
  let at: number | null = o.now;
  const { player } = o;
  if (player.path !== null) {
    const length = player.duration ?? o.durations.get(player.path) ?? null;
    const start = o.now - player.position * 1000;
    at = length === null ? null : start + length * 1000;
    entries.push({
      title: player.commercial ? COMMERCIAL_TITLE : title(player.path),
      start,
      end: at,
      kind: player.commercial ? "break" : "show",
      now: true,
    });
  }
  let afterShow = player.path !== null && !player.commercial;
  const add = (entry: Omit<GuideEntry, "start" | "end" | "now">, seconds: number | null) => {
    const start = at;
    at = start === null || seconds === null ? null : start + seconds * 1000;
    entries.push({ ...entry, start, end: at, now: false });
  };
  for (const path of o.queue) {
    if (entries.length >= o.maxEntries || (at !== null && at >= until)) break;
    if (afterShow && o.breaks) add({ title: COMMERCIAL_TITLE, kind: "break" }, o.breakSeconds);
    add({ title: title(path), kind: "show" }, o.durations.get(path) ?? null);
    afterShow = true;
  }
  return entries.slice(0, o.maxEntries);
}

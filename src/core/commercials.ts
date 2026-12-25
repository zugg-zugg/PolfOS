import { title } from "./library.ts";
import type { Store } from "./store.ts";

/**
 * Commercial breaks: after each show, one commercial picked at random from a
 * folder of the media library plays before the next show. Admins turn them on
 * and choose the folder in the Control Panel. The streamer scans the folder;
 * the store picks the commercial when it moves on to the next item.
 */

export const DEFAULT_COMMERCIALS_FOLDER = "Commercials";
/** What viewers see in place of a commercial's file name. */
export const COMMERCIAL_TITLE = "Commercial break";

export function commercialsOn(store: Store): boolean {
  return store.liveSetting("commercialsOn") === true;
}

export function commercialsFolder(store: Store): string {
  const live = store.liveSetting("commercialsFolder");
  return typeof live === "string" && live !== "" ? live : DEFAULT_COMMERCIALS_FOLDER;
}

/**
 * Turns what an admin typed into a folder path inside the library, or null if
 * it isn't one: "media\Commercials\" -> "media/Commercials". Paths that climb
 * out of the media folder are refused.
 */
export function cleanFolder(input: string): string | null {
  const folder = input.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
  if (folder === "" || folder.length > 1000) return null;
  if (folder.split("/").some((part) => part === "." || part === ".." || part.startsWith("."))) return null;
  return folder;
}

/** Whether a library file is inside the commercials folder. */
export function inCommercials(path: string, folder: string): boolean {
  return path.startsWith(`${folder}/`);
}

/** The title to show for what's playing: commercials aren't named. */
export function shownTitle(p: { path: string; commercial: boolean }): string {
  return p.commercial ? COMMERCIAL_TITLE : title(p.path);
}

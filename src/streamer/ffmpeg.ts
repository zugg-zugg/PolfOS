import { execFile } from "node:child_process";
import type { Settings } from "../core/config.ts";
import { MediaError } from "./failures.ts";
import type { Source } from "./output.ts";

export interface MediaInfo {
  /** Length in seconds, or null if the file does not say. */
  duration: number | null;
  /** Whether the file has a sound track. */
  audio: boolean;
}

/** Reads a file's length and tracks. Throws MediaError if it has no playable picture. */
export function probe(file: string): Promise<MediaInfo> {
  const args = ["-v", "error", "-of", "json"];
  args.push("-show_entries", "format=duration:stream=codec_type:stream_disposition=attached_pic");
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [...args, `file:${file}`],
      { timeout: 30_000, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        if (error?.code === "ENOENT") return reject(error); // ffprobe itself is missing
        if (error) return reject(new MediaError(lastLine(stderr) || "could not read the file"));
        const info = JSON.parse(stdout) as {
          format?: { duration?: string };
          streams?: { codec_type: string; disposition?: { attached_pic: number } }[];
        };
        const hasVideo = info.streams?.some(
          (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
        );
        if (!hasVideo) return reject(new MediaError("no video track"));
        resolve({
          duration: Number(info.format?.duration) || null,
          audio: info.streams?.some((s) => s.codec_type === "audio") ?? false,
        });
      },
    );
  });
}

/** Seconds between keyframes. Matches the relay's 2-second HLS segments. */
export const KEYFRAME_S = 2;

/**
 * Encodes one source in real time to MPEG-TS on stdout, and reports progress on
 * file descriptor 3.
 *
 * Every source gets the same size, frame rate and codecs, because they are all
 * joined into one stream. No B-frames (the relay refuses reordered frames), a
 * keyframe every 2 seconds so the relay can cut segments and people who join
 * get a picture quickly, and sound exactly as long as the picture, so the
 * joins don't drift.
 */
export function encoderArgs(source: Source, { video, audioBitrateKbps }: Settings): string[] {
  const { width: w, height: h, fps, bitrateKbps } = video;
  const silence = ["-re", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
  // Input 0 is the picture. Sound is the file's own, or silence as input 1.
  // Capital V skips embedded cover art.
  let input: string[];
  let pictureIn: string;
  let soundIn: string;
  if (source.kind === "slate") {
    input = ["-re", "-f", "lavfi", "-i", `color=black:s=${w}x${h}:r=${fps}`, ...silence];
    [pictureIn, soundIn] = ["0:v", "1:a"];
  } else {
    input = ["-re", "-ss", source.offset.toFixed(3), "-i", `file:${source.file}`];
    if (!source.audio) input.push(...silence);
    [pictureIn, soundIn] = ["0:V:0", source.audio ? "0:a:0" : "1:a"];
  }
  const filter = [
    `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
    "setsar=1",
    `fps=${fps}`,
    "format=yuv420p",
  ].join(",");
  let picture = ["-map", pictureIn, "-vf", filter];
  if (source.kind === "file" && source.logo !== undefined) {
    // The logo is the last input. One picture is enough: overlay keeps
    // showing its last frame until the video ends.
    const n = source.audio ? 1 : 2;
    input.push("-i", `file:${source.logo}`);
    picture = ["-filter_complex", `[${pictureIn}]${filter}[base];${logoFilter(w, h, n)}`, "-map", "[v]"];
  }
  const gop = String(fps * KEYFRAME_S);
  return [
    ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:3", "-stats_period", "1"],
    input,
    [...picture, "-map", soundIn],
    ["-c:v", "libx264", "-preset", video.x264Preset, "-bf", "0"],
    ["-g", gop, "-keyint_min", gop, "-sc_threshold", "0"],
    ["-b:v", `${bitrateKbps}k`, "-maxrate", `${Math.round(bitrateKbps * 1.3)}k`],
    ["-bufsize", `${bitrateKbps}k`],
    // Padding the sound and stopping at the end of the picture keeps both the same length.
    ["-af", "aresample=48000,apad", "-shortest"],
    ["-c:a", "aac", "-b:a", `${audioBitrateKbps}k`, "-ar", "48000", "-ac", "2"],
    // One sound frame per PES, so each frame's time is visible to ts-clock.ts.
    // By default several share one PES and only the first one's time is written.
    ["-f", "mpegts", "-pes_payload_size", "0", "pipe:1"],
  ].flat();
}

/**
 * Draws input `n`, the channel's logo, in the bottom-right corner over [base]:
 * a tenth of the picture's height (72 px at 720p), no wider than a third of
 * it, at 80 % opacity, like a TV channel's corner logo.
 */
function logoFilter(w: number, h: number, n: number): string {
  const height = even(h / 10);
  const margin = even(h / 24);
  return [
    `[${n}:v]scale=${even(w / 3)}:${height}:force_original_aspect_ratio=decrease,format=rgba,colorchannelmixer=aa=0.8[logo]`,
    `[base][logo]overlay=W-w-${margin}:H-h-${margin}:format=auto,format=yuv420p[v]`,
  ].join(";");
}

const even = (n: number) => Math.max(2, 2 * Math.round(n / 2));

/**
 * Reads the joined MPEG-TS from stdin and sends it to `destination` without
 * re-encoding. One of these runs for the whole session, so the relay sees one
 * unbroken stream. The sources' timestamps are already joined into one clock
 * on the way in (ts-clock.ts).
 */
export function senderArgs(destination: string, format = "mpegts"): string[] {
  return [
    ["-hide_banner", "-nostdin", "-loglevel", "error"],
    // Keep the timestamps exactly as given: FFmpeg's own "corrections" for
    // joined MPEG-TS would undo ts-clock.ts. Wrapping is still handled.
    ["-copyts", "-f", "mpegts", "-i", "pipe:0"],
    ["-map", "0", "-c", "copy", "-f", format, destination],
  ].flat();
}

export const lastLine = (text: string) => text.trim().split(/\r?\n/).at(-1)?.trim() ?? "";

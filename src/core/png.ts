import { crc32, inflateSync } from "node:zlib";

/**
 * Checks that bytes are a whole, undamaged PNG, without an image library: the
 * signature, every chunk's checksum, and that the picture data unpacks. A bad
 * logo would make FFmpeg fail on every video, so it is refused at upload.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Colour types 4 and 6 carry transparency; palettes and RGB can with a tRNS chunk. */
const ALPHA_TYPES = new Set([4, 6]);
const MAX_SIDE = 8192;

export interface PngInfo {
  width: number;
  height: number;
  /** Has a transparency channel, so the background can be see-through. */
  transparent: boolean;
}

/** Returns the PNG's size, or throws an Error saying in plain words what's wrong. */
export function checkPng(bytes: Buffer): PngInfo {
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error("That isn't a PNG file.");
  let at = 8;
  let header: PngInfo | undefined;
  let colourType = -1;
  let hasTrns = false;
  let ended = false;
  const data: Buffer[] = [];
  while (at + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.subarray(at + 4, at + 8).toString("latin1");
    const end = at + 12 + length;
    if (end > bytes.length) break;
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (crc32(bytes.subarray(at + 4, at + 8 + length)) !== bytes.readUInt32BE(at + 8 + length)) {
      throw new Error("The PNG file is damaged.");
    }
    if (type === "IHDR") {
      if (length !== 13) throw new Error("The PNG file is damaged.");
      colourType = body[9]!;
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), transparent: false };
    } else if (type === "tRNS") hasTrns = true;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") {
      ended = true;
      break;
    }
    at = end;
  }
  if (!header || !ended || data.length === 0) throw new Error("The PNG file is damaged or cut short.");
  if (header.width === 0 || header.height === 0 || header.width > MAX_SIDE || header.height > MAX_SIDE) {
    throw new Error(`The image must be at most ${MAX_SIDE} pixels on each side.`);
  }
  try {
    inflateSync(Buffer.concat(data), { maxOutputLength: 512 * 1024 * 1024 });
  } catch {
    throw new Error("The PNG file is damaged.");
  }
  return { ...header, transparent: ALPHA_TYPES.has(colourType) || hasTrns };
}

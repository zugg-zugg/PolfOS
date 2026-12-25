import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createLog } from "../src/core/log.ts";
import { Store } from "../src/core/store.ts";

process.env.LOG_LEVEL = "silent";
export const log = createLog("test");

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "streamer-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export function memoryStore(...queue: string[]): Store {
  const store = new Store(":memory:");
  for (const path of queue) store.enqueue(path, "user");
  return store;
}

export function mediaFolder(t: TestContext, ...files: string[]): string {
  const dir = tempDir(t);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "");
  }
  return dir;
}

export const paths = (store: Store) => store.queue().map((q) => q.path);

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([head, typed, crc]);
}

/** A real, blank PNG. Colour type 6 is RGBA, 2 is RGB. */
export function makePng(width: number, height: number, colourType = 6): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const row = 1 + width * (colourType === 6 ? 4 : 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc(row * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

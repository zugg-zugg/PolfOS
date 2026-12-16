import assert from "node:assert/strict";
import { test } from "node:test";
import { pino } from "pino";
import { BackshotChat, CHAT_AFTER_MATCH_SECONDS, CHAT_MAX, CHAT_PAGE, KEEP_CHAT_MS } from "../src/casino/backshot-chat.ts";
import { BackshotGame, type TableEvent } from "../src/casino/backshot-game.ts";
import { BackshotStats } from "../src/casino/backshot-stats.ts";
import { Casino, CasinoError } from "../src/casino/casino.ts";
import { CasinoStore } from "../src/casino/store.ts";

function setup() {
  const now = { t: 1_000_000 };
  const store = new CasinoStore(":memory:");
  const log = pino({ level: "silent" });
  const casino = new Casino({ store, log, now: () => now.t });
  const stats = new BackshotStats({ store, now: () => now.t });
  const game = new BackshotGame({ store, casino, stats, log, now: () => now.t });
  const chat = new BackshotChat({ store, game, log, now: () => now.t });
  for (const id of ["a", "b", "c"]) casino.enter({ userId: id, name: `Player ${id}`, avatar: null, nitro: false, booster: false });
  const events: [string | null, TableEvent][] = [];
  game.subscribe((id, e) => events.push([id, e]));
  const table = game.open("a", { wager: "winner", amount: 100 });
  const kinds = () => (store.db.prepare("SELECT type FROM events WHERE type LIKE 'backshot.chat%' ORDER BY id").all() as { type: string }[]).map((r) => r.type);
  return { now, store, game, chat, events, table, kinds };
}

const who = (id: string, admin = false) => ({ userId: id, name: `Player ${id}`, admin });
const status = (n: number) => (e: unknown) => e instanceof CasinoError && e.status === n;

test("players and spectators share one chat; lines go out on the match's stream and are logged", () => {
  const s = setup();
  s.game.join("b", s.table.id);
  const line = s.chat.say(who("a"), s.table.id, "  good   luck  ");
  assert.equal(line.body, "good luck", "spaces are tidied");
  s.chat.say(who("c"), s.table.id, "watching from the rail"); // a spectator
  assert.deepEqual(s.chat.history(s.table.id).map((l) => [l.userId, l.body]), [["a", "good luck"], ["c", "watching from the rail"]]);
  const sent = s.events.filter(([, e]) => e.type === "chat");
  assert.equal(sent.length, 2);
  assert.equal(sent[0]![0], s.table.id, "only this match's streams hear it");
  assert.deepEqual(s.kinds(), ["backshot.chat", "backshot.chat"]);
});

test("chat is open while the table is open or the match is on, and for 2 minutes after it ends", () => {
  const s = setup();
  s.chat.say(who("a"), s.table.id, "anyone?");
  s.game.join("b", s.table.id);
  s.game.concede("b", s.table.id);
  s.chat.say(who("a"), s.table.id, "gg");
  s.now.t += CHAT_AFTER_MATCH_SECONDS * 1000 - 1;
  s.chat.say(who("c"), s.table.id, "good game, both"); // spectators too
  s.now.t += 1;
  assert.throws(() => s.chat.say(who("b"), s.table.id, "gg"), status(409));
  assert.equal(s.chat.history(s.table.id).length, 3, "the history can still be read");

  // A table closed before anyone joined has no "gg" window.
  const t = s.game.open("c", { wager: "winner", amount: 0 });
  s.game.cancel("c", t.id);
  assert.throws(() => s.chat.say(who("c"), t.id, "oh well"), status(409));
  assert.throws(() => s.chat.history("00000000-0000-4000-8000-000000000000"), status(404));
});

test("empty, too long and too fast messages are refused and logged", () => {
  const s = setup();
  assert.throws(() => s.chat.say(who("a"), s.table.id, "   "), status(400));
  assert.throws(() => s.chat.say(who("a"), s.table.id, "x".repeat(CHAT_MAX + 1)), status(400));
  for (let i = 0; i < 20; i++) s.chat.say(who("a"), s.table.id, `line ${i}`);
  assert.throws(() => s.chat.say(who("a"), s.table.id, "one more"), status(429));
  s.now.t += 20_000;
  s.chat.say(who("a"), s.table.id, "fine again");
  assert.equal(s.kinds().filter((k) => k === "backshot.chat.rejected").length, 3);
  assert.equal(s.chat.history(s.table.id).length, 21);
});

test("an admin can delete a line and time a player out of every table's chat", () => {
  const s = setup();
  const bad = s.chat.say(who("c"), s.table.id, "something rude");
  s.chat.remove("admin", bad.id);
  s.chat.remove("admin", bad.id); // twice is fine
  assert.deepEqual(s.chat.history(s.table.id), []);
  assert.deepEqual(s.events.filter(([, e]) => e.type === "chat-delete").map(([, e]) => e), [{ type: "chat-delete", id: bad.id }], "sent once");
  assert.throws(() => s.chat.remove("admin", 9999), status(404));

  assert.throws(() => s.chat.timeout("admin", "c", 5), status(400), "only the listed lengths");
  assert.throws(() => s.chat.timeout("admin", "admin", 60), status(400));
  s.chat.timeout("admin", "c", 600);
  assert.throws(() => s.chat.say(who("c"), s.table.id, "hello?"), status(403));
  s.chat.say(who("c", true), s.table.id, "admins aren't held by timeouts");
  s.now.t += 600_001;
  s.chat.say(who("c"), s.table.id, "back");
  s.chat.timeout("admin", "c", 86_400);
  s.chat.timeout("admin", "c", 0);
  s.chat.say(who("c"), s.table.id, "lifted");
  assert.deepEqual(s.kinds().filter((k) => k !== "backshot.chat"), ["backshot.chat.delete", "backshot.chat.timeout", "backshot.chat.rejected", "backshot.chat.timeout", "backshot.chat.timeout"]);
});

test("the history is the latest page, oldest first", () => {
  const s = setup();
  for (let i = 0; i < CHAT_PAGE + 5; i++) {
    s.chat.say(who(i % 2 ? "a" : "c"), s.table.id, `line ${i}`);
    s.now.t += 1_000;
  }
  const lines = s.chat.history(s.table.id);
  assert.equal(lines.length, CHAT_PAGE);
  assert.equal(lines[0]!.body, "line 5");
  assert.equal(lines.at(-1)!.body, `line ${CHAT_PAGE + 4}`);
});

test("chat older than 7 days is deleted, deleted lines included", () => {
  const s = setup();
  const gone = s.chat.say(who("a"), s.table.id, "old");
  s.chat.remove("admin", gone.id);
  s.chat.say(who("a"), s.table.id, "old too");
  s.now.t += KEEP_CHAT_MS + 1;
  s.chat.say(who("a"), s.table.id, "new");
  s.chat.prune();
  assert.equal((s.store.db.prepare("SELECT COUNT(*) AS n FROM backshot_chat").get() as { n: number }).n, 1);
});

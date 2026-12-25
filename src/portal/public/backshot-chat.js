// Backshot Billiards: the table chat. One chat per match, shared by the players and
// everyone watching. Lines arrive on the match's stream (backshot.js passes them in);
// the history is fetched when the stream (re)connects, so nothing is missed.
// Admins get a delete button and a timeout menu on each line.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const TIMEOUT_LABEL = { 60: "1 min", 600: "10 min", 3600: "1 hour", 86400: "1 day" };

/**
 * When a match's chat closes, in ms since 1970: Infinity while the table waits or the
 * match is on, `afterSeconds` past the end of a match that was played (the "gg"
 * window), and 0 for a table closed before anyone joined. Same rule as the server.
 */
export function chatOpenUntil(m, afterSeconds) {
  if (!m) return 0;
  if (m.status === "open" || m.status === "playing") return Infinity;
  if ((m.status === "done" || m.status === "void") && m.endedAt) return m.endedAt + afterSeconds * 1000;
  return 0;
}

/** `onSignedOut` runs on a 401. `afterSeconds()` is how long chat stays open after a match. */
export function createTableChat({ os, onSignedOut, afterSeconds }) {
  let match = null;
  let lines = [];
  let meta = { max: 300, moderator: false, timedOutUntil: null, timeouts: [] };
  let loadingFor = null;
  let closeTimer;

  const log = h("div", { class: "bs-chatlog", role: "log", "aria-live": "polite", "aria-label": "Table chat" });
  const input = h("input", { type: "text", maxlength: 300, placeholder: "Say something to the table…", "aria-label": "Chat message" });
  const send = h("button", { class: "btn23", type: "button", onclick: () => say() }, "Send");
  const note = h("small", { class: "bs-chatnote" });
  const el = h("fieldset", { class: "kit bs-chat" }, h("legend", {}, "Table chat"), log, h("div", { class: "bs-chatrow" }, input, send), note);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void say();
    }
  });

  const open = () => Date.now() < chatOpenUntil(match, afterSeconds());
  const live = () => match && (match.status === "open" || match.status === "playing");
  const seatClass = (userId) => (match?.players[0]?.userId === userId ? "bs-p0" : match?.players[1]?.userId === userId ? "bs-p1" : "");

  /** Shows this match's chat: the history is loaded when the match changes. */
  function show(m) {
    const changed = !match || match.id !== m.id;
    match = m;
    if (changed) {
      lines = [];
      draw();
      void reload();
    }
    state();
  }

  async function reload() {
    if (!match) return;
    const id = match.id;
    loadingFor = id;
    try {
      const r = await api(`/api/casino/backshot/chat?id=${encodeURIComponent(id)}`);
      if (loadingFor !== id || match?.id !== id) return;
      meta = r;
      lines = r.lines;
      input.maxLength = r.max;
      draw();
      state();
    } catch (error) {
      if (error.status === 401) onSignedOut();
    }
  }

  function state() {
    const out = meta.timedOutUntil && meta.timedOutUntil > Date.now();
    input.disabled = send.disabled = !open() || Boolean(out);
    // Close the box by itself when the "gg" window runs out.
    clearTimeout(closeTimer);
    const until = chatOpenUntil(match, afterSeconds());
    if (open() && until !== Infinity) closeTimer = setTimeout(state, until - Date.now() + 50);
    note.textContent = !open()
      ? "Chat closed after the match."
      : !live()
        ? "The match is over. Chat stays open a couple of minutes for a gg."
      : out
        ? `You're timed out of table chat until ${new Date(meta.timedOutUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`
        : "Players and everyone watching share this chat. Be a good sport.";
  }

  function draw() {
    const stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
    fill(log, lines.length ? lines.map(row) : h("div", { class: "bs-empty" }, "No messages yet."));
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function row(l) {
    const time = new Date(l.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return h("div", { class: "bs-line", "data-id": l.id },
      h("small", {}, time, " "),
      h("b", { class: seatClass(l.userId) }, l.name),
      ": ",
      h("span", {}, l.body),
      meta.moderator ? modTools(l) : null);
  }

  function modTools(l) {
    const pick = h("select", { class: "bs-mod", "aria-label": `Time out ${l.name}`, title: `Time out ${l.name}` },
      h("option", { value: "" }, "⏱"),
      meta.timeouts.map((s) => h("option", { value: s }, TIMEOUT_LABEL[s] ?? `${s} s`)),
      h("option", { value: "0" }, "Lift timeout"));
    pick.addEventListener("change", async () => {
      const seconds = Number(pick.value);
      pick.value = "";
      try {
        await api("/api/admin/casino/backshot/chat/timeout", { userId: l.userId, seconds });
        os.balloon("Table chat", seconds ? `${l.name} is timed out of table chat for ${TIMEOUT_LABEL[seconds]}.` : `${l.name}'s timeout is lifted.`);
      } catch (error) {
        os.balloon("Table chat", error.message);
      }
    });
    const del = h("button", { class: "bs-mod", type: "button", title: "Delete this message", "aria-label": `Delete ${l.name}'s message`, onclick: async () => {
      try {
        await api("/api/admin/casino/backshot/chat/delete", { messageId: l.id });
      } catch (error) {
        os.balloon("Table chat", error.message);
      }
    } }, "✖");
    return h("span", { class: "bs-modtools" }, del, pick);
  }

  async function say() {
    const text = input.value.trim();
    if (!text || !match || send.disabled) return;
    send.disabled = true;
    try {
      await api("/api/casino/backshot/chat", { id: match.id, text });
      input.value = "";
      state();
      input.focus();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      state();
      sound.error();
      note.textContent = error.message;
      if (error.status === 403) void reload();
    }
  }

  return {
    el,
    show,
    close: () => clearTimeout(closeTimer),
    reload,
    /** A line from the stream. */
    line(l) {
      if (!match || l.matchId !== match.id || lines.some((x) => x.id === l.id)) return;
      lines.push(l);
      if (lines.length > 200) lines = lines.slice(-200);
      draw();
    },
    /** An admin took a line down. */
    remove(id) {
      lines = lines.filter((l) => l.id !== id);
      draw();
    },
  };
}

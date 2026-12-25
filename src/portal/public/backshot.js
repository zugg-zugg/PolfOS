// Polfwack Casino: Backshot Billiards. 8-ball against another player, for chips or
// for fun. The server plays out every shot; this window only aims, sends the shot
// and animates the frames that come back, for the players and anyone watching.

import { applyTheme, refreshLobby, watchTheme } from "./casino.js";
import { api, fill, h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";
import { pocketName, rulesPanel } from "./backshot-rules.js";
import { ballChip, drawBall, verifyBackshotMatch } from "./backshot-shared.js";
import { chatOpenUntil, createTableChat } from "./backshot-chat.js";
import { createTournaments } from "./backshot-tourney.js";

const num = (n) => Number(n).toLocaleString();
/** How much wood shows around the cloth, in metres. */
const RAIL = 0.075;
/** Clicks this close to a pocket's centre (metres) call that pocket. */
const POCKET_PICK = 0.09;
/** Pulling the cue back this far (table metres, along the cue) is full power. */
const PULL_FULL = 0.32;
/** Let go with less pull than this (0 to 1) and the stroke is called off, not shot. */
const PULL_MIN = 0.02;
/** After the arrow keys fine-tune the aim, the mouse takes it back once it moves this far (CSS px). */
const KEY_AIM_SLACK = 24;
/** How often this browser tells the table where its cue is (ms). */
const SHARE_AIM_MS = 100;

const FOUL_TEXT = {
  scratch: "scratched",
  "no-contact": "missed every ball",
  "wrong-ball": "hit the wrong ball first",
  "no-cushion": "didn't reach a cushion",
  "shot-clock": "ran out of time",
};
const END_TEXT = {
  eight: (w) => `${w} sank the 8 and wins!`,
  "early-eight": (w, l) => `${l} sank the 8 too early. ${w} wins.`,
  "wrong-pocket": (w, l) => `${l} sank the 8 in the wrong pocket. ${w} wins.`,
  "eight-foul": (w, l) => `${l} fouled on the 8. ${w} wins.`,
  concede: (w, l) => `${l} conceded. ${w} wins.`,
  away: (w, l) => `${l} left the table. ${w} wins.`,
  "both-away": () => "Both players left the table: a draw. Everyone's chips went back.",
  admin: (w) => (w ? `An admin sent ${w} through.` : "An admin called this match off: a draw. Everyone's chips went back."),
  "no-show": (w, l, m) => (m.status === "void" ? `Nobody came to the table, so the higher seed, ${w}, goes through.` : `${l} didn't come to the table. ${w} goes through.`),
  "season-end": () => "The season ended, so this match was called off. Everyone's chips went back.",
  cancelled: () => "This table was closed before anyone joined.",
  expired: () => "Nobody joined in time, so this table closed. The chips went back.",
};

export function createBackshot({ os, onSignedOut }) {
  // ---- state ----
  let info = null; // GET /api/casino/backshot
  let match = null; // the match on the table: yours, or one you're watching
  let watching = false;
  let tab = "tables";
  let closed = false;
  let lobbyStream = null;
  let matchStream = null;
  let streamFor = null;
  let anim = null; // { frames, events, played, start, duration, after }
  let shownShots = 0;
  let lastNote = "";
  let toldAbout = null; // the tournament match the player was last told is ready
  // `locked` is set by the arrow keys, so the mouse doesn't undo a fine-tune; `from` is where the pointer was then.
  let aim = { angle: 0, locked: false, from: null };
  /** The power the keyboard (Up, Down and Space) uses, 1 to 100; a stroke with the mouse sets it too. */
  let power = Number(localStorage.getItem("pc.backshot.power") ?? 50);
  let drag = null; // a stroke being pulled back: { start (table metres), pull 0..1, x, y (client px), touch }
  let remote = null; // the shooter's cue, for the opponent and spectators: { seat, angle, power }
  let crowd = []; // who is at the table: [{ userId, name, rating, seat }]
  let spin = { x: 0, y: 0 };
  let called = null;
  let placing = false;
  let pointer = null; // the pointer over the cloth, in table metres
  let busy = false;
  let infoTimer;
  let clockTimer;
  let rafId = 0;

  // ---- the frame ----
  const statusEl = h("div", {}, "Loading…");
  const balanceEl = h("b", {}, "…");
  const ratingEl = h("b", {}, "…");
  const body = h("div", { class: "bs-body" });
  const el = h("div", { class: "pc backshot" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => leaveTable() }, "Tables"),
      h("button", { type: "button", onclick: () => showRules() }, "Rules"),
      h("button", { type: "button", onclick: () => showTourneys() }, "Tournaments"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    body,
    h("div", { class: "status" }, statusEl, h("div", {}, "Balance: ", balanceEl), h("div", {}, "Rating: ", ratingEl)));

  // ---- the table's parts (built once, kept across redraws) ----
  const canvas = h("canvas", { class: "bs-canvas", tabindex: 0, "aria-label": "Pool table. Move the pointer to aim, then press and drag back to set the power, and let go to shoot." });
  const ctx = canvas.getContext("2d");
  const clockEl = h("div", { class: "led bs-clock", "aria-live": "off" }, "--");
  const plates = [h("div", { class: "bs-plate" }), h("div", { class: "bs-plate" })];
  const meterFill = h("div", { class: "bs-meterfill" });
  const meterOut = h("b", {}, "");
  const meter = h("div", { class: "bs-power", role: "meter", "aria-label": "Power", "aria-valuemin": 0, "aria-valuemax": 100 },
    h("div", { class: "bs-meter" }, meterFill, h("div", { class: "bs-ticks" })), h("span", {}, "Power"), meterOut);
  const spinCanvas = h("canvas", { class: "bs-spin", width: 128, height: 128, tabindex: 0, "aria-label": "Where the cue hits the cue ball. Click to set spin." });
  const crowdList = h("div", { class: "bs-crowdlist" });
  const placeButton = h("button", { class: "btn23", type: "button", onclick: () => setPlacing(!placing) }, "Move cue ball");
  const concedeButton = h("button", { class: "btn23", type: "button", onclick: () => concede() }, "Concede");
  const hint = h("div", { class: "bs-hint" });
  const banner = h("div", { class: "bs-banner", hidden: true });
  const board = h("div", { class: "board bs-board" }, h("div", { class: "bs-fit" }, canvas), banner);
  const chatAfter = () => info?.chatAfterSeconds ?? 120;
  const chat = createTableChat({ os, onSignedOut, afterSeconds: chatAfter });
  let ggTimer;
  const tourneys = createTournaments({ os, onSignedOut, watch: (id) => watch(id), getInfo: () => info });
  const stakeEl = h("small");
  const stopWatchingButton = h("button", { class: "btn23", type: "button", onclick: () => leaveTable() }, "Stop watching");
  // The table screen: players and the clock on top; spin and buttons on the left; the
  // table; the power meter on the right; then the hint, the chat and who's at the table.
  const tableView = h("div", { class: "bs-tableview" },
    h("div", { class: "bs-top" }, plates[0], h("div", { class: "bs-mid" }, clockEl, stakeEl), plates[1]),
    h("div", { class: "bs-side" },
      h("div", { class: "bs-spinbox" }, spinCanvas, h("b", {}, "Spin"), h("small", {}, "Click to set, double-click to reset")),
      h("hr"),
      placeButton, concedeButton, stopWatchingButton,
      h("div", { class: "bs-grow" }),
      h("button", { class: "btn23", type: "button", onclick: () => showRules() }, "Rules"),
      h("button", { class: "btn23", type: "button", onclick: () => leaveTable() }, "Tables")),
    board,
    meter,
    hint,
    h("div", { class: "bs-bottom" }, chat.el, h("fieldset", { class: "kit bs-crowd" }, h("legend", {}, "At the table"), crowdList)));

  // ================================================================ loading and streams

  async function load() {
    try {
      info = await api("/api/casino/backshot");
      if (closed) return;
      applyTheme(info.theme);
      balanceEl.textContent = num(info.balance);
      ratingEl.textContent = num(info.stats.rating);
      if (info.match?.tournamentId && info.match.id !== match?.id && info.match.id !== toldAbout && info.match.status === "playing") {
        // A tournament match just got its two players: one of them is you.
        toldAbout = info.match.id;
        sound.notify();
        os.balloon("Backshot Billiards", `Your tournament match is ready! You have ${Math.round((info.match.showBy - Date.now()) / 60_000) || 1} minutes to come to the table.`, () => {
          watching = false;
          setMatch(info.match);
          tab = "tables";
          render();
        });
      }
      if (info.match && !watching) setMatch(info.match);
      else if (!info.match && match && !watching && (match.status === "open" || match.status === "playing")) {
        // Our match ended while we weren't looking: fetch its last state.
        setMatch(await api(`/api/casino/backshot/match?id=${match.id}`));
      }
      openLobbyStream();
      render();
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Backshot Billiards", error.message);
    }
  }
  const reload = () => {
    clearTimeout(infoTimer);
    infoTimer = setTimeout(load, 150);
  };

  function openLobbyStream() {
    if (lobbyStream) return;
    lobbyStream = new EventSource("/api/casino/backshot/events");
    lobbyStream.addEventListener("tables", () => {
      if (!match || match.status !== "playing") reload();
    });
    lobbyStream.addEventListener("tournaments", () => {
      if (tab === "tourneys" && body.querySelector(".bs-lobby")) void tourneys.refresh();
      reload();
    });
  }

  /** Keeps one stream open on the match being shown: it's also how the server knows a player is at the table. */
  function streamMatch(id) {
    if (streamFor === id) return;
    matchStream?.close();
    matchStream = null;
    streamFor = id;
    if (!id) return;
    matchStream = new EventSource(`/api/casino/backshot/events?id=${encodeURIComponent(id)}`);
    // Every (re)connect fetches the chat again, so lines sent while it was down aren't lost.
    matchStream.addEventListener("open", () => chat.reload());
    matchStream.addEventListener("chat", (e) => chat.line(JSON.parse(e.data).line));
    matchStream.addEventListener("chat-delete", (e) => chat.remove(JSON.parse(e.data).id));
    matchStream.addEventListener("match", (e) => onMatch(JSON.parse(e.data).match));
    matchStream.addEventListener("aim", (e) => {
      const d = JSON.parse(e.data);
      if (!match || d.seat === match.you || anim) return;
      remote = d;
      updateMeter();
      draw();
    });
    matchStream.addEventListener("crowd", (e) => {
      crowd = JSON.parse(e.data).people;
      renderCrowd();
    });
    matchStream.addEventListener("shot", (e) => {
      const d = JSON.parse(e.data);
      play(d.match, d.result, d.outcome, d.seat);
    });
  }

  function setMatch(m) {
    const was = match;
    match = m;
    if (!m) {
      streamMatch(null);
      return;
    }
    if (!was || was.id !== m.id) {
      shownShots = m.shots;
      called = null;
      aim.locked = false;
      drag = null;
      remote = null;
      crowd = [];
      lastNote = "";
    }
    // The stream stays open through the "gg" window, so chat after the match still arrives.
    const until = chatOpenUntil(m, chatAfter());
    streamMatch(Date.now() < until ? m.id : null);
    clearTimeout(ggTimer);
    if (until !== Infinity && Date.now() < until) {
      ggTimer = setTimeout(() => {
        if (match?.id === m.id) streamMatch(null);
      }, until - Date.now() + 100);
    }
  }

  /** A change at the table from the stream. */
  function onMatch(m) {
    if (closed || !match || m.id !== match.id) return;
    if (anim) {
      anim.after = m;
      return;
    }
    const before = match;
    setMatch(m);
    if (before.status === "open" && m.status === "playing") {
      sound.notify();
      os.balloon("Backshot Billiards", `${nameOf(m, 1)} joined your table. Game on!`);
      reload();
    }
    if (before.rack && m.rack && before.rack.turn !== m.rack.turn && m.shots === before.shots && m.status === "playing") {
      lastNote = `${nameOf(m, before.rack.turn)} ran out of time. Ball in hand for ${nameOf(m, m.rack.turn)}.`;
    }
    if (m.status !== "open" && m.status !== "playing" && before.status !== m.status) finished();
    render();
  }

  // ================================================================ playing a shot back

  /** Animates a shot's frames, then shows the match as it stands after it. */
  function play(after, result, outcome, seat) {
    if (closed || !match || after.id !== match.id || after.shots <= shownShots) return;
    shownShots = after.shots;
    // What happened is told once the balls stop, so the status bar doesn't give the shot away.
    const note = shotNote(after, outcome, seat);
    if (reducedMotion() || !result.frames.length) {
      lastNote = note;
      settle(after);
      return;
    }
    lastNote = `${nameOf(after, seat)} shoots…`;
    remote = null;
    drag = null;
    anim = { frames: result.frames, events: result.events, played: 0, start: performance.now(), duration: result.duration, after, note };
    render();
    tick();
  }

  function tick() {
    cancelAnimationFrame(rafId);
    if (!anim || closed) return;
    const t = performance.now() - anim.start;
    while (anim.played < anim.events.length && anim.events[anim.played].t <= t) {
      const e = anim.events[anim.played++];
      if (e.type === "pot") sound.poolPocket();
      else if (e.type === "ball") sound.poolHit();
      else sound.poolCushion();
    }
    draw();
    if (t >= anim.duration) {
      const after = anim.after;
      lastNote = anim.note;
      anim = null;
      settle(after);
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function settle(after) {
    const before = match;
    setMatch(after);
    called = null;
    aim.locked = false;
    remote = null;
    if (after.status !== "playing" && before?.status === "playing") finished();
    render();
  }

  function finished() {
    const m = match;
    if (m.you !== null) {
      const net = (m.pays[m.you] ?? 0) - m.holds[m.you];
      if (m.winner === m.players[m.you].userId) sound.coins();
      else if (m.winner) sound.error();
      if (net !== 0) os.balloon("Backshot Billiards", net > 0 ? `You won ${num(net)} chips!` : `You lost ${num(-net)} chips.`);
    }
    refreshLobby();
    reload();
  }

  function shotNote(m, outcome, seat) {
    const who = nameOf(m, seat);
    if (outcome.rerack) return `The 8 dropped on the break. Re-rack: ${who} breaks again.`;
    if (outcome.fouls.length) return `Foul: ${who} ${outcome.fouls.map((f) => FOUL_TEXT[f] ?? f).join(" and ")}. Ball in hand for ${nameOf(m, seat === 0 ? 1 : 0)}.`;
    if (outcome.tookGroup) return `${who} takes ${outcome.tookGroup}.`;
    if (outcome.potted.length) return `${who} potted ${outcome.potted.join(", ")}${outcome.again ? " and shoots again" : ""}.`;
    return `${who} potted nothing.`;
  }

  const nameOf = (m, seat) => m.players[seat]?.name ?? (seat === 0 ? "Player 1" : "Player 2");

  // ================================================================ actions

  async function act(path, body, what) {
    if (busy) return null;
    busy = true;
    sound.unlock();
    try {
      return await api(path, body);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else {
        sound.error();
        os.balloon(what, error.message);
      }
      return null;
    } finally {
      busy = false;
      render();
    }
  }

  async function openTable(wager, amount) {
    const m = await act("/api/casino/backshot/open", { wager, amount }, "Open a table");
    if (!m) return;
    sound.click();
    setMatch(m);
    await load();
  }

  async function cancelTable() {
    const m = await act("/api/casino/backshot/cancel", { id: match.id }, "Close table");
    if (!m) return;
    setMatch(null);
    await load();
  }

  async function join(id) {
    const m = await act("/api/casino/backshot/join", { id }, "Join table");
    if (!m) return;
    watching = false;
    sound.notify();
    setMatch(m);
    await load();
  }

  async function watch(id) {
    try {
      const m = await api(`/api/casino/backshot/match?id=${encodeURIComponent(id)}`);
      watching = m.you === null;
      tab = "tables";
      setMatch(m);
      render();
    } catch (error) {
      os.balloon("Watch", error.message);
    }
  }

  async function concede() {
    if (!match || match.status !== "playing") return;
    if (!confirm("Concede this match? Your opponent wins.")) return;
    const m = await act("/api/casino/backshot/concede", { id: match.id }, "Concede");
    if (m) onMatch(m);
  }

  async function place(x, y) {
    const m = await act("/api/casino/backshot/place", { id: match.id, x, y }, "Ball in hand");
    if (!m) return;
    sound.click();
    setPlacing(false);
    match = m;
    render();
  }

  /** Shoots at `strength` (0 to 1): a stroke's pull, or the keyboard's power. */
  async function shoot(strength = power / 100) {
    if (!myTurn() || anim || placing) return;
    const cue = cueBall();
    if (!cue) return void os.balloon("Backshot Billiards", "Place the cue ball first.");
    const onEight = match.rack.onEight[match.you] && !match.rack.breakShot;
    if (onEight && called === null) return void os.balloon("Backshot Billiards", "Your group is down: click a pocket to call the 8 first.");
    // The table is drawn with y going down, a mirror of the physics' y going up, so
    // left and right english swap on the way to the server.
    const r = await act("/api/casino/backshot/shoot", {
      id: match.id,
      angle: aim.angle,
      power: strength,
      spinX: -spin.x,
      spinY: spin.y,
      calledPocket: onEight ? called : null,
    }, "Shoot");
    if (r) play(r.match, r.result, r.outcome, match.you);
  }

  function leaveTable() {
    if (match && !watching && (match.status === "open" || match.status === "playing")) {
      tab = "tables";
      render();
      return;
    }
    watching = false;
    setMatch(null);
    tab = "tables";
    void load();
  }

  /** The tournaments, over the table if there is one, like the rules. */
  function showTourneys() {
    tab = "tourneys";
    sound.click();
    renderLobby(true);
  }

  /** The rules, over the table if there is one: the match keeps running, and the Tables tab goes back to it. */
  function showRules() {
    tab = "rules";
    sound.click();
    renderLobby(true);
  }

  // ================================================================ the table: helpers

  const myTurn = () => Boolean(match && match.status === "playing" && !match.showBy && match.you !== null && match.rack && match.rack.turn === match.you && !anim);
  const cueBall = () => match?.rack?.balls.find((b) => b.id === 0 && !b.potted) ?? null;
  const T = () => info.table;
  const R = () => T().ballRadius;

  /** Table metres to canvas CSS pixels, and back. */
  function geometry() {
    const w = canvas.clientWidth || 1;
    const s = w / (T().length + 2 * RAIL);
    return {
      s,
      x: (x) => (x + T().length / 2 + RAIL) * s,
      y: (y) => (y + T().width / 2 + RAIL) * s,
      back: (px, py) => ({ x: px / s - RAIL - T().length / 2, y: py / s - RAIL - T().width / 2 }),
    };
  }

  /** Where the balls are right now: mid-shot from the frames, otherwise from the match. */
  function positions() {
    if (anim) {
      const f = ((performance.now() - anim.start) / 1000) * T().frameRate;
      const i = Math.min(anim.frames.length - 1, Math.floor(f));
      const a = anim.frames[i];
      const b = anim.frames[Math.min(anim.frames.length - 1, i + 1)];
      const k = f - i;
      const out = [];
      for (let id = 0; id < 16; id++) {
        const ax = a[id * 2];
        const bx = b[id * 2];
        if (ax === null) continue;
        const x = bx === null ? ax : ax + (bx - ax) * k;
        const y = bx === null ? a[id * 2 + 1] : a[id * 2 + 1] + (b[id * 2 + 1] - a[id * 2 + 1]) * k;
        out.push({ id, x: x / 1000, y: y / 1000 });
      }
      return out;
    }
    return (match?.rack?.balls ?? []).filter((b) => !b.potted);
  }

  /**
   * The aim line: from the cue ball along the aim to the first ball it would touch
   * (the ghost ball shows where the cue ball meets it) or to a cushion.
   */
  function aimLine(cue, balls) {
    const dx = Math.cos(aim.angle);
    const dy = Math.sin(aim.angle);
    const r = R();
    let ballHit = Infinity;
    let target = null;
    for (const b of balls) {
      if (b.id === 0) continue;
      const mx = b.x - cue.x;
      const my = b.y - cue.y;
      const t = mx * dx + my * dy;
      if (t <= 0) continue;
      const perp2 = mx * mx + my * my - t * t;
      if (perp2 >= 4 * r * r) continue;
      const hit = t - Math.sqrt(4 * r * r - perp2);
      if (hit < ballHit) {
        ballHit = hit;
        target = b;
      }
    }
    // Where the cue ball's edge would meet a cushion.
    const hx = T().length / 2 - r;
    const hy = T().width / 2 - r;
    let wallHit = Infinity;
    if (dx > 0) wallHit = Math.min(wallHit, (hx - cue.x) / dx);
    if (dx < 0) wallHit = Math.min(wallHit, (-hx - cue.x) / dx);
    if (dy > 0) wallHit = Math.min(wallHit, (hy - cue.y) / dy);
    if (dy < 0) wallHit = Math.min(wallHit, (-hy - cue.y) / dy);
    if (wallHit < ballHit) target = null;
    const best = Math.max(0, Math.min(ballHit, wallHit));
    const end = { x: cue.x + dx * best, y: cue.y + dy * best };
    return { end, target };
  }

  // ================================================================ the table: drawing

  function draw() {
    if (!info || !match?.rack || closed) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth;
    const chh = canvas.clientHeight;
    if (!cw || !chh) return;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(chh * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(chh * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const g = geometry();
    const css = getComputedStyle(el);
    const felt = css.getPropertyValue("--bs-felt").trim() || "#0b6623";
    const feltDark = css.getPropertyValue("--bs-felt-dark").trim() || "#064418";
    const rail = css.getPropertyValue("--bs-rail").trim() || "#6b3a1a";
    const railDark = css.getPropertyValue("--bs-rail-dark").trim() || "#3b1d08";
    const sight = css.getPropertyValue("--bs-sight").trim() || "#f5e9c8";
    const L = T().length;
    const W = T().width;
    const r = R();

    // Rails: wood with diamond sights.
    ctx.clearRect(0, 0, cw, chh);
    const wood = ctx.createLinearGradient(0, 0, 0, chh);
    wood.addColorStop(0, rail);
    wood.addColorStop(0.5, railDark);
    wood.addColorStop(1, rail);
    ctx.fillStyle = wood;
    roundRect(0, 0, cw, chh, 10 * (cw / 900));
    ctx.fill();
    ctx.fillStyle = sight;
    for (let i = 1; i < 8; i++) {
      if (i === 4) continue;
      const x = g.x(-L / 2 + (L * i) / 8);
      for (const y of [RAIL / 2, W + RAIL * 1.5]) diamond(x, y * g.s, 3);
    }
    for (let i = 1; i < 4; i++) {
      const y = g.y(-W / 2 + (W * i) / 4);
      for (const x of [RAIL / 2, L + RAIL * 1.5]) diamond(x * g.s, y, 3);
    }

    // The cloth.
    const cloth = ctx.createRadialGradient(g.x(0), g.y(0), 10, g.x(0), g.y(0), g.x(L / 2));
    cloth.addColorStop(0, felt);
    cloth.addColorStop(1, feltDark);
    ctx.fillStyle = cloth;
    ctx.fillRect(g.x(-L / 2), g.y(-W / 2), L * g.s, W * g.s);

    // Head string, shaded behind it while the cue ball must go there.
    const kitchen = myTurn() && match.rack.ballInHand === "kitchen";
    if (kitchen) {
      ctx.fillStyle = "#ffffff14";
      ctx.fillRect(g.x(-L / 2), g.y(-W / 2), (T().headStringX + L / 2) * g.s, W * g.s);
    }
    ctx.strokeStyle = kitchen ? "#ffffffaa" : "#ffffff30";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(g.x(T().headStringX), g.y(-W / 2));
    ctx.lineTo(g.x(T().headStringX), g.y(W / 2));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#ffffff40";
    ctx.beginPath();
    ctx.arc(g.x(L / 4), g.y(0), 2.5, 0, Math.PI * 2);
    ctx.fill();

    // Pockets; the called one gets a gold ring, and on the 8 the one under the pointer lights up.
    const calling = myTurn() && match.rack.onEight[match.you] && !match.rack.breakShot;
    T().pockets.forEach((p, i) => {
      const pr = (p.corner ? 0.062 : 0.056) * g.s;
      ctx.fillStyle = "#050505";
      ctx.beginPath();
      ctx.arc(g.x(p.x), g.y(p.y), pr, 0, Math.PI * 2);
      ctx.fill();
      const hover = calling && pointer && Math.hypot(pointer.x - p.x, pointer.y - p.y) < POCKET_PICK;
      if (called === i || hover) {
        ctx.strokeStyle = called === i ? "#ffd700" : "#ffd70080";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(g.x(p.x), g.y(p.y), pr + 3, 0, Math.PI * 2);
        ctx.stroke();
        ctx.lineWidth = 1;
      }
    });

    const balls = positions();
    const cue = balls.find((b) => b.id === 0);

    // Aim line and ghost ball.
    if (myTurn() && cue && !placing) {
      const { end, target } = aimLine(cue, balls);
      ctx.strokeStyle = "#ffffffb0";
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.moveTo(g.x(cue.x), g.y(cue.y));
      ctx.lineTo(g.x(end.x), g.y(end.y));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = "#ffffffd0";
      ctx.beginPath();
      ctx.arc(g.x(end.x), g.y(end.y), r * g.s, 0, Math.PI * 2);
      ctx.stroke();
      if (target) {
        const ox = target.x - end.x;
        const oy = target.y - end.y;
        const len = Math.hypot(ox, oy) || 1;
        ctx.strokeStyle = "#ffd700c0";
        ctx.beginPath();
        ctx.moveTo(g.x(target.x), g.y(target.y));
        ctx.lineTo(g.x(target.x + (ox / len) * 0.22), g.y(target.y + (oy / len) * 0.22));
        ctx.stroke();
      }
    }

    for (const b of balls) {
      if (b.id === 0 && placing) continue;
      drawBall(ctx, b.id, g.x(b.x), g.y(b.y), r * g.s);
    }

    // The cue stick, drawn back as far as the stroke pulls it: yours, or the shooter's for everyone else.
    if (myTurn() && cue && !placing) drawCue(aim.angle, drag ? drag.pull : 0);
    else if (remote && cue && !anim && match.status === "playing" && remote.seat === match.rack.turn) drawCue(remote.angle, remote.power);

    function drawCue(angle, pull) {
      const back = (r * 1.6 + pull * PULL_FULL * 0.6) * g.s;
      const len = 0.9 * g.s;
      const ux = -Math.cos(angle);
      const uy = -Math.sin(angle);
      const sx = g.x(cue.x) + ux * back;
      const sy = g.y(cue.y) + uy * back;
      ctx.lineCap = "round";
      ctx.strokeStyle = "#e8d3a2";
      ctx.lineWidth = Math.max(3, r * g.s * 0.45);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + ux * len * 0.7, sy + uy * len * 0.7);
      ctx.stroke();
      ctx.strokeStyle = "#5a2d0c";
      ctx.lineWidth = Math.max(4, r * g.s * 0.6);
      ctx.beginPath();
      ctx.moveTo(sx + ux * len * 0.7, sy + uy * len * 0.7);
      ctx.lineTo(sx + ux * len, sy + uy * len);
      ctx.stroke();
      ctx.strokeStyle = "#3a7bd5";
      ctx.lineWidth = Math.max(3, r * g.s * 0.45);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + ux * 3, sy + uy * 3);
      ctx.stroke();
      ctx.lineCap = "butt";
      ctx.lineWidth = 1;
    }

    // Ball in hand: the cue ball follows the pointer, red where it can't go.
    if (placing && pointer) {
      const ok = canPlace(pointer.x, pointer.y);
      ctx.globalAlpha = 0.75;
      drawBall(ctx, 0, g.x(pointer.x), g.y(pointer.y), r * g.s);
      ctx.globalAlpha = 1;
      if (!ok) {
        ctx.strokeStyle = "#ff2a2a";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(g.x(pointer.x), g.y(pointer.y), r * g.s + 2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.lineWidth = 1;
      }
    }

    function roundRect(x, y, w, hh, rad) {
      ctx.beginPath();
      ctx.moveTo(x + rad, y);
      ctx.arcTo(x + w, y, x + w, y + hh, rad);
      ctx.arcTo(x + w, y + hh, x, y + hh, rad);
      ctx.arcTo(x, y + hh, x, y, rad);
      ctx.arcTo(x, y, x + w, y, rad);
      ctx.closePath();
    }
    function diamond(x, y, size) {
      ctx.beginPath();
      ctx.moveTo(x, y - size);
      ctx.lineTo(x + size, y);
      ctx.lineTo(x, y + size);
      ctx.lineTo(x - size, y);
      ctx.closePath();
      ctx.fill();
    }
  }

  /** The same check the server makes (canPlaceCueBall), so the ghost ball turns red in the right places. */
  function canPlace(x, y) {
    const r = R();
    if (Math.abs(x) > T().length / 2 - r || Math.abs(y) > T().width / 2 - r) return false;
    if (match.rack.ballInHand === "kitchen" && x > T().headStringX) return false;
    return match.rack.balls.every((b) => b.id === 0 || b.potted || Math.hypot(b.x - x, b.y - y) >= 2 * r);
  }

  function drawSpin() {
    const c = spinCanvas.getContext("2d");
    const s = spinCanvas.width;
    c.clearRect(0, 0, s, s);
    drawBall(c, 0, s / 2, s / 2, s / 2 - 4);
    c.strokeStyle = "#0004";
    c.beginPath();
    c.moveTo(s / 2, 8);
    c.lineTo(s / 2, s - 8);
    c.moveTo(8, s / 2);
    c.lineTo(s - 8, s / 2);
    c.stroke();
    const px = s / 2 + spin.x * (s / 2 - 12);
    const py = s / 2 - spin.y * (s / 2 - 12);
    c.fillStyle = "#cc0000";
    c.beginPath();
    c.arc(px, py, 8, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = "#fff";
    c.lineWidth = 2;
    c.stroke();
    c.lineWidth = 1;
  }

  function setSpin(x, y) {
    const d = Math.hypot(x, y);
    spin = d > 1 ? { x: x / d, y: y / d } : { x, y };
    drawSpin();
  }
  spinCanvas.addEventListener("click", (e) => {
    const r = spinCanvas.getBoundingClientRect();
    setSpin(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
    sound.click();
  });
  spinCanvas.addEventListener("dblclick", () => setSpin(0, 0));

  function setPlacing(on) {
    placing = on && myTurn() && Boolean(match.rack.ballInHand);
    render();
  }

  // ---- the stroke: aim with the pointer, press and pull back for power, let go to shoot ----
  const toTable = (e) => {
    const r = canvas.getBoundingClientRect();
    return geometry().back(e.clientX - r.left, e.clientY - r.top);
  };
  const aimAt = (p, cue) => {
    aim.angle = Math.atan2(p.y - cue.y, p.x - cue.x);
  };

  canvas.addEventListener("pointermove", (e) => {
    if (!match?.rack || !info) return;
    pointer = toTable(e);
    const cue = cueBall();
    if (drag) {
      // Only pulling straight back along the cue counts; moving sideways doesn't turn it.
      const d = (drag.start.x - pointer.x) * Math.cos(aim.angle) + (drag.start.y - pointer.y) * Math.sin(aim.angle);
      drag.pull = Math.min(1, Math.max(0, d / PULL_FULL));
      updateMeter();
      updateHint();
      shareAim();
    } else if (myTurn() && cue && !placing) {
      if (aim.locked && Math.hypot(e.clientX - aim.from.x, e.clientY - aim.from.y) > KEY_AIM_SLACK) aim.locked = false;
      // On a touch screen there's no hover: a tap aims instead (see pointerup).
      if (!aim.locked && e.pointerType === "mouse") {
        aimAt(pointer, cue);
        shareAim();
      }
    }
    draw();
  });
  canvas.addEventListener("pointerleave", () => {
    pointer = null;
    draw();
  });
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !myTurn()) return;
    const p = toTable(e);
    if (placing) {
      if (canPlace(p.x, p.y)) void place(p.x, p.y);
      else sound.error();
      return;
    }
    const calling = match.rack.onEight[match.you] && !match.rack.breakShot;
    if (calling) {
      const i = info.table.pockets.findIndex((q) => Math.hypot(q.x - p.x, q.y - p.y) < POCKET_PICK);
      if (i >= 0) {
        called = i;
        sound.click();
        render();
        return;
      }
    }
    if (!cueBall() || anim) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drag = { start: p, pull: 0, x: e.clientX, y: e.clientY, touch: e.pointerType !== "mouse" };
    sound.unlock();
    updateMeter();
    updateHint();
  });
  canvas.addEventListener("pointerup", (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (d.pull >= PULL_MIN && myTurn()) {
      power = Math.max(1, Math.round(d.pull * 100));
      localStorage.setItem("pc.backshot.power", String(power));
      void shoot(d.pull);
    } else {
      // A tap on a touch screen aims there; otherwise letting go without pulling calls the stroke off.
      const cue = cueBall();
      if (d.touch && cue && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 10) {
        aimAt(toTable(e), cue);
        aim.locked = false;
      }
      shareAim();
    }
    updateMeter();
    render();
  });
  /** Calls off a stroke being pulled back: Esc, a right-click, or the pointer being taken away. */
  function cancelStroke() {
    if (!drag) return;
    drag = null;
    shareAim();
    updateMeter();
    render();
  }
  canvas.addEventListener("pointercancel", cancelStroke);
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    cancelStroke();
  });

  el.tabIndex = -1;
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && drag) {
      e.preventDefault();
      return cancelStroke();
    }
    if (!myTurn() || drag || e.target.closest("input, select, textarea, button")) return;
    const step = (e.shiftKey ? 0.25 : 2) * (Math.PI / 180);
    if (e.key === "ArrowLeft") aim.angle -= step;
    else if (e.key === "ArrowRight") aim.angle += step;
    else if (e.key === "ArrowUp") power = Math.min(100, power + 5);
    else if (e.key === "ArrowDown") power = Math.max(1, power - 5);
    else if (e.key === " ") void shoot();
    else return;
    e.preventDefault();
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      localStorage.setItem("pc.backshot.power", String(power));
      updateMeter();
    } else if (e.key !== " ") {
      // The keys hold the aim until the mouse moves away from where it was.
      aim.locked = true;
      aim.from = lastClient;
      shareAim();
    }
    draw();
  });
  let lastClient = { x: -1e6, y: -1e6 };
  el.addEventListener("pointermove", (e) => {
    lastClient = { x: e.clientX, y: e.clientY };
  });

  /** Tells the table where this player's cue is, at most every SHARE_AIM_MS, so others see it move. */
  let aimSent = 0;
  let aimTimer = 0;
  let aimBusy = false;
  function shareAim() {
    clearTimeout(aimTimer);
    if (!myTurn() || placing) return;
    const wait = SHARE_AIM_MS - (performance.now() - aimSent);
    if (wait > 0 || aimBusy) {
      aimTimer = setTimeout(shareAim, Math.max(wait, 30));
      return;
    }
    aimSent = performance.now();
    aimBusy = true;
    api("/api/casino/backshot/aim", { id: match.id, angle: aim.angle, power: drag ? drag.pull : 0 })
      .catch(() => {}) // Only a picture for the others: a lost one is fine.
      .finally(() => {
        aimBusy = false;
      });
  }

  /** The power meter: the stroke being pulled, the shooter's for watchers, or the keyboard's power (dimmed). */
  function updateMeter() {
    const mine = myTurn();
    const value = drag ? drag.pull : mine ? power / 100 : remote && match?.rack && remote.seat === match.rack.turn ? remote.power : 0;
    const pct = Math.round(value * 100);
    meterFill.style.cssText = `height: ${100 - pct}%`; // the dark cover over the part not reached
    meter.classList.toggle("set", mine && !drag);
    meter.setAttribute("aria-valuenow", String(pct));
    meterOut.textContent = mine || pct ? `${pct} %` : "";
  }

  /** Who is at the table, beside the chat: players with their seat colour, then spectators. */
  function renderCrowd() {
    fill(crowdList, crowd.length
      ? crowd.map((p) => h("div", { class: `bs-who${p.seat === null ? "" : ` bs-p${p.seat}`}` },
        h("span", {}, p.seat === null ? "" : "● ", p.name), h("b", {}, num(p.rating))))
      : h("small", {}, "Just you so far."));
  }

  new ResizeObserver(() => draw()).observe(canvas);

  // ================================================================ rendering

  function render() {
    if (closed || !info) return;
    // A match with a rack is on the table (being played, watched, or just over) unless the rules or tournaments are up.
    if (match?.rack && match.status !== "open" && tab !== "rules" && tab !== "tourneys") renderTable();
    else renderLobby();
  }

  function renderTable() {
    const m = match;
    const live = m.status === "playing";
    const me = m.you;
    for (const seat of [0, 1]) {
      const p = m.players[seat];
      const g = m.rack.groups[seat];
      const left = g ? m.rack.balls.filter((b) => !b.potted && (g === "solids" ? b.id >= 1 && b.id <= 7 : b.id >= 9)).map((b) => b.id) : [];
      const turn = live && m.rack.turn === seat;
      fill(plates[seat],
        h("div", { class: "bs-name" }, turn ? "▶ " : "", p?.name ?? "Waiting…", me === seat ? " (you)" : ""),
        h("div", { class: "bs-group" }, g ? (g === "solids" ? "Solids" : "Stripes") : "No group yet",
          m.wager === "ball" && g ? ` · ${m.rack.potted[seat]} potted` : "",
          m.away[seat] ? h("span", { class: "bs-away" }, " · away") : ""),
        h("div", { class: "bs-left" }, g && !left.length ? [ballChip(8, 14), " on the 8"] : left.map((id) => ballChip(id, 14))));
      plates[seat].classList.toggle("on", turn);
    }

    const stake = m.tournamentId ? "Tournament match" : m.amount ? (m.wager === "ball" ? `${num(m.amount)} chips a ball` : `${num(m.amount)} chips each, winner takes all`) : "Friendly: no chips";
    const mine = myTurn();
    if (!mine) drag = null;
    if (live && mine && m.rack.ballInHand && !cueBall() && !placing) placing = true;
    updateHint();
    placeButton.hidden = !(mine && m.rack.ballInHand);
    placeButton.textContent = placing ? "Aim instead" : "Move cue ball";
    placeButton.disabled = placing && !cueBall();
    concedeButton.hidden = !(live && me !== null);

    if (!live && m.status !== "open") {
      const w = m.winner ? (m.winner === m.players[0].userId ? 0 : 1) : null;
      const text = END_TEXT[m.endReason]?.(w === null ? "" : nameOf(m, w), w === null ? "" : nameOf(m, w === 0 ? 1 : 0), m) ?? "Match over.";
      const net = me !== null ? (m.pays[me] ?? 0) - m.holds[me] : null;
      fill(banner,
        h("div", { class: "bs-result" }, text),
        net !== null && m.amount ? h("div", { class: net >= 0 ? "bs-up" : "bs-down" }, net >= 0 ? `+${num(net)} chips` : `${num(net)} chips`) : null,
        h("div", { class: "bs-flexend" },
          m.serverSeed ? h("button", { class: "btn23", type: "button", onclick: () => verifyBackshotMatch(os, m) }, "Check fairness") : null,
          m.tournamentId
            ? h("button", { class: "btn23", type: "button", onclick: () => { leaveTable(); tab = "tourneys"; tourneys.show(m.tournamentId); render(); } }, "Back to the bracket")
            : h("button", { class: "btn23", type: "button", onclick: () => leaveTable() }, "Back to tables")));
      banner.hidden = false;
    } else banner.hidden = true;

    // Built once and kept, so typing in the chat isn't interrupted by the game's updates.
    if (tableView.parentNode !== body) fill(body, tableView);
    stakeEl.textContent = stake;
    stopWatchingButton.hidden = me !== null;
    chat.show(m);
    statusEl.textContent = lastNote || (live ? `Rack ${m.rackNo + 1} · ${stake}` : "Match over.");
    updateClock();
    updateMeter();
    renderCrowd();
    drawSpin();
    requestAnimationFrame(() => draw());
  }

  function updateHint() {
    const m = match;
    const me = m.you;
    const mine = myTurn();
    const onEight = mine && m.rack.onEight[me] && !m.rack.breakShot;
    const stroke = "Aim with the mouse, then press and drag back to set the power. Let go to shoot.";
    if (m.status !== "playing") hint.textContent = "";
    else if (anim) hint.textContent = "…";
    else if (mine && drag) hint.textContent = drag.pull < PULL_MIN
      ? "Pull back to set the power. To call it off, let go without pulling, press Esc or right-click."
      : `Power ${Math.round(drag.pull * 100)} %. Let go to shoot.`;
    else if (mine && placing) hint.textContent = m.rack.ballInHand === "kitchen" ? "Ball in hand: click behind the line to place the cue ball." : "Ball in hand: click anywhere to place the cue ball.";
    else if (mine && onEight && called === null) hint.textContent = "All your balls are down. Click a pocket to call the 8.";
    else if (mine && onEight) hint.textContent = `8 ball, ${pocketName(called)} pocket. ${stroke}`;
    else if (mine) hint.textContent = `${stroke} Arrow keys fine-tune the aim (Shift for finer), Up and Down set the power, Space shoots.`;
    else if (m.showBy) hint.textContent = me === null ? "Waiting for both players to come to the table." : `Waiting for ${nameOf(m, me === 0 ? 1 : 0)} to come to the table. If they don't, you go through.`;
    else if (me !== null) hint.textContent = `${nameOf(m, m.rack.turn)} is shooting.`;
    else hint.textContent = `Watching ${nameOf(m, 0)} vs ${nameOf(m, 1)}.`;
  }

  function updateClock() {
    if (match?.status === "playing" && match.showBy) {
      // A tournament match waiting for its players: minutes and seconds left to show up.
      const left = Math.max(0, Math.ceil((match.showBy - Date.now()) / 1000));
      clockEl.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      clockEl.classList.toggle("low", left <= 60);
      return;
    }
    if (!match || match.status !== "playing" || !match.deadline) {
      clockEl.textContent = "--";
      clockEl.classList.remove("low");
      return;
    }
    const left = Math.max(0, Math.ceil((match.deadline - Date.now()) / 1000));
    clockEl.textContent = String(left).padStart(2, "0");
    clockEl.classList.toggle("low", left <= 10);
  }

  // ---- the lobby ----

  /** The lobby is built once per tab; table changes refill only `lobbyLive`, so typing in the form isn't interrupted. */
  let lobbyTab = null;
  const lobbyLive = h("div");
  const wagerInput = h("select", { "aria-label": "Wager" }, h("option", { value: "winner" }, "Winner takes all"), h("option", { value: "ball" }, "Per ball"));
  wagerInput.value = localStorage.getItem("pc.backshot.wager") ?? "winner";
  const amountInput = h("input", { type: "number", min: 0, step: 1, value: localStorage.getItem("pc.backshot.amount") ?? 500, "aria-label": "Chips" });
  const wagerNote = h("small", { class: "bs-note" });
  const openButton = h("button", { class: "go bs-small", type: "button", onclick: () => openTable(wagerInput.value, chipsWanted()) }, "Open Table");
  const openForm = h("fieldset", { class: "kit" }, h("legend", {}, "Open a table"),
    h("div", { class: "row" }, "Wager:", wagerInput),
    h("div", { class: "row" }, "Chips:", amountInput),
    wagerNote,
    h("div", { class: "bs-flexend" }, openButton));
  const chipsWanted = () => Math.max(0, Math.floor(Number(amountInput.value) || 0));
  function explainWager() {
    const a = chipsWanted();
    wagerNote.textContent = a === 0
      ? "A friendly: no chips change hands, and your rating still counts."
      : wagerInput.value === "ball"
        ? `Each player puts up ${num(a * (info?.ballHold ?? 8))} chips (${info?.ballHold ?? 8} × the ball price). Your opponent pays you ${num(a)} for each of your balls you pot, and one more for the rack.`
        : `Each player puts up ${num(a)}. The winner gets ${num(a * 2)}.`;
    localStorage.setItem("pc.backshot.wager", wagerInput.value);
    localStorage.setItem("pc.backshot.amount", String(a));
  }
  wagerInput.addEventListener("change", explainWager);
  amountInput.addEventListener("input", explainWager);

  async function renderLobby(force = false) {
    if (closed || !info) return;
    statusEl.textContent = match?.status === "playing"
      ? (watching ? "The match you're watching is still on: the Tables tab goes back to it." : "Your match is still on: the Tables tab goes back to it.")
      : !info.season ? "Play is paused between seasons." : info.enabled ? "Open a table or join one." : "Backshot Billiards is closed right now.";
    const shown = body.querySelector(".bs-lobby");
    if (!force && shown && lobbyTab === tab) {
      if (tab === "tables") fill(lobbyLive, tablesPane());
      return;
    }
    lobbyTab = tab;
    const tabs = [["tables", "Tables"], ["watch", "Watch"], ["tourneys", "Tournaments"], ["leaderboard", "Leaderboard"], ["stats", "My Stats"], ["rules", "Rules"]];
    const nav = h("div", { class: "bs-tabs", role: "tablist" },
      tabs.map(([id, label]) => h("button", { type: "button", class: tab === id ? "on" : "", role: "tab", "aria-selected": String(tab === id), onclick: () => { tab = id; sound.click(); render(); } }, label)));
    const pane = h("div", { class: "bs-pane" });
    fill(body, h("div", { class: "bs-lobby" }, h("div", { class: "bs-logo" }, "BACKSHOT BILLIARDS", h("small", {}, "8-ball, player vs player")), nav, pane));
    try {
      if (tab === "tables") {
        explainWager();
        fill(lobbyLive, tablesPane());
        fill(pane, lobbyLive);
      } else if (tab === "watch") fill(pane, watchPane(await api("/api/casino/backshot/live")));
      else if (tab === "tourneys") {
        fill(pane, tourneys.el);
        await tourneys.refresh();
      }
      else if (tab === "leaderboard") fill(pane, leaderboardPane(await api("/api/casino/backshot/leaderboard?limit=50")));
      else if (tab === "stats") fill(pane, statsPane(await api("/api/casino/backshot/stats")));
      else fill(pane, rulesPanel(info));
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else fill(pane, h("p", {}, error.message));
    }
  }

  function tablesPane() {
    const mine = match && !watching && (match.status === "open" || match.status === "playing") ? match : null;
    const others = info.tables.filter((t) => t.id !== mine?.id);
    const closesIn = (t) => Math.max(0, Math.ceil((t.createdAt + info.openTableMinutes * 60_000 - Date.now()) / 60_000));
    const can = Boolean(info.enabled && info.season);
    openButton.disabled = !can || busy;
    return [
      mine?.status === "playing"
        ? h("div", { class: "bs-mine" }, "Your match is on. ", h("button", { class: "go bs-small", type: "button", onclick: () => { tab = "tables"; render(); } }, "Back to your table"))
        : mine
          ? h("div", { class: "bs-mine" },
            h("b", {}, "Your table is open. "), `${describe(mine)}. Waiting for someone to join; it closes in ${closesIn(mine)} min if nobody does. `,
            h("button", { class: "btn23", type: "button", onclick: () => cancelTable() }, "Close table"))
          : openForm,
      h("h3", {}, "Open tables"),
      others.length
        ? h("table", { class: "bs-list" },
          h("tr", {}, h("th", {}, "Player"), h("th", {}, "Wager"), h("th", {}, "Closes in"), h("th", {})),
          others.map((t) => h("tr", {},
            h("td", {}, t.players[0].name ?? "Player"),
            h("td", {}, describe(t)),
            h("td", {}, `${closesIn(t)} min`),
            h("td", {}, h("button", { class: "btn23", type: "button", disabled: !can || Boolean(mine), onclick: () => join(t.id) }, "Join")))))
        : h("p", { class: "bs-empty" }, "No open tables. Open one and someone will join!"),
    ];
  }

  const describe = (t) =>
    t.tournamentId ? "Tournament" : t.amount === 0 ? "Friendly" : t.wager === "ball" ? `${num(t.amount)} a ball` : `${num(t.amount)} winner takes all`;

  function watchPane(live) {
    return live.length
      ? h("table", { class: "bs-list" },
        h("tr", {}, h("th", {}, "Match"), h("th", {}, "Wager"), h("th", {}, "Shots"), h("th", {})),
        live.map((m) => h("tr", {},
          h("td", {}, `${nameOf(m, 0)} vs ${nameOf(m, 1)}`),
          h("td", {}, describe(m)),
          h("td", {}, String(m.shots)),
          h("td", {}, h("button", { class: "btn23", type: "button", onclick: () => watch(m.id) }, m.you === null ? "Watch" : "Play")))))
      : h("p", { class: "bs-empty" }, "Nobody is playing right now.");
  }

  function leaderboardPane(rows) {
    return rows.length
      ? h("table", { class: "bs-list" },
        h("tr", {}, ["#", "Player", "Rating", "W", "L", "D", "Tourneys won"].map((t) => h("th", {}, t))),
        rows.map((p) => h("tr", { class: p.userId === info.stats.userId ? "me" : "" },
          h("td", {}, String(p.place)), h("td", {}, p.name ?? "Player"), h("td", {}, h("b", {}, num(p.rating))),
          h("td", {}, num(p.wins)), h("td", {}, num(p.losses)), h("td", {}, num(p.draws)), h("td", {}, num(p.tourneyWins)))))
      : h("p", { class: "bs-empty" }, "No rated matches yet. Be the first!");
  }

  function statsPane(r) {
    const s = r.stats;
    const box = (label, value) => h("div", { class: "bs-stat" }, h("b", {}, value), h("small", {}, label));
    return [
      h("div", { class: "bs-stats" },
        box("Rating", num(s.rating)), box("Wins", num(s.wins)), box("Losses", num(s.losses)), box("Draws", num(s.draws)),
        box("Early 8s", num(s.earlyEights)), box("Tourney wins", num(s.tourneyWins)), box("Tourney losses", num(s.tourneyLosses)),
        box("Tourney prizes", `${num(s.tourneyPrizes)} chips`)),
      h("p", { class: "bs-note" }, "Your rating and stats stay with you for good. Season resets don't touch them."),
      h("h3", {}, "Recent matches"),
      r.history.length
        ? h("table", { class: "bs-list" },
          h("tr", {}, h("th", {}, "When"), h("th", {}, "Opponent"), h("th", {}, "Result"), h("th", {}, "Rating")),
          r.history.map((x) => h("tr", {},
            h("td", {}, new Date(x.at).toLocaleString()),
            h("td", {}, x.opponentName ?? "Player"),
            h("td", { class: x.result === "win" ? "bs-up" : x.result === "loss" ? "bs-down" : "" }, x.result === "win" ? "Won" : x.result === "loss" ? "Lost" : "Draw"),
            h("td", {}, `${num(x.ratingBefore + x.change)} (${x.change >= 0 ? "+" : ""}${x.change})`))))
        : h("p", { class: "bs-empty" }, "No matches yet."),
    ];
  }

  // ---- go ----
  clockTimer = setInterval(() => {
    if (match?.status === "playing") updateClock();
  }, 250);
  const unwatch = watchTheme();
  // The table's colours come from the theme: repaint it when the theme changes.
  const repaint = new MutationObserver(() => draw());
  repaint.observe(document.body, { attributes: true, attributeFilter: ["data-casino-theme"] });
  void load();
  return {
    el,
    close() {
      closed = true;
      clearTimeout(infoTimer);
      clearInterval(clockTimer);
      clearTimeout(ggTimer);
      clearTimeout(aimTimer);
      chat.close();
      cancelAnimationFrame(rafId);
      lobbyStream?.close();
      matchStream?.close();
      unwatch();
      repaint.disconnect();
    },
  };
}

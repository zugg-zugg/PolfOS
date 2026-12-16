// Backshot Billiards: what both the table window and the casino's Provably Fair
// window need. The ball colours and drawing, and the rack check, which repeats
// src/casino/backshot-physics.ts's rack() and backshot-game.ts's breaker pick
// from the revealed seeds. No imports from casino.js, so there's no import cycle.

import { fill, h } from "./lib.js";
import * as sound from "./sounds.js";

/** Ball colours: 1–7 solids, 8 black, 9–15 the same colours as stripes. Ours, drawn in code. */
const COLOURS = ["#f5f1e6", "#f2c500", "#1d4fc4", "#d0281f", "#5b2a8c", "#f07a12", "#1a8a3a", "#7a1c1c", "#111111"];
export const ballColour = (id) => COLOURS[id > 8 ? id - 8 : id];
export const isStripe = (id) => id >= 9;

/** Draws ball `id` at (x, y) with radius r on a 2D canvas context, with its number and a shine. */
export function drawBall(ctx, id, x, y, r) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.clip();
  if (isStripe(id)) {
    ctx.fillStyle = "#f5f1e6";
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
    ctx.fillStyle = ballColour(id);
    ctx.fillRect(x - r, y - r * 0.55, r * 2, r * 1.1);
  } else {
    ctx.fillStyle = ballColour(id);
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  if (id !== 0) {
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(x, y, r * 0.48, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#000";
    ctx.font = `bold ${Math.max(6, Math.round(r * (id > 9 ? 0.62 : 0.72)))}px Tahoma, Verdana, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(id), x, y + r * 0.04);
  }
  const shine = ctx.createRadialGradient(x - r * 0.4, y - r * 0.45, r * 0.05, x, y, r * 1.05);
  shine.addColorStop(0, "#ffffffb0");
  shine.addColorStop(0.35, "#ffffff10");
  shine.addColorStop(1, "#00000055");
  ctx.fillStyle = shine;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
  ctx.restore();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.strokeStyle = "#0006";
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** A small ball for lists and status bars, as a canvas element. */
export function ballChip(id, size = 18) {
  const c = h("canvas", { width: size * 2, height: size * 2, class: "bs-chip", "aria-label": id === 0 ? "Cue ball" : `Ball ${id}` });
  c.style.width = `${size}px`;
  c.style.height = `${size}px`;
  drawBall(c.getContext("2d"), id, size, size, size - 1);
  return c;
}

// ================================================================ fairness

const RACK_FLOATS = 15;

/** The same maths as the server (src/casino/fair.ts): `count` numbers in [0, 1) from the seeds. */
async function fairFloats(serverSeed, clientSeed, nonce, count) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const out = [];
  for (let round = 0; out.length < count; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && out.length < count; i += 4) {
      out.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
    }
  }
  return out;
}

export async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The rack from its floats, as rack() makes it: the balls in the triangle front
 * to back, row by row. The 8 is 5th, the back corners hold one solid and one
 * stripe, and the other twelve are picked in order from what's left.
 */
export function rackOrder(f) {
  const pick = (list, r) => list.splice(Math.floor(r * list.length), 1)[0];
  const solids = [1, 2, 3, 4, 5, 6, 7];
  const stripes = [9, 10, 11, 12, 13, 14, 15];
  const solidCorner = pick(solids, f[0]);
  const stripeCorner = pick(stripes, f[1]);
  const [left, right] = f[2] < 0.5 ? [solidCorner, stripeCorner] : [stripeCorner, solidCorner];
  const rest = [...solids, ...stripes];
  let next = 3;
  const order = [];
  for (let i = 0; i < 15; i++) {
    if (i === 4) order.push(8);
    else if (i === 10) order.push(left);
    else if (i === 14) order.push(right);
    else order.push(pick(rest, f[next++]));
  }
  return order;
}

/** Rack `rackNo` of a match, and on rack 0 who breaks (0 = whoever opened the table). */
export async function verifyBackshotRack(serverSeed, clientSeedA, clientSeedB, rackNo) {
  const f = await fairFloats(serverSeed, `${clientSeedA}:${clientSeedB}`, rackNo, RACK_FLOATS + 1);
  return { order: rackOrder(f), breaker: f[RACK_FLOATS] < 0.5 ? 0 : 1 };
}

/** A finished match waiting to be checked in the Provably Fair window. */
let pending = null;
/** Opens the Provably Fair window ready to check a finished Backshot match. */
export function verifyBackshotMatch(os, match) {
  pending = match;
  window.dispatchEvent(new CustomEvent("pc:verify-backshot"));
  os.open("casino-fair");
}

/** The rack checker in the Provably Fair window. */
export function createBackshotVerifier() {
  const v = {
    server: h("input", { type: "text", "aria-label": "Match server seed" }),
    hash: h("input", { type: "text", "aria-label": "Match server seed hash" }),
    a: h("input", { type: "text", "aria-label": "Client seed of the player who opened the table" }),
    b: h("input", { type: "text", "aria-label": "Client seed of the player who joined" }),
    rackNo: h("input", { type: "number", min: 0, value: 0, "aria-label": "Rack number" }),
  };
  for (const input of Object.values(v)) if (input.type === "text") input.classList.add("bs-wide");
  const out = h("div", { class: "out" }, "Every Backshot match has its own seed, shown when the match ends. Open a finished match and press Check fairness, or fill these in.");
  let match = null;

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "A match's server seed is shown once the match is over.");
    const rackNo = Math.max(0, Math.floor(Number(v.rackNo.value) || 0));
    const { order, breaker } = await verifyBackshotRack(serverSeed, v.a.value.trim(), v.b.value.trim(), rackNo);
    const hash = v.hash.value.trim();
    const hashOk = hash ? (await sha256Hex(serverSeed)) === hash : null;
    const rows = [];
    for (let size = 1, i = 0; size <= 5; size++) {
      rows.push(h("div", { class: "bs-trow" }, order.slice(i, i + size).map((id) => ballChip(id, 16))));
      i += size;
    }
    const names = match ? match.players.map((p) => p?.name ?? "?") : ["whoever opened the table", "whoever joined"];
    fill(out,
      h("div", { class: "bs-triangle", "aria-label": `Rack, front to back: ${order.join(", ")}` }, rows),
      h("div", {}, "Front to back: ", h("span", { class: "mono" }, order.join(", "))),
      rackNo === 0 ? h("div", {}, `Breaks first: ${names[breaker]}.`) : h("div", {}, "Re-racks are broken by the same player as before."),
      hashOk === null ? null : h("div", {}, hashOk ? "✔ The seed matches the hash shown during the match." : "✖ The seed doesn't match that hash!"),
      match && rackNo === 0 && match.breaker !== null
        ? h("div", {}, match.breaker === breaker ? "✔ Same breaker as the match." : "✖ A different breaker from the match!")
        : null);
  }

  const prefill = () => {
    if (!pending) return;
    match = pending;
    pending = null;
    v.server.value = match.serverSeed ?? "";
    v.hash.value = match.serverHash;
    v.a.value = match.clientSeeds[0] ?? "";
    v.b.value = match.clientSeeds[1] ?? "";
    v.rackNo.value = "0";
    if (match.serverSeed) void verify();
    else out.textContent = "This match isn't over, so its seed is still secret.";
  };
  window.addEventListener("pc:verify-backshot", prefill);

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Backshot Billiards rack"),
    h("div", { class: "row" }, "Server seed:", v.server),
    h("div", { class: "row" }, "Its hash:", v.hash),
    h("div", { class: "row" }, "Opener's seed:", v.a),
    h("div", { class: "row" }, "Joiner's seed:", v.b),
    h("div", { class: "row" }, "Rack:", v.rackNo),
    h("div", { class: "bs-flexend" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
    out);
  prefill();
  return { el, close: () => window.removeEventListener("pc:verify-backshot", prefill) };
}

// ---- tournament draws ----

/**
 * A tournament's seeding, as the server draws it (src/casino/backshot-tournament.ts):
 * entrants sorted by user ID, then shuffled from the end with
 * floats(serverSeed, "id1,id2,…", 0). Seed 1 first.
 */
export async function drawSeeds(serverSeed, entrants) {
  const order = [...entrants].sort();
  const f = await fairFloats(serverSeed, order.join(","), 0, order.length);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(f[order.length - 1 - i] * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

let pendingDraw = null;
/** Opens the Provably Fair window ready to check a tournament's draw. */
export function verifyBackshotDraw(os, tournament) {
  pendingDraw = tournament;
  window.dispatchEvent(new CustomEvent("pc:verify-backshot-draw"));
  os.open("casino-fair");
}

/** The tournament draw checker in the Provably Fair window. */
export function createBackshotDrawVerifier() {
  const server = h("input", { type: "text", class: "bs-wide", "aria-label": "Tournament server seed" });
  const hash = h("input", { type: "text", class: "bs-wide", "aria-label": "Tournament server seed hash" });
  const ids = h("input", { type: "text", class: "bs-wide", "aria-label": "Entrants' user IDs, separated by commas" });
  const out = h("div", { class: "out" }, "Each tournament's seed is shown once its bracket is drawn. Open a tournament and press Check the draw, or fill these in.");
  let tournament = null;

  async function verify() {
    sound.click();
    const serverSeed = server.value.trim();
    const entrants = ids.value.split(/[\s,]+/).filter(Boolean);
    if (!serverSeed || entrants.length < 2) return void (out.textContent = "Fill in the seed and at least two entrants.");
    const seeds = await drawSeeds(serverSeed, entrants);
    const hashOk = hash.value.trim() ? (await sha256Hex(serverSeed)) === hash.value.trim() : null;
    const nameOf = (id) => tournament?.entrants.find((e) => e.userId === id)?.name ?? id;
    const shown = tournament?.bracket?.seeds.map((s) => s.userId);
    fill(out,
      h("ol", {}, seeds.map((id) => h("li", {}, nameOf(id)))),
      hashOk === null ? null : h("div", {}, hashOk ? "✔ The seed matches the hash shown at sign-up." : "✖ The seed doesn't match that hash!"),
      shown ? h("div", {}, shown.join() === seeds.join() ? "✔ Same seeding as the bracket." : "✖ A different seeding from the bracket!") : null);
  }

  const prefill = () => {
    if (!pendingDraw) return;
    tournament = pendingDraw;
    pendingDraw = null;
    server.value = tournament.serverSeed ?? "";
    hash.value = tournament.serverHash;
    ids.value = tournament.entrants.map((e) => e.userId).join(", ");
    if (tournament.serverSeed) void verify();
    else out.textContent = "The bracket isn't drawn yet, so its seed is still secret.";
  };
  window.addEventListener("pc:verify-backshot-draw", prefill);

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Backshot Billiards tournament draw"),
    h("div", { class: "row" }, "Server seed:", server),
    h("div", { class: "row" }, "Its hash:", hash),
    h("div", { class: "row" }, "Entrants (IDs):", ids),
    h("div", { class: "bs-flexend" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
    out);
  prefill();
  return { el, close: () => window.removeEventListener("pc:verify-backshot-draw", prefill) };
}

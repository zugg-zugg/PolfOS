// Polfwack Casino: Bayou Big Wheel. A 54-segment money wheel on a riverboat deck at dusk.
// Players put chips on symbols; the server spins (from the player's seeds) and this window
// only shows the result: the wheel, the Belle's bonus wheel, Free Spin re-spins, and the
// daily free spin. The Provably Fair box at the bottom repeats any spin from its seeds.
//
// Art: the deck backgrounds and the captain are the owner's pixel art (img/bayou/). The
// wheels, signs, symbols, crocodile, fog, smoke and lights are drawn here in SVG and CSS.

import { applyTheme, refreshLobby, shared, watchTheme } from "./casino.js";
import { api, fill, h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const SEGMENTS = 54;
const RESPINS = 3;

/** The wheel as on the server (src/casino/bayou.ts), clockwise from the flapper. */
const WHEEL = [
  "belle", "catfish", "gator", "fleur", "crawfish", "catfish", "crawfish", "banjo", "catfish", "crawfish",
  "gator", "crawfish", "catfish", "crawfish", "freespin", "catfish", "crawfish", "fleur", "gator", "catfish",
  "crawfish", "crawfish", "crawfish", "catfish", "crawfish", "gator", "catfish", "moon", "crawfish", "crawfish",
  "fleur", "catfish", "crawfish", "gator", "banjo", "catfish", "crawfish", "catfish", "crawfish", "crawfish",
  "gator", "catfish", "crawfish", "crawfish", "fleur", "catfish", "crawfish", "crawfish", "gator", "catfish",
  "crawfish", "catfish", "crawfish", "crawfish",
];
const BET_SYMBOLS = ["crawfish", "catfish", "gator", "fleur", "banjo", "moon", "belle"];
const NAMES = { crawfish: "Crawfish", catfish: "Catfish", gator: "Gator", fleur: "Fleur-de-lis", banjo: "Banjo", moon: "Lucky Moon", belle: "Polfwack Belle", freespin: "Free Spin" };
const COUNT = Object.fromEntries(Object.keys(NAMES).map((s) => [s, WHEEL.filter((w) => w === s).length]));

/** The bonus wheel's shape, as on the server: the 200x top stays put, the rest scale with the edge. */
const BONUS_SHAPE = [20, 50, 25, 200, 20, 30, 40, 20, 100, 25, 30, 20];
const BONUS_TOP = 200;
export function bayouBonusWheel(houseEdgeBp) {
  const target = 1 - houseEdgeBp / BP;
  const spins = 1 + RESPINS / SEGMENTS;
  const mean = (target * SEGMENTS) / spins;
  const top = (BONUS_TOP * target) / 0.99;
  const rest = BONUS_SHAPE.filter((m) => m !== BONUS_TOP).reduce((a, b) => a + b, 0);
  const scale = (mean * BONUS_SHAPE.length - top) / rest;
  return BONUS_SHAPE.map((m) => Math.floor((m === BONUS_TOP ? top : m * scale) * BP));
}
/** Each symbol's multiplier, as on the server. */
export function bayouMultipliers(houseEdgeBp) {
  const target = 1 - houseEdgeBp / BP;
  const spins = 1 + RESPINS / SEGMENTS;
  const bonus = bayouBonusWheel(houseEdgeBp);
  return Object.fromEntries(BET_SYMBOLS.map((s) => [s, s === "belle" ? Math.floor(bonus.reduce((a, b) => a + b, 0) / bonus.length) : Math.floor(((target * SEGMENTS) / COUNT[s] / spins) * BP)]));
}

const num = (n) => Number(n).toLocaleString();
const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
/** 2.2×, 12.66×, 200× */
export const wheelX = (bp) => {
  const m = bp / BP;
  return `${m >= 100 ? Math.round(m) : Number(m.toFixed(m >= 10 ? 1 : 2))}×`;
};
const exact = (bp) => `${(bp / BP).toFixed(4).replace(/\.?0+$/, "")}×`;
const short = (n) => (n >= 1_000_000 ? `${Number((n / 1_000_000).toFixed(1))}M` : n >= 1000 ? `${Number((n / 1000).toFixed(1))}K` : String(n));

// ================================================================ pixel art symbols

const PAL = {
  k: "#1b1210", r: "#e0402e", R: "#8e1b14", c: "#f4e6c2", b: "#8aa0ab", B: "#3b4b55", l: "#dfe6d8", g: "#6cbd4f", G: "#2c5e22",
  y: "#ffd34d", w: "#fffbe8", o: "#f6c23e", O: "#a8741a", n: "#a86b33", N: "#5c3a1a", m: "#fff3b0", M: "#cdb862", s: "#2b2b2b", p: "#d23a2a",
};
const ICONS = {
  crawfish: [
    "r..r....r..r",
    "rr.r....r.rr",
    ".rrr....rrr.",
    "..rr.kk.rr..",
    "...rrrrrr...",
    "....RrrR....",
    "...rrrrrr...",
    "....RrrR....",
    "...rrrrrr...",
    "....rrrr....",
    "...rr..rr...",
    "..rr....rr..",
  ],
  catfish: [
    ".....BBB......",
    "...BbbbbbB...B",
    "..Bbbbbbbbb.Bb",
    ".Bkbbbbbbbbbbb",
    "Bbbbbbbbbbbbbb",
    ".Blllllllllbbb",
    "B.B..BlllB..BB",
    "B..B..........",
  ],
  gator: [
    "........GG......",
    "...GGgggggGG.yG.",
    "GGgggggggggggggG",
    ".GgGgGgggggwgwgg",
    "..G..G..GGgggggG",
    ".........G..G...",
  ],
  fleur: [
    "....o....",
    "...ooo...",
    "...oOo...",
    ".o.ooo.o.",
    "oo.ooo.oo",
    "o..oOo..o",
    "oo.ooo.oo",
    ".ooooooo.",
    "...ooo...",
    "..ooooo..",
    "...o.o...",
  ],
  banjo: [
    "...NNN...",
    "....n....",
    "....n....",
    "....n....",
    "....n....",
    "..nnnnn..",
    ".ncccccn.",
    "nccckcccn",
    "nccckcccn",
    "ncccNcccn",
    ".ncccccn.",
    "..nnnnn..",
  ],
  moon: [
    "...mmmm...",
    ".mmmM.....",
    ".mmM...y..",
    "mmM...yyy.",
    "mmM....y..",
    "mmM.......",
    "mmM.......",
    ".mmM......",
    ".mmmM.....",
    "...mmmm...",
  ],
  belle: [
    "....s..s........",
    "....s..s........",
    "....s..s........",
    "...rrrrrrr......",
    "...cycycyc......",
    "..rrrrrrrrrr....",
    "..cycycycycc.pp.",
    ".rrrrrrrrrrrpppp",
    "NNNNNNNNNNNNpppp",
    ".NNNNNNNNNNN.pp.",
  ],
  freespin: [
    ".....y.....",
    ".....y.....",
    "....yyy....",
    "yyyyyyyyyyy",
    ".yyyyyyyyy.",
    "..yyyyyyy..",
    "..yyyyyyy..",
    ".yyyy.yyyy.",
    ".yy.....yy.",
    "y.........y",
  ],
};
const iconCache = new Map();
/** One path per colour: { w, h, paths: [[fill, d]] }. */
function iconPaths(name) {
  if (iconCache.has(name)) return iconCache.get(name);
  const rows = ICONS[name];
  const byColour = new Map();
  rows.forEach((row, y) => [...row].forEach((ch, x) => {
    if (ch === ".") return;
    byColour.set(ch, (byColour.get(ch) ?? "") + `M${x} ${y}h1v1h-1z`);
  }));
  const out = { w: Math.max(...rows.map((r) => r.length)), h: rows.length, paths: [...byColour].map(([ch, d]) => [PAL[ch], d]) };
  iconCache.set(name, out);
  return out;
}

const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

/** A symbol as an <svg>, `size` pixels on its long side. */
export function pixelIcon(name, size = 32) {
  const ic = iconPaths(name);
  const scale = size / Math.max(ic.w, ic.h);
  return svgEl("svg", { viewBox: `0 0 ${ic.w} ${ic.h}`, width: Math.round(ic.w * scale), height: Math.round(ic.h * scale), "shape-rendering": "crispEdges", "aria-hidden": "true", class: "by-icon" },
    ic.paths.map(([fillC, d]) => svgEl("path", { fill: fillC, d })));
}

/** A symbol inside an SVG drawing, centred on (x, y), `size` units on its long side, turned `deg`. */
function iconG(name, x, y, size, deg = 0) {
  const ic = iconPaths(name);
  const s = size / Math.max(ic.w, ic.h);
  return svgEl("g", { transform: `translate(${x} ${y}) rotate(${deg}) scale(${s}) translate(${-ic.w / 2} ${-ic.h / 2})`, "shape-rendering": "crispEdges" },
    ic.paths.map(([fillC, d]) => svgEl("path", { fill: fillC, d })));
}

// ================================================================ the wheels

/** Where a point at `r` and `deg` (clockwise from 12 o'clock) is. */
const at = (r, deg) => {
  const a = (deg * Math.PI) / 180;
  return [r * Math.sin(a), -r * Math.cos(a)];
};
function wedge(ri, ro, d0, d1) {
  const [a, b] = at(ri, d0);
  const [c, d] = at(ro, d0);
  const [e, f] = at(ro, d1);
  const [g, hh] = at(ri, d1);
  return `M${a} ${b}L${c} ${d}A${ro} ${ro} 0 0 1 ${e} ${f}L${g} ${hh}A${ri} ${ri} 0 0 0 ${a} ${b}Z`;
}

const SEG_FILL = { crawfish: "#f1e2bd", catfish: "#a8231b", gator: "#2d5a2a", fleur: "#5b2a86", banjo: "#1d2a5a", moon: "#0e1638", belle: "#e3b23c", freespin: "#0f7a63" };
const SEG_TEXT = { crawfish: "#6e1a12", catfish: "#fff3d6", gator: "#e9f5d0", fleur: "#ffd34d", banjo: "#f6e3b0", moon: "#fff3b0", belle: "#5a1a0a", freespin: "#fff6b0" };

let wheelIds = 0;

/**
 * A wheel: `segments` = [{ fill, text, label, icon }]. Returns the <svg> and the parts that move.
 * The rim's bulbs (outside the turning part) chase while it spins and flash on a win.
 */
function makeWheel(segments, { inner = 30, iconR = 80, labelR = 52, label = 6, iconSize = 12, hub } = {}) {
  const id = `byw${++wheelIds}`;
  const n = segments.length;
  const step = 360 / n;
  const defs = svgEl("defs", {},
    svgEl("radialGradient", { id: `${id}-brass`, cx: "35%", cy: "30%", r: "75%" },
      svgEl("stop", { offset: "0", "stop-color": "#fff2b8" }), svgEl("stop", { offset: ".45", "stop-color": "#e2b04a" }), svgEl("stop", { offset: "1", "stop-color": "#7a4f12" })),
    svgEl("radialGradient", { id: `${id}-wood`, cx: "50%", cy: "50%", r: "60%" },
      svgEl("stop", { offset: "0", "stop-color": "#8a5a2b" }), svgEl("stop", { offset: "1", "stop-color": "#4a2a10" })));
  const bulbs = Array.from({ length: 36 }, (_, i) => {
    const [x, y] = at(106, i * 10 + 5);
    return svgEl("circle", { cx: x, cy: y, r: 2.6, class: `by-bulb${i % 2 ? " odd" : ""}` });
  });
  const frame = svgEl("g", {},
    svgEl("circle", { r: 110, fill: "#3a200c", stroke: "#e2b04a", "stroke-width": 1.5 }),
    svgEl("circle", { r: 102, fill: `url(#${id}-brass)` }),
    bulbs);
  const rot = svgEl("g", { class: "by-rot" });
  rot.append(svgEl("circle", { r: 99, fill: "#2a1608" }));
  segments.forEach((s, i) => {
    const d0 = i * step;
    const mid = d0 + step / 2;
    rot.append(svgEl("path", { d: wedge(inner, 97, d0, d0 + step), fill: s.fill, stroke: "#2a1608", "stroke-width": 0.6, class: "by-seg", "data-i": i }));
    if (s.icon) {
      const [x, y] = at(iconR, mid);
      rot.append(iconG(s.icon, x, y, iconSize, mid));
    }
    if (s.label) {
      const [x, y] = at(labelR, mid);
      const t = svgEl("text", { x, y, transform: `rotate(${mid - 90} ${x} ${y})`, fill: s.text, "font-size": label, "font-family": "Georgia, 'Times New Roman', serif", "font-weight": "bold", "text-anchor": "middle", "dominant-baseline": "central" });
      t.textContent = s.label;
      rot.append(t);
    }
  });
  // Brass pegs between the segments.
  for (let i = 0; i < n; i++) {
    const [x, y] = at(93, i * step);
    rot.append(svgEl("circle", { cx: x, cy: y, r: 1.8, fill: `url(#${id}-brass)`, stroke: "#3a200c", "stroke-width": 0.5 }));
  }
  // The hub: brass, wood, and a star.
  rot.append(svgEl("circle", { r: inner, fill: `url(#${id}-brass)`, stroke: "#3a200c", "stroke-width": 1 }),
    svgEl("circle", { r: inner - 5, fill: `url(#${id}-wood)`, stroke: "#e2b04a", "stroke-width": 0.8 }));
  if (hub) rot.append(hub);
  // The leather flapper, which doesn't turn.
  const flap = svgEl("g", { class: "by-flap" },
    svgEl("path", { d: "M-6 -116 L6 -116 L2.6 -90 L0 -87 L-2.6 -90 Z", fill: "#7a3e1c", stroke: "#2a1206", "stroke-width": 1 }),
    svgEl("path", { d: "M-3.5 -112 L3.5 -112", stroke: "#e2b04a", "stroke-width": 1.2, "stroke-dasharray": "1.4 1" }),
    svgEl("circle", { cx: 0, cy: -112, r: 2.4, fill: `url(#${id}-brass)` }));
  const el = svgEl("svg", { viewBox: "-118 -120 236 236", class: "by-wheel" }, defs, frame, rot, flap);
  return { el, rot, flap, step, n };
}

/**
 * Turns a wheel so `segment` stops under the flapper, ticking each peg. `state.angle` carries the
 * wheel's angle between spins. Resolves when it stops (at once if motion is reduced).
 */
function spinWheel(w, state, segment, ms, { turns = 4, onPeg, frames }) {
  const jitter = (Math.random() - 0.5) * w.step * 0.6;
  const target = -(segment + 0.5) * w.step + jitter;
  const from = state.angle;
  const extra = (((target - from) % 360) + 360) % 360;
  const to = from + 360 * turns + extra;
  if (ms <= 0) {
    state.angle = to % 360;
    w.rot.setAttribute("transform", `rotate(${state.angle})`);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const start = performance.now();
    let lastPeg = Math.floor(from / w.step);
    let kick = 0;
    const frame = (now) => {
      const t = Math.min(1, (now - start) / ms);
      const e = 1 - (1 - t) ** 3.2;
      const angle = from + (to - from) * e;
      w.rot.setAttribute("transform", `rotate(${angle})`);
      const peg = Math.floor(angle / w.step);
      if (peg !== lastPeg) {
        lastPeg = peg;
        kick = Math.min(24, 8 + (1 - t) * 30);
        onPeg?.();
      }
      kick *= 0.82;
      w.flap.setAttribute("transform", `rotate(${-kick} 0 -112)`);
      if (t < 1) frames.id = requestAnimationFrame(frame);
      else {
        state.angle = to % 360;
        w.rot.setAttribute("transform", `rotate(${state.angle})`);
        w.flap.removeAttribute("transform");
        resolve();
      }
    };
    frames.id = requestAnimationFrame(frame);
  });
}

// ================================================================ the scene

/** Each background, with where its lights, water and smokestacks are (in % of the picture). */
const DECKS = [
  {
    cls: "d2",
    lanterns: [[27.5, 7.6], [44.9, 7.6], [54.4, 7.6], [72.3, 7.6], [3.5, 23.3], [96.3, 23.3]],
    bulbs: [[73, 23.5], [74.6, 26.5], [76.4, 29.5], [78.2, 32.5], [73.6, 33], [80, 35.2]],
    water: 51.5,
    stacks: [[73.9, 21.3], [76.6, 21.8]],
  },
  {
    cls: "d3",
    lanterns: [[16.8, 8], [27, 11.3], [50.1, 9.4], [73.2, 11.3], [83.2, 7.8], [5.3, 23.7], [95.1, 24.1]],
    bulbs: [[12.4, 5], [19.9, 7.1], [34.1, 7.3], [56.4, 7.3], [65.9, 7.2], [87.5, 4.8], [78.9, 39.3], [80.8, 42.5], [75.8, 42.8], [82.7, 42.6]],
    water: 50.5,
    stacks: [[77.5, 21.3], [80.1, 21.3]],
  },
];
const DECK_MS = 120_000;

/** Ol' Boudreaux, the bayou's crocodile: eyes, snout and back ridges above the water, and a wake. */
function crocodile() {
  const rows = [
    "...........yk..............",
    "GGGgg....GgggG..G..G..G....",
    "gggggggggggggggggggggggggg.",
    "wwwwwwwwwwwwwwwwwwwwwwwwwwww",
  ];
  const pal = { ...PAL, w: "#b9a6e8" };
  const byColour = new Map();
  rows.forEach((row, y) => [...row].forEach((ch, x) => {
    if (ch !== ".") byColour.set(ch, (byColour.get(ch) ?? "") + `M${x} ${y}h1v1h-1z`);
  }));
  return svgEl("svg", { viewBox: "0 0 28 4", class: "by-croc-art", "shape-rendering": "crispEdges", "aria-hidden": "true" },
    [...byColour].map(([ch, d]) => svgEl("path", { fill: pal[ch], d, opacity: ch === "w" ? 0.55 : 1 })));
}

const LINES = {
  idle: ["Step right up, cher! Spin the big wheel!", "Laissez les bons temps rouler!", "Who's feelin' lucky tonight?", "Mind ol' Boudreaux the gator out there.", "Put your chips on a symbol and give 'er a spin!", "The Belle spins the bonus wheel. Up to 200×!"],
  win: ["Ça c'est bon!", "Mais yeah! Look at that!", "Now we're cookin', cher!", "Hoo-wee! Winner!"],
  lose: ["Aw, cher. Next one's yours.", "The river giveth, the river taketh.", "Not this time. Spin again?"],
  belle: ["THE BELLE! Bonus wheel, cher!", "Steam's up! Here comes the bonus wheel!"],
  free: ["FREE SPIN! Three more on the house!", "Free Spin! Same bet, three more times!"],
};
const pick = (list) => list[Math.floor(Math.random() * list.length)];

export function createBayou({ os, onSignedOut }) {
  const stage = h("div", { class: "by-stage" });
  const scene = h("div", { class: "by-scene" });
  stage.append(scene);

  // ---- backgrounds, two layers to cross-fade between decks ----
  let deckIndex = Math.floor(Math.random() * DECKS.length);
  const bgA = h("div", { class: `by-bg ${DECKS[deckIndex].cls}` });
  const bgB = h("div", { class: "by-bg", hidden: true });
  const fx = h("div", { class: "by-fx", "aria-hidden": "true" });
  scene.append(bgA, bgB, fx);

  // ---- ambient effects for the deck on show ----
  function drawFx() {
    const d = DECKS[deckIndex];
    const rnd = (a, b) => a + Math.random() * (b - a);
    const glow = (cls, [x, y]) => h("i", { class: cls, style: `left:${x}%;top:${y}%;animation-delay:-${rnd(0, 6).toFixed(2)}s;animation-duration:${rnd(2.2, 5.5).toFixed(2)}s` });
    fill(fx,
      d.lanterns.map((p) => glow("by-lantern", p)),
      d.bulbs.map((p) => glow("by-twinkle", p)),
      h("div", { class: "by-fog one", style: `top:${d.water - 8}%` }),
      h("div", { class: "by-fog two", style: `top:${d.water - 3}%` }),
      Array.from({ length: 7 }, () => h("i", { class: "by-sparkle", style: `left:${rnd(28, 70).toFixed(1)}%;top:${rnd(d.water - 3, d.water + 4).toFixed(1)}%;animation-delay:-${rnd(0, 4).toFixed(2)}s` })),
      h("div", { class: "by-croc", style: `top:${d.water - 1.2}%` }, crocodile()),
      d.stacks.flatMap(([x, y]) => [0, 1, 2].map((k) => h("i", { class: "by-puff", style: `left:${x}%;top:${y}%;animation-delay:-${(k * 1.4 + rnd(0, 0.6)).toFixed(2)}s` }))),
      h("i", { class: "by-leaf a" }), h("i", { class: "by-leaf b" }));
  }
  function nextDeck() {
    if (reducedMotion()) return;
    deckIndex = (deckIndex + 1) % DECKS.length;
    bgB.className = `by-bg ${DECKS[deckIndex].cls} by-fadein`;
    bgB.hidden = false;
    later(() => {
      bgA.className = `by-bg ${DECKS[deckIndex].cls}`;
      bgB.hidden = true;
      drawFx();
    }, 2600);
  }

  // ---- the wheel ----
  const hub = svgEl("g", {}, iconG("fleur", 0, 0, 30));
  let wheel = null;
  let bonusWheel = null;
  const wheelBox = h("div", { class: "by-wheelbox" });
  const bonusBox = h("div", { class: "by-bonusbox", hidden: true });
  const stand = h("div", { class: "by-stand", "aria-hidden": "true" });
  const wheelState = { angle: 0 };
  const bonusState = { angle: 0 };
  const frames = { id: 0 };
  scene.append(stand, wheelBox, bonusBox);

  // ---- the sign, the captain, the banner, and the last results ----
  const sign = h("div", { class: "by-sign", "aria-hidden": "true" }, h("small", {}, "★ POLFWACK CASINO ★"), h("b", {}, "BAYOU"), h("span", {}, "BIG WHEEL"));
  const poses = Object.fromEntries(["idle", "point", "tip", "shrug"].map((p) => [p, h("img", { src: `/img/bayou/captain-${p}.png`, alt: "", hidden: p !== "idle", draggable: "false" })]));
  const bubble = h("div", { class: "by-say", hidden: true, role: "status" });
  const captain = h("div", { class: "by-captain" }, Object.values(poses), bubble);
  const banner = h("div", { class: "by-banner", hidden: true, "aria-live": "polite" });
  const last = h("div", { class: "by-last", "aria-label": "Last results" });
  scene.append(sign, captain, banner, last);

  // ---- the betting plaques ----
  const plaques = {};
  const plaqueRow = h("div", { class: "by-plaques", role: "group", "aria-label": "Put chips on a symbol" });
  for (const s of BET_SYMBOLS) {
    const amt = h("span", { class: "by-amt" });
    const mult = h("small", { class: "by-mult" });
    const btn = h("button", { type: "button", class: `by-plaque s-${s}`, onclick: (e) => (e.shiftKey ? takeChip(s) : addChip(s)), oncontextmenu: (e) => { e.preventDefault(); takeChip(s); } },
      pixelIcon(s, 30), h("b", {}, NAMES[s]), mult, amt);
    plaques[s] = { btn, amt, mult };
    plaqueRow.append(btn);
  }
  const freeInfo = h("div", { class: "by-plaque s-freespin info", title: "Lands you 3 free re-spins of the same bet." }, pixelIcon("freespin", 26), h("b", {}, "Free Spin"), h("small", { class: "by-mult" }, `${RESPINS} re-spins`));
  plaqueRow.append(freeInfo);

  // ---- chips and buttons ----
  const CHIPS = [10, 100, 1000, 10_000, 100_000];
  let chipValue = Number(localStorage.getItem("pc.bayou.chip")) || 100;
  if (!CHIPS.includes(chipValue)) chipValue = 100;
  const chipButtons = CHIPS.map((v, i) => h("button", { type: "button", class: `by-chip c${i}`, "aria-label": `${num(v)} chip`, "aria-pressed": String(v === chipValue), onclick: () => setChip(v) }, short(v)));
  const clearBtn = h("button", { type: "button", class: "by-btn", onclick: () => setChips({}) }, "Clear");
  const halfBtn = h("button", { type: "button", class: "by-btn", onclick: () => scaleChips(0.5) }, "½");
  const doubleBtn = h("button", { type: "button", class: "by-btn", onclick: () => scaleChips(2) }, "2×");
  const rebetBtn = h("button", { type: "button", class: "by-btn", onclick: () => lastBet && setChips(lastBet) }, "Rebet");
  const totalEl = h("b", {}, "0");
  const winEl = h("b", {}, "0");
  const spinBtn = h("button", { type: "button", class: "by-spin", "aria-label": "Spin" }, h("span", {}, "SPIN"));
  const freeBtn = h("button", { type: "button", class: "by-free", hidden: true });

  const statusEl = h("div", {}, "Put chips on a symbol.");
  const balanceEl = h("b", {}, "…");
  const bonusEl = h("div", { class: "bonus" });
  const fairEl = h("div", {}, "Fair ✔");
  const capEl = h("div", {}, "");

  const el = h("div", { class: "pc plinkko bayou" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    stage,
    h("div", { class: "by-rail" },
      plaqueRow,
      h("div", { class: "by-bar" },
        h("div", { class: "by-chips", role: "group", "aria-label": "Chip value" }, chipButtons),
        h("div", { class: "by-tools" }, clearBtn, halfBtn, doubleBtn, rebetBtn),
        h("div", { class: "by-read" }, h("small", {}, "TOTAL BET"), totalEl),
        spinBtn,
        h("div", { class: "by-read" }, h("small", {}, "WIN"), winEl),
        freeBtn),
      h("div", { class: "by-hint" }, "Click a symbol to add a chip · right-click or Shift-click to take one off · Space spins")),
    h("div", { class: "status" }, statusEl, h("div", {}, "Balance: ", balanceEl), bonusEl, capEl, fairEl));

  // ---- state ----
  let info = null;
  let chips = loadChips();
  let lastBet = null;
  let busy = false;
  let closed = false;
  let shownBalance = 0;
  let free = null;
  let skew = 0;
  const timers = new Set();
  const recent = [];

  function later(fn, ms) {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) fn();
    }, ms);
    timers.add(t);
    return t;
  }
  const wait = (ms) => new Promise((resolve) => later(resolve, ms));

  function loadChips() {
    try {
      const v = JSON.parse(localStorage.getItem("pc.bayou.chips") ?? "{}");
      return Object.fromEntries(BET_SYMBOLS.filter((s) => Number.isSafeInteger(v[s]) && v[s] > 0).map((s) => [s, v[s]]));
    } catch {
      return {};
    }
  }
  const total = () => Object.values(chips).reduce((a, b) => a + b, 0);
  function setChips(next) {
    if (busy) return;
    chips = Object.fromEntries(Object.entries(next).filter(([, v]) => v > 0));
    localStorage.setItem("pc.bayou.chips", JSON.stringify(chips));
    sound.click();
    draw();
  }
  function addChip(s) {
    if (busy) return;
    if (total() + chipValue > shownBalance) return void os.balloon("Bayou Big Wheel", "Not enough chips for that.");
    setChips({ ...chips, [s]: (chips[s] ?? 0) + chipValue });
    pose("point", 1500);
  }
  function takeChip(s) {
    if (busy || !chips[s]) return;
    setChips({ ...chips, [s]: Math.max(0, chips[s] - chipValue) });
  }
  function scaleChips(f) {
    const next = Object.fromEntries(Object.entries(chips).map(([k, v]) => [k, Math.max(1, Math.floor(v * f))]));
    const sum = Object.values(next).reduce((a, b) => a + b, 0);
    if (f > 1 && sum > shownBalance) return void os.balloon("Bayou Big Wheel", "Not enough chips to double that.");
    setChips(next);
  }
  function setChip(v) {
    chipValue = v;
    localStorage.setItem("pc.bayou.chip", String(v));
    chipButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(CHIPS[i] === v)));
    sound.click();
  }

  // ---- the captain ----
  let poseTimer;
  function pose(name, ms = 0) {
    for (const [k, img] of Object.entries(poses)) img.hidden = k !== name;
    clearTimeout(poseTimer);
    timers.delete(poseTimer);
    if (ms) poseTimer = later(() => pose("idle"), ms);
  }
  let sayTimer;
  function say(text, ms = 3500) {
    bubble.textContent = text;
    bubble.hidden = false;
    clearTimeout(sayTimer);
    timers.delete(sayTimer);
    sayTimer = later(() => (bubble.hidden = true), ms);
  }
  const chatter = setInterval(() => {
    if (!busy && !closed && !document.hidden && Math.random() < 0.5) say(pick(LINES.idle));
  }, 22_000);
  const deckTimer = setInterval(() => !busy && !document.hidden && nextDeck(), DECK_MS);

  // ---- drawing ----
  function buildWheels() {
    const m = info.multipliers;
    wheel = makeWheel(WHEEL.map((s) => ({
      fill: SEG_FILL[s],
      text: SEG_TEXT[s],
      icon: s,
      label: s === "belle" ? "BONUS" : s === "freespin" ? "FREE SPIN" : s === "moon" ? wheelX(m.moon) : wheelX(m[s]),
    })), { inner: 30, iconR: 82, labelR: 56, label: 5.6, iconSize: 11, hub });
    wheelBox.replaceChildren(wheel.el);
    wheel.rot.setAttribute("transform", `rotate(${wheelState.angle})`);
    const bonusHub = svgEl("g", {}, iconG("belle", 0, 0, 34));
    bonusWheel = makeWheel(info.bonusWheel.map((bp, i) => ({
      fill: bp >= 150 * BP ? "#5b2a86" : i % 2 ? "#a8231b" : "#f1e2bd",
      text: bp >= 150 * BP ? "#ffd34d" : i % 2 ? "#fff3d6" : "#6e1a12",
      label: wheelX(bp),
    })), { inner: 32, labelR: 66, label: 12 });
    bonusBox.replaceChildren(h("div", { class: "by-bonustitle" }, "★ BELLE BONUS WHEEL ★"), bonusWheel.el);
    bonusWheel.rot.append(bonusHub);
  }
  let built = "";
  function draw() {
    const m = info?.multipliers;
    for (const s of BET_SYMBOLS) {
      const p = plaques[s];
      const on = chips[s] ?? 0;
      p.amt.textContent = on ? short(on) : "";
      p.amt.hidden = !on;
      p.btn.classList.toggle("has", on > 0);
      p.btn.disabled = busy;
      if (m) {
        p.mult.textContent = s === "belle" ? `${wheelX(Math.min(...info.bonusWheel))}–${wheelX(Math.max(...info.bonusWheel))}` : wheelX(m[s]);
        p.btn.title = s === "belle"
          ? `${NAMES[s]}: 1 of 54 segments. Spins the bonus wheel: ${info.bonusWheel.map(wheelX).join(", ")}.`
          : `${NAMES[s]}: ${COUNT[s]} of 54 segments. Pays ${exact(m[s])} your chips on it (stake included).`;
      }
      p.btn.setAttribute("aria-label", `${NAMES[s]}${m ? `, pays ${p.mult.textContent}` : ""}${on ? `, ${num(on)} chips on it` : ""}`);
    }
    totalEl.textContent = num(total());
    const off = !info || !info.enabled || !info.season;
    spinBtn.disabled = off || busy || total() < 1;
    for (const b of [clearBtn, halfBtn, doubleBtn]) b.disabled = busy || total() < 1;
    rebetBtn.disabled = busy || !lastBet;
    drawFree();
    statusEl.textContent = busy ? "Spinning…" : !info ? "Loading…" : !info.season ? "The season is over." : !info.enabled ? "Bayou Big Wheel is closed." : total() ? "Ready. Spin!" : "Put chips on a symbol.";
    balanceEl.textContent = num(shownBalance);
  }
  function drawFree() {
    if (!free || !free.enabled) {
      freeBtn.hidden = true;
      return;
    }
    freeBtn.hidden = false;
    const left = free.readyAt - (Date.now() + skew);
    const ready = free.ready || left <= 0;
    freeBtn.disabled = busy || !ready;
    freeBtn.classList.toggle("ready", ready);
    fill(freeBtn, ready ? [h("b", {}, "FREE SPIN!"), h("small", {}, "on the house")] : [h("small", {}, "Free spin in"), h("b", {}, clockText(left))]);
  }
  const freeTicker = setInterval(() => {
    if (!free || free.ready || busy) return;
    if (free.readyAt - (Date.now() + skew) <= 0) void load();
    else drawFree();
  }, 1000);

  function showBonus(b) {
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.classList.toggle("on", parts.length > 0);
  }
  function pushRecent(symbol) {
    recent.unshift(symbol);
    recent.length = Math.min(recent.length, 8);
    fill(last, recent.map((s) => h("span", { title: NAMES[s], class: `s-${s}` }, pixelIcon(s, 16))));
  }

  async function load() {
    try {
      const r = await api("/api/casino/bayou");
      const first = !info;
      info = r;
      free = r.freeSpin;
      skew = r.freeSpin.now - Date.now();
      if (!busy) shownBalance = r.balance;
      applyTheme(r.theme);
      showBonus(r.bonus);
      const key = JSON.stringify([r.multipliers, r.bonusWheel]);
      if (key !== built) {
        built = key;
        buildWheels();
      }
      capEl.textContent = r.maxPayout ? `Max win ${num(r.maxPayout)}` : "";
      fairEl.textContent = `Fair ✔ nonce ${r.seeds.nonce}`;
      fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
      draw();
      if (first) say(free?.ready ? "Your free spin's waitin', cher! Hit the gold button." : pick(LINES.idle), 4500);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Bayou Big Wheel", error.message);
    }
  }

  // ---- playing ----
  function showBanner(text, sub, kind = "win") {
    fill(banner, h("b", {}, text), sub ? h("small", {}, sub) : null);
    banner.className = `by-banner ${kind}`;
    banner.hidden = false;
  }
  const hideBanner = () => (banner.hidden = true);

  function light(symbol) {
    for (const s of BET_SYMBOLS) plaques[s].btn.classList.toggle("lit", s === symbol);
    freeInfo.classList.toggle("lit", symbol === "freespin");
  }

  /** Plays out spins (the bet's or a free spin's): the wheel, the bonus wheel, the re-spins. Returns the total shown. */
  async function playSpins(spins, payoutOf) {
    const fast = reducedMotion();
    const spinMs = fast ? 0 : info.spinMs;
    let won = 0;
    for (let i = 0; i < spins.length; i++) {
      const s = spins[i];
      if (i === 1) {
        showBanner("FREE SPIN!", `${RESPINS} re-spins on the house`, "free");
        pose("point");
        say(pick(LINES.free));
        sound.bayouWhistle();
        await wait(fast ? 400 : 1600);
        hideBanner();
      }
      light(null);
      wheel.el.classList.add("spinning");
      await spinWheel(wheel, wheelState, s.segment, i === 0 ? spinMs : spinMs * 0.6, { turns: i === 0 ? 4 : 2, onPeg: sound.bayouPeg, frames });
      wheel.el.classList.remove("spinning");
      if (closed) return won;
      light(s.symbol);
      pushRecent(s.symbol);
      if (s.bonus) {
        pose("point");
        say(pick(LINES.belle));
        sound.bayouWhistle();
        bonusBox.hidden = false;
        bonusBox.classList.remove("drop");
        void bonusBox.offsetWidth;
        bonusBox.classList.add("drop");
        await wait(fast ? 200 : 900);
        bonusWheel.el.classList.add("spinning");
        await spinWheel(bonusWheel, bonusState, s.bonus.segment, fast ? 0 : 3500, { turns: 3, onPeg: sound.bayouBonusPeg, frames });
        bonusWheel.el.classList.remove("spinning");
        if (closed) return won;
        showBanner(`BONUS ${wheelX(s.bonus.multiplierBp)}`, payoutOf(s) ? `+${num(payoutOf(s))} chips` : "No chips on the Belle this time", "bonus");
        sound.bayouWin(true);
        await wait(fast ? 600 : 2200);
        bonusBox.hidden = true;
        hideBanner();
      }
      won += payoutOf(s);
      winEl.textContent = num(won);
      if (i < spins.length - 1) await wait(fast ? 150 : 700);
    }
    return won;
  }

  async function spin() {
    if (!info || busy || total() < 1) return;
    const bet = { ...chips };
    const stake = total();
    sound.unlock();
    busy = true;
    hideBanner();
    winEl.textContent = "0";
    pose("point");
    draw();
    let r;
    try {
      r = await api("/api/casino/bayou/bet", { chips: bet, requestId: crypto.randomUUID() });
    } catch (error) {
      busy = false;
      pose("idle");
      draw();
      if (error.status === 401) return onSignedOut();
      os.balloon("Bayou Big Wheel", error.message);
      sound.error();
      return;
    }
    lastBet = bet;
    shownBalance -= stake;
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    draw();
    await playSpins(r.spins, (s) => s.payout);
    if (closed) return;
    const extra = r.bonus?.amount ?? 0;
    const paid = r.payout + extra;
    const net = paid - stake;
    winEl.textContent = num(paid);
    shownBalance = r.balance;
    busy = false;
    if (net > 0) {
      showBanner("WINNER", `+${num(paid)} chips${extra ? ` (incl. +${num(extra)} bonus)` : ""}`, r.multiplierBp >= 10 * BP ? "big" : "win");
      wheel.el.classList.add("flash");
      later(() => wheel.el.classList.remove("flash"), 2500);
      sound.bayouWin(r.multiplierBp >= 10 * BP);
      pose("tip", 3500);
      say(pick(LINES.win));
      if (r.multiplierBp >= 10 * BP) refreshLobby();
    } else {
      if (paid > 0) showBanner(`+${num(paid)}`, "Some of it back", "some");
      sound.bayouLose();
      pose("shrug", 3000);
      say(pick(LINES.lose));
    }
    later(hideBanner, 4000);
    draw();
  }

  async function freeSpin() {
    if (!info || busy || !free?.enabled) return;
    sound.unlock();
    busy = true;
    hideBanner();
    winEl.textContent = "0";
    pose("point");
    say("Here we go, cher! This one's on me.");
    draw();
    let r;
    try {
      r = await api("/api/casino/bayou/free", { requestId: crypto.randomUUID() });
    } catch (error) {
      busy = false;
      pose("idle");
      if (error.status === 401) return onSignedOut();
      os.balloon("Bayou Big Wheel", error.message);
      sound.error();
      void load();
      return;
    }
    free = r.freeSpin;
    skew = r.freeSpin.now - Date.now();
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    draw();
    await playSpins(r.spins, (s) => s.payout);
    if (closed) return;
    shownBalance = r.balance;
    busy = false;
    showBanner("FREE SPIN WIN", `+${num(r.payout)} chips`, r.payout >= 10_000 ? "big" : "win");
    sound.coins();
    sound.bayouWin(r.payout >= 10_000);
    pose("tip", 4000);
    say(`Mais yeah! ${num(r.payout)} chips, free! Come back tomorrow, hear?`, 5000);
    later(hideBanner, 5000);
    refreshLobby();
    draw();
  }

  spinBtn.addEventListener("click", () => void spin());
  freeBtn.addEventListener("click", () => void freeSpin());
  el.tabIndex = -1;
  el.addEventListener("keydown", (e) => {
    if (e.key !== " " || e.target.closest("input, select, textarea, button")) return;
    e.preventDefault();
    void spin();
  });

  drawFx();
  shared.bayou = { refresh: load };
  const unwatch = watchTheme();
  void load();
  return {
    el,
    close() {
      closed = true;
      cancelAnimationFrame(frames.id);
      for (const t of timers) clearTimeout(t);
      clearTimeout(poseTimer);
      clearTimeout(sayTimer);
      clearInterval(chatter);
      clearInterval(deckTimer);
      clearInterval(freeTicker);
      unwatch();
      shared.bayou = null;
    },
  };
}

/** 5:12:33 */
function clockText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

// ================================================================ the lobby's pop-up ad

/**
 * A 2000s pop-up ad for the daily free spin, opened by the lobby while one is waiting.
 * Loud on purpose: blinking, a starburst, a marquee. Its close button is the real one.
 */
export function createFreeSpinAd({ os }) {
  const spinNow = () => {
    sound.click();
    os.open("bayou");
    os.close("bayou-ad");
  };
  const mini = makeWheel(WHEEL.map((s) => ({ fill: SEG_FILL[s], text: SEG_TEXT[s], icon: s })), { inner: 26, iconR: 80, iconSize: 12, hub: iconG("fleur", 0, 0, 26) });
  const el = h("div", { class: "pc by-ad" },
    h("div", { class: "by-ad-marquee", "aria-hidden": "true" }, h("span", {}, "★★★ CONGRATULATIONS!!! ★★★ YOU ARE A WINNER!!! ★★★ CLAIM YOUR FREE SPIN NOW!!! ★★★ CONGRATULATIONS!!! ★★★")),
    h("div", { class: "by-ad-body" },
      h("div", { class: "by-ad-burst", "aria-hidden": "true" }, h("span", {}, "FREE!")),
      h("h2", { class: "by-ad-blink" }, "CONGRATULATIONS!!!"),
      h("p", { class: "by-ad-lead" }, "You have been selected for ", h("b", {}, "1 FREE SPIN"), " on the"),
      h("div", { class: "by-ad-title" }, "BAYOU BIG WHEEL"),
      h("div", { class: "by-ad-row" },
        h("div", { class: "by-ad-wheel" }, mini.el),
        h("img", { class: "by-ad-captain", src: "/img/bayou/captain-point.png", alt: "", draggable: "false" })),
      h("p", { class: "by-ad-win" }, "WIN UP TO ", h("b", {}, "2,000,000"), " CHIPS!!!"),
      h("button", { class: "by-ad-go", type: "button", onclick: spinNow }, "»» CLICK HERE TO SPIN NOW! ««"),
      h("p", { class: "by-ad-fine" }, "*No purchase necessary. One free spin every 24 hours, per player. Chips are play money with no cash value. Not a real pop-up. Probably.")));
  mini.el.classList.add("spinning");
  let angle = 0;
  const timer = reducedMotion() ? 0 : setInterval(() => {
    angle = (angle + 3) % 360;
    mini.rot.setAttribute("transform", `rotate(${angle})`);
  }, 50);
  return { el, close: () => clearInterval(timer) };
}

// ================================================================ fairness

/** The same maths as the server (src/casino/fair.ts). */
async function fairFloats(serverSeed, clientSeed, nonce, count) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const out = [];
  for (let round = 0; out.length < count; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && out.length < count; i += 4) out.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
  }
  return out;
}
async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A bet's spins, as src/casino/bayou.ts makes them: float 0 the spin, 1-3 the re-spins, 4-7 the bonus wheel. */
export async function verifyBayouSpins(serverSeed, clientSeed, nonce, houseEdgeBp) {
  const f = await fairFloats(serverSeed, clientSeed, nonce, 2 + 2 * RESPINS);
  const bonus = bayouBonusWheel(houseEdgeBp);
  const one = (i) => {
    const segment = Math.floor(f[i] * SEGMENTS);
    const symbol = WHEEL[segment];
    const b = symbol === "belle" ? Math.floor(f[1 + RESPINS + i] * bonus.length) : -1;
    return { segment, symbol, bonus: b >= 0 ? { segment: b, multiplierBp: bonus[b] } : null, respin: i > 0 };
  };
  const first = one(0);
  return first.symbol === "freespin" ? [first, ...Array.from({ length: RESPINS }, (_, i) => one(i + 1))] : [first];
}

/** What spins pay: chips on symbols for a bet, the fixed prizes for a free spin. */
function payouts(spins, detail, houseEdgeBp) {
  const m = bayouMultipliers(houseEdgeBp);
  return spins.map((s) => {
    if (s.symbol === "freespin") return 0;
    if (detail.free) return s.bonus ? Math.floor((detail.prizes.belle * s.bonus.multiplierBp) / BP) : detail.prizes[s.symbol];
    const on = detail.chips?.[s.symbol] ?? 0;
    return Math.floor((on * (s.bonus ? s.bonus.multiplierBp : m[s.symbol])) / BP);
  });
}

/** Bet History's line for a Bayou bet. */
export function bayouHistoryText(b) {
  const landed = b.detail.spins.map((s) => (s.bonus ? `${NAMES[s.symbol]} ${wheelX(s.bonus.multiplierBp)}` : NAMES[s.symbol])).join(" → ");
  return b.detail.free ? `Bayou free spin · ${landed}` : `Bayou Big Wheel · ${landed}`;
}

/** The Provably Fair window's box for Bayou Big Wheel bets and free spins. */
export function createBayouVerifier() {
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    edge: h("input", { type: "number", min: 0, max: 10, step: 0.01, value: 1, "aria-label": "House edge %" }),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  let bet = null;

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    const edge = Math.round(Number(v.edge.value) * 100);
    const spins = await verifyBayouSpins(serverSeed, v.client.value.trim(), Number(v.nonce.value), edge);
    const same = bet && v.client.value.trim() === bet.clientSeed && Number(v.nonce.value) === bet.nonce;
    const hashOk = same && (await sha256Hex(serverSeed)) === bet.serverHash;
    const pays = same ? payouts(spins, bet.detail, edge) : null;
    const total = pays?.reduce((a, b) => a + b, 0);
    const match = same && JSON.stringify(spins.map((s) => [s.segment, s.bonus?.segment ?? null])) === JSON.stringify(bet.detail.spins.map((s) => [s.segment, s.bonus?.segment ?? null]));
    fill(out,
      h("div", {}, "Spins: ", h("span", { class: "mono" }, spins.map((s, i) => `${i ? "re-spin " : ""}segment ${s.segment} (${NAMES[s.symbol]}${s.bonus ? `, bonus segment ${s.bonus.segment}: ${exact(s.bonus.multiplierBp)}` : ""})`).join("; "))),
      h("div", { class: "mnote" }, "Segment 0 is the Belle, under the flapper; they count clockwise. A Free Spin uses floats 1-3 for 3 re-spins."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that bet's hash.") : null,
      same ? h("div", {}, match && total === bet.payout ? `✔ Same spins as the casino's: paid ${num(total)} chips${bet.detail.free ? " (free spin)" : ""}.` : "✖ Different from the casino's result!") : null);
  }

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Bayou Big Wheel spin"),
    h("div", { class: "row" }, "Server seed:", v.server),
    h("div", { class: "row" }, "Client seed:", v.client),
    h("div", { class: "row" }, "Nonce:", v.nonce),
    h("div", { class: "row" }, "House edge %:", v.edge),
    h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
    out);

  return {
    el,
    seeds(serverSeed, clientSeed) {
      v.server.value = serverSeed;
      v.client.value = clientSeed;
    },
    prefill(b) {
      bet = b;
      v.server.value = b.serverSeed ?? "";
      v.client.value = b.clientSeed;
      v.nonce.value = String(b.nonce);
      v.edge.value = String(b.houseEdgeBp / 100);
      if (b.serverSeed) void verify();
      else out.textContent = "This spin's server seed is still secret. Change seeds above to reveal it, then verify.";
      el.scrollIntoView?.({ block: "nearest" });
    },
  };
}

/** The lobby tile: a little wheel on the deck at dusk. */
export function bayouArt() {
  const w = makeWheel(WHEEL.map((s) => ({ fill: SEG_FILL[s], text: SEG_TEXT[s] })), { inner: 26, hub: iconG("fleur", 0, 0, 26) });
  w.rot.setAttribute("transform", "rotate(-20)");
  return h("div", { class: "by-tile" }, w.el, h("img", { src: "/img/bayou/captain-point.png", alt: "", draggable: "false" }));
}

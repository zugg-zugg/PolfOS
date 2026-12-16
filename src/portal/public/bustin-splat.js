// Bustin On's splat: a spitball flies in from the right (from chat, on the
// channel page) and splats on the screen with the giver's name, the chips and
// their message. Splats wait their turn. Used by the channel page and by the
// OBS overlay. Text is always added as text, never as HTML.

import { h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";

const FLIGHT_MS = 650;
const HOLD_MS = 7_000;
const FADE_MS = 600;
/** More waiting than this, and the oldest are dropped: no one wants ten minutes of splats. */
const QUEUE_MAX = 20;

export const chips = (n) => Number(n).toLocaleString("en-US");

/** A message's words, with emote codes as images. */
export function withEmotes(text, emotes = {}) {
  const out = [];
  for (const [i, word] of String(text).split(/(\s+)/).entries()) {
    const id = i % 2 === 0 ? emotes[word] : undefined;
    out.push(id === undefined ? word : h("img", { class: "bt-emote", src: `/bustin/emote/${id}`, alt: word, title: word }));
  }
  return out;
}

export function createSplatLayer({ sounds = true } = {}) {
  const el = h("div", { class: "bt-splats", "aria-live": "polite" });
  const queue = [];
  let busy = false;

  function push(s) {
    queue.push(s);
    if (queue.length > QUEUE_MAX) queue.shift();
    if (!busy) void next();
  }

  async function next() {
    const s = queue.shift();
    if (!s) return void (busy = false);
    busy = true;
    // Somewhere in the middle of the screen, a little different each time.
    const x = 25 + Math.random() * 50;
    const y = 22 + Math.random() * 30;
    const tilt = Math.round(Math.random() * 40 - 20);
    if (!reducedMotion()) await fly(x, y);
    if (sounds) sound.splat();
    const card = h("div", { class: "bt-splat", style: `left:${x}%;top:${y}%` },
      h("img", { class: "bt-splat-goo", src: "/img/bustin/splat.svg", alt: "", style: `transform:rotate(${tilt}deg)` }),
      h("div", { class: "bt-splat-text" },
        h("div", { class: "bt-splat-who" }, s.test ? "TEST SPLAT · " : "", h("b", {}, s.name), ` busted ${chips(s.amount)} chips!`),
        s.message ? h("div", { class: "bt-splat-msg" }, withEmotes(s.message, s.emotes)) : null));
    el.append(card);
    await wait(HOLD_MS);
    card.classList.add("gone");
    await wait(FADE_MS);
    card.remove();
    void next();
  }

  function fly(x, y) {
    if (sounds) sound.spit();
    const ball = h("img", { class: "bt-spitball", src: "/img/bustin/spitball.svg", alt: "" });
    el.append(ball);
    const box = el.getBoundingClientRect();
    const tx = (box.width * x) / 100;
    const ty = (box.height * y) / 100;
    const from = { x: box.width + 30, y: box.height * 0.85 };
    // An arc: up first, then down onto the spot.
    const mid = { x: (from.x + tx) / 2, y: Math.min(from.y, ty) - box.height * 0.25 };
    const anim = ball.animate([
      { transform: `translate(${from.x}px, ${from.y}px) rotate(0deg) scale(.7)` },
      { transform: `translate(${mid.x}px, ${mid.y}px) rotate(360deg) scale(1)`, offset: 0.5 },
      { transform: `translate(${tx}px, ${ty}px) rotate(720deg) scale(1.15)` },
    ], { duration: FLIGHT_MS, easing: "cubic-bezier(.3,.1,.6,1)" });
    return anim.finished.catch(() => {}).then(() => ball.remove());
  }

  return {
    el,
    push,
    clear: () => {
      queue.length = 0;
      el.replaceChildren();
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

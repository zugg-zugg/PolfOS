// Hilo for Polfwack Casino: a card is face up, guess whether the next is higher or lower.
// Every right guess raises the multiplier; skip a card for free; cash out after any right
// guess. Call your shot to stake extra on a streak of right guesses for a fixed bonus.
// The server holds the round and the cards; this window only shows what it is told.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = ["♠", "♥", "♦", "♣"];
const ACE = 0;
const KING = 12;
const num = (n) => Number(n).toLocaleString();
const rankOf = (c) => c % 13;
const cardName = (c) => RANKS[rankOf(c)] + SUITS[Math.floor(c / 13)];
/** 1.07x, 24.75x, 1,234x */
export const mult = (bp) => {
  const m = bp / BP;
  return m >= 1000 ? `${num(Math.floor(m))}×` : `${m.toFixed(2)}×`;
};
const pct = (p) => `${(p * 100).toFixed(p < 0.001 ? 4 : p < 0.01 ? 3 : 1)} %`;
const LABELS = { higher: "Higher", lower: "Lower", same: "Same" };
/** What each guess means on this card, in words: on 2-Q, higher and lower include the same rank. */
const label = (guess, rank) => (guess === "same" ? "Same" : rank === ACE || rank === KING ? LABELS[guess] : `${LABELS[guess]} or Same`);
const ICONS = { higher: "▲", lower: "▼", same: "=", skip: "»" };

/** One playing card, our own, drawn in CSS. ♥ and ♦ are red. */
function cardEl(c, cls = "") {
  if (c == null) return h("div", { class: `hl-card back ${cls}`, "aria-label": "Face-down card" });
  const suit = Math.floor(c / 13);
  return h("div", { class: `hl-card${suit === 1 || suit === 2 ? " red" : ""} ${cls}`, title: cardName(c), "aria-label": cardName(c) },
    h("span", { class: "hl-rank" }, RANKS[rankOf(c)]),
    h("span", { class: "hl-suit" }, SUITS[suit]),
    h("span", { class: "hl-rank hl-flip" }, RANKS[rankOf(c)]));
}

// ================================================================ the game window

export function createHilo({ os, onSignedOut }) {
  const ledMult = h("div", { class: "led", title: "Current multiplier" }, "1.00×");
  const pays = h("div", { class: "pays" }, "");
  const face = h("div", { class: "hl-face" });
  const hiButton = h("button", { class: "hl-guess hi", type: "button" });
  const loButton = h("button", { class: "hl-guess lo", type: "button" });
  const skipButton = h("button", { class: "btn23 hl-skip", type: "button", title: "Turn the next card without guessing" }, "Skip Card »");
  const shotBanner = h("div", { class: "hl-shot", hidden: true });
  const trail = h("div", { class: "hl-trail", "aria-label": "Cards this round" });
  const board = h("div", { class: "hl-board" },
    h("div", { class: "mhud" }, h("span", { class: "lbl" }, "MULTIPLIER"), ledMult, pays),
    h("div", { class: "hl-table" }, hiButton, h("div", { class: "hl-deck" }, face, skipButton), loButton),
    shotBanner,
    trail);

  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.hilo.bet") ?? 100, "aria-label": "Bet amount" });
  const shotOn = h("input", { type: "checkbox", "aria-label": "Call your shot" });
  const shotMark = h("select", { "aria-label": "Right guesses to call" });
  const shotInfo = h("div", { class: "mnote" }, "");
  const shotBox = h("fieldset", { class: "kit hl-call" }, h("legend", {}, "Call Your Shot"),
    h("label", {}, shotOn, " Call ", shotMark, " right guesses in a row"),
    shotInfo);
  const bigButton = h("button", { class: "go mbig", type: "button" }, "Start Round!");
  const recent = h("div", { class: "recent" }, "Recent: ");
  const inPlay = h("div", {}, "Loading…");
  const balanceEl = h("b", {}, "…");
  const bonusEl = h("div", { class: "bonus" });
  const fairEl = h("div", {}, "Fair ✔");

  const el = h("div", { class: "pc plinkko hilo" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("div", {},
        h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
          h("div", { class: "row" }, "Bet amount:", h("div", { style: "display:flex;gap:4px" }, amount,
            h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
            h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
            h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, balance)) }, "Max")))),
        shotBox),
      h("div", {}, bigButton, recent)),
    h("div", { class: "status" }, inPlay, h("div", {}, "Balance: ", balanceEl), bonusEl, fairEl));

  let cfg = null;
  let round = null; // the open round, as the server shows it
  let ended = null; // the last finished round, with every card
  let balance = 0;
  let busy = false;
  let closed = false;
  const recentList = [];

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.hilo.bet", amount.value);
    draw();
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  amount.addEventListener("input", () => draw());
  shotOn.addEventListener("change", () => {
    localStorage.setItem("pc.hilo.shot", shotOn.checked ? "1" : "0");
    draw();
  });
  shotMark.addEventListener("change", () => {
    localStorage.setItem("pc.hilo.mark", shotMark.value);
    draw();
  });
  bigButton.addEventListener("click", () => {
    if (round) return void cashOut();
    void start();
  });
  hiButton.addEventListener("click", () => round && void guess(hiButton.dataset.guess));
  loButton.addEventListener("click", () => round && void guess(loButton.dataset.guess));
  skipButton.addEventListener("click", () => void skip());

  // ---- talking to the casino ----

  async function call(path, body) {
    try {
      return await api(path, body);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else {
        if (error.status !== 429) os.balloon("Hilo", error.message);
        sound.error();
        // The round may have ended on the server (stale timeout, or another tab).
        if (error.status === 409) void load();
      }
      return null;
    }
  }

  async function load() {
    const r = await call("/api/casino/hilo");
    if (!r || closed) return;
    cfg = r;
    balance = r.balance;
    const keep = Number(shotMark.value || localStorage.getItem("pc.hilo.mark") || 5);
    fill(shotMark, r.shot.table.map((t) => h("option", { value: t.mark }, String(t.mark))));
    shotMark.value = String(Math.min(r.shot.maxMark, Math.max(r.shot.minMark, keep)));
    shotOn.checked = r.shot.enabled && localStorage.getItem("pc.hilo.shot") === "1";
    shotBox.hidden = !r.shot.enabled;
    round = r.round;
    if (round) {
      ended = null;
      setBet(round.amount);
    }
    showBonus(r.bonus);
    fairEl.textContent = `Fair ✔ nonce ${r.seeds.nonce}`;
    fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
    draw();
  }

  async function start() {
    if (busy || !cfg) return;
    const bet = { amount: Math.floor(Number(amount.value)), requestId: crypto.randomUUID() };
    if (!(bet.amount >= 1)) return os.balloon("Hilo", "Bet at least 1 chip.");
    if (shotOn.checked && cfg.shot.enabled) bet.shot = Number(shotMark.value);
    sound.unlock();
    sound.click();
    busy = true;
    const r = await call("/api/casino/hilo/start", bet);
    busy = false;
    if (!r) return;
    round = r;
    ended = null;
    balance = r.balance;
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    sound.cardFlip();
    draw(true);
  }

  async function guess(g) {
    if (busy || !round || !g) return;
    sound.unlock();
    busy = true;
    const hadShot = round.shot && !round.shot.hit;
    const r = await call("/api/casino/hilo/guess", { roundId: round.id, guess: g, requestId: crypto.randomUUID() });
    busy = false;
    if (!r) return;
    sound.cardFlip();
    if (r.status !== "open") return finish(r);
    round = r;
    balance = r.balance;
    if (hadShot && r.shot?.hit) {
      sound.hiloShot();
      os.balloon("Called it!", `You hit your called shot of ${r.shot.mark}. ${num(r.shot.paid)} chips are yours, whatever happens next.`);
    } else sound.gem(r.guesses);
    draw(true);
  }

  async function skip() {
    if (busy || !round?.canSkip) return;
    sound.unlock();
    busy = true;
    const r = await call("/api/casino/hilo/skip", { roundId: round.id, requestId: crypto.randomUUID() });
    busy = false;
    if (!r) return;
    sound.cardFlip();
    if (r.status !== "open") return finish(r);
    round = r;
    draw(true);
  }

  async function cashOut() {
    if (busy || !round?.canCashOut) return;
    busy = true;
    const r = await call("/api/casino/hilo/cashout", { roundId: round.id, requestId: crypto.randomUUID() });
    busy = false;
    if (r) finish(r);
  }

  /** The round is over: show every card and what it paid. */
  function finish(r) {
    round = null;
    ended = r;
    balance = r.balance;
    const res = r.result;
    if (res.outcome === "bust" || res.payout === 0) sound.hiloLose();
    else sound.cashout(res.payout / res.staked);
    recentList.unshift(res);
    recentList.length = Math.min(recentList.length, 8);
    draw(true);
    if (res.outcome !== "bust" && res.outcome !== "cashout") {
      const why = {
        capped: "You reached the casino's top prize for one round.",
        stale: res.shotMissed ? "The round was left too long before your called shot was hit, so it was lost." : "The round was left too long, so it was cashed out for you.",
        void: "The round was left too long before any card was played, so your bet came back.",
        admin: res.shotMissed ? "The round was closed before your called shot was hit, so it was lost." : "The round was closed for you.",
      }[res.outcome];
      if (why) os.balloon("Hilo", `${why} ${res.payout ? `Paid ${num(res.payout)} chips.` : ""}`);
    }
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's. */
  function showBonus(b) {
    if (!b) return;
    const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The round itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  // ---- drawing ----

  /** The stake, bonus and best-play chance of the shot picked below the board. */
  function shotPreview() {
    const bet = Math.max(0, Math.floor(Number(amount.value) || 0));
    const row = cfg.shot.table.find((t) => t.mark === Number(shotMark.value));
    if (!row) return null;
    const stake = Math.floor((bet * cfg.shot.costBp) / BP);
    return { ...row, stake, pays: Math.floor((stake * row.multiplierBp) / BP) };
  }

  function draw(flip = false) {
    if (!cfg) return;
    const r = round ?? ended;
    const cards = r?.cards ?? [];
    const card = cards.at(-1);

    // The face-up card, or the deck's back before the first round.
    face.replaceChildren(cardEl(card, flip ? "deal" : ""), h("div", { class: "hl-card back hl-pile", "aria-hidden": "true" }));
    if (ended?.result?.outcome === "bust") face.firstChild.classList.add("lost");

    // The two guesses on offer on this card: on an Ace, Higher and Same; on a King, Same and Lower.
    const rank = card == null ? 6 : rankOf(card);
    const options = round?.options ?? [];
    const top = options.find((o) => o.guess === "higher") ?? options.find((o) => o.guess === "same");
    const bottom = options.find((o) => o.guess === "lower") ?? options.find((o) => o.guess === "same");
    const fillGuess = (b, o, fallback) => {
      const g = o?.guess ?? fallback;
      b.dataset.guess = o?.guess ?? "";
      b.disabled = !o || busy;
      b.replaceChildren(
        h("span", { class: "hl-icon" }, ICONS[g]),
        h("b", {}, label(g, rank)),
        h("small", {}, o ? `${pct(o.chance)} · ${mult(o.multiplierBp)}` : "—"));
      b.setAttribute("aria-label", o ? `${label(g, rank)}: ${pct(o.chance)} chance, pays ${mult(o.multiplierBp)}` : label(g, rank));
    };
    fillGuess(hiButton, top, rank === KING ? "same" : "higher");
    fillGuess(loButton, bottom, rank === ACE ? "same" : "lower");
    skipButton.disabled = !round?.canSkip || busy;
    skipButton.title = round?.shot && !round.shot.hit ? "No skipping until you hit your called shot" : "Turn the next card without guessing";

    // The trail: every card this round, the guess made on it, and the multiplier after.
    fill(trail, cards.length === 0 ? h("span", { class: "hl-empty" }, "Your cards will show here.") : [
      h("div", { class: "hl-step" }, cardEl(cards[0], "mini"), h("small", {}, "Start")),
      ...(r.steps ?? []).map((s) => h("div", { class: `hl-step${s.win ? "" : " lost"}${s.action === "skip" ? " skipped" : ""}`, title: `${LABELS[s.action] ?? "Skip"} from ${cardName(s.from)}: ${s.action === "skip" ? "skipped" : s.win ? "right" : "wrong"}` },
        h("span", { class: "hl-act" }, ICONS[s.action]),
        cardEl(s.to, "mini"),
        h("small", {}, s.action === "skip" ? "skip" : s.win ? mult(s.multiplierBp) : "✖"))),
    ]);
    trail.scrollLeft = trail.scrollWidth;

    // The called shot, while it runs and after.
    const shot = r?.shot;
    shotBanner.hidden = !shot;
    if (shot) {
      const missed = ended?.result?.shotMissed || (ended?.result?.outcome === "bust" && !shot.hit);
      shotBanner.className = `hl-shot${shot.hit ? " hit" : missed ? " missed" : ""}`;
      fill(shotBanner,
        h("span", { class: "lbl" }, "CALLED SHOT"),
        h("span", { class: "hl-pips" }, Array.from({ length: shot.mark }, (_, i) => h("i", { class: i < shot.progress ? "on" : "" }))),
        h("span", {}, shot.hit ? `HIT! +${num(shot.paid)} chips banked` : missed ? `Missed ${shot.progress}/${shot.mark}` : `${shot.progress}/${shot.mark} · pays ${num(shot.payout)} chips`));
    }

    // The heads-up: what this round is worth now.
    if (round) {
      ledMult.textContent = mult(round.multiplierBp ?? BP);
      pays.textContent = round.guesses ? `= ${num(round.payout)} chips` : `Bet ${num(round.amount)} chips`;
    } else if (ended?.result) {
      const res = ended.result;
      ledMult.textContent = mult(res.multiplierBp);
      pays.textContent = res.net >= 0 ? `+${num(res.net)} chips (paid ${num(res.payout)}${res.bonus ? ` + ${num(res.bonus)} bonus` : ""})` : `−${num(-res.net)} chips`;
    } else {
      ledMult.textContent = "1.00×";
      pays.textContent = "";
    }

    // Call your shot: what it costs and pays, before the round.
    const preview = cfg.shot.enabled ? shotPreview() : null;
    shotOn.disabled = shotMark.disabled = amount.disabled = Boolean(round);
    shotInfo.textContent = preview
      ? `Stake ${num(preview.stake)} chips (${cfg.shot.costBp / 100} % of your bet). Hit ${preview.mark} right guesses in a row to win ${mult(preview.multiplierBp)} your stake: ${num(preview.pays)} chips, paid the moment you hit it. ${pct(preview.chance)} with perfect play. No skips or cash-outs until then; miss and you lose your bet and stake.`
      : "";

    // The big button: start, cash out, or wait for a guess.
    bigButton.classList.toggle("cash", Boolean(round?.canCashOut));
    bigButton.disabled = round ? !round.canCashOut || busy : !cfg.enabled || busy;
    bigButton.textContent = round
      ? (round.canCashOut ? `Cash Out ${num(round.payout)}` : round.shot && !round.shot.hit ? `Called Shot ${round.shot.progress}/${round.shot.mark}…` : "Make a guess…")
      : !cfg.enabled ? "Hilo is closed" : shotOn.checked && preview ? `Start · Call ${preview.mark}!` : "Start Round!";

    balanceEl.textContent = num(balance);
    inPlay.textContent = round
      ? `${round.guesses} right · ${round.skips} skipped${round.staleAt ? ` · round kept until ${new Date(round.staleAt).toLocaleTimeString()}` : ""}`
      : !cfg.enabled ? "Hilo is closed right now." : "Ready.";
    fill(recent, "Recent: ", recentList.map((x) => h("span", {
      style: x.payout === 0 ? "background:#555;color:#fff" : `background:${x.payout >= 10 * x.staked ? "#ff2a2a;color:#fff" : x.payout >= 2 * x.staked ? "#ff7a00" : "#ffd700"}`,
      title: x.outcome,
    }, x.payout === 0 ? "✖" : mult(Math.floor((x.payout * BP) / x.staked)))));
  }

  // Keyboard: Up/Down guess, S skips, C or Enter cashes out (when the window has focus).
  el.tabIndex = -1;
  el.addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    if (e.key === "ArrowUp" && !hiButton.disabled) hiButton.click();
    else if (e.key === "ArrowDown" && !loButton.disabled) loButton.click();
    else if (e.key.toLowerCase() === "s" && !skipButton.disabled) skipButton.click();
    else if ((e.key.toLowerCase() === "c" || e.key === "Enter") && !bigButton.disabled) bigButton.click();
    else return;
    e.preventDefault();
  });

  const onSeeds = () => void load();
  window.addEventListener("pc:seeds", onSeeds);
  void load();
  // The casino theme admins pick (the lobby keeps it fresh while it is open).
  api("/api/casino/theme").then((t) => (document.body.dataset.casinoTheme = t.theme || "classic"), () => {});
  return {
    el,
    close() {
      closed = true;
      window.removeEventListener("pc:seeds", onSeeds);
    },
  };
}

// ================================================================ fairness

/** The same cards as the server (src/casino/hilo.ts): one float per card, times 52. */
export async function verifyHiloCards(serverSeed, clientSeed, nonce, count) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const floats = [];
  for (let round = 0; floats.length < count; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && floats.length < count; i += 4) {
      floats.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
    }
  }
  return floats.map((f) => Math.floor(f * 52));
}

/** Ranks a guess wins on, and whether it won, as src/casino/hilo.ts works them out. */
const ways = (r, g) => (g === "same" ? (r === ACE || r === KING ? 1 : 0) : g === "higher" ? (r === KING ? 0 : r === ACE ? 12 : 13 - r) : r === ACE ? 0 : r === KING ? 12 : r + 1);
const wins = (r, g, n) => (g === "same" ? n === r : g === "higher" ? (r === ACE ? n > r : n >= r) : r === KING ? n < r : n <= r);

/** Replays a round's guesses over its cards: the main multiplier at an edge, exactly as the server pays it. */
export function replayHilo(cards, actions, houseEdgeBp) {
  let numr = BigInt(BP - houseEdgeBp);
  let den = 1n;
  let right = 0;
  for (const [i, a] of actions.entries()) {
    if (a === "skip") continue;
    const from = rankOf(cards[i]);
    if (!wins(from, a, rankOf(cards[i + 1]))) return { right, bust: true, multiplierBp: 0 };
    numr *= 13n;
    den *= BigInt(ways(from, a));
    right++;
  }
  return { right, bust: false, multiplierBp: right ? Number(numr / den) : BP };
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A "Verify a Hilo round" box for the Provably Fair window. */
export function createHiloVerifier() {
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    actions: h("input", { type: "text", placeholder: "higher, skip, lower", "aria-label": "Guesses, in order", style: "width:100%" }),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  let bet = null;

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    const actions = v.actions.value.split(/[\s,]+/).map((a) => a.trim().toLowerCase()).filter((a) => ["higher", "lower", "same", "skip"].includes(a));
    const cards = await verifyHiloCards(serverSeed, v.client.value.trim(), Number(v.nonce.value), Math.max(1, actions.length + 1));
    const same = bet && v.client.value.trim() === bet.clientSeed && Number(v.nonce.value) === bet.nonce;
    const hashOk = same && (await sha256Hex(serverSeed)) === bet.serverHash;
    const edge = same ? bet.houseEdgeBp : 100;
    const play = replayHilo(cards, actions, edge);
    fill(out,
      h("div", {}, "Cards in order: ", h("span", { class: "mono" }, cards.map(cardName).join(" "))),
      h("div", {}, play.bust ? `A wrong guess after ${play.right} right.` : `${play.right} right guess${play.right === 1 ? "" : "es"}: ${mult(play.multiplierBp)} at a ${(edge / 100).toFixed(2)} % edge.`),
      h("div", { class: "mnote" }, "The first card is face up; each guess or skip turns the next. On 2 to Q, Higher and Lower include the same rank."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that round's hash.") : null,
      same ? h("div", {}, JSON.stringify(cards) === JSON.stringify(bet.detail.cards) ? "✔ Same cards as the casino dealt." : "✖ Different cards from the casino's round!") : null,
      same && !bet.detail.shotMissed && bet.detail.outcome !== "void" ? h("div", {}, (play.bust ? 0 : play.multiplierBp) === bet.detail.mainMultiplierBp || bet.detail.capped
        ? "✔ Same multiplier as the casino paid." : "✖ A different multiplier from the casino's!") : null,
      same && bet.detail.shot ? h("div", {}, `Called shot of ${bet.detail.shot.mark}: ${bet.detail.shot.hit ? `hit, paid ${num(bet.detail.shot.paid)} chips` : "missed"}.`) : null);
  }

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Hilo round"),
    h("div", { class: "row" }, "Server seed:", v.server),
    h("div", { class: "row" }, "Client seed:", v.client),
    h("div", { class: "row" }, "Nonce:", v.nonce),
    h("div", { class: "row" }, "Guesses:", v.actions),
    h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
    out);

  return {
    el,
    /** Fills in the revealed seeds after a seed change. */
    seeds(serverSeed, clientSeed) {
      v.server.value = serverSeed;
      v.client.value = clientSeed;
    },
    /** Opens on one round from the bet history. */
    prefill(b) {
      bet = b;
      v.server.value = b.serverSeed ?? "";
      v.client.value = b.clientSeed;
      v.nonce.value = String(b.nonce);
      v.actions.value = b.detail.actions.join(", ");
      if (b.serverSeed) void verify();
      else out.textContent = "This round's server seed is still secret. Change seeds above to reveal it, then verify.";
      el.scrollIntoView?.({ block: "nearest" });
    },
  };
}

/** One line for the Bet History table. */
export function hiloHistoryText(b) {
  const d = b.detail;
  const how = d.outcome === "bust" ? `wrong after ${d.guesses}` : d.outcome === "void" ? "returned" : `${d.guesses} right`;
  const shot = d.shot ? ` · called ${d.shot.mark} ${d.shot.hit ? "✔" : "✖"}` : "";
  return `Hilo · ${how}${shot}`;
}

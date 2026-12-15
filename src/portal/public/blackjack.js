// Blackjack for Polfwack Casino: the player against the dealer, with hit, stand, double,
// split (up to 4 hands) and insurance. The server holds the round and the cards; this
// window only shows what it is told (never the dealer's hole card until the round ends).

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = ["♠", "♥", "♦", "♣"];
const BP = 10_000;
const num = (n) => Number(n).toLocaleString();
const cardName = (c) => RANKS[c % 13] + SUITS[Math.floor(c / 13)];

/** The best total of some cards, as the server works it out: aces 11, lowered to 1 while over 21. */
function total(cards) {
  let sum = 0;
  let aces = 0;
  for (const c of cards) {
    const r = c % 13;
    sum += r === 0 ? 11 : r >= 9 ? 10 : r + 1;
    if (r === 0) aces++;
  }
  while (sum > 21 && aces > 0) {
    sum -= 10;
    aces--;
  }
  return { total: sum, soft: aces > 0 };
}

/** One playing card. ♥ and ♦ (suits 1 and 2) are red. */
function cardEl(c, fresh) {
  const suit = Math.floor(c / 13);
  return h("div", { class: `bj-card${suit === 1 || suit === 2 ? " red" : ""}${fresh ? " deal" : ""}`, title: cardName(c) },
    h("span", { class: "bj-rank" }, RANKS[c % 13]),
    h("span", { class: "bj-suit" }, SUITS[suit]));
}
const hiddenCard = (fresh) => h("div", { class: `bj-card back${fresh ? " deal" : ""}`, title: "The dealer's hole card", "aria-label": "Face-down card" });

const BADGES = { blackjack: "BLACKJACK!", win: "WIN", push: "PUSH", lose: "LOSE", bust: "BUST" };

// ================================================================ the game window

export function createBlackjack({ os, onSignedOut }) {
  const dealerRow = h("div", { class: "bj-dealer", "aria-label": "Dealer's cards" });
  const dealerTotal = h("div", { class: "bj-total" }, "");
  const handsRow = h("div", { class: "bj-hands", "aria-label": "Your hands" });
  const rules = h("div", { class: "bj-rules" }, "BLACKJACK PAYS 3 TO 2 · DEALER STANDS ON SOFT 17 · INSURANCE PAYS 2 TO 1");
  const board = h("div", { class: "board bj-felt" }, dealerRow, dealerTotal, rules, handsRow);

  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.blackjack.bet") ?? 100, "aria-label": "Bet amount" });
  const dealButton = h("button", { class: "go mbig", type: "button" }, "Deal!");
  const actionButton = (action, label) => {
    const b = h("button", { class: "btn23", type: "button", hidden: true }, label);
    b.addEventListener("click", () => void act(action));
    return b;
  };
  const buttons = { hit: actionButton("hit", "Hit"), stand: actionButton("stand", "Stand"), double: actionButton("double", "Double"), split: actionButton("split", "Split") };
  const insText = h("span", {}, "");
  const insuranceBox = h("div", { class: "bj-ins", hidden: true }, insText,
    h("button", { class: "btn23", type: "button", onclick: () => void act("insure") }, "Insure"),
    h("button", { class: "btn23", type: "button", onclick: () => void act("decline") }, "No thanks"));
  const recent = h("div", { class: "recent" }, "Recent: ");
  const inPlay = h("div", {}, "Loading…");
  const balanceEl = h("b", {}, "…");
  const maxWin = h("div", { title: "House edge about 0.5 % with perfect play. It comes from the rules." }, "Blackjack pays 3:2");
  const bonusEl = h("div", { class: "bonus" });
  const fairEl = h("div", {}, "Fair ✔");

  const el = h("div", { class: "pc plinkko blackjack" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
        h("div", { class: "row" }, "Bet amount:", h("div", { style: "display:flex;gap:4px" }, amount,
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, balance)) }, "Max")))),
      h("div", {}, dealButton, h("div", { class: "mbtns" }, buttons.hit, buttons.stand, buttons.double, buttons.split), insuranceBox, recent)),
    h("div", { class: "status" }, inPlay, h("div", {}, "Balance: ", balanceEl), bonusEl, maxWin, fairEl));

  let cfg = null;
  let round = null; // the open round, as the server shows it (no hole card)
  let ended = null; // the last finished round, with every card
  let balance = 0;
  let busy = false;
  let closed = false;
  const recentList = [];
  const seen = new Set(); // cards already drawn ("h<hand>:<card>", "d:<card>"), so only new ones animate

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.blackjack.bet", amount.value);
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  dealButton.addEventListener("click", () => void deal());

  // ---- talking to the casino ----

  async function call(path, body) {
    try {
      return await api(path, body);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else {
        if (error.status !== 429) os.balloon("Blackjack", error.message);
        sound.error();
        // The round may have ended on the server (stale timeout, or another tab).
        if (error.status === 409) void load();
      }
      return null;
    }
  }

  async function load() {
    const r = await call("/api/casino/blackjack");
    if (!r || closed) return;
    cfg = r;
    balance = r.balance;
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

  async function deal() {
    if (busy || !cfg || round) return;
    const bet = { amount: Math.floor(Number(amount.value)), requestId: crypto.randomUUID() };
    if (!(bet.amount >= 1)) return os.balloon("Blackjack", "Bet at least 1 chip.");
    sound.unlock();
    sound.click();
    busy = true;
    draw();
    const r = await call("/api/casino/blackjack/start", bet);
    busy = false;
    if (!r) return draw();
    seen.clear();
    ended = null;
    balance = r.balance;
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    if (r.result) finish(r);
    else {
      round = r;
      draw();
    }
  }

  async function act(action) {
    if (busy || !round) return;
    sound.unlock();
    sound.click();
    busy = true;
    draw();
    const r = await call("/api/casino/blackjack/act", { roundId: round.id, action, requestId: crypto.randomUUID() });
    busy = false;
    if (!r) return draw();
    balance = r.balance;
    if (r.result) finish(r);
    else {
      round = r;
      draw();
    }
  }

  /** The round is over: show every card and what it paid. */
  function finish(r) {
    round = null;
    ended = r;
    balance = r.balance;
    const res = r.result;
    if (res.hands.some((x) => x.result === "blackjack")) sound.coins();
    else if (res.net > 0) sound.cashout(res.payout / res.staked);
    recentList.unshift(res);
    recentList.length = Math.min(recentList.length, 8);
    draw();
    const why = {
      stale: "The round was left too long, so your hands stood and the dealer played.",
      admin: "An admin closed the round. Your hands stood and the dealer played.",
    }[res.outcome];
    if (why) os.balloon("Blackjack", `${why} ${res.payout ? `Paid ${num(res.payout)} chips.` : ""}`);
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's (as in Plinkko). */
  function showBonus(b) {
    if (!b) return;
    const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The round itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  // ---- drawing ----

  function draw() {
    if (!cfg) return;
    const r = round ?? ended;
    let fresh = 0;
    const isNew = (key) => {
      if (seen.has(key)) return false;
      seen.add(key);
      sound.kenoTick(fresh++);
      return true;
    };

    // The dealer: the up card, and a face-down card while the round is open.
    if (r) {
      const cards = r.dealer.map((c, j) => cardEl(c, isNew(`d:${j}`)));
      if (round) cards.push(hiddenCard(isNew("d:hole")));
      fill(dealerRow, cards);
      dealerTotal.textContent = round ? `Dealer shows ${r.dealerTotal}` : `Dealer ${total(r.dealer).total}`;
    } else {
      fill(dealerRow);
      dealerTotal.textContent = "Place your bet and press Deal.";
    }

    // The player's hands.
    fill(handsRow, (r?.hands ?? []).map((hand, i) => {
      const res = ended?.result?.hands[i];
      const t = total(hand.cards);
      const sum = t.total > 21 ? "Bust" : `${t.soft && t.total < 21 ? "Soft " : ""}${t.total}`;
      return h("div", { class: `bj-hand${round && i === round.active && round.phase === "player" ? " active" : ""}` },
        h("div", { class: "bj-cards" }, hand.cards.map((c, j) => cardEl(c, isNew(`h${i}:${j}`)))),
        h("div", { class: "bj-sum" }, sum),
        h("div", { class: "bj-sum" }, `Bet ${num(hand.bet)}${hand.doubled ? " ×2" : ""}`),
        res ? h("span", { class: `bj-badge ${res.result}` }, BADGES[res.result], res.payout ? ` ${num(res.payout)}` : "") : null);
    }));

    // The buttons: only what the server says is allowed now.
    const actions = round?.actions ?? [];
    const extra = round ? round.hands[round.active]?.bet ?? 0 : 0;
    for (const [action, b] of Object.entries(buttons)) {
      b.hidden = !actions.includes(action);
      b.disabled = busy;
    }
    buttons.double.textContent = `Double (+${num(extra)})`;
    buttons.split.textContent = `Split (+${num(extra)})`;
    insuranceBox.hidden = !round || round.phase !== "insurance";
    insText.textContent = round?.phase === "insurance" ? `Dealer shows an ace. Insurance costs ${num(round.insuranceCost)} chips. ` : "";
    for (const b of insuranceBox.querySelectorAll("button")) b.disabled = busy;

    dealButton.hidden = Boolean(round);
    dealButton.disabled = busy || !cfg.enabled;
    dealButton.textContent = cfg.enabled ? "Deal!" : "Blackjack is closed";
    amount.disabled = Boolean(round);

    balanceEl.textContent = num(balance);
    inPlay.textContent = round
      ? `Bet ${num(round.staked)} in play${round.staleAt ? ` · kept until ${new Date(round.staleAt).toLocaleTimeString()}` : ""}`
      : !cfg.enabled ? "Blackjack is closed right now." : "Ready.";
    maxWin.textContent = `Blackjack pays 3:2${cfg.maxPayout ? ` (cap ${num(cfg.maxPayout)})` : ""}`;
    fill(recent, "Recent: ", recentList.map((x) => h("span", {
      style: x.net > 0 ? `background:${x.multiplierBp >= 2.5 * BP ? "#ff7a00" : "#ffd700"}` : x.net === 0 ? "background:#ccc" : "background:#555;color:#fff",
      title: x.hands.map((y) => y.result).join(", "),
    }, x.net > 0 ? `+${num(x.net)}` : x.net === 0 ? "±0" : `−${num(-x.net)}`)));
  }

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

/** The same cards as the server (src/casino/blackjack.ts), so anyone can check a round: one float per card, in deal order. */
export async function verifyBlackjackCards(serverSeed, clientSeed, nonce, count) {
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

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A "Verify a Blackjack round" box for the Provably Fair window. */
export function createBlackjackVerifier() {
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    count: h("input", { type: "number", min: 4, max: 60, value: 10, "aria-label": "Cards" }),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  let bet = null;

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    const count = Math.min(60, Math.max(4, Math.floor(Number(v.count.value) || 4)));
    const cards = await verifyBlackjackCards(serverSeed, v.client.value.trim(), Number(v.nonce.value), count);
    const same = bet && v.client.value.trim() === bet.clientSeed && Number(v.nonce.value) === bet.nonce;
    const hashOk = same && (await sha256Hex(serverSeed)) === bet.serverHash;
    fill(out,
      h("div", {}, "Cards in deal order: ", h("span", { class: "mono" }, cards.map(cardName).join(" "))),
      h("div", { class: "mnote" }, "Cards are dealt in this order: you, dealer, you, dealer (hole card), then each card as it's needed."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that round's hash.") : null,
      same ? h("div", {}, JSON.stringify(cards) === JSON.stringify(bet.detail.cards) ? "✔ Same cards as the casino dealt." : "✖ Different cards from the casino's round!") : null);
  }

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Blackjack round"),
    h("div", { class: "row" }, "Server seed:", v.server),
    h("div", { class: "row" }, "Client seed:", v.client),
    h("div", { class: "row" }, "Nonce:", v.nonce),
    h("div", { class: "row" }, "Cards:", v.count),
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
      v.count.value = String(b.detail.cards.length);
      if (b.serverSeed) void verify();
      else out.textContent = "This round's server seed is still secret. Change seeds above to reveal it, then verify.";
      el.scrollIntoView?.({ block: "nearest" });
    },
  };
}

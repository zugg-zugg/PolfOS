// Polfwack Casino: Keno. Pick 1-10 numbers from 40; the casino draws 10. Every draw is
// decided on the server from the player's seeds; this page only reveals it, ball by ball,
// and the Provably Fair window can repeat it with the revealed seed.

import { applyTheme, refreshLobby, shared, watchTheme } from "./casino.js";
import { api, fill, h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const NUMBERS = 40;
const DRAWN = 10;
const RISK_NAMES = { classic: "Classic", low: "Low", medium: "Medium", high: "High" };

const num = (n) => Number(n).toLocaleString();
const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
/** 0×, 1.47×, 32.5×, 2,000× */
export function kenoMultiplier(bp) {
  const m = bp / BP;
  if (m >= 100) return `${Math.round(m).toLocaleString()}×`;
  return `${Number(m.toFixed(m >= 10 ? 1 : 2))}×`;
}
const exact = (bp) => `${(bp / BP).toFixed(4).replace(/\.?0+$/, "")}×`;

/** P(h hits) with `picks` numbers: the hypergeometric odds, as on the server. */
export function hitOdds(picks) {
  const choose = (n, k) => {
    if (k < 0 || k > n) return 0;
    let r = 1;
    for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
    return r;
  };
  const all = choose(NUMBERS, DRAWN);
  return Array.from({ length: picks + 1 }, (_, k) => (choose(picks, k) * choose(NUMBERS - picks, DRAWN - k)) / all);
}

function savedPicks() {
  try {
    const v = JSON.parse(localStorage.getItem("pc.keno.picks") ?? "[]");
    return Array.isArray(v) ? v.filter((n) => Number.isInteger(n) && n >= 1 && n <= NUMBERS).slice(0, 10) : [];
  } catch {
    return [];
  }
}

const chance = (p) => (p >= 0.01 ? `${(p * 100).toFixed(2)} %` : p > 0 ? `1 in ${num(Math.round(1 / p))}` : "—");

export function createKeno({ os, onSignedOut }) {
  // ---- the board ----
  const last = h("div", { class: "led" }, "LAST: —");
  const tiles = Array.from({ length: NUMBERS }, (_, i) =>
    h("button", { class: "kn-tile", type: "button", "aria-pressed": "false", "aria-label": `Number ${i + 1}`, onclick: () => toggle(i + 1) }, h("span", {}, String(i + 1))));
  const grid = h("div", { class: "kn-grid", role: "group", "aria-label": "Keno numbers" }, tiles);
  const payRow = h("div", { class: "kn-pays", role: "list", "aria-label": "Payouts" });
  const board = h("div", { class: "board kn-board" }, last, h("div", { class: "kn-fit" }, grid), payRow);

  // ---- the controls ----
  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.keno.bet") ?? 100, "aria-label": "Bet amount" });
  const risk = h("select", { "aria-label": "Risk" });
  const autoPick = h("button", { class: "btn23", type: "button", onclick: () => randomPicks() }, "Auto Pick");
  const clearTable = h("button", { class: "btn23", type: "button", onclick: () => clearPicks() }, "Clear Table");
  const picksInfo = h("span", { class: "kn-count" }, "0 picked");
  const betButton = h("button", { class: "go", type: "button" }, "Bet");
  const instant = h("input", { type: "checkbox", checked: localStorage.getItem("pc.keno.instant") === "1" });
  const instantLabel = h("label", { class: "kn-instant" }, instant, " Instant bet");
  const tabManual = h("button", { type: "button", class: "on", onclick: () => setMode("manual") }, "Manual");
  const tabAuto = h("button", { type: "button", onclick: () => setMode("auto") }, "Auto");
  const a = {
    count: h("input", { type: "number", min: 0, step: 1, value: localStorage.getItem("pc.keno.autoCount") ?? 10, "aria-label": "Number of bets (0 = until stopped)" }),
    winReset: h("input", { type: "radio", name: "kn-win", checked: true }),
    winUp: h("input", { type: "radio", name: "kn-win" }),
    winPct: h("input", { type: "number", min: 0, step: 1, value: 0, "aria-label": "On win, increase the bet by %" }),
    lossReset: h("input", { type: "radio", name: "kn-loss", checked: true }),
    lossUp: h("input", { type: "radio", name: "kn-loss" }),
    lossPct: h("input", { type: "number", min: 0, step: 1, value: 0, "aria-label": "On loss, increase the bet by %" }),
    stopProfit: h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop on profit" }),
    stopLoss: h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop on loss" }),
  };
  const autoBox = h("div", { class: "kn-auto", hidden: true },
    h("label", {}, "Number of bets: ", a.count, h("small", {}, " 0 = until stopped")),
    h("div", {}, "On win: ", h("label", {}, a.winReset, " Reset"), " ", h("label", {}, a.winUp, " Increase by "), a.winPct, " %"),
    h("div", {}, "On loss: ", h("label", {}, a.lossReset, " Reset"), " ", h("label", {}, a.lossUp, " Increase by "), a.lossPct, " %"),
    h("label", {}, "Stop on profit: ", a.stopProfit),
    h("label", {}, "Stop on loss: ", a.stopLoss));
  const recent = h("div", { class: "recent" }, "Recent: ");
  const statusEl = h("div", {}, "Pick 1 to 10 numbers.");
  const balanceEl = h("b", {}, "…");
  const maxWin = h("div", {}, "Max win: —");
  const fairEl = h("div", {}, "Fair ✔");
  const bonusEl = h("div", { class: "bonus" });

  const el = h("div", { class: "pc plinkko keno" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
        h("div", { class: "row" }, "Bet amount:", h("div", { class: "kn-flex" }, amount,
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, shownBalance)) }, "Max"))),
        h("div", { class: "row" }, "Risk:", risk),
        h("div", { class: "row" }, "Numbers:", h("div", { class: "kn-flex" }, autoPick, clearTable, picksInfo))),
      h("div", {},
        h("div", { class: "kn-tabs", role: "tablist" }, tabManual, tabAuto),
        betButton,
        instantLabel,
        autoBox,
        recent)),
    h("div", { class: "status" }, statusEl, h("div", {}, "Balance: ", balanceEl), bonusEl, maxWin, fairEl));

  // ---- state ----
  let info = null;
  let picks = new Set(savedPicks());
  let mode = "manual";
  let busy = false;
  let shownBalance = 0;
  let closed = false;
  let result = null; // the last round shown on the board: { drawn, hits, shown }
  let auto = null; // { run, index, left, base, bet, net, ... }
  let autoTimer;
  let revealTimer;
  const recentList = [];

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.keno.bet", amount.value);
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  risk.addEventListener("change", () => {
    localStorage.setItem("pc.keno.risk", risk.value);
    sound.click();
    drawPays();
  });
  instant.addEventListener("change", () => localStorage.setItem("pc.keno.instant", instant.checked ? "1" : "0"));
  a.count.addEventListener("change", () => localStorage.setItem("pc.keno.autoCount", a.count.value));

  function setMode(m) {
    if (auto) return;
    sound.click();
    mode = m;
    tabManual.classList.toggle("on", m === "manual");
    tabAuto.classList.toggle("on", m === "auto");
    autoBox.hidden = m !== "auto";
    showButton();
  }

  // ---- picking numbers ----

  function maxPicks() {
    return info?.maxPicks ?? 10;
  }

  function savePicks() {
    localStorage.setItem("pc.keno.picks", JSON.stringify([...picks]));
  }

  function toggle(n) {
    if (busy || auto) return;
    clearResult();
    if (picks.has(n)) picks.delete(n);
    else if (picks.size >= maxPicks()) return void os.balloon("Keno", `You can pick up to ${maxPicks()} numbers.`);
    else picks.add(n);
    sound.click();
    savePicks();
    drawTiles();
    drawPays();
  }

  /** Auto Pick: a fresh random set, as many as you had picked (or the most allowed). */
  function randomPicks() {
    if (busy || auto) return;
    clearResult();
    const count = Math.min(maxPicks(), Math.max(info?.minPicks ?? 1, picks.size || maxPicks()));
    const pool = Array.from({ length: NUMBERS }, (_, i) => i + 1);
    const r = new Uint32Array(count);
    crypto.getRandomValues(r);
    picks = new Set();
    for (let i = 0; i < count; i++) {
      const j = i + (r[i] % (NUMBERS - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
      picks.add(pool[i]);
    }
    sound.click();
    savePicks();
    drawTiles();
    drawPays();
  }

  function clearPicks() {
    if (busy || auto) return;
    clearResult();
    picks = new Set();
    sound.click();
    savePicks();
    drawTiles();
    drawPays();
  }

  function clearResult() {
    result = null;
  }

  // ---- drawing ----

  function drawTiles() {
    const drawn = new Set(result ? result.drawn.slice(0, result.shown) : []);
    tiles.forEach((t, i) => {
      const n = i + 1;
      const picked = picks.has(n);
      const isDrawn = drawn.has(n);
      t.classList.toggle("pick", picked);
      t.classList.toggle("hit", picked && isDrawn);
      t.classList.toggle("drawn", !picked && isDrawn);
      t.classList.toggle("dim", Boolean(result) && result.shown === DRAWN && picked && !isDrawn);
      t.setAttribute("aria-pressed", String(picked));
      t.title = picked && isDrawn ? `${n}: hit!` : isDrawn ? `${n}: drawn` : picked ? `${n}: your pick` : String(n);
    });
    picksInfo.textContent = `${picks.size} of ${maxPicks()} picked`;
    showButton();
  }

  function table() {
    return info?.tables?.[risk.value]?.[picks.size] ?? null;
  }

  function drawPays() {
    const t = table();
    if (!t) {
      fill(payRow, h("div", { class: "kn-hint" }, info && !info.enabled ? "Keno is closed right now." : `Pick 1 to ${maxPicks()} numbers to see what they pay.`));
      maxWin.textContent = "Max win: —";
      return;
    }
    const odds = hitOdds(picks.size);
    const hits = result ? result.hits.filter((n, i) => result.drawn.indexOf(n) < result.shown).length : -1;
    fill(payRow, t.map((bp, k) =>
      h("div", { class: `kn-pay${k === hits ? " on" : ""}${bp === 0 ? " zero" : ""}`, role: "listitem", title: `${k} hit${k === 1 ? "" : "s"}: pays ${exact(bp)} · ${chance(odds[k])}` },
        h("b", {}, kenoMultiplier(bp)), h("small", {}, `${k} hit${k === 1 ? "" : "s"}`))));
    const best = Math.max(...t);
    maxWin.textContent = `Max win: ${kenoMultiplier(best)}`;
    maxWin.title = info.maxPayout ? `Each bet pays at most ${num(info.maxPayout)} chips.` : "";
    if (info.maxPayout) maxWin.textContent += ` (cap ${num(info.maxPayout)})`;
  }

  function showButton() {
    const off = !info || !info.enabled || !info.season;
    if (auto) {
      betButton.textContent = "Stop Autobet";
      betButton.disabled = false;
    } else {
      betButton.textContent = mode === "auto" ? "Start Autobet" : "Bet";
      betButton.disabled = off || busy || picks.size < (info?.minPicks ?? 1);
    }
    autoPick.disabled = clearTable.disabled = busy || Boolean(auto);
    risk.disabled = Boolean(auto);
    tabAuto.disabled = !info?.autoBet;
    instantLabel.hidden = info ? !info.instantBet : false;
  }

  function showStatus(text) {
    statusEl.textContent = text ?? (auto ? `Autobet: bet ${auto.index}${auto.limit ? ` of ${auto.limit}` : ""}…` : busy ? "Drawing…" : !info?.season ? "The season is over." : info && !info.enabled ? "Keno is closed." : picks.size ? "Ready." : `Pick 1 to ${maxPicks()} numbers.`);
    balanceEl.textContent = num(shownBalance);
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's. */
  function showBonus(b) {
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The draw itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  async function load() {
    try {
      const r = await api("/api/casino/keno");
      info = r;
      if (!busy) shownBalance = r.balance;
      applyTheme(r.theme);
      showBonus(r.bonus);
      const keep = risk.value || localStorage.getItem("pc.keno.risk") || "classic";
      fill(risk, r.risks.map((v) => h("option", { value: v }, RISK_NAMES[v] ?? v)));
      risk.value = r.risks.includes(keep) ? keep : r.risks[0];
      if (picks.size > r.maxPicks) {
        picks = new Set([...picks].slice(0, r.maxPicks));
        savePicks();
      }
      if (!r.autoBet && mode === "auto") setMode("manual");
      if (!r.instantBet) instant.checked = false;
      fairEl.textContent = `Fair ✔ nonce ${r.seeds.nonce}`;
      fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
      drawTiles();
      drawPays();
      showStatus();
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Keno", error.message);
    }
  }

  /** Shows the drawn balls one at a time over the admin's draw time (or all at once), then calls done. */
  function reveal(r, done) {
    result = { drawn: r.drawn, hits: r.hits, shown: 0 };
    const fast = (instant.checked && info.instantBet) || reducedMotion() || info.drawMs === 0;
    const step = fast ? 0 : info.drawMs / DRAWN;
    const hitSet = new Set(r.hits);
    let hitsSoFar = 0;
    const next = () => {
      if (closed) return;
      if (fast) {
        result.shown = DRAWN;
        hitsSoFar = r.hits.length;
        if (hitsSoFar) sound.kenoHit(hitsSoFar);
        else sound.kenoTick(DRAWN);
      } else {
        const n = r.drawn[result.shown];
        result.shown++;
        if (hitSet.has(n)) sound.kenoHit(++hitsSoFar);
        else sound.kenoTick(result.shown);
        const t = tiles[n - 1];
        t.classList.remove("pop");
        void t.offsetWidth;
        t.classList.add("pop");
      }
      drawTiles();
      drawPays();
      if (result.shown < DRAWN) revealTimer = setTimeout(next, step);
      else done();
    };
    next();
  }

  /** One bet. Resolves with the round's net (null when it didn't go through). */
  async function bet(stake) {
    if (!info || busy) return null;
    const body = { amount: stake, picks: [...picks], risk: risk.value, requestId: crypto.randomUUID() };
    if (auto) body.auto = { run: auto.run, index: auto.index };
    if (!(body.amount >= 1)) {
      os.balloon("Keno", "Bet at least 1 chip.");
      return null;
    }
    sound.unlock();
    busy = true;
    clearResult();
    drawTiles();
    showStatus();
    let r;
    try {
      r = await api("/api/casino/keno/bet", body);
    } catch (error) {
      busy = false;
      if (error.status === 401) {
        onSignedOut();
        return null;
      }
      stopAuto(error.message);
      if (error.status !== 429) os.balloon("Keno", error.message);
      sound.error();
      drawTiles();
      showStatus();
      return null;
    }
    shownBalance -= stake;
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    showStatus();
    return new Promise((resolve) => {
      reveal(r, () => {
        busy = false;
        const bonus = r.bonus?.amount ?? 0;
        const net = r.payout + bonus - stake;
        shownBalance = r.balance;
        sound.land(r.multiplierBp / BP);
        last.textContent = `LAST: ${r.hits.length} HIT${r.hits.length === 1 ? "" : "S"} · ${kenoMultiplier(r.multiplierBp)} (${net >= 0 ? "+" : ""}${num(net)})${bonus ? ` +${num(bonus)} BONUS` : ""}`;
        last.title = exact(r.multiplierBp) + (bonus ? `: ${num(r.payout)} payout + ${num(bonus)} bonus (${[r.bonus.vipBp ? `${r.bonus.vip} +${pctBp(r.bonus.vipBp)}` : "", r.bonus.fullCardBp ? `full card +${pctBp(r.bonus.fullCardBp)}` : ""].filter(Boolean).join(", ")} of your profit)` : "");
        recentList.unshift(r.multiplierBp);
        recentList.length = Math.min(recentList.length, 8);
        fill(recent, "Recent: ", recentList.map((bp) => h("span", { class: `kn-r${bp >= 10 * BP ? " big" : ""}`, dataset: { c: colourClass(bp) }, title: exact(bp) }, kenoMultiplier(bp) + (bp >= 10 * BP ? "!" : ""))));
        drawTiles();
        drawPays();
        showStatus();
        if (r.multiplierBp >= 10 * BP) refreshLobby();
        resolve({ net, won: r.payout + bonus > stake });
      });
    });
  }

  const colourClass = (bp) => (bp >= 10 * BP ? "red" : bp >= 2 * BP ? "orange" : bp >= BP ? "gold" : bp > 0 ? "pale" : "grey");

  // ---- autobet ----

  function stopAuto(why) {
    if (!auto) return;
    clearTimeout(autoTimer);
    const { net, index } = auto;
    auto = null;
    showButton();
    showStatus();
    if (why) os.balloon("Autobet stopped", `${why} ${index - 1} bet${index === 2 ? "" : "s"}, net ${net >= 0 ? "+" : ""}${num(net)} chips.`);
  }

  async function autoStep() {
    if (!auto || closed) return;
    if (auto.stopProfit && auto.net >= auto.stopProfit) return stopAuto(`You reached your +${num(auto.stopProfit)} profit target.`);
    if (auto.stopLoss && -auto.net >= auto.stopLoss) return stopAuto(`You reached your ${num(auto.stopLoss)} loss limit.`);
    if (auto.limit && auto.index > auto.limit) return stopAuto("All bets placed.");
    const stake = auto.bet;
    const r = await bet(stake);
    if (!auto) return;
    if (!r) return stopAuto("A bet didn't go through.");
    auto.index++;
    auto.net += r.net;
    // On win / on loss: back to the base bet, or up by a percentage.
    const pct = r.won ? auto.winPct : auto.lossPct;
    auto.bet = pct === null ? auto.base : Math.max(1, Math.round(stake * (1 + pct / 100)));
    setBet(auto.bet);
    showStatus();
    autoTimer = setTimeout(autoStep, instant.checked ? 150 : 400);
  }

  betButton.addEventListener("click", () => {
    if (auto) return stopAuto("Stopped.");
    if (busy) return;
    const stake = Math.floor(Number(amount.value));
    if (mode === "auto") {
      const asked = Math.max(0, Math.floor(Number(a.count.value) || 0));
      const cap = info.maxAutoBets || 0;
      auto = {
        run: crypto.randomUUID(),
        index: 1,
        limit: cap ? (asked ? Math.min(asked, cap) : cap) : asked,
        base: stake,
        bet: stake,
        net: 0,
        winPct: a.winUp.checked ? Math.max(0, Number(a.winPct.value) || 0) : null,
        lossPct: a.lossUp.checked ? Math.max(0, Number(a.lossPct.value) || 0) : null,
        stopProfit: Math.max(0, Number(a.stopProfit.value) || 0),
        stopLoss: Math.max(0, Number(a.stopLoss.value) || 0),
      };
      showButton();
      void autoStep();
    } else void bet(stake);
  });

  // Space bets, like the big button, when you're not typing.
  el.tabIndex = -1;
  el.addEventListener("keydown", (e) => {
    if (e.key !== " " || e.target.closest("input, select, textarea, button")) return;
    e.preventDefault();
    betButton.click();
  });

  shared.keno = { refresh: load };
  const unwatch = watchTheme();
  void load();
  return {
    el,
    close() {
      closed = true;
      clearTimeout(autoTimer);
      clearTimeout(revealTimer);
      unwatch();
      shared.keno = null;
    },
  };
}


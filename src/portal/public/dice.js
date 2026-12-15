// Polfwack Casino: Dice. Pick a win chance and Roll Under or Roll Over; the casino rolls 0.00-99.99.
// Every roll is decided on the server from the player's seeds; this page only shows it,
// and the Provably Fair window can repeat it with the revealed seed.

import { applyTheme, refreshLobby, shared, watchTheme } from "./casino.js";
import { api, fill, h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const OUTCOMES = 10_000;

const num = (n) => Number(n).toLocaleString();
const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
const exact = (bp) => `${(bp / BP).toFixed(4).replace(/\.?0+$/, "")}×`;
/** A roll or target in hundredths, shown as 0.00-99.99. */
const two = (x) => (x / 100).toFixed(2);
/** 0×, 1.98×, 49.5×, 9,900× */
export function diceMultiplierText(bp) {
  const m = bp / BP;
  if (m >= 100) return `${Math.round(m).toLocaleString()}×`;
  return `${Number(m.toFixed(m >= 10 ? 1 : 2))}×`;
}
/** The same maths as src/casino/dice.ts. */
export const diceMultiplier = (chance, edgeBp) => Math.floor(((BP - edgeBp) * OUTCOMES) / chance);
export const targetFor = (chance, direction) => (direction === "under" ? chance : OUTCOMES - 1 - chance);

export function createDice({ os, onSignedOut }) {
  // ---- the board ----
  const last = h("div", { class: "led" }, "LAST: —");
  const rollLed = h("div", { class: "dc-roll", "aria-live": "polite" }, "--.--");
  const markerText = h("span", {}, "--.--");
  const marker = h("div", { class: "dc-marker", hidden: true }, markerText);
  const slider = h("input", { type: "range", class: "dc-slider", min: 1, max: 9800, step: 1, value: 5000, "aria-label": "Target" });
  const track = h("div", { class: "dc-track under" }, marker, slider);
  const scale = h("div", { class: "dc-scale" }, ["0", "25", "50", "75", "100"].map((t) => h("span", {}, t)));
  const multInput = h("input", { type: "number", min: 1.01, step: 0.0001, "aria-label": "Multiplier" });
  const dirButton = h("button", { class: "btn23 dc-dir", type: "button", onclick: () => flip() }, "Roll Under 50.00");
  const chanceInput = h("input", { type: "number", min: 0.01, max: 98, step: 0.01, "aria-label": "Win chance in percent" });
  const fields = h("div", { class: "dc-fields" },
    h("label", {}, h("small", {}, "Multiplier ×"), multInput),
    h("div", {}, h("small", {}, "Roll over / under (click to swap)"), dirButton),
    h("label", {}, h("small", {}, "Win chance %"), chanceInput));
  const board = h("div", { class: "board dc-board" }, last, rollLed, h("div", { class: "dc-rail" }, track, scale), fields);

  // ---- the controls ----
  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.dice.bet") ?? 100, "aria-label": "Bet amount" });
  const profitEl = h("b", {}, "0");
  const betButton = h("button", { class: "go", type: "button" }, "Bet");
  const instant = h("input", { type: "checkbox", checked: localStorage.getItem("pc.dice.instant") === "1" });
  const instantLabel = h("label", { class: "dc-instant" }, instant, " Instant bet");
  const tabManual = h("button", { type: "button", class: "on", onclick: () => setMode("manual") }, "Manual");
  const tabAuto = h("button", { type: "button", onclick: () => setMode("auto") }, "Auto");
  const a = {
    count: h("input", { type: "number", min: 0, step: 1, value: localStorage.getItem("pc.dice.autoCount") ?? 10, "aria-label": "Number of bets (0 = until stopped)" }),
    winReset: h("input", { type: "radio", name: "dc-win", checked: true }),
    winUp: h("input", { type: "radio", name: "dc-win" }),
    winPct: h("input", { type: "number", min: 0, step: 1, value: 0, "aria-label": "On win, increase the bet by %" }),
    lossReset: h("input", { type: "radio", name: "dc-loss", checked: true }),
    lossUp: h("input", { type: "radio", name: "dc-loss" }),
    lossPct: h("input", { type: "number", min: 0, step: 1, value: 0, "aria-label": "On loss, increase the bet by %" }),
    stopProfit: h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop on profit" }),
    stopLoss: h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop on loss" }),
  };
  const autoBox = h("div", { class: "dc-auto", hidden: true },
    h("label", {}, "Number of bets: ", a.count, h("small", {}, " 0 = until stopped")),
    h("div", {}, "On win: ", h("label", {}, a.winReset, " Reset"), " ", h("label", {}, a.winUp, " Increase by "), a.winPct, " %"),
    h("div", {}, "On loss: ", h("label", {}, a.lossReset, " Reset"), " ", h("label", {}, a.lossUp, " Increase by "), a.lossPct, " %"),
    h("label", {}, "Stop on profit: ", a.stopProfit),
    h("label", {}, "Stop on loss: ", a.stopLoss));
  const recent = h("div", { class: "recent" }, "Recent: ");
  const statusEl = h("div", {}, "Pick a win chance.");
  const balanceEl = h("b", {}, "…");
  const capEl = h("div", { hidden: true });
  const fairEl = h("div", {}, "Fair ✔");
  const bonusEl = h("div", { class: "bonus" });

  const el = h("div", { class: "pc plinkko dice" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
        h("div", { class: "row" }, "Bet amount:", h("div", { class: "dc-flex" }, amount,
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, shownBalance)) }, "Max"))),
        h("div", { class: "row" }, "Profit on win:", profitEl)),
      h("div", {},
        h("div", { class: "dc-tabs", role: "tablist" }, tabManual, tabAuto),
        betButton,
        instantLabel,
        autoBox,
        recent)),
    h("div", { class: "status" }, statusEl, h("div", {}, "Balance: ", balanceEl), bonusEl, capEl, fairEl));

  // ---- state ----
  let info = null;
  let chance = Number(localStorage.getItem("pc.dice.chance")) || 5000;
  let direction = localStorage.getItem("pc.dice.direction") === "over" ? "over" : "under";
  let lastRoll = null;
  let mode = "manual";
  let busy = false;
  let shownBalance = 0;
  let closed = false;
  let auto = null; // { run, index, limit, base, bet, net, ... }
  let autoTimer;
  let revealTimer;
  const recentList = [];

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.dice.bet", amount.value);
    drawControls();
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  instant.addEventListener("change", () => localStorage.setItem("pc.dice.instant", instant.checked ? "1" : "0"));
  a.count.addEventListener("change", () => localStorage.setItem("pc.dice.autoCount", a.count.value));

  // ---- chance, target and multiplier ----

  const edge = () => info?.houseEdgeBp ?? 100;

  /** Keeps the chance within what the server allows, then redraws the three fields and the slider. */
  function setChance(c) {
    const lo = info?.minChance ?? 1;
    const hi = info?.maxChance ?? 9800;
    chance = Math.min(hi, Math.max(lo, Math.round(c) || lo));
    localStorage.setItem("pc.dice.chance", String(chance));
    drawControls();
  }

  function drawControls() {
    const lo = info?.minChance ?? 1;
    const hi = info?.maxChance ?? 9800;
    const target = targetFor(chance, direction);
    const m = diceMultiplier(chance, edge());
    slider.min = String(direction === "under" ? lo : OUTCOMES - 1 - hi);
    slider.max = String(direction === "under" ? hi : OUTCOMES - 1 - lo);
    slider.value = String(target);
    track.classList.toggle("under", direction === "under");
    track.classList.toggle("over", direction === "over");
    track.style.setProperty("--t", `${target / 100}%`);
    multInput.value = (m / BP).toFixed(4);
    multInput.title = exact(m);
    chanceInput.value = two(chance);
    chanceInput.min = two(lo);
    chanceInput.max = two(hi);
    dirButton.textContent = `Roll ${direction === "under" ? "Under" : "Over"} ${two(target)}`;
    const stake = Math.max(0, Math.floor(Number(amount.value) || 0));
    profitEl.textContent = num(Math.floor((stake * m) / BP) - stake);
    capEl.textContent = info?.maxPayout ? `Max payout: ${num(info.maxPayout)}` : "";
    capEl.hidden = !info?.maxPayout;
  }

  function flip() {
    if (busy || auto) return;
    direction = direction === "under" ? "over" : "under";
    localStorage.setItem("pc.dice.direction", direction);
    sound.click();
    drawControls();
  }

  slider.addEventListener("input", () => setChance(direction === "under" ? Number(slider.value) : OUTCOMES - 1 - Number(slider.value)));
  chanceInput.addEventListener("change", () => setChance(Math.round(Number(chanceInput.value) * 100)));
  multInput.addEventListener("change", () => {
    const m = Math.round(Number(multInput.value) * BP);
    if (!(m > 0)) return drawControls();
    setChance(Math.floor(((BP - edge()) * OUTCOMES) / m));
  });

  function setMode(m) {
    if (auto) return;
    sound.click();
    mode = m;
    tabManual.classList.toggle("on", m === "manual");
    tabAuto.classList.toggle("on", m === "auto");
    autoBox.hidden = m !== "auto";
    showButton();
  }

  function showButton() {
    const off = !info || !info.enabled || !info.season;
    if (auto) {
      betButton.textContent = "Stop Autobet";
      betButton.disabled = false;
    } else {
      betButton.textContent = mode === "auto" ? "Start Autobet" : "Bet";
      betButton.disabled = off || busy;
    }
    slider.disabled = multInput.disabled = chanceInput.disabled = dirButton.disabled = busy || Boolean(auto);
    tabAuto.disabled = !info?.autoBet;
    instantLabel.hidden = info ? !info.instantBet : false;
  }

  function showStatus(text) {
    statusEl.textContent = text ?? (auto ? `Autobet: bet ${auto.index}${auto.limit ? ` of ${auto.limit}` : ""}…` : busy ? "Rolling…" : !info?.season ? "The season is over." : info && !info.enabled ? "Dice is closed." : "Ready.");
    balanceEl.textContent = num(shownBalance);
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's. */
  function showBonus(b) {
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The roll itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  async function load() {
    try {
      const r = await api("/api/casino/dice");
      info = r;
      if (!busy) shownBalance = r.balance;
      applyTheme(r.theme);
      showBonus(r.bonus);
      if (!r.autoBet && mode === "auto") setMode("manual");
      if (!r.instantBet) instant.checked = false;
      fairEl.textContent = `Fair ✔ nonce ${r.seeds.nonce}`;
      fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
      setChance(chance);
      showButton();
      showStatus();
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Dice", error.message);
    }
  }

  // ---- rolling ----

  /** Slides the marker to the roll while the LED counts to it, over the admin's roll time (or at once), then calls done. */
  function reveal(r, done) {
    const fast = (instant.checked && info.instantBet) || reducedMotion() || info.rollMs === 0;
    const from = lastRoll ?? 5000;
    marker.hidden = false;
    marker.classList.remove("win", "lose");
    rollLed.classList.remove("win", "lose");
    const end = () => {
      if (closed) return;
      marker.style.transition = "";
      marker.style.left = `${r.roll / 100}%`;
      markerText.textContent = rollLed.textContent = two(r.roll);
      marker.classList.add(r.won ? "win" : "lose");
      rollLed.classList.add(r.won ? "win" : "lose");
      lastRoll = r.roll;
      done();
    };
    if (fast) return end();
    sound.diceRoll();
    const start = performance.now();
    marker.style.transition = `left ${info.rollMs}ms cubic-bezier(.2, .8, .3, 1)`;
    marker.style.left = `${r.roll / 100}%`;
    const tick = () => {
      if (closed) return;
      const t = Math.min(1, (performance.now() - start) / info.rollMs);
      const shown = Math.round(from + (r.roll - from) * (1 - (1 - t) ** 3));
      markerText.textContent = rollLed.textContent = two(shown);
      if (t < 1) revealTimer = setTimeout(tick, 30);
      else end();
    };
    tick();
  }

  /** One bet. Resolves with the round's net (null when it didn't go through). */
  async function bet(stake) {
    if (!info || busy) return null;
    const body = { amount: stake, target: targetFor(chance, direction), direction, requestId: crypto.randomUUID() };
    if (auto) body.auto = { run: auto.run, index: auto.index };
    if (!(body.amount >= 1)) {
      os.balloon("Dice", "Bet at least 1 chip.");
      return null;
    }
    sound.unlock();
    busy = true;
    showButton();
    showStatus();
    let r;
    try {
      r = await api("/api/casino/dice/bet", body);
    } catch (error) {
      busy = false;
      if (error.status === 401) {
        onSignedOut();
        return null;
      }
      stopAuto(error.message);
      if (error.status !== 429) os.balloon("Dice", error.message);
      sound.error();
      showButton();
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
        last.textContent = `LAST: ${two(r.roll)} ${r.won ? "WIN" : "LOSS"} · ${diceMultiplierText(r.multiplierBp)} (${net >= 0 ? "+" : ""}${num(net)})${bonus ? ` +${num(bonus)} BONUS` : ""}`;
        last.title = exact(r.multiplierBp) + (bonus ? `: ${num(r.payout)} payout + ${num(bonus)} bonus (${[r.bonus.vipBp ? `${r.bonus.vip} +${pctBp(r.bonus.vipBp)}` : "", r.bonus.fullCardBp ? `full card +${pctBp(r.bonus.fullCardBp)}` : ""].filter(Boolean).join(", ")} of your profit)` : "");
        recentList.unshift({ roll: r.roll, won: r.won });
        recentList.length = Math.min(recentList.length, 8);
        fill(recent, "Recent: ", recentList.map((x) => h("span", { class: "dc-r", dataset: { c: x.won ? "win" : "lose" } }, two(x.roll))));
        showButton();
        showStatus();
        if (r.multiplierBp >= 10 * BP) refreshLobby();
        resolve({ net, won: r.payout + bonus > stake });
      });
    });
  }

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

  shared.dice = { refresh: load };
  const unwatch = watchTheme();
  drawControls();
  void load();
  return {
    el,
    close() {
      closed = true;
      clearTimeout(autoTimer);
      clearTimeout(revealTimer);
      unwatch();
      shared.dice = null;
    },
  };
}

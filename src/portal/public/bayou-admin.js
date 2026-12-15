// The Control Panel's Bayou Big Wheel section (Casino tab). Every change goes through
// /api/admin/casino/bayou/settings, which checks the admin role, saves all or nothing,
// and records each change in the casino's event log and the admin history.

import { h } from "./lib.js";

const PRIZES = [
  ["bayouFreeCrawfish", "Crawfish"], ["bayouFreeCatfish", "Catfish"], ["bayouFreeGator", "Gator"], ["bayouFreeFleur", "Fleur-de-lis"],
  ["bayouFreeBanjo", "Banjo"], ["bayouFreeMoon", "Lucky Moon"], ["bayouFreeBelle", "Polfwack Belle (× bonus wheel)"],
];
const KEYS = ["bayouEnabled", "bayouMinBet", "bayouMaxBet", "bayouMaxPayout", "bayouSpinMs", "bayouFreeSpin", "bayouFreeHours", "bayouPopup", ...PRIZES.map(([k]) => k)];
const NAMES = { crawfish: "Crawfish", catfish: "Catfish", gator: "Gator", fleur: "Fleur-de-lis", banjo: "Banjo", moon: "Lucky Moon", belle: "Polfwack Belle" };
const SEGMENTS = { crawfish: 23, catfish: 15, gator: 7, fleur: 4, banjo: 2, moon: 1, belle: 1 };
const PRIZE_KEY = Object.fromEntries(Object.keys(SEGMENTS).map((sym, i) => [sym, PRIZES[i][0]]));

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function bayouAdminSection({ load, act }) {
  const k = await load("/api/admin/casino/bayou");
  if (!k) return null;
  const s = k.settings;
  const n = (v) => Number(v).toLocaleString();
  const pct = (x) => `${(x * 100).toFixed(2)} %`;
  const x = (bp) => `${Number((bp / 10_000).toFixed(4))}×`;
  const inputs = {};
  const box = (key, label, { width = 90 } = {}) => {
    const limit = k.limits[key];
    const input = h("input", { type: "number", min: limit.min, max: limit.max, step: 1, value: s[key], "aria-label": label, style: `width:${width}px` });
    inputs[key] = () => Math.round(Number(input.value));
    return input;
  };
  const check = (key, label) => {
    const input = h("input", { type: "checkbox", checked: s[key] === 1, "aria-label": label });
    inputs[key] = () => (input.checked ? 1 : 0);
    return h("label", { class: "cp-setting" }, input, ` ${label}`);
  };
  const saveAll = () => act("/api/admin/casino/bayou/settings", Object.fromEntries(KEYS.map((key) => [key, inputs[key]()])), "Bayou Big Wheel settings saved. They apply to the next spin.");
  const defaults = () => act("/api/admin/casino/bayou/settings", Object.fromEntries(KEYS.map((key) => [key, null])), "Bayou Big Wheel is back to the default settings.");
  const off = (key) => (s[key] === 0 ? " (off)" : "");

  // What a daily free spin costs the house on average, from the prizes and the bonus wheel.
  const bonusMean = k.bonusWheel.reduce((a, b) => a + b, 0) / k.bonusWheel.length / 10_000;
  const perSpin = Object.entries(SEGMENTS).reduce((sum, [sym, count]) => {
    const prize = s[PRIZE_KEY[sym]];
    return sum + (count / 54) * (sym === "belle" ? prize * bonusMean : prize);
  }, 0) * (1 + 3 / 54);

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus)),
    h("td", {}, n(r.wagered - r.paid - r.bonus)),
    h("td", { title: "1 − (paid + bonuses) ÷ wagered. Swings a lot over few bets." }, r.bets && r.wagered ? pct(r.edge) : "—"));
  const freeRow = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.paid)), h("td", {}, r.bets ? n(Math.round(r.paid / r.bets)) : "—"));

  return h("fieldset", { class: "group" }, h("legend", {}, "Bayou Big Wheel"),
    h("div", { class: "im-row cp-left" },
      check("bayouEnabled", "Bayou Big Wheel is open"),
      h("span", { class: s.bayouEnabled ? "muted" : "bad" }, s.bayouEnabled ? "Players can play." : "Closed: bets and free spins are refused and logged.")),
    h("div", { class: "im-row muted" }, `House edge: ${(k.houseEdgeBp / 100).toFixed(2)} %, the casino-wide one (set under Rules). The multipliers and the bonus wheel rescale so every symbol returns 100 % minus this, Free Spin re-spins included.`),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Min bet: ", box("bayouMinBet", "Min bet"), ` chips${off("bayouMinBet")}`),
      h("label", { class: "cp-setting" }, "Max bet: ", box("bayouMaxBet", "Max bet"), ` chips${off("bayouMaxBet")}`),
      h("span", { class: "muted" }, "All the chips on one spin together.")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Max payout per bet, bonuses included: ", box("bayouMaxPayout", "Bayou max payout", { width: 110 }), ` chips${off("bayouMaxPayout")}`),
      h("span", { class: "muted" }, k.casinoMaxPayout ? `The casino-wide cap (${n(k.casinoMaxPayout)}) also applies; the lower one wins. Never applies to the daily free spin.` : "The casino-wide cap is off too. Neither applies to the daily free spin.")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Spin animation: ", box("bayouSpinMs", "Spin time in milliseconds", { width: 70 }), " ms")),
    h("div", { class: "im-row cp-left" },
      check("bayouFreeSpin", "Daily free spin"),
      h("label", { class: "cp-setting" }, "one every ", box("bayouFreeHours", "Hours between free spins", { width: 50 }), " hours"),
      check("bayouPopup", "Lobby pop-up ad while one is waiting")),
    h("div", { class: "im-row cp-left" }, "Free spin prizes (chips): ",
      PRIZES.map(([key, label]) => h("label", { class: "cp-setting" }, `${label} `, box(key, `${label} prize`, { width: 80 })))),
    h("div", { class: "im-row muted" }, `On average a free spin pays about ${n(Math.round(perSpin))} chips, most of it from the 1-in-54 Belle (its prize × the bonus wheel, ${x(Math.min(...k.bonusWheel))} to ${x(Math.max(...k.bonusWheel))}). A new season gives everyone their free spin back.`),
    h("div", { class: "im-row cp-left" },
      h("button", { class: "btn primary", type: "button", onclick: saveAll }, "Save Bayou Big Wheel settings"),
      h("button", { class: "btn", type: "button", onclick: defaults }, "Defaults")),
    h("div", { class: "muted" },
      "Defaults: open, no bet limits, no max payout, a 6 second spin, a free spin every 24 hours with the pop-up on, prizes 250 / 500 / 1,000 / 2,500 / 5,000 / 10,000 / 10,000 × bonus wheel. ",
      "Changes are saved together (all or nothing) and each one is in the admin history and the casino's event log."),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Symbol", "Segments", "Pays", "Return"].map((t) => h("th", {}, t))),
      Object.keys(SEGMENTS).map((sym) => h("tr", {}, h("td", {}, NAMES[sym]), h("td", {}, `${SEGMENTS[sym]} of 54`),
        h("td", {}, sym === "belle" ? `bonus wheel: ${k.bonusWheel.map(x).join(", ")}` : x(k.multipliers[sym])), h("td", {}, pct(k.returns[sym]))))),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Wheel takings", "Bets", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", k.takings.day.wheel), takings("7 days", k.takings.week.wheel), k.takings.season ? takings(k.takings.season.name, k.takings.season.wheel) : null, takings("All time", k.takings.all.wheel)),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Daily free spins", "Spins", "Paid out", "Average"].map((t) => h("th", {}, t))),
      freeRow("24 hours", k.takings.day.free), freeRow("7 days", k.takings.week.free), k.takings.season ? freeRow(k.takings.season.name, k.takings.season.free) : null, freeRow("All time", k.takings.all.free)));
}

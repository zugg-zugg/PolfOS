// The Control Panel's Keno section (Casino tab). Every change goes through
// /api/admin/casino/keno/settings, which checks the admin role, saves all or
// nothing, and records each change in the casino's event log and the admin history.

import { h } from "./lib.js";

const RISKS = [["kenoRiskClassic", "Classic"], ["kenoRiskLow", "Low"], ["kenoRiskMedium", "Medium"], ["kenoRiskHigh", "High"]];
const KEYS = [
  "kenoEnabled", "kenoHouseEdgeBp", ...RISKS.map(([k]) => k), "kenoMinPicks", "kenoMaxPicks", "kenoMinBet", "kenoMaxBet",
  "kenoMaxPayout", "kenoAutoBet", "kenoMaxAutoBets", "kenoDrawMs", "kenoInstantBet",
];

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function kenoAdminSection({ load, act }) {
  const k = await load("/api/admin/casino/keno");
  if (!k) return null;
  const s = k.settings;
  const n = (v) => Number(v).toLocaleString();
  const pct = (x) => `${(x * 100).toFixed(2)} %`;
  const inputs = {};
  /** A number box; `scale` 100 shows basis points as a percentage. */
  const box = (key, label, { scale = 1, width = 90 } = {}) => {
    const limit = k.limits[key];
    const input = h("input", { type: "number", min: limit.min / scale, max: limit.max / scale, step: scale === 100 ? 0.01 : 1, value: s[key] / scale, "aria-label": label, style: `width:${width}px` });
    inputs[key] = () => Math.round(Number(input.value) * scale);
    return input;
  };
  const check = (key, label) => {
    const input = h("input", { type: "checkbox", checked: s[key] === 1, "aria-label": label });
    inputs[key] = () => (input.checked ? 1 : 0);
    return h("label", { class: "cp-setting" }, input, ` ${label}`);
  };
  const saveAll = () => act("/api/admin/casino/keno/settings", Object.fromEntries(KEYS.map((key) => [key, inputs[key]()])), "Keno settings saved. They apply to the next bet.");
  const defaults = () => act("/api/admin/casino/keno/settings", Object.fromEntries(KEYS.map((key) => [key, null])), "Keno is back to the default settings.");
  const off = (key) => (s[key] === 0 ? " (off)" : "");

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus)),
    h("td", {}, n(r.wagered - r.paid - r.bonus)),
    h("td", { title: "1 − (paid + bonuses) ÷ wagered. Swings a lot over few bets." }, r.bets ? pct(r.edge) : "—"));
  const top = (bp) => `${n(Math.round(bp / 10_000 * 100) / 100)}×`;

  return h("fieldset", { class: "group" }, h("legend", {}, "Keno"),
    h("div", { class: "im-row cp-left" },
      check("kenoEnabled", "Keno is open"),
      h("span", { class: s.kenoEnabled ? "muted" : "bad" }, s.kenoEnabled ? "Players can play." : "Closed: bets are refused and logged.")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "House edge: ", box("kenoHouseEdgeBp", "Keno house edge", { scale: 100, width: 70 }), " %"),
      h("span", { class: "muted" }, "Every table rescales so it returns 100 % minus this, at every risk level.")),
    h("div", { class: "im-row cp-left" }, "Risk levels offered: ", RISKS.map(([key, label]) => check(key, label))),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Picks: from ", box("kenoMinPicks", "Fewest picks", { width: 50 }), " to ", box("kenoMaxPicks", "Most picks", { width: 50 }), " numbers")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Min bet: ", box("kenoMinBet", "Min bet"), ` chips${off("kenoMinBet")}`),
      h("label", { class: "cp-setting" }, "Max bet: ", box("kenoMaxBet", "Max bet"), ` chips${off("kenoMaxBet")}`)),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Max payout per bet, bonuses included: ", box("kenoMaxPayout", "Keno max payout", { width: 110 }), ` chips${off("kenoMaxPayout")}`),
      h("span", { class: "muted" }, k.casinoMaxPayout ? `The casino-wide cap (${n(k.casinoMaxPayout)}) also applies; the lower one wins.` : "The casino-wide cap is off too.")),
    h("div", { class: "im-row cp-left" },
      check("kenoAutoBet", "Auto-bet allowed"),
      h("label", { class: "cp-setting" }, "Most bets per auto run: ", box("kenoMaxAutoBets", "Most auto-bets per run"), s.kenoMaxAutoBets ? "" : " (no limit)")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Draw animation: ", box("kenoDrawMs", "Draw time in milliseconds", { width: 70 }), " ms for all 10 balls"),
      check("kenoInstantBet", "Players may pick Instant bet")),
    h("div", { class: "im-row cp-left" },
      h("button", { class: "btn primary", type: "button", onclick: saveAll }, "Save Keno settings"),
      h("button", { class: "btn", type: "button", onclick: defaults }, "Defaults")),
    h("div", { class: "muted" },
      "Defaults: open, 1 % edge, all four risks, 1-10 picks, no bet limits, no max payout, auto-bet on with no run limit, a 1.5 second draw, Instant bet allowed. ",
      "Changes are saved together (all or nothing) and each one is in the admin history and the casino's event log."),
    h("table", { class: "cp-table" },
      h("tr", {}, h("th", {}, "Top prize"), Array.from({ length: 10 }, (_, i) => h("th", {}, `${i + 1} pick${i ? "s" : ""}`))),
      Object.entries(k.tops).map(([risk, tops]) => h("tr", {}, h("td", {}, risk[0].toUpperCase() + risk.slice(1)), tops.map((bp) => h("td", {}, top(bp)))))),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Keno takings", "Bets", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", k.takings.day), takings("7 days", k.takings.week), k.takings.season ? takings(k.takings.season.name, k.takings.season) : null, takings("All time", k.takings.all)));
}

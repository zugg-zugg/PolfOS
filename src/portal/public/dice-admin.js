// The Control Panel's Dice section (Casino tab). Every change goes through
// /api/admin/casino/dice/settings, which checks the admin role, saves all or
// nothing, and records each change in the casino's event log and the admin history.

import { h } from "./lib.js";

const KEYS = [
  "diceEnabled", "diceMinChance", "diceMaxChance", "diceMinBet", "diceMaxBet",
  "diceMaxPayout", "diceAutoBet", "diceMaxAutoBets", "diceRollMs", "diceInstantBet",
];

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function diceAdminSection({ load, act }) {
  const d = await load("/api/admin/casino/dice");
  if (!d) return null;
  const s = d.settings;
  const n = (v) => Number(v).toLocaleString();
  const pct = (x) => `${(x * 100).toFixed(2)} %`;
  const inputs = {};
  /** A number box; `scale` 100 shows hundredths (of a percent) as a percentage. */
  const box = (key, label, { scale = 1, width = 90 } = {}) => {
    const limit = d.limits[key];
    const input = h("input", { type: "number", min: limit.min / scale, max: limit.max / scale, step: scale === 100 ? 0.01 : 1, value: s[key] / scale, "aria-label": label, style: `width:${width}px` });
    inputs[key] = () => Math.round(Number(input.value) * scale);
    return input;
  };
  const check = (key, label) => {
    const input = h("input", { type: "checkbox", checked: s[key] === 1, "aria-label": label });
    inputs[key] = () => (input.checked ? 1 : 0);
    return h("label", { class: "cp-setting" }, input, ` ${label}`);
  };
  const saveAll = () => act("/api/admin/casino/dice/settings", Object.fromEntries(KEYS.map((key) => [key, inputs[key]()])), "Dice settings saved. They apply to the next bet.");
  const defaults = () => act("/api/admin/casino/dice/settings", Object.fromEntries(KEYS.map((key) => [key, null])), "Dice is back to the default settings.");
  const off = (key) => (s[key] === 0 ? " (off)" : "");

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus)),
    h("td", {}, n(r.wagered - r.paid - r.bonus)),
    h("td", { title: "1 − (paid + bonuses) ÷ wagered. Swings a lot over few bets." }, r.bets ? pct(r.edge) : "—"));
  const top = (bp) => `${n(Math.round(bp / 10_000 * 100) / 100)}×`;

  return h("fieldset", { class: "group" }, h("legend", {}, "Dice"),
    h("div", { class: "im-row cp-left" },
      check("diceEnabled", "Dice is open"),
      h("span", { class: s.diceEnabled ? "muted" : "bad" }, s.diceEnabled ? "Players can play." : "Closed: bets are refused and logged.")),
    h("div", { class: "im-row muted" },
      `House edge: ${(d.houseEdgeBp / 100).toFixed(2)} %, the casino-wide one (set under Rules). Multiplier = (100 % − edge) ÷ win chance. A win must pay at least 1.01×, so at this edge players can pick up to ${(d.maxChance / 100).toFixed(2)} %. The top payout is ${top(d.topMultiplierBp)}.`),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Win chance: from ", box("diceMinChance", "Lowest win chance", { scale: 100, width: 70 }), " % to ", box("diceMaxChance", "Highest win chance", { scale: 100, width: 70 }), " %")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Min bet: ", box("diceMinBet", "Min bet"), ` chips${off("diceMinBet")}`),
      h("label", { class: "cp-setting" }, "Max bet: ", box("diceMaxBet", "Max bet"), ` chips${off("diceMaxBet")}`)),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Max payout per bet, bonuses included: ", box("diceMaxPayout", "Dice max payout", { width: 110 }), ` chips${off("diceMaxPayout")}`),
      h("span", { class: "muted" }, d.casinoMaxPayout ? `The casino-wide cap (${n(d.casinoMaxPayout)}) also applies; the lower one wins.` : "The casino-wide cap is off too.")),
    h("div", { class: "im-row cp-left" },
      check("diceAutoBet", "Auto-bet allowed"),
      h("label", { class: "cp-setting" }, "Most bets per auto run: ", box("diceMaxAutoBets", "Most auto-bets per run"), s.diceMaxAutoBets ? "" : " (no limit)")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Roll animation: ", box("diceRollMs", "Roll time in milliseconds", { width: 70 }), " ms"),
      check("diceInstantBet", "Players may pick Instant bet")),
    h("div", { class: "im-row cp-left" },
      h("button", { class: "btn primary", type: "button", onclick: saveAll }, "Save Dice settings"),
      h("button", { class: "btn", type: "button", onclick: defaults }, "Defaults")),
    h("div", { class: "muted" },
      "Defaults: open, win chance 0.01 % to 98 %, no bet limits, no max payout, auto-bet on with no run limit, a half-second roll, Instant bet allowed. ",
      "Changes are saved together (all or nothing) and each one is in the admin history and the casino's event log."),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Dice takings", "Bets", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", d.takings.day), takings("7 days", d.takings.week), d.takings.season ? takings(d.takings.season.name, d.takings.season) : null, takings("All time", d.takings.all)));
}

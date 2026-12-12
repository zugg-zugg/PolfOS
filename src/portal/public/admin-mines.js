// The Control Panel's Mines section, on the Casino tab. Admins only: the portal checks the
// role on every request. Each change is in the admin history and the casino's event log.

import { h } from "./lib.js";

const n = (v) => Number(v).toLocaleString();
const pct = (x) => `${(x * 100).toFixed(2)} %`;
const mult = (bp) => `${(bp / 10_000).toFixed(2)}×`;
const OUTCOMES = { cashout: "Cashed out", cleared: "Cleared the board", capped: "Hit a cap", bust: "Hit a mine", stale: "Stale: cashed out", void: "Bet returned (no tile turned)", admin: "Closed by an admin or a season end" };

/** `m` is GET /api/admin/casino/mines; `act(path, payload, done)` runs a change and redraws the tab. */
export function minesSection(m, act) {
  const save = (payload, done = "Saved. It applies straight away.") => act("/api/admin/casino/mines/settings", payload, done);

  /** A number setting with Save and Default. `scale` 100 shows basis points as a percentage. */
  const field = (key, label, unit, note, scale = 1) => {
    const input = h("input", { type: "number", min: 0, step: scale === 100 ? 0.01 : 1, value: m.settings[key] / scale, "aria-label": label });
    return h("div", {},
      h("div", { class: "im-row cp-left" },
        h("label", { class: "cp-setting" }, `${label}: `, input, unit ? ` ${unit}` : ""),
        h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: Math.round(Number(input.value) * scale) }) }, "Save"),
        h("button", { class: "btn", type: "button", onclick: () => save({ [key]: null }, "Back to the default.") }, `Default (${n(m.defaults[key] / scale)})`)),
      note ? h("div", { class: "muted" }, note) : null);
  };
  /** An on/off setting. */
  const toggle = (key, label, on, off) => h("div", { class: "im-row cp-left" },
    h("span", { class: "cp-setting" }, `${label}: `, h("b", {}, m.settings[key] ? on : off)),
    h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: m.settings[key] ? 0 : 1 }) }, m.settings[key] ? `Switch off` : `Switch on`));

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus ?? 0)),
    h("td", {}, n(r.wagered - r.paid - (r.bonus ?? 0))), h("td", { title: "1 − paid ÷ wagered. Swings a lot over few rounds." }, pct(r.edge)));

  return h("fieldset", { class: "group" }, h("legend", {}, "Mines"),
    toggle("enabled", "Game", "Open", "Closed (open rounds can still be finished)"),
    toggle("autoBet", "Auto-bet", "Allowed", "Off"),
    field("houseEdgeBp", "House edge", "%", "Every multiplier is the fair one times (1 − edge). A round keeps the edge it started with.", 100),
    field("minMines", "Fewest mines a player may pick", "", null),
    field("maxMines", "Most mines a player may pick", "", null),
    field("defaultMines", "Mines picked when the window opens", "", null),
    field("minBet", "Min bet (0 = off)", "chips", null),
    field("maxBet", "Max bet (0 = off)", "chips", null),
    field("maxPayout", "Max payout per round (0 = off)", "chips", "When a round reaches it, it is cashed out for the player at this amount."),
    field("maxMultiplier", "Max multiplier (0 = off)", "×", "Same: reaching it cashes the round out at this multiplier."),
    field("staleMinutes", "Stale round timeout (0 = never)", "minutes",
      "A round with no clicks for this long is settled: cashed out at the multiplier reached, or the bet returned if no tile was turned."),
    field("maxAutoRounds", "Most rounds in one auto-bet run", "", null),
    field("actionsPerSecond", "Clicks per player per second", "", "Starts, tiles and cash-outs past this are refused (and logged)."),

    h("h4", {}, "Takings"),
    h("table", { class: "cp-table" }, h("tr", {}, ["Period", "Rounds", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", m.takings.day), takings("7 days", m.takings.week), takings("This season", m.takings.season), takings("All time", m.takings.all)),
    m.outcomes.length ? h("div", { class: "muted" }, "How rounds ended: ", m.outcomes.map((o) => `${OUTCOMES[o.status] ?? o.status} ${n(o.rounds)}`).join(" · ")) : null,

    h("h4", {}, `Open rounds (${m.open.length})${m.open.length ? ` · ${n(m.atRisk)} chips in play` : ""}`),
    m.open.length === 0 ? h("p", { class: "muted" }, "None right now.") : h("table", { class: "cp-table" },
      h("tr", {}, ["Player", "Bet", "Mines", "Safe", "Now", "Pays now", "Last click", "Settles at", ""].map((t) => h("th", {}, t))),
      m.open.map((r) => h("tr", {},
        h("td", {}, r.name, r.auto ? " (auto)" : ""), h("td", {}, n(r.amount)), h("td", {}, String(r.mines)), h("td", {}, String(r.revealed.length)),
        h("td", {}, mult(r.multiplierBp)), h("td", {}, n(r.revealed.length ? r.payout : r.amount)),
        h("td", {}, new Date(r.updatedAt).toLocaleTimeString()), h("td", {}, r.staleAt ? new Date(r.staleAt).toLocaleTimeString() : "never"),
        h("td", {}, h("button", { class: "btn", type: "button", title: "Settles it by the stale rule",
          onclick: () => act("/api/admin/casino/mines/close", { roundId: r.id }, "Closed. Paid what it had reached, or returned the bet.") }, "Close"))))),
  );
}

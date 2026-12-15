// The Control Panel's Blackjack section, on the Casino tab. Admins only: the portal checks the
// role on every request. Each change is in the admin history and the casino's event log.

import { h } from "./lib.js";

const n = (v) => Number(v).toLocaleString();
const pct = (x) => `${(x * 100).toFixed(2)} %`;
const OUTCOMES = { done: "Played to the end", stale: "Stale: played out", admin: "Closed by an admin or a season end" };

/** `b` is GET /api/admin/casino/blackjack; `act(path, payload, done)` runs a change and redraws the tab. */
export function blackjackSection(b, act) {
  const save = (payload, done = "Saved. It applies straight away.") => act("/api/admin/casino/blackjack/settings", payload, done);

  /** A number setting with Save and Default. */
  const field = (key, label, unit, note) => {
    const input = h("input", { type: "number", min: 0, step: 1, value: b.settings[key], "aria-label": label });
    return h("div", {},
      h("div", { class: "im-row cp-left" },
        h("label", { class: "cp-setting" }, `${label}: `, input, unit ? ` ${unit}` : ""),
        h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: Math.round(Number(input.value)) }) }, "Save"),
        h("button", { class: "btn", type: "button", onclick: () => save({ [key]: null }, "Back to the default.") }, `Default (${n(b.defaults[key])})`)),
      note ? h("div", { class: "muted" }, note) : null);
  };
  /** An on/off setting. */
  const toggle = (key, label, on, off) => h("div", { class: "im-row cp-left" },
    h("span", { class: "cp-setting" }, `${label}: `, h("b", {}, b.settings[key] ? on : off)),
    h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: b.settings[key] ? 0 : 1 }) }, b.settings[key] ? `Switch off` : `Switch on`));

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus ?? 0)),
    h("td", {}, n(r.wagered - r.paid - (r.bonus ?? 0))), h("td", { title: "1 − paid ÷ wagered. Swings a lot over few rounds." }, pct(r.edge)));

  return h("fieldset", { class: "group" }, h("legend", {}, "Blackjack"),
    h("div", { class: "muted" }, "Blackjack doesn't use the casino-wide house edge. Its edge comes from its rules: about 0.5 % with perfect play."),
    toggle("enabled", "Game", "Open", "Closed (open rounds can still be finished)"),
    field("minBet", "Min bet (0 = off)", "chips", null),
    field("maxBet", "Max bet (0 = off)", "chips", "Checks the opening bet only. Doubles, splits and insurance can go past it."),
    field("maxPayout", "Max payout per round (0 = off)", "chips", "Caps what a round pays in total. Locked when a round starts."),
    field("staleMinutes", "Stale round timeout (0 = never)", "minutes",
      "A round with no clicks for this long is played out: insurance declined, every hand stands, the dealer plays."),
    field("actionsPerSecond", "Clicks per player per second", "", "Deals and clicks past this are refused (and logged)."),

    h("h4", {}, "Takings"),
    h("table", { class: "cp-table" }, h("tr", {}, ["Period", "Rounds", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", b.takings.day), takings("7 days", b.takings.week), takings("This season", b.takings.season), takings("All time", b.takings.all)),
    b.outcomes.length ? h("div", { class: "muted" }, "How rounds ended: ", b.outcomes.map((o) => `${OUTCOMES[o.status] ?? o.status} ${n(o.rounds)}`).join(" · ")) : null,

    h("h4", {}, `Open rounds (${b.open.length})${b.open.length ? ` · ${n(b.atRisk)} chips in play` : ""}`),
    b.open.length === 0 ? h("p", { class: "muted" }, "None right now.") : h("table", { class: "cp-table" },
      h("tr", {}, ["Player", "Staked", "Hands", "Phase", "Last click", "Settles at", ""].map((t) => h("th", {}, t))),
      b.open.map((r) => h("tr", {},
        h("td", {}, r.name), h("td", {}, n(r.staked)), h("td", {}, String(r.hands.length)), h("td", {}, r.phase),
        h("td", {}, new Date(r.updatedAt).toLocaleTimeString()), h("td", {}, r.staleAt ? new Date(r.staleAt).toLocaleTimeString() : "never"),
        h("td", {}, h("button", { class: "btn", type: "button", title: "Plays it out by the stale rule",
          onclick: () => act("/api/admin/casino/blackjack/close", { roundId: r.id }, "Closed. The hands stood and the dealer played.") }, "Close"))))),
  );
}

// The Control Panel's Hilo section, on the Casino tab. Admins only: the portal checks the
// role on every request. Each change is in the admin history and the casino's event log.

import { h } from "./lib.js";

const n = (v) => Number(v).toLocaleString();
const pct = (x) => `${(x * 100).toFixed(2)} %`;
const mult = (bp) => `${(bp / 10_000).toFixed(2)}×`;
const OUTCOMES = {
  cashout: "Cashed out", capped: "Hit a cap", bust: "Wrong guess", stale: "Stale: settled for them",
  void: "Bet returned (no card played)", admin: "Closed by an admin or a season end",
};

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function hiloAdminSection({ load, act }) {
  const m = await load("/api/admin/casino/hilo");
  if (!m) return null;
  const save = (payload, done = "Saved. It applies to new rounds straight away.") => act("/api/admin/casino/hilo/settings", payload, done);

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
    h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: m.settings[key] ? 0 : 1 }) }, m.settings[key] ? "Switch off" : "Switch on"));

  const takings = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus ?? 0)),
    h("td", {}, n(r.wagered - r.paid - (r.bonus ?? 0))), h("td", { title: "1 − paid ÷ wagered. Swings a lot over few rounds." }, pct(r.edge)));
  const shots = (label, r) => h("tr", {}, h("td", {}, label), h("td", {}, n(r.rounds)), h("td", {}, n(r.hits)), h("td", {}, n(r.staked)), h("td", {}, n(r.paid)),
    h("td", {}, n(r.staked - r.paid)), h("td", { title: "1 − bonuses paid ÷ stakes. Long calls are rare and big, so this swings a lot." }, pct(r.edge)));

  return h("fieldset", { class: "group" }, h("legend", {}, "Hilo"),
    toggle("enabled", "Game", "Open", "Closed (open rounds can still be finished)"),
    field("minBet", "Min bet (0 = off)", "chips", null),
    field("maxBet", "Max bet (0 = off)", "chips", null),
    field("maxPayout", "Max payout per round, called-shot bonus included (0 = off)", "chips", "When a round reaches it, it is cashed out for the player at this amount. Each round keeps the caps it started with."),
    field("maxMultiplier", "Max multiplier on the main bet (0 = off)", "×", "Reaching it cashes the round out at this multiplier (once any called shot is decided). Locked when a round starts, like the house edge."),
    field("maxSkips", "Most skips in one round (0 = no limit)", "cards", null),
    field("staleMinutes", "Stale round timeout (0 = never)", "minutes",
      "A round with no clicks for this long is settled: cashed out at the multiplier reached, or the bet returned if no card was played. A called shot not yet hit is lost, with the bet."),
    field("actionsPerSecond", "Clicks per player per second", "", "Starts, guesses, skips and cash-outs past this are refused (and logged)."),

    h("h4", {}, "Call your shot"),
    toggle("shotEnabled", "Calling a shot", "Allowed", "Off"),
    field("shotCostBp", "Side stake, as a share of the bet", "%", "Locked on each round when it starts. The bonus table doesn't depend on it: it pays per chip staked.", 100),
    field("shotMinMark", "Shortest call", "right guesses", null),
    field("shotMaxMark", "Longest call", "right guesses", "Up to 50. Long calls pay a lot (a call of 20 is about 316× the stake) and are hit very rarely."),
    h("div", { class: "muted" },
      `The table at today's ${(m.houseEdgeBp / 100).toFixed(2)} % edge. It is worked out from the best possible play, so no way of playing returns more than ${pct(1 - m.houseEdgeBp / 10_000)}. Skips are off until the mark is hit, so the player can't wait for an easy card. Locked on each round when it starts.`),
    h("table", { class: "cp-table" },
      h("tr", {}, ["Call", "Pays (× stake)", "Chance with perfect play"].map((t) => h("th", {}, t))),
      m.shotTable.map((r) => h("tr", {}, h("td", {}, String(r.mark)), h("td", {}, mult(r.multiplierBp)), h("td", {}, pct(r.chance))))),

    h("h4", {}, "Takings (bet plus side stake)"),
    h("table", { class: "cp-table" }, h("tr", {}, ["Period", "Rounds", "Wagered", "Paid", "Bonuses", "House won", "Real edge"].map((t) => h("th", {}, t))),
      takings("24 hours", m.takings.day), takings("7 days", m.takings.week), takings("This season", m.takings.season), takings("All time", m.takings.all)),
    h("h4", {}, "Called shots"),
    h("table", { class: "cp-table" }, h("tr", {}, ["Period", "Called", "Hit", "Staked", "Bonuses paid", "House won", "Real edge"].map((t) => h("th", {}, t))),
      shots("24 hours", m.shots.day), shots("7 days", m.shots.week), shots("This season", m.shots.season), shots("All time", m.shots.all)),
    m.outcomes.length ? h("div", { class: "muted" }, "How rounds ended: ", m.outcomes.map((o) => `${OUTCOMES[o.status] ?? o.status} ${n(o.rounds)}`).join(" · ")) : null,

    h("h4", {}, `Open rounds (${m.open.length})${m.open.length ? ` · ${n(m.atRisk)} chips in play` : ""}`),
    m.open.length === 0 ? h("p", { class: "muted" }, "None right now.") : h("table", { class: "cp-table" },
      h("tr", {}, ["Player", "Bet", "Right", "Skips", "Called shot", "Now", "Pays now", "Last click", "Settles at", ""].map((t) => h("th", {}, t))),
      m.open.map((r) => h("tr", {},
        h("td", {}, r.name), h("td", {}, n(r.amount)), h("td", {}, String(r.guesses)), h("td", {}, String(r.skips)),
        h("td", {}, r.shot ? `${r.shot.progress}/${r.shot.mark}${r.shot.hit ? ` ✔ paid ${n(r.shot.paid)}` : ` (stake ${n(r.shot.stake)})`}` : "—"),
        h("td", {}, mult(r.multiplierBp)), h("td", {}, r.canCashOut ? n(r.payout) : r.shot && !r.shot.hit ? "0 (shot pending)" : n(r.guesses ? r.payout : r.amount)),
        h("td", {}, new Date(r.updatedAt).toLocaleTimeString()), h("td", {}, r.staleAt ? new Date(r.staleAt).toLocaleTimeString() : "never"),
        h("td", {}, h("button", { class: "btn", type: "button", title: "Settles it by the stale rule",
          onclick: () => act("/api/admin/casino/hilo/close", { roundId: r.id }, "Closed by the stale rule: paid what it had reached, returned the bet, or lost with a pending called shot.") }, "Close"))))),
  );
}

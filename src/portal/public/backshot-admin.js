// The Control Panel's Backshot Billiards section (Casino tab). Settings go through
// /api/admin/casino/backshot/settings and calling a match off through
// /api/admin/casino/backshot/void; both check the admin role, and every change is
// in the admin history and the casino's event log. So are chip-dumping flags.

import { h } from "./lib.js";

const KEYS = ["backshotEnabled", "backshotFlagChips", "backshotXpBp"];

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function backshotAdminSection({ load, act }) {
  const b = await load("/api/admin/casino/backshot");
  if (!b) return null;
  const s = b.settings;
  const n = (v) => Number(v).toLocaleString();
  const inputs = {};
  const box = (key, label, { scale = 1, width = 90 } = {}) => {
    const limit = b.limits[key];
    const input = h("input", { type: "number", min: limit.min / scale, max: limit.max / scale, step: scale === 100 ? 0.01 : 1, value: s[key] / scale, "aria-label": label, style: `width:${width}px` });
    inputs[key] = () => Math.round(Number(input.value) * scale);
    return input;
  };
  const check = (key, label) => {
    const input = h("input", { type: "checkbox", checked: s[key] === 1, "aria-label": label });
    inputs[key] = () => (input.checked ? 1 : 0);
    return h("label", { class: "cp-setting" }, input, ` ${label}`);
  };
  const saveAll = () => act("/api/admin/casino/backshot/settings", Object.fromEntries(KEYS.map((key) => [key, inputs[key]()])), "Backshot Billiards settings saved.");
  const defaults = () => act("/api/admin/casino/backshot/settings", Object.fromEntries(KEYS.map((key) => [key, b.defaults[key]])), "Backshot Billiards is back to the default settings.");
  const callOff = (m) => {
    if (!confirm(`Call off ${m.players[0]?.name ?? "?"} vs ${m.players[1]?.name ?? "(nobody yet)"}? Everyone's chips go back${m.status === "playing" ? " and it counts as a draw" : ""}.`)) return;
    void act("/api/admin/casino/backshot/void", { id: m.id }, "Match called off. Chips went back.");
  };
  const wager = (m) => (m.amount === 0 ? "Friendly" : m.wager === "ball" ? `${n(m.amount)} a ball` : `${n(m.amount)} winner takes all`);
  const rows = [...b.live, ...b.tables];

  return h("fieldset", { class: "group" }, h("legend", {}, "Backshot Billiards"),
    h("div", { class: "im-row cp-left" },
      check("backshotEnabled", "Backshot Billiards is open"),
      h("span", { class: s.backshotEnabled ? "muted" : "bad" }, s.backshotEnabled ? "Players can open and join tables." : "Closed: no new tables or joins. Matches already on play out.")),
    h("div", { class: "im-row muted" }, "Player vs player: the house takes nothing and pays no VIP or punch card bonuses. Ratings and pool stats never reset."),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Flag possible chip dumping at ", box("backshotFlagChips", "Chip dumping flag amount", { width: 110 }), " chips"),
      h("span", { class: "muted" }, s.backshotFlagChips ? "won from the same opponent within 24 hours. Flags go in the admin history." : "(off)")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "XP for a chip match with a winner: ", box("backshotXpBp", "XP percent of chips put up", { scale: 100, width: 70 }), " % of the chips each player put up"),
      h("span", { class: "muted" }, "Friendlies and draws earn none.")),
    h("div", { class: "im-row cp-left" },
      h("button", { class: "btn primary", type: "button", onclick: saveAll }, "Save Backshot settings"),
      h("button", { class: "btn", type: "button", onclick: defaults }, "Defaults")),
    h("div", { class: "muted" }, "Defaults: open, flag at 10,000 chips, XP at 0.25 %. Each change is in the admin history and the casino's event log."),
    rows.length
      ? h("table", { class: "cp-table" },
        h("tr", {}, ["Status", "Players", "Wager", "Shots", ""].map((t) => h("th", {}, t))),
        rows.map((m) => h("tr", {},
          h("td", {}, m.status === "playing" ? "Playing" : "Waiting"),
          h("td", {}, `${m.players[0]?.name ?? "?"} vs ${m.players[1]?.name ?? "(nobody yet)"}`),
          h("td", {}, wager(m)),
          h("td", {}, String(m.shots)),
          h("td", {}, h("button", { class: "btn", type: "button", onclick: () => callOff(m) }, "Call off")))))
      : h("div", { class: "muted" }, "No tables open and no matches being played."));
}

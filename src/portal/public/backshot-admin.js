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
  const wager = (m) => (m.tournamentId ? "Tournament" : m.amount === 0 ? "Friendly" : m.wager === "ball" ? `${n(m.amount)} a ball` : `${n(m.amount)} winner takes all`);
  const award = (m, seat) => {
    const name = m.players[seat]?.name ?? "?";
    if (!confirm(`Send ${name} through? The match ends now, unrated.`)) return;
    void act("/api/admin/casino/backshot/award", { id: m.id, seat }, `${name} goes through.`);
  };
  const actions = (m) => m.tournamentId
    ? [h("button", { class: "btn", type: "button", onclick: () => award(m, 0) }, `${m.players[0]?.name ?? "A"} wins`), " ",
      h("button", { class: "btn", type: "button", onclick: () => award(m, 1) }, `${m.players[1]?.name ?? "B"} wins`)]
    : h("button", { class: "btn", type: "button", onclick: () => callOff(m) }, "Call off");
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
          h("td", {}, actions(m)))))
      : h("div", { class: "muted" }, "No tables open and no matches being played."),
    tournamentSection(b, { act, n }));
}

/** Setting tournaments up, starting them and calling them off. */
function tournamentSection(b, { act, n }) {
  const name = h("input", { type: "text", maxlength: 60, placeholder: "Friday Night 8-Ball", "aria-label": "Tournament name", style: "width:220px" });
  const funding = h("select", { "aria-label": "Who pays the prizes" }, h("option", { value: "house" }, "The house pays the prizes"), h("option", { value: "entry" }, "Players pay an entry fee"));
  const amount = h("input", { type: "number", min: 0, step: 1, value: 10000, "aria-label": "Chips", style: "width:110px" });
  const amountLabel = h("span", {}, "Prize pool:");
  const maxPlayers = h("input", { type: "number", min: 2, max: b.maxPlayers, step: 1, value: 16, "aria-label": "Most players", style: "width:60px" });
  const custom = h("input", { type: "checkbox", "aria-label": "Set my own prize split" });
  const shares = [50, 30, 20, 0].map((v, i) => h("input", { type: "number", min: 0, max: 100, step: 0.01, value: v, disabled: true, "aria-label": `Share for place ${i + 1}, in percent`, style: "width:60px" }));
  funding.addEventListener("change", () => {
    amountLabel.textContent = funding.value === "house" ? "Prize pool:" : "Entry fee:";
  });
  custom.addEventListener("change", () => {
    for (const x of shares) x.disabled = !custom.checked;
  });
  const splitText = b.prizeSplits.map((x) => `${x.minPlayers}${x.maxPlayers ? `–${x.maxPlayers}` : "+"} players: ${x.sharesBp.map((bp) => bp / 100).join("/")} %`).join("; ");

  const create = () => {
    const bp = shares.map((x) => Math.round(Number(x.value) * 100)).filter((x) => x > 0);
    if (custom.checked && bp.reduce((a, c) => a + c, 0) !== 10_000) return alert("The shares have to add up to 100 %.");
    void act("/api/admin/casino/backshot/tournament/create", {
      name: name.value,
      funding: funding.value,
      amount: Math.floor(Number(amount.value) || 0),
      maxPlayers: Math.floor(Number(maxPlayers.value) || 0),
      splitBp: custom.checked ? bp : null,
    }, "Tournament set up. Players can sign up now.");
  };
  const start = (t) => {
    if (!confirm(`Start ${t.name} with ${t.entrants.length} players? Sign-ups close and the bracket is drawn.`)) return;
    void act("/api/admin/casino/backshot/tournament/start", { id: t.id }, `${t.name} has started.`);
  };
  const cancel = (t) => {
    if (!confirm(`Call off ${t.name}? Matches being played end with nobody going through${t.entryFee ? ", and every entry fee goes back" : ""}.`)) return;
    void act("/api/admin/casino/backshot/tournament/cancel", { id: t.id }, `${t.name} is called off.`);
  };
  const on = b.tournaments.filter((t) => t.status === "signup" || t.status === "running");

  return h("fieldset", { class: "group" }, h("legend", {}, "Backshot tournaments"),
    h("div", { class: "im-row cp-left" }, h("label", { class: "cp-setting" }, "Name: ", name), funding),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, amountLabel, " ", amount, " chips"),
      h("label", { class: "cp-setting" }, "Most players: ", maxPlayers)),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, custom, " My own prize split:"),
      shares.map((x, i) => h("label", { class: "cp-setting" }, ` ${["1st", "2nd", "3rd", "4th"][i]} `, x, " %"))),
    h("div", { class: "muted" }, `Without your own split it depends on entrants: ${splitText}. Single elimination, one rack a match, and the semi-final losers play off for 3rd.`),
    h("div", { class: "im-row cp-left" }, h("button", { class: "btn primary", type: "button", onclick: create }, "Set up tournament")),
    on.length
      ? h("table", { class: "cp-table" },
        h("tr", {}, ["Tournament", "Status", "Players", "Prize pool", ""].map((x) => h("th", {}, x))),
        on.map((t) => h("tr", {},
          h("td", {}, t.name),
          h("td", {}, t.status === "signup" ? "Taking sign-ups" : "Being played"),
          h("td", {}, `${t.entrants.length} / ${t.maxPlayers}`),
          h("td", {}, `${n(t.pool)}${t.entryFee ? ` (${n(t.entryFee)} each)` : " (house)"}`),
          h("td", {},
            t.status === "signup" ? h("button", { class: "btn primary", type: "button", disabled: t.entrants.length < 2, onclick: () => start(t) }, "Start") : null, " ",
            h("button", { class: "btn", type: "button", onclick: () => cancel(t) }, "Call off")))))
      : h("div", { class: "muted" }, "No tournaments taking sign-ups or being played."));
}

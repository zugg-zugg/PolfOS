// Backshot Billiards: the Tournaments tab. A list of tournaments, and each one's
// page: prizes, sign-up, the bracket (with Watch and Play on matches being played),
// a check of the draw in Provably Fair, and the rules. Admins set tournaments up
// in the Control Panel; players only sign up here.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";
import { rulesPanel } from "./backshot-rules.js";
import { verifyBackshotDraw } from "./backshot-shared.js";

const num = (n) => Number(n).toLocaleString();
const PLACE = ["1st", "2nd", "3rd", "4th"];
const STATUS = { signup: "Taking sign-ups", running: "Being played", done: "Finished", cancelled: "Called off" };

/** `watch(matchId)` opens a match at the table; `getInfo()` is the table's latest info (for the rules and who's looking). */
export function createTournaments({ os, onSignedOut, watch, getInfo }) {
  let openId = null;
  let busy = false;
  const el = h("div", { class: "bs-tourneys" });

  async function refresh() {
    try {
      if (openId) {
        const t = await api(`/api/casino/backshot/tournament?id=${encodeURIComponent(openId)}`);
        const list = await api("/api/casino/backshot/tournaments");
        fill(el, page(t, list.prizeSplits));
      } else {
        fill(el, listView(await api("/api/casino/backshot/tournaments")));
      }
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else fill(el, h("p", {}, error.message));
    }
  }

  function show(id) {
    openId = id;
    sound.click();
    void refresh();
  }

  function listView({ tournaments }) {
    return [
      h("p", { class: "bs-note" }, "Admins set tournaments up. Sign up, then play your matches when they're ready."),
      tournaments.length
        ? h("table", { class: "bs-list" },
          h("tr", {}, ["Tournament", "Prize pool", "Players", "", ""].map((x) => h("th", {}, x))),
          tournaments.map((t) => h("tr", { class: t.entered ? "me" : "" },
            h("td", {}, h("b", {}, t.name)),
            h("td", {}, `${num(t.pool)} chips${t.entryFee ? ` (${num(t.entryFee)} to enter)` : ""}`),
            h("td", {}, `${t.entrants.length} / ${t.maxPlayers}`),
            h("td", {}, STATUS[t.status]),
            h("td", {}, h("button", { class: "btn23", type: "button", onclick: () => show(t.id) }, t.status === "signup" && !t.entered ? "Sign up…" : "Open")))))
        : h("p", { class: "bs-empty" }, "No tournaments yet. Keep an eye out!"),
    ];
  }

  async function act(path, id, done) {
    if (busy) return;
    busy = true;
    try {
      await api(path, { id });
      sound.coins();
      os.balloon("Backshot Billiards", done);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      sound.error();
      os.balloon("Backshot Billiards", error.message);
    } finally {
      busy = false;
      void refresh();
    }
  }

  function page(t, prizeSplits) {
    const funding = t.funding === "house" ? `The house pays ${num(t.pool)} chips.` : `Entry fee ${num(t.entryFee)} chips. The pool is every fee: ${num(t.pool)} chips so far.`;
    const signup = t.status === "signup"
      ? t.entered
        ? h("button", { class: "btn23", type: "button", onclick: () => act("/api/casino/backshot/tournament/withdraw", t.id, t.entryFee ? "You withdrew. Your entry fee went back." : "You withdrew.") }, "Withdraw")
        : h("button", { class: "go bs-small", type: "button", disabled: t.entrants.length >= t.maxPlayers, onclick: () => {
          if (t.entryFee && !confirm(`Sign up for ${t.name}? The entry fee is ${num(t.entryFee)} chips. You get it back if you withdraw before it starts.`)) return;
          void act("/api/casino/backshot/tournament/signup", t.id, "You're signed up. Good luck!");
        } }, t.entrants.length >= t.maxPlayers ? "Full" : "Sign up")
      : null;
    return [
      h("div", { class: "bs-flex bs-thead" },
        h("button", { class: "btn23", type: "button", onclick: () => show(null) }, "◀ All tournaments"),
        h("h3", {}, t.name), h("span", { class: `bs-tstatus ${t.status}` }, STATUS[t.status])),
      h("div", { class: "bs-tinfo" },
        h("div", {},
          h("p", {}, funding, " ", `${t.entrants.length} of ${t.maxPlayers} players.`),
          t.stillIn ? h("p", { class: "bs-mine" }, "You're still in! When your match is ready it opens at the table.") : null,
          h("div", { class: "bs-flex" }, signup,
            t.serverSeed ? h("button", { class: "btn23", type: "button", onclick: () => verifyBackshotDraw(os, t) }, "Check the draw") : null)),
        prizeTable(t)),
      t.result ? results(t) : null,
      t.bracket ? bracket(t) : entrants(t),
      h("details", { class: "bs-trules" }, h("summary", {}, "Rules"),
        rulesPanel({ ...getInfo(), prizeSplits, showUpMinutes: t.showUpMinutes })),
    ];
  }

  function prizeTable(t) {
    return h("table", { class: "bs-list bs-prizes" },
      h("tr", {}, h("th", {}, "Place"), h("th", {}, "Share"), h("th", {}, "Chips")),
      t.splitBp.map((bp, i) => h("tr", {}, h("td", {}, PLACE[i]), h("td", {}, `${bp / 100} %`), h("td", {}, num(t.result?.prizes[t.result.placings[i]?.userId] ?? t.prizePreview[i])))),
      h("tr", {}, h("td", { colspan: 3 }, h("small", {}, t.customSplit ? "Split set by the admin." : t.status === "signup" ? "The split depends on how many players enter." : "Split by how many players entered."))));
  }

  function results(t) {
    return h("div", { class: "bs-results" },
      t.result.placings.map((p, i) => h("div", { class: `bs-place p${i + 1}` },
        h("b", {}, PLACE[i]), " ", p.name ?? "Player",
        t.result.prizes[p.userId] ? h("small", {}, ` +${num(t.result.prizes[p.userId])} chips`) : null)));
  }

  function entrants(t) {
    return [
      h("h3", {}, "Signed up"),
      t.entrants.length
        ? h("ol", { class: "bs-entrants" }, t.entrants.map((e) => h("li", {}, e.name ?? "Player")))
        : h("p", { class: "bs-empty" }, "Nobody yet. Be the first!"),
      t.status === "signup" ? h("p", { class: "bs-note" }, "The bracket is drawn when an admin starts the tournament.") : null,
    ];
  }

  function roundName(r, rounds) {
    const fromEnd = rounds - 1 - r;
    return fromEnd === 0 ? "Final" : fromEnd === 1 ? "Semi-finals" : fromEnd === 2 ? "Quarter-finals" : `Round ${r + 1}`;
  }

  function bracket(t) {
    const rounds = t.bracket.rounds;
    return h("div", { class: "bs-bracket", role: "list", "aria-label": "Bracket" },
      rounds.map((round, r) => h("div", { class: "bs-round", role: "listitem" },
        h("div", { class: "bs-rname" }, roundName(r, rounds.length)),
        h("div", { class: "bs-rmatches" }, round.map((m) => matchBox(m))),
        r === rounds.length - 1 && t.bracket.third
          ? [h("div", { class: "bs-rname" }, "3rd place"), matchBox(t.bracket.third)]
          : null)));
  }

  function matchBox(m) {
    const line = (p) => p
      ? h("div", { class: `bs-slot${m.winner === p.userId ? " won" : m.winner ? " lost" : ""}` },
        h("small", {}, `${p.seed}`), " ", p.name ?? "Player", m.winner === p.userId ? " ✔" : "")
      : h("div", { class: "bs-slot tbd" }, m.bye ? "bye" : "—");
    const mine = m.players.some((p) => p?.userId === getInfo().stats.userId);
    const foot = m.status === "playing"
      ? h("button", { class: "btn23 bs-small", type: "button", onclick: () => watch(m.matchId) }, mine ? "Play" : m.showBy ? "Waiting for players" : "Watch")
      : m.endReason === "no-show" ? h("small", {}, "No-show") : m.endReason === "admin" && m.winner ? h("small", {}, "Admin's call") : null;
    return h("div", { class: `bs-match${m.status === "playing" ? " live" : ""}${mine ? " mine" : ""}` }, line(m.players[0]), line(m.players[1]), foot);
  }

  return { el, refresh, show };
}

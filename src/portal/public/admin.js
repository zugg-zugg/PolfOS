// The Control Panel: for people with the admin role only. The portal checks the
// role on every request; this window just shows what it may do. Every change is
// recorded on the server with who made it.

import { api, clock, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const POLL_MS = 5_000;
const LEVELS = { 30: "info", 40: "warn", 50: "error", 60: "fatal" };

export function createAdmin({ onSignedOut }) {
  const message = h("div", { class: "cp-message", role: "status" });
  const body = h("div", { class: "cp-body" });
  const tabs = [
    ["now", "Now Playing"],
    ["playlists", "Playlists"],
    ["reports", "Reports"],
    ["logs", "Server Logs"],
    ["settings", "Settings"],
    ["casino", "Casino"],
    ["seasons", "Seasons"],
    ["audit", "Admin History"],
  ];
  const tabButtons = tabs.map(([id, label]) =>
    h("button", { class: "tv-tab", type: "button", role: "tab", dataset: { tab: id }, onclick: () => show(id) }, label));
  const el = h("div", { class: "cp" }, h("div", { class: "tv-tabs", role: "tablist" }, tabButtons), message, body);

  let current = null;
  let timer;
  let closed = false;
  /** On the Now Playing tab: redraws what's on air without touching the search box. */
  let refreshNow = null;
  /** On the Seasons tab: the past season whose standings are shown. */
  let seasonView = null;
  /** The folder last browsed, kept when the playlist view redraws. */
  let browseDir = "";

  const say = (text, bad = false) => {
    message.textContent = text;
    message.classList.toggle("bad", bad);
  };

  /** Runs an admin call, shows what went wrong, and redraws the tab. */
  async function act(path, payload, done) {
    sound.click();
    try {
      const r = await api(path, payload);
      if (done) say(typeof done === "function" ? done(r) : done);
      await (current === "now" && refreshNow ? refreshNow() : render());
      return r;
    } catch (error) {
      if (error.status === 401) onSignedOut();
      say(error.message, true);
      sound.error();
    }
  }

  async function load(path) {
    try {
      return await api(path);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      say(error.message, true);
      return null;
    }
  }

  function show(id) {
    current = id;
    for (const b of tabButtons) b.classList.toggle("active", b.dataset.tab === id);
    say("");
    fill(body, h("p", { class: "muted" }, "Loading…"));
    clearInterval(timer);
    refreshNow = null;
    if (id === "now") timer = setInterval(() => void refreshNow?.(), POLL_MS);
    void render();
  }

  async function render() {
    if (closed) return;
    const view = VIEWS[current];
    const content = await view();
    if (content && !closed) fill(body, content);
  }

  // ---- finding videos, for the queue and playlists ----

  function searchBox(onPick, pickLabel) {
    const input = h("input", { type: "search", placeholder: "Search the library (2+ letters)", "aria-label": "Search the library" });
    const results = h("ul", { class: "cp-list" });
    let pending;
    input.addEventListener("input", () => {
      clearTimeout(pending);
      pending = setTimeout(async () => {
        const r = await load(`/api/admin/search?q=${encodeURIComponent(input.value)}`);
        if (!r) return;
        fill(results,
          r.results.map((v) => h("li", {}, h("span", { class: "cp-grow", title: v.path }, v.title),
            h("button", { class: "btn", type: "button", onclick: () => onPick(v) }, pickLabel))),
          r.total > r.results.length ? h("li", { class: "muted" }, `…and ${r.total - r.results.length} more. Type more to narrow it down.`) : null,
        );
      }, 250);
    });
    return h("div", { class: "cp-search" }, input, results);
  }

  /** What's on air and the queue, redrawn every few seconds. */
  function onAir(o) {
    const p = o.player;
    return [
        h("fieldset", { class: "group" }, h("legend", {}, "On air"),
          h("div", { class: "now-title" }, p.title ?? "Nothing is playing"),
          h("div", { class: "muted" },
            `${o.streamer.online ? `Streamer: ${o.streamer.status}` : "Streamer offline"} · ${o.audience} watching`,
            p.title ? ` · ${clock(p.position)}${p.duration ? ` of ${clock(p.duration)}` : ""}` : "",
            p.playlist ? ` · Playlist: ${p.playlist}` : " · Shuffling the library"),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/player", { action: p.paused ? "resume" : "pause" }) }, p.paused ? "Resume" : "Pause"),
            h("button", { class: "btn", type: "button", disabled: !p.title, onclick: () => act("/api/admin/player", { action: "skip" }, "Skipped.") }, "Skip"),
          ),
        ),
        h("fieldset", { class: "group" }, h("legend", {}, `Up next (${o.queue.length})`),
          o.queue.length === 0 ? h("p", { class: "muted" }, "Nothing queued: a random video plays next.") : h("ol", { class: "cp-list" },
            o.queue.map((q, i) => h("li", {},
              h("span", { class: "cp-grow", title: q.path }, q.title, q.auto ? h("small", { class: "muted" }, " (from the playlist)") : null),
              h("button", { class: "btn", type: "button", disabled: i === 0, title: "Move up", onclick: () => act("/api/admin/queue/move", { id: q.id, index: i - 1 }) }, "▲"),
              h("button", { class: "btn", type: "button", disabled: i === o.queue.length - 1, title: "Move down", onclick: () => act("/api/admin/queue/move", { id: q.id, index: i + 1 }) }, "▼"),
              h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/queue/remove", { id: q.id }) }, "Remove")))),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn", type: "button", disabled: o.queue.length < 2, onclick: () => act("/api/admin/queue/shuffle", {}, "Shuffled.") }, "Shuffle")),
        ),
    ];
  }

  // ---- the tabs ----

  const VIEWS = {
    async now() {
      const live = h("div");
      const o = await load("/api/admin/overview");
      if (!o) return null;
      refreshNow = async () => {
        const next = await load("/api/admin/overview");
        if (next && current === "now") fill(live, onAir(next));
      };
      fill(live, onAir(o));
      return h("div", {}, live,
        o.canSearch
          ? h("fieldset", { class: "group" }, h("legend", {}, "Add to the queue"),
              searchBox((v) => act("/api/admin/queue/add", { path: v.path }, `Queued ${v.title}.`), "Queue"))
          : null,
      );
    },
    async playlists() {
      const list = await load("/api/admin/playlists");
      if (!list) return null;
      const name = h("input", { type: "text", maxlength: 100, placeholder: "New playlist name", "aria-label": "New playlist name" });
      return h("div", {},
        h("fieldset", { class: "group" }, h("legend", {}, "Playlists"),
          h("div", { class: "muted" }, list.active ? `Playing from: ${list.active}` : "Playing: the whole library, shuffled"),
          h("ul", { class: "cp-list" },
            list.playlists.map((p) => h("li", {},
              h("span", { class: "cp-grow" }, p.name, h("small", { class: "muted" }, ` ${p.size} videos${p.folder ? ` · follows ${p.folder}` : ""}`)),
              h("button", { class: "btn", type: "button", onclick: () => openPlaylist(p.name) }, "Open"),
              h("button", { class: "btn", type: "button", disabled: list.active === p.name, onclick: () => act("/api/admin/playlists/load", { name: p.name }, (r) => `Playing ${p.name}: ${r.queued} queued.`) }, "Play")))),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn", type: "button", disabled: !list.active, onclick: () => act("/api/admin/playlists/load", { name: null }, "Back to shuffling the library.") }, "Stop playlist")),
        ),
        h("fieldset", { class: "group" }, h("legend", {}, "New playlist"),
          h("form", { class: "im-row cp-left", onsubmit: (e) => {
            e.preventDefault();
            void act("/api/admin/playlists/create", { name: name.value, paths: [] }, `Made ${name.value}. Open it to add videos.`);
          } }, name, h("button", { class: "btn", type: "submit" }, "Create"))),
      );
    },

    async reports() {
      const [reports, flags] = await Promise.all([load("/api/admin/reports"), load("/api/admin/flags")]);
      if (!reports || !flags) return null;
      const when = (t) => new Date(t).toLocaleString();
      return h("div", {},
        h("fieldset", { class: "group" }, h("legend", {}, `Broken or blocked videos (${flags.length})`),
          flags.length === 0 ? h("p", { class: "muted" }, "None.") : h("ul", { class: "cp-list" },
            flags.map((f) => h("li", {},
              h("span", { class: "cp-grow", title: f.path }, f.title,
                h("small", { class: "muted" }, ` ${f.reason} · ${f.count}× · ${when(f.lastAt)}${f.blocked ? " · blocked" : " · allowed"}`)),
              f.blocked ? h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/flags/unblock", { path: f.path }, "It can play again; the flag is kept.") }, "Allow") : null,
              h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/flags/clear", { path: f.path }, "Flag cleared.") }, "Clear")))),
        ),
        h("fieldset", { class: "group" }, h("legend", {}, "Reports from viewers (latest 200)"),
          reports.length === 0 ? h("p", { class: "muted" }, "None yet.") : h("ul", { class: "cp-list" },
            reports.map((r) => h("li", {},
              h("span", { class: "cp-grow", title: r.path }, r.title,
                h("small", { class: "muted" }, ` ${r.reason} · ${r.name} · ${when(r.at)}${r.skipped ? " · skipped" : " · over their limit"}`))))),
        ),
      );
    },

    async logs() {
      const q = h("input", { type: "search", placeholder: "Filter text", "aria-label": "Filter text" });
      const level = h("select", { "aria-label": "Lowest level" },
        h("option", { value: 30 }, "Info and up"), h("option", { value: 40 }, "Warnings and errors"), h("option", { value: 50 }, "Errors only"));
      const out = h("div", { class: "cp-logs" });
      const refresh = async () => {
        const r = await load(`/api/admin/logs?level=${level.value}&q=${encodeURIComponent(q.value)}`);
        if (!r) return;
        if (!r.enabled) return void fill(out, h("p", { class: "muted" }, "Log files are off. Set LOG_DIR for the portal (see the README)."));
        fill(out, r.entries.length === 0 ? h("p", { class: "muted" }, "Nothing matches.") : r.entries.map((e) =>
          h("div", { class: `cp-log l${e.level}` },
            h("span", { class: "lobby-time" }, new Date(e.time).toLocaleString()), " ",
            h("b", {}, `[${e.service}] ${LEVELS[e.level] ?? e.level}`), " ", e.msg,
            Object.keys(e.data).length ? h("small", { class: "muted" }, ` ${JSON.stringify(e.data)}`) : null)));
      };
      q.addEventListener("change", refresh);
      level.addEventListener("change", refresh);
      await refresh();
      return h("div", {}, h("div", { class: "im-row cp-left" }, q, level,
        h("button", { class: "btn", type: "button", onclick: refresh }, "Refresh")), out);
    },

    async settings() {
      const o = await load("/api/admin/overview");
      if (!o) return null;
      const s = o.settings;
      const ratio = h("input", { type: "number", min: 1, max: 100, step: 1, value: Math.round(s.voteSkipRatio * 100), "aria-label": "Votes needed, percent" });
      const reports = h("input", { type: "number", min: 0, max: 100, step: 1, value: s.reportSkipsPerHour, "aria-label": "Report skips per hour" });
      const save = (payload) => act("/api/admin/settings", payload, "Saved. It applies straight away.");
      return h("div", {},
        h("fieldset", { class: "group" }, h("legend", {}, "Vote to skip"),
          h("label", { class: "cp-setting" }, "Share of the audience who must vote: ", ratio, " %"),
          h("div", { class: "muted" }, `config.json says ${Math.round(s.voteSkipRatioDefault * 100)} %.`),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn primary", type: "button", onclick: () => save({ voteSkipRatio: Number(ratio.value) / 100 }) }, "Save"),
            h("button", { class: "btn", type: "button", onclick: () => save({ voteSkipRatio: null }) }, "Use config.json"))),
        h("fieldset", { class: "group" }, h("legend", {}, "Reports"),
          h("label", { class: "cp-setting" }, "Reports per person per hour that skip the video: ", reports),
          h("div", { class: "muted" }, `Reports past this are still logged and posted, but don't skip. Default ${s.reportSkipsPerHourDefault}.`),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn primary", type: "button", onclick: () => save({ reportSkipsPerHour: Number(reports.value) }) }, "Save"),
            h("button", { class: "btn", type: "button", onclick: () => save({ reportSkipsPerHour: null }) }, "Use default"))),
        h("fieldset", { class: "group" }, h("legend", {}, "Polfwack Casino"),
          h("p", { class: "muted" }, "Casino settings are on the Casino and Seasons tabs.")),
      );
    },

    async casino() {
      const c = await load("/api/admin/casino");
      if (!c) return null;
      const n = (v) => Number(v).toLocaleString();
      const pct = (x) => `${(x * 100).toFixed(2)} %`;
      const save = (payload, msg = "Saved. It applies straight away.") => act("/api/admin/casino/settings", payload, msg);
      const field = (key, label, unit, scale = 1) => {
        const input = h("input", { type: "number", min: 0, step: scale === 100 ? 0.01 : 1, value: c.settings[key] / scale, "aria-label": label });
        return h("div", { class: "im-row cp-left" },
          h("label", { class: "cp-setting" }, `${label}: `, input, unit ? ` ${unit}` : ""),
          h("button", { class: "btn primary", type: "button", onclick: () => save({ [key]: Math.round(Number(input.value) * scale) }) }, "Save"),
          h("button", { class: "btn", type: "button", onclick: () => save({ [key]: null }, "Back to the default.") }, `Default (${n(c.defaults[key] / scale)})`));
      };
      // Inputs saved together with one button, so related settings (like the VIP thresholds) move as one.
      const inputs = {};
      const box = (key, label, scale = 1) => {
        const input = h("input", { type: "number", min: 0, step: scale === 100 ? 0.01 : 1, value: c.settings[key] / scale, "aria-label": label, style: "width:90px" });
        inputs[key] = { input, scale };
        return input;
      };
      const saveAll = (keys) => save(Object.fromEntries(keys.map((k) => [k, Math.round(Number(inputs[k].input.value) * inputs[k].scale)])));
      const defaults = (keys) => save(Object.fromEntries(keys.map((k) => [k, null])), "Back to the defaults.");
      const buttons = (keys) => h("div", { class: "im-row cp-left" },
        h("button", { class: "btn primary", type: "button", onclick: () => saveAll(keys) }, "Save"),
        h("button", { class: "btn", type: "button", onclick: () => defaults(keys) }, "Defaults"));

      const days = [1, 2, 3, 4, 5, 6, 7].map((d) => `punchDay${d}`);
      const punchKeys = [...days, "punchSurpriseChanceBp", "punchSurpriseMin", "punchSurpriseMax", "fullCardBonusBp", "fullCardHours", "boosterBonus", "punchXp"];
      const vipKeys = ["vipSilverXp", "vipGoldXp", "vipPlatinumXp", "vipBronzeBonusBp", "vipSilverBonusBp", "vipGoldBonusBp", "vipPlatinumBonusBp"];
      const theme = h("select", { "aria-label": "Casino theme" }, Object.entries(c.themes).map(([id, name]) => h("option", { value: id, selected: id === c.theme }, name)));

      const who = h("select", { "aria-label": "Player" }, c.players.map((p) => h("option", { value: p.userId }, `${p.name} (${n(p.balance)})`)));
      const amount = h("input", { type: "number", step: 1, value: 1000, "aria-label": "Chips" });
      const reason = h("input", { type: "text", maxlength: 200, placeholder: "Reason (kept in the log)", "aria-label": "Reason" });
      const takings = (label, rows) => rows.map((r) => h("tr", {}, h("td", {}, label), h("td", {}, r.game), h("td", {}, n(r.bets)), h("td", {}, n(r.wagered)), h("td", {}, n(r.paid)), h("td", {}, n(r.bonus)),
        h("td", { title: "1 − (paid + bonuses) ÷ wagered. Swings a lot over few bets." }, pct(r.edge))));
      return h("div", {},
        h("fieldset", { class: "group" }, h("legend", {}, "Look"),
          h("div", { class: "im-row cp-left" }, h("label", { class: "cp-setting" }, "Casino theme: ", theme),
            h("button", { class: "btn primary", type: "button", onclick: () => act("/api/admin/casino/theme", { theme: theme.value }, "Theme changed. Everyone in the casino sees it within 30 seconds.") }, "Apply")),
          h("div", { class: "muted" }, "Changes the casino's pages and window title bars for everyone. Switch back to Classic after Christmas.")),
        h("fieldset", { class: "group" }, h("legend", {}, "Takings"),
          h("table", { class: "cp-table" }, h("tr", {}, ["Period", "Game", "Bets", "Wagered", "Paid", "Bonuses", "Real edge"].map((t) => h("th", {}, t))),
            takings("24 hours", c.takings.day), takings("7 days", c.takings.week), takings("All time", c.takings.all)),
          h("div", { class: c.books.mismatched.length ? "bad" : "muted" }, c.books.mismatched.length
            ? `Books DON'T balance for: ${c.books.mismatched.join(", ")}`
            : `Books balance: ${n(c.books.balances)} chips held = ${n(c.books.ledger)} in the ledger.`)),
        h("fieldset", { class: "group" }, h("legend", {}, "Rules"),
          field("houseEdgeBp", "House edge", "%", 100),
          field("maxPayout", "Max payout per drop, bonuses included (0 = off)", "chips"),
          h("div", { class: "muted" }, "Plinkko's tables are rescaled to the house edge, so players get back 100 % minus the edge over many drops (before VIP and full-card bonuses).")),
        h("fieldset", { class: "group" }, h("legend", {}, "Daily punch card"),
          h("table", { class: "cp-table" }, h("tr", {}, days.map((_, i) => h("th", {}, `Day ${i + 1}`))), h("tr", {}, days.map((k, i) => h("td", {}, box(k, `Day ${i + 1} chips`))))),
          h("div", { class: "im-row cp-left" },
            h("label", { class: "cp-setting" }, "Surprise bonus chance: ", box("punchSurpriseChanceBp", "Surprise chance", 100), " %"),
            h("label", { class: "cp-setting" }, "from ", box("punchSurpriseMin", "Surprise lowest"), " to ", box("punchSurpriseMax", "Surprise highest"), " chips")),
          h("div", { class: "im-row cp-left" },
            h("label", { class: "cp-setting" }, "Full card (day 7) bonus: +", box("fullCardBonusBp", "Full card bonus", 100), " % on every win for ", box("fullCardHours", "Full card hours"), " hours")),
          h("div", { class: "im-row cp-left" },
            h("label", { class: "cp-setting" }, "Server Booster extra: ", box("boosterBonus", "Booster bonus"), " chips"),
            h("label", { class: "cp-setting" }, "XP per punch: ", box("punchXp", "XP per punch"), " (boosters get double)")),
          buttons(punchKeys),
          h("div", { class: "muted" }, "Same rules as the Discord bot's /daily: one punch per 24 hours, and more than 25 hours between punches starts the card over at day 1.")),
        h("fieldset", { class: "group" }, h("legend", {}, "VIP levels"),
          h("table", { class: "cp-table" }, h("tr", {}, ["Level", "XP needed", "Bonus on wins"].map((t) => h("th", {}, t))),
            c.vipLevels.map((l) => h("tr", {}, h("td", {}, l.name),
              h("td", {}, l.name === "Bronze" ? "0 (everyone)" : box(`vip${l.name}Xp`, `${l.name} XP`)),
              h("td", {}, "+", box(`vip${l.name}BonusBp`, `${l.name} bonus`, 100), " %")))),
          buttons(vipKeys),
          h("div", { class: "muted" }, "The bonus is a share of the profit on a winning drop, paid as its own line (so drops still verify), and stacks with the full-card bonus. Each level needs more XP than the one below. Nitro members get a gold star.")),
        h("fieldset", { class: "group" }, h("legend", {}, "Give or take chips"),
          c.players.length === 0 ? h("p", { class: "muted" }, "No one has opened the casino yet.") : h("div", { class: "im-row cp-left" }, who, amount, reason,
            h("button", { class: "btn primary", type: "button", onclick: () => act("/api/admin/casino/grant", { userId: who.value, amount: Math.trunc(Number(amount.value)), reason: reason.value }, (r) => `Done. Their balance is ${n(r.balance)}.`) }, "Apply")),
          h("div", { class: "muted" }, "Negative amounts take chips away. Every grant is in the casino's event log and the admin history.")),
        h("fieldset", { class: "group" }, h("legend", {}, `Players (${c.players.length})`),
          h("table", { class: "cp-table" }, h("tr", {}, ["Player", "Chips", "VIP", "XP", "Card day", "Perks", "Last seen"].map((t) => h("th", {}, t))),
            c.players.map((p) => h("tr", {}, h("td", {}, p.name), h("td", {}, n(p.balance)), h("td", {}, p.vip), h("td", {}, n(p.xp)), h("td", {}, String(p.streak)),
              h("td", {}, [p.nitro ? "Nitro" : "", p.booster ? "Booster" : ""].filter(Boolean).join(", ") || "—"), h("td", {}, new Date(p.seenAt).toLocaleString()))))),
      );
    },

    async seasons() {
      const c = await load("/api/admin/casino");
      if (!c) return null;
      const n = (v) => Number(v).toLocaleString();
      const day = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
      const { current, past } = c.seasons;
      const start = h("input", { type: "number", min: 0, step: 1, value: c.settings.startingCredits, "aria-label": "Starting chips" });

      let body;
      if (current) {
        body = h("fieldset", { class: "group" }, h("legend", {}, "Current season"),
          h("table", { class: "cp-table" },
            h("tr", {}, h("th", {}, "Name"), h("td", {}, current.name)),
            h("tr", {}, h("th", {}, "Started"), h("td", {}, day(current.startedAt))),
            h("tr", {}, h("th", {}, "Planned end"), h("td", {}, day(current.plannedEnd), current.plannedEnd < Date.now() ? " (passed: end it when you're ready)" : "")),
            h("tr", {}, h("th", {}, "Started with"), h("td", {}, `${n(current.startingCredits)} chips each`))),
          h("div", { class: "im-row cp-left" },
            h("label", { class: "cp-setting" }, "Starting chips for players who join mid-season: ", start, " chips"),
            h("button", { class: "btn primary", type: "button", onclick: () => act("/api/admin/casino/settings", { startingCredits: Math.trunc(Number(start.value)) }, "Saved.") }, "Save")),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn", type: "button", onclick: () => {
              if (!confirm(`End ${current.name} now?\n\nPlay stops for everyone, the final standings are saved, and the player with the most chips wins. Balances are reset when you start the next season.\n\nThis can't be undone.`)) return;
              void act("/api/admin/casino/season/end", { confirm: true }, (r) => `${r.season.name} has ended. ${r.season.winnerName ? `Winner: ${r.season.winnerName} with ${n(r.season.winnerBalance)} chips.` : "No winner."}`);
            } }, "End season…")),
          h("div", { class: "muted" }, "To start a new season, end this one first."));
      } else {
        const now = new Date();
        const year = now.getFullYear() + (now.getMonth() === 11 ? 1 : 0);
        const name = h("input", { type: "text", maxlength: 60, value: `Season ${year}`, "aria-label": "Season name", style: "width:220px" });
        const nextYear = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate());
        const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        const end = h("input", { type: "date", value: iso(nextYear), min: iso(now), "aria-label": "Planned end", style: "width:150px" });
        body = h("fieldset", { class: "group" }, h("legend", {}, "Start a new season"),
          h("p", { class: "bad" }, "No season is running: play is paused."),
          h("div", { class: "im-row cp-left" }, h("label", { class: "cp-setting" }, "Name: ", name)),
          h("div", { class: "im-row cp-left" }, h("label", { class: "cp-setting" }, "Planned end: ", end), h("span", { class: "muted" }, "A calendar year by default. It doesn't end by itself.")),
          h("div", { class: "im-row cp-left" }, h("label", { class: "cp-setting" }, "Starting chips: ", start, " each")),
          h("div", { class: "im-row cp-left" },
            h("button", { class: "btn primary", type: "button", onclick: () => {
              const chips = Math.trunc(Number(start.value));
              if (!end.value) return say("Pick the planned end date.", true);
              if (!confirm(`Start ${name.value.trim()}?\n\nEvery player's chips will be set to ${n(chips)}. This wipes the balances left from the last season (its final standings stay saved).`)) return;
              void act("/api/admin/casino/season/start", { name: name.value, plannedEnd: new Date(`${end.value}T00:00:00`).getTime(), startingCredits: chips }, (r) => `${r.name} has started. Everyone has ${n(r.startingCredits)} chips.`);
            } }, "Start season…")));
      }

      const view = seasonView && past.find((s) => s.id === seasonView);
      const standings = view ? await load(`/api/casino/season?id=${view.id}`) : null;
      return h("div", {}, body,
        h("fieldset", { class: "group" }, h("legend", {}, `Past seasons (${past.length})`),
          past.length === 0 ? h("p", { class: "muted" }, "No season has ended yet.") : h("table", { class: "cp-table" },
            h("tr", {}, ["Season", "Ran", "Winner", "Chips", ""].map((t) => h("th", {}, t))),
            past.map((s) => h("tr", {}, h("td", {}, s.name), h("td", {}, `${day(s.startedAt)} – ${day(s.endedAt)}`), h("td", {}, s.winnerName ?? "—"),
              h("td", {}, s.winnerBalance === null ? "—" : n(s.winnerBalance)),
              h("td", {}, h("button", { class: "btn", type: "button", onclick: () => { seasonView = s.id; void render(); } }, "Standings"))))),
          standings ? h("div", {}, h("h4", {}, `${view.name}: final standings`),
            h("table", { class: "cp-table" }, h("tr", {}, ["#", "Player", "Chips", "XP"].map((t) => h("th", {}, t))),
              standings.standings.map((r) => h("tr", {}, h("td", {}, String(r.rank)), h("td", {}, r.name), h("td", {}, n(r.balance)), h("td", {}, n(r.xp)))))) : null),
        h("fieldset", { class: "group" }, h("legend", {}, "The January cutover"),
          h("p", {}, "Chips in the test season are test chips, kept apart from the Discord casino's economy, and they are not carried over. Seasons here work like the bot's: whoever has the most chips at the end wins. The plan is in docs/casino.md.")),
      );
    },

    async audit() {
      const rows = await load("/api/admin/audit");
      if (!rows) return null;
      return h("fieldset", { class: "group" }, h("legend", {}, "Changes made from the Control Panel (latest 200)"),
        rows.length === 0 ? h("p", { class: "muted" }, "None yet.") : h("ul", { class: "cp-list" },
          rows.map((r) => h("li", {}, h("span", { class: "cp-grow" },
            h("b", {}, r.name), ` ${r.action}`, r.detail !== "{}" ? h("small", { class: "muted" }, ` ${r.detail}`) : null,
            h("small", { class: "muted" }, ` · ${new Date(r.at).toLocaleString()}`))))));
    },
  };

  // ---- browsing the library's folders, to add one to a playlist ----

  /** Adds every video in a folder, and its subfolders, to the playlist at the end. */
  function folderBrowser(playlistName) {
    const box = h("div", { class: "cp-folders" });
    let dir = browseDir;
    const addFolder = async (folder, videos) => {
      if (videos > 200 && !confirm(`Add all ${videos} videos in ${folder} to ${playlistName}?`)) return;
      await act("/api/admin/playlists/append-folder", { name: playlistName, folder }, (r) => `Added ${r.added} videos from ${folder}.`);
    };
    const open = async (next) => {
      const r = await load(`/api/admin/folders?dir=${encodeURIComponent(next)}`);
      if (!r) return;
      dir = browseDir = r.dir;
      const parts = dir === "" ? [] : dir.split("/");
      fill(box,
        h("div", { class: "cp-crumbs" },
          h("button", { class: "link", type: "button", onclick: () => open("") }, "Library"),
          parts.map((part, i) => [" › ", h("button", { class: "link", type: "button", onclick: () => open(parts.slice(0, i + 1).join("/")) }, part)])),
        dir !== ""
          ? h("div", { class: "im-row cp-left" },
              h("button", { class: "btn primary", type: "button", onclick: () => addFolder(dir, r.videos) }, `Add all ${r.videos} videos in this folder`))
          : null,
        r.folders.length === 0 ? h("p", { class: "muted" }, r.here ? `No more folders here, just ${r.here} videos.` : "No folders here.") : h("ul", { class: "cp-list" },
          r.folders.map((f) => h("li", {},
            h("button", { class: "link cp-grow cp-folder", type: "button", onclick: () => open(f.path) }, `📁 ${f.name}`),
            h("small", { class: "muted" }, `${f.videos} videos`),
            h("button", { class: "btn", type: "button", onclick: () => addFolder(f.path, f.videos) }, "Add all")))),
      );
    };
    void open(dir);
    return box;
  }

  // ---- one playlist, opened from the Playlists tab ----

  async function openPlaylist(name) {
    clearInterval(timer);
    current = "playlist";
    VIEWS.playlist = async () => {
      const p = await load(`/api/admin/playlist?name=${encodeURIComponent(name)}`);
      if (!p) return null;
      const fixed = p.folder !== null;
      const rename = h("input", { type: "text", maxlength: 100, value: p.name, "aria-label": "Playlist name" });
      return h("div", {},
        h("div", { class: "im-row cp-left" },
          h("button", { class: "btn", type: "button", onclick: () => show("playlists") }, "◄ All playlists"),
          h("form", { class: "im-row cp-left", onsubmit: async (e) => {
            e.preventDefault();
            if (await act("/api/admin/playlists/rename", { name: p.name, to: rename.value }, "Renamed.")) {
              name = rename.value;
              await render();
            }
          } }, rename, h("button", { class: "btn", type: "submit" }, "Rename")),
          h("button", { class: "btn", type: "button", onclick: async () => {
            if (!confirm(`Delete the playlist ${p.name}? The videos stay in the library.`)) return;
            if (await act("/api/admin/playlists/delete", { name: p.name }, "Deleted.")) show("playlists");
          } }, "Delete"),
        ),
        h("fieldset", { class: "group" }, h("legend", {}, `${p.name}: ${p.items.length} videos`),
          fixed ? h("p", { class: "muted" }, `Follows the folder ${p.folder}, so it changes with the folder.`) : null,
          h("ol", { class: "cp-list" }, p.items.map((v, i) => h("li", {},
            h("span", { class: "cp-grow", title: v.path }, v.title),
            fixed ? null : h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/playlists/remove-item", { name: p.name, index: i }) }, "Remove"))))),
        fixed ? null : h("fieldset", { class: "group" }, h("legend", {}, "Add a whole folder"),
          folderBrowser(p.name)),
        fixed ? null : h("fieldset", { class: "group" }, h("legend", {}, "Add single videos"),
          searchBox((v) => act("/api/admin/playlists/append", { name: p.name, paths: [v.path] }, `Added ${v.title}.`), "Add")),
      );
    };
    say("");
    await render();
  }

  show("now");
  return {
    el,
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}

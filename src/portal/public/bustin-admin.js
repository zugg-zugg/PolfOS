// The Control Panel's Bustin.tv tab: settings, live channels, every channel,
// reported emotes, the chat log and Bustin.tv's event log. The portal checks the
// admin role on every call, and each change goes in the admin history.

import { api, fill, h } from "./lib.js";

const KEYS = ["bustinMaxLive", "bustinHouseCutBp", "bustinDailyGiveLimit", "bustinMinDonation", "bustinSubMin", "bustinSubMax"];
const DEFAULTS = "Defaults: 5 live at once, a 10 % house cut, 25,000 chips a day per giver, donations from 100 chips, subs from 1,000 to 50,000 chips.";

/** Kept between redraws, so a search or an events page survives a change made on the tab. */
const kept = { channel: "", user: "", q: "", eventsBefore: 0 };

const n = (v) => Number(v).toLocaleString();
const when = (t) => (t ? new Date(t).toLocaleString() : "—");
const since = (t) => {
  const m = Math.max(0, Math.round((Date.now() - t) / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** `load` and `act` are the Control Panel's own: they show errors and redraw the tab after a change. */
export async function bustinAdminTab({ load, act }) {
  let d;
  try {
    d = await api("/api/admin/bustin");
  } catch (error) {
    if (error.status === 404) return h("p", { class: "muted" }, "Bustin.tv is not set up on this server.");
    await load("/api/admin/bustin"); // shows the error the Control Panel's way
    return null;
  }
  return h("div", {}, settings(d, act), live(d, act), channels(d, act), emotes(d, act), chatLog(d), events());
}

function settings(d, act) {
  const s = d.settings;
  const inputs = {};
  /** A number box; `scale` 100 shows basis points as a percentage. */
  const box = (key, label, { scale = 1, width = 90 } = {}) => {
    const limit = d.limits[key];
    const input = h("input", { type: "number", min: limit.min / scale, max: limit.max / scale, step: scale === 100 ? 0.01 : 1, value: s[key] / scale, "aria-label": label, style: `width:${width}px` });
    inputs[key] = () => Math.round(Number(input.value) * scale);
    return input;
  };
  const save = () => act("/api/admin/bustin/settings", Object.fromEntries(KEYS.map((k) => [k, inputs[k]()])), "Bustin.tv settings saved.");
  const defaults = () => act("/api/admin/bustin/settings", Object.fromEntries(KEYS.map((k) => [k, d.limits[k].default])), "Bustin.tv is back to the default settings.");
  return h("fieldset", { class: "group" }, h("legend", {}, "Settings"),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Channels live at once: ", box("bustinMaxLive", "Channels live at once", { width: 60 })),
      h("label", { class: "cp-setting" }, "House cut: ", box("bustinHouseCutBp", "House cut", { scale: 100, width: 70 }), " %")),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Most one person may give in 24 hours: ", box("bustinDailyGiveLimit", "Daily give limit", { width: 110 }), ` chips${s.bustinDailyGiveLimit ? "" : " (no limit)"}`)),
    h("div", { class: "im-row cp-left" },
      h("label", { class: "cp-setting" }, "Smallest Bustin On: ", box("bustinMinDonation", "Smallest donation"), " chips"),
      h("label", { class: "cp-setting" }, "Subs from ", box("bustinSubMin", "Smallest sub"), " to ", box("bustinSubMax", "Biggest sub", { width: 110 }), " chips")),
    h("div", { class: "im-row cp-left" },
      h("button", { class: "btn primary", type: "button", onclick: save }, "Save Bustin.tv settings"),
      h("button", { class: "btn", type: "button", onclick: defaults }, "Defaults")),
    h("div", { class: "muted" }, DEFAULTS, " The daily limit counts Bustin Ons and subs together. The house cut is taken from each gift before the streamer gets it."));
}

function live(d, act) {
  const end = (c) => {
    if (confirm(`End ${c.streamer}'s stream on ${c.name}? Their stream key still works, so they can go live again.`)) {
      void act("/api/admin/bustin/end-stream", { channel: c.name }, `Ended the stream on ${c.name}.`);
    }
  };
  return h("fieldset", { class: "group" }, h("legend", {}, `Live now (${d.live.length} of ${d.settings.bustinMaxLive})`),
    d.live.length === 0 ? h("p", { class: "muted" }, "No one is live.") : h("table", { class: "cp-table" },
      h("tr", {}, ["Channel", "Streamer", "Title", "Live for", "Watching", "Received", ""].map((t) => h("th", {}, t))),
      d.live.map((c) => h("tr", {},
        h("td", {}, c.name), h("td", {}, c.streamer), h("td", {}, c.title || "—", c.category ? h("small", { class: "muted" }, ` · ${c.category}`) : null),
        h("td", {}, since(c.startedAt)), h("td", {}, n(c.viewers)), h("td", {}, `${n(Math.round(c.bytesReceived / 1_048_576))} MB`),
        h("td", {}, h("button", { class: "btn", type: "button", onclick: () => end(c) }, "End stream"))))));
}

function channels(d, act) {
  const toggle = (c) => {
    if (!c.disabled && !confirm(`Disable ${c.name}? It goes offline now and can't stream until you enable it again.`)) return;
    void act("/api/admin/bustin/disable", { channel: c.name, disabled: !c.disabled }, c.disabled ? `${c.name} is enabled.` : `${c.name} is disabled.`);
  };
  return h("fieldset", { class: "group" }, h("legend", {}, `Channels (${d.channels.length})`),
    d.channels.length === 0 ? h("p", { class: "muted" }, "No one has made a channel yet.") : h("table", { class: "cp-table" },
      h("tr", {}, ["Channel", "Streamer", "Followers", "Last live", "Made", ""].map((t) => h("th", {}, t))),
      d.channels.map((c) => h("tr", {},
        h("td", {}, c.name, c.live ? h("b", {}, " · LIVE") : null), h("td", {}, c.streamer), h("td", {}, n(c.followers)),
        h("td", {}, c.live ? "Now" : when(c.lastLiveAt)), h("td", {}, when(c.createdAt)),
        h("td", {}, h("button", { class: "btn", type: "button", onclick: () => toggle(c) }, c.disabled ? "Enable" : "Disable"),
          c.disabled ? h("span", { class: "bad" }, " Disabled") : null)))));
}

function emotes(d, act) {
  const remove = (e) => {
    const reason = prompt(`Delete :${e.code}: from ${e.channelName}? The reason goes in the logs.`, e.reports[0]?.reason ?? "");
    if (reason !== null) void act("/api/admin/bustin/emote/delete", { id: e.id, reason: reason.slice(0, 400) }, `Deleted :${e.code}:.`);
  };
  return h("fieldset", { class: "group" }, h("legend", {}, `Reported emotes (${d.reportedEmotes.length})`),
    d.reportedEmotes.length === 0 ? h("p", { class: "muted" }, "No open reports.") : h("ul", { class: "cp-list" },
      d.reportedEmotes.map((e) => h("li", {},
        h("img", { src: `/bustin/emote/${e.id}`, alt: e.code, width: 28, height: 28 }),
        h("span", { class: "cp-grow" }, h("b", {}, `:${e.code}:`), ` on ${e.channelName} (${e.tier}) · ${e.reports.length} report${e.reports.length === 1 ? "" : "s"}`,
          e.reports.map((r) => h("div", { class: "muted" }, `${r.name}: “${r.reason || "no reason"}” · ${when(r.at)}`))),
        h("button", { class: "btn", type: "button", onclick: () => remove(e) }, "Delete"),
        h("button", { class: "btn", type: "button", onclick: () => act("/api/admin/bustin/emote/dismiss", { id: e.id }, `Kept :${e.code}:. Its reports are closed.`) }, "Keep")))));
}

/** Searches one channel's chat, kept 180 days, newest first, 200 at a time. */
function chatLog(d) {
  const channel = h("select", { "aria-label": "Channel" }, h("option", { value: "" }, "Pick a channel…"),
    d.channels.map((c) => h("option", { value: c.name, selected: c.name === kept.channel }, c.name)));
  const q = h("input", { type: "search", value: kept.q, placeholder: "Words in the message", "aria-label": "Words in the message", style: "width:180px" });
  const user = h("span", { class: "muted" });
  const results = h("div", {});
  let before = 0;

  const showUser = () => fill(user, kept.user ? ["Only one person. ", h("button", { class: "link", type: "button", onclick: () => { kept.user = ""; void search(); } }, "Show everyone")] : "");
  async function search(more = false) {
    kept.channel = channel.value;
    kept.q = q.value.trim();
    showUser();
    if (!kept.channel) return fill(results, h("p", { class: "muted" }, "Pick a channel to read its chat."));
    if (!more) before = 0;
    const p = new URLSearchParams({ channel: kept.channel, q: kept.q });
    if (kept.user) p.set("user", kept.user);
    if (before) p.set("before", String(before));
    let rows;
    try {
      rows = await api(`/api/admin/bustin/chat-log?${p}`);
    } catch (error) {
      return fill(results, h("p", { class: "bad" }, error.message));
    }
    const list = more ? results.querySelector("ul") : null;
    const items = rows.map((r) => h("li", {},
      h("span", { class: "cp-grow" },
        h("small", { class: "muted" }, `${when(r.at)} `),
        r.userId ? h("button", { class: "link", type: "button", title: "Show only this person", onclick: () => { kept.user = r.userId; void search(); } }, r.name) : h("b", {}, r.name),
        r.kind === "message" ? ": " : ` (${r.kind}${r.amount ? `, ${n(r.amount)} chips` : ""}): `,
        r.deletedAt ? h("s", {}, r.body) : r.body,
        r.deletedAt ? h("small", { class: "muted" }, ` deleted ${when(r.deletedAt)}`) : null)));
    if (rows.length) before = rows[rows.length - 1].id;
    const moreButton = rows.length === 200 ? h("button", { class: "btn", type: "button", onclick: () => void search(true) }, "Older") : null;
    if (list) {
      list.append(...items);
      results.querySelector(".bt-more")?.replaceChildren(...(moreButton ? [moreButton] : []));
    } else {
      fill(results, rows.length === 0 ? h("p", { class: "muted" }, "Nothing found.") : [h("ul", { class: "cp-list" }, items), h("div", { class: "im-row cp-left bt-more" }, moreButton)]);
    }
  }

  channel.addEventListener("change", () => { kept.user = ""; void search(); });
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") void search(); });
  void search();
  return h("fieldset", { class: "group" }, h("legend", {}, "Chat log"),
    h("div", { class: "im-row cp-left" }, channel, q, h("button", { class: "btn primary", type: "button", onclick: () => void search() }, "Search"), user),
    results,
    h("div", { class: "muted" }, "Chat is kept 180 days. Deleted messages stay in the log, struck through. Click a name to see only their messages."));
}

/** Bustin.tv's own event log, newest first, 500 at a time. */
function events() {
  const box = h("div", {});
  async function page(beforeId) {
    kept.eventsBefore = beforeId;
    let rows;
    try {
      rows = await api(`/api/admin/bustin/events${beforeId ? `?before=${beforeId}` : ""}`);
    } catch (error) {
      return fill(box, h("p", { class: "bad" }, error.message));
    }
    const last = rows[rows.length - 1];
    fill(box,
      rows.length === 0 ? h("p", { class: "muted" }, "No events.") : h("ul", { class: "cp-list" },
        rows.map((e) => h("li", {}, h("span", { class: "cp-grow" },
          h("small", { class: "muted" }, `${when(e.at)} `), h("b", {}, e.type), e.userId ? ` · ${e.userId}` : "",
          h("small", { class: "muted" }, ` ${JSON.stringify(e.data)}`))))),
      h("div", { class: "im-row cp-left" },
        beforeId ? h("button", { class: "btn", type: "button", onclick: () => void page(0) }, "Newest") : null,
        rows.length === 500 && last ? h("button", { class: "btn", type: "button", onclick: () => void page(last.id) }, "Older") : null));
  }
  void page(kept.eventsBefore);
  return h("fieldset", { class: "group" }, h("legend", {}, "Events"), box,
    h("div", { class: "muted" }, "Everything Bustin.tv logs: streams, gifts, subs, chat and moderation, emotes, and admin actions."));
}

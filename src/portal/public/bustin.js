// Bustin.tv, the live-streaming site in PolfNet Navigator (http://www.bustin.tv).
// The front page lists who is live; a channel page has the player, the chat,
// Follow, Subscribe and Bustin On (chips, shown as a spitball that splats on the
// stream). The dashboard is in bustin-dashboard.js. Text is always added as
// text, never as HTML.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";
import { chips, createSplatLayer, withEmotes } from "./bustin-splat.js";
import { createDashboard } from "./bustin-dashboard.js";

export const HOME = "http://www.bustin.tv/";
const RETRY_MS = 5_000;
const BEAT_MS = 30_000;
const HOME_REFRESH_MS = 20_000;
const CHANNEL_REFRESH_MS = 30_000;
const RENEW_BEFORE_MS = 5 * 60_000;
const CHAT_KEEP = 200;

/** Name colours in chat, picked from the user ID so each person keeps theirs. */
const COLOURS = ["#cc0000", "#0033cc", "#008000", "#b22222", "#ff4500", "#2e8b57", "#daa520", "#d2691e", "#5f9ea0", "#1e90ff", "#ff1493", "#8a2be2", "#00a86b"];
const colourOf = (id) => COLOURS[[...String(id ?? "")].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLOURS.length];

const BADGES = {
  streamer: ["🎥", "Streamer"],
  mod: ["⚔", "Moderator"],
  sub: ["★", "Subscriber"],
  admin: ["⚙", "PolfOS admin"],
};

export function since(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return hh ? `${hh}h ${String(mm).padStart(2, "0")}m` : `${mm}m`;
}

export function ago(at) {
  if (!at) return "never";
  const m = Math.floor((Date.now() - at) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hh = Math.floor(m / 60);
  if (hh < 48) return `${hh} hour${hh === 1 ? "" : "s"} ago`;
  return `${Math.floor(hh / 24)} days ago`;
}

/** The site's header, tabs and footer around a page. */
export function frame(nav, tab, ...body) {
  const tabLink = (id, label, address) =>
    h("li", { class: tab === id ? "on" : "" }, nav.link(address, label));
  return h("div", { class: "bt-site" },
    h("header", { class: "bt-head" },
      nav.link(HOME, h("img", { class: "bt-logo", src: "/img/bustin/logo.png", srcset: "/img/bustin/logo@2x.png 2x", alt: "Bustin.tv" })),
      h("div", { class: "bt-tagline" }, "Live video from the Polfwack crew. ", h("b", {}, "Go live, get busted.")),
      h("ul", { class: "bt-tabs" },
        tabLink("home", "Home", HOME),
        tabLink("dashboard", "Go Live!", `${HOME}dashboard`))),
    h("div", { class: "bt-body" }, ...body),
    h("footer", { class: "bt-foot" },
      h("div", { class: "bt-badges" },
        h("img", { src: "/img/bustin/badge.svg", alt: "Bustin.tv", width: 88, height: 31 }),
        h("span", { class: "bt-88" }, "Best viewed in", h("br"), "PolfNet Navigator"),
        h("span", { class: "bt-88 alt" }, "Powered by", h("br"), "PolfOS 2000")),
      h("div", {}, "© 2007 Bustin.tv · A PolfOS site · Chips have no cash value.")));
}

export function bustinSite(nav) {
  return {
    id: "bustin",
    scheme: "http",
    hosts: ["www.bustin.tv", "bustin.tv"],
    home: HOME,
    searchLabel: "Go to a channel",
    search: (q) => `${HOME}${q.toLowerCase().replace(/[^a-z0-9_]/g, "")}`,
    render(a) {
      const path = a.path.replace(/^\/+|\/+$/g, "").toLowerCase();
      if (path === "") return homePage(nav);
      if (path === "dashboard") return createDashboard(nav);
      if (/^[a-z0-9_]{3,25}$/.test(path)) return channelPage(nav, path);
      return { el: frame(nav, "", h("div", { class: "bt-box" }, h("h2", {}, "404: Nothing here"), h("p", {}, "That page doesn't exist. ", nav.link(HOME, "Back to Bustin.tv")))) };
    },
  };
}

// ---------------------------------------------------------------- the front page

function homePage(nav) {
  const live = h("div", { class: "bt-grid" }, h("p", {}, "Loading…"));
  const following = h("div", { class: "bt-following" });
  const liveHead = h("h2", {}, "Live now");
  const counter = h("span", { class: "bt-counter" }, "000000");
  let timer;

  const thumb = (c) => h("div", { class: "bt-thumb" },
    h("div", { class: "bt-static", "aria-hidden": "true" }),
    h("img", { class: "bt-thumb-icon", src: "/img/bustin/icon.svg", alt: "" }),
    c.live ? h("span", { class: "bt-live-badge" }, "LIVE") : null,
    c.live ? h("span", { class: "bt-viewers" }, `👁 ${c.viewers}`) : null);

  const cardEl = (c) => h("div", { class: "bt-card" },
    nav.link(`${HOME}${c.name}`, thumb(c)),
    h("div", { class: "bt-card-title" }, nav.link(`${HOME}${c.name}`, c.title || `${c.streamer} is live`)),
    h("div", { class: "bt-card-who" }, h("b", {}, c.streamer), " · ", c.category, " · ", since(Date.now() - c.startedAt)));

  async function load() {
    clearTimeout(timer);
    try {
      const d = await api("/api/bustin/home");
      liveHead.textContent = `Live now (${d.live.length} of ${d.maxLive})`;
      counter.textContent = String(d.channels).padStart(6, "0");
      fill(live, d.live.length
        ? d.live.map(cardEl)
        : h("div", { class: "bt-empty" },
            h("img", { src: "/img/bustin/splat.svg", alt: "" }),
            h("p", {}, h("b", {}, "Nobody is busting right now."), " Be the first!"),
            nav.link(`${HOME}dashboard`, h("span", { class: "bt-btn go" }, "Go Live!"))));
      fill(following, d.following.length
        ? h("ul", {}, d.following.map((c) => h("li", { class: c.live ? "live" : "" },
            h("span", { class: "bt-dot", "aria-hidden": "true" }),
            nav.link(`${HOME}${c.name}`, c.streamer),
            h("span", { class: "bt-small" }, c.live ? ` ${c.viewers} watching` : ` offline · ${ago(c.lastLiveAt)}`))))
        : h("p", { class: "bt-small" }, "Follow channels to see them here, and get a desktop alert when they go live."));
      nav.done(`Document: Done · ${d.live.length} live`);
    } catch (error) {
      fill(live, h("p", { class: "bt-error" }, error.message));
    }
    timer = setTimeout(load, HOME_REFRESH_MS);
  }

  const el = frame(nav, "home",
    h("div", { class: "bt-cols" },
      h("main", { class: "bt-main" }, h("div", { class: "bt-box" }, liveHead, live)),
      h("aside", { class: "bt-side" },
        h("div", { class: "bt-box" }, h("h3", {}, "Channels you follow"), following),
        h("div", { class: "bt-box" },
          h("h3", {}, "What is Bustin.tv?"),
          h("p", {}, "Anyone on PolfOS can stream live from OBS. Watch, chat, follow, and subscribe with your casino chips."),
          h("p", {}, h("b", {}, "Bustin On:"), " send chips to a streamer and a spitball splats right on their stream."),
          h("p", {}, nav.link(`${HOME}dashboard`, "Start your channel »"))),
        h("div", { class: "bt-box bt-center" },
          h("div", { class: "bt-construction" }, "🚧 Under construction 🚧"),
          h("div", { class: "bt-small" }, "Channels on Bustin.tv:"), counter))));

  void load();
  return { el, close: () => clearTimeout(timer) };
}

// ---------------------------------------------------------------- a channel

function channelPage(nav, name) {
  const video = h("video", { playsinline: true, autoplay: true, "aria-label": `${name}'s stream` });
  const slate = h("div", { class: "bt-slate" });
  const splats = createSplatLayer();
  const player = h("div", { class: "bt-player" }, video, slate, splats.el);
  const muteBtn = h("button", { class: "bt-btn small", type: "button", onclick: () => toggleMute() }, "🔊 Sound on");
  const fullBtn = h("button", { class: "bt-btn small", type: "button", onclick: () => player.requestFullscreen?.() }, "⛶ Full screen");
  const info = h("div", { class: "bt-info" });
  const actions = h("div", { class: "bt-actions" });
  const about = h("div", { class: "bt-box" });
  const lines = h("ol", { class: "bt-lines", "aria-live": "polite" });
  const modeBar = h("div", { class: "bt-modebar" });
  const input = h("input", { class: "bt-say", maxlength: 300, placeholder: "Say something…", "aria-label": "Chat message" });
  const picker = h("div", { class: "bt-picker", hidden: true });
  const sendBtn = h("button", { class: "bt-btn small", type: "button", onclick: () => void say() }, "Chat");
  const emoteBtn = h("button", { class: "bt-btn small", type: "button", title: "Emotes", "aria-label": "Emotes", onclick: () => (picker.hidden = !picker.hidden) }, "☺");
  const chatErr = h("div", { class: "bt-chat-err", role: "status" });
  const dialog = h("div", { class: "bt-dialog-wrap", hidden: true });
  const popup = h("div", { class: "bt-popup", hidden: true });

  let ch = null;
  let hls;
  let es;
  let closed = false;
  let renewTimer;
  let retryTimer;
  let beatTimer;
  let refreshTimer;
  let clockTimer;

  // ---- channel info ----

  async function load() {
    clearTimeout(refreshTimer);
    try {
      const was = ch;
      ch = await api(`/api/bustin/channel?name=${encodeURIComponent(name)}`);
      render();
      if (!was) startChat();
      if (!was || was.live !== ch.live) ch.live ? void startVideo() : stopVideo();
    } catch (error) {
      if (!ch) {
        fill(el, frame(nav, "", h("div", { class: "bt-box" },
          h("h2", {}, error.status === 404 ? "No such channel" : "Couldn't load the channel"),
          h("p", {}, error.status === 404 ? `There's no channel called "${name}". ` : `${error.message} `, nav.link(HOME, "Back to Bustin.tv")))));
        return;
      }
    }
    refreshTimer = setTimeout(load, CHANNEL_REFRESH_MS);
  }

  function render() {
    fill(info,
      ch.avatar ? h("img", { class: "bt-avatar", src: ch.avatar, alt: "" }) : null,
      h("div", {},
        h("h1", {}, ch.title || `${ch.streamer}'s channel`),
        h("div", { class: "bt-who" },
          h("b", {}, ch.streamer), " · ", ch.category, " · ",
          ch.live ? h("span", { class: "bt-live-text" }, "● LIVE ", h("span", { class: "bt-uptime" }, since(Date.now() - ch.startedAt)), ` · ${ch.viewers} watching`)
            : `offline · last live ${ago(ch.lastLiveAt)}`,
          ` · ${ch.followers} follower${ch.followers === 1 ? "" : "s"}`)));
    fill(actions,
      ch.owner
        ? nav.link(`${HOME}dashboard`, h("span", { class: "bt-btn" }, "⚙ Dashboard"))
        : [
            h("button", { class: `bt-btn ${ch.following ? "" : "go"}`, type: "button", onclick: () => void follow() }, ch.following ? "✓ Following" : "♥ Follow"),
            h("button", { class: "bt-btn sub", type: "button", disabled: ch.sub.mine, onclick: () => subDialog() },
              ch.sub.mine ? "★ Subscribed" : `★ Subscribe · ${chips(ch.sub.price)}`),
            h("button", { class: "bt-btn bust", type: "button", onclick: () => bustDialog() },
              h("img", { src: "/img/bustin/spitball.svg", alt: "" }), " Bustin On"),
          ]);
    fill(about,
      h("h3", {}, `About ${ch.streamer}`),
      ch.about ? ch.about.split("\n").map((p) => h("p", {}, p)) : h("p", { class: "bt-small" }, "This streamer hasn't written anything yet."),
      ch.disabled ? h("p", { class: "bt-error" }, "This channel has been turned off by the PolfOS admins.") : null,
      ch.emotes.length ? [h("h3", {}, "Emotes"), h("div", { class: "bt-emote-list" }, ch.emotes.map((e) =>
        h("span", { class: "bt-emote-card", title: e.tier === "sub" ? "Subscribers only" : "Anyone in this chat" },
          h("img", { src: `/bustin/emote/${e.id}`, alt: e.code }), h("code", {}, e.code), e.tier === "sub" ? " ★" : "")))] : null);
    renderModes();
    fill(picker, ch.usableEmotes.length
      ? ch.usableEmotes.map((e) => h("button", { type: "button", class: "bt-pick", title: e.code, onclick: () => insertEmote(e.code) },
          h("img", { src: `/bustin/emote/${e.id}`, alt: e.code })))
      : h("p", { class: "bt-small" }, "No emotes here yet."));
    setSlate();
  }

  function renderModes() {
    const notes = [];
    if (ch.modes.slowS) notes.push(`Slow mode: ${ch.modes.slowS} s`);
    if (ch.modes.subOnly) notes.push("Sub-only chat");
    if (!ch.canModerate) return void fill(modeBar, notes.length ? h("span", {}, notes.join(" · ")) : null);
    const slow = h("select", { "aria-label": "Slow mode", onchange: () => void setModes({ slowS: Number(slow.value) }) },
      ch.slowModes.map((s) => h("option", { value: s, selected: s === ch.modes.slowS }, s ? `Slow ${s}s` : "Slow off")));
    const subOnly = h("input", { type: "checkbox", checked: ch.modes.subOnly, onchange: () => void setModes({ subOnly: subOnly.checked }) });
    fill(modeBar, h("span", { class: "bt-small" }, "⚔ Mod: "), slow, h("label", {}, subOnly, " Sub-only"));
  }

  async function setModes(body) {
    try {
      ch.modes = await api("/api/bustin/chat/modes", { channel: name, ...body });
    } catch (error) {
      chatError(error.message);
    }
    renderModes();
  }

  // ---- the player ----

  function setSlate(text) {
    if (!ch) return;
    if (ch.live && text === undefined) return void (slate.hidden = true);
    slate.hidden = false;
    fill(slate, h("div", {},
      h("img", { src: "/img/bustin/icon.svg", alt: "" }),
      h("p", {}, text ?? (ch.disabled ? "This channel is turned off." : `${ch.streamer} is offline.`)),
      !ch.live && !ch.owner && !ch.following ? h("p", { class: "bt-small" }, "Follow to get a desktop alert when they go live.") : null));
  }

  async function startVideo() {
    clearTimeout(renewTimer);
    clearTimeout(retryTimer);
    if (closed || !ch?.live) return;
    setSlate("Tuning in…");
    let stream;
    try {
      stream = await api(`/api/bustin/stream?name=${encodeURIComponent(name)}`);
    } catch {
      setSlate("Can't reach PolfOS. Trying again…");
      retryTimer = setTimeout(startVideo, RETRY_MS);
      return;
    }
    if (closed) return;
    const Hls = window.Hls;
    if (!Hls?.isSupported()) return setSlate("This browser can't play the stream. Use a current Chrome, Edge, Firefox or Safari.");
    hls?.destroy();
    hls = new Hls({
      xhrSetup: (xhr) => xhr.setRequestHeader("Authorization", `Bearer ${stream.token}`),
      liveSyncDurationCount: 3,
      enableWorker: true,
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setSlate();
      void play();
    });
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) return hls.recoverMediaError();
      setSlate(data.response?.code === 404 ? "Waiting for the stream…" : "Lost the stream. Reconnecting…");
      hls.destroy();
      hls = undefined;
      retryTimer = setTimeout(startVideo, RETRY_MS);
    });
    hls.loadSource(stream.url);
    hls.attachMedia(video);
    renewTimer = setTimeout(startVideo, Math.max(60_000, stream.expiresAt - Date.now() - RENEW_BEFORE_MS));
  }

  function stopVideo() {
    clearTimeout(renewTimer);
    clearTimeout(retryTimer);
    hls?.destroy();
    hls = undefined;
    video.removeAttribute("src");
    setSlate();
  }

  async function play() {
    video.volume = sound.level("tv") * sound.level("master");
    try {
      await video.play();
    } catch {
      // Browsers block sound until the viewer clicks. Start silently and offer it.
      video.muted = true;
      await video.play().catch(() => {});
    }
    updateMute();
  }

  function toggleMute() {
    sound.click();
    video.muted = !video.muted;
    if (!video.muted) void video.play().catch(() => {});
    updateMute();
  }

  function updateMute() {
    muteBtn.textContent = video.muted ? "🔇 Click for sound" : "🔊 Sound on";
    muteBtn.classList.toggle("go", video.muted);
  }

  async function beat() {
    if (!ch?.live || video.paused) return;
    try {
      const r = await api("/api/bustin/watching", { channel: name });
      ch.viewers = r.viewers;
    } catch {}
  }

  // ---- chat ----

  function startChat() {
    void api(`/api/bustin/chat?channel=${encodeURIComponent(name)}`).then((list) => {
      for (const l of list) addLine(l);
      lines.scrollTop = lines.scrollHeight;
    }).catch(() => {});
    es = new EventSource(`/api/bustin/chat/events?channel=${encodeURIComponent(name)}`);
    es.addEventListener("chat", (e) => addLine(JSON.parse(e.data)));
    es.addEventListener("delete", (e) => lines.querySelector(`[data-id="${JSON.parse(e.data).id}"]`)?.remove());
    es.addEventListener("purge", (e) => {
      const { userId } = JSON.parse(e.data);
      for (const li of lines.querySelectorAll(`[data-user="${userId}"]`)) if (li.classList.contains("message")) li.remove();
    });
    es.addEventListener("splat", (e) => splats.push(JSON.parse(e.data)));
    es.addEventListener("sub", () => sound.notify());
    es.addEventListener("live", () => void load());
    es.addEventListener("modes", (e) => {
      if (!ch) return;
      ch.modes = JSON.parse(e.data);
      renderModes();
    });
  }

  function addLine(l) {
    if (lines.querySelector(`[data-id="${l.id}"]`)) return;
    const stick = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 40;
    const nameEl = l.userId
      ? h("button", { class: "bt-name", type: "button", style: `color:${colourOf(l.userId)}`, onclick: (e) => openPopup(e, l) }, l.name)
      : h("b", {}, l.name);
    const badges = l.badges.map((b) => h("span", { class: `bt-badge ${b}`, title: BADGES[b][1] }, BADGES[b][0]));
    let body;
    if (l.kind === "donation") {
      body = [h("img", { class: "bt-mini-ball", src: "/img/bustin/spitball.svg", alt: "" }), badges, nameEl, ` busted ${chips(l.amount)} chips! `, l.body ? withEmotes(l.body, l.emotes) : null];
    } else if (l.kind === "sub") {
      body = ["★ ", badges, nameEl, " subscribed for the rest of the season!"];
    } else if (l.kind === "notice") {
      body = [l.body];
    } else {
      body = [badges, nameEl, ": ", emoteButtons(withEmotes(l.body, l.emotes))];
    }
    lines.append(h("li", { class: l.kind, dataset: { id: l.id, user: l.userId ?? "" } }, body));
    while (lines.children.length > CHAT_KEEP) lines.firstChild.remove();
    if (stick) lines.scrollTop = lines.scrollHeight;
  }

  /** Emotes in chat can be clicked to report them. */
  function emoteButtons(parts) {
    return parts.map((p) => p instanceof HTMLImageElement
      ? h("button", { class: "bt-emote-btn", type: "button", title: p.alt, onclick: (e) => openEmotePopup(e, p) }, p)
      : p);
  }

  async function say() {
    const body = input.value.trim();
    if (!body) return;
    input.disabled = true;
    try {
      await api("/api/bustin/chat/say", { channel: name, body });
      input.value = "";
      chatError(null);
      picker.hidden = true;
    } catch (error) {
      chatError(error.status === 401 ? "Your session ended. Log in again." : error.message);
    } finally {
      input.disabled = false;
      input.focus();
    }
  }

  function insertEmote(code) {
    sound.click();
    const v = input.value;
    input.value = `${v}${v && !v.endsWith(" ") ? " " : ""}${code} `;
    input.focus();
  }

  function chatError(text) {
    chatErr.textContent = text ?? "";
    if (text) sound.error();
  }

  // ---- name and emote popups ----

  function place(e) {
    const box = el.getBoundingClientRect();
    popup.style.left = `${Math.min(e.clientX - box.left, box.width - 190)}px`;
    popup.style.top = `${e.clientY - box.top + 8}px`;
    popup.hidden = false;
  }

  function openPopup(e, l) {
    if (!ch) return;
    const mod = ch.canModerate && !l.badges.includes("streamer");
    const act = (label, fn) => h("button", { type: "button", onclick: async () => {
      popup.hidden = true;
      try {
        await fn();
      } catch (error) {
        chatError(error.message);
      }
    } }, label);
    fill(popup,
      h("div", { class: "bt-popup-head", style: `color:${colourOf(l.userId)}` }, l.name),
      l.badges.length ? h("div", { class: "bt-small" }, l.badges.map((b) => BADGES[b][1]).join(" · ")) : null,
      mod ? [
        act("🗑 Delete message", () => api("/api/bustin/chat/delete", { channel: name, id: l.id })),
        ch.timeouts.map((s) => act(`⏱ Timeout ${s >= 3600 ? `${s / 3600} h` : `${s / 60} min`}`, () =>
          api("/api/bustin/chat/timeout", { channel: name, userId: l.userId, seconds: s }))),
        act("⛔ Ban from chat", () => api("/api/bustin/chat/ban", { channel: name, userId: l.userId, on: true })),
      ] : null,
      h("button", { type: "button", onclick: () => (popup.hidden = true) }, "Close"));
    place(e);
  }

  function openEmotePopup(e, img) {
    const id = Number(img.src.split("/").pop());
    const reason = h("input", { maxlength: 200, placeholder: "What's wrong with it?", "aria-label": "Reason" });
    const note = h("div", { class: "bt-small" });
    fill(popup,
      h("div", { class: "bt-popup-head" }, img.cloneNode(), " ", h("code", {}, img.alt)),
      reason,
      h("button", { type: "button", onclick: async () => {
        try {
          await api("/api/bustin/emote/report", { id, reason: reason.value });
          note.textContent = "Thanks. The PolfOS admins will take a look.";
        } catch (error) {
          note.textContent = error.message;
        }
      } }, "⚑ Report emote"),
      note,
      h("button", { type: "button", onclick: () => (popup.hidden = true) }, "Close"));
    place(e);
  }

  // ---- follow, subscribe, Bustin On ----

  async function follow() {
    sound.click();
    try {
      const r = await api("/api/bustin/follow", { channel: name, on: !ch.following });
      ch.following = r.following;
      ch.followers += r.following ? 1 : -1;
      render();
    } catch (error) {
      chatError(error.message);
    }
  }

  function openDialog(title, ...body) {
    fill(dialog, h("div", { class: "bt-dialog", role: "dialog", "aria-label": title },
      h("div", { class: "bt-dialog-title" }, title, h("button", { type: "button", "aria-label": "Close", onclick: () => (dialog.hidden = true) }, "×")),
      h("div", { class: "bt-dialog-body" }, ...body)));
    dialog.hidden = false;
  }

  const cutNote = () => ch.give.cutBp ? `${ch.streamer} gets ${100 - ch.give.cutBp / 100}%; the house keeps ${ch.give.cutBp / 100}%.` : `${ch.streamer} gets it all.`;
  const allowanceNote = () => ch.give.allowance === null ? "" : ` You can give ${chips(ch.give.allowance)} more today.`;

  function subDialog() {
    sound.click();
    if (!ch.sub.season) return openDialog("Subscribe", h("p", {}, "The casino is between seasons, so subs are closed until the next one starts."));
    const err = h("p", { class: "bt-error", role: "status" });
    const ends = new Date(ch.sub.season.endsAt).toLocaleDateString(undefined, { month: "long", day: "numeric" });
    openDialog(`Subscribe to ${ch.streamer}`,
      h("p", {}, "One payment of ", h("b", {}, `${chips(ch.sub.price)} chips`), ` covers the rest of ${ch.sub.season.name} (until ${ends}).`),
      h("ul", {}, h("li", {}, "★ Sub badge in chat"), h("li", {}, `${ch.streamer}'s sub emotes, in every Bustin.tv chat`), h("li", {}, "Chat when the channel is in sub-only mode")),
      h("p", { class: "bt-small" }, `You have ${chips(ch.give.balance)} chips. ${cutNote()}${allowanceNote()}`),
      err,
      h("button", { class: "bt-btn sub", type: "button", onclick: async () => {
        try {
          const r = await api("/api/bustin/subscribe", { channel: name });
          sound.coins();
          ch.give.balance = r.balance;
          dialog.hidden = true;
          await load();
        } catch (error) {
          err.textContent = error.message;
          sound.error();
        }
      } }, `★ Subscribe for ${chips(ch.sub.price)} chips`));
  }

  function bustDialog() {
    sound.click();
    const amount = h("input", { type: "number", min: ch.give.minDonation, step: 1, value: Math.max(ch.give.minDonation, 500), "aria-label": "Chips" });
    const message = h("input", { maxlength: 200, placeholder: "Your message (shown on stream)", "aria-label": "Message" });
    const err = h("p", { class: "bt-error", role: "status" });
    const quick = [100, 500, 1_000, 5_000, 10_000].filter((n) => n >= ch.give.minDonation)
      .map((n) => h("button", { class: "bt-btn small", type: "button", onclick: () => (amount.value = n) }, chips(n)));
    openDialog(`Bustin On ${ch.streamer}`,
      h("div", { class: "bt-bust-head" }, h("img", { src: "/img/bustin/splat.svg", alt: "" }),
        h("p", {}, "Send chips and a spitball splats right on the stream with your name and message.")),
      h("label", { class: "bt-field" }, "Chips ", amount), h("div", { class: "bt-quick" }, quick),
      h("label", { class: "bt-field" }, "Message ", message),
      h("p", { class: "bt-small" }, `You have ${chips(ch.give.balance)} chips. Smallest: ${chips(ch.give.minDonation)}. ${cutNote()}${allowanceNote()}`),
      err,
      h("button", { class: "bt-btn bust", type: "button", onclick: async () => {
        try {
          const r = await api("/api/bustin/donate", { channel: name, amount: Number(amount.value), message: message.value });
          sound.coins();
          ch.give.balance = r.balance;
          if (ch.give.allowance !== null) ch.give.allowance -= r.donation.amount;
          dialog.hidden = true;
        } catch (error) {
          err.textContent = error.message;
          sound.error();
        }
      } }, h("img", { src: "/img/bustin/spitball.svg", alt: "" }), " Bust it!"));
  }

  // ---- the page ----

  input.addEventListener("keydown", (e) => e.key === "Enter" && void say());
  video.addEventListener("click", () => video.muted && toggleMute());

  const el = h("div", { class: "bt-channel-wrap" },
    frame(nav, "",
      h("div", { class: "bt-channel" },
        h("div", { class: "bt-stage" },
          info,
          player,
          h("div", { class: "bt-under" }, h("div", { class: "bt-controls" }, muteBtn, fullBtn), actions),
          about),
        h("aside", { class: "bt-chat" },
          h("div", { class: "bt-chat-head" }, "Chat"),
          modeBar,
          lines,
          picker,
          chatErr,
          h("div", { class: "bt-chat-input" }, emoteBtn, input, sendBtn)))),
    dialog,
    popup);

  beatTimer = setInterval(() => void beat(), BEAT_MS);
  clockTimer = setInterval(() => {
    const up = el.querySelector(".bt-uptime");
    if (up && ch?.live) up.textContent = since(Date.now() - ch.startedAt);
  }, 30_000);
  void load();

  return {
    el,
    close: () => {
      closed = true;
      clearTimeout(refreshTimer);
      clearInterval(beatTimer);
      clearInterval(clockTimer);
      es?.close();
      stopVideo();
      splats.clear();
    },
  };
}

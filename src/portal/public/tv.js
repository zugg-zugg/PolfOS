// The PolfwackTV app: the stream, what's playing, what's next, the vote to skip,
// reporting a broken video, the lobby chat room everyone watching shares, and the
// Channels menu. Each playlist is a channel; changing it changes it for everyone.
// The video comes from the relay, which needs a token from /api/stream on every request.

import { api, clock, duration, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const POLL_MS = 3_000;
const WATCHING_MS = 20_000;
/** Renew the token this long before it runs out. The relay ends the session at expiry. */
const RENEW_BEFORE_MS = 30_000;
const RETRY_MS = 5_000;
const LOBBY_MAX = 1000;
const LOBBY_SHOWN = 200;
/** Two presses of Enter this close together count as a double press. */
const DOUBLE_ENTER_MS = 500;
/** Must match the portal's list. */
const REPORT_REASONS = ["Won't play", "Wrong video", "Audio out of sync", "Inappropriate", "Other"];

/**
 * Builds the app. `logo()` makes the theme's logo image.
 * Returns { el, close }.
 */
export function createTv({ logo, onSignedOut }) {
  const video = h("video", { playsinline: true, autoplay: true, "aria-label": "PolfwackTV stream" });
  const overlay = h("div", { class: "screen-overlay" }, "Tuning in…");
  const screen = h("div", { class: "screen" }, video, overlay);

  const marqueeTitle = h("div", { class: "marquee-title" }, "PolfwackTV");
  const live = h("span", { class: "live-dot off" }, "OFFLINE");
  const volume = h("input", { type: "range", min: 0, max: 1, step: 0.05, value: localStorage.getItem("pwtv.volume") ?? 0.8, "aria-label": "Volume" });
  const mute = h("button", { class: "btn", type: "button", title: "Mute (M)" }, "Mute");

  // ---- channels: a menu of playlists, plus the whole library on shuffle ----
  const kicker = h("div", { class: "marquee-kicker" }, "Now showing");
  const channelList = h("ul", { class: "channel-list", role: "menu" });
  const channelMessage = h("div", { class: "channel-message", role: "status" });
  const channelMenu = h("div", { class: "channel-menu", hidden: true },
    h("div", { class: "channel-menu-title" }, "Channels"), channelList, channelMessage);
  const channelButton = h("button", { class: "btn", type: "button", "aria-haspopup": "menu", "aria-expanded": "false", onclick: toggleChannels }, "Channels \u25BE");

  // ---- the side panel can be hidden, so the picture fills the window ----
  const panelBadge = h("span", { class: "tab-badge", hidden: true });
  const panelButton = h("button", { class: "btn", type: "button", onclick: () => setTheater(!theater, true) });

  const nowTitle = h("div", { class: "now-title" }, "…");
  const bar = h("div");
  const progress = h("div", { class: "progress", role: "progressbar", "aria-label": "Progress of this video" }, bar);
  const times = h("div", { class: "muted" });
  const status = h("div", { class: "muted" });
  const showtimes = h("ol", { class: "showtimes" });
  const viewers = h("b", {}, "0");
  const watched = h("div", { class: "muted" });
  const voteButton = h("button", { class: "btn", type: "button", onclick: vote }, "Vote to skip");
  const voteCount = h("div", { class: "count muted" });
  const voteMessage = h("div", { class: "count", role: "status" });
  const reportButton = h("button", { class: "btn", type: "button", onclick: openReport }, "Report a problem…");
  const reportForm = h("form", { class: "report-form", hidden: true, onsubmit: (e) => { e.preventDefault(); void report(); } });

  // ---- the lobby: a tab beside the show info ----
  const lobbyList = h("ol", { class: "lobby-list", "aria-live": "polite", "aria-label": "Lobby messages" });
  const lobbyInput = h("input", { type: "text", maxlength: LOBBY_MAX, placeholder: "Say something to the room…", "aria-label": "Message the lobby" });
  const lobbySend = h("button", { class: "btn", type: "submit" }, "Send");
  const lobbyForm = h("form", { class: "lobby-form", onsubmit: (e) => { e.preventDefault(); void say(); } }, lobbyInput, lobbySend);
  const lobbyBadge = h("span", { class: "tab-badge", hidden: true });
  const infoTab = h("button", { class: "tv-tab active", type: "button", role: "tab", "aria-selected": "true", onclick: () => showTab("info") }, "Now showing");
  const lobbyTab = h("button", { class: "tv-tab", type: "button", role: "tab", "aria-selected": "false", onclick: () => showTab("lobby") }, "Lobby", lobbyBadge);

  const el = h("div", { class: "tv" },
    h("div", { class: "tv-main" },
      h("div", { class: "marquee" },
        h("div", { class: "bulbs top" }),
        logo(),
        h("div", { class: "marquee-text" }, kicker, marqueeTitle),
        h("div", { class: "bulbs bottom" }),
      ),
      screen,
      h("div", { class: "controls" },
        live,
        h("span", { class: "channel-picker" }, channelButton, channelMenu),
        h("span", { class: "spacer" }),
        mute,
        volume,
        h("button", { class: "btn", type: "button", onclick: () => restart(true) }, "Reload"),
        h("button", { class: "btn", type: "button", title: "Full screen (press Enter twice; Esc to leave)", onclick: fullscreen }, "Full screen"),
        panelButton,
      ),
    ),
    h("aside", { class: "tv-side" },
      h("div", { class: "tv-tabs", role: "tablist" }, infoTab, lobbyTab),
      h("div", { class: "tv-pane info", role: "tabpanel" },
        h("fieldset", { class: "group" }, h("legend", {}, "Now showing"), nowTitle, progress, times, status),
        h("fieldset", { class: "group" }, h("legend", {}, "Coming up"), showtimes),
        h("fieldset", { class: "group" }, h("legend", {}, "In the audience"),
          h("div", { class: "stat" }, viewers, h("span", {}, "watching")), watched),
        h("fieldset", { class: "group vote" }, h("legend", {}, "Not feeling it?"), voteButton, voteCount, voteMessage,
          reportButton, reportForm),
      ),
      h("div", { class: "tv-pane lobby", role: "tabpanel", hidden: true }, lobbyList, lobbyForm),
    ),
  );

  let hls;
  let closed = false;
  let renewTimer;
  let retryTimer;
  let now = null;
  let nowAt = 0;

  // ---- the stream ----

  function setOverlay(text, action) {
    if (text === null) return void (overlay.hidden = true);
    overlay.hidden = false;
    fill(overlay, h("div", {}, text, action ? h("div", {}, action) : null));
  }

  async function start() {
    clearTimeout(renewTimer);
    clearTimeout(retryTimer);
    if (closed) return;
    let stream;
    try {
      stream = await api("/api/stream");
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      setOverlay("Can't reach PolfOS. Trying again…");
      retryTimer = setTimeout(start, RETRY_MS);
      return;
    }
    if (closed) return;
    const Hls = window.Hls;
    if (!Hls?.isSupported()) {
      setOverlay("This browser can't play the stream. Use a current Chrome, Edge, Firefox or Safari (iOS 17.1 or later).");
      return;
    }
    hls?.destroy();
    hls = new Hls({
      // Every request to the relay carries the viewer's token.
      xhrSetup: (xhr) => xhr.setRequestHeader("Authorization", `Bearer ${stream.token}`),
      // Stay 5 segments (10 seconds) behind live, so a short slowdown on the
      // viewer's connection is covered by the buffer instead of freezing the picture.
      liveSyncDurationCount: 5,
      enableWorker: true,
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      setOverlay(null);
      play();
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR) return hls.recoverMediaError();
      const code = data.response?.code;
      setOverlay(code === 404 ? "The stream is between shows. Back shortly…" : "Lost the stream. Reconnecting…");
      hls.destroy();
      hls = undefined;
      retryTimer = setTimeout(start, code === 401 ? 0 : RETRY_MS);
    });
    hls.loadSource(stream.url);
    hls.attachMedia(video);
    renewTimer = setTimeout(start, Math.max(60_000, stream.expiresAt - Date.now() - RENEW_BEFORE_MS));
  }

  function restart(manual) {
    if (manual) sound.click();
    setOverlay("Tuning in…");
    void start();
  }

  async function play() {
    video.volume = sound.level("tv") * sound.level("master");
    try {
      await video.play();
    } catch {
      // Browsers block sound until the viewer clicks. Start silently and offer it.
      video.muted = true;
      updateMute();
      await video.play().catch(() => {});
      setOverlay(null);
    }
  }

  function updateMute() {
    mute.textContent = video.muted ? "Unmute" : "Mute";
    mute.title = `${mute.textContent} (M)`;
  }
  function toggleMute() {
    video.muted = !video.muted;
    updateMute();
  }
  mute.addEventListener("click", toggleMute);
  // The taskbar mixer: its TV slider and master volume, and mute.
  const fromMixer = () => {
    volume.value = String(sound.level("tv"));
    video.volume = sound.level("tv") * sound.level("master");
    if (!sound.soundOn()) video.muted = true;
    updateMute();
  };
  window.addEventListener("pwtv:volume", fromMixer);
  volume.addEventListener("input", () => {
    video.muted = false;
    sound.setLevel("tv", volume.value); // tells the mixer, which calls fromMixer
  });

  function fullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else enterFullscreen();
  }
  function enterFullscreen() {
    if (document.fullscreenElement) return;
    if (screen.requestFullscreen) void screen.requestFullscreen().catch(() => {});
    else video.webkitEnterFullscreen?.();
  }

  // ---- keyboard: M mutes and unmutes, Enter twice goes full screen, Esc leaves ----

  let lastEnter = 0;
  /** Only while the TV is the window in front, or is full screen. */
  function tvInFront() {
    if (document.fullscreenElement && el.contains(document.fullscreenElement)) return true;
    const win = el.closest(".window");
    return !!win && !win.hidden && !win.classList.contains("inactive");
  }
  function onKey(e) {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.altKey || e.metaKey || !tvInFront()) return;
    const t = e.target;
    // Typing in the lobby or any other box is never a shortcut.
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest("textarea, select, input:not([type=range])"))) return;
    if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      toggleMute();
    } else if (e.key === "Enter") {
      // Enter on a focused button or link presses it; leave that alone.
      if (t instanceof HTMLElement && t.closest("button, a, summary")) return;
      if (e.timeStamp - lastEnter < DOUBLE_ENTER_MS) {
        lastEnter = 0;
        e.preventDefault();
        enterFullscreen();
      } else {
        lastEnter = e.timeStamp;
      }
    } else if (e.key === "Escape" && document.fullscreenElement) {
      // Most browsers leave full screen on Esc by themselves; this covers the rest.
      void document.exitFullscreen();
    }
  }
  document.addEventListener("keydown", onKey);

  // ---- what's on ----

  async function poll() {
    try {
      now = await api("/api/now");
      nowAt = Date.now();
      render();
    } catch (error) {
      if (error.status === 401) onSignedOut();
    }
  }

  function render() {
    if (!now) return;
    const t = now.title ?? "Nothing is playing";
    marqueeTitle.textContent = t;
    kicker.textContent = `Now showing on ${channelName(now.playlist)}`;
    nowTitle.textContent = t;
    live.className = `live-dot${now.online ? "" : " off"}`;
    live.textContent = now.online ? "LIVE" : "OFFLINE";
    const position = now.position + (now.paused || !now.online ? 0 : (Date.now() - nowAt) / 1000);
    if (now.duration) {
      bar.style.width = `${Math.min(100, (position / now.duration) * 100)}%`;
      times.textContent = `${clock(position)} of ${clock(now.duration)}`;
    } else {
      bar.style.width = "0%";
      times.textContent = now.title ? clock(position) : "";
    }
    status.textContent = !now.online
      ? "The projector is off. It picks up where it left off."
      : now.paused ? "Intermission (paused)" : now.commercial ? "We'll be right back after these messages." : now.playlist ? `Playlist: ${now.playlist}` : "Shuffling the whole library";
    fill(showtimes, now.upNext.length === 0
      ? h("li", {}, h("span", {}, ""), h("span", { class: "muted" }, "Picked at random when this ends"))
      : now.upNext.map((title, i) => h("li", {}, h("span", {}, i === 0 ? "Next" : `+${i}`), h("span", {}, title))));
    viewers.textContent = String(now.viewers);
    voteButton.disabled = now.votes.mine || !now.title;
    voteButton.textContent = now.votes.mine ? "You voted to skip" : "Vote to skip";
    voteCount.textContent = `${now.votes.votes} of ${now.votes.needed} votes`;
  }

  async function vote() {
    sound.click();
    try {
      const r = await api("/api/vote-skip", {});
      voteMessage.textContent = r.passed ? "Vote passed: skipping." : `${r.votes} of ${r.needed} votes.`;
      if (r.passed) sound.notify();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      voteMessage.textContent = error.message;
      sound.error();
    }
    void poll();
  }

  // ---- channels ----

  const channelName = (playlist) => playlist ?? "Shuffle";

  async function toggleChannels() {
    sound.click();
    if (!channelMenu.hidden) return closeChannels();
    channelMenu.hidden = false;
    channelButton.setAttribute("aria-expanded", "true");
    channelMessage.textContent = "";
    fill(channelList, h("li", { class: "muted" }, "Loading…"));
    try {
      const { active, channels } = await api("/api/channels");
      const all = [{ name: null, size: null }, ...channels];
      fill(channelList, all.map((c, i) => h("li", { role: "none" },
        h("button", {
          type: "button",
          role: "menuitemradio",
          "aria-checked": String(c.name === active),
          class: c.name === active ? "on" : "",
          onclick: () => changeChannel(c.name),
        },
        h("span", { class: "channel-number" }, String(i + 1).padStart(2, "0")),
        h("span", { class: "channel-name" }, channelName(c.name)),
        h("span", { class: "muted" }, c.size === null ? "whole library" : `${c.size} videos`)))));
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      fill(channelList, h("li", { class: "muted" }, error.message));
    }
  }

  function closeChannels() {
    channelMenu.hidden = true;
    channelButton.setAttribute("aria-expanded", "false");
  }

  async function changeChannel(name) {
    sound.click();
    try {
      await api("/api/channel", { name });
      closeChannels();
      sound.notify();
      void poll();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      channelMessage.textContent = error.message;
      sound.error();
    }
  }

  const onOutside = (e) => {
    if (!channelMenu.hidden && !e.target.closest?.(".channel-picker")) closeChannels();
  };
  document.addEventListener("pointerdown", onOutside);

  // ---- hiding the side panel ----

  let theater = false;

  function setTheater(on, manual) {
    if (manual) sound.click();
    theater = on;
    el.classList.toggle("theater", on);
    localStorage.setItem("pwtv.theater", on ? "on" : "off");
    fill(panelButton, on ? "Show panel" : "Hide panel", panelBadge);
    panelButton.setAttribute("aria-pressed", String(on));
    if (!on && tab === "lobby") clearUnseen();
    updateBadges();
  }

  // ---- reporting a problem ----

  function openReport() {
    sound.click();
    if (!reportForm.hidden) return void (reportForm.hidden = true);
    const detail = h("input", { type: "text", name: "detail", maxlength: 300, placeholder: "What's wrong? (needed for Other)", "aria-label": "Details" });
    fill(reportForm,
      h("div", { class: "muted" }, "What's wrong with this video? It's skipped and the admins are told."),
      REPORT_REASONS.map((r, i) => h("label", { class: "report-reason" },
        h("input", { type: "radio", name: "reason", value: r, checked: i === 0 }), r)),
      detail,
      h("div", { class: "im-row" },
        h("button", { class: "btn", type: "button", onclick: () => { reportForm.hidden = true; } }, "Cancel"),
        h("button", { class: "btn primary", type: "submit" }, "Report")),
    );
    reportForm.hidden = false;
  }

  async function report() {
    const data = new FormData(reportForm);
    const reason = String(data.get("reason"));
    const detail = String(data.get("detail") ?? "").trim();
    if (reason === "Other" && !detail) return void (voteMessage.textContent = "Say what's wrong first.");
    try {
      const r = await api("/api/report", { reason, detail: detail || undefined });
      reportForm.hidden = true;
      voteMessage.textContent = r.skipped
        ? "Thanks: it's skipped, and the admins will look at it."
        : `Thanks: it's logged for the admins. You've used your ${r.limit} report skips this hour, so it keeps playing.`;
      sound.notify();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      voteMessage.textContent = error.message;
      sound.error();
    }
    void poll();
  }

  // ---- the lobby ----

  let tab = "info";
  let unseen = 0;
  const seen = new Set();

  function showTab(name) {
    sound.click();
    tab = name;
    infoTab.classList.toggle("active", name === "info");
    lobbyTab.classList.toggle("active", name === "lobby");
    infoTab.setAttribute("aria-selected", String(name === "info"));
    lobbyTab.setAttribute("aria-selected", String(name === "lobby"));
    el.querySelector(".tv-pane.info").hidden = name !== "info";
    el.querySelector(".tv-pane.lobby").hidden = name !== "lobby";
    if (name === "lobby") {
      clearUnseen();
      lobbyList.scrollTop = lobbyList.scrollHeight;
      lobbyInput.focus();
    }
  }

  function clearUnseen() {
    unseen = 0;
    updateBadges();
  }

  /** The lobby tab's count, and the same count on Show panel while the panel is hidden. */
  function updateBadges() {
    const text = unseen > 99 ? "99+" : String(unseen);
    lobbyBadge.hidden = unseen === 0;
    lobbyBadge.textContent = text;
    panelBadge.hidden = unseen === 0 || !theater;
    panelBadge.textContent = text;
  }

  function addLobby(m, quiet) {
    if (seen.has(m.id)) return;
    seen.add(m.id);
    const atBottom = lobbyList.scrollHeight - lobbyList.scrollTop - lobbyList.clientHeight < 40;
    const time = new Date(m.sentAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    lobbyList.append(m.userId === null
      ? h("li", { class: "lobby-notice" }, h("span", { class: "lobby-time" }, time), " ", m.body)
      : h("li", { class: m.userId === myId ? "mine" : "" },
          h("span", { class: "lobby-time" }, time), " ", h("b", {}, `${m.name}:`), " ", m.body));
    while (lobbyList.children.length > LOBBY_SHOWN) lobbyList.firstElementChild.remove();
    if (atBottom || m.userId === myId) lobbyList.scrollTop = lobbyList.scrollHeight;
    if (quiet || (tab === "lobby" && !theater) || m.userId === myId) return;
    unseen++;
    updateBadges();
  }

  async function say() {
    const body = lobbyInput.value.trim();
    if (!body) return;
    lobbySend.disabled = true;
    try {
      addLobby(await api("/api/lobby/say", { body }), true);
      lobbyInput.value = "";
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      addLobby({ id: `err${Date.now()}`, userId: null, body: error.message, sentAt: Date.now() }, true);
      sound.error();
    } finally {
      lobbySend.disabled = false;
      lobbyInput.focus();
    }
  }

  setTheater(localStorage.getItem("pwtv.theater") === "on", false);

  const onLobby = (e) => addLobby(e.detail, false);
  window.addEventListener("pwtv:lobby", onLobby);
  let myId = null;
  api("/api/lobby")
    .then((messages) => messages.forEach((m) => addLobby(m, true)))
    .catch(() => {});

  async function me() {
    try {
      const m = await api("/api/me");
      myId = m.id;
      watched.textContent = `You've watched ${duration(m.watchedSeconds)} here.`;
    } catch {
      // shown again next time
    }
  }

  // Counts towards watch time and the audience only while the picture is moving.
  const reportWatching = () => {
    if (!video.paused && video.readyState >= 2) void api("/api/watching", { playing: true }).catch(() => {});
  };

  const timers = [
    setInterval(poll, POLL_MS),
    setInterval(render, 1_000),
    setInterval(reportWatching, WATCHING_MS),
    setInterval(me, 5 * 60_000),
  ];
  video.addEventListener("playing", reportWatching, { once: true });
  void poll();
  void me();
  void start();

  return {
    el,
    close() {
      closed = true;
      window.removeEventListener("pwtv:volume", fromMixer);
      window.removeEventListener("pwtv:lobby", onLobby);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("keydown", onKey);
      timers.forEach(clearInterval);
      clearTimeout(renewTimer);
      clearTimeout(retryTimer);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    },
  };
}

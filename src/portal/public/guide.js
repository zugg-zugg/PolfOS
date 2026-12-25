// The TV Guide: what's on PolfwackTV now and over the next few hours, styled
// like the cable guide channels of the 90s. Times come from the server, which
// works them out from each file's length; they move when a show is skipped.

import { api, fill, h } from "./lib.js";

const POLL_MS = 15_000;
const TICK_MS = 1_000;

/** "9:30 PM" in the viewer's own time zone. */
const timeOfDay = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** "45 min", "1 hr 25 min". */
function length(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} hr ${minutes % 60} min` : `${hours} hr`;
}

export function createGuide({ onSignedOut }) {
  const channel = h("div", { class: "guide-channel" }, "…");
  const clock = h("div", { class: "guide-clock", "aria-hidden": "true" });
  const notice = h("div", { class: "guide-notice", role: "status", hidden: true });
  const list = h("ol", { class: "guide-list", "aria-label": "Schedule" });
  const ticker = h("div", { class: "guide-ticker", "aria-hidden": "true" }, h("span", {}, "PolfwackTV Guide"));
  const el = h("div", { class: "guide" },
    h("div", { class: "guide-head" },
      h("div", { class: "guide-brand" }, "PolfwackTV ", h("b", {}, "GUIDE")),
      channel,
      clock),
    notice,
    h("div", { class: "guide-scroll" }, list),
    ticker);

  let data = null;
  /** Server time minus this browser's time, so times match the server's clock. */
  let skew = 0;
  let pollTimer;
  let closed = false;
  /** The bar of the show on now, updated every second. */
  let nowBar = null;

  const serverNow = () => Date.now() + skew;

  async function poll() {
    clearTimeout(pollTimer);
    try {
      data = await api("/api/guide");
      skew = data.now - Date.now();
      render();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      showNotice("Can't reach PolfOS. Trying again…");
    }
    if (!closed) pollTimer = setTimeout(poll, POLL_MS);
  }

  function showNotice(text) {
    notice.hidden = !text;
    notice.textContent = text ?? "";
  }

  function render() {
    channel.textContent = data.channel ?? "Shuffle: the whole library";
    showNotice(!data.online ? "The projector is off. The schedule picks up where it left off."
      : data.paused ? "Intermission. Times move back while the channel is paused."
        : null);
    nowBar = null;
    if (data.entries.length === 0) {
      fill(list, h("li", { class: "guide-empty" }, "Nothing scheduled yet. The next show is picked when this one ends."));
    } else {
      fill(list, data.entries.map(row));
    }
    const next = data.entries.find((e) => !e.now && e.kind === "show");
    fill(ticker, h("span", {}, next
      ? `Coming up${next.start ? ` at ${timeOfDay(next.start)}` : ""}: ${next.title}  ★  Stay tuned to PolfwackTV`
      : "Stay tuned to PolfwackTV"));
    tick();
  }

  function row(e) {
    const time = e.now ? "ON NOW" : e.start === null ? "--:--" : timeOfDay(e.start);
    const span = e.start !== null && e.end !== null ? length(e.end - e.start) : "";
    const li = h("li", { class: `guide-row ${e.kind}${e.now ? " now" : ""}` },
      h("span", { class: "guide-time" }, time),
      h("span", { class: "guide-title" }, e.title, e.now && e.end !== null ? h("small", {}, ` until ${timeOfDay(e.end)}`) : null),
      h("span", { class: "guide-length" }, span));
    if (e.now && e.start !== null && e.end !== null) {
      const bar = h("div");
      nowBar = { bar, start: e.start, end: e.end };
      li.append(h("div", { class: "guide-progress", role: "progressbar", "aria-label": "Progress of the show on now" }, bar));
    }
    return li;
  }

  function tick() {
    clock.textContent = timeOfDay(serverNow());
    if (nowBar && !data?.paused) {
      const done = (serverNow() - nowBar.start) / (nowBar.end - nowBar.start);
      nowBar.bar.style.width = `${Math.max(0, Math.min(100, done * 100))}%`;
      // Past the end: the next show has started, so fetch the new schedule, once.
      if (done >= 1 && !nowBar.refreshed) {
        nowBar.refreshed = true;
        void poll();
      }
    }
  }

  const ticking = setInterval(tick, TICK_MS);
  void poll();

  return {
    el,
    close() {
      closed = true;
      clearTimeout(pollTimer);
      clearInterval(ticking);
    },
  };
}

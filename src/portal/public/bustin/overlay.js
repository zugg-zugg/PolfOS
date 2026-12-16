// The Bustin.tv OBS overlay: an OBS Browser Source that shows Bustin On splats
// in the stream itself. The link's #key (from the dashboard) opens the channel's
// splat stream; no login is needed. Text is always added as text, never as HTML.

import { h } from "/lib.js";
import { createSplatLayer } from "/bustin-splat.js";

const key = location.hash.slice(1);
const layer = createSplatLayer();
const status = h("div", { class: "bt-overlay-status" });
document.body.append(layer.el, status);

function show(text) {
  status.textContent = text ?? "";
  status.hidden = !text;
}

if (!/^[\w-]{20,100}$/.test(key)) {
  show("Bustin.tv overlay: this link is missing its key. Copy it again from your dashboard.");
} else {
  const events = new EventSource(`/bustin/overlay/events?key=${encodeURIComponent(key)}`);
  events.addEventListener("open", () => show(null));
  events.addEventListener("splat", (e) => layer.push(JSON.parse(e.data)));
  events.addEventListener("error", () => {
    // A wrong key gets a 404, and EventSource gives up: say so.
    if (events.readyState === EventSource.CLOSED) show("Bustin.tv overlay: this link doesn't work any more. Make a new one on your dashboard.");
  });
}

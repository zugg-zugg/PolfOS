// Bustin.tv's dashboard (http://www.bustin.tv/dashboard): make your channel,
// get your stream key and OBS settings, the overlay link, title and category,
// sub price, emotes, mods, bans, and your past broadcasts. Text is always added
// as text, never as HTML.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";
import { chips } from "./bustin-splat.js";
import { ago, frame, HOME, since } from "./bustin.js";

const OBS = [
  ["Service", "Custom…"],
  ["Encoder", "x264, or NVIDIA NVENC H.264"],
  ["B-frames", "0 (x264 options: bframes=0)"],
  ["Rate control", "CBR, 2500–4500 Kbps"],
  ["Keyframe interval", "2 s"],
  ["Audio", "AAC, 160 Kbps"],
  ["Resolution", "1280×720 or 1920×1080, 30 fps"],
];

const REASONS = { ended: "ended", kicked: "dropped", "key-reset": "key reset", admin: "ended by an admin" };

export function createDashboard(nav) {
  const body = h("div", { class: "bt-dash" }, h("p", {}, "Loading…"));
  const el = frame(nav, "dashboard", body);
  let d = null;
  let timer;

  async function load() {
    clearTimeout(timer);
    try {
      d = await api("/api/bustin/dashboard");
      fill(body, d.channel ? dashboard() : createForm());
    } catch (error) {
      fill(body, h("p", { class: "bt-error" }, error.message));
    }
    // Live state and viewers change on their own.
    if (d?.channel) timer = setTimeout(() => void refreshStatus(), 15_000);
  }

  async function refreshStatus() {
    try {
      const next = await api("/api/bustin/dashboard");
      if (next.channel && d.channel && next.channel.live !== d.channel.live) {
        d = next;
        fill(body, dashboard());
      } else if (next.channel) {
        d.channel = next.channel;
        const s = body.querySelector(".bt-status");
        if (s) s.replaceWith(status());
      }
    } catch {}
    timer = setTimeout(() => void refreshStatus(), 15_000);
  }

  const box = (title, ...content) => h("fieldset", { class: "bt-box bt-fs" }, h("legend", {}, title), ...content);
  const note = () => h("span", { class: "bt-note", role: "status" });
  const say = (n, text, ok = true) => {
    n.textContent = text;
    n.classList.toggle("bt-error", !ok);
    if (!ok) sound.error();
  };

  const copyButton = (text) => h("button", { class: "bt-btn small", type: "button", onclick: async (e) => {
    sound.click();
    try {
      await navigator.clipboard.writeText(text());
      e.target.textContent = "Copied!";
    } catch {
      e.target.textContent = "Select and copy it";
    }
    setTimeout(() => (e.target.textContent = "Copy"), 2_000);
  } }, "Copy");

  /** A secret shown once, with Show and Copy. */
  function secret(label, value, warning) {
    const field = h("input", { class: "bt-secret", type: "password", value, readonly: true, "aria-label": label });
    return h("div", { class: "bt-secret-box" },
      h("div", { class: "bt-field" }, h("b", {}, label), field,
        h("button", { class: "bt-btn small", type: "button", onclick: (e) => {
          field.type = field.type === "password" ? "text" : "password";
          e.target.textContent = field.type === "password" ? "Show" : "Hide";
        } }, "Show"),
        copyButton(() => value)),
      h("p", { class: "bt-warn" }, warning));
  }

  const overlayUrl = (key) => `${window.location.origin}/bustin/overlay.html#${key}`;

  // ---- no channel yet ----

  function createForm() {
    const name = h("input", { maxlength: 25, placeholder: "yourname", pattern: "[a-z0-9_]{3,25}", "aria-label": "Channel name" });
    const title = h("input", { maxlength: 140, placeholder: "What are you streaming?", "aria-label": "Title" });
    const category = h("select", { "aria-label": "Category" }, d.categories.map((c) => h("option", { value: c }, c)));
    const n = note();
    name.addEventListener("input", () => (name.value = name.value.toLowerCase().replace(/[^a-z0-9_]/g, "")));
    return [
      box("Start your channel",
        h("p", {}, "Anyone on PolfOS can go live. Pick your channel name: it's your address, ",
          h("code", {}, "http://www.bustin.tv/yourname"), ", and it can't be changed later."),
        h("label", { class: "bt-field" }, h("b", {}, "Channel name"), name, h("span", { class: "bt-small" }, "3–25 letters, numbers or _")),
        h("label", { class: "bt-field" }, h("b", {}, "Title"), title),
        h("label", { class: "bt-field" }, h("b", {}, "Category"), category),
        h("button", { class: "bt-btn go", type: "button", onclick: async () => {
          try {
            const r = await api("/api/bustin/channel/create", { name: name.value, title: title.value, category: category.value });
            sound.coins();
            d = await api("/api/bustin/dashboard");
            fill(body, h("div", { class: "bt-welcome" },
              box("Your channel is ready!",
                h("p", {}, "Your channel is at ", nav.link(`${HOME}${r.name}`, `http://www.bustin.tv/${r.name}`), "."),
                h("p", {}, h("b", {}, "Copy these now."), " They're only shown this once. You can make new ones any time."),
                secret("Stream key", r.streamKey, "Paste it in OBS → Settings → Stream → Stream Key. Never show it on stream: anyone with it can stream as you."),
                secret("Overlay link", overlayUrl(r.overlayKey), "Add it in OBS as a Browser Source, so Bustin On splats show in your stream.")),
              dashboard()));
          } catch (error) {
            say(n, error.message, false);
          }
        } }, "Make my channel"), n),
      box("How it works",
        h("ol", {},
          h("li", {}, "Make your channel here."),
          h("li", {}, "Put the server and stream key in OBS, then press Start Streaming."),
          h("li", {}, "Viewers watch at your address, chat, follow, sub and bust you with chips."))),
    ];
  }

  // ---- the dashboard ----

  function status() {
    const c = d.channel;
    return h("div", { class: `bt-status ${c.live ? "live" : ""}` },
      c.live
        ? [h("span", { class: "bt-live-badge" }, "LIVE"), ` for ${since(Date.now() - c.startedAt)} · ${c.viewers} watching · `]
        : [h("b", {}, "Offline. "), `Last live ${ago(c.lastLiveAt)}. Start streaming in OBS to go live. · `],
      nav.link(`${HOME}${c.name}`, "View my channel »"),
      c.disabled ? h("p", { class: "bt-error" }, "The PolfOS admins have turned your channel off, so it can't go live.") : null);
  }

  function dashboard() {
    const c = d.channel;
    return [
      h("h2", {}, `Dashboard: ${c.name}`),
      status(),
      h("div", { class: "bt-dash-cols" },
        h("div", {}, streamBox(), overlayBox(), infoBox(), subBox()),
        h("div", {}, emoteBox(), modBox(), banBox(), logBox(), broadcastBox())),
    ];
  }

  function streamBox() {
    const slot = h("div");
    const n = note();
    return box("Stream setup (OBS)",
      h("div", { class: "bt-field" }, h("b", {}, "Server"), h("input", { value: d.rtmpUrl, readonly: true, "aria-label": "Server" }), copyButton(() => d.rtmpUrl)),
      h("div", { class: "bt-field" }, h("b", {}, "Stream key"), h("span", { class: "bt-small" }, "Hidden. It was shown when you made it.")),
      slot,
      h("button", { class: "bt-btn small", type: "button", onclick: async () => {
        if (!confirm("Make a new stream key? The old one stops working, and a stream using it ends.")) return;
        try {
          const r = await api("/api/bustin/channel/reset-key", {});
          fill(slot, secret("New stream key", r.streamKey, "Put it in OBS now. It's only shown this once."));
          say(n, "New key made.");
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Make a new stream key"), n,
      h("table", { class: "bt-table" }, h("tbody", {}, OBS.map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v))))),
      h("p", { class: "bt-small" }, "Only a few channels can be live at once. If Bustin.tv is full, OBS can't connect: try again in a bit."));
  }

  function overlayBox() {
    const slot = h("div");
    const n = note();
    return box("Bustin On overlay",
      h("p", {}, "Add a ", h("b", {}, "Browser Source"), " in OBS (1920×1080) with your overlay link, so splats appear in your stream. The link is only shown when it's made."),
      slot,
      h("button", { class: "bt-btn small", type: "button", onclick: async () => {
        try {
          const r = await api("/api/bustin/channel/reset-overlay", {});
          fill(slot, secret("Overlay link", overlayUrl(r.overlayKey), "Any older overlay link stops working."));
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Make a new overlay link"),
      h("button", { class: "bt-btn small", type: "button", onclick: async () => {
        try {
          await api("/api/bustin/test-splat", {});
          say(n, "Splat sent to your overlay and channel page.");
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Test splat"), n);
  }

  function infoBox() {
    const c = d.channel;
    const title = h("input", { maxlength: 140, value: c.title, "aria-label": "Title" });
    const category = h("select", { "aria-label": "Category" }, d.categories.map((x) => h("option", { value: x, selected: x === c.category }, x)));
    const about = h("textarea", { maxlength: 500, rows: 4, "aria-label": "About" }, c.about);
    const n = note();
    return box("Channel info",
      h("label", { class: "bt-field" }, h("b", {}, "Title"), title),
      h("label", { class: "bt-field" }, h("b", {}, "Category"), category),
      h("label", { class: "bt-field col" }, h("b", {}, "About"), about),
      h("button", { class: "bt-btn go", type: "button", onclick: async () => {
        try {
          const r = await api("/api/bustin/channel/edit", { title: title.value, category: category.value, about: about.value });
          Object.assign(d.channel, r);
          say(n, "Saved.");
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Save"), n);
  }

  function subBox() {
    const c = d.channel;
    const price = h("input", { type: "number", min: d.subMin, max: d.subMax, step: 1, value: c.subPrice, "aria-label": "Sub price" });
    const n = note();
    const s = d.season;
    return box("Subscriptions and chips",
      h("p", {}, "A sub costs one payment and lasts until the season ends."),
      h("label", { class: "bt-field" }, h("b", {}, "Sub price"), price, h("span", { class: "bt-small" }, `${chips(d.subMin)}–${chips(d.subMax)} chips`)),
      h("button", { class: "bt-btn small", type: "button", onclick: async () => {
        try {
          const r = await api("/api/bustin/channel/edit", { subPrice: Number(price.value) });
          d.channel.subPrice = r.subPrice;
          say(n, "Saved. Current subs keep what they paid.");
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Save price"), n,
      s ? h("table", { class: "bt-table" }, h("tbody", {},
        h("tr", {}, h("th", {}, "Season"), h("td", {}, s.name)),
        h("tr", {}, h("th", {}, "Subs"), h("td", {}, `${s.subs} · ${chips(s.subbed)} chips to you`)),
        h("tr", {}, h("th", {}, "Bustin Ons"), h("td", {}, `${s.donations} · ${chips(s.donated)} chips to you`)),
        h("tr", {}, h("th", {}, "Followers"), h("td", {}, String(d.followers)))))
        : h("p", { class: "bt-small" }, "The casino is between seasons: no chips can be given until the next one."));
  }

  function emoteBox() {
    const c = d.channel;
    const n = note();
    if (!c.emotePrefix) {
      const prefix = h("input", { maxlength: 6, placeholder: "abc", "aria-label": "Emote prefix" });
      prefix.addEventListener("input", () => (prefix.value = prefix.value.toLowerCase().replace(/[^a-z]/g, "")));
      return box("Emotes",
        h("p", {}, "First pick your emote prefix: 2–6 letters that start all your emote codes, like ", h("code", {}, "zugLol"), ". It can't be changed."),
        h("label", { class: "bt-field" }, h("b", {}, "Prefix"), prefix),
        h("button", { class: "bt-btn small", type: "button", onclick: async () => {
          try {
            await api("/api/bustin/channel/edit", { emotePrefix: prefix.value });
            await load();
          } catch (error) {
            say(n, error.message, false);
          }
        } }, "Set prefix"), n);
    }
    const free = d.emotes.filter((e) => e.tier === "free").length;
    const sub = d.emotes.filter((e) => e.tier === "sub").length;
    const file = h("input", { type: "file", accept: "image/png,image/gif", "aria-label": "Emote image" });
    const name = h("input", { maxlength: 15, placeholder: "Lol", "aria-label": "Emote name" });
    const tier = h("select", { "aria-label": "Who can use it" },
      h("option", { value: "free" }, "Free: anyone in my chat"), h("option", { value: "sub" }, "Sub: my subs, in any chat"));
    return box("Emotes",
      h("p", { class: "bt-small" }, `Free ${free}/${d.slots.free} · Sub ${sub}/${d.slots.sub}. PNG or GIF, up to 112×112 and 128 KB.`),
      h("div", { class: "bt-emote-list" }, d.emotes.map((e) => h("span", { class: "bt-emote-card" },
        h("img", { src: `/bustin/emote/${e.id}`, alt: e.code }), h("code", {}, e.code), e.tier === "sub" ? " ★" : "",
        h("button", { class: "bt-x", type: "button", title: "Delete", "aria-label": `Delete ${e.code}`, onclick: async () => {
          if (!confirm(`Delete ${e.code}?`)) return;
          try {
            await api("/api/bustin/emote/delete", { id: e.id });
            await load();
          } catch (error) {
            say(n, error.message, false);
          }
        } }, "×")))),
      h("div", { class: "bt-field" }, h("b", {}, c.emotePrefix), name),
      h("div", { class: "bt-field" }, file, tier),
      h("button", { class: "bt-btn small", type: "button", onclick: async () => {
        const f = file.files?.[0];
        if (!f) return say(n, "Pick an image first.", false);
        if (f.size > 128 * 1024) return say(n, "That image is over 128 KB.", false);
        try {
          const data = await new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result));
            r.onerror = () => reject(new Error("Couldn't read the file."));
            r.readAsDataURL(f);
          });
          const e = await api("/api/bustin/emote/upload", { name: name.value, tier: tier.value, data });
          sound.coins();
          say(n, `Added ${e.code}.`);
          await load();
        } catch (error) {
          say(n, error.message, false);
        }
      } }, "Upload"), n);
  }

  function modBox() {
    const n = note();
    const q = h("input", { placeholder: "Find someone by name", "aria-label": "Find a member" });
    const results = h("ul", { class: "bt-people" });
    let t;
    q.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        const people = q.value.trim().length < 2 ? [] : await api(`/api/bustin/people?q=${encodeURIComponent(q.value.trim())}`).catch(() => []);
        fill(results, people.map((p) => h("li", {}, p.name, " ",
          h("button", { class: "bt-btn small", type: "button", onclick: () => void setMod(p.userId, true, n) }, "Make mod"))));
      }, 250);
    });
    return box("Mods",
      h("p", { class: "bt-small" }, "Mods can delete messages, time out and ban people, and change slow and sub-only mode."),
      d.mods.length ? h("ul", {}, d.mods.map((m) => h("li", {}, "⚔ ", m.name, " ",
        h("button", { class: "bt-btn small", type: "button", onclick: () => void setMod(m.userId, false, n) }, "Remove")))) : h("p", { class: "bt-small" }, "No mods yet."),
      q, results, n);
  }

  async function setMod(userId, on, n) {
    try {
      await api("/api/bustin/channel/mod", { userId, on });
      await load();
    } catch (error) {
      say(n, error.message, false);
    }
  }

  function banBox() {
    const n = note();
    return box("Banned and timed out",
      d.bans.length ? h("ul", {}, d.bans.map((b) => h("li", {}, b.name, h("span", { class: "bt-small" }, b.until ? ` until ${new Date(b.until).toLocaleTimeString()}` : " (banned)"), " ",
        h("button", { class: "bt-btn small", type: "button", onclick: async () => {
          try {
            await api("/api/bustin/chat/ban", { channel: d.channel.name, userId: b.userId, on: false });
            await load();
          } catch (error) {
            say(n, error.message, false);
          }
        } }, "Unban")))) : h("p", { class: "bt-small" }, "Nobody."), n);
  }

  function logBox() {
    const what = (e) => {
      const who = e.data.targetName ?? e.data.authorName ?? "";
      switch (e.type) {
        case "delete": return `deleted a message by ${who}: "${e.data.text}"`;
        case "timeout": return `timed out ${who} for ${e.data.seconds >= 3600 ? `${e.data.seconds / 3600} h` : `${e.data.seconds / 60} min`}`;
        case "ban": return `banned ${who}`;
        case "unban": return `unbanned ${who}`;
        case "slow": return e.data.after ? `set slow mode to ${e.data.after} s` : "turned slow mode off";
        case "subonly": return e.data.on ? "turned sub-only mode on" : "turned sub-only mode off";
        case "mod.add": return `made ${who} a mod`;
        case "mod.remove": return `removed ${who} as a mod`;
        default: return e.type;
      }
    };
    return box("Moderation log",
      d.modLog.length ? h("ul", { class: "bt-log" }, d.modLog.map((e) => h("li", {},
        h("span", { class: "bt-small" }, new Date(e.at).toLocaleString(), " "), h("b", {}, e.by ?? "?"), " ", what(e))))
        : h("p", { class: "bt-small" }, "Nothing yet."));
  }

  function broadcastBox() {
    return box("Past broadcasts",
      d.broadcasts.length ? h("table", { class: "bt-table" },
        h("thead", {}, h("tr", {}, h("th", {}, "Started"), h("th", {}, "Length"), h("th", {}, "Peak"), h("th", {}, "Title"), h("th", {}, "End"))),
        h("tbody", {}, d.broadcasts.map((b) => h("tr", {},
          h("td", {}, new Date(b.startedAt).toLocaleString()),
          h("td", {}, since((b.endedAt ?? Date.now()) - b.startedAt)),
          h("td", {}, String(b.peakViewers)),
          h("td", {}, b.title || "—"),
          h("td", {}, b.endedAt ? (REASONS[b.endReason] ?? b.endReason) : h("span", { class: "bt-live-text" }, "live now"))))))
        : h("p", { class: "bt-small" }, "You haven't gone live yet."));
  }

  void load();
  return { el, close: () => clearTimeout(timer) };
}

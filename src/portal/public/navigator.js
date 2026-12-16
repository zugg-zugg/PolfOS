// PolfNet Navigator: an early web browser, built in. It shows the sites PolfOS
// knows (nothing is fetched from the real web): the casino wiki at
// polf://casino-for-dummies and Bustin.tv at http://www.bustin.tv. Each site
// renders its own pages; the browser keeps history, the Location bar and the
// status bar. Text is always added as text, never as HTML.

import { fill, h, reducedMotion } from "./lib.js";
import * as sound from "./sounds.js";
import { wikiSite } from "./wiki.js";
import { bustinSite } from "./bustin.js";

export const WIKI_HOME = "polf://casino-for-dummies/";
export const BUSTIN_HOME = "http://www.bustin.tv/";

/** polf://host/path?query → its parts. Not URL(): its handling of odd schemes varies. */
export function parseAddress(text) {
  let s = String(text ?? "").trim();
  if (s === "") return null;
  if (!/^\w+:\/\//.test(s)) s = (/^(www\.)?bustin\.tv\b/i.test(s) ? "http://" : "polf://") + s;
  const m = /^(\w+):\/\/([^/?#]+)(\/[^?#]*)?(?:\?([^#]*))?/.exec(s);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const host = m[2].toLowerCase();
  const path = decodeURIComponent(m[3] ?? "/");
  const query = new URLSearchParams(m[4] ?? "");
  return { scheme, host, path, query, href: `${scheme}://${host}${path}${m[4] ? `?${m[4]}` : ""}` };
}

export function createNavigator({ start = WIKI_HOME, os } = {}) {
  const content = h("div", { class: "nav-page", tabindex: 0 });
  const location = h("input", { class: "nav-location", "aria-label": "Location", spellcheck: false });
  const search = h("input", { class: "nav-search", type: "search", "aria-label": "Search this site" });
  const statusText = h("div", { class: "nav-status-text" }, "Document: Done");
  const lock = h("span", { class: "nav-key", "aria-hidden": "true" }, "🔓");
  const throbber = h("div", { class: "nav-throbber", "aria-hidden": "true" }, h("img", { src: "/img/polfnet.svg", alt: "" }));
  const back = toolButton("Back", "◀", () => step(-1));
  const forward = toolButton("Forward", "▶", () => step(1));

  const history = [];
  let at = -1;
  let loadTimer;
  /** The page on screen: its site and what to undo when leaving it. */
  let current = null;
  let doneText = "Document: Done";

  const nav = {
    /** Goes to an address, as a link click does. */
    go: (address) => open(address),
    /** Replaces the current address without a new history entry (a page fixing up its own URL). */
    replace: (address) => {
      const a = parseAddress(address);
      if (!a || at < 0) return;
      history[at] = a.href;
      location.value = a.href;
    },
    /** Hover text in the status bar; null puts back the page's own. */
    status: (text) => (statusText.textContent = text ?? doneText),
    /** The page's own status text, shown when nothing is hovered. */
    done: (text) => {
      doneText = text ?? "Document: Done";
      statusText.textContent = doneText;
    },
    /** A link that goes to an address inside Navigator. */
    link: (address, ...label) => h("a", {
      href: "#",
      onclick: (e) => { e.preventDefault(); sound.click(); open(address); },
      onmouseenter: () => nav.status(address),
      onmouseleave: () => nav.status(null),
    }, ...(label.length ? label : [address])),
    os,
  };

  const sites = [wikiSite(nav), bustinSite(nav)];
  const siteFor = (a) => sites.find((s) => s.scheme === a.scheme && s.hosts.includes(a.host));

  function toolButton(label, glyph, onclick) {
    return h("button", { class: "nav-tool", type: "button", onclick, title: label },
      h("span", { class: "nav-glyph", "aria-hidden": "true" }, glyph), h("span", {}, label));
  }

  // ---- navigation ----

  function open(address, push = true) {
    const a = parseAddress(address);
    if (!a) return;
    if (push) {
      history.splice(at + 1);
      history.push(a.href);
      at = history.length - 1;
    }
    back.disabled = at <= 0;
    forward.disabled = at >= history.length - 1;
    location.value = a.href;
    leave();
    const site = siteFor(a);
    search.placeholder = site?.searchLabel ?? "Search";
    search.disabled = !site?.search;
    lock.textContent = a.scheme === "http" ? "🔓" : "🔒";
    content.dataset.site = site?.id ?? "";
    // A short "loading" moment, as browsers of the time had.
    clearTimeout(loadTimer);
    throbber.classList.add("busy");
    statusText.textContent = `Contacting host: ${a.host}…`;
    const show = () => {
      throbber.classList.remove("busy");
      doneText = "Document: Done";
      statusText.textContent = doneText;
      if (!site) {
        current = null;
        fill(content, notFound(a));
      } else {
        const page = site.render(a);
        current = { site, page };
        fill(content, page.el);
      }
      content.scrollTop = 0;
    };
    if (reducedMotion()) show();
    else loadTimer = setTimeout(show, 280);
  }

  function leave() {
    try {
      current?.page.close?.();
    } finally {
      current = null;
    }
  }

  function step(n) {
    const next = at + n;
    if (next < 0 || next >= history.length) return;
    sound.click();
    at = next;
    open(history[at], false);
  }

  function notFound(a) {
    return [
      h("h1", {}, "The page cannot be displayed"),
      h("p", {}, "PolfNet Navigator could not find ", h("b", {}, a.host), "."),
      h("hr"),
      h("ul", {},
        h("li", {}, "Check the address for typing mistakes."),
        h("li", {}, "Try one of these: ", nav.link(BUSTIN_HOME, "Bustin.tv"), " · ", nav.link(WIKI_HOME, "Polfwack Casino for Dummies"))),
    ];
  }

  location.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    sound.click();
    open(location.value);
  });
  location.addEventListener("focus", () => location.select());
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const q = search.value.trim();
    const site = current?.site ?? siteFor(parseAddress(history[at] ?? start));
    if (q && site?.search) open(site.search(q));
  });

  const bookmark = (label, address) =>
    h("button", { class: "nav-bm", type: "button", onclick: () => { sound.click(); open(address); } }, label);

  const el = h("div", { class: "navigator" },
    h("div", { class: "nav-menubar", "aria-hidden": "true" },
      ["File", "Edit", "View", "Go", "Bookmarks", "Options", "Help"].map((m) => h("span", {}, m))),
    h("div", { class: "nav-toolbar" },
      back,
      forward,
      toolButton("Reload", "↻", () => { sound.click(); if (at >= 0) open(history[at], false); }),
      toolButton("Home", "⌂", () => { sound.click(); open(current?.site.home ?? start); }),
      toolButton("Search", "🔍", () => { search.focus(); search.select(); }),
      h("div", { class: "nav-spacer" }),
      throbber,
    ),
    h("div", { class: "nav-locationbar" },
      h("label", {}, "Location:"), location,
      h("label", {}, "Search:"), search,
    ),
    h("div", { class: "nav-bookmarks" },
      h("span", { class: "nav-bm-label" }, "Bookmarks:"),
      bookmark("Bustin.tv", BUSTIN_HOME),
      bookmark("Casino for Dummies", WIKI_HOME),
      bookmark("Command Index", `${WIKI_HOME}index`),
    ),
    content,
    h("div", { class: "nav-statusbar" }, lock, statusText),
  );

  open(start);
  return {
    el,
    /** Goes somewhere from outside, such as a go-live balloon. */
    navigate: (address) => open(address),
    close: () => {
      clearTimeout(loadTimer);
      leave();
    },
  };
}

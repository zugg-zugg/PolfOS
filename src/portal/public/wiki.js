// Polfwack Casino for Dummies, the casino wiki: a site in PolfNet Navigator
// (navigator.js) at polf://casino-for-dummies. Pages come from casino-wiki.js;
// nothing is fetched. Text is always added as text, never as HTML.

import { BOOK, PAGES, PARTS } from "./casino-wiki.js";
import { h } from "./lib.js";

const HOST = "polf://casino-for-dummies";
const byId = new Map(PAGES.map((p) => [p.id, p]));

/** The wiki as a Navigator site. nav is the browser's API (link, status, go). */
export function wikiSite(nav) {
  const url = (id) => `${HOST}/${id === "home" ? "" : id}`;

  const link = (id, label) => {
    const target = byId.get(id) ?? (id === "home" || id === "index" ? { title: id === "home" ? "Contents" : "Command Index" } : null);
    if (!target) return h("span", {}, label ?? id);
    return nav.link(url(id), label ?? target.title);
  };

  // ---- text with **bold**, `code` and [[links]] ----

  function rich(text, highlight) {
    const out = [];
    const re = /\*\*(.+?)\*\*|`(.+?)`|\[\[([\w-]+)(?:\|(.+?))?\]\]/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) out.push(...mark(text.slice(last, m.index), highlight));
      if (m[1] !== undefined) out.push(h("b", {}, ...mark(m[1], highlight)));
      else if (m[2] !== undefined) out.push(h("code", {}, m[2]));
      else out.push(link(m[3], m[4]));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(...mark(text.slice(last), highlight));
    return out;
  }

  /** Wraps search words in <mark>. */
  function mark(text, words) {
    if (!words?.length) return [text];
    const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
    return text.split(re).map((part, i) => (i % 2 ? h("mark", {}, part) : part));
  }

  const NOTES = {
    tip: ["Tip", "/img/note-tip.svg"],
    remember: ["Remember", "/img/note-remember.svg"],
    warning: ["Warning!", "/img/note-warning.svg"],
    tech: ["Technical Stuff", "/img/note-tech.svg"],
  };

  function block(b, words) {
    if (b.p) return h("p", {}, rich(b.p, words));
    if (b.h) return h("h3", {}, b.h);
    if (b.ul) return h("ul", {}, b.ul.map((li) => h("li", {}, rich(li, words))));
    if (b.cmds) {
      return h("table", { class: "nav-cmds", border: 1, cellpadding: 4 },
        h("tbody", {}, b.cmds.map(([name, args, what]) =>
          h("tr", {},
            h("td", { class: "nav-cmd" }, h("code", {}, ...mark(name, words)), args ? h("span", { class: "nav-args" }, ` ${args}`) : null),
            h("td", {}, rich(what, words))))));
    }
    if (b.table) {
      return h("table", { class: "nav-table", border: 1, cellpadding: 4 },
        h("thead", {}, h("tr", {}, b.table.head.map((c) => h("th", {}, c)))),
        h("tbody", {}, b.table.rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, rich(String(c), words)))))));
    }
    for (const [key, [label, icon]] of Object.entries(NOTES)) {
      if (b[key]) {
        return h("div", { class: `nav-note ${key}` },
          h("img", { src: icon, alt: "" }),
          h("div", {}, h("b", {}, label), " ", rich(b[key], words)));
      }
    }
    return null;
  }

  // ---- pages ----

  function page(id) {
    if (id === "home") return home();
    if (id === "index") return commandIndex();
    const p = byId.get(id);
    if (!p) return [h("h1", {}, "Not Found"), h("p", {}, "The requested page was not found on this server."), link("home", "Back to the contents")];
    const part = PARTS.find((x) => x.id === p.part);
    const siblings = PAGES.filter((x) => x.part === p.part);
    const i = PAGES.indexOf(p);
    return [
      h("div", { class: "nav-crumbs" }, link("home", "Contents"), " › ", part.title),
      h("h1", {}, `Chapter ${i + 1}: ${p.title}`),
      h("hr"),
      p.blocks.map((b) => block(b)),
      h("hr"),
      h("div", { class: "nav-pager" },
        i > 0 ? link(PAGES[i - 1].id, `◀ ${PAGES[i - 1].title}`) : h("span"),
        link("home", "Contents"),
        i < PAGES.length - 1 ? link(PAGES[i + 1].id, `${PAGES[i + 1].title} ▶`) : h("span")),
      siblings.length > 1 ? h("p", { class: "nav-also" }, "Also in this part: ",
        siblings.filter((s) => s !== p).flatMap((s, j) => [j ? " · " : "", link(s.id)])) : null,
    ];
  }

  function home() {
    return [
      h("div", { class: "nav-cover" },
        h("img", { src: "/img/dummies-book.svg", alt: "Book cover: Polfwack Casino for Dummies" }),
        h("div", {},
          h("h1", {}, BOOK.title, " ", h("i", {}, BOOK.subtitle)),
          h("p", { class: "nav-edition" }, `${BOOK.edition} · Updated ${BOOK.updated}`),
          h("p", {}, rich("Everything you need to know about every Polfwack Casino command, from your first `/daily` to running a smuggling empire. Search with the box at the top, or pick a chapter below.")),
          h("p", {}, "Numbers in this book are the casino's defaults. Staff can change some of them, and the bot's own help commands always show the current values."),
          h("p", {}, h("b", {}, "Quick links: "), link("basics", "Start here"), " · ", link("index", "Every command A to Z"), " · ", link("tens", "Ten tips")),
        ),
      ),
      h("hr"),
      h("h2", {}, "Table of Contents"),
      PARTS.map((part) => [
        h("h3", {}, part.title),
        h("ol", { start: PAGES.findIndex((p) => p.part === part.id) + 1 },
          PAGES.filter((p) => p.part === part.id).map((p) => h("li", {}, link(p.id)))),
      ]),
      h("p", {}, link("index", "Appendix: Command Index")),
    ];
  }

  /** Every command in the book, A to Z, linking to its chapter. */
  function allCommands() {
    const seen = new Map();
    for (const p of PAGES) {
      for (const b of p.blocks) {
        for (const [name, args, what] of b.cmds ?? []) if (!seen.has(name)) seen.set(name, { name, args, what, page: p });
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function commandIndex() {
    const list = allCommands();
    return [
      h("div", { class: "nav-crumbs" }, link("home", "Contents"), " › Appendix"),
      h("h1", {}, "Command Index"),
      h("p", {}, `All ${list.length} commands in this book, A to Z.`),
      h("hr"),
      h("table", { class: "nav-cmds", border: 1, cellpadding: 4 },
        h("tbody", {}, list.map((c) => h("tr", {},
          h("td", { class: "nav-cmd" }, h("code", {}, c.name), c.args ? h("span", { class: "nav-args" }, ` ${c.args}`) : null),
          h("td", {}, rich(c.what)),
          h("td", {}, link(c.page.id)))))),
    ];
  }

  // ---- search ----

  function textOf(b) {
    if (b.p || b.h) return b.p ?? b.h;
    if (b.ul) return b.ul.join(" ");
    if (b.cmds) return b.cmds.map((c) => c.join(" ")).join(" ");
    if (b.table) return [...b.table.head, ...b.table.rows.flat()].join(" ");
    return b.tip ?? b.remember ?? b.warning ?? b.tech ?? "";
  }

  const plain = (s) => s.replace(/\*\*|`|\[\[([\w-]+)(?:\|(.+?))?\]\]/g, (_m, id, label) => label ?? id ?? "");

  function results(query) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = [];
    for (const p of PAGES) {
      const title = p.title.toLowerCase();
      const keys = p.keywords.toLowerCase();
      const body = p.blocks.map((b) => plain(textOf(b))).join(" ");
      const lower = body.toLowerCase();
      let score = 0;
      let all = true;
      for (const w of words) {
        const hits = lower.split(w).length - 1;
        const s = (title.includes(w) ? 10 : 0) + (keys.includes(w) ? 5 : 0) + Math.min(hits, 10);
        if (s === 0) all = false;
        score += s;
      }
      if (!all || score === 0) continue;
      const first = Math.max(0, lower.indexOf(words[0]));
      const from = Math.max(0, first - 60);
      const snippet = `${from > 0 ? "…" : ""}${body.slice(from, first + 140)}…`;
      scored.push({ p, score, snippet });
    }
    scored.sort((a, b) => b.score - a.score);
    const commands = allCommands().filter((c) => words.every((w) => `${c.name} ${c.what}`.toLowerCase().includes(w))).slice(0, 8);
    return [
      h("h1", {}, "Search Results"),
      h("p", {}, `${scored.length} chapter${scored.length === 1 ? "" : "s"} found for `, h("b", {}, query), "."),
      h("hr"),
      commands.length ? [h("h3", {}, "Matching commands"), h("ul", {}, commands.map((c) =>
        h("li", {}, h("code", {}, ...mark(c.name, words)), " — ", rich(c.what, words), " (", link(c.page.id), ")")))] : null,
      scored.length ? h("h3", {}, "Chapters") : null,
      h("ol", { class: "nav-results" }, scored.map(({ p, snippet }) =>
        h("li", {}, link(p.id), h("div", { class: "nav-snippet" }, ...mark(snippet, words)),
          h("div", { class: "nav-url" }, `${HOST}/${p.id}`)))),
      scored.length === 0 && commands.length === 0
        ? h("p", {}, "No pages matched. Try fewer words, or a command name such as ", h("code", {}, "rob"), " or ", h("code", {}, "crypto"), ".")
        : null,
    ];
  }

  return {
    id: "wiki",
    scheme: "polf",
    hosts: ["casino-for-dummies"],
    home: `${HOST}/`,
    searchLabel: "Search the book",
    search: (q) => `${HOST}/search?q=${encodeURIComponent(q)}`,
    render(a) {
      const id = a.path.replace(/^\/+|\/+$/g, "") || "home";
      if (id === "search") return { el: h("div", {}, results(a.query.get("q") ?? "")) };
      return { el: h("div", {}, page(id)) };
    },
  };
}

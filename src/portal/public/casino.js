// Polfwack Casino: the lobby, Plinkko, and the Provably Fair and Bet History windows.
// The look follows the owner's UI kit. Every bet is decided on the server from the
// player's seeds; this page only animates it, and can check it with the revealed seed.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";
import { createMinesVerifier, minesArt, mult as minesMult } from "./mines.js";
import { bayouArt, bayouHistoryText, createBayouVerifier } from "./bayou.js";
import { createBlackjackVerifier } from "./blackjack.js";
import { createHiloVerifier, hiloHistoryText } from "./hilo.js";
import { createBackshotDrawVerifier, createBackshotVerifier, drawBall } from "./backshot-shared.js";

const BP = 10_000;
const RISKS = [["low", "Low"], ["medium", "Medium"], ["high", "High"]];
const KENO_RISKS = [["classic", "Classic"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]];
/**
 * Every game tile. A playable game has an `id` and the date it `added` (YYYY-MM-DD): the Game Room lists playable
 * games newest first, so a new one lands at the top, and marks them NEW! for NEW_DAYS. `pitch` and `hook` are for
 * the Featured Game spotlight, which rotates through the playable games.
 */
const GAMES = [
  { id: "hilo", added: "2026-12-24", name: "Hilo", text: "Higher or lower? Build a streak, call your shot!", art: () => hiloArt(), bg: "var(--felt)",
    hook: "CALL YOUR SHOT", pitch: "Guess if the next card is higher or lower, skip any card, and cash out whenever you like. Feeling lucky? Call how many you'll get right in a row: hit it and a fixed bonus is yours." },
  { id: "backshot", added: "2026-12-15", name: "Backshot Billiards", text: "8-ball against other players. Play for chips or for fun.", art: backshotArt, bg: "var(--felt)",
    hook: "PLAYER VS PLAYER", pitch: "Rack 'em up against another player! Bet chips winner-takes-all or per ball, or play a friendly. Climb the rating board and keep your stats forever." },
  { id: "dice", added: "2026-12-15", name: "Dice", text: "Roll under or over your number. Up to 9,900×!", art: diceArt, bg: "var(--felt)",
    hook: "UP TO 9,900×", pitch: "Pick your own odds, from 0.01 % to 98 %, then roll under or over the line. Long shots pay up to 9,900× your bet. Auto mode bets for you." },
  { id: "bayou", added: "2026-12-15", name: "Bayou Big Wheel", text: "Spin the riverboat wheel. A free spin every day!", art: bayouArt, bg: "url(/img/bayou/deck-1.png) center/cover",
    hook: "FREE SPIN DAILY", pitch: "Climb aboard the Polfwack Belle and put your chips on the big wheel. Land the Belle to spin the bonus wheel for up to 200×, and come back every day for a free spin on the house!" },
  { id: "plinkko", added: "2026-12-11", name: "Plinkko", text: "Drop the chip, watch it bounce. Up to 310×!", art: plinkkoArt, bg: "var(--navy)",
    hook: "UP TO 310×", pitch: "Drop a chip through the pegs and watch it bounce into a prize slot. Pick 8 to 16 rows and Low, Medium or High risk: the edge slots pay up to 310×." },
  { id: "mines", added: "2026-12-12", name: "Mines", text: "Find the stars, dodge the mines. Cash out anytime!", art: minesArt, bg: "var(--felt)",
    hook: "CASH OUT ANYTIME", pitch: "Hide 1 to 24 mines on a 5×5 board, then turn tiles. Every star raises your multiplier. Cash out whenever you like, before you hit a mine!" },
  { id: "blackjack", added: "2026-12-15", name: "Blackjack", text: "Beat the dealer to 21. Blackjack pays 3:2.", art: () => cardsArt(), bg: "var(--felt)",
    hook: "BLACKJACK PAYS 3:2", pitch: "Beat the dealer to 21 without going over. Double down, split up to 4 hands, and take insurance when the dealer shows an ace." },
  { id: "keno", added: "2026-12-13", name: "Keno", text: "Pick up to 10 numbers, 10 balls drawn. Up to 10,000×!", art: kenoArt, bg: "var(--navy)",
    hook: "UP TO 10,000×", pitch: "Pick up to 10 lucky numbers from 1 to 40, then watch 10 balls drop. Match them all on High risk for 10,000× your bet. Auto mode bets for you." },
  { name: "Polfwack Slots", text: "3 reels, 5 lines.", art: () => slotsArt(), bg: "var(--navy)" },
  { name: "Roulette", text: "Single-zero European wheel.", art: () => h("div", { class: "wheel-art" }), bg: "var(--felt)" },
  { name: "Video Poker", text: "Jacks or Better. Hold, draw, win.", art: () => h("b", { style: "color:var(--gold);font:bold 13px Verdana" }, "ROYAL FLUSH"), bg: "var(--felt)" },
  { name: "Crash", text: "The multiplier climbs. Cash out before it crashes!", art: () => crashArt(), bg: "var(--navy)" },
];
const NEW_DAYS = 30;
const isNew = (g) => Boolean(g.added) && Date.now() - Date.parse(`${g.added}T00:00:00Z`) < NEW_DAYS * 86_400_000;
const PLAYABLE = GAMES.filter((g) => g.id).sort((a, b) => b.added.localeCompare(a.added));
const GAME_NAMES = { ...Object.fromEntries(PLAYABLE.map((g) => [g.id, g.name])), "bayou-free": "Bayou Big Wheel" };
/** The window a game's bets were made in (free spins happen in the wheel's window). */
const windowFor = (game) => (game === "bayou-free" ? "bayou" : game);
/** The Game Room order: playable games newest first, then the Coming Soon ones. */
const ROOM = [...PLAYABLE, ...GAMES.filter((g) => !g.id)];
const SPOT_MS = 8000;

const num = (n) => Number(n).toLocaleString();
/** Shown rounded on the board; the exact value is in the tooltip. */
export function shortMultiplier(bp) {
  const m = bp / BP;
  if (m >= 10) return `${Math.round(m)}x`;
  return `${Number(m.toFixed(1))}x`;
}
const exact = (bp) => `${(bp / BP).toFixed(4).replace(/\.?0+$/, "")}×`;
/** Edge slots red, through orange, to yellow in the middle, like the sample. */
function slotColour(index, count) {
  const t = Math.abs(index - (count - 1) / 2) / ((count - 1) / 2);
  return t > 0.8 ? "#ff2a2a" : t > 0.55 ? "#ff7a00" : t > 0.3 ? "#ffb000" : t > 0.1 ? "#ffd700" : "#fff27a";
}
const multColour = (bp) => (bp >= 10 * BP ? "#ff2a2a" : bp >= 2 * BP ? "#ff7a00" : bp >= BP ? "#ffd700" : "#fff27a");

/** Shared between the casino's windows. */
export const shared = { lobby: null, plinkko: null, keno: null, bayou: null, dice: null, verify: null };
export const refreshLobby = () => shared.lobby?.refresh();

// ---- the casino theme, picked by admins for everyone ----

/** Sets the look on <body>, so the casino's windows and their title bars follow it. */
export function applyTheme(theme) {
  document.body.dataset.casinoTheme = theme || "classic";
}
let themeTimer = null;
let themeUsers = 0;
/** While any casino window is open, picks up a theme change within 30 seconds. Returns the stop function. */
export function watchTheme() {
  themeUsers++;
  if (!themeTimer) {
    themeTimer = setInterval(() => {
      api("/api/casino/theme").then((r) => applyTheme(r.theme), () => {});
    }, 30_000);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--themeUsers === 0) {
      clearInterval(themeTimer);
      themeTimer = null;
    }
  };
}

const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
/** 23:59:59, or 1d 02:03:04. */
function clockText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const d = Math.floor(s / 86400);
  const hms = [Math.floor((s % 86400) / 3600), Math.floor((s % 3600) / 60), s % 60].map((x) => String(x).padStart(2, "0")).join(":");
  return d ? `${d}d ${hms}` : hms;
}
const whenText = (t) => new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
/** 168 → "7 days", 24 → "24 hours". */
const hoursText = (h) => (h % 24 === 0 && h >= 48 ? `${h / 24} days` : `${h} hour${h === 1 ? "" : "s"}`);
const dateText = (t) => new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function svgEl(tag, attrs) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function mini(title, ...children) {
  return h("div", { class: "mini" }, h("h4", {}, h("span", {}, title)), ...children);
}

// ---- season-end reminders on the desktop ----

let noticeTimer = null;
/** Asks every 5 minutes whether a season-end reminder is due, and shows it once as a balloon. */
export function startSeasonNotices(os) {
  clearInterval(noticeTimer);
  const check = () => api("/api/casino/notices", {}).then((r) => {
    if (!r.notice) return;
    const left = r.notice.endsAt - Date.now();
    os.balloon("Polfwack Casino: season ending soon", `${r.notice.name} ends in ${left > 2 * 86_400_000 ? `${Math.round(left / 86_400_000)} days` : `about ${Math.max(1, Math.round(left / 3_600_000))} hours`}. Whoever has the most chips wins!`);
    sound.coins();
  }, (error) => {
    if (error.status === 401) clearInterval(noticeTimer);
  });
  noticeTimer = setInterval(check, 5 * 60_000);
  setTimeout(check, 5_000);
}

// ================================================================ the lobby

/** `os.open(id)` opens another casino window; see app.js. */
export function createCasinoLobby({ os, onSignedOut }) {
  const view = h("div");
  const el = h("div", { class: "pc lobby" }, h("div", { class: "page" }, view));
  let data = null;
  let tab = "lobby";
  let closed = false;
  let freeSpin = null;

  async function load(enter) {
    try {
      data = await api(enter ? "/api/casino/enter" : "/api/casino/lobby", enter ? {} : undefined);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      fill(view, h("div", { class: "balloon", style: "margin:20px" }, error.message));
      return;
    }
    // Bayou Big Wheel's daily free spin: a task, and the pop-up ad every time the lobby opens while one is waiting.
    freeSpin = await api("/api/casino/bayou/free").catch(() => null);
    if (enter && freeSpin?.ready && freeSpin.popup && !closed) os.open("bayou-ad");
    applyTheme(data.theme);
    if (data.me) skew = data.me.daily.now - Date.now();
    if (!closed) render();
  }

  const go = (id) => {
    sound.click();
    os.open(id);
  };

  /** The bot's /daily. */
  async function punch() {
    try {
      const r = await api("/api/casino/daily", {});
      sound.coins();
      const extras = [
        r.surprise ? `SURPRISE BONUS +${num(r.surprise)}!` : "",
        r.boosterBonus ? `Booster bonus +${num(r.boosterBonus)}.` : "",
        r.fullCardUntil ? `FULL CARD! +${pctBp(r.fullCardBonusBp)} on every win for ${Math.round((r.fullCardUntil - r.daily.now) / 3600_000)} hours!` : "",
        r.restarted ? "(More than 25 hours passed, so your card started over.)" : "",
      ].filter(Boolean).join(" ");
      os.balloon("Daily punch card", `Day ${r.day}: +${num(r.total)} chips and +${r.xp} XP. ${extras}`);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      os.balloon("Daily punch card", error.message);
      sound.error();
    }
    void load(false);
    shared.plinkko?.refresh();
    shared.keno?.refresh();
    shared.bayou?.refresh();
    shared.dice?.refresh();
  }

  /** Server time minus ours, so countdowns match the server. */
  let skew = 0;
  const serverNow = () => Date.now() + skew;
  /** Every second: the countdowns, and a redraw when the next punch becomes ready. */
  const ticker = setInterval(() => {
    for (const c of el.querySelectorAll("[data-until]")) c.textContent = clockText(Number(c.dataset.until) - serverNow());
    const d = data?.me?.daily;
    if (d && !d.ready && serverNow() >= d.readyAt) void load(false);
    else if (freeSpin?.enabled && !freeSpin.ready && serverNow() >= freeSpin.readyAt) void load(false);
  }, 1000);
  const countdown = (until) => h("b", { class: "cd", dataset: { until: String(until) } }, clockText(until - serverNow()));

  function punchCard() {
    const d = data.me.daily;
    const squares = d.rewards.map((reward, i) => {
      const day = i + 1;
      const done = day <= d.day;
      const next = d.ready && day === d.nextDay;
      return h("div", { class: `sq${done ? " done" : ""}${next ? " next" : ""}`, title: done ? `Day ${day}: punched` : `Day ${day}: ${num(reward)} chips` },
        h("small", {}, `DAY ${day}`), h("b", {}, num(reward)), done ? h("i", { "aria-label": "punched" }) : null);
    });
    const full = d.fullCard.until;
    return h("div", { class: "mini", style: "margin-bottom:12px" },
      h("h4", {}, h("span", {}, "Daily Punch Card"), full ? h("span", { class: "badge hot" }, `+${pctBp(d.fullCard.bonusBp)} WINS!`) : null),
      h("div", { class: "punch" },
        h("div", { class: "card" }, squares),
        h("div", { class: "pside" },
          !data.season ? h("div", {}, "Punching starts again with the next season.")
          : d.ready
            ? h("button", { class: "go", type: "button", style: "height:34px;padding:0 16px;font-size:15px", onclick: punch }, `Punch Day ${d.nextDay}!`)
            : h("div", {}, "Next punch in ", countdown(d.readyAt)),
          d.keepBy && data.season ? h("div", { class: "small" }, "Punch within ", countdown(d.keepBy), " to keep your card") : null,
          full ? h("div", { class: "small fullcard" }, `Full card bonus: +${pctBp(d.fullCard.bonusBp)} on every win for `, countdown(full)) : null),
        h("div", { class: "pnote" },
          `One punch every 24 hours. More than 25 hours between punches starts the card over. `,
          d.surprise.chanceBp ? `${pctBp(d.surprise.chanceBp)} chance of a surprise bonus of ${num(d.surprise.min)}–${num(d.surprise.max)}. ` : "",
          `Finish all 7 days for +${pctBp(d.fullCard.bonusBp)} on every win for ${d.fullCard.hours} hours. `,
          `+${num(d.xp)} XP per punch`, d.boosterBonus ? `, and +${num(d.boosterBonus)} chips for boosting the server!` : ".")));
  }

  function header() {
    const me = data.me;
    const face = h("img", { src: me.avatar ?? "/img/user.svg", alt: "", referrerpolicy: "no-referrer" });
    face.addEventListener("error", () => (face.src = "/img/user.svg"), { once: true });
    return [
      h("div", { class: "hdr" },
        h("div", { class: "pchip", "aria-hidden": "true" }, h("b", {}, "P")),
        h("div", {},
          h("div", { class: "logo" }, "POLFWACK"),
          h("div", { class: "logo2" }, "CASINO ", h("span", { style: "letter-spacing:0;font-size:18px" }, "♠", h("span", { style: "color:#f33" }, "♥♦"), "♣")),
          h("div", { class: "tag" }, "Est. 2003 · The hottest virtual casino on the Information Superhighway!")),
        h("div", { class: "member" }, face,
          h("div", {},
            h("div", { class: "name" }, me.name, me.nitro ? h("span", { class: "vip", title: "VIP: Discord Nitro" }, "★") : null),
            h("div", { class: "chips" }, `${num(me.balance)} chips`),
            h("div", { style: "font-size:11px;color:#dfe" }, `${me.vip.level} member${me.vip.bonusBp ? ` (+${pctBp(me.vip.bonusBp)} wins)` : ""}${me.booster ? " · Server Booster" : ""}`))),
      ),
      h("div", { class: "nav", role: "tablist" },
        [["lobby", "Lobby"], ["games", "Games"], ["seasons", "Seasons"], ["leaderboard", "Leaderboard"], ["bets", "My Bets"], ["fair", "Provably Fair"], ["help", "Help"]].map(([id, label]) =>
          h("button", { type: "button", class: tab === id ? "on" : "", onclick: () => {
            if (id === "bets") return go("casino-history");
            if (id === "fair") return go("casino-fair");
            sound.click();
            tab = id;
            render();
            if (id === "games") view.querySelector(".tiles")?.scrollIntoView({ behavior: "smooth" });
          } }, label))),
      h("div", { class: "ticker", "aria-hidden": "true" }, h("span", {},
        `★ WELCOME TO POLFWACK CASINO, ${me.name.toUpperCase()} ★ ${data.theme === "christmas" ? "HAPPY HOLIDAYS! ★ " : ""}${data.season ? `${data.season.name.toUpperCase()} ENDS ${whenText(data.season.endsAt).toUpperCase()}: MOST CHIPS WINS` : "THE SEASON IS OVER: THE NEXT ONE STARTS SOON"} ★ ${PLAYABLE.map((g) => `${isNew(g) ? "NEW: " : ""}${g.name.toUpperCase()} — ${g.hook}`).join(" ★ ")} ★ EVERY BET IS PROVABLY FAIR ★ PUNCH YOUR DAILY CARD FOR FREE CHIPS ★ ${num(data.visits)} VISITS AND COUNTING ★`)),
    ];
  }

  function taskPane() {
    const me = data.me;
    const segs = me.vip.next ? Math.round((me.vip.xp / me.vip.next.xp) * 16) : 16;
    return h("div", { class: "tp" },
      h("div", { class: "tps" }, h("h5", {}, "Casino Tasks"), h("ul", {},
        h("li", {}, !data.season ? h("span", { style: "color:#555" }, "Punching is paused between seasons") : me.daily.ready ? h("button", { class: "link", type: "button", onclick: punch }, "Punch my daily card") : h("span", { style: "color:#555" }, "Next punch in ", countdown(me.daily.readyAt))),
        freeSpin?.enabled ? h("li", {}, freeSpin.ready
          ? h("button", { class: "link", type: "button", style: "font-weight:bold;color:var(--red)", onclick: () => go("bayou") }, "Take my free Bayou Big Wheel spin!")
          : h("span", { style: "color:#555" }, "Next free spin in ", countdown(freeSpin.readyAt))) : null,
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-history") }, "View my bet history")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-fair") }, "Verify a bet")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("casino-fair") }, "Change my client seed")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("mixer") }, "Sound & volume")))),
      h("div", { class: "tps" }, h("h5", {}, "Other Places"), h("ul", {},
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("tv") }, "PolfwackTV")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => go("im") }, "PolfIM Messenger")),
        h("li", {}, h("button", { class: "link", type: "button", onclick: () => { tab = "leaderboard"; render(); } }, "Leaderboard")))),
      h("div", { class: "tps" }, h("h5", {}, "Details"), h("div", { class: "d" },
        h("b", { style: "font-size:13px" }, me.name), me.nitro ? [" ", h("span", { class: "vip", title: "VIP: Discord Nitro" }, "★")] : null, h("br"),
        "Chips: ", h("b", { style: "color:var(--go)" }, num(me.balance)), h("br"),
        "VIP Level: ", h("b", { style: "color:#8a5a00" }, me.vip.level), me.vip.bonusBp ? ` (+${pctBp(me.vip.bonusBp)} on wins)` : "", h("br"),
        h("div", { class: "xpbar", title: `${num(me.vip.xp)} XP` }, Array.from({ length: Math.max(0, Math.min(16, segs)) }, () => h("i"))),
        me.vip.next ? `${num(me.vip.next.xp - me.vip.xp)} XP to ${me.vip.next.name}${me.vip.next.bonusBp ? ` (+${pctBp(me.vip.next.bonusBp)})` : ""}` : "Top level!", h("br"),
        `Punch card: day ${me.daily.day} of 7`, h("br"),
        me.daily.fullCard.until ? [h("span", { style: "color:var(--red);font-weight:bold" }, `Full card: +${pctBp(me.daily.fullCard.bonusBp)} on wins`), h("br")] : null,
        `Bets today: ${num(me.dropsToday)}`, h("br"),
        `Best today: ${me.bestTodayBp ? exact(me.bestTodayBp) : "—"}`)),
    );
  }

  function feature() {
    const top = data.topWins[0];
    return h("div", { class: "mini" },
      h("h4", {}, h("span", {}, "Top Win Today!!!"), h("span", { class: "badge hot" }, "HOT!")),
      h("div", { class: "feature" },
        h("div", { class: "lbl" }, "BIGGEST WIN TODAY"),
        h("div", { class: "led" }, top ? num(top.payout) : "0"),
        h("button", { class: "go", type: "button", style: "height:40px;padding:0 24px;font-size:18px;justify-self:end", onclick: () => go(GAME_NAMES[top?.game] ? windowFor(top.game) : "plinkko") }, `Play ${GAME_NAMES[top?.game] ?? "Plinkko"} Now! »`),
        h("div", { style: "grid-column:span 2" }, top ? (top.game === "bayou-free" ? `${top.name} won ${num(top.payout)} chips on a free Bayou Big Wheel spin today. Your turn!` : `${top.name} hit ${exact(top.multiplierBp)} on ${GAME_NAMES[top.game] ?? top.game} today. Your turn!`) : "No big wins yet today. Be the first!")));
  }

  function room() {
    return h("div", { class: "mini", style: "margin-top:12px" },
      h("h4", {}, h("span", {}, "Game Room")),
      h("div", { class: "roombar" }, h("span", {}, "View: ", h("b", {}, "Large Icons")), h("span", {}, "Sort by: ", h("b", {}, "Newest"))),
      h("div", { class: "tiles" }, ROOM.map((g) => h("div", { class: `tile${g.id ? "" : " soon"}` },
        h("div", { class: "art", style: `background:${g.bg}` }, g.art(), isNew(g) ? h("span", { class: "badge new" }, "NEW!") : null),
        h("h6", {}, g.name), h("p", {}, g.text),
        h("button", { class: "go", type: "button", disabled: !g.id, onclick: () => g.id && go(g.id) }, g.id ? "Play Now!" : "Coming Soon")))),
      h("div", { class: "roomfoot" }, h("span", {}, `${ROOM.length} object(s)`), h("span", {}, "More games coming soon!")));
  }

  // ---- Featured Game: rotates through the playable games, starting on one this player hasn't tried yet.
  let spotIndex = -1;
  let spotHeld = false;
  let spotEl = null;
  function spotlight() {
    const tried = new Set(data.me.gamesPlayed ?? []);
    if (spotIndex < 0) {
      // On arrival: the newest game they haven't played, or else a random one.
      const untried = PLAYABLE.findIndex((g) => !tried.has(g.id));
      spotIndex = untried >= 0 ? untried : Math.floor(Math.random() * PLAYABLE.length);
    }
    const g = PLAYABLE[spotIndex];
    const flag = !tried.has(g.id) ? "YOU HAVEN'T TRIED THIS YET!" : isNew(g) ? "BRAND NEW GAME!" : "STAFF PICK!";
    const show = (i) => {
      sound.click();
      spotIndex = (i + PLAYABLE.length) % PLAYABLE.length;
      redrawSpot();
    };
    spotEl = h("div", { class: "mini spot", style: "margin-bottom:12px", onmouseenter: () => (spotHeld = true), onmouseleave: () => (spotHeld = false),
      onfocusin: () => (spotHeld = true), onfocusout: () => (spotHeld = false) },
      h("h4", {}, h("span", {}, "★ Featured Game ★"), h("span", { class: "badge hot" }, flag)),
      h("div", { class: "spotbody", "aria-live": "polite" },
        h("div", { class: "art", style: `background:${g.bg}` }, g.art()),
        h("div", { class: "spottext" },
          h("div", { class: "spotname" }, g.name, " ", h("span", { class: "spothook" }, g.hook)),
          h("p", {}, g.pitch),
          h("button", { class: "go", type: "button", onclick: () => go(g.id) }, `Play ${g.name} Now! »`))),
      h("div", { class: "spotnav" },
        h("button", { type: "button", "aria-label": "Previous game", onclick: () => show(spotIndex - 1) }, "◄"),
        PLAYABLE.map((x, i) => h("button", { type: "button", class: `dot${i === spotIndex ? " on" : ""}`, "aria-label": x.name, title: x.name, onclick: () => show(i) })),
        h("button", { type: "button", "aria-label": "Next game", onclick: () => show(spotIndex + 1) }, "►")));
    return spotEl;
  }
  /** Swaps just the spotlight, so rotating never redraws (or scrolls) the rest of the lobby. */
  function redrawSpot() {
    if (!spotEl?.isConnected) return;
    const held = spotHeld;
    spotEl.replaceWith(spotlight());
    spotHeld = held;
  }
  const spotTimer = setInterval(() => {
    if (spotHeld || document.hidden || !spotEl?.isConnected || PLAYABLE.length < 2) return;
    spotIndex = (spotIndex + 1) % PLAYABLE.length;
    redrawSpot();
  }, SPOT_MS);

  function side() {
    const digits = String(data.visits).padStart(7, "0").split("");
    return h("div", {},
      mini("Top Winners Today", winners(5)),
      h("div", { class: "mini", style: "margin-top:12px" }, h("h4", {}, h("span", {}, "Who's Online")),
        h("div", { style: "padding:8px;font-size:12px" }, h("span", { style: "color:var(--go)" }, "● "), h("b", {}, String(data.online.count)),
          ` player${data.online.count === 1 ? "" : "s"} in the casino`, h("br"),
          h("span", { style: "color:#444" }, data.online.names.join(", "), data.online.count > data.online.names.length ? ` and ${data.online.count - data.online.names.length} more…` : ""))),
      h("div", { class: "counter", style: "margin-top:12px" }, "You are visitor number", h("br"), digits.map((d) => h("span", {}, d)), h("br"), "since the casino opened"),
      h("div", { class: "b88" },
        h("div", { style: "background:#000;color:var(--gold);border-color:var(--gold);cursor:pointer", onclick: () => go("tv") }, "POLFWACKTV", h("br"), "NOW SHOWING »"),
        h("div", { style: "background:#fff;color:var(--navy);border-color:var(--field)" }, "BEST VIEWED", h("br"), "1024×768"),
        h("div", { style: "background:var(--felt);color:#fff;border-color:var(--gold)" }, "100% PLAY", h("br"), "MONEY"),
        h("div", { style: "background:var(--navy);color:#fff;border-color:var(--title-light);cursor:pointer", onclick: () => go("casino-fair") }, "PROVABLY", h("br"), "FAIR ✔")));
  }

  function winners(limit) {
    return data.topWins.length === 0
      ? h("p", { style: "padding:8px;margin:0" }, "No winners yet today.")
      : h("table", { class: "kit" }, h("tr", {}, h("th", {}, "Player"), h("th", {}, "Game"), h("th", { class: "n" }, "Won")),
        data.topWins.slice(0, limit).map((w) => h("tr", {}, h("td", {}, h("span", { style: "color:var(--link)" }, w.name)),
          h("td", {}, GAME_NAMES[w.game] ?? w.game), h("td", { class: "n won", title: exact(w.multiplierBp) }, num(w.payout)))));
  }

  /** Past seasons, loaded when the Seasons tab opens. */
  let past = null;
  let pastPick = null;
  async function loadPast(id) {
    try {
      if (!past) past = (await api("/api/casino/seasons")).past;
      const pick = id ?? past[0]?.id;
      pastPick = pick ? await api(`/api/casino/season?id=${pick}`) : null;
    } catch (error) {
      if (error.status === 401) return onSignedOut();
    }
    if (!closed && tab === "seasons") render();
  }

  /** Players on the same chips share a place (1, 1, 3); everyone on the most chips gets a trophy. */
  function standingsTable(rows) {
    const top = rows[0]?.balance ?? 0;
    return rows.length === 0
      ? h("p", { style: "padding:8px;margin:0" }, "No players yet.")
      : h("table", { class: "kit" }, h("tr", {}, h("th", {}, "#"), h("th", {}, "Player"), h("th", { class: "n" }, "Chips")),
        rows.map((r, i) => {
          const place = r.place ?? rows.findIndex((x) => x.balance === r.balance) + 1;
          const tied = rows.filter((x) => x.balance === r.balance).length > 1;
          const won = r.winner ?? (top > 0 && r.balance === top);
          return h("tr", {}, h("td", { title: tied ? `Tied for place ${place}` : "" }, won ? "🏆" : `${tied ? "=" : ""}${place ?? i + 1}`),
            h("td", {}, h("span", { style: "color:var(--link)" }, r.name)), h("td", { class: "n" }, num(r.balance)));
        }));
  }

  /** "Ann", or "Ann & Bob (tied)". */
  const winnersText = (season) => (season.winners?.length > 1 ? `${season.winners.map((w) => w.name).join(" & ")} (tied)` : season.winnerName);

  /** The red banner when a season-end reminder has been reached. */
  function reminderBanner() {
    const r = data.reminder;
    if (!r) return null;
    return h("div", { class: "sbanner", role: "status" },
      "⚠ Only ", countdown(r.endsAt), ` left in ${r.name}! Whoever has the most chips at the end wins. ⚠`);
  }

  /** The season countdown on the home page. */
  function seasonClock() {
    const s = data.season;
    const n = data.nextSeason;
    if (s) {
      return h("div", { class: "mini sclock", style: "margin-bottom:12px" },
        h("h4", {}, h("span", {}, s.name), h("button", { class: "link", type: "button", style: "color:#fff", onclick: () => { tab = "seasons"; render(); } }, "Standings »")),
        h("div", { class: "row2" }, h("span", {}, "Season ends in"), h("span", { class: "led" }, countdown(s.endsAt)),
          h("span", { class: "small" }, `${whenText(s.endsAt)} · most chips wins`)));
    }
    const l = data.lastSeason;
    return h("div", { class: "mini sclock", style: "margin-bottom:12px" },
      h("h4", {}, h("span", {}, "The season is over!")),
      h("div", { style: "padding:10px 12px;font-size:13px;text-align:center" },
        l?.winnerName ? ["🏆 ", h("b", {}, winnersText(l)), ` won ${l.name} with `, h("b", {}, num(l.winnerBalance)), ` chips${l.winners?.length > 1 ? " each" : ""}! 🏆`, h("br")] : null,
        n ? ["Play is paused. ", h("b", {}, n.name), " starts in ", h("span", { class: "led", style: "font-size:16px" }, countdown(n.startsAt)), h("br"),
          `Everyone starts it even, with ${num(n.startingCredits)} chips.`]
          : "Play is paused until the next season starts. Everyone's chips reset to the same amount then.",
        h("br"), h("button", { class: "link", type: "button", onclick: () => { tab = "seasons"; render(); } }, "See the final standings")));
  }

  function leaderboard() {
    return [
      mini(data.season ? `${data.season.name}: richest players` : "Season over: final chips", standingsTable(data.richest)),
      h("div", { style: "margin-top:12px" }, mini("Biggest wins today", winners(20))),
    ];
  }

  /** The Seasons page: this season, time left, standings, the next one, past winners, and the rules. */
  function seasonsPage() {
    const s = data.season;
    const n = data.nextSeason;
    const select = past && past.length
      ? h("select", { "aria-label": "Past season", onchange: (e) => void loadPast(Number(e.target.value)) },
        past.map((p) => h("option", { value: p.id, selected: pastPick?.season.id === p.id }, `${p.name} (ended ${dateText(p.endedAt)})`)))
      : null;
    return [
      mini(s ? s.name : "Between seasons", h("div", { style: "padding:10px 12px;font-size:12px;line-height:1.7" },
        s ? [
          h("div", {}, "Time left: ", h("span", { class: "led", style: "font-size:18px" }, countdown(s.endsAt))),
          `Started ${whenText(s.startsAt)} · ends ${whenText(s.endsAt)}`, h("br"),
          `Everyone started with ${num(s.startingCredits)} chips.`]
          : ["Play is paused until the next season starts.", h("br")],
        n ? [h("br"), h("b", {}, `Next: ${n.name}`), ` starts in `, countdown(n.startsAt), ` (${whenText(n.startsAt)}, until ${whenText(n.endsAt)}), with ${num(n.startingCredits)} chips each.`] : null)),
      h("div", { style: "margin-top:12px" }, mini(s ? "Standings right now" : "Final chips", standingsTable(data.richest))),
      h("div", { style: "margin-top:12px" }, mini("Past seasons and winners",
        h("div", { style: "padding:8px" }, !past ? "Loading…" : past.length === 0 ? "No season has finished yet." : [
          h("table", { class: "kit", style: "margin-bottom:8px" }, h("tr", {}, h("th", {}, "Season"), h("th", {}, "Winner"), h("th", { class: "n" }, "Chips")),
            past.map((p) => h("tr", {}, h("td", {}, p.name), h("td", {}, p.winnerName ? ["🏆 ", winnersText(p)] : "—"), h("td", { class: "n" }, p.winnerBalance === null ? "—" : num(p.winnerBalance))))),
          h("div", { style: "margin-bottom:6px" }, "Final standings for: ", select),
          pastPick ? h("div", { style: "margin-bottom:6px" }, `${dateText(pastPick.season.startsAt)} – ${dateText(pastPick.season.endedAt)}.`) : null,
          pastPick ? standingsTable(pastPick.standings.slice(0, 50)) : null]))),
      h("div", { style: "margin-top:12px" }, mini("Season rules", h("div", { style: "padding:10px 14px;font-size:12px;line-height:1.5" }, h("ul", { style: "margin:0;padding-left:18px" },
        h("li", {}, "Whoever has the most chips when the season ends wins. Players tied on the most chips share the win: they're all winners."),
        h("li", {}, "Everyone starts a season even, with the same chips. Players who join mid-season get the same."),
        h("li", {}, "When a new season starts, chips, punch cards and full-card bonuses reset. XP, and so your VIP level, carries over."),
        h("li", {}, "Between seasons, play and punches are paused."),
        h("li", {}, `You'll get a warning ${data.reminderHours.map(hoursText).join(", ")} before the end.`),
        h("li", {}, "Chips are play money with no cash value."))))),
    ];
  }

  function body() {
    if (tab === "leaderboard") return leaderboard();
    if (tab === "seasons") {
      if (!past) void loadPast();
      return seasonsPage();
    }
    if (tab === "help") {
      const d = data.me.daily;
      return mini("Help", h("div", { class: "help" },
        h("h3", {}, "Chips and seasons"), "Chips are play money with no cash value. Everyone starts a season with the same chips; whoever has the most when it ends wins. Then the next season starts and everyone's chips reset (XP and VIP levels carry over). See the Seasons tab.",
        h("h3", {}, "Daily punch card"), `Punch your card once every 24 hours. Each day in a row pays more: ${d.rewards.map((r, i) => `day ${i + 1} ${num(r)}`).join(", ")}. `,
        `More than 25 hours between punches starts the card over at day 1. ${d.surprise.chanceBp ? `There's a ${pctBp(d.surprise.chanceBp)} chance of a surprise bonus of ${num(d.surprise.min)}–${num(d.surprise.max)}. ` : ""}`,
        `Finish all 7 days and you get +${pctBp(d.fullCard.bonusBp)} on every casino win for ${d.fullCard.hours} hours. Server Boosters get extra chips and double XP on every punch.`,
        h("h3", {}, "VIP"), "Each punch earns XP. Higher VIP levels add a bonus on every win, paid on top of the game's payout: ",
        data.vipLevels.map((l) => `${l.name}${l.xp ? ` (${num(l.xp)} XP)` : ""} +${pctBp(l.bonusBp)}`).join(", "),
        ". Bonuses are a share of your profit on a winning bet, never of a losing one. They're shown separately, so every bet still verifies. A gold star marks Discord Nitro members.",
        h("h3", {}, "Plinkko"), "Pick a bet, a risk level and 8 to 16 rows, then drop the ball. Each peg sends it left or right with even odds, and the slot it lands in pays that multiple of your bet. Edge slots pay most and are hit least. The house keeps about 1 % over many drops.",
        h("h3", {}, "Mines"), "Pick a bet and 1 to 24 mines hidden on a 5×5 board, then turn tiles one at a time. Each star raises the multiplier; a mine loses the bet. Cash out whenever you like. More mines pay more per tile. Leave a round alone too long and it is cashed out for you (or your bet comes back if you hadn't turned a tile).",
        h("h3", {}, "Hilo"), "Bet and press Start: a card is turned face up. Guess whether the next card will be higher or lower. On 2 to Queen, Higher and Lower both win on the same rank too; an Ace offers Higher or Same, a King Lower or Same. Aces are low and Kings high, and suits don't count. Each button shows its chance and the multiplier a right guess brings. Every right guess raises your multiplier, a wrong one loses the bet. Skip a card for free whenever you like, and cash out after any right guess. Cards come from an endless deck, so the cards before don't change the odds. Every way of playing returns about 99 % over many rounds. Call your shot: before you start, pick how many right guesses in a row you'll make and stake an extra share of your bet on it (25 % unless the casino changes it; the game shows your exact stake). Hit it and its bonus (shown before you start) is paid straight away and is yours whatever happens next. Until you hit it you can't skip or cash out, and if you miss you lose your bet and your stake. Leave a round too long and it is cashed out for you (or your bet comes back if you hadn't played a card); a called shot not yet hit is lost.",
        h("h3", {}, "Keno"), "Pick 1 to 10 numbers from 1 to 40 (or press Auto Pick), choose a risk level, and bet. The casino draws 10 numbers; the more of yours it draws, the more you win. The table under the board shows what each number of hits pays for your picks and risk. Low risk pays small amounts often; High pays nothing for most hit counts but a lot for the rare big ones. Every risk level returns the same over many bets: about 99 %. Auto mode places bets for you, with on-win and on-loss bet changes and stop-on-profit and loss limits.",
        h("h3", {}, "Blackjack"), "Bet and press Deal. Get closer to 21 than the dealer without going over. Picture cards count 10 and aces 1 or 11. Hit takes a card, Stand keeps your hand, Double doubles your bet for exactly one more card, and Split turns a pair into two hands (up to 4; split aces get one card each). Blackjack pays 3 to 2, other wins 1 to 1, and a tie gets your bet back. The dealer stands on soft 17 and checks for blackjack first. When the dealer shows an ace you can buy insurance for half your bet; it pays 2 to 1 if the dealer has blackjack. Cards come from an endless deck, so counting cards doesn't help. Blackjack's house edge comes from its rules: about 0.5 % with perfect play. Leave a round too long and your hands stand for you.",
        h("h3", {}, "Bayou Big Wheel"), "Pick a chip value and click the symbols to put chips on them, then spin. The wheel has 54 segments: the fewer a symbol has, the more it pays (the multiplier on each plaque includes your chip). Land the Polfwack Belle and the bonus wheel spins: chips on the Belle pay whatever it lands on, up to 200×. Land Free Spin and your same bet spins 3 more times for free. Every symbol returns about 99 % over many spins. Once every 24 hours you get a free spin on the house: each symbol pays a fixed prize, and the Belle's is multiplied by the bonus wheel. A new season gives everyone their free spin back.",
        h("h3", {}, "Dice"), "Pick a win chance (or drag the slider, or type a multiplier) and choose Roll Under or Roll Over. The casino rolls a number from 0.00 to 99.99. Land on the winning side of your target and you win your bet times the multiplier. The lower the chance, the bigger the win, and every chance returns about 99 % over many bets. A win always pays at least 1.01×. Auto mode places bets for you, with on-win and on-loss bet changes and stop-on-profit and loss limits.",
        h("h3", {}, "Backshot Billiards"), "8-ball against another player. Open a table (winner takes all, per ball, or a friendly for no chips) or join one. Each match is one rack. Aim with the pointer, set power and spin, and shoot; the server plays every shot out, so everyone at the table and everyone watching sees the same thing. The house takes nothing and no bonuses apply, but chip matches with a winner earn XP. Your rating and pool stats stay with you for good. The full rules are on the game's Rules tab.",
        h("h3", {}, "Provably fair"), "Before you play you see a fingerprint (hash) of the casino's secret seed. You can set your own seed too. When you change seeds the old secret is revealed, and anyone can recompute every drop made with it in the Provably Fair window."));
    }
    return [seasonClock(), spotlight(), punchCard(), feature(), room()];
  }

  function render() {
    if (!data?.me) return;
    fill(view, header(),
      reminderBanner(),
      h("div", { class: "cols" }, taskPane(), h("div", {}, body(),
        h("div", { class: "uc" }, h("span", {}, "⚠ This site is ALWAYS under construction! New games added every month. ⚠"))), side()),
      h("div", { class: "foot" }, "© 2003–2026 Polfwack Casino. All chips are play money and have no cash value. For entertainment only."));
  }

  shared.lobby = { refresh: () => load(false) };
  const timer = setInterval(() => void load(false), 30_000);
  const unwatch = watchTheme();
  void load(true);
  return {
    el,
    close() {
      closed = true;
      clearInterval(timer);
      clearInterval(ticker);
      clearInterval(spotTimer);
      unwatch();
      if (shared.lobby?.refresh) shared.lobby = null;
    },
  };
}

// ================================================================ Plinkko

export function createPlinkko({ os, onSignedOut }) {
  const svg = svgEl("svg", { viewBox: "0 0 740 440", preserveAspectRatio: "xMidYMid meet", role: "img", "aria-label": "Plinkko board" });
  const last = h("div", { class: "led" }, "LAST: —");
  const board = h("div", { class: "board" }, svg, last);
  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.plinkko.bet") ?? 100, "aria-label": "Bet amount" });
  const risk = h("select", { "aria-label": "Risk" }, RISKS.map(([v, l]) => h("option", { value: v }, l)));
  const rows = h("select", { "aria-label": "Rows" }, Array.from({ length: 9 }, (_, i) => h("option", { value: 8 + i }, String(8 + i))));
  risk.value = localStorage.getItem("pc.plinkko.risk") ?? "medium";
  rows.value = localStorage.getItem("pc.plinkko.rows") ?? "10";
  const dropButton = h("button", { class: "go", type: "button", style: "width:100%;height:48px;font-size:20px" }, "Drop Ball!");
  const autoOn = h("input", { type: "checkbox" });
  const autoCount = h("input", { type: "number", min: 1, max: 1000, value: 25, "aria-label": "Balls to drop" });
  const stopDown = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if down by" });
  const stopUp = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if up by" });
  const recent = h("div", { class: "recent" }, "Recent: ");
  const inPlay = h("div", {}, "Ready.");
  const balanceEl = h("b", {}, "…");
  const maxWin = h("div", {}, "Max win: —");
  const fairEl = h("div", {}, "Fair ✔");
  const bonusEl = h("div", { class: "bonus" });

  const el = h("div", { class: "pc plinkko" },
    h("div", { class: "menubar" },
      h("button", { type: "button", onclick: () => os.open("casino") }, "Lobby"),
      h("button", { type: "button", onclick: () => os.open("casino-history") }, "History"),
      h("button", { type: "button", onclick: () => os.open("casino-fair") }, "Fairness"),
      h("button", { type: "button", onclick: () => os.open("mixer") }, "Sound")),
    board,
    h("div", { class: "below" },
      h("fieldset", { class: "kit" }, h("legend", {}, "Bet Settings"),
        h("div", { class: "row" }, "Bet amount:", h("div", { style: "display:flex;gap:4px" }, amount,
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, Math.floor(Number(amount.value) / 2))) }, "½"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.floor(Number(amount.value) * 2)) }, "2×"),
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, shownBalance)) }, "Max"))),
        h("div", { class: "row" }, "Risk:", risk),
        h("div", { class: "row" }, "Rows:", rows)),
      h("div", {}, dropButton,
        h("fieldset", { class: "kit auto", style: "margin-top:8px;padding:6px 8px" }, h("legend", {}, "Auto-drop"),
          h("label", {}, autoOn, " Drop ", autoCount, " balls"),
          h("label", {}, "Stop if down ", stopDown),
          h("label", {}, "Stop if up ", stopUp)),
        recent)),
    h("div", { class: "status" }, inPlay, h("div", {}, "Balance: ", balanceEl), bonusEl, maxWin, fairEl));

  let tables = null;
  let edgeBp = 100;
  let maxPayout = 0;
  let seasonOn = true;
  let shownBalance = 0;
  let serverBalance = 0;
  let balls = 0;
  let nonce = 0;
  let closed = false;
  let auto = null; // { left, net, stopDown, stopUp }
  let autoTimer;
  const recentList = [];
  let geometry = null;

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.plinkko.bet", amount.value);
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  for (const [input, key] of [[risk, "risk"], [rows, "rows"]]) {
    input.addEventListener("change", () => {
      localStorage.setItem(`pc.plinkko.${key}`, input.value);
      drawBoard();
    });
  }

  function showBalance() {
    balanceEl.textContent = num(shownBalance);
    inPlay.textContent = balls ? `${balls} ball${balls === 1 ? "" : "s"} in play…` : auto ? `Auto-drop: ${auto.left} left` : "Ready.";
  }

  async function load() {
    try {
      const r = await api("/api/casino/plinkko");
      tables = r.tables;
      edgeBp = r.houseEdgeBp;
      maxPayout = r.maxPayout;
      serverBalance = r.balance;
      if (balls === 0) shownBalance = r.balance;
      nonce = r.seeds.nonce;
      seasonOn = r.season;
      applyTheme(r.theme);
      showBonus(r.bonus);
      dropButton.disabled = !seasonOn && !auto;
      if (!seasonOn) inPlay.textContent = "The season is over.";
      fairEl.textContent = `Fair ✔ nonce ${nonce}`;
      fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
      drawBoard();
      showBalance();
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else os.balloon("Plinkko", error.message);
    }
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's. */
  function showBonus(b) {
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The drop itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  function table() {
    return tables?.[risk.value]?.[rows.value] ?? [];
  }

  function drawBoard() {
    const n = Number(rows.value);
    const t = table();
    const W = 740;
    const dx = Math.min(64, 700 / (n + 2));
    const top = 28;
    const dy = (440 - top - 70) / n;
    geometry = { n, dx, dy, top, cx: W / 2, slotY: top + n * dy + 12 };
    svg.replaceChildren();
    for (let r = 0; r < n; r++) {
      for (let i = 0; i < r + 3; i++) {
        svg.append(svgEl("circle", { cx: geometry.cx + (i - (r + 2) / 2) * dx, cy: top + r * dy, r: Math.max(3, dx / 11), fill: "#fff" }));
      }
    }
    t.forEach((bp, s) => {
      const x = geometry.cx + (s - n / 2) * dx;
      const g = svgEl("g", { class: "slot" });
      const title = svgEl("title", {});
      title.textContent = `${exact(bp)} · lands here ${(odds(n)[s] * 100).toFixed(s === 0 || s === n ? 4 : 2)} % of the time`;
      g.append(title,
        svgEl("rect", { x: x - dx / 2 + 2, y: geometry.slotY, width: dx - 4, height: 30, rx: 3, fill: slotColour(s, t.length), stroke: "#0003" }),
        Object.assign(svgEl("text", { x, y: geometry.slotY + 20, "text-anchor": "middle", "font-family": "Tahoma", "font-weight": "bold", "font-size": Math.min(14, dx / 3.6), fill: bp >= 10 * BP ? "#fff" : "#000" }), { textContent: shortMultiplier(bp) }));
      svg.append(g);
    });
    const best = Math.max(...t, 0);
    maxWin.textContent = `Max win: ${best ? shortMultiplier(best) : "—"}`;
    maxWin.title = maxPayout ? `Each drop pays at most ${num(maxPayout)} chips.` : "";
    if (maxPayout) maxWin.textContent += ` (cap ${num(maxPayout)})`;
  }

  /** The ball's route: above each peg it touches, then into its slot. */
  function animate(path, done) {
    const { n, dx, dy, top, cx, slotY } = geometry;
    const pts = [[cx, top - dy * 0.9]];
    let k = 0;
    for (let r = 0; r < n; r++) {
      pts.push([cx + (k - r / 2) * dx, top + r * dy - Math.max(6, dx / 6)]);
      k += path[r];
    }
    pts.push([cx + (k - n / 2) * dx, slotY + 12]);
    const ball = svgEl("circle", { r: Math.max(6, dx / 6), fill: "#ffd700", stroke: "#a07a00", "stroke-width": 2 });
    svg.append(ball);
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const SEG = reduce ? 0 : 120;
    const start = performance.now();
    let lastSeg = -1;
    const frame = (t) => {
      if (closed) return;
      const p = SEG ? (t - start) / SEG : pts.length;
      const i = Math.min(pts.length - 2, Math.floor(p));
      const f = Math.min(1, p - i);
      const [x0, y0] = pts[i];
      const [x1, y1] = pts[i + 1];
      // A small hop off each peg, then gravity.
      const y = y0 + (y1 - y0) * f * f - Math.sin(f * Math.PI) * dy * 0.25 * (i > 0 ? 1 : 0);
      ball.setAttribute("cx", String(x0 + (x1 - x0) * f));
      ball.setAttribute("cy", String(y));
      if (i !== lastSeg && i > 0 && i <= n) sound.peg(i);
      lastSeg = i;
      if (p < pts.length - 1) requestAnimationFrame(frame);
      else {
        ball.remove();
        done();
      }
    };
    requestAnimationFrame(frame);
  }

  async function drop() {
    if (!tables) return;
    const bet = { amount: Math.floor(Number(amount.value)), rows: Number(rows.value), risk: risk.value, requestId: crypto.randomUUID() };
    if (!(bet.amount >= 1)) return os.balloon("Plinkko", "Bet at least 1 chip.");
    sound.unlock();
    let r;
    try {
      r = await api("/api/casino/plinkko/drop", bet);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      stopAuto(error.message);
      if (error.status !== 429) os.balloon("Plinkko", error.message);
      sound.error();
      return;
    }
    serverBalance = r.balance;
    shownBalance -= bet.amount;
    nonce = r.nonce + 1;
    fairEl.textContent = `Fair ✔ nonce ${nonce}`;
    balls++;
    showBalance();
    const bonus = r.bonus?.amount ?? 0;
    if (auto) auto.net += r.payout + bonus - bet.amount;
    animate(r.path, () => {
      balls--;
      shownBalance += r.payout + bonus;
      if (balls === 0) shownBalance = serverBalance;
      sound.land(r.multiplierBp / BP);
      const net = r.payout + bonus - bet.amount;
      last.textContent = `LAST: ${shortMultiplier(r.multiplierBp)} (${net >= 0 ? "+" : ""}${num(net)})${bonus ? ` +${num(bonus)} BONUS` : ""}`;
      last.title = exact(r.multiplierBp) + (bonus ? `: ${num(r.payout)} payout + ${num(bonus)} bonus (${[r.bonus.vipBp ? `${r.bonus.vip} +${pctBp(r.bonus.vipBp)}` : "", r.bonus.fullCardBp ? `full card +${pctBp(r.bonus.fullCardBp)}` : ""].filter(Boolean).join(", ")} of your profit)` : "");
      recentList.unshift(r.multiplierBp);
      recentList.length = Math.min(recentList.length, 8);
      fill(recent, "Recent: ", recentList.map((bp) => h("span", { style: `background:${multColour(bp)}${bp >= 10 * BP ? ";color:#fff" : ""}`, title: exact(bp) }, shortMultiplier(bp) + (bp >= 10 * BP ? "!" : ""))));
      showBalance();
      if (r.multiplierBp >= 10 * BP) refreshLobby();
    });
  }

  // ---- auto-drop ----

  function stopAuto(why) {
    if (!auto) return;
    clearTimeout(autoTimer);
    const net = auto.net;
    auto = null;
    autoOn.checked = false;
    dropButton.textContent = "Drop Ball!";
    dropButton.disabled = !seasonOn;
    showBalance();
    if (why) os.balloon("Auto-drop stopped", `${why} Net: ${net >= 0 ? "+" : ""}${num(net)} chips.`);
  }

  function autoStep() {
    if (!auto || closed) return;
    if (auto.stopDown && -auto.net >= auto.stopDown) return stopAuto(`You reached your ${num(auto.stopDown)} loss limit.`);
    if (auto.stopUp && auto.net >= auto.stopUp) return stopAuto(`You reached your +${num(auto.stopUp)} win limit.`);
    if (auto.left <= 0) return stopAuto("All balls dropped.");
    auto.left--;
    void drop().then(() => {
      autoTimer = setTimeout(autoStep, 350);
    });
  }

  dropButton.addEventListener("click", () => {
    if (auto) return stopAuto("Stopped.");
    if (autoOn.checked) {
      auto = {
        left: Math.max(1, Math.min(1000, Math.floor(Number(autoCount.value) || 1))),
        net: 0,
        stopDown: Math.max(0, Number(stopDown.value) || 0),
        stopUp: Math.max(0, Number(stopUp.value) || 0),
      };
      dropButton.textContent = "Stop Auto";
      autoStep();
    } else void drop();
  });

  shared.plinkko = { refresh: load };
  const unwatch = watchTheme();
  void load();
  return {
    el,
    close() {
      closed = true;
      clearTimeout(autoTimer);
      unwatch();
      shared.plinkko = null;
    },
  };
}

/** P(slot) for n rows: the binomial. */
function odds(n) {
  const out = [];
  let c = 1;
  for (let k = 0; k <= n; k++) {
    out.push(c / 2 ** n);
    c = (c * (n - k)) / (k + 1);
  }
  return out;
}

// ================================================================ fairness

/** The same maths as the server (src/casino/fair.ts): `count` numbers in [0, 1) from the seeds. */
async function fairFloats(serverSeed, clientSeed, nonce, count) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const floats = [];
  for (let round = 0; floats.length < count; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && floats.length < count; i += 4) {
      floats.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
    }
  }
  return floats;
}

/** A Plinkko drop's path, so anyone can check it. */
export async function verifyPath(serverSeed, clientSeed, nonce, rows) {
  return (await fairFloats(serverSeed, clientSeed, nonce, rows)).map((f) => (f < 0.5 ? 0 : 1));
}

/** A Keno draw, as src/casino/keno.ts makes it: a partial Fisher-Yates shuffle of 1-40, one float per ball. */
export async function verifyKenoDraw(serverSeed, clientSeed, nonce) {
  const f = await fairFloats(serverSeed, clientSeed, nonce, 10);
  const pool = Array.from({ length: 40 }, (_, i) => i + 1);
  for (let i = 0; i < 10; i++) {
    const j = i + Math.floor(f[i] * (40 - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 10);
}

/** A Dice roll, as src/casino/dice.ts makes it: the first float times 10,000, rounded down (0.00-99.99). */
export async function verifyDiceRoll(serverSeed, clientSeed, nonce) {
  const [f] = await fairFloats(serverSeed, clientSeed, nonce, 1);
  return Math.floor(f * 10_000);
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Opens the fairness window ready to check one bet. */
export function verifyBet(os, bet) {
  shared.verify = bet;
  window.dispatchEvent(new CustomEvent("pc:verify"));
  os.open("casino-fair");
}

export function createFairness({ os, onSignedOut }) {
  const hash = h("div", { class: "mono" }, "…");
  const client = h("input", { type: "text", maxlength: 64, "aria-label": "Client seed", style: "width:100%" });
  const nonceEl = h("b", {}, "…");
  const revealed = h("div");
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    rows: h("select", { "aria-label": "Rows" }, Array.from({ length: 9 }, (_, i) => h("option", { value: 8 + i }, String(8 + i)))),
    risk: h("select", { "aria-label": "Risk" }, RISKS.map(([val, l]) => h("option", { value: val }, l))),
    game: h("select", { "aria-label": "Game" }, [["plinkko", "Plinkko"], ["keno", "Keno"], ["dice", "Dice"]].map(([val, l]) => h("option", { value: val }, l))),
    picks: h("input", { type: "text", "aria-label": "Your numbers", placeholder: "e.g. 3, 9, 14, 22", style: "width:100%" }),
    kenoRisk: h("select", { "aria-label": "Keno risk" }, KENO_RISKS.map(([val, l]) => h("option", { value: val }, l))),
    diceTarget: h("input", { type: "text", "aria-label": "Dice target", placeholder: "e.g. 50.00" }),
    diceDir: h("select", { "aria-label": "Roll under or over" }, [["under", "Roll Under"], ["over", "Roll Over"]].map(([val, l]) => h("option", { value: val }, l))),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  const minesBox = createMinesVerifier();
  const blackjackBox = createBlackjackVerifier();
  const hiloBox = createHiloVerifier();
  const bayouBox = createBayouVerifier();
  const backshotBox = createBackshotVerifier();
  const drawBox = createBackshotDrawVerifier();
  let tables = null;
  let keno = null;
  let dice = null;
  const rowsRow = h("div", { class: "row" }, "Rows / risk:", h("div", { style: "display:flex;gap:4px" }, v.rows, v.risk));
  const kenoRow = h("div", {}, h("div", { class: "row" }, "Your numbers:", v.picks), h("div", { class: "row" }, "Risk:", v.kenoRisk));
  const diceRow = h("div", { class: "row" }, "Target:", h("div", { style: "display:flex;gap:4px" }, v.diceDir, v.diceTarget));
  const showGame = () => {
    rowsRow.hidden = v.game.value !== "plinkko";
    kenoRow.hidden = v.game.value !== "keno";
    diceRow.hidden = v.game.value !== "dice";
  };
  v.game.addEventListener("change", showGame);
  showGame();

  const el = h("div", { class: "pc dialog" },
    h("p", { style: "margin:0 0 6px" }, "Every bet comes from these seeds. Change seeds to reveal the old server seed, then check any bet made with it."),
    h("div", { class: "row" }, "Server hash:", hash),
    h("div", { class: "row" }, "Client seed:", client),
    h("div", { class: "row" }, "Next nonce:", nonceEl),
    h("div", { style: "display:flex;gap:6px;justify-content:flex-end;margin-top:6px" },
      h("button", { class: "btn23", type: "button", onclick: rotate }, "Change Seeds")),
    revealed,
    h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Plinkko drop, Keno draw or Dice roll"),
      h("div", { class: "row" }, "Game:", v.game),
      h("div", { class: "row" }, "Server seed:", v.server),
      h("div", { class: "row" }, "Client seed:", v.client),
      h("div", { class: "row" }, "Nonce:", v.nonce),
      rowsRow,
      kenoRow,
      diceRow,
      h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
      out),
    minesBox.el,
    hiloBox.el,
    blackjackBox.el,
    bayouBox.el,
    backshotBox.el,
    drawBox.el);

  async function load() {
    try {
      const [s, p, k, d] = await Promise.all([api("/api/casino/seeds"), api("/api/casino/plinkko"), api("/api/casino/keno").catch(() => null), api("/api/casino/dice").catch(() => null)]);
      keno = k;
      dice = d;
      hash.textContent = s.serverHash;
      client.value = s.clientSeed;
      nonceEl.textContent = String(s.nonce);
      tables = p;
    } catch (error) {
      if (error.status === 401) onSignedOut();
    }
  }

  async function rotate() {
    sound.click();
    try {
      const r = await api("/api/casino/seeds/rotate", { clientSeed: client.value.trim() || undefined });
      if (r.revealed) {
        const matches = (await sha256Hex(r.revealed.serverSeed)) === r.revealed.serverHash;
        fill(revealed, h("fieldset", { class: "kit" }, h("legend", {}, "Your old seeds, now revealed"),
          h("div", { class: "row" }, "Server seed:", h("div", { class: "mono" }, r.revealed.serverSeed)),
          h("div", { class: "row" }, "Its hash:", h("div", { class: "mono" }, r.revealed.serverHash)),
          h("div", { class: "row" }, "Client seed:", h("div", { class: "mono" }, r.revealed.clientSeed)),
          h("div", {}, matches ? "✔ The seed matches the hash you were shown." : "✖ The seed does not match its hash!", ` ${r.revealed.bets} bets were made with it.`)));
        v.server.value = r.revealed.serverSeed;
        v.client.value = r.revealed.clientSeed;
        minesBox.seeds(r.revealed.serverSeed, r.revealed.clientSeed);
        blackjackBox.seeds(r.revealed.serverSeed, r.revealed.clientSeed);
        hiloBox.seeds(r.revealed.serverSeed, r.revealed.clientSeed);
        bayouBox.seeds(r.revealed.serverSeed, r.revealed.clientSeed);
      }
      await load();
      shared.plinkko?.refresh();
      window.dispatchEvent(new CustomEvent("pc:seeds"));
      shared.keno?.refresh();
      shared.bayou?.refresh();
      shared.dice?.refresh();
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      os.balloon("Provably Fair", error.message);
    }
  }

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    if (v.game.value === "keno") return verifyKeno(serverSeed);
    if (v.game.value === "dice") return verifyDice(serverSeed);
    const rows = Number(v.rows.value);
    const path = await verifyPath(serverSeed, v.client.value.trim(), Number(v.nonce.value), rows);
    const slot = path.reduce((a, b) => a + b, 0);
    const table = tables?.tables?.[v.risk.value]?.[rows];
    // Compare with the casino's result only when checking the bet this window was opened for.
    const b = shared.verify;
    const same = b && v.client.value.trim() === b.clientSeed && Number(v.nonce.value) === b.nonce && rows === b.detail.rows;
    const hashOk = same && (await sha256Hex(serverSeed)) === b.serverHash;
    fill(out,
      h("div", {}, "Path: ", h("span", { class: "mono" }, path.map((d) => (d ? "R" : "L")).join(""))),
      h("div", {}, `Lands in slot ${slot + 1} of ${rows + 1}`, table ? `, which pays ${exact(table[slot])} at today's house edge.` : "."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that bet's hash.") : null,
      same ? h("div", {}, b.detail.slot === slot ? `✔ Same slot as the casino's result (${exact(b.multiplierBp)}).` : "✖ Different slot from the casino's result!") : null);
  }

  /** Repeats a Keno draw from the seeds, counts the hits, and compares it with the casino's result. */
  async function verifyKeno(serverSeed) {
    const clientSeed = v.client.value.trim();
    const nonce = Number(v.nonce.value);
    const picks = [...new Set((v.picks.value.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= 40))].sort((a, b) => a - b);
    const drawn = await verifyKenoDraw(serverSeed, clientSeed, nonce);
    const hits = drawn.filter((n) => picks.includes(n));
    const table = picks.length ? keno?.tables?.[v.kenoRisk.value]?.[picks.length] : null;
    const b = shared.verify;
    const same = b && b.game === "keno" && clientSeed === b.clientSeed && nonce === b.nonce;
    const hashOk = same && (await sha256Hex(serverSeed)) === b.serverHash;
    const drawnOk = same && drawn.join(",") === b.detail.drawn.join(",");
    fill(out,
      h("div", {}, "Drawn, in order: ", h("span", { class: "mono" }, drawn.join(", "))),
      picks.length
        ? h("div", {}, `Your numbers: ${picks.join(", ")}. Hits: ${hits.length ? hits.join(", ") : "none"} (${hits.length} of ${picks.length})`,
          table ? `, which pays ${exact(table[hits.length])} at today's house edge.` : ".")
        : h("div", {}, "Fill in your numbers to count the hits."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that bet's hash.") : null,
      same ? h("div", {}, drawnOk
        ? `✔ Same draw as the casino's result: ${b.detail.hits.length} hit${b.detail.hits.length === 1 ? "" : "s"}, paying ${exact(b.multiplierBp)} at that bet's ${pctBp(b.houseEdgeBp)} house edge.`
        : "✖ Different draw from the casino's result!") : null);
  }

  /** Repeats a Dice roll from the seeds, decides the bet, and compares it with the casino's result. */
  async function verifyDice(serverSeed) {
    const clientSeed = v.client.value.trim();
    const nonce = Number(v.nonce.value);
    const roll = await verifyDiceRoll(serverSeed, clientSeed, nonce);
    const target = Math.round(Number(v.diceTarget.value) * 100);
    const dir = v.diceDir.value;
    const chance = dir === "under" ? target : 9999 - target;
    const won = dir === "under" ? roll < target : roll > target;
    const b = shared.verify;
    const same = b && b.game === "dice" && clientSeed === b.clientSeed && nonce === b.nonce;
    const hashOk = same && (await sha256Hex(serverSeed)) === b.serverHash;
    fill(out,
      h("div", {}, "Roll: ", h("span", { class: "mono" }, (roll / 100).toFixed(2))),
      Number.isInteger(target) && chance >= 1 && chance <= 9999
        ? h("div", {}, `Roll ${dir === "under" ? "Under" : "Over"} ${(target / 100).toFixed(2)} (${(chance / 100).toFixed(2)} % chance): ${won ? "a win" : "a loss"}`,
          won && dice ? `, which pays ${exact(Math.floor(((BP - dice.houseEdgeBp) * 10_000) / chance))} at today's house edge.` : ".")
        : h("div", {}, "Fill in a target from 0.00 to 99.99."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that bet's hash.") : null,
      same ? h("div", {}, roll === b.detail.roll
        ? `✔ Same roll as the casino's result: ${b.detail.won ? `a win paying ${exact(b.detail.winMultiplierBp)}` : "a loss"} at that bet's ${pctBp(b.houseEdgeBp)} house edge.`
        : "✖ Different roll from the casino's result!") : null);
  }

  const prefill = () => {
    const b = shared.verify;
    if (!b) return;
    if (b.game === "mines") return minesBox.prefill(b);
    if (b.game === "blackjack") return blackjackBox.prefill(b);
    if (b.game === "hilo") return hiloBox.prefill(b);
    if (b.game === "bayou" || b.game === "bayou-free") return bayouBox.prefill(b);
    v.server.value = b.serverSeed ?? "";
    v.client.value = b.clientSeed;
    v.nonce.value = String(b.nonce);
    v.game.value = b.game === "keno" || b.game === "dice" ? b.game : "plinkko";
    showGame();
    if (b.game === "dice") {
      v.diceTarget.value = (b.detail.target / 100).toFixed(2);
      v.diceDir.value = b.detail.direction;
    } else if (b.game === "keno") {
      v.picks.value = b.detail.picks.join(", ");
      v.kenoRisk.value = b.detail.risk;
    } else {
      v.rows.value = String(b.detail.rows);
      v.risk.value = b.detail.risk;
    }
    if (b.serverSeed) void verify();
    else out.textContent = "This bet's server seed is still secret. Change seeds above to reveal it, then verify.";
  };
  window.addEventListener("pc:verify", prefill);
  const unwatch = watchTheme();
  void load().then(prefill);
  return {
    el,
    close() {
      unwatch();
      window.removeEventListener("pc:verify", prefill);
      backshotBox.close();
      drawBox.close();
    },
  };
}

// ================================================================ bet history

export function createHistory({ os, onSignedOut }) {
  const body = h("tbody");
  const more = h("button", { class: "btn23", type: "button", onclick: () => void load(true) }, "Load more");
  const el = h("div", { class: "pc dialog" },
    h("table", { class: "kit" }, h("thead", {}, h("tr", {}, ["Time", "Bet", "Game", "Pays", "Bonus", "Net", ""].map((t) => h("th", {}, t)))), body),
    h("div", { style: "display:flex;justify-content:space-between;margin-top:6px" }, h("button", { class: "btn23", type: "button", onclick: () => void load(false) }, "Refresh"), more));
  let oldest;

  async function load(append) {
    let bets;
    try {
      bets = await api(`/api/casino/bets${append && oldest ? `?before=${oldest}` : ""}`);
    } catch (error) {
      if (error.status === 401) return onSignedOut();
      return;
    }
    if (!append) body.replaceChildren();
    if (bets.length) oldest = bets.at(-1).id;
    more.disabled = bets.length < 50;
    for (const b of bets) {
      const net = b.payout + b.bonus - b.amount;
      const bonus = b.detail.bonus;
      body.append(h("tr", {},
        h("td", {}, new Date(b.at).toLocaleString()),
        h("td", { class: "n" }, num(b.amount)),
        h("td", {}, b.game === "mines"
          ? `Mines ${b.detail.mines} · ${b.detail.outcome === "bust" ? "hit a mine" : `${b.detail.revealed.length} safe`}`
          : b.game === "hilo"
            ? hiloHistoryText(b)
          : b.game === "blackjack"
            ? `Blackjack · ${b.detail.hands.map((x) => x.result).join(", ")}${b.detail.insurance ? " · insured" : ""}`
          : b.game === "keno"
            ? `Keno · ${b.detail.hits.length}/${b.detail.picks.length} hits · ${b.detail.risk}`
          : b.game === "bayou" || b.game === "bayou-free"
            ? bayouHistoryText(b)
            : b.game === "dice"
              ? `Dice · rolled ${(b.detail.roll / 100).toFixed(2)} · ${b.detail.direction} ${(b.detail.target / 100).toFixed(2)}`
              : `Plinkko ${b.detail.rows} · ${b.detail.risk}`),
        h("td", { title: exact(b.multiplierBp) }, b.game === "bayou-free" ? "FREE" : b.game === "dice" ? `${Number((b.multiplierBp / BP).toFixed(2))}x` : b.game === "mines" || b.game === "hilo" ? minesMult(b.multiplierBp) : shortMultiplier(b.multiplierBp)),
        h("td", { class: "n won", title: bonus ? [bonus.vipBp ? `${bonus.vip} +${pctBp(bonus.vipBp)}` : "", bonus.fullCardBp ? `Full card +${pctBp(bonus.fullCardBp)}` : ""].filter(Boolean).join(", ") : "" }, b.bonus ? `+${num(b.bonus)}` : ""),
        h("td", { class: `n ${net >= 0 ? "won" : "lost"}` }, `${net >= 0 ? "+" : "−"}${num(Math.abs(net))}`),
        h("td", {}, h("button", { class: "link", type: "button", onclick: () => verifyBet(os, b) }, "Verify"))));
    }
    if (!body.children.length) body.append(h("tr", {}, h("td", { colspan: 7 }, "No bets yet. Go play Hilo, Plinkko, Mines, Keno, Blackjack, Bayou Big Wheel or Dice!")));
  }
  const unwatch = watchTheme();
  void load(false);
  return { el, close: unwatch };
}

// ================================================================ art

function kenoArt() {
  const s = svgEl("svg", { width: 120, height: 76 });
  const hits = new Set([3, 9, 12]);
  const picks = new Set([3, 6, 9, 12, 14]);
  for (let i = 0; i < 16; i++) {
    const x = 6 + (i % 8) * 14;
    const y = 8 + Math.floor(i / 8) * 20;
    const fill = hits.has(i) ? "#2f962f" : picks.has(i) ? "#ffd700" : i === 1 || i === 10 ? "#000" : "#ece9d8";
    s.append(svgEl("rect", { x, y, width: 12, height: 16, rx: 2, fill, stroke: hits.has(i) ? "#ffd700" : "#7f9db9" }));
  }
  const t = svgEl("text", { x: 60, y: 68, "text-anchor": "middle", fill: "#ffd700", "font-size": 14, "font-weight": "bold", "font-family": "Arial Black, Tahoma" });
  t.textContent = "KENO";
  s.append(t);
  return s;
}

function backshotArt() {
  const c = h("canvas", { width: 240, height: 152, style: "width:120px;height:76px" });
  const g = c.getContext("2d");
  g.fillStyle = "#6b3a1a";
  g.fillRect(0, 0, 240, 152);
  g.fillStyle = "#138a3b";
  g.fillRect(14, 14, 212, 124);
  g.fillStyle = "#050505";
  for (const [x, y] of [[16, 16], [120, 14], [224, 16], [16, 136], [120, 138], [224, 136]]) {
    g.beginPath();
    g.arc(x, y, 9, 0, Math.PI * 2);
    g.fill();
  }
  // A little rack, the cue ball and a cue lining up the break.
  const balls = [1, 9, 2, 10, 8, 3, 11, 4, 12, 13];
  let i = 0;
  for (let row = 0; row < 4; row++) for (let k = 0; k <= row; k++) drawBall(g, balls[i++], 150 + row * 13, 76 + (2 * k - row) * 7.5, 7.2);
  drawBall(g, 0, 64, 76, 7.2);
  g.strokeStyle = "#e8d3a2";
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(50, 76);
  g.lineTo(4, 76);
  g.stroke();
  g.fillStyle = "#ffd700";
  g.font = "bold 22px Arial Black, Tahoma";
  g.textAlign = "center";
  g.fillText("8-BALL", 120, 130);
  return c;
}

function diceArt() {
  const s = svgEl("svg", { width: 120, height: 76 });
  const die = (x, y, pips, turn) => {
    const g = svgEl("g", { transform: `translate(${x} ${y}) rotate(${turn} 15 15)` });
    g.append(svgEl("rect", { width: 30, height: 30, rx: 5, fill: "#ece9d8", stroke: "#7f9db9", "stroke-width": 2 }));
    for (const [cx, cy] of pips) g.append(svgEl("circle", { cx, cy, r: 3, fill: "#b3201b" }));
    s.append(g);
  };
  die(26, 8, [[8, 8], [15, 15], [22, 22]], -12);
  die(62, 12, [[8, 8], [22, 8], [15, 15], [8, 22], [22, 22]], 10);
  const t = svgEl("text", { x: 60, y: 68, "text-anchor": "middle", fill: "#ffd700", "font-size": 14, "font-weight": "bold", "font-family": "Arial Black, Tahoma" });
  t.textContent = "DICE";
  s.append(t);
  return s;
}

function plinkkoArt() {
  const s = svgEl("svg", { width: 120, height: 80 });
  for (let r = 0; r < 4; r++) for (let i = 0; i <= r; i++) s.append(svgEl("circle", { cx: 60 + (i - r / 2) * 14, cy: 12 + r * 12, r: 2.5, fill: "#fff" }));
  s.append(svgEl("circle", { cx: 67, cy: 30, r: 4, fill: "#ffd700" }));
  ["#ff2a2a", "#ff7a00", "#ffd700", "#ffd700", "#ff7a00", "#ff2a2a"].forEach((c, i) => s.append(svgEl("rect", { x: 22 + i * 13, y: 62, width: 11, height: 8, fill: c })));
  return s;
}
const card = (text, red, rot) =>
  h("div", { style: `width:34px;height:48px;background:#fff;border-radius:3px;font:bold 14px Georgia;padding:2px;color:${red ? "#c00" : "#000"};transform:rotate(${rot}deg);box-shadow:1px 1px 2px #0006` }, text);
function cardsArt() {
  return h("div", { style: "display:flex" }, card("A♠", false, -10), card("K♥", true, 8));
}
function hiloArt() {
  return h("div", { style: "display:flex;align-items:center;gap:6px" }, h("span", { style: "color:#3f3;font-size:22px" }, "▲"), card("7♦", true, 0), h("span", { style: "color:#f33;font-size:22px" }, "▼"));
}
function slotsArt() {
  return h("div", { style: "border:3px solid var(--gold);background:#000;padding:2px;display:flex;gap:2px" },
    [..."777"].map((x) => h("span", { style: "background:#fff;color:#c00;font:bold 22px 'Arial Black';padding:0 4px" }, x)));
}
function crashArt() {
  const s = svgEl("svg", { width: 120, height: 60 });
  s.append(svgEl("path", { d: "M10 55 Q80 55 110 8", stroke: "#ffd700", "stroke-width": 3, fill: "none" }));
  const t = svgEl("text", { x: 46, y: 32, fill: "#fff", "font-size": 16, "font-weight": "bold", "font-family": "Tahoma" });
  t.textContent = "4.20x";
  s.append(t);
  return s;
}

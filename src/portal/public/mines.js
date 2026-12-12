// Mines for Polfwack Casino: a 5×5 board with hidden mines. Turn tiles, each safe one
// raises the multiplier, cash out before you hit a mine. The server holds the round and
// the layout; this window only shows what it is told, and can check a round afterwards.

import { api, fill, h } from "./lib.js";
import * as sound from "./sounds.js";

const BP = 10_000;
const TILES = 25;
const num = (n) => Number(n).toLocaleString();
/** 1.03x, 24.75x, 1,234x */
export const mult = (bp) => {
  const m = bp / BP;
  return m >= 1000 ? `${num(Math.floor(m))}×` : `${m.toFixed(2)}×`;
};
const pct = (p) => `${(p * 100).toFixed(p < 0.01 ? 3 : 1)} %`;

// ================================================================ the game window

export function createMines({ os, onSignedOut }) {
  const ledMult = h("div", { class: "led", title: "Current multiplier" }, "1.00×");
  const pays = h("div", { class: "pays" }, "");
  const next = h("div", { class: "next" }, "");
  const grid = h("div", { class: "mgrid", role: "grid", "aria-label": "Mines board" });
  const tiles = Array.from({ length: TILES }, (_, i) => {
    const b = h("button", { class: "mtile", type: "button", "aria-label": `Tile ${i + 1}: row ${Math.floor(i / 5) + 1}, column ${(i % 5) + 1}` });
    b.addEventListener("click", () => onTile(i));
    grid.append(b);
    return b;
  });
  const board = h("div", { class: "board" },
    h("div", { class: "mhud" }, h("span", { class: "lbl" }, "MULTIPLIER"), ledMult, pays, next),
    h("div", { class: "mgrid-wrap" }, grid));

  const amount = h("input", { type: "number", min: 1, step: 1, value: localStorage.getItem("pc.mines.bet") ?? 100, "aria-label": "Bet amount" });
  const minesSel = h("select", { "aria-label": "Mines" });
  const odds = h("div", { class: "mnote" }, "");
  const bigButton = h("button", { class: "go mbig", type: "button" }, "Start Round!");
  const randomButton = h("button", { class: "btn23", type: "button", disabled: true }, "Pick Random Tile");
  const clearButton = h("button", { class: "btn23", type: "button", hidden: true }, "Clear Pattern");
  const autoOn = h("input", { type: "checkbox" });
  const autoCount = h("input", { type: "number", min: 1, value: 25, "aria-label": "Rounds to play" });
  const stopDown = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if down by" });
  const stopUp = h("input", { type: "number", min: 0, value: "", placeholder: "off", "aria-label": "Stop if up by" });
  const autoHint = h("div", { class: "mnote" }, "Tick Auto-bet, then click tiles on the board to pick the pattern.");
  const autoBox = h("fieldset", { class: "kit auto", style: "margin-top:8px;padding:6px 8px" }, h("legend", {}, "Auto-bet"),
    h("label", {}, autoOn, " Play ", autoCount, " rounds"),
    h("label", {}, "Stop if down ", stopDown),
    h("label", {}, "Stop if up ", stopUp),
    autoHint);
  const recent = h("div", { class: "recent" }, "Recent: ");
  const inPlay = h("div", {}, "Loading…");
  const balanceEl = h("b", {}, "…");
  const maxWin = h("div", {}, "Max win: —");
  const bonusEl = h("div", { class: "bonus" });
  const fairEl = h("div", {}, "Fair ✔");

  const el = h("div", { class: "pc plinkko mines" },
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
          h("button", { class: "btn23", type: "button", onclick: () => setBet(Math.max(1, balance)) }, "Max"))),
        h("div", { class: "row" }, "Mines:", minesSel),
        h("div", { class: "row" }, "Odds:", odds)),
      h("div", {}, bigButton, h("div", { class: "mbtns" }, randomButton, clearButton), autoBox, recent)),
    h("div", { class: "status" }, inPlay, h("div", {}, "Balance: ", balanceEl), bonusEl, maxWin, fairEl));

  let cfg = null;
  let round = null; // the open round, as the server shows it
  let ended = null; // the last finished round, with its board
  let balance = 0;
  let busy = false;
  let closed = false;
  let auto = null; // { left, net, stopDown, stopUp }
  let autoTimer;
  let pattern = new Set(JSON.parse(localStorage.getItem("pc.mines.pattern") ?? "[]"));
  const recentList = [];

  function setBet(v) {
    amount.value = String(v);
    localStorage.setItem("pc.mines.bet", amount.value);
  }
  amount.addEventListener("change", () => setBet(Math.max(1, Math.floor(Number(amount.value) || 1))));
  minesSel.addEventListener("change", () => {
    localStorage.setItem("pc.mines.mines", minesSel.value);
    trimPattern();
    draw();
  });
  autoOn.addEventListener("change", () => {
    // Picking a pattern starts from a clean board.
    ended = null;
    draw();
  });
  clearButton.addEventListener("click", () => {
    sound.click();
    pattern.clear();
    savePattern();
    draw();
  });
  randomButton.addEventListener("click", () => {
    if (!round) return;
    const free = [...Array(TILES).keys()].filter((i) => !round.revealed.includes(i));
    void reveal(free[Math.floor(Math.random() * free.length)]);
  });
  bigButton.addEventListener("click", () => {
    if (auto) return stopAuto("Stopped.");
    if (round) return void cashOut();
    if (autoOn.checked && cfg?.autoBet) return startAuto();
    void start();
  });

  const savePattern = () => localStorage.setItem("pc.mines.pattern", JSON.stringify([...pattern]));
  function trimPattern() {
    const most = TILES - Number(minesSel.value);
    while (pattern.size > most) pattern.delete([...pattern].at(-1));
    savePattern();
  }

  // ---- talking to the casino ----

  async function call(path, body) {
    try {
      return await api(path, body);
    } catch (error) {
      if (error.status === 401) onSignedOut();
      else {
        if (error.status !== 429) os.balloon("Mines", error.message);
        sound.error();
        // The round may have ended on the server (stale timeout, or another tab).
        if (error.status === 409) void load();
      }
      return null;
    }
  }

  async function load() {
    const r = await call("/api/casino/mines");
    if (!r || closed) return;
    cfg = r;
    balance = r.balance;
    const keep = Number(minesSel.value || localStorage.getItem("pc.mines.mines") || r.defaultMines);
    fill(minesSel, Array.from({ length: r.maxMines - r.minMines + 1 }, (_, i) => h("option", { value: r.minMines + i }, String(r.minMines + i))));
    minesSel.value = String(Math.min(r.maxMines, Math.max(r.minMines, keep)));
    round = r.round;
    if (round) {
      ended = null;
      minesSel.value = String(round.mines);
      setBet(round.amount);
    }
    showBonus(r.bonus);
    autoBox.hidden = !r.autoBet;
    autoCount.max = String(r.maxAutoRounds);
    fairEl.textContent = `Fair ✔ nonce ${r.seeds.nonce}`;
    fairEl.title = `Server seed hash ${r.seeds.serverHash}\nClient seed ${r.seeds.clientSeed}`;
    trimPattern();
    draw();
  }

  async function start() {
    if (busy || !cfg) return;
    const bet = { amount: Math.floor(Number(amount.value)), mines: Number(minesSel.value), requestId: crypto.randomUUID() };
    if (!(bet.amount >= 1)) return os.balloon("Mines", "Bet at least 1 chip.");
    sound.unlock();
    sound.click();
    busy = true;
    const r = await call("/api/casino/mines/start", bet);
    busy = false;
    if (!r) return;
    round = r;
    ended = null;
    balance = r.balance;
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    draw();
  }

  async function reveal(tile) {
    if (busy || !round || round.revealed.includes(tile)) return;
    sound.unlock();
    busy = true;
    const r = await call("/api/casino/mines/reveal", { roundId: round.id, tile, requestId: crypto.randomUUID() });
    busy = false;
    if (!r) return;
    if (r.status === "open") {
      round = r;
      sound.gem(r.revealed.length);
      draw(tile);
    } else finish(r, tile);
  }

  async function cashOut() {
    if (busy || !round) return;
    if (round.revealed.length === 0) return os.balloon("Mines", "Turn over at least one tile first.");
    busy = true;
    const r = await call("/api/casino/mines/cashout", { roundId: round.id, requestId: crypto.randomUUID() });
    busy = false;
    if (r) finish(r);
  }

  /** The round is over: show the whole board and what it paid. */
  function finish(r, lastTile) {
    round = null;
    ended = r;
    balance = r.balance;
    const res = r.result;
    if (res.outcome === "bust") sound.boom();
    else sound.cashout(res.multiplierBp / BP);
    recentList.unshift(res);
    recentList.length = Math.min(recentList.length, 8);
    if (auto) auto.net += res.net;
    draw(lastTile);
    if (!auto && res.outcome !== "bust" && res.outcome !== "cashout") {
      const why = { cleared: "You cleared the board!", capped: "You reached the casino's top prize for one round.", stale: "The round was left too long, so it was cashed out for you.", void: "The round was left too long before any tile, so your bet came back.", admin: "An admin closed the round." }[res.outcome];
      if (why) os.balloon("Mines", `${why} ${res.payout ? `Paid ${num(res.payout)} chips.` : ""}`);
    }
  }

  /** What a win earns on top: the VIP level's bonus and the full punch card's (as in Plinkko). */
  function showBonus(b) {
    if (!b) return;
    const pctBp = (bp) => `${Number((bp / 100).toFixed(2))} %`;
    const parts = [b.vipBp ? `${b.vip} +${pctBp(b.vipBp)}` : "", b.fullCardBp ? `Full card +${pctBp(b.fullCardBp)}` : ""].filter(Boolean);
    bonusEl.textContent = parts.length ? `Win bonus: ${parts.join(" · ")}` : `VIP: ${b.vip}`;
    bonusEl.title = parts.length ? "Paid on top of your winnings (profit), as its own line. The round itself is unchanged and still verifies." : "Reach Silver for a bonus on every win.";
    bonusEl.classList.toggle("on", parts.length > 0);
  }

  function onTile(i) {
    if (round) return void reveal(i);
    if (autoOn.checked && cfg?.autoBet && !auto) {
      sound.click();
      if (pattern.has(i)) pattern.delete(i);
      else if (pattern.size < TILES - Number(minesSel.value)) pattern.add(i);
      else return os.balloon("Mines", `With ${minesSel.value} mines you can pick at most ${TILES - Number(minesSel.value)} tiles.`);
      savePattern();
      draw();
      return;
    }
    // No round yet: clicking a tile starts one and turns it, like a shortcut.
    void start().then(() => round && reveal(i));
  }

  // ---- auto-bet ----

  function startAuto() {
    if (pattern.size === 0) return os.balloon("Auto-bet", "Click tiles on the board to pick the ones to turn each round.");
    auto = {
      left: Math.max(1, Math.min(cfg.maxAutoRounds, Math.floor(Number(autoCount.value) || 1))),
      net: 0,
      stopDown: Math.max(0, Number(stopDown.value) || 0),
      stopUp: Math.max(0, Number(stopUp.value) || 0),
    };
    sound.unlock();
    draw();
    autoStep();
  }

  function stopAuto(why) {
    if (!auto) return;
    clearTimeout(autoTimer);
    const net = auto.net;
    auto = null;
    draw();
    if (why) os.balloon("Auto-bet stopped", `${why} Net: ${net >= 0 ? "+" : ""}${num(net)} chips.`);
  }

  async function autoStep() {
    if (!auto || closed) return;
    if (auto.stopDown && -auto.net >= auto.stopDown) return stopAuto(`You reached your ${num(auto.stopDown)} loss limit.`);
    if (auto.stopUp && auto.net >= auto.stopUp) return stopAuto(`You reached your +${num(auto.stopUp)} win limit.`);
    if (auto.left <= 0) return stopAuto("All rounds played.");
    auto.left--;
    const body = { amount: Math.floor(Number(amount.value)), mines: Number(minesSel.value), tiles: [...pattern], requestId: crypto.randomUUID() };
    busy = true;
    const r = await call("/api/casino/mines/auto", body);
    busy = false;
    if (!r) return stopAuto("The casino refused the round.");
    fairEl.textContent = `Fair ✔ nonce ${r.nonce + 1}`;
    // Show the tiles going over, quickly, then the board.
    const shown = r.revealed;
    round = { ...r, status: "open", revealed: [] };
    ended = null;
    for (let k = 0; k < shown.length && !closed; k++) {
      round.revealed = shown.slice(0, k + 1);
      if (!r.result.mineTiles.includes(shown[k])) sound.gem(k + 1);
      draw(shown[k], true);
      await wait(90);
    }
    finish(r, shown.at(-1));
    autoTimer = setTimeout(autoStep, 650);
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- drawing ----

  function draw(popTile, replay = false) {
    if (!cfg) return;
    const m = Number(round?.mines ?? ended?.mines ?? minesSel.value);
    const table = cfg.tables[m] ?? [];
    const playing = Boolean(round) && !replay;
    const picking = !round && !auto && autoOn.checked && cfg.autoBet;
    const mineSet = new Set(ended?.result?.mineTiles ?? []);
    const turned = new Set(round?.revealed ?? ended?.revealed ?? []);
    tiles.forEach((b, i) => {
      b.className = "mtile";
      b.replaceChildren();
      b.disabled = Boolean(auto) || busy && !playing || (round ? turned.has(i) || replay : false);
      if (round || ended) {
        const isMine = mineSet.has(i);
        if (turned.has(i) && !isMine) {
          b.classList.add("safe");
          b.append(h("span", { class: "mchip" }));
        } else if (ended && isMine) {
          b.classList.add("mine");
          b.append(h("span", { class: "mbomb" }));
          if (ended.result.bustTile === i) b.classList.add("bust");
          else b.classList.add("ghost");
        } else if (ended) {
          b.classList.add("safe", "ghost");
          b.append(h("span", { class: "mchip" }));
        }
        if (i === popTile) b.classList.add("pop");
      }
      if ((picking || auto) && pattern.has(i) && !turned.has(i)) b.classList.add("picked");
      b.setAttribute("aria-label", `Tile ${i + 1}${turned.has(i) ? (mineSet.has(i) ? ": mine" : ": safe") : ended && mineSet.has(i) ? ": was a mine" : ""}`);
    });

    // The heads-up: what this round is worth now, and the odds of the next tile.
    const r = round ?? ended;
    if (round) {
      ledMult.textContent = mult(round.multiplierBp ?? BP);
      pays.textContent = round.revealed.length ? `= ${num(round.payout)} chips` : `Bet ${num(round.amount)} chips`;
      next.textContent = round.nextMultiplierBp ? `Next tile: ${mult(round.nextMultiplierBp)} · ${pct(round.nextChance)} safe` : "";
    } else if (r?.result) {
      ledMult.textContent = mult(r.result.multiplierBp);
      pays.textContent = r.result.outcome === "bust" ? `BOOM! −${num(r.amount)} chips` : `+${num(r.result.net)} chips (paid ${num(r.result.payout)}${r.result.bonus ? ` + ${num(r.result.bonus)} bonus` : ""})`;
      next.textContent = "";
    } else {
      ledMult.textContent = "1.00×";
      pays.textContent = "";
      next.textContent = table[1] ? `First tile: ${mult(table[1])} · ${pct((TILES - m) / TILES)} safe` : "";
    }
    odds.textContent = table.length > 1
      ? `${TILES - m} safe tiles. 1 → ${mult(table[1])}, 5 → ${table[5] ? mult(table[5]) : "—"}, all → ${mult(table.at(-1))}`
      : "";
    const top = cfg.maxMultiplier ? Math.min(table.at(-1) ?? 0, cfg.maxMultiplier * BP) : table.at(-1);
    maxWin.textContent = `Max win: ${top ? mult(top) : "—"}${cfg.maxPayout ? ` (cap ${num(cfg.maxPayout)})` : ""}`;
    maxWin.title = `House edge ${(cfg.houseEdgeBp / 100).toFixed(2)} %`;

    // The big button: start, cash out, or stop the auto-bet.
    bigButton.classList.toggle("cash", Boolean(round) && !auto);
    bigButton.disabled = !cfg.enabled && !round && !auto;
    bigButton.textContent = auto ? `Stop Auto (${auto.left} left)` : round
      ? (round.revealed.length ? `Cash Out ${num(round.payout)}` : "Pick a tile…")
      : !cfg.enabled ? "Mines is closed" : autoOn.checked && cfg.autoBet ? "Start Auto-bet" : "Start Round!";
    randomButton.disabled = !round || busy || Boolean(auto);
    clearButton.hidden = !picking;
    minesSel.disabled = amount.disabled = Boolean(round) || Boolean(auto);
    autoOn.disabled = Boolean(round) || Boolean(auto);
    autoHint.textContent = pattern.size ? `${pattern.size} tile${pattern.size === 1 ? "" : "s"} picked. Each round turns them in the order you picked.` : "Tick Auto-bet, then click tiles on the board to pick the pattern.";

    balanceEl.textContent = num(balance);
    inPlay.textContent = auto ? `Auto-bet: ${auto.left} left · net ${auto.net >= 0 ? "+" : ""}${num(auto.net)}`
      : round ? `${round.mines} mines · ${round.revealed.length} safe so far${round.staleAt ? ` · round kept until ${new Date(round.staleAt).toLocaleTimeString()}` : ""}`
      : !cfg.enabled ? "Mines is closed right now." : "Ready.";
    fill(recent, "Recent: ", recentList.map((x) => h("span", {
      style: x.outcome === "bust" ? "background:#555;color:#fff" : `background:${x.multiplierBp >= 10 * BP ? "#ff2a2a;color:#fff" : x.multiplierBp >= 2 * BP ? "#ff7a00" : "#ffd700"}`,
      title: x.outcome,
    }, x.outcome === "bust" ? "✖" : mult(x.multiplierBp))));
  }

  const onSeeds = () => void load();
  window.addEventListener("pc:seeds", onSeeds);
  void load();
  // The casino theme admins pick (the lobby keeps it fresh while it is open).
  api("/api/casino/theme").then((t) => (document.body.dataset.casinoTheme = t.theme || "classic"), () => {});
  return {
    el,
    close() {
      closed = true;
      clearTimeout(autoTimer);
      window.removeEventListener("pc:seeds", onSeeds);
    },
  };
}

// ================================================================ fairness

/** The same shuffle as the server (src/casino/mines.ts), so anyone can check a round. */
export async function verifyMines(serverSeed, clientSeed, nonce, mines) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(serverSeed), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const floats = [];
  for (let round = 0; floats.length < mines; round++) {
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${clientSeed}:${nonce}:${round}`)));
    for (let i = 0; i + 4 <= bytes.length && floats.length < mines; i += 4) {
      floats.push(bytes[i] / 256 + bytes[i + 1] / 256 ** 2 + bytes[i + 2] / 256 ** 3 + bytes[i + 3] / 256 ** 4);
    }
  }
  const left = [...Array(TILES).keys()];
  return floats.map((f) => left.splice(Math.floor(f * left.length), 1)[0]).sort((a, b) => a - b);
}

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A "Verify a Mines round" box for the Provably Fair window. */
export function createMinesVerifier() {
  const v = {
    server: h("input", { type: "text", "aria-label": "Server seed", style: "width:100%" }),
    client: h("input", { type: "text", "aria-label": "Client seed", style: "width:100%" }),
    nonce: h("input", { type: "number", min: 0, value: 0, "aria-label": "Nonce" }),
    mines: h("input", { type: "number", min: 1, max: 24, value: 3, "aria-label": "Mines" }),
  };
  const out = h("div", { class: "out" }, "Fill in a revealed server seed and press Verify.");
  let bet = null;

  async function verify() {
    sound.click();
    const serverSeed = v.server.value.trim();
    if (!serverSeed) return void (out.textContent = "The server seed is shown here only after you change seeds.");
    const m = Math.min(24, Math.max(1, Math.floor(Number(v.mines.value) || 1)));
    const layout = await verifyMines(serverSeed, v.client.value.trim(), Number(v.nonce.value), m);
    const same = bet && v.client.value.trim() === bet.clientSeed && Number(v.nonce.value) === bet.nonce && m === bet.detail.mines;
    const hashOk = same && (await sha256Hex(serverSeed)) === bet.serverHash;
    const turned = new Set(same ? bet.detail.revealed : []);
    const mini = h("div", { class: "mines-mini" },
      [...Array(TILES).keys()].map((i) => h("span", {
        class: [layout.includes(i) ? "m" : "", turned.has(i) ? "t" : ""].join(" ").trim(),
        title: `Tile ${i + 1}${layout.includes(i) ? ": mine" : ""}`,
      })));
    fill(out,
      h("div", {}, "Mines on tiles: ", h("span", { class: "mono" }, layout.map((x) => x + 1).join(", "))),
      mini,
      h("div", { class: "mnote" }, "Black = mine, green = safe. On your round: gold = tiles you turned, red = the mine you hit."),
      same ? h("div", {}, hashOk ? "✔ Server seed matches the hash shown when you played." : "✖ Server seed doesn't match that round's hash.") : null,
      same ? h("div", {}, JSON.stringify(layout) === JSON.stringify(bet.detail.mineTiles) ? "✔ Same mines as the casino's board." : "✖ Different mines from the casino's board!") : null);
  }

  const el = h("fieldset", { class: "kit" }, h("legend", {}, "Verify a Mines round"),
    h("div", { class: "row" }, "Server seed:", v.server),
    h("div", { class: "row" }, "Client seed:", v.client),
    h("div", { class: "row" }, "Nonce:", v.nonce),
    h("div", { class: "row" }, "Mines:", v.mines),
    h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn23", type: "button", onclick: verify }, "Verify")),
    out);

  return {
    el,
    /** Fills in the revealed seeds after a seed change. */
    seeds(serverSeed, clientSeed) {
      v.server.value = serverSeed;
      v.client.value = clientSeed;
    },
    /** Opens on one round from the bet history. */
    prefill(b) {
      bet = b;
      v.server.value = b.serverSeed ?? "";
      v.client.value = b.clientSeed;
      v.nonce.value = String(b.nonce);
      v.mines.value = String(b.detail.mines);
      if (b.serverSeed) void verify();
      else out.textContent = "This round's server seed is still secret. Change seeds above to reveal it, then verify.";
      el.scrollIntoView?.({ block: "nearest" });
    },
  };
}

// ================================================================ lobby art

export function minesArt() {
  const cells = [0, 0, 1, 0, 2, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0];
  return h("div", { class: "mines-art", "aria-hidden": "true" }, cells.map((c) => h("span", { class: c === 1 ? "s" : c === 2 ? "m" : "" })));
}

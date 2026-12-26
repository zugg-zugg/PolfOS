// PolfOS system sounds, made in the browser with the Web Audio API. No sound files:
// every tune here is original. Browsers allow sound only after a click or key press,
// so unlock() runs from one.

let ctx;
let master;
let casinoBus;
let enabled = localStorage.getItem("pwtv.sound") !== "off";

/** Volume levels 0-1, like the Windows volume mixer. "tv" is the PolfwackTV player's own slider. */
export const CHANNELS = ["master", "system", "casino", "tv"];
const stored = (name, fallback) => {
  const v = Number(localStorage.getItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`));
  return Number.isFinite(v) && localStorage.getItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`) !== null ? v : fallback;
};
const levels = { master: stored("master", 1), system: stored("system", 1), casino: stored("casino", 0.8), tv: stored("tv", 0.8) };

export const level = (name) => levels[name];
/** Master volume times the channel, and nothing while muted. */
export const effective = (name) => (enabled ? levels.master * levels[name] : 0);
export function setLevel(name, value) {
  levels[name] = Math.min(1, Math.max(0, Number(value)));
  localStorage.setItem(name === "tv" ? "pwtv.volume" : `pwtv.level.${name}`, String(levels[name]));
  applyLevels();
}

export const soundOn = () => enabled;
/** Mute is the speaker's own checkbox: it silences everything, the TV included. */
export function setSound(on) {
  enabled = on;
  localStorage.setItem("pwtv.sound", on ? "on" : "off");
  applyLevels();
}

function applyLevels() {
  if (master) master.gain.value = 0.35 * effective("system");
  if (casinoBus) casinoBus.gain.value = 0.35 * effective("casino");
  window.dispatchEvent(new CustomEvent("pwtv:volume"));
}

/** Call from a click handler. */
export function unlock() {
  if (!ctx) {
    const Ctx = window.AudioContext ?? window.webkitAudioContext;
    if (!Ctx) return;
    ctx = new Ctx();
    master = ctx.createGain();
    master.gain.value = 0.35 * effective("system");
    casinoBus = ctx.createGain();
    casinoBus.gain.value = 0.35 * effective("casino");
    casinoBus.connect(ctx.destination);
    // A short echo gives the chimes some room, like the speakers of the time.
    const delay = ctx.createDelay();
    delay.delayTime.value = 0.23;
    const feedback = ctx.createGain();
    feedback.gain.value = 0.28;
    const wet = ctx.createGain();
    wet.gain.value = 0.35;
    master.connect(ctx.destination);
    master.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(wet);
    wet.connect(ctx.destination);
  }
  if (ctx.state === "suspended") void ctx.resume();
}

function note(freq, at, length, { type = "sine", volume = 0.5, attack = 0.02, detune = 0, bus } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  osc.detune.value = detune;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain);
  gain.connect(bus ?? master);
  osc.start(t);
  osc.stop(t + length + 0.05);
}

function swell(at, length, volume) {
  const t = ctx.currentTime + at;
  const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * length), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(400, t);
  filter.frequency.exponentialRampToValueAtTime(3200, t + length);
  filter.Q.value = 0.8;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + length * 0.6);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  src.start(t);
}

function play(fn) {
  if (!enabled) return;
  unlock();
  if (ctx) fn();
}

/** The log-on chime: a warm swell, then a rising chord that rings out. */
export const startup = () =>
  play(() => {
    swell(0, 1.1, 0.08);
    // A flat major chord with an added ninth, rolled upwards.
    const notes = [207.65, 311.13, 415.3, 523.25, 622.25, 932.33];
    notes.forEach((f, i) => {
      const at = 0.35 + i * 0.13;
      note(f, at, 2.8 - i * 0.2, { type: "triangle", volume: 0.22, attack: 0.05 });
      note(f * 2, at, 1.8 - i * 0.15, { type: "sine", volume: 0.07, attack: 0.04, detune: 6 });
    });
    // A soft bell on top to finish.
    note(1244.51, 1.3, 2.2, { volume: 0.06, attack: 0.01 });
  });

export const logoff = () =>
  play(() => {
    [932.33, 622.25, 415.3, 311.13].forEach((f, i) =>
      note(f, i * 0.12, 1.4, { type: "triangle", volume: 0.18, attack: 0.03 }),
    );
  });

export const click = () => play(() => note(1800, 0, 0.04, { type: "square", volume: 0.04, attack: 0.002 }));

export const open = () =>
  play(() => {
    note(660, 0, 0.12, { type: "triangle", volume: 0.12 });
    note(990, 0.06, 0.16, { type: "triangle", volume: 0.1 });
  });

export const minimize = () =>
  play(() => {
    note(880, 0, 0.1, { type: "triangle", volume: 0.1 });
    note(587, 0.05, 0.14, { type: "triangle", volume: 0.09 });
  });

export const close = () => play(() => note(440, 0, 0.16, { type: "triangle", volume: 0.12 }));

export const notify = () =>
  play(() => {
    note(784, 0, 0.5, { volume: 0.14, attack: 0.005 });
    note(1175, 0.11, 0.6, { volume: 0.12, attack: 0.005 });
  });

export const error = () =>
  play(() => {
    note(523, 0, 0.35, { type: "triangle", volume: 0.16, attack: 0.005 });
    note(392, 0.14, 0.45, { type: "triangle", volume: 0.16, attack: 0.005 });
  });

// ---- PolfIM ----

function glide(from, to, at, length, { type = "triangle", volume = 0.12 } = {}) {
  const t = ctx.currentTime + at;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.exponentialRampToValueAtTime(to, t + length);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain);
  gain.connect(master);
  osc.start(t);
  osc.stop(t + length + 0.05);
}

/** A buddy came online: a rising slide and a knock. */
export const doorOpen = () =>
  play(() => {
    glide(220, 520, 0, 0.35, { type: "sawtooth", volume: 0.04 });
    note(784, 0.3, 0.25, { type: "triangle", volume: 0.12, attack: 0.005 });
  });

/** A buddy went offline: a falling slide and a soft thud. */
export const doorClose = () =>
  play(() => {
    glide(520, 200, 0, 0.3, { type: "sawtooth", volume: 0.04 });
    note(130, 0.28, 0.2, { type: "sine", volume: 0.25, attack: 0.003 });
  });

/** A message came in: two quick bell notes. */
export const imReceive = () =>
  play(() => {
    note(1046.5, 0, 0.35, { volume: 0.13, attack: 0.003 });
    note(1396.9, 0.08, 0.45, { volume: 0.11, attack: 0.003 });
  });

/** A message went out: a short upward swish. */
export const imSend = () => play(() => glide(500, 1400, 0, 0.12, { type: "sine", volume: 0.08 }));

// ---- Polfwack Casino: on its own channel in the mixer ----

function casino(fn) {
  if (!enabled) return;
  unlock();
  if (ctx) fn();
}

/** A ball touching a peg: a short wooden tick, pitched by the row. */
export const peg = (row = 0) =>
  casino(() => note(900 + row * 45 + Math.random() * 60, 0, 0.05, { type: "triangle", volume: 0.12, attack: 0.002, bus: casinoBus }));

/** Landing: lower for a loss, a little run of notes for a win, a fanfare for a big one. */
export const land = (multiplier) =>
  casino(() => {
    if (multiplier < 1) return note(196, 0, 0.25, { type: "triangle", volume: 0.15, bus: casinoBus });
    const run = multiplier >= 10 ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : multiplier >= 2 ? [659.25, 783.99, 1046.5] : [783.99];
    run.forEach((f, i) => note(f, i * 0.08, 0.5, { type: "square", volume: multiplier >= 10 ? 0.12 : 0.08, attack: 0.005, bus: casinoBus }));
  });

/** Keno: a soft tick for each drawn ball, climbing a little as the draw goes on. */
export const kenoTick = (ball = 0) =>
  casino(() => note(620 + ball * 30, 0, 0.06, { type: "triangle", volume: 0.1, attack: 0.002, bus: casinoBus }));

/** Keno: a bell-like chime when a ball hits one of your numbers, higher with each hit. */
export const kenoHit = (hit = 1) =>
  casino(() => {
    const f = [659.25, 783.99, 880, 1046.5, 1174.66, 1318.51, 1567.98, 1760, 2093, 2349.32][Math.min(9, Math.max(0, hit - 1))];
    note(f, 0, 0.45, { type: "sine", volume: 0.14, attack: 0.004, bus: casinoBus });
    note(f * 2, 0.01, 0.25, { type: "sine", volume: 0.04, attack: 0.004, bus: casinoBus });
  });

/** Dice: a quick rattle as the roll starts. */
export const diceRoll = () =>
  casino(() => [0, 0.05, 0.1, 0.16].forEach((at, i) => note(500 + i * 90, at, 0.04, { type: "square", volume: 0.06, attack: 0.002, bus: casinoBus })));

export const coins = () =>
  casino(() => [1567.98, 2093, 1567.98, 2637].forEach((f, i) => note(f, i * 0.06, 0.18, { type: "square", volume: 0.06, attack: 0.002, bus: casinoBus })));

// ---- Backshot Billiards (casino channel) ----

/** Two balls meeting: a short, hard click. */
export const poolHit = () =>
  casino(() => note(2200 + Math.random() * 300, 0, 0.03, { type: "square", volume: 0.07, attack: 0.001, bus: casinoBus }));

/** A ball off a cushion: a soft, low thud. */
export const poolCushion = () =>
  casino(() => note(150 + Math.random() * 30, 0, 0.08, { type: "sine", volume: 0.12, attack: 0.003, bus: casinoBus }));

/** A ball dropping: a hollow knock and a quick roll down. */
export const poolPocket = () =>
  casino(() => {
    note(330, 0, 0.09, { type: "triangle", volume: 0.14, attack: 0.002, bus: casinoBus });
    note(220, 0.07, 0.12, { type: "triangle", volume: 0.1, attack: 0.002, bus: casinoBus });
    note(165, 0.15, 0.14, { type: "triangle", volume: 0.07, attack: 0.002, bus: casinoBus });
  });

// ---- Mines (casino channel) ----

/** A safe tile: a bright chime that climbs a step with each one. */
export const gem = (step = 1) =>
  casino(() => {
    const f = 587.33 * 2 ** (Math.min(step - 1, 24) / 12);
    note(f, 0, 0.3, { type: "sine", volume: 0.16, attack: 0.003, bus: casinoBus });
    note(f * 2, 0.04, 0.25, { type: "triangle", volume: 0.05, attack: 0.003, bus: casinoBus });
  });

/** A mine: a low thump that drops away, with a buzz on top. */
export const boom = () =>
  casino(() => {
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(180, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.6);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
    osc.connect(gain);
    gain.connect(casinoBus);
    osc.start(t);
    osc.stop(t + 0.75);
    note(55, 0, 0.6, { type: "sine", volume: 0.35, attack: 0.002, bus: casinoBus });
  });

/** Cashing out: a rising run, longer for bigger multipliers, then coins. */
export const cashout = (multiplier = 1) =>
  casino(() => {
    const run = multiplier >= 10 ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : [659.25, 783.99, 1046.5];
    run.forEach((f, i) => note(f, i * 0.07, 0.4, { type: "square", volume: 0.08, attack: 0.004, bus: casinoBus }));
    [1567.98, 2093].forEach((f, i) => note(f, run.length * 0.07 + i * 0.06, 0.18, { type: "square", volume: 0.05, attack: 0.002, bus: casinoBus }));
  });

// ---- Hilo (casino channel) ----

/** A card turned over: a soft papery snap. */
export const cardFlip = () =>
  casino(() => {
    note(2400 + Math.random() * 300, 0, 0.025, { type: "triangle", volume: 0.05, attack: 0.001, bus: casinoBus });
    note(420, 0.01, 0.05, { type: "square", volume: 0.03, attack: 0.001, bus: casinoBus });
  });

/** A wrong guess: three square notes falling, like an old arcade cabinet. */
export const hiloLose = () =>
  casino(() => [[392, 0], [311.13, 0.12], [233.08, 0.24]].forEach(([f, at]) => note(f, at, 0.22, { type: "square", volume: 0.06, attack: 0.004, bus: casinoBus })));

/** A called shot hit: a fanfare up the major chord, then coins. */
export const hiloShot = () =>
  casino(() => {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => note(f, i * 0.09, 0.35, { type: "square", volume: 0.07, attack: 0.004, bus: casinoBus }));
    for (const f of [1046.5, 1318.5, 1567.98]) note(f, 0.4, 0.8, { type: "triangle", volume: 0.06, attack: 0.01, bus: casinoBus });
    [1567.98, 2093, 1567.98, 2637].forEach((f, i) => note(f, 0.5 + i * 0.06, 0.18, { type: "square", volume: 0.05, attack: 0.002, bus: casinoBus }));
  });

// ---- Bayou Big Wheel (casino channel) ----

/** A peg passing the leather flapper: a dry wooden click. */
export const bayouPeg = () =>
  casino(() => {
    note(260 + Math.random() * 40, 0, 0.04, { type: "square", volume: 0.05, attack: 0.001, bus: casinoBus });
    note(1700 + Math.random() * 200, 0, 0.015, { type: "triangle", volume: 0.05, attack: 0.001, bus: casinoBus });
  });

/** The bonus wheel's lighter brass pegs. */
export const bayouBonusPeg = () => casino(() => note(1250 + Math.random() * 80, 0, 0.03, { type: "triangle", volume: 0.07, attack: 0.001, bus: casinoBus }));

/** A squeezebox-style run up a G chord: two reeds a little out of tune with each other, like an accordion. Longer for a big win. */
export const bayouWin = (big = false) =>
  casino(() => {
    const run = big ? [392, 493.88, 587.33, 783.99, 987.77, 1174.66] : [392, 493.88, 587.33, 783.99];
    run.forEach((f, i) => {
      for (const detune of [-9, 9]) note(f, i * 0.11, 0.32, { type: "sawtooth", volume: 0.035, attack: 0.02, detune, bus: casinoBus });
    });
    const end = run.length * 0.11;
    for (const f of [392, 493.88, 587.33]) for (const detune of [-9, 9]) note(f, end, big ? 1.1 : 0.7, { type: "sawtooth", volume: 0.03, attack: 0.03, detune, bus: casinoBus });
  });

/** A loss: two low squeezebox notes, down a step. */
export const bayouLose = () =>
  casino(() => [[220, 0], [196, 0.16]].forEach(([f, at]) => {
    for (const detune of [-8, 8]) note(f, at, 0.35, { type: "sawtooth", volume: 0.03, attack: 0.02, detune, bus: casinoBus });
  }));

/** The riverboat's steam whistle: a three-note chord that swells in, for the Belle and a Free Spin. */
export const bayouWhistle = () =>
  casino(() => {
    for (const f of [466.16, 587.33, 698.46]) {
      note(f, 0, 1.1, { type: "triangle", volume: 0.07, attack: 0.12, bus: casinoBus });
      note(f, 0, 1.1, { type: "sine", volume: 0.05, attack: 0.15, detune: 12, bus: casinoBus });
    }
  });

// ---- Bustin.tv ----

/** Bustin On: the spitball leaves the straw, a quick rising "fwip". */
export const spit = () =>
  play(() => {
    swell(0, 0.18, 0.12);
    glide(300, 1100, 0, 0.14, { type: "sine", volume: 0.07 });
  });

/** Bustin On: the splat, a wet low thump with a slap of noise. */
export const splat = () =>
  play(() => {
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.exponentialRampToValueAtTime(55, t + 0.25);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.4, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    osc.connect(gain);
    gain.connect(master);
    osc.start(t);
    osc.stop(t + 0.35);
    const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.12), ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 1800;
    const ng = ctx.createGain();
    ng.gain.value = 0.25;
    src.connect(filter);
    filter.connect(ng);
    ng.connect(master);
    src.start(t);
  });

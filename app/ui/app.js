import { visible } from "./expr.js";
import { createBoard } from "./board.js";
import { ABOUT, ABOUT_ZONE, RS8_POINTS, createMatrix, createZone, effectId, isReactive, shown, zoneId } from "./effects.js";

const $ = (id) => document.getElementById(id);
const invoke = (cmd, args) => {
  const core = window.__TAURI__?.core;
  return core ? core.invoke(cmd, args) : Promise.reject("Hãy mở giao diện này bằng ứng dụng KeyLab.");
};
const h = (tag, props = {}, ...kids) => {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.filter((k) => k !== null && k !== undefined));
  return el;
};
const hex = (n) => n.toString(16).padStart(4, "0").toUpperCase();
const ids = (o) => `${hex(o.vid)}:${hex(o.pid)}`;
const same = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);
const message = (e) => (typeof e === "string" ? e : e?.message || "Có lỗi không rõ.");

const S = {
  page: "led", devices: [], defs: [], session: null, busy: false,
  values: {}, saved: {}, confirmed: {}, undo: [], redo: [], lastEffect: {},
  cards: [], active: null, battery: null, lost: false, bt: [], store: null,
  held: new Set(), choice: {}, // held: devices we must not auto-connect to again
  perKey: false, live: false, keysFx: null, edit: { h: 0, s: 255, v: 255 }, // perKey: keys have LEDs; live: the firmware can show their colours
};
const IDLE = "keylab_idle"; // seconds until the lights go off; a setting of the keyboard, not of a light profile
const PK = "keylab_keys"; // r,g,b per key of the definition
const isDongle = (d) => d.vid === 0x36B0 && d.pid === 0x3002; // 2.4G receiver: lights can be sent through it, nothing can be read
const hasDongle = () => S.devices.some(isDongle);
const isRs8 = (k) => /^rs ?8/i.test(k.name);
// The Bluetooth keyboard to talk about: with the RS8's receiver in, another brand's keyboard does not count.
const btMain = () => S.bt.find(isRs8) ?? (hasDongle() ? null : S.bt[0] ?? null);
const onAir = () => !!S.session?.device.wireless;
const airName = () => (S.session?.device.bluetooth ? "Bluetooth" : "2.4G");
const board = createBoard($("board"));

/* ---------- small helpers ---------- */
function toast(text, bad = false) {
  const el = h("div", { className: bad ? "toast bad" : "toast", textContent: text });
  $("toasts").append(el);
  while ($("toasts").children.length > 3) $("toasts").firstChild.remove();
  setTimeout(() => el.remove(), bad ? 8000 : 3500);
}
function ask(text, yes) {
  const d = $("confirm");
  $("confirm-text").textContent = text;
  $("confirm-yes").textContent = yes;
  return new Promise((resolve) => {
    const done = (answer) => { d.close(); resolve(answer); };
    $("confirm-yes").onclick = () => done(true);
    $("confirm-no").onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); done(false); };
    d.showModal();
  });
}

const WORDS = {
  brightness: "Độ sáng", effect: "Hiệu ứng", "effect speed": "Tốc độ", speed: "Tốc độ", color: "Màu", colour: "Màu",
  backlight: "Đèn nền phím", logo: "Đèn logo", side: "Đèn viền", underglow: "Đèn gầm", lighting: "Đèn", audio: "Âm thanh",
  "rgb matrix": "Đèn nền phím", "rgb backlight": "Đèn nền phím",
  none: "Tắt", "all off": "Tắt", off: "Tắt", wave: "Sóng", "fixed wave": "Sóng cố định", spectrum: "Quang phổ",
  breathe: "Nhịp thở", breathing: "Nhịp thở", light: "Sáng (light)", shutdown: "Tắt (shutdown)", "solid color": "Một màu",
};
function vi(label) {
  const plain = String(label ?? "").replace(/_/g, " ").trim();
  return WORDS[plain.toLowerCase()] || plain.charAt(0).toUpperCase() + plain.slice(1);
}
function hsv(hue, sat, val = 255) {
  const H = (hue / 255) * 6, s = sat / 255, v = val / 255;
  return [5, 3, 1].map((n) => { const k = (n + H) % 6; return Math.round(255 * v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))); });
}
// keep: hue/saturation to hold on to where the colour itself has none (black, grey)
function toHsv([r, g, b], keep) {
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (!max) return { ...keep, v: 0 };
  if (!d) return { h: keep.h, s: 0, v: max };
  const H = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: Math.round((H / 6) * 255), s: Math.round((d / max) * 255), v: max };
}
const PRESETS = [["Đỏ", 0, 255], ["Cam", 21, 255], ["Vàng", 43, 255], ["Xanh lá", 85, 255], ["Xanh ngọc", 128, 255], ["Xanh dương", 170, 255], ["Tím", 191, 255], ["Hồng", 234, 255], ["Trắng", 0, 0]];
function dot(name, label, rgb, onclick) {
  const d = h("button", { className: "dot", title: name, onclick });
  d.setAttribute("aria-label", label);
  d.style.background = `rgb(${rgb.join(" ")})`;
  return d;
}

/* ---------- values: live edits, coalesced writes, undo ---------- */
const number = (data) => data && data.reduce((n, b) => n * 256 + b, 0);
const valueOf = (key) => number(S.values[key]);
const onlyHere = (key) => key === PK && !S.live; // kept on this PC, never sent
const dirtyKeys = () => Object.keys(S.values).filter((k) => !onlyHere(k) && !same(S.values[k], S.saved[k]));

const pending = new Map();
let pump = null;
function send(key, data) {
  if (onlyHere(key)) return;
  pending.set(key, data);
  pump ??= (async () => {
    const session = S.session;
    while (pending.size && S.session === session) {
      const [k, d] = pending.entries().next().value;
      pending.delete(k);
      try {
        await invoke("set_value", { key: k, data: d });
        if (S.session === session) S.confirmed[k] = d;
      } catch (e) {
        if (S.session !== session) break;
        if (!pending.has(k)) {
          S.values[k] = S.confirmed[k];
          if (S.undo.at(-1)?.key === k) S.undo.pop();
        }
        toast(`Không đổi được đèn: ${message(e)}`, true);
        refresh();
        checkDevices();
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    pump = null;
    if (pending.size && S.session) { const [k, d] = pending.entries().next().value; send(k, d); }
  })();
}
function change(key, data, gesture) {
  const before = S.values[key];
  if (same(before, data)) return;
  const last = S.undo.at(-1);
  if (gesture && last?.gesture === gesture) last.after = data;
  else S.undo.push({ key, before, after: data, gesture });
  S.redo = [];
  S.values[key] = data;
  send(key, data);
  remember();
  refresh();
}
function step(from, to, side) {
  const e = from.pop();
  if (!e || !S.session) return;
  e.gesture = null;
  to.push(e);
  S.values[e.key] = e[side];
  send(e.key, e[side]);
  remember();
  refresh();
}
const undo = () => step(S.undo, S.redo, "before");
const redo = () => step(S.redo, S.undo, "after");

// Saving over 2.4G takes long, and nothing has to wait for it.
const blocked = () => S.busy && !onAir();

async function save() {
  if (!S.session || S.busy || !dirtyKeys().length) return;
  const session = S.session;
  S.busy = true; refresh();
  try {
    while (pump) await pump;
    const snapshot = { ...S.values };
    await invoke("save_values");
    if (S.session === session) { S.saved = snapshot; toast(onAir() ? "Đã gửi lệnh lưu tới bàn phím." : "Đã lưu vào bàn phím."); }
  } catch (e) { toast(`Chưa lưu được: ${message(e)}`, true); }
  S.busy = false; render(); // the other page was drawn with its buttons off
}

/* ---------- LED cards ---------- */
const OFF = /^(none|all off|off|tắt)$/i;
const isEffect = (n) => n.kind === "dropdown" && /effect/i.test(n.key);

function collect(nodes, conditions = [], out = []) {
  const loose = [];
  for (const n of nodes) {
    if (n.kind !== "group") { loose.push(n); continue; }
    const cond = n.showIf ? [...conditions, n.showIf] : conditions;
    if (n.children.length && n.children.every((c) => c.kind === "group")) collect(n.children, cond, out);
    else if (n.children.length) out.push({ label: n.label, nodes: n.children, conditions: cond });
  }
  if (loose.length) out.push({ label: "Khác", nodes: loose, conditions });
  return out;
}
const flat = (nodes) => nodes.flatMap((n) => (n.kind === "group" ? flat(n.children) : [n]));

let gestureId = 0;
function slider(label, min, max, onValue) {
  const input = h("input", { type: "range", min, max, step: 1 });
  input.setAttribute("aria-label", label);
  let gesture = ++gestureId;
  input.oninput = () => onValue(Number(input.value), gesture);
  input.onchange = () => { gesture = ++gestureId; };
  return { input, set(v) {
    input.value = v;
    input.style.setProperty("--p", `${max > min ? ((v - min) / (max - min)) * 100 : 0}%`);
  } };
}
function toggle(label, onChange) {
  const input = h("input", { type: "checkbox", className: "switch", onchange: () => onChange(input.checked) });
  input.setAttribute("role", "switch");
  input.setAttribute("aria-label", label);
  return input;
}

function control(node, card) {
  const label = vi(node.label), name = `${card.title}: ${label}`;
  const dead = S.session.unavailable.includes(node.key) || !S.values[node.key];
  const root = h("div", { className: `ctl ${node.kind}` });
  let update = () => {};
  if (dead) {
    root.append(h("span", { className: "lab", textContent: label }), h("span", { className: "note", textContent: "Bàn phím không hỗ trợ mục này" }));
  } else if (node.kind === "range") {
    const encode = (v) => (node.bytes === 2 ? [v >> 8, v & 255] : [v]);
    const s = slider(name, node.min, node.max, (v, g) => change(node.key, encode(v), g));
    const out = h("output");
    const percent = /brightness/i.test(node.key);
    root.append(h("span", { className: "lab", textContent: label }), s.input, out);
    update = () => {
      const v = valueOf(node.key);
      s.set(v);
      out.textContent = percent && node.max > node.min ? `${Math.round(((v - node.min) / (node.max - node.min)) * 100)}%` : v;
    };
  } else if (node.kind === "dropdown") {
    const sel = h("select", { onchange: () => change(node.key, [Number(sel.value)]) },
      ...node.options.map((o) => h("option", { value: o.value, textContent: (card.area === "caps" && node === card.fx && ABOUT[effectId(o.label)]?.[0]) || vi(o.label) })));
    sel.setAttribute("aria-label", name);
    root.append(h("span", { className: "lab", textContent: label }), sel);
    update = () => {
      const v = valueOf(node.key);
      sel.querySelector("[data-extra]")?.remove();
      if (!node.options.some((o) => o.value === v)) {
        const extra = h("option", { value: v, textContent: `Giá trị ${v}` });
        extra.dataset.extra = "1";
        sel.append(extra);
      }
      sel.value = v;
    };
  } else if (node.kind === "toggle") {
    const t = toggle(name, (on) => change(node.key, [on ? node.on : node.off]));
    root.append(h("span", { className: "lab", textContent: label }), t);
    update = () => { t.checked = valueOf(node.key) === node.on; };
  } else if (node.kind === "color") {
    const cur = () => S.values[node.key];
    const hue = slider(`${name}, sắc màu`, 0, 255, (v, g) => change(node.key, [v, cur()[1]], g));
    const sat = slider(`${name}, độ đậm`, 0, 255, (v, g) => change(node.key, [cur()[0], v], g));
    hue.input.classList.add("hue"); sat.input.classList.add("sat");
    const chip = h("span", { className: "chip" });
    const dots = PRESETS.map(([n, a, b]) => dot(n, `${name}: ${n}`, hsv(a, b), () => change(node.key, [a, b])));
    root.append(h("span", { className: "lab" }, label, chip), h("div", { className: "dots" }, ...dots),
      h("label", { className: "sub" }, "Sắc màu", hue.input), h("label", { className: "sub" }, "Độ đậm", sat.input));
    update = () => {
      const [a, b] = cur();
      hue.set(a); sat.set(b);
      chip.style.background = `rgb(${hsv(a, b).join(" ")})`;
      sat.input.style.setProperty("--full", `rgb(${hsv(a, 255).join(" ")})`);
      dots.forEach((d, i) => d.setAttribute("aria-pressed", PRESETS[i][1] === a && PRESETS[i][2] === b));
    };
  }
  return { root, update() { root.hidden = !visible(node.showIf, valueOf); if (!dead) update(); } };
}

function buildCards() {
  const def = S.session.definition;
  S.cards = collect(def.menus).map((c) => {
    const card = { ...c, title: vi(c.label), all: flat(c.nodes), parts: [] };
    const keys = card.all.map((n) => n.key).join(" ");
    card.area = /rgb_matrix|backlight|led_matrix/.test(keys) ? "caps" : "frame";
    const fx = card.all.find((n) => isEffect(n) && S.values[n.key] && !S.session.unavailable.includes(n.key));
    const off = fx?.options.find((o) => OFF.test(String(o.label).trim()));
    card.fx = fx; card.offValue = off?.value;
    const head = h("div", { className: "cardhead" }, h("h3", { textContent: card.title }));
    if (off) {
      const t = toggle(`Bật ${card.title}`, (on) => {
        const first = fx.options.find((o) => o.value !== off.value);
        const next = on ? S.lastEffect[fx.key] ?? first?.value : off.value;
        if (next !== undefined) change(fx.key, [next]);
      });
      head.append(t);
      card.parts.push({ update() {
        const v = valueOf(fx.key);
        t.checked = v !== off.value;
        if (v !== off.value) S.lastEffect[fx.key] = v;
      } });
    }
    card.el = h("article", { className: "card" }, head);
    const add = (nodes, into) => nodes.forEach((n) => {
      if (n.kind === "group") {
        const box = h("div", { className: "subgroup" }, h("h4", { textContent: vi(n.label) }));
        card.parts.push({ update() { box.hidden = !visible(n.showIf, valueOf); } });
        add(n.children, box); into.append(box);
      } else { const c2 = control(n, card); card.parts.push(c2); into.append(c2.root); }
    });
    add(c.nodes, card.el);
    const setting = card.all.some((n) => n.key === IDLE); // not a light: the picture keeps showing the last one
    if (setting) card.el.append(h("p", { className: "note", textContent: "Chỉ áp dụng khi dùng 2.4G hoặc Bluetooth. Bấm một phím bất kỳ là đèn sáng lại. Nhớ bấm Lưu vào bàn phím." }));
    const activate = () => { if (!setting && S.active !== card) { S.active = card; paint(); } };
    card.el.addEventListener("pointerdown", activate);
    card.el.addEventListener("focusin", activate);
    card.tab = h("button", { className: "zone", textContent: card.title, onclick: () => {
      go("led"); activate();
      card.el.scrollIntoView({ block: "nearest" });
      card.el.querySelector("input,select,button")?.focus({ preventScroll: true });
    } });
    return card;
  });
  S.active = S.cards.find((c) => c.area === "caps") || S.cards[0] || null;
  $("cards").replaceChildren(...(S.cards.length ? S.cards.map((c) => c.el)
    : [h("p", { className: "note", textContent: "File JSON này không khai báo mục đèn nào, nên KeyLab không có gì để chỉnh." })]));
  $("zones").replaceChildren(...S.cards.map((c) => c.tab));
  const own = S.live && S.cards.flatMap((c) => c.all).filter((n) => n.kind === "dropdown" && S.values[n.key])
    .flatMap((n) => n.options.map((o) => ({ key: n.key, value: o.value, label: o.label }))).find((o) => /^từng phím$/i.test(String(o.label).trim()));
  S.keysFx = own || null;
  board.set(def.keys, S.session.legends, S.session.keyLeds, renderKeyEditor, tap);
  buildSim();
}

const usable = (n) => S.values[n.key] && !S.session.unavailable.includes(n.key);
// What a zone looks like now. rgb null = off, or an effect that ignores the chosen colour.
function look(card) {
  const color = card.all.find((n) => n.kind === "color" && usable(n) && visible(n.showIf, valueOf));
  const bright = card.all.find((n) => n.kind === "range" && /brightness/i.test(n.key) && usable(n));
  const off = !!((card.fx && valueOf(card.fx.key) === card.offValue) || (bright && valueOf(bright.key) === 0));
  let rgb = null;
  if (color && !off) {
    const level = bright ? (valueOf(bright.key) - bright.min) / (bright.max - bright.min || 1) : 1;
    rgb = hsv(...S.values[color.key], 90 + 165 * level);
  }
  return { off, rgb };
}
function paint() {
  for (const c of S.cards) {
    c.el.classList.toggle("active", c === S.active);
    c.tab.classList.toggle("active", c === S.active && S.page === "led");
  }
  const card = S.active, { off, rgb } = card ? look(card) : { off: false, rgb: null };
  board.paint(card?.area ?? "caps", rgb, off);
  $("play").hidden = !sim;
  $("play").textContent = playing ? "Dừng hình" : "Chạy hình";
  if (sim) { if (!playing) stepSim(1); paintSim(); return; }
  let text = "";
  if (card) {
    const where = card.area === "caps" ? "phím" : "viền hình";
    text = `Hình minh họa ${card.title.toLowerCase()}: ` +
      (off ? "đang tắt." : rgb ? `${where} tô theo màu đã chọn, không diễn lại hiệu ứng.` : "hiệu ứng này không dùng màu đã chọn.");
  }
  if (keysMode()) {
    const caps = capsCard(), dark = !!caps && look(caps).off, colors = keyColors();
    board.paintKeys(ownColors(), dark);
    const own = dark ? "Đèn nền phím đang tắt nên hình chưa hiện màu từng phím."
      : !colors.some(Boolean) ? "Hình minh họa: mọi phím đang để màu đen (tắt)."
      : S.live ? "Hình minh họa màu riêng của từng phím, chưa tính độ sáng."
      : "Hình minh họa màu bạn đã chọn, bàn phím chưa hiện được các màu này.";
    text = card?.area === "frame" ? `${text} ${own}` : own;
  } else board.paintKeys(null);
  $("caption").textContent = text;
}

/* ---------- the running effects ---------- */
// The picture plays what the keyboard plays, from the same settings. Only the beat can differ: nothing tells when the keyboard's began.
const TICK = 16; // ms between two pictures on the keyboard
// The motion is the information here, so it runs even where Windows' own animations are off; the button stops it for good.
let sim = null, playing = localStorage.getItem("still") !== "1", clock = 0, before = 0, tapped = 0, typed = -1e9;

const optionLabel = (card) => card?.fx?.options.find((o) => o.value === valueOf(card.fx.key))?.label;
function lightOf(card) {
  const range = (re) => card.all.find((n) => n.kind === "range" && re.test(n.key) && usable(n));
  const color = card.all.find((n) => n.kind === "color" && usable(n)), bright = range(/brightness/i), speed = range(/speed/i);
  const [h, s] = color ? S.values[color.key] : [0, 255], full = bright?.max ?? 255;
  return { h, s, v: bright ? valueOf(bright.key) : full, speed: speed ? valueOf(speed.key) : 128, full };
}
function buildSim() {
  sim = null;
  const keys = S.session.definition.keys, card = capsCard();
  $("strips").hidden = !S.perKey;
  $("strips").replaceChildren();
  if (!card?.fx || !keys.length) return;
  let leds, ledOf;
  if (S.perKey) {
    ledOf = S.session.keyLeds;
    leds = RS8_POINTS.map(([x, y], led) => { const k = keys[ledOf.indexOf(led)]; return { x, y, row: k?.row ?? 99, col: k?.col ?? 99 }; });
  } else { // unknown LED places: spread over the picture as QMK keyboards do
    const mx = keys.map((k) => k.x + k.w / 2), my = keys.map((k) => k.y + k.h / 2), x0 = Math.min(...mx), y0 = Math.min(...my);
    const w = Math.max(...mx) - x0 || 1, hh = Math.max(...my) - y0 || 1;
    ledOf = keys.map((_, i) => i);
    leds = keys.map((k, i) => ({ x: Math.round(((mx[i] - x0) / w) * 224), y: Math.round(((my[i] - y0) / hh) * 64), row: k.row, col: k.col }));
  }
  const zones = !S.perKey ? [] : S.cards.filter((c) => c.area === "frame" && c.fx).map((c) => {
    const side = /audio/.test(c.fx.key), n = side ? 32 : 5; // the RS8 keeps its side lights under VIA's audio settings
    const lamps = Array.from({ length: n }, () => h("i"));
    $("strips").append(h("span", { textContent: c.title }), h("div", { className: "strip" }, ...lamps));
    return { card: c, lamps, run: createZone(n, side) };
  });
  sim = { card, ledOf, zones, matrix: createMatrix(leds, S.perKey ? { count: 124, rows: 6, cols: 16 } : {}) };
}
function tap(i) {
  const led = sim?.ledOf[i];
  if (!Number.isInteger(led)) return;
  typed = tapped = clock;
  sim.matrix.hit(led);
}
// One picture of the keyboard, n ticks later.
function stepSim(n) {
  if (!sim) return;
  const id = effectId(optionLabel(sim.card)), light = lightOf(sim.card);
  for (let i = 0; i < n; i++) {
    clock += TICK;
    if (isReactive(id) && clock - tapped > 700 && clock - typed > 4000) { // nobody types: show what it would look like
      const some = sim.ledOf.filter(Number.isInteger);
      sim.matrix.hit(some[Math.floor(Math.random() * some.length)]);
      tapped = clock;
    }
    if (id) sim.matrix.frame(id, light, clock); else sim.matrix.age(clock);
    for (const z of sim.zones) z.run.frame(zoneId(optionLabel(z.card)), lightOf(z.card));
  }
}
function ownColors() {
  const colors = keyColors(), card = capsCard(), v = S.live && card ? lightOf(card) : null;
  return S.session.definition.keys.map((_, i) => {
    if (!Number.isInteger(S.session.keyLeds[i])) return undefined;
    const c = colors.slice(3 * i, 3 * i + 3);
    return v ? shown(...c.map((n) => (n * (1 + v.v)) >> 8), v.full) : c.some(Boolean) ? c : null;
  });
}
function paintSim() {
  const { card, matrix, ledOf, zones } = sim, id = effectId(optionLabel(card)), { off, rgb } = look(card), { full } = lightOf(card), own = keysMode();
  board.paint("caps", off || own || id ? null : rgb, off);
  if (own) board.paintKeys(ownColors(), off);
  else if (off || !id) board.paintKeys(null);
  else board.paintKeys(ledOf.map((l) => (Number.isInteger(l) ? shown(matrix.out[3 * l], matrix.out[3 * l + 1], matrix.out[3 * l + 2], full) : undefined)));
  for (const z of zones) {
    const o = z.run.out, max = lightOf(z.card).full, dark = look(z.card).off;
    z.lamps.forEach((lamp, i) => {
      const c = dark ? null : shown(o[3 * i], o[3 * i + 1], o[3 * i + 2], max), v = c ? `rgb(${c.join(" ")})` : "#08090a";
      if (lamp.shown !== v) lamp.style.background = lamp.shown = v;
    });
  }
  if (!S.perKey && S.active?.area === "frame") { const l = look(S.active); board.paint("frame", l.rgb, l.off); }
  const text = simText(id, off, own);
  if ($("caption").textContent !== text) $("caption").textContent = text;
}
function simText(id, off, own) {
  const a = S.active;
  if (a?.area === "frame") {
    const l = look(a), about = ABOUT_ZONE[zoneId(optionLabel(a))];
    if (S.perKey && about) return `${a.title}: ${l.off ? "Đang tắt." : about}`;
    return l.off ? `${a.title}: Đang tắt.` : l.rgb ? `${a.title}: viền hình tô theo màu đã chọn, không diễn lại hiệu ứng.` : `${a.title}: hiệu ứng này không dùng màu đã chọn.`;
  }
  const title = sim.card.title;
  if (own) {
    return off ? `${title}: Đang tắt nên hình chưa hiện màu từng phím.` : !keyColors().some(Boolean) ? `${title}: Mọi phím đang để màu đen (tắt).`
      : S.live ? `${title}: Mỗi phím một màu riêng, đứng yên.` : "Hình minh họa màu bạn đã chọn, bàn phím chưa hiện được các màu này.";
  }
  if (off) return `${title}: Đang tắt.`;
  if (!id) return `${title}: KeyLab chưa biết hiệu ứng này nên hình chỉ tô màu đã chọn.`;
  const [name, what] = ABOUT[id];
  return `${name}: ${what}${isReactive(id) ? " Hình đang tự gõ thử, hãy gõ phím hoặc bấm vào hình để xem." : ""}`;
}
function animate(now) {
  requestAnimationFrame(animate);
  if (now - before < 2 * TICK - 2) return;
  const n = Math.min(6, Math.round((now - before) / TICK));
  before = now;
  if (!sim || !playing || S.page !== "led") return;
  stepSim(n);
  paintSim();
}
requestAnimationFrame(animate);
$("play").onclick = () => { playing = !playing; localStorage.setItem("still", playing ? "0" : "1"); refresh(); };

// Typing while this window is open plays on the picture too.
const CODES = { Escape: "Esc", Backspace: "Bksp", Tab: "Tab", Enter: "Enter", CapsLock: "Caps", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Backquote: "`", Comma: ",", Period: ".", Slash: "/", PrintScreen: "PrtSc", ScrollLock: "ScrLk", Pause: "Pause", Insert: "Ins", Home: "Home",
  PageUp: "PgUp", Delete: "Del", End: "End", PageDown: "PgDn", ArrowRight: "→", ArrowLeft: "←", ArrowDown: "↓", ArrowUp: "↑", ContextMenu: "Menu" };
document.addEventListener("keyup", (e) => {
  if (!sim) return;
  const code = e.code ?? "", keys = S.session.definition.keys, names = S.session.legends;
  if (code === "Space") { tap(keys.findIndex((k) => k.w >= 4)); return; }
  const name = CODES[code] ?? code.match(/^(?:Key|Digit)(.)$/)?.[1] ?? code.match(/^F\d+$/)?.[0] ?? { Control: "Ctrl", Shift: "Shift", Alt: "Alt", Meta: "Win" }[code.replace(/(Left|Right)$/, "")];
  if (name) tap(code.endsWith("Right") && !code.startsWith("Arrow") ? names.lastIndexOf(name) : names.indexOf(name));
});

/* ---------- one colour per key ---------- */
const capsCard = () => S.cards.find((c) => c.area === "caps" && c.fx) || S.cards.find((c) => c.area === "caps");
// True when the picture should show each key's own colour.
function keysMode() {
  if (!S.session || !S.perKey) return false;
  const chosen = S.store?.active === "keys";
  if (!S.live || !S.keysFx) return chosen;
  const fx = valueOf(S.keysFx.key);
  return fx === S.keysFx.value || (chosen && fx === capsCard()?.offValue);
}
const keyColors = () => (keysMode() ? null : S.store?.profiles.keys?.[PK]) ?? S.values[PK] ?? S.session.definition.keys.flatMap(() => [0, 0, 0]);
const validColors = (c) => Array.isArray(c) && c.length === 3 * S.session.definition.keys.length;
// Every key in the current backlight colour: a visible starting point.
function filledColors() {
  const color = capsCard()?.all.find((n) => n.kind === "color" && usable(n));
  const rgb = color ? hsv(...S.values[color.key]) : [255, 255, 255];
  return S.session.definition.keys.flatMap((_, i) => (Number.isInteger(S.session.keyLeds[i]) ? rgb : [0, 0, 0]));
}
// The "Từng phím" profile, brought in line with what the keyboard's firmware can do today.
function keysProfile(old) {
  const mine = validColors(old?.[PK]) ? old[PK] : null;
  if (!S.live) return { [PK]: mine ?? filledColors() };
  const fx = S.keysFx ? { [S.keysFx.key]: [S.keysFx.value] } : {};
  if (mine && (!S.keysFx || old[S.keysFx.key])) return { ...old, ...fx };
  const colors = [mine, S.values[PK]].find((c) => c?.some(Boolean)) ?? filledColors();
  const out = { ...lightValues(), ...fx, [PK]: colors };
  const card = capsCard();
  if (card) brighten(card, out);
  return out;
}
// Colours the selected keys. Other profiles stay as they are: "Từng phím" takes over first.
function colorKeys(next, gesture) {
  if (S.session && S.perKey && !blocked() && board.selected.size) {
    if (!keysMode()) useProfile("keys");
    else if (S.store.active !== "keys") S.store.active = "keys"; // these colours are already showing: carry on from them
    S.edit = next;
    const rgb = hsv(next.h, next.s, next.v), data = [...S.values[PK]];
    for (const i of board.selected) data.splice(3 * i, 3, ...rgb);
    change(PK, data, gesture);
    remember();
  }
  refresh();
}
const keyDots = [["Tắt", null], ...PRESETS].map(([n, a, b]) => {
  const rgb = a === null ? [0, 0, 0] : hsv(a, b);
  const el = dot(n, `Màu phím đã chọn: ${n}`, rgb, () => colorKeys(a === null ? { ...S.edit, v: 0 } : { h: a, s: b, v: 255 }));
  return { el, rgb };
});
// On a black or white key a new hue would show nothing, so bring the missing part up with it.
const keySliders = [
  ["h", "Sắc màu", "hue", (v) => ({ h: v, s: S.edit.s || 255, v: S.edit.v || 255 })],
  ["s", "Độ đậm", "sat", (v) => ({ ...S.edit, s: v, v: S.edit.v || 255 })],
  ["v", "Độ sáng", "val", (v) => ({ ...S.edit, v })],
].map(([part, label, look, next]) => {
  const s = slider(`Màu phím đã chọn, ${label.toLowerCase()}`, 0, 255, (v, g) => colorKeys(next(v), g));
  s.input.classList.add(look);
  return { ...s, part, el: h("label", { className: "sub" }, label, s.input) };
});
$("keydots").append(...keyDots.map((d) => d.el));
$("keysliders").append(...keySliders.map((s) => s.el));

function renderKeyEditor() {
  const on = !!S.session && S.perKey;
  $("keyedit").hidden = !on;
  if (!on) return;
  const picked = [...board.selected], colors = keyColors();
  const of = (i) => colors.slice(3 * i, 3 * i + 3);
  const first = picked.length ? of(picked[0]) : null;
  const uniform = !!first && picked.every((i) => same(of(i), first));
  if (uniform && !same(hsv(S.edit.h, S.edit.s, S.edit.v), first)) S.edit = toHsv(first, S.edit);
  const { h: hue, s: sat, v: val } = S.edit;
  const count = !first ? "Bấm vào phím trên hình để chọn" : `Đã chọn ${picked.length} phím${uniform ? "" : ", màu khác nhau"}`;
  if ($("keycount").textContent !== count) $("keycount").textContent = count;
  $("keynone").disabled = !first;
  keyDots.forEach((d) => { d.el.disabled = !first; d.el.setAttribute("aria-pressed", uniform && same(d.rgb, first)); });
  keySliders.forEach((s) => { s.input.disabled = !first; s.set(S.edit[s.part]); });
  const full = (s, v) => `rgb(${hsv(hue, s, v).join(" ")})`;
  $("keysliders").style.setProperty("--full", full(255, 255));
  $("keysliders").style.setProperty("--bright", full(sat, 255));
  $("keychip").style.background = full(sat, val);
  $("keychip").hidden = !uniform;
  $("keynote").hidden = S.live;
}

/* ---------- moving-light profiles ---------- */
// Each picks one of the firmware's own animations by its name in the JSON file, so a profile only
// appears when the keyboard has it. Kept on this PC per keyboard; editing a light edits the active profile.
const MODES = [
  { id: "wave", name: "Sóng cầu vồng", caps: [/^cycle.left.right$/i, /rainbow.*(chevron|swirl)/i], frame: [/^wave$/i, /rainbow.swirl/i], look: "linear-gradient(90deg,#ff4d4d,#ffd65c,#4dff88,#4db8ff,#b44dff)" },
  { id: "swirl", name: "Xoáy cầu vồng", caps: [/^cycle.(spiral|pinwheel)$/i], frame: [/^spectrum$/i, /rainbow.mood/i], look: "conic-gradient(#ff4d4d,#ffd65c,#4dff88,#4db8ff,#b44dff,#ff4d4d)" },
  { id: "ripple", name: "Gợn sóng khi gõ", caps: [/^multi.?splash$/i, /^splash$/i], frame: [/^wave$/i, /rainbow.swirl/i], look: "radial-gradient(#fff 20%,#4db8ff 25% 45%,#17304a 50% 65%,#b44dff 70%)" },
  { id: "rain", name: "Mưa rơi", caps: [/^digital.rain$/i, /^(jellybean.)?raindrops$/i], frame: [/^breath(e|ing)/i], color: [85, 255], look: "linear-gradient(#0d3b1c,#4dff88)" },
  { id: "breathe", name: "Nhịp thở", caps: [/^breathing/i], frame: [/^breath(e|ing)/i], color: [191, 255], look: "radial-gradient(#d9b8ff,#5a3fd0)" },
  { id: "keys", name: "Từng phím", look: "conic-gradient(#ff4d4d 25%,#4db8ff 25% 50%,#4dff88 50% 75%,#ffd65c 75%)" }, // see keysProfile()
  { id: "custom", name: "Của tôi", look: "var(--yellow)" }, // starts as whatever the keyboard was showing
];
const storeKey = () => `lights:${S.session.definition.id}`;
const persist = () => { if (!S.session.demo) localStorage.setItem(storeKey(), JSON.stringify(S.store)); };

// Per-key colours belong to the "keys" profile only.
const lightValues = () => { const out = { ...S.values }; delete out[PK]; delete out[IDLE]; return out; };
// A zone turned right down would hide the lights; bring it up, but leave a visible level alone.
function brighten(card, out) {
  const bright = card.all.find((n) => S.values[n.key] && n.kind === "range" && /brightness/i.test(n.key));
  if (bright && valueOf(bright.key) - bright.min < (bright.max - bright.min) * 0.3) {
    const v = Math.round(bright.min + (bright.max - bright.min) * 0.7);
    out[bright.key] = bright.bytes === 2 ? [v >> 8, v & 255] : [v];
  }
}
// null when no key-light animation of this kind exists on the keyboard
function preset(mode) {
  const out = lightValues();
  let found = false;
  for (const card of S.cards.filter((c) => c.fx)) {
    const option = mode[card.area].map((re) => card.fx.options.find((o) => re.test(String(o.label).trim()))).find(Boolean);
    if (!option) continue;
    if (card.area === "caps") found = true;
    out[card.fx.key] = [option.value];
    const color = card.all.find((n) => n.kind === "color" && S.values[n.key]);
    if (color && mode.color) out[color.key] = mode.color;
    brighten(card, out);
  }
  return found ? out : null;
}
function loadProfiles() {
  let store = null;
  try { store = S.session.demo ? null : JSON.parse(localStorage.getItem(storeKey())); } catch { /* unreadable: start over */ }
  if (!store?.profiles) {
    store = { active: "custom", profiles: {} };
    for (const m of MODES) {
      if (m.id === "keys") continue;
      const p = m.id === "custom" ? lightValues() : preset(m);
      if (p) store.profiles[m.id] = p;
    }
  }
  if (S.perKey) {
    store.profiles.keys = keysProfile(store.profiles.keys);
    if (!S.live) S.values[PK] = store.profiles.keys[PK];
  } else if (store.active === "keys") store.active = null;
  S.store = store;
  const now = store.profiles[store.active];
  if (!now || Object.keys(S.values).some((k) => now[k] && !same(now[k], S.values[k]))) store.active = null; // changed on the keyboard itself
  persist();
}
function remember() {
  if (!S.store) return;
  // Undoing a change of effect leads back to the per-key profile.
  if (!S.store.active && S.live && keysMode() && same(S.store.profiles.keys[PK], S.values[PK])) S.store.active = "keys";
  if (!S.store.active) return;
  if (S.store.active !== "keys") S.store.profiles[S.store.active] = lightValues();
  else if (!S.live) S.store.profiles.keys = { [PK]: S.values[PK] };
  else if (keysMode()) S.store.profiles.keys = { ...lightValues(), [PK]: S.values[PK], ...(S.keysFx && { [S.keysFx.key]: [S.keysFx.value] }) };
  else S.store.active = null; // another effect was picked: that is no longer this profile
  persist();
}
function useProfile(id) {
  const target = S.store?.profiles[id];
  if (!target || blocked()) return;
  const effects = new Map(S.cards.filter((c) => c.fx).map((c) => [c.fx.key, c.offValue]));
  // Firmware ignores a colour while its zone is off, so switch on first and off last.
  const order = (k) => (!effects.has(k) ? 1 : number(target[k]) === effects.get(k) ? 2 : 0);
  const keys = Object.keys(target).filter((k) => S.values[k]).sort((a, b) => order(a) - order(b));
  for (const k of keys) { pending.delete(k); S.values[k] = target[k]; send(k, target[k]); }
  S.undo = []; S.redo = [];
  S.store.active = id;
  persist();
  refresh();
}
function renderProfiles() {
  if (!S.store || !S.session) return;
  const shown = MODES.filter((m) => S.store.profiles[m.id] && (m.id !== "keys" || S.perKey));
  $("modes").parentElement.hidden = shown.length < 2;
  $("modes").replaceChildren(...shown.map((m, i) => {
    const b = h("button", { onclick: () => { useProfile(m.id); $("modes").children[i].focus(); } }, h("i"), m.name);
    b.style.setProperty("--c", m.look);
    b.setAttribute("aria-pressed", S.store.active === m.id);
    return b;
  }));
}

/* ---------- battery ---------- */
// One read at a time; a read made stale by a new session is redone. The 2.4G dongle is never asked: the RS8 does not answer there.
let reading = false, readingFor = null, again = false;
async function readBattery() {
  if (reading) { again ||= S.session !== readingFor; return; }
  reading = true;
  do {
    again = false;
    const session = readingFor = S.session;
    if (!session) break;
    let b;
    try { b = await invoke("get_battery"); }
    catch (e) { b = { status: "unavailable", percent: null, charging: null, source: message(e) }; }
    if (S.session === session) {
      S.battery = b ?? { status: "unavailable", percent: null, charging: null, source: "" };
      renderBattery();
    } else again = true;
  } while (again);
  reading = false;
}
// Without a session: any Bluetooth keyboard. With one: only the same keyboard, matched by name ("RS 8-1" is an "RS 8").
function btFor(s) {
  if (!s) return btMain();
  if (s.demo) return null;
  const names = [s.definition.name, s.device.product].filter(Boolean).map((n) => n.toLowerCase());
  return S.bt.find((k) => names.some((n) => k.name.toLowerCase().startsWith(n))) ?? null;
}
function renderBattery() {
  const el = $("battery"), wireless = btFor(S.session), dongle = (onAir() && !S.session.device.bluetooth) || (!S.session && hasDongle());
  const useBt = wireless && S.battery?.status !== "ok";
  const b = useBt ? { status: wireless.percent === null ? "unavailable" : "ok", percent: wireless.percent, charging: null, source: `Bluetooth, ${wireless.name}` } : dongle ? { status: "unsupported" } : S.battery;
  el.hidden = !S.session && !wireless && !dongle;
  if (el.hidden) return;
  const ok = b?.status === "ok" && Number.isFinite(b.percent);
  const p = ok ? Math.max(0, Math.min(100, Math.round(b.percent))) : 0;
  el.className = `battery ${ok ? (p <= 20 ? "low" : "") : "none"} ${ok && b.charging ? "charging" : ""}`;
  $("batfill").style.width = `${p}%`;
  $("batmain").textContent = ok ? `${p}%` : b ? "Không đọc được" : "Đang đọc…";
  $("batsub").textContent = !b ? "Pin" : ok
    ? (S.session?.demo ? "Pin giả lập" : useBt ? "Pin qua Bluetooth" : b.charging ? "Đang sạc" : b.charging === false ? "Pin, không sạc" : "Pin")
    : dongle && !useBt ? "2.4G không báo pin" : b.status === "unsupported" ? "Bàn phím không báo pin" : "Pin, bấm để thử lại";
  el.title = dongle && !useBt
    ? "Bàn phím không gửi mức pin qua 2.4G. Giữ Fn + Backspace để xem ngay trên bàn phím, hoặc kết nối bằng Bluetooth."
    : b?.source ? `Nguồn: ${b.source}. Bấm để đọc lại.` : "Bấm để đọc lại pin";
}

/* ---------- connection ---------- */
function reset() {
  pending.clear();
  Object.assign(S, { session: null, values: {}, saved: {}, confirmed: {}, undo: [], redo: [], lastEffect: {}, cards: [], active: null, battery: null, store: null, perKey: false, live: false, keysFx: null });
  sim = null;
  $("cards").replaceChildren(); $("zones").replaceChildren();
}
async function leaveOk() {
  return !S.session || !dirtyKeys().length || ask("Có thay đổi đèn chưa lưu vào bàn phím. Vẫn rời đi?", "Rời đi, không lưu");
}
async function open(cmd, args, quiet, sure) {
  if (S.busy || !(sure || (await leaveOk()))) return;
  S.busy = true; render();
  try {
    if (S.session) { const old = S.session.device?.id; reset(); if (old) S.held.add(old); await invoke("disconnect"); }
    const s = await invoke(cmd, args);
    reset();
    S.session = s; S.lost = false;
    S.perKey = !!s.keyLeds?.some(Number.isInteger); S.live = S.perKey && !!s.values[PK];
    S.values = { ...s.values }; S.saved = { ...s.values };
    for (const k of s.unsaved ?? []) if (S.saved[k]) S.saved[k] = null; // edits from before a lost connection
    S.confirmed = { ...s.values };
    buildCards();
    S.page = "led"; S.busy = false;
    refresh(); // records each zone's last effect
    loadProfiles();
    if (s.unavailable.length) toast(`Bàn phím từ chối ${s.unavailable.length} mục trong file JSON.`, true);
    readBattery();
  } catch (e) {
    if (args.deviceId) S.held.add(args.deviceId);
    toast(`Không kết nối được: ${message(e)}`, true);
    if (quiet) S.page = "devices";
  }
  S.busy = false; render();
  if (!S.session) readBattery();
}
const connect = (deviceId, definitionId, quiet, sure) => open("connect", { deviceId, definitionId }, quiet, sure);
const demo = (definitionId) => open("connect_demo", { definitionId });
async function disconnect() {
  if (blocked() || !(await leaveOk())) return;
  if (S.session?.demo) S.held.clear();
  else if (S.session) S.held.add(S.session.device.id);
  reset(); render();
  try { await invoke("disconnect"); } catch (e) { toast(message(e), true); }
  readBattery();
}

// 2.4G: colours take seconds to arrive, so show how that goes.
let air = { pending: 0, error: null };
function renderAir() {
  $("air").hidden = !onAir();
  $("airtext").textContent = air.error ? `Chưa gửi được: ${air.error}`
    : air.pending ? `Đang gửi qua ${airName()}, còn ${air.pending} gói. Đèn Num và Caps có thể nháy.`
    : `Đang chỉnh qua ${airName()}, đèn đổi sau vài giây. Nếu đèn thật không đổi theo, gõ vài phím cho bàn phím thức rồi bấm Gửi lại tất cả.`;
}
async function checkAir() {
  if (!onAir()) return;
  try { air = (await invoke("link_status")) ?? { pending: 0, error: null }; } catch (e) { air = { pending: 0, error: message(e) }; }
  renderAir();
}

let checking = false;
async function checkDevices() {
  if (checking) return;
  checking = true;
  try {
    const [list, bt] = await Promise.all([invoke("list_devices"), invoke("list_bluetooth").catch(() => [])]);
    const btChanged = JSON.stringify(bt) !== JSON.stringify(S.bt);
    S.bt = bt;
    const listChanged = JSON.stringify(list) !== JSON.stringify(S.devices), changed = btChanged || listChanged;
    let look = listChanged; // the battery may now come from somewhere else
    S.devices = list;
    if (!S.session) S.battery = null;
    for (const id of S.held) if (!list.some((d) => d.id === id)) S.held.delete(id);
    S.scanError = null;
    if (S.session && !S.session.demo && !S.busy && (!list.some((d) => d.id === S.session.device.id) || (isDongle(S.devices.find((d) => d.id === S.session.device.id) ?? {}) && S.bt.some(isRs8)))) {
      const unsaved = dirtyKeys().length;
      reset(); S.lost = look = true;
      toast(`Bàn phím đã ngắt kết nối.${unsaved ? " Thay đổi chưa lưu có thể đã mất." : ""}`, true);
      await invoke("disconnect").catch(() => {});
      render();
    } else if (changed) render();
    if (!S.session && !S.busy) {
      const free = (x) => x.definitionId && !S.held.has(x.id);
      // A cable is better; the receiver stays plugged in while the keyboard uses a cable or Bluetooth.
      const d = list.find((x) => free(x) && !x.wireless)
        ?? (list.some((x) => !x.wireless) ? null : list.find((x) => free(x) && (S.bt.some(isRs8) ? x.bluetooth : true)));
      if (d) { checking = false; await connect(d.id, d.definitionId, true); }
      else if (look) readBattery();
    } else if (onAir() && !S.busy) {
      const d = list.find((x) => x.definitionId && !x.wireless && !S.held.has(x.id));
      if (d) {
        const receiver = S.session.device.id;
        const edits = dirtyKeys().map((k) => [k, S.values[k]]);
        checking = false; await connect(d.id, d.definitionId, true, true);
        S.held.delete(receiver); // back to it once the cable is out
        if (S.session) for (const [k, v] of edits) if (S.values[k]) change(k, v); // still unsaved, now over the cable
      }
    }
  } catch (e) {
    const m = message(e);
    if (S.scanError !== m) { S.scanError = m; render(); }
  } finally { checking = false; }
}
async function loadDefs() {
  try { S.defs = await invoke("list_definitions"); } catch (e) { toast(message(e), true); }
}

/* ---------- pages ---------- */
function renderDevices() {
  const list = $("devices");
  if (!S.devices.length) {
    list.replaceChildren(h("div", { className: "item" }, h("b", { textContent: S.scanError ? "Không quét được thiết bị" : "Chưa thấy bàn phím VIA nào" }),
      h("p", { className: "note", textContent: S.scanError || "Cắm bàn phím bằng cáp USB và gạt sang chế độ dây (USB). KeyLab tự nhận khi cắm vào." })));
  } else list.replaceChildren(...S.devices.map((d) => {
    const live = S.session && !S.session.demo && S.session.device.id === d.id;
    if (d.wireless && !live) return h("div", { className: "item" },
      h("div", { className: "itemhead" }, h("b", { textContent: d.product || "Đầu thu 2.4G" }), h("code", { textContent: ids(d) }), h("span", { className: "tag", textContent: d.bluetooth ? "Bluetooth" : "2.4G" })),
      h("p", { className: "note", textContent: d.definitionId ? (d.bluetooth ? "Đổi được đèn và xem được pin qua Bluetooth." : "Đổi được đèn qua 2.4G, không xem được pin.") : AIR_FIRST }),
      d.definitionId ? h("div", { className: "row" }, h("button", { className: "primary", textContent: "Kết nối", disabled: S.busy, onclick: () => connect(d.id, d.definitionId) })) : null);
    if (d.wireless) return h("div", { className: "item live" },
      h("div", { className: "itemhead" }, h("b", { textContent: d.product || "Đầu thu 2.4G" }), h("code", { textContent: ids(d) }), h("span", { className: "tag on", textContent: "Đang kết nối" })),
      h("div", { className: "row" }, h("button", { className: "ghost", textContent: "Ngắt kết nối", onclick: disconnect })));
    const chosen = S.choice[d.id] ?? (live ? S.session.definition.id : d.definitionId) ?? "";
    const near = [...S.defs].sort((a, b) => (b.vid === d.vid) - (a.vid === d.vid) || a.name.localeCompare(b.name));
    const sel = h("select", { disabled: S.busy }, h("option", { value: "", textContent: "Chọn file JSON…" }),
      ...near.map((f) => h("option", { value: f.id, textContent: `${f.name} (${ids(f)})` })));
    sel.setAttribute("aria-label", `File JSON cho ${d.product || ids(d)}`);
    sel.value = chosen;
    const def = S.defs.find((f) => f.id === sel.value);
    const mismatch = def && (def.vid !== d.vid || def.pid !== d.pid);
    sel.dataset.device = d.id;
    sel.onchange = () => { S.choice[d.id] = sel.value; renderDevices(); [...list.querySelectorAll("select")].find((x) => x.dataset.device === d.id)?.focus(); };
    const current = live && S.session.definition.id === sel.value;
    return h("div", { className: live ? "item live" : "item" },
      h("div", { className: "itemhead" }, h("b", { textContent: d.product || "Bàn phím không tên" }), h("code", { textContent: ids(d) }), live ? h("span", { className: "tag on", textContent: "Đang kết nối" }) : null),
      !d.definitionId && !live ? h("p", { className: "note", textContent: "Chưa có file JSON khớp mã này. Nạp file đúng, hoặc tự chọn một file bên dưới." }) : null,
      sel,
      mismatch ? h("p", { className: "warn", textContent: `File này dành cho ${ids(def)}, không phải ${ids(d)}. Chọn sai file có thể khiến đèn hoạt động sai.` }) : null,
      h("div", { className: "row" }, current
        ? h("button", { className: "ghost", textContent: "Ngắt kết nối", onclick: disconnect })
        : h("button", { className: "primary", textContent: mismatch ? "Vẫn dùng file này" : "Kết nối", disabled: !def || S.busy, onclick: () => connect(d.id, sel.value) })));
  }));

  $("defs").replaceChildren(...S.defs.map((f) => {
    const used = S.session?.definition.id === f.id;
    return h("div", { className: used ? "item live" : "item" },
      h("div", { className: "itemhead" }, h("b", { textContent: f.name }), h("code", { textContent: ids(f) }), f.builtin ? h("span", { className: "tag", textContent: "Có sẵn" }) : null),
      h("div", { className: "row" },
        used && S.session.demo ? h("button", { className: "ghost", textContent: "Thoát giả lập", onclick: disconnect })
          : h("button", { className: "ghost", textContent: "Chạy thử giả lập", disabled: S.busy, onclick: () => demo(f.id) }),
        f.builtin ? null : h("button", { className: "ghost danger", textContent: "Xóa", disabled: used || S.busy, title: used ? "Đang dùng file này" : "", onclick: async () => {
          if (!(await ask(`Xóa file JSON "${f.name}" khỏi KeyLab?`, "Xóa file"))) return;
          try { await invoke("remove_definition", { id: f.id }); } catch (e) { toast(message(e), true); }
          await loadDefs(); await checkDevices(); render();
        } })));
  }));
}

const AIR_FIRST = "Để đổi đèn khi không dây, hãy cắm cáp USB và gạt công tắc về OFF một lần cho KeyLab đọc đèn của bàn phím. Cần firmware KeyLab bản 4.";
// Keys that change the lights on the keyboard itself (RS8 default keymap).
const FN_KEYS = [
  ["Đèn nền phím", [["\\", "đổi hiệu ứng"], ["Enter", "đổi màu"], ["↑ ↓", "sáng, tối"], ["← →", "chậm, nhanh"], ["Delete", "bật, tắt"]]],
  ["Đèn logo", [["Space", "đổi hiệu ứng"], ["Shift phải", "đổi màu"], ["= -", "sáng, tối"]]],
  ["Đèn viền", [["/", "đổi hiệu ứng"], ["Ctrl phải", "đổi màu"], [". ,", "sáng, tối"]]],
  ["Pin", [["Backspace", "giữ để xem, sáng đủ 10 phím số là đầy"]]],
];
const wirelessRs8 = () => !S.session && (btMain() ? isRs8(btMain()) : hasDongle());
function fnHelp() {
  return h("section", { className: "fnkeys" },
    h("h3", { textContent: "Chỉnh ngay trên bàn phím: giữ Fn và bấm" }),
    h("div", { className: "fngrid" }, ...FN_KEYS.map(([name, keys]) => h("div", {}, h("h4", { textContent: name }),
      ...keys.map(([k, what]) => h("p", {}, h("kbd", { textContent: k }), what))))),
    h("p", { className: "note", textContent: "Màu chỉnh trong KeyLab vẫn giữ khi dùng không dây, nếu bạn bấm Lưu vào bàn phím trước khi rút cáp." }));
}

function renderEmpty() {
  const wired = S.devices.filter((d) => !d.wireless), dongle = hasDongle();
  const unmatched = wired.find((d) => !d.definitionId);
  const [title, text] = S.busy ? ["Đang kết nối…", "Đang đọc trạng thái đèn từ bàn phím."]
    : btMain() ? [`${btMain().name} đang dùng Bluetooth`, !isRs8(btMain()) ? "KeyLab chỉ xem được pin của bàn phím này qua Bluetooth. Muốn đổi đèn LED, hãy cắm cáp USB."
        : S.devices.some((d) => d.bluetooth && d.definitionId) ? "Bấm kết nối để chỉnh đèn qua Bluetooth." : `${AIR_FIRST} Bạn cũng có thể dùng các phím bên dưới.`]
    : S.lost && !dongle ? ["Bàn phím đã ngắt kết nối", "Cắm lại cáp USB, KeyLab sẽ tự kết nối."]
    : unmatched ? ["Bàn phím này chưa có file JSON", `Đã thấy ${unmatched.product || "thiết bị"} (${ids(unmatched)}). Hãy chọn hoặc nạp file JSON của nó.`]
    : wired.length ? ["Chưa kết nối", "Chọn bàn phím để bắt đầu chỉnh đèn."]
    : dongle ? ["Đang dùng 2.4G", S.devices.some((d) => isDongle(d) && d.definitionId) ? "Bấm kết nối để chỉnh đèn qua 2.4G." : `${AIR_FIRST} Bạn cũng có thể dùng các phím bên dưới.`]
    : ["Chưa thấy bàn phím", "Cắm bàn phím bằng cáp USB và gạt sang chế độ dây (USB). KeyLab tự nhận khi cắm vào."];
  const first = S.defs[0];
  $("led-empty").replaceChildren(h("h2", { textContent: title }), h("p", { textContent: text }),
    S.busy ? null : h("div", { className: "row" },
      h("button", { className: "primary", textContent: "Mở Bàn phím & JSON", onclick: () => go("devices") }),
      first ? h("button", { className: "ghost", textContent: `Chạy thử giả lập ${first.name}`, onclick: () => demo(first.id) }) : null) || "",
    !S.busy && wirelessRs8() ? fnHelp() : "");
}

function go(page) { S.page = page; render(); }

// refresh(): values changed. render(): connection, lists or page changed.
function refresh() {
  if (S.session) S.cards.forEach((c) => {
    c.parts.forEach((p) => p.update());
    c.el.hidden = c.tab.hidden = !c.conditions.every((x) => visible(x, valueOf));
  });
  if (S.active?.el.hidden) S.active = S.cards.find((c) => !c.el.hidden) || S.active;
  paint(); renderProfiles(); renderKeyEditor();
  const n = S.session ? dirtyKeys().length : 0;
  $("save").disabled = !n || S.busy;
  $("save").textContent = S.busy && S.session ? "Đang lưu…" : n || !S.session ? "Lưu vào bàn phím" : "Đã lưu";
  $("undo").disabled = !S.session || !S.undo.length || S.busy;
  $("redo").disabled = !S.session || !S.redo.length || S.busy;
  $("subtitle").textContent = !S.session ? (btMain() ? "Bluetooth" : hasDongle() ? "2.4G" : "Chưa kết nối") : n ? "Có thay đổi chưa lưu"
    : S.session.demo ? "Giả lập, không gửi tới bàn phím thật" : onAir() ? `Đang chỉnh qua ${airName()}` : "Đã kết nối";
  renderAir();
  $("subtitle").classList.toggle("dirty", n > 0);
}
function render() {
  const s = S.session;
  document.querySelectorAll("[data-page]").forEach((b) => (b.dataset.page === S.page ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  $("page-led").hidden = S.page !== "led";
  $("page-devices").hidden = S.page !== "devices";
  $("led-body").hidden = !s; $("led-empty").hidden = !!s;
  if (s) board.layout(); // it was built while hidden, so it has no size yet
  $("title").textContent = $("devname").textContent = s ? s.definition.name : btMain()?.name ?? (hasDongle() ? "Bàn phím 2.4G" : "Chưa có bàn phím");
  $("devstate").textContent = s ? (s.demo ? "Giả lập" : onAir() ? airName() : "Đã kết nối") : btMain() ? "Bluetooth" : hasDongle() ? "2.4G" : "Thiết bị";
  $("devdot").className = s ? (s.demo ? "demo" : "on") : btMain() || hasDongle() ? "on" : "";
  $("proto").textContent = s ? `VIA giao thức ${s.protocol}` : "";
  if (S.page === "devices") renderDevices();
  if (!s) renderEmpty();
  renderBattery();
  refresh();
}

/* ---------- wiring ---------- */
document.querySelectorAll("[data-page]").forEach((b) => (b.onclick = () => go(b.dataset.page)));
$("devcard").onclick = () => go("devices");
$("save").onclick = save;
$("resend").onclick = async () => { try { await invoke("resend"); await checkAir(); } catch (e) { toast(message(e), true); } };
$("undo").onclick = undo;
$("redo").onclick = redo;
$("battery").onclick = () => { S.battery = null; renderBattery(); readBattery(); checkDevices(); };
$("keyall").onclick = () => board.all();
$("keynone").onclick = () => { board.clear(); $("keyall").focus(); };
$("rescan").onclick = () => checkDevices();
$("import").onclick = async () => {
  $("import").disabled = true;
  try {
    const { added, errors } = await invoke("import_definitions");
    await loadDefs(); await checkDevices();
    if (added.length) toast(`Đã nạp ${added.length} file JSON.`);
    $("import-errors").replaceChildren(...errors.map((e) => h("p", { className: "warn", textContent: `${e.file}: ${e.message}` })));
  } catch (e) { toast(`Không nạp được: ${message(e)}`, true); }
  $("import").disabled = false; render();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.page === "led" && !$("confirm").open) board.clear();
  if (!e.ctrlKey || $("confirm").open) return;
  const k = e.key.toLowerCase();
  const act = k === "s" ? save : k === "z" ? (e.shiftKey ? redo : undo) : k === "y" ? redo : null;
  if (act) { e.preventDefault(); if (!S.busy) act(); }
});

invoke("app_version").then((v) => { $("version").textContent = v; }, () => {});
render();
await loadDefs();
await checkDevices();
render();
setInterval(checkDevices, 3000);
setInterval(checkAir, 500);
setInterval(() => { if (S.battery?.status !== "unsupported") readBattery(); }, 60000);

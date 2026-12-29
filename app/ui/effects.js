// SPDX-License-Identifier: GPL-2.0-or-later
// The lighting effects of QMK's RGB matrix, ported from quantum/rgb_matrix/animations (and lib8tion) with the same
// integer arithmetic, so the picture moves as the keyboard does. Plus the RS8's logo and side lights.
// Checked against the C originals by ui-tests/effects.json.
const u8 = (n) => n & 255, i8 = (n) => (n << 24) >> 24, u16 = (n) => n & 65535;
const scale8 = (i, s) => (i * (1 + s)) >> 8;
const scale16 = (i, s) => u16((u16(i) * (1 + s)) >>> 8);
const qadd = (a, b) => Math.min(255, a + b), qsub = (a, b) => Math.max(0, a - b);
const abs8 = (n) => { const v = i8(n); return i8(v < 0 ? -v : v); };
const div = (a, b) => Math.trunc(a / b);
const sqrt16 = (x) => Math.min(255, Math.floor(Math.sqrt(u16(x))));
const WAVE = [0, 49, 49, 41, 90, 27, 117, 10];
function sin8(theta) {
  theta = u8(theta);
  let o = theta & 64 ? 255 - theta : theta;
  o &= 63;
  let second = o & 15;
  if (theta & 64) second++;
  const s = (o >> 4) * 2;
  let y = i8(((WAVE[s + 1] * second) >> 4) + WAVE[s]);
  if (theta & 128) y = -y;
  return u8(y + 128);
}
const cos8 = (t) => sin8(t + 64);
function atan8(dy, dx) {
  if (!dy) return dx >= 0 ? 0 : 128;
  const y = Math.abs(dy);
  const a = i8(dx >= 0 ? 32 - div(32 * (dx - y), dx + y) : 96 - div(32 * (dx + y), y - dx));
  return u8(dy < 0 ? -a : a);
}
export function hsvToRgb(h, s, v) {
  if (!s) return [v, v, v];
  const region = div(h * 6, 255), rest = (h * 2 - region * 85) * 3;
  const p = (v * (255 - s)) >> 8, q = u8((v * (255 - ((s * rest) >> 8))) >> 8), t = u8((v * (255 - ((s * (255 - rest)) >> 8))) >> 8);
  return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q], [v, t, p]][region];
}

const dist = (dx, dy) => sqrt16(dx * dx + dy * dy);
const pulse = (n) => u8(abs8(n) * 2);
const CX = 112, CY = 32;

/* ---------- effects ---------- */
// e: { h, s, v, speed, now, init, leds, out, set(i, h, s, v), hits, random } ; led: { x, y, row, col }
const each = (e, f) => e.leds.forEach((l, i) => { const [h, s, v] = f(l, i); e.set(i, u8(h), u8(s), u8(v)); });
const byIndex = (f) => (e) => { const t = u8(scale16(e.now, qadd(e.speed >> 2, 1))); each(e, (l, i) => f(e, l, t, i)); };
const byPlace = (f) => (e) => { const t = u8(scale16(e.now, e.speed >> 1)); each(e, (l) => f(e, l.x - CX, l.y - CY, t)); };
const byAngle = (f) => (e) => {
  const t = scale16(e.now, e.speed >> 2), a = i8(cos8(t) - 128), b = i8(sin8(t) - 128);
  each(e, (l) => [e.h + div(f(l.x - CX, l.y - CY, a, b), 128), e.s, e.v]);
};
const band = (e, l, t, level) => scale8(Math.max(0, level - Math.abs(scale8(l.x, 228) + 28 - t) * 8), level);
const reactive = (f) => (e) => {
  const k = qadd(e.speed, 1), max = div(65535, k);
  each(e, (_, i) => {
    let tick = max;
    for (let j = e.hits.length - 1; j >= 0; j--) if (e.hits[j].led === i && e.hits[j].tick < tick) { tick = e.hits[j].tick; break; }
    return f(e, 255 - Math.min(255, scale16(tick, k)));
  });
};
const splash = (many, f) => (e) => {
  const k = qadd(e.speed, 1), hits = many ? e.hits : e.hits.slice(-1);
  each(e, (l) => {
    let c = [e.h, e.s, 0];
    for (const hit of hits) {
      const dx = l.x - hit.x, dy = l.y - hit.y;
      c = f(e, c, dx, dy, dist(dx, dy), scale16(hit.tick, k));
    }
    return [c[0], c[1], scale8(c[2], e.v)];
  });
};
const cap = (n) => Math.min(255, u16(n));
const wide = (e, c, dx, dy, d, t) => [c[0], c[1], qadd(c[2], 255 - cap(t + d * 5))];
const cross = (e, c, dx, dy, d, t) => {
  const x = Math.min(255, Math.abs(dx) * 16), y = Math.min(255, Math.abs(dy) * 16);
  return [c[0], c[1], qadd(c[2], 255 - cap(t + d + Math.min(x, y)))];
};
const nexus = (e, c, dx, dy, d, t) => {
  const far = d > 72 || (Math.abs(dx) > 8 && Math.abs(dy) > 8);
  return [u8(e.h + div(dy, 4)), c[1], qadd(c[2], 255 - (far ? 255 : cap(t - d)))];
};
const ring = (e, c, dx, dy, d, t) => { const n = cap(t - d); return [u8(c[0] + n), c[1], qadd(c[2], 255 - n)]; };
const solidRing = (e, c, dx, dy, d, t) => [c[0], c[1], qadd(c[2], 255 - cap(t - d))];
// One LED at a time takes a new colour, at moments that depend on the clock.
const sprinkle = (least, every, color) => (e, m) => {
  if (scale16(e.now, qadd(e.speed, least)) % every === 0) m.next = e.random.below(e.count);
  if (e.init) e.leds.forEach((_, i) => e.set(i, ...color(e)));
  else if (m.next !== undefined) { if (m.next < e.leds.length) e.set(m.next, ...color(e)); m.next = undefined; }
};
const twinkle = (e) => scale8(pulse(sin8(scale16(e.now, e.speed >> 3)) - 128), e.v);
const jelly = (e) => { const h = e.random.byte(), s = e.random.below(128) + 127; return [h, s, e.v]; };

const EFFECTS = {
  solidcolor: (e) => each(e, () => [e.h, e.s, e.v]),
  alphasmods: (e) => each(e, () => [e.h + e.speed, e.s, e.v]), // the RS8 marks every key as a modifier
  gradientupdown: (e) => { const k = scale8(64, e.speed); each(e, (l) => [e.h + k * (l.y >> 4), e.s, e.v]); },
  gradientleftright: (e) => { const k = scale8(64, e.speed); each(e, (l) => [e.h + ((k * l.x) >> 5), e.s, e.v]); },
  breathing: byIndex((e, l, t) => [e.h, e.s, scale8(pulse(sin8(t >> 1) - 128), e.v)]),
  bandsat: byIndex((e, l, t) => [e.h, band(e, l, t, e.s), e.v]),
  bandval: byIndex((e, l, t) => [e.h, e.s, band(e, l, t, e.v)]),
  bandpinwheelsat: byPlace((e, x, y, t) => [e.h, scale8(u8(e.s - t - atan8(y, x) * 3), e.s), e.v]),
  bandpinwheelval: byPlace((e, x, y, t) => [e.h, e.s, scale8(u8(e.v - t - atan8(y, x) * 3), e.v)]),
  bandspiralsat: byPlace((e, x, y, t) => [e.h, scale8(u8(e.s + dist(x, y) - t - atan8(y, x)), e.s), e.v]),
  bandspiralval: byPlace((e, x, y, t) => [e.h, e.s, scale8(u8(e.v + dist(x, y) - t - atan8(y, x)), e.v)]),
  cycleall: byIndex((e, l, t) => [t, e.s, e.v]),
  cycleleftright: byIndex((e, l, t) => [l.x - t, e.s, e.v]),
  cycleupdown: byIndex((e, l, t) => [l.y - t, e.s, e.v]),
  rainbowmovingchevron: byIndex((e, l, t) => [e.h + abs8(l.y - CY) + (l.x - t), e.s, e.v]),
  cycleoutin: byPlace((e, x, y, t) => [((3 * dist(x, y)) >> 1) + t, e.s, e.v]),
  cycleoutindual: byPlace((e, x, y, t) => [3 * dist((CX >> 1) - abs8(x), y) + t, e.s, e.v]),
  cyclepinwheel: byPlace((e, x, y, t) => [atan8(y, x) + t, e.s, e.v]),
  cyclespiral: byPlace((e, x, y, t) => [dist(x, y) - t - atan8(y, x), e.s, e.v]),
  dualbeacon: byAngle((x, y, a, b) => y * b + x * a),
  rainbowbeacon: byAngle((x, y, a, b) => y * 2 * b + x * 2 * a),
  rainbowpinwheels: byAngle((x, y, a, b) => y * 3 * b + (56 - abs8(x)) * 3 * a),
  flowerblooming: (e) => {
    const t = u8(scale16(e.now, qadd(div(e.speed, 10), 1)));
    e.leds.forEach((l, i) => {
      const low = l.y > CY, c = hsvToRgb(u8(l.x * 3 - l.y * 3 + (low ? t : -t)), e.s, e.v);
      e.put(i, low ? c.reverse() : c);
    });
  },
  raindrops: sprinkle(16, 10, (e) => [u8(e.h - 32 * e.random.below(3)), e.s, e.v]),
  jellybeanraindrops: sprinkle(16, 5, jelly),
  huebreathing: byIndex((e, l, t) => [e.h + scale8(pulse(sin8(t >> 1) - 128), 12), e.s, e.v]),
  huependulum: byIndex((e, l, t) => [e.h + scale8(pulse(sin8(t) + l.x - 128), 12), e.s, e.v]),
  huewave: byIndex((e, l, t) => [e.h + scale8(u8(abs8(l.x - t)), 24), e.s, e.v]),
  pixelflow: (e, m) => {
    if (!e.init && m.wait > e.now) return;
    const fresh = () => (e.random.byte() & 2 ? [0, 0, 0] : hsvToRgb(...jelly(e)));
    // The keyboard draws in five parts and starts over at each of them, so only the last fifth lights at first.
    if (e.init) { for (let n = 0; n < 5; n++) m.row = Array.from({ length: e.count }, fresh); e.out.fill(0); }
    e.leds.forEach((_, i) => { if (!e.init || i >= 4 * Math.floor((e.count + 4) / 5)) e.put(i, m.row[i]); });
    m.row.shift(); m.row.push(fresh());
    m.wait = e.now + div(3000, scale16(qadd(e.speed, 16), 16));
  },
  digitalrain: (e, m) => {
    const max = Math.max(1, e.v), pure = (max * 3) >> 2, ticks = div(255, max);
    if (e.init) { m.cells = new Map(); m.drop = 0; e.out.fill(0); }
    m.decay = u8((m.decay ?? 0) + 1);
    const at = (r, c) => m.cells.get(r * 256 + c) ?? 0, to = (r, c, v) => m.cells.set(r * 256 + c, v);
    for (let c = 0; c < e.cols; c++) for (let r = 0; r < e.rows; r++) {
      if (r === 0 && m.drop === 0 && e.random.chance(24)) to(r, c, max);
      else if (at(r, c) > 0 && at(r, c) < max && m.decay === ticks) to(r, c, at(r, c) - 1);
      const i = e.at(r, c);
      if (i === undefined) continue;
      const b = at(r, c);
      if (b > pure) { const boost = u8(div(pure * (b - pure), max - pure)); e.put(i, [boost, max, boost]); }
      else e.put(i, [0, pure ? u8(div(max * b, pure)) : 0, 0]);
    }
    if (m.decay === ticks) m.decay = 0;
    if (++m.drop > 28) {
      m.drop = 0;
      for (let r = e.rows - 1; r > 0; r--) for (let c = 0; c < e.cols; c++) {
        if (r === e.rows - 1 && at(r, c) === max) to(r, c, max - 1);
        if (at(r - 1, c) >= max) { to(r - 1, c, max - 1); to(r, c, max); }
      }
    }
  },
  solidreactivesimple: reactive((e, n) => [e.h, e.s, scale8(n, e.v)]),
  solidreactive: reactive((e, n) => [e.h + scale8(n, 64), e.s, e.v]),
  solidreactivewide: splash(false, wide), solidreactivemultiwide: splash(true, wide),
  solidreactivecross: splash(false, cross), solidreactivemulticross: splash(true, cross),
  solidreactivenexus: splash(false, nexus), solidreactivemultinexus: splash(true, nexus),
  splash: splash(false, ring), multisplash: splash(true, ring),
  solidsplash: splash(false, solidRing), solidmultisplash: splash(true, solidRing),
  starlight: sprinkle(5, 5, (e) => [e.h, e.s, twinkle(e)]),
  starlightdualsat: sprinkle(5, 5, (e) => { const v = twinkle(e); return [e.h, u8(e.s + e.random.below(31)), v]; }),
  starlightdualhue: sprinkle(5, 5, (e) => { const v = twinkle(e); return [u8(e.h + e.random.below(31)), e.s, v]; }),
  riverflow: (e) => each(e, (l, i) => [e.h, e.s, scale8(pulse(sin8(scale16(e.now + i * 315, e.speed >> 3)) - 128), e.v)]),
};
export const effectId = (label) => {
  const id = String(label ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return EFFECTS[id] ? id : null;
};
export const isReactive = (id) => /reactive|splash/.test(id ?? "");

function randomizer(seed, chance) {
  let s = seed & 65535;
  const byte = () => { s = (s * 2053 + 13849) & 65535; return u8((s & 255) + (s >> 8)); };
  return { byte, below: (n) => (byte() * n) >> 8, chance };
}
// leds: { x, y, row, col } on QMK's 224 x 64 grid. count: LEDs of the whole keyboard, for the pace of the random effects.
export function createMatrix(leds, { count = leds.length, rows, cols, seed = Math.random() * 65536, chance = (n) => Math.random() < 1 / n } = {}) {
  const out = new Uint8Array(leds.length * 3), where = new Map(leds.map((l, i) => [l.row * 256 + l.col, i]));
  const put = (i, c) => { out[3 * i] = c[0]; out[3 * i + 1] = c[1]; out[3 * i + 2] = c[2]; };
  const random = randomizer(seed, chance);
  let hits = [], last = null, memory = {}, before = 0;
  return {
    out,
    hit(led) {
      if (hits.length === 8) hits.shift();
      hits.push({ led, x: leds[led].x, y: leds[led].y, tick: 0 });
    },
    age(now) {
      const passed = before ? now - before : 0;
      before = now;
      for (const hit of [...hits]) if (65535 - passed < hit.tick) hits.pop(); else hit.tick += passed; // pop: as QMK does it
    },
    // now: ms. c: { h, s, v, speed }
    frame(id, c, now) {
      this.age(now);
      const init = id !== last;
      if (init) memory = {};
      last = id;
      EFFECTS[id]({ ...c, now, init, leds, out, count, hits, random, put, set: (i, h, s, v) => put(i, hsvToRgb(h, s, v)),
        rows: rows ?? 1 + Math.max(...leds.map((l) => l.row)), cols: cols ?? 1 + Math.max(...leds.map((l) => l.col)), at: (r, k) => where.get(r * 256 + k) }, memory);
      return out;
    },
  };
}

/* ---------- the RS8's logo and side lights ---------- */
const ZONES = ["none", "wave", "fixedwave", "spectrum", "breathe", "light", "shutdown"];
export const zoneId = (label) => { const id = String(label ?? "").toLowerCase().replace(/[^a-z]/g, ""); return ZONES.includes(id) ? id : null; };
const ramp = (n) => { n &= 127; return n > 63 ? (n === 64 ? 255 : 252 - (n - 64) * 4) : n === 63 ? 255 : n * 4; };
export function createZone(count, reversed) {
  const out = new Uint8Array(count * 3);
  let step = 0;
  return {
    out,
    // Call every 16 ms.
    frame(id, { h, s, v, speed }) {
      step = u8(step - speed);
      for (let i = 0; i < count; i++) {
        const at = step + i * 8;
        const c = id === "wave" ? hsvToRgb(u8(at), 255, v) : id === "fixedwave" ? hsvToRgb(h, s, scale8(v, ramp(at)))
          : id === "spectrum" ? hsvToRgb(step, 255, v) : id === "breathe" ? hsvToRgb(h, s, scale8(v, ramp(step)))
          : id === "light" ? hsvToRgb(h, s, v) : [0, 0, 0];
        out.set(c, 3 * (reversed ? count - 1 - i : i));
      }
      return out;
    },
  };
}

/* ---------- where the RS8's key LEDs are ---------- */
// From the keyboard's own firmware: x per LED, row by row.
const run = (n) => Array.from({ length: n }, (_, i) => 13 * (i + 1));
const ROWS = [[10, run(16)], [20, [...run(16), 223]], [30, [...run(16), 223]], [40, [...run(12), 182]],
  [50, [13, ...run(12).slice(2), 182, 208]], [60, [13, 26, 39, 91, 143, 156, 169, 182, 195, 208, 223]]];
export const RS8_POINTS = ROWS.flatMap(([y, xs]) => xs.map((x) => [x, y]));

/* ---------- on screen ---------- */
// LED levels as the eye sees them: a dim LED still looks bright. full: the level the keyboard calls 100 %.
export function shown(r, g, b, full) {
  const m = Math.max(r, g, b);
  if (!m) return null;
  const k = (255 * Math.min(1, m / full) ** 0.6) / m;
  return [Math.round(r * k), Math.round(g * k), Math.round(b * k)];
}

/* ---------- in words ---------- */
// id: [name, what it looks like]
export const ABOUT = {
  solidcolor: ["Một màu", "Mọi phím sáng cùng một màu, đứng yên."],
  alphasmods: ["Một màu, lệch sắc", "Mọi phím sáng cùng một màu; thanh Tốc độ đổi sắc màu."],
  gradientupdown: ["Chuyển màu theo hàng", "Màu đổi dần từ hàng trên xuống hàng dưới, đứng yên. Tốc độ càng cao càng nhiều màu."],
  gradientleftright: ["Chuyển màu theo cột", "Màu đổi dần từ trái sang phải, đứng yên. Tốc độ càng cao càng nhiều màu."],
  breathing: ["Nhịp thở", "Cả bàn phím sáng dần rồi tối dần."],
  bandsat: ["Vệt màu quét ngang, nền trắng", "Một vệt đậm màu quét qua bàn phím, chỗ khác nhạt thành trắng."],
  bandval: ["Vệt sáng quét ngang", "Một vệt sáng quét qua bàn phím, chỗ khác tối."],
  bandpinwheelsat: ["Chong chóng màu, nền trắng", "Các cánh màu xoay quanh giữa bàn phím, xen với màu trắng."],
  bandpinwheelval: ["Chong chóng sáng tối", "Các cánh sáng xoay quanh giữa bàn phím, xen với khoảng tối."],
  bandspiralsat: ["Xoắn ốc màu, nền trắng", "Dải màu xoắn ốc xoay quanh giữa bàn phím, xen với màu trắng."],
  bandspiralval: ["Xoắn ốc sáng tối", "Dải sáng xoắn ốc xoay quanh giữa bàn phím, xen với khoảng tối."],
  cycleall: ["Đổi màu cả bàn phím", "Mọi phím cùng màu và cùng đổi lần lượt qua cầu vồng."],
  cycleleftright: ["Cầu vồng chạy ngang", "Dải cầu vồng trôi từ trái sang phải."],
  cycleupdown: ["Cầu vồng chạy dọc", "Dải cầu vồng trôi từ trên xuống dưới."],
  rainbowmovingchevron: ["Cầu vồng mũi tên", "Dải cầu vồng hình mũi tên trôi từ trái sang phải."],
  cycleoutin: ["Cầu vồng thu vào giữa", "Các vòng cầu vồng chạy từ ngoài vào giữa."],
  cycleoutindual: ["Cầu vồng thu vào hai tâm", "Các vòng cầu vồng thu vào hai điểm ở nửa trái và nửa phải."],
  cyclepinwheel: ["Chong chóng cầu vồng", "Cầu vồng xoay quanh giữa bàn phím như chong chóng."],
  cyclespiral: ["Xoáy cầu vồng", "Cầu vồng xoáy ốc quanh giữa bàn phím."],
  dualbeacon: ["Hai màu xoay", "Hai vùng màu gần nhau xoay quanh giữa bàn phím."],
  rainbowbeacon: ["Đèn hải đăng cầu vồng", "Dải nhiều màu xoay quanh giữa bàn phím."],
  rainbowpinwheels: ["Hai chong chóng cầu vồng", "Hai vùng cầu vồng đối xứng xoay ở nửa trái và nửa phải."],
  flowerblooming: ["Hoa nở", "Nửa trên và nửa dưới trôi hai dải cầu vồng ngược chiều nhau."],
  raindrops: ["Hạt mưa", "Từng phím ngẫu nhiên đổi giữa vài màu gần nhau."],
  jellybeanraindrops: ["Hạt mưa nhiều màu", "Từng phím ngẫu nhiên đổi sang màu bất kỳ."],
  huebreathing: ["Nhịp thở đổi sắc", "Cả bàn phím đổi nhẹ sắc màu rồi trở lại, không tối đi."],
  huependulum: ["Con lắc màu", "Sắc màu lệch nhẹ, đưa qua đưa lại ngang bàn phím."],
  huewave: ["Sóng sắc màu", "Một làn sóng lệch màu nhẹ trôi ngang bàn phím."],
  pixelflow: ["Dòng điểm màu", "Các chấm nhiều màu trôi lần lượt qua từng phím."],
  digitalrain: ["Mưa ma trận", "Các giọt sáng xanh lá rơi từ trên xuống. Luôn là màu xanh lá."],
  solidreactivesimple: ["Sáng phím vừa gõ", "Phím vừa gõ sáng lên rồi tắt dần."],
  solidreactive: ["Đổi màu phím vừa gõ", "Mọi phím sáng sẵn, phím vừa gõ đổi sang màu khác rồi trở lại."],
  solidreactivewide: ["Quầng sáng khi gõ", "Quầng sáng hiện quanh phím vừa gõ rồi tắt dần."],
  solidreactivemultiwide: ["Nhiều quầng sáng khi gõ", "Mỗi phím vừa gõ có một quầng sáng riêng."],
  solidreactivecross: ["Chữ thập khi gõ", "Hàng và cột của phím vừa gõ sáng lên rồi tắt dần."],
  solidreactivemulticross: ["Nhiều chữ thập khi gõ", "Mỗi phím vừa gõ có một chữ thập sáng riêng."],
  solidreactivenexus: ["Tia sáng khi gõ", "Tia sáng chạy ra theo hàng và cột từ phím vừa gõ."],
  solidreactivemultinexus: ["Nhiều tia sáng khi gõ", "Mỗi phím vừa gõ phóng ra tia sáng riêng."],
  splash: ["Gợn sóng cầu vồng khi gõ", "Vòng sóng nhiều màu lan ra từ phím vừa gõ."],
  multisplash: ["Nhiều gợn sóng cầu vồng khi gõ", "Mỗi phím vừa gõ tạo một vòng sóng nhiều màu."],
  solidsplash: ["Gợn sóng một màu khi gõ", "Vòng sóng một màu lan ra từ phím vừa gõ."],
  solidmultisplash: ["Nhiều gợn sóng một màu khi gõ", "Mỗi phím vừa gõ tạo một vòng sóng một màu."],
  starlight: ["Sao lấp lánh", "Từng phím ngẫu nhiên sáng tối khác nhau, cùng một màu."],
  starlightdualsat: ["Sao lấp lánh, đậm nhạt", "Từng phím ngẫu nhiên sáng tối và đậm nhạt khác nhau."],
  starlightdualhue: ["Sao lấp lánh, hai sắc", "Từng phím ngẫu nhiên sáng tối và lệch màu nhẹ."],
  riverflow: ["Dòng sông", "Các phím lần lượt sáng tối nối nhau như nước chảy."],
};
export const ABOUT_ZONE = {
  none: "Đang tắt.",
  wave: "Cầu vồng chạy dọc theo dải đèn.",
  fixedwave: "Đoạn sáng tối một màu chạy dọc theo dải đèn.",
  spectrum: "Cả dải cùng màu và đổi lần lượt qua cầu vồng.",
  breathe: "Cả dải sáng dần rồi tối dần.",
  light: "Cả dải sáng một màu, đứng yên.",
  shutdown: "Đang tắt.",
};

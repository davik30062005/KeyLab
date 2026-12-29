// Plays every effect of ui/effects.js as effects.json was recorded and compares the results.
import { createMatrix, createZone, effectId, zoneId, RS8_POINTS } from "/ui/effects.js";


const COLS = { 3: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13], 4: [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14], 5: [0, 1, 2, 5, 9, 10, 11, 12, 13, 14, 15] };
const cell = {};
for (let i = 0; i < 16; i++) { cell[i] = [0, i]; cell[16 + i] = [1, i]; cell[33 + i] = [2, i]; }
COLS[3].forEach((c, i) => { cell[50 + i] = [3, c]; }); cell[32] = [3, 14]; cell[49] = [3, 15];
COLS[4].forEach((c, i) => { cell[63 + i] = [4, c]; }); COLS[5].forEach((c, i) => { cell[76 + i] = [5, c]; });
export const leds = RS8_POINTS.map(([x, y], i) => ({ x, y, row: cell[i][0], col: cell[i][1] }));

export function play([name, h, s, v, speed, frames], onFrame) {
  let x = 99;
  const chance = (n) => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return ((x >>> 16) & 32767) < Math.trunc(32767 / n); };
  const m = createMatrix(leds, { count: 124, rows: 6, cols: 16, seed: 1337, chance }), id = effectId(name), tap = [];
  let hash = 2166136261;
  for (let f = 0; f < frames; f++) {
    // the reference counts time first, then adds the key, then draws
    if (f % 37 === 5) tap.push((f * 7) % 87);
    if (f % 101 === 50) tap.push((f * 3) % 87, (f * 5) % 87);
    m.age(100000 + 16 * f);
    while (tap.length) m.hit(tap.shift());
    const out = m.frame(id, { h, s, v, speed }, 100000 + 16 * f);
    for (const b of out) hash = Math.imul(hash ^ b, 16777619);
    onFrame?.(f, out);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
export function playZone([name, h, s, v, speed, frames, side]) {
  const z = createZone(side ? 32 : 5, !!side);
  let hash = 2166136261;
  for (let f = 0; f < frames; f++) for (const b of z.frame(zoneId(name), { h, s, v, speed })) hash = Math.imul(hash ^ b, 16777619);
  return (hash >>> 0).toString(16).padStart(8, "0");
}
export async function compare() {
  const ref = await fetch("/effects.json").then((r) => r.json()), wrong = [];
  for (const r of ref.keys) if (play(r) !== r.at(-1)) wrong.push(r.slice(0, 6).join(" "));
  for (const r of ref.zones) if (playZone(r) !== r.at(-1)) wrong.push(r.slice(0, 7).join(" "));
  return { checked: ref.keys.length + ref.zones.length, wrong };
}

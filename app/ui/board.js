// Draws the keyboard and the light of each key.
// When keys have their own LED it is also where keys are picked; picking never changes a light.
const PAD = 14;

function corners(k) {
  const rects = [[k.x, k.y, k.w, k.h]];
  if (k.w2 && k.h2) rects.push([k.x + (k.x2 || 0), k.y + (k.y2 || 0), k.w2, k.h2]);
  const a = ((k.r || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), ox = k.rx || 0, oy = k.ry || 0;
  return rects.flatMap(([x, y, w, h]) => [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].map(([px, py]) =>
    a ? [ox + (px - ox) * c - (py - oy) * s, oy + (px - ox) * s + (py - oy) * c] : [px, py]));
}
const css = (rgb) => `rgb(${rgb.join(" ")})`;
const ink = (rgb) => (rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114 > 120 ? "#15130a" : "#fff");
const setVar = (el, name, v) => (v ? el.style.setProperty(name, v) : el.style.removeProperty(name));
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export function createBoard(el) {
  let keys = [], legends = [], box = null;
  let caps = [], lit = [], mid = [], notify = null, pressed = null; // lit: which keys have an LED of their own
  let drag = null;
  const sel = new Set();

  function layout() {
    if (!box) return;
    const room = el.parentElement.clientWidth - 2 * PAD - 2;
    const maxH = Math.max(150, Math.min(320, window.innerHeight * 0.32));
    const u = Math.min(room / box.w, maxH / box.h, 60);
    if (!(u > 0)) return;
    el.style.width = `${box.w * u + 2 * PAD}px`;
    el.style.height = `${box.h * u + 2 * PAD}px`;
    el.style.fontSize = `${Math.max(8, Math.min(13, u * 0.27))}px`;
    caps.forEach((cap, i) => {
      const k = keys[i];
      const place = (node, x, y, w, h) => Object.assign(node.style, {
        left: `${x * u}px`, top: `${y * u}px`, width: `${w * u - 2}px`, height: `${h * u - 2}px` });
      place(cap, k.x - box.x, k.y - box.y, k.w, k.h);
      cap.style.marginLeft = cap.style.marginTop = `${PAD}px`;
      if (cap.children[1]) place(cap.children[1], k.x2 || 0, k.y2 || 0, k.w2, k.h2);
      if (k.r) {
        cap.style.transformOrigin = `${((k.rx || 0) - k.x) * u}px ${((k.ry || 0) - k.y) * u}px`;
        cap.style.transform = `rotate(${k.r}deg)`;
      }
    });
  }
  new ResizeObserver(layout).observe(el.parentElement);
  window.addEventListener("resize", layout);

  /* ---------- picking keys ---------- */
  const indexOf = (node) => {
    const i = caps.indexOf(node?.closest?.(".cap"));
    return lit[i] ? i : -1;
  };
  const rove = (i) => caps.forEach((cap, j) => { if (lit[j]) cap.tabIndex = i === j ? 0 : -1; });
  function picked() {
    caps.forEach((cap, i) => { if (lit[i]) cap.setAttribute("aria-pressed", sel.has(i)); });
    notify?.();
  }
  function all() { lit.forEach((on, i) => on && sel.add(i)); picked(); }
  function clear() { drag = null; if (sel.size) { sel.clear(); picked(); } }

  // A plain press starts a new selection; with Ctrl/Shift the first key decides whether the drag adds or removes.
  function touch(i) {
    if (i < 0 || drag.seen.has(i)) return;
    if (drag.fresh) { sel.clear(); drag.fresh = false; }
    drag.adding ??= !sel.has(i);
    drag.seen.add(i);
    if (drag.adding) sel.add(i); else sel.delete(i);
    picked();
  }
  const stop = () => { drag = null; };
  el.addEventListener("pointerdown", (e) => {
    const at = caps.indexOf(e.target.closest?.(".cap"));
    if (at >= 0 && e.button === 0) pressed?.(at);
    if (e.button !== 0 || !lit.some(Boolean)) return;
    drag = { x: e.clientX, y: e.clientY, fresh: !(e.ctrlKey || e.shiftKey || e.metaKey), seen: new Set() };
    touch(indexOf(e.target));
  });
  window.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (!e.buttons) return stop();
    // Sample the path so a fast drag does not jump over keys.
    const { x, y } = drag, n = Math.ceil(Math.hypot(e.clientX - x, e.clientY - y) / 6);
    for (let s = 1; s <= n; s++) {
      const node = document.elementFromPoint(x + ((e.clientX - x) * s) / n, y + ((e.clientY - y) * s) / n);
      touch(indexOf(node));
    }
    drag.x = e.clientX; drag.y = e.clientY;
  });
  for (const name of ["pointerup", "pointercancel", "blur"]) window.addEventListener(name, stop);
  el.addEventListener("click", (e) => { // Space/Enter and assistive tools; the mouse was handled on press
    const i = indexOf(e.target);
    if (e.detail !== 0 || i < 0) return;
    if (!(e.ctrlKey || e.shiftKey || e.metaKey)) { sel.clear(); sel.add(i); }
    else if (!sel.delete(i)) sel.add(i);
    picked();
  });
  el.addEventListener("focusin", (e) => { const i = indexOf(e.target); if (i >= 0) rove(i); });
  el.addEventListener("keydown", (e) => {
    const from = indexOf(e.target), dir = ARROWS[e.key];
    if (from < 0 || e.altKey) return;
    if (e.ctrlKey && e.key.toLowerCase() === "a") { e.preventDefault(); all(); return; }
    if (!dir) return;
    e.preventDefault();
    let best = -1, score = Infinity;
    mid.forEach(([x, y], i) => {
      const dx = x - mid[from][0], dy = y - mid[from][1];
      const along = dx * dir[0] + dy * dir[1], across = Math.abs(dir[0] ? dy : dx);
      if (!lit[i] || i === from || along < 0.4 || (dir[0] && across > 0.6)) return;
      const cost = along * 2 + across;
      if (cost < score) { score = cost; best = i; }
    });
    if (best >= 0) caps[best].focus();
  });

  return {
    selected: sel, all, clear, layout,
    // leds: per key, null when the key has no LED. None at all = a plain picture.
    set(newKeys, newLegends, leds, onSelect, onPress) {
      keys = newKeys; legends = newLegends || [];
      lit = keys.map((_, i) => Number.isInteger(leds?.[i]));
      sel.clear(); drag = null; notify = onSelect; pressed = onPress;
      const pts = keys.flatMap(corners);
      if (pts.length) {
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        const x = Math.min(...xs), y = Math.min(...ys);
        box = { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
      } else box = null;
      mid = keys.map((k) => { const c = corners(k); return [(c[0][0] + c[3][0]) / 2, (c[0][1] + c[3][1]) / 2]; });
      caps = keys.map((k, i) => {
        const cap = document.createElement(lit[i] ? "button" : "div");
        cap.className = "cap";
        if (lit[i]) {
          cap.type = "button";
          cap.setAttribute("aria-pressed", "false");
          cap.setAttribute("aria-label", legends[i]?.trim() || `Phím hàng ${k.row + 1}, cột ${k.col + 1}`);
        }
        const text = document.createElement("span");
        text.textContent = legends[i] || "";
        cap.append(text);
        if (k.w2 && k.h2 && (k.w2 !== k.w || k.h2 !== k.h)) {
          const second = document.createElement("i");
          cap.append(second);
        }
        return cap;
      });
      el.replaceChildren(...caps);
      if (lit.some(Boolean)) {
        rove(lit.indexOf(true));
        el.removeAttribute("aria-hidden");
        el.setAttribute("role", "group");
        el.setAttribute("aria-label", "Các phím, dùng phím mũi tên để di chuyển và phím cách để chọn");
      } else {
        el.setAttribute("aria-hidden", "true");
        el.removeAttribute("role"); el.removeAttribute("aria-label");
      }
      el.hidden = !box;
      layout();
    },
    // area: "caps" | "frame"; color: css rgb array or null (null = neutral look)
    paint(area, rgb, off) {
      el.classList.toggle("off", off && area === "caps");
      setVar(el, "--cap", !off && area === "caps" && rgb && css(rgb));
      setVar(el, "--legend", !off && area === "caps" && rgb && ink(rgb));
      setVar(el, "--glow", !off && area === "frame" && rgb && css(rgb));
    },
    // Call after paint(). colors: per key [r, g, b], null = dark, undefined = no light of its own.
    // No list at all: keys do not show colours of their own.
    paintKeys(colors, off) {
      if (colors) el.classList.toggle("off", !!off);
      caps.forEach((cap, i) => {
        const rgb = colors?.[i], cap2 = colors && (rgb ? css(rgb) : rgb === null ? "#08090a" : "#2b2d33");
        if (cap.shown === cap2) return;
        cap.shown = cap2;
        setVar(cap, "--cap", cap2);
        setVar(cap, "--legend", colors && (rgb ? ink(rgb) : "#c9cbd2"));
      });
    },
  };
}

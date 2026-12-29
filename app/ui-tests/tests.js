// Drives the real UI in iframes. /tests.html[?only=<regex on test name>]
// window.__results = [{ name, ok, detail }], window.__done = true at the end.
const EFFECT = "id_qmk_rgb_matrix_effect", KEYS = "keylab_keys", COUNT = 87;
const results = (window.__results = []);
window.__done = false;

/* ---------- reporting ---------- */
function report(name, ok, detail = "") {
  results.push({ name, ok, detail });
  const line = document.createElement("div");
  line.className = ok ? "PASS" : "FAIL";
  line.textContent = `${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` -- ${detail}` : ""}`;
  document.getElementById("log").append(line);
}
const show = (v) => { const s = JSON.stringify(v); return s && s.length > 240 ? s.slice(0, 240) + "..." : s; };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- time: a worker's timers are not slowed down in a background tab ---------- */
const clock = new Worker(URL.createObjectURL(new Blob(["onmessage=e=>setTimeout(()=>postMessage(e.data[0]),e.data[1])"])));
const waiting = new Map();
let tickets = 0;
clock.onmessage = (e) => { waiting.get(e.data)(); waiting.delete(e.data); };
const sleep = (ms) => new Promise((r) => { waiting.set(++tickets, r); clock.postMessage([tickets, ms]); });
async function until(what, test, ms = 3000) {
  const end = performance.now() + ms;
  for (;;) {
    const v = test();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
}
const soon = (test, ms = 2000) => until("", test, ms).then(() => true, () => false);

/* ---------- the app under test ---------- */
class App {
  constructor(t) { this.t = t; }
  async load(s) {
    document.getElementById("stage").replaceChildren(); // the old page must not write to storage after it is cleared
    localStorage.clear();
    this.frame = document.createElement("iframe");
    const loaded = new Promise((r) => { this.frame.onload = r; });
    this.frame.src = `/ui/index.html?s=${s}`;
    document.getElementById("stage").append(this.frame);
    await loaded;
    await this.started();
  }
  async reload() {
    this.checkErrors();
    const loaded = new Promise((r) => { this.frame.onload = r; });
    this.w.location.reload();
    await loaded;
    await this.started();
  }
  async started() {
    await until("the app asks for devices", () => this.calls("list_devices").some((c) => c.ok));
    if (/s=(live|vendor|other)/.test(this.w.location.search)) await until(`${COUNT} visible .cap elements`, () => this.caps.length === COUNT && this.seen(this.caps[0]));
    await this.quiet();
  }
  checkErrors() { this.t.ok("no console errors", !this.w.__errors.length, this.w.__errors.join(" | ")); }

  get w() { return this.frame.contentWindow; }
  get d() { return this.frame.contentDocument; }
  get kb() { return this.w.__kb; }
  get text() { return this.d.body.innerText; }
  get caps() { return [...this.d.querySelectorAll(".cap")]; }
  calls(cmd, key) { return (this.w.__calls || []).filter((c) => c.cmd === cmd && (!key || c.args.key === key)); }
  // Wait until no set_value has been sent for a while.
  async quiet(ms = 200) {
    let n = -1;
    while (n !== (n = this.calls("set_value").length)) await sleep(ms);
  }

  seen(el) { return !!el && el.getClientRects().length > 0 && this.w.getComputedStyle(el).visibility !== "hidden"; }
  name(el) {
    const by = el.getAttribute("aria-labelledby");
    return (el.getAttribute("aria-label") || (by && this.d.getElementById(by)?.textContent) || el.textContent.trim() || el.title || "").trim();
  }
  buttons(re, root = this.d) {
    return [...root.querySelectorAll("button,[role=button],[role=tab],[role=radio],[role=option],[role=menuitem]")]
      .filter((b) => !b.classList.contains("cap") && !b.closest(".cap") && this.seen(b) && re.test(this.name(b)));
  }
  button(re) {
    const [b] = this.buttons(re);
    if (!b) throw new Error(`no visible button named ${re}`);
    return b;
  }

  /* pointer: the same event sequence a mouse produces, aimed at what is really under the point */
  middle(el) { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }
  fire(type, target, [x, y], opts) {
    const Kind = /^(pointer|click)/.test(type) ? this.w.PointerEvent : this.w.MouseEvent;
    const still = /enter|leave/.test(type);
    return target.dispatchEvent(new Kind(type, { bubbles: !still, cancelable: !still, composed: true, view: this.w, clientX: x, clientY: y,
      button: type === "pointermove" ? -1 : 0, buttons: /up|click/.test(type) ? 0 : 1, detail: type === "click" ? 1 : 0,
      pointerId: 7777, pointerType: "mouse", isPrimary: true, ...opts }));
  }
  async stroke(points, opts = {}) {
    const at = (p) => this.d.elementFromPoint(...p) || this.d.documentElement;
    const aim = (p) => this.w.__captured || at(p);
    const first = at(points[0]);
    this.fire("pointerdown", first, points[0], opts);
    if (this.fire("mousedown", first, points[0], opts)) first.closest("button,input,select,a[href],[tabindex]")?.focus({ preventScroll: true });
    let over = first;
    for (const p of points.slice(1)) {
      const el = aim(p);
      if (el !== over) {
        for (const kind of ["pointer", "mouse"]) {
          this.fire(`${kind}out`, over, p, { ...opts, relatedTarget: el });
          this.fire(`${kind}over`, el, p, { ...opts, relatedTarget: over });
          for (let n = over; n && !n.contains(el); n = n.parentElement) this.fire(`${kind}leave`, n, p, opts);
          for (let n = el; n && !n.contains(over); n = n.parentElement) this.fire(`${kind}enter`, n, p, opts);
        }
        over = el;
      }
      this.fire("pointermove", el, p, opts);
      this.fire("mousemove", el, p, opts);
      await sleep(5);
    }
    const last = points.at(-1), end = aim(last), captured = this.w.__captured;
    this.fire("pointerup", end, last, opts);
    this.fire("mouseup", end, last, opts);
    if (captured) { this.w.__captured = null; this.fire("lostpointercapture", captured, last, opts); }
    let target = captured || first;
    while (target && !target.contains(end)) target = target.parentElement;
    if (target) this.fire("click", target, last, opts);
    await sleep(30);
  }
  async press(el, opts) {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") throw new Error(`button "${this.name(el)}" is disabled`);
    el.scrollIntoView({ block: "nearest" });
    const p = this.middle(el), top = this.d.elementFromPoint(...p);
    if (!top || !(el.contains(top) || top.contains(el))) throw new Error(`"${this.name(el)}" is covered by ${top?.outerHTML.slice(0, 80)}`);
    await this.stroke([p], opts);
  }
  async key(key, opts = {}) {
    const target = this.d.activeElement || this.d.body;
    for (const type of ["keydown", "keyup"]) target.dispatchEvent(new this.w.KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true, ...opts }));
    await sleep(30);
  }

  /* keys on the picture */
  cap(i, opts) { return this.press(this.caps[i], opts); }
  async drag(a, b) {
    this.caps[a].scrollIntoView({ block: "nearest" });
    const [x1, y1] = this.middle(this.caps[a]), [x2, y2] = this.middle(this.caps[b]);
    await this.stroke(Array.from({ length: 13 }, (_, i) => [x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12]));
  }
  get selected() {
    return this.caps.flatMap((c, i) => ([c, ...c.querySelectorAll("*")].some((el) =>
      ["aria-pressed", "aria-selected", "aria-checked"].some((a) => el.getAttribute(a) === "true")) ? [i] : []));
  }
  interactive(c) {
    return !c.closest("[aria-hidden=true],[inert]") && [c, ...c.querySelectorAll("*")].some((el) =>
      (el.tagName === "BUTTON" && !el.disabled) || /^(button|option|checkbox|gridcell|switch)$/.test(el.getAttribute("role") || "") || el.tabIndex >= 0);
  }
  // What a key looks like; compared, never interpreted.
  look(i) {
    const c = this.caps[i];
    return [c, ...c.children].map((el) => { const s = this.w.getComputedStyle(el); return `${s.backgroundColor}/${s.backgroundImage}/${s.getPropertyValue("--cap").trim()}`; }).join(" ; ");
  }

  /* profiles, colours, saving */
  perKeyButton() { return this.buttons(/từng phím/i)[0]; }
  async perKey() {
    const b = this.perKeyButton();
    if (!b) throw new Error('no visible button named "Từng phím"');
    if (b.getAttribute("aria-pressed") !== "true" && b.getAttribute("aria-selected") !== "true" && b.getAttribute("aria-checked") !== "true") await this.press(b);
    await this.quiet();
  }
  // Colour presets of the per-key editor: named "...Đỏ" etc., not the ones on the zone cards ("Đèn nền phím: Đỏ").
  swatch(color) {
    const zones = [...this.d.querySelectorAll(".card h3")].map((x) => x.textContent.trim() + ":");
    return this.buttons(new RegExp(`(^|[\\s:,])${color}$`, "i")).find((b) => !zones.some((z) => this.name(b).startsWith(z)));
  }
  async paint(color) {
    const b = this.swatch(color);
    if (!b) throw new Error(`no visible per-key colour button named "${color}"`);
    await this.press(b);
    await this.quiet();
  }
  get dirty() { return !this.button(/^(lưu vào bàn phím|đã lưu|đang lưu)/i).disabled || /có thay đổi chưa lưu/i.test(this.text); }
}

const rgb = (data, i) => data.slice(i * 3, i * 3 + 3);
const changed = (a, b) => Array.from({ length: a.length / 3 }, (_, i) => i).filter((i) => !equal(rgb(a, i), rgb(b, i)));
const lights = (values) => Object.fromEntries(Object.entries(values).filter(([k]) => k !== KEYS));
const isRed = ([r, g, b] = []) => r > 150 && r > g + 60 && r > b + 60;

/* ---------- tests ---------- */
const TESTS = [
  ["live: selecting", "live", async (a, t) => {
    await a.perKey();
    t.ok("keys on the picture are interactive", a.caps.every((c) => a.interactive(c)));
    const sent = a.calls("set_value").length;
    await a.cap(17);
    t.same("click selects one key", a.selected, [17]);
    await a.cap(19, { ctrlKey: true });
    t.same("Ctrl+click adds a key", a.selected, [17, 19]);
    await a.cap(17, { ctrlKey: true });
    t.same("Ctrl+click again removes it", a.selected, [19]);
    await a.cap(40);
    t.same("plain click replaces the selection", a.selected, [40]);
    await a.key("Escape");
    t.same("Esc clears the selection", a.selected, []);
    await a.drag(17, 20);
    t.same("dragging selects the keys passed over", a.selected, [17, 18, 19, 20]);
    await a.key("Escape");
    t.same("Esc clears a dragged selection", a.selected, []);
    const all = a.buttons(/^(chọn\s+)?(tất cả|hết|toàn bộ|cả bàn phím)/i)[0];
    t.ok("there is a select-all button", all);
    if (all) { await a.press(all); t.same("select all selects every key", a.selected.length, COUNT); }
    await a.quiet();
    t.same("selecting never sends anything", a.calls("set_value").length - sent, 0);
  }],

  ["live: painting keys", "live", async (a, t) => {
    await a.perKey();
    t.same("per-key profile switches the effect to 46", a.kb.values[EFFECT], [46]);
    const before = a.kb.values[KEYS], sent = a.calls("set_value", KEYS).length, looks = [17, 19, 30].map((i) => a.look(i));
    await a.cap(17);
    await a.cap(19, { ctrlKey: true });
    await a.paint("Đỏ");
    const calls = a.calls("set_value", KEYS).slice(sent);
    t.ok("a preset sends keylab_keys", calls.length > 0);
    const after = calls.at(-1)?.args.data;
    t.same("the whole array is sent", after?.length, COUNT * 3);
    if (after) {
      t.same("only the selected keys change", changed(before, after), [17, 19]);
      t.ok("the selected keys become red", isRed(rgb(after, 17)) && isRed(rgb(after, 19)), show([rgb(after, 17), rgb(after, 19)]));
    }
    await a.key("Escape");
    t.ok("the picture shows the new colour on those keys only", await soon(() => a.look(17) !== looks[0] && a.look(19) !== looks[1] && a.look(30) === looks[2]));
    t.ok("unsaved after painting", a.dirty);

    await a.press(a.button(/^lưu vào bàn phím/i));
    t.ok("saving clears the unsaved state", await soon(() => !a.dirty));
    t.same("save_values is called once", a.calls("save_values").length, 1);
    t.same("the keyboard keeps the new colours", changed(before, a.kb.saved[KEYS]), [17, 19]);
  }],

  ["live: undo and redo", "live", async (a, t) => {
    await a.perKey();
    const start = a.kb.values[KEYS];
    await a.cap(17);
    await a.paint("Đỏ");
    const red = a.kb.values[KEYS];
    await a.paint("Xanh lá");
    const green = a.kb.values[KEYS];
    t.ok("two different paints reach the keyboard", !equal(start, red) && !equal(red, green));
    const go = async (re) => { await a.press(a.button(re)); await a.quiet(); };
    await go(/^hoàn tác/i);
    t.ok("undo restores the previous colour", equal(a.kb.values[KEYS], red), show(rgb(a.kb.values[KEYS], 17)));
    await go(/^hoàn tác/i);
    t.ok("a second undo restores the start", equal(a.kb.values[KEYS], start), show(rgb(a.kb.values[KEYS], 17)));
    await go(/^làm lại/i);
    t.ok("redo repeats the first paint", equal(a.kb.values[KEYS], red), show(rgb(a.kb.values[KEYS], 17)));
    await go(/^làm lại/i);
    t.ok("a second redo repeats the second paint", equal(a.kb.values[KEYS], green), show(rgb(a.kb.values[KEYS], 17)));
    await a.key("z", { ctrlKey: true, code: "KeyZ" });
    await a.quiet();
    t.ok("Ctrl+Z works after using the picture", equal(a.kb.values[KEYS], red), show(rgb(a.kb.values[KEYS], 17)));
  }],

  ["live: rejected write", "live", async (a, t) => {
    await a.perKey();
    await a.cap(17);
    await a.paint("Đỏ");
    const red = a.kb.values[KEYS];
    await a.press(a.button(/^lưu vào bàn phím/i));
    await until("saved", () => !a.dirty);
    await sleep(300); // let colour transitions finish
    const look = a.look(17);
    a.w.__failNext = { key: KEYS, message: "Lỗi thử nghiệm." };
    await a.paint("Xanh lá");
    t.ok("the write was sent and rejected", a.calls("set_value", KEYS).at(-1)?.ok === false);
    t.ok("the user is told why", /Lỗi thử nghiệm\./.test(a.text));
    t.ok("the picture goes back to the old colour", await soon(() => a.look(17) === look), `${a.look(17)} instead of ${look}`);
    t.ok("nothing is left unsaved", await soon(() => !a.dirty));
    t.ok("the keyboard still has the old colour", equal(a.kb.values[KEYS], red));
    await a.paint("Xanh lá");
    t.ok("trying again works", a.calls("set_value", KEYS).at(-1)?.ok === true && !equal(a.kb.values[KEYS], red));
  }],

  ["live: wave profile stays intact", "live", async (a, t) => {
    const wave = async () => { await a.press(a.button(/^sóng cầu vồng/i)); await a.quiet(); };
    const stored = () => {
      for (const k of Object.keys(localStorage)) {
        try { const p = JSON.parse(localStorage.getItem(k))?.profiles?.wave; if (p) return lights(p); } catch { /* not ours */ }
      }
      return null;
    };
    await wave();
    const before = lights(a.kb.values), kept = stored();
    t.ok("the wave profile is not per-key", before[EFFECT][0] !== 46);
    // Paint straight from the wave profile when the UI allows it.
    if (a.interactive(a.caps[17])) await a.cap(17);
    if (!a.swatch("Đỏ")) { await a.perKey(); await a.cap(17); }
    const sent = a.calls("set_value", KEYS).length;
    await a.paint("Đỏ");
    t.ok("the paint reaches the keyboard", a.calls("set_value", KEYS).length > sent);
    t.same("painting shows the per-key effect", a.kb.values[EFFECT], [46]);
    t.same("the stored wave profile is untouched", stored(), kept);
    await wave();
    t.same("going back to wave restores all its lights", lights(a.kb.values), before);
    await a.perKey();
    t.ok("the per-key colours are still there", isRed(rgb(a.kb.values[KEYS], 17)) && a.kb.values[EFFECT][0] === 46, show([rgb(a.kb.values[KEYS], 17), a.kb.values[EFFECT]]));
  }],

  ["vendor firmware", "vendor", async (a, t) => {
    await a.perKey();
    t.ok("keys on the picture are interactive", a.caps.every((c) => a.interactive(c)));
    t.ok("says the current firmware does not show the colours", /(firmware|phần mềm)[^.]*(không|chưa)|(không|chưa)[^.]*(firmware|phần mềm)/i.test(a.text));
    await a.cap(17);
    t.same("click selects one key", a.selected, [17]);
    const old = a.look(17);
    await a.paint("Đỏ");
    await a.key("Escape");
    t.ok("the picture shows the colour", await soon(() => a.look(17) !== a.look(18)), a.look(17));
    await sleep(300);
    const look = a.look(17), plain = a.look(18);
    t.ok("the colour is new", look !== old);
    const never = (when) => {
      t.same(`never sends keylab_keys (${when})`, a.calls("set_value", KEYS).length, 0);
      t.ok(`never asks for the per-key effect (${when})`, !a.calls("set_value", EFFECT).some((c) => c.args.data[0] === 46));
      t.ok(`not unsaved (${when})`, !a.dirty);
    };
    never("after painting");
    await a.reload();
    await a.perKey();
    t.ok("the colours survive a restart", await soon(() => a.look(17) === look && a.look(18) === plain), `${a.look(17)} instead of ${look}`);
    never("after restart");
  }],

  ["light-off time", "live", async (a, t) => {
    const list = () => a.d.querySelector('select[aria-label^="Tiết kiệm pin"]');
    const pick = (v) => { list().value = v; list().dispatchEvent(new a.w.Event("change", { bubbles: true })); };
    t.same("shows the keyboard's time", list()?.value, "30");
    pick("10");
    await a.quiet();
    t.same("sent to the keyboard", a.kb.values.keylab_idle, [10]);
    t.ok("asks to be saved", a.dirty);
    await a.press(a.button(/^sóng cầu vồng/i));
    await a.quiet();
    t.same("a light profile leaves it alone", [a.kb.values.keylab_idle, list().value], [[10], "10"]);
    const stored = JSON.parse(a.w.localStorage.getItem(Object.keys(a.w.localStorage).find((k) => k.startsWith("lights:"))));
    t.ok("not part of any profile", Object.values(stored.profiles).every((p) => !("keylab_idle" in p)));
    await a.press(a.d.getElementById("save"));
    t.ok("saved", await soon(() => equal(a.kb.saved.keylab_idle, [10])));
  }],

  ["older KeyLab firmware", "live&oldfw=1", async (a, t) => {
    t.ok("no light-off time", !a.d.querySelector('select[aria-label^="Tiết kiệm pin"]'));
    t.ok("colours per key still there", !!a.perKeyButton());
  }],

  ["other keyboard", "other", async (a, t) => {
    t.ok("keys on the picture are not interactive", !a.caps.some((c) => a.interactive(c)));
    t.ok("no per-key profile", !a.perKeyButton());
    const sent = a.calls("set_value").length;
    await a.cap(17);
    await a.drag(17, 20);
    await a.quiet();
    t.same("clicking keys selects nothing", a.selected, []);
    t.same("clicking keys sends nothing", a.calls("set_value").length - sent, 0);
    await a.press(a.button(/^sóng cầu vồng/i));
    await a.quiet();
    t.ok("ordinary profiles still work", a.calls("set_value").length > sent && a.calls("set_value").every((c) => c.ok));
    t.same("keylab_keys is never sent", a.calls("set_value", KEYS).length, 0);
  }],

  ["2.4G dongle", "dongle", async (a, t) => {
    t.ok("shows the version", await soon(() => a.d.getElementById("version").textContent === "9.8.7"));
    t.ok("says 2.4G gives no battery level", await soon(() => /2.4G không báo pin/.test(a.text), 4000));
    await a.press(a.d.getElementById("battery"));
    await sleep(3500); // past one device check
    t.ok("lists the keys that work without a cable", a.d.querySelectorAll(".fnkeys kbd").length === 12 && /Backspace/.test(a.d.querySelector(".fnkeys").textContent));
    t.ok("shows no percentage", !/\d\s*%/.test(a.text));
    t.same("sends nothing to any device", (a.w.__calls || []).map((c) => c.cmd).filter((c) => !/^(list_|app_version)/.test(c)), []);
  }],

  ["Lights over 2.4G", "air", async (a, t) => {
    t.ok("connects through the receiver", await soon(() => a.calls("connect").some((c) => c.ok && c.args.deviceId === "mock-dongle"), 4000));
    const el = (id) => a.d.getElementById(id);
    t.ok("says so", await soon(() => !el("air").hidden && /2\.4G/.test(el("subtitle").textContent)));
    t.ok("no battery level", await soon(() => /2\.4G không báo pin/.test(a.text)));
    t.same("shows every key", a.caps.length, COUNT);
    await a.press(a.button(/^sóng cầu vồng/i));
    await a.quiet();
    t.ok("profiles are sent", a.calls("set_value").length > 0 && a.calls("set_value").every((c) => c.ok));
    a.w.__air = { pending: 4, error: null };
    t.ok("shows progress", await soon(() => /còn 4 gói/.test(el("airtext").textContent)));
    a.w.__air = { pending: 0, error: "rút ra" };
    t.ok("shows a failure", await soon(() => /rút ra/.test(el("airtext").textContent)));
    a.w.__air = null;
    a.w.__slowSave = true;
    await a.press(el("save"));
    const before = a.calls("set_value").length;
    await a.press(a.button(/^xoáy cầu vồng/i));
    t.ok("profiles work during a long save", await soon(() => a.calls("set_value").length > before));
    a.w.__slowSave = false;
    t.ok("the save ends, the new profile is unsaved", await soon(() => !el("save").disabled && /Lưu/.test(el("save").textContent) && !/Đang/.test(el("save").textContent), 4000));
    await a.press(el("resend"));
    t.ok("sends again", await soon(() => a.calls("resend").length === 1));
    a.w.__cable = true;
    await sleep(3500);
    t.ok("moves to the cable", await soon(() => a.calls("connect").at(-1).args.deviceId === "mock-usb" && el("air").hidden, 5000));
    t.ok("unsaved changes come along", await soon(() => !el("save").disabled));
    await a.press(el("save"));
    t.ok("and can be saved", await soon(() => el("save").disabled && a.calls("save_values").some((c) => c.ok)));
    a.w.__cable = false;
    t.ok("cable out: back to 2.4G", await soon(() => a.calls("connect").length === 3 && a.calls("connect").at(-1).args.deviceId === "mock-dongle", 8000));
  }],

  ["effects match the firmware", "live", async (a, t) => {
    const { compare } = await import("./effects.js"), r = await compare();
    t.ok("every effect was compared", r.checked >= 220, String(r.checked));
    t.same("same picture as the C originals", r.wrong, []);
    const { ABOUT, effectId } = await import("/ui/effects.js"), def = await fetch("/def.json").then((x) => x.json());
    const find = (n) => n.flatMap((x) => [x, ...find(x.children ?? [])]), fx = find(def.menus).find((n) => n.key === EFFECT);
    t.same("the RS8's effects are all known", fx.options.filter((o) => o.value && !ABOUT[effectId(o.label)]).map((o) => o.label), []);
  }],

  ["picture plays the effect", "live", async (a, t) => {
    const el = (id) => a.d.getElementById(id), all = () => a.caps.map((_, i) => a.look(i)).join(), select = () => a.d.querySelectorAll(".card select")[1];
    const pick = async (v) => { const s = [...a.d.querySelectorAll(".card select")].find((x) => x.options.length > 20); s.value = v; s.dispatchEvent(new a.w.Event("change")); await a.quiet(); await sleep(150); };
    const moves = async () => { const x = all(); await sleep(250); return x !== all(); };
    await pick(13);
    t.ok("rainbow moves", await moves());
    t.ok("keys differ in colour", a.look(17) !== a.look(29));
    t.ok("says what it is", /cầu vồng chạy ngang/i.test(el("caption").textContent), el("caption").textContent);
    await pick(1);
    t.ok("one colour stands still", !(await moves()) && a.look(17) === a.look(29));
    await pick(41);
    await a.press(a.caps[40]);
    await sleep(120);
    t.ok("a pressed key lights up", a.look(40) !== a.look(76));
    t.ok("logo and side lights are shown", a.d.querySelectorAll(".strip").length === 2 && a.d.querySelectorAll(".strip i").length === 37);
    await pick(13);
    await a.press(el("play"));
    t.ok("can be paused", !(await moves()));
    await a.press(el("play"));
    t.ok("and goes on", await moves());
    await pick(0);
    t.ok("off is off", el("board").classList.contains("off") && !(await moves()));
  }],

  ["first write rejected", "live", async (a, t) => {
    const s = [...a.d.querySelectorAll(".card select")].find((x) => x.options.length > 20), old = s.value;
    a.w.__failNext = { key: EFFECT, message: "Lỗi thử nghiệm." };
    s.value = "20"; s.dispatchEvent(new a.w.Event("change"));
    t.ok("goes back to the keyboard's effect", await soon(() => s.value === old && a.calls("set_value").at(-1)?.ok === false));
  }],

  ["Lights over Bluetooth", "airbt", async (a, t) => {
    const el = (id) => a.d.getElementById(id), last = () => a.calls("connect").at(-1)?.args.deviceId;
    t.ok("connects over Bluetooth, not the receiver", await soon(() => last() === "bluetooth" && a.calls("connect").length === 1, 4000));
    t.ok("says so", await soon(() => !el("air").hidden && /Bluetooth/.test(el("airtext").textContent) && /qua Bluetooth/.test(el("subtitle").textContent)));
    t.ok("shows the battery", await soon(() => /64%/.test(el("batmain").textContent)));
    await a.press(a.button(/^sóng cầu vồng/i));
    await a.quiet();
    t.ok("profiles are sent", a.calls("set_value").length > 0 && a.calls("set_value").every((c) => c.ok));
    await sleep(3500);
    t.same("stays connected", a.calls("connect").length, 1);
    await a.press([...a.d.querySelectorAll("[data-page=devices]")][0]);
    t.ok("listed as connected", /Đang kết nối/.test(el("devices").textContent) && /Ngắt kết nối/.test(el("devices").textContent));
    a.w.__btOff = true;
    t.ok("Bluetooth gone: goes to the receiver", await soon(() => last() === "mock-dongle", 8000));
    a.w.__btOff = false;
    a.w.__unsaved = true;
    t.ok("Bluetooth back: returns", await soon(() => last() === "bluetooth", 8000));
    t.ok("edits from before are still unsaved", await soon(() => !el("save").disabled));
    await a.press(el("save"));
    t.ok("and can be saved", await soon(() => el("save").disabled && a.calls("save_values").at(-1)?.ok));
  }],

  ["2.4G next to another Bluetooth keyboard", "air&otherbt=1", async (a, t) => {
    t.ok("still connects", await soon(() => a.calls("connect").some((c) => c.ok), 4000));
  }],

  ["Bluetooth", "bt", async (a, t) => {
    t.ok("shows 64%", await soon(() => /(^|\D)64\s*%/.test(a.text)));
    t.same("never connects", a.calls("connect").length, 0);
    t.ok("lists the keys that work without a cable", !!a.d.querySelector(".fnkeys kbd"));
  }],
];

const only = new RegExp(new URLSearchParams(location.search).get("only") || ".", "i");
const began = performance.now();
for (const [name, scenario, run] of TESTS.filter(([n]) => only.test(n))) {
  const t = {
    ok: (what, ok, detail) => report(`${name}: ${what}`, !!ok, detail),
    same: (what, got, want) => report(`${name}: ${what}`, equal(got, want), `got ${show(got)}, want ${show(want)}`),
  };
  const app = new App(t);
  try { await app.load(scenario); await run(app, t); }
  catch (e) { t.ok("runs to the end", false, `${e.message} (at ${(e.stack || "").match(/tests\.js:\d+/g)?.slice(0, 4).join(" < ")})`); }
  try { app.checkErrors(); } catch (e) { t.ok("no console errors", false, e.message); }
}
document.getElementById("stage").replaceChildren();
localStorage.clear();
const failed = results.filter((r) => !r.ok).length;
document.getElementById("summary").textContent = `${results.length - failed} passed, ${failed} failed, ${((performance.now() - began) / 1000).toFixed(1)} s`;
window.__done = true;

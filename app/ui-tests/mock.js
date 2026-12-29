// Stand-in for the Tauri backend. /ui/index.html?s=live|vendor|dongle|air|bt|airbt|other[&zero=1]
// window.__calls: [{cmd, args, ok}]   window.__kb: keyboard state   window.__errors: console/page errors
// window.__failNext = true | "message" | { key, message }  -> the next (matching) set_value rejects
(() => {
  const query = new URLSearchParams(location.search);
  const scenario = query.get("s") || "live";
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  // ---- error capture
  const errors = (window.__errors = []);
  const nativeError = console.error;
  console.error = (...a) => { errors.push("console.error: " + a.map(String).join(" ")); nativeError.apply(console, a); };
  addEventListener("error", (e) => {
    if (/ResizeObserver loop/.test(e.message || "")) return;
    errors.push(e.message ? `error: ${e.message} (${e.filename}:${e.lineno})` : `failed to load ${e.target?.src || e.target?.href}`);
  }, true);
  addEventListener("unhandledrejection", (e) => errors.push("unhandled rejection: " + (e.reason?.stack || e.reason)));

  // ---- pointer capture for the tests' synthetic pointer (browsers refuse to capture a pointer that is not real)
  window.requestAnimationFrame = (f) => setTimeout(() => f(performance.now()), 16); // a hidden test page gets no frames
  const FAKE = 7777, P = Element.prototype;
  window.__captured = null;
  const { setPointerCapture: set, releasePointerCapture: release, hasPointerCapture: has } = P;
  P.setPointerCapture = function (id) { if (id === FAKE) window.__captured = this; else set.call(this, id); };
  P.releasePointerCapture = function (id) { if (id !== FAKE) release.call(this, id); else if (window.__captured === this) window.__captured = null; };
  P.hasPointerCapture = function (id) { return id === FAKE ? window.__captured === this : has.call(this, id); };

  // ---- fixtures
  const N = null; // LED number per matrix position, from rs8_leds.inc
  const LEDS = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31],
    [33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48],
    [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, N, 62, 32, 49],
    [63, N, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, N, 74, 75, N],
    [76, 77, 78, N, N, 79, N, N, N, 80, 81, 82, 83, 84, 85, 86],
  ];
  const LEGENDS = [ // same order as definition.keys
    ..."Esc F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 PrtSc ScrLk Pause".split(" "),
    ..."` 1 2 3 4 5 6 7 8 9 0 - = Backspace Ins Home PgUp".split(" "),
    ..."Tab Q W E R T Y U I O P [ ] \\ Del End PgDn".split(" "),
    ..."Caps A S D F G H J K L ; ' Enter".split(" "),
    ..."Shift Z X C V B N M , . / Shift ↑".split(" "),
    ..."Ctrl Win Alt Space Alt Fn Menu Ctrl ← ↓ →".split(" "),
  ];
  const EFFECT = "id_qmk_rgb_matrix_effect", KEYS = "keylab_keys", PER_KEY = 46;
  const START = {
    id_qmk_rgblight_brightness: [120], id_qmk_rgblight_effect: [3], id_qmk_rgblight_effect_speed: [2], id_qmk_rgblight_color: [128, 255],
    id_qmk_rgb_matrix_brightness: [130], [EFFECT]: [5], id_qmk_rgb_matrix_effect_speed: [128], id_qmk_rgb_matrix_color: [191, 200],
    id_qmk_audio_brightness: [160], id_qmk_audio_effect: [5], id_qmk_audio_effect_speed: [1], id_qmk_audio_color: [234, 255],
  };
  const ready = fetch("/def.json").then((r) => r.json()).then((rs8) => {
    const defs = [rs8];
    if (scenario === "other") defs.push({ ...copy(rs8), id: "1234-0001-other-tkl", name: "Other TKL", vid: 0x1234, pid: 1, builtin: false });
    return defs;
  });

  const wired = { live: [0x36b0, 0x3005, "RS 8"], vendor: [0x36b0, 0x3005, "RS 8"], other: [0x1234, 1, "Other TKL"] }[scenario];
  const dongle = /^(dongle|air$)/.test(scenario);
  const usb = (defs) =>
    wired ? [{ id: "mock-usb", vid: wired[0], pid: wired[1], product: wired[2], definitionId: defs.find((d) => d.vid === wired[0] && d.pid === wired[1]).id }]
    : dongle ? [{ id: "mock-dongle", vid: 0x36b0, pid: 0x3002, product: "RS 8 2.4G", wireless: true, definitionId: scenario === "air" ? defs[0].id : null }, ...(window.__cable ? [{ id: "mock-usb", vid: 0x36b0, pid: 0x3005, product: "RS 8", definitionId: defs[0].id }] : [])]
    : /bt$/.test(scenario) && !window.__btOff ? [
        { id: "mock-dongle", vid: 0x36b0, pid: 0x3002, product: "RS 8 2.4G", wireless: true, bluetooth: false, definitionId: scenario === "airbt" ? defs[0].id : null },
        { id: "bluetooth", vid: 0x36b0, pid: 0x3005, product: "RS 8-1", wireless: true, bluetooth: true, definitionId: scenario === "airbt" ? defs[0].id : null }]
    : scenario === "airbt" ? [{ id: "mock-dongle", vid: 0x36b0, pid: 0x3002, product: "RS 8 2.4G", wireless: true, bluetooth: false, definitionId: defs[0].id }]
    : [];

  // values: what the keyboard shows now; saved: what survives unplugging
  const kb = (window.__kb = { connected: false, demo: false, live: false, values: {}, saved: {}, battery: { percent: 57, power: 0 } });
  let session = null;

  function open(defs, device, definitionId, demo) {
    session = null; kb.connected = false;
    const definition = copy(defs.find((d) => d.id === definitionId));
    if (!definition) throw "Không tìm thấy file JSON này trong app.";
    const isRs8 = definition.vid === 0x36b0 && definition.pid === 0x3005;
    const live = isRs8 && (demo || scenario === "live" || scenario.startsWith("air"));
    const values = copy(START);
    if (live) {
      values[KEYS] = definition.keys.flatMap((_, i) => (demo || query.has("zero") ? [0, 0, 0] : [10 + i, 40, 200 - i]));
      (function walk(nodes) {
        for (const n of nodes) n.kind === "group" ? walk(n.children) : n.key === EFFECT && n.options.push({ label: "Từng phím", value: PER_KEY });
      })(definition.menus);
      if (!query.has("oldfw")) {
        values.keylab_idle = [30];
        definition.menus.push({ kind: "group", label: "Tiết kiệm pin", children: [{ kind: "dropdown", label: "Tắt đèn khi không gõ", key: "keylab_idle",
          options: [[10, "10 giây"], [15, "15 giây"], [20, "20 giây"], [30, "30 giây"], [60, "1 phút"], [120, "2 phút"], [0, "Không tự tắt"]].map(([value, label]) => ({ value, label })) }] });
      }
    }
    Object.assign(kb, { connected: true, demo, live, values, saved: copy(values) });
    session = { demo, device: { ...device, definitionId }, definition, protocol: 12, legends: LEGENDS, values: copy(values), unavailable: [], unsaved: device.wireless && window.__unsaved ? [EFFECT] : [],
      keyLeds: isRs8 ? definition.keys.map((k) => LEDS[k.row][k.col]) : [] };
    return session;
  }
  const need = () => { if (!session) throw "Chưa kết nối bàn phím."; };
  const string = (args, name) => { if (typeof args[name] !== "string") throw `invalid args \`${name}\``; return args[name]; };

  const commands = {
    list_devices: (_, defs) => usb(defs),
    list_definitions: (_, defs) => defs.map(({ id, name, vid, pid, builtin }) => ({ id, name, vid, pid, builtin })),
    import_definitions: () => ({ added: [], errors: [] }),
    remove_definition(args, defs) {
      const i = defs.findIndex((d) => d.id === string(args, "id"));
      if (i < 0) throw "Không tìm thấy file JSON này trong app.";
      if (defs[i].builtin) throw "Không thể xoá bàn phím có sẵn.";
      defs.splice(i, 1);
      return null;
    },
    connect(args, defs) {
      const device = usb(defs).find((d) => d.id === string(args, "deviceId"));
      if (!device) throw "Bàn phím đã bị rút ra.";
      if (!wired && !scenario.startsWith("air")) throw "Thiết bị trả lời không đúng giao thức VIA.";
      if (device.wireless) device.pid = 0x3005;
      return open(defs, device, string(args, "definitionId"), false);
    },
    connect_demo(args, defs) {
      const id = string(args, "definitionId"), d = defs.find((x) => x.id === id);
      return open(defs, { id: "demo", vid: d?.vid, pid: d?.pid, product: d?.name }, id, true);
    },
    disconnect: () => { session = null; kb.connected = false; return null; },
    set_value(args) {
      need();
      const key = string(args, "key"), { data } = args;
      if (!Array.isArray(data) || !data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) throw "invalid args `data`: expected u8[]";
      const f = window.__failNext;
      if (f && (!f.key || f.key === key)) {
        window.__failNext = null;
        throw typeof f === "string" ? f : f.message || "Bàn phím không trả lời.";
      }
      if (!(key in kb.values)) throw "Điều khiển này không có trong file JSON.";
      if (data.length !== kb.values[key].length) throw "Giá trị không hợp lệ.";
      kb.values[key] = copy(data);
      return null;
    },
    save_values: async () => { need(); while (window.__slowSave) await tick(); kb.saved = copy(kb.values); return null; },
    get_battery() {
      need();
      if (kb.demo) return { status: "ok", percent: 76, charging: false, source: "Mô phỏng" };
      if (session.device.wireless) return { status: "unsupported", percent: null, charging: null, source: "2.4G" };
      if (kb.live) return { status: "ok", percent: kb.battery.percent, charging: kb.battery.power === 1, source: "Cáp USB" };
      return { status: "unsupported", percent: null, charging: null, source: "Cáp USB: không có phản hồi" };
    },
    app_version: () => "9.8.7",
    link_status: () => (session?.device.wireless ? window.__air ?? { pending: 0, error: null } : null),
    resend: () => { need(); return null; },
    list_bluetooth: () => (/bt$/.test(scenario) && !window.__btOff ? [{ name: "RS 8-1", percent: 64 }] : query.has("otherbt") ? [{ name: "K380", percent: 50 }] : []),
  };

  // A message round trip is asynchronous like the real thing, and is not slowed down in a background tab.
  const tick = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
  window.__calls = [];
  window.__TAURI__ = { core: { async invoke(cmd, args = {}) {
    const call = { cmd, args: copy(args), ok: null };
    window.__calls.push(call);
    try {
      const defs = await ready;
      await tick();
      if (!commands[cmd]) throw `Command ${cmd} not found`;
      const out = copy(await commands[cmd](call.args, defs));
      call.ok = true;
      return out;
    } catch (e) { call.ok = false; call.error = String(e); throw e; }
  } } };
})();

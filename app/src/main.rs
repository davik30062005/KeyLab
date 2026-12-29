#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod battery;
mod definition;
mod link;
mod via;

use battery::Battery;
use definition::{Body, Choice, Control, Definition, Node};
use hidapi::HidApi;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use link::{Air, Sender, State as Known};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Manager, State};
use via::{Fake, Hid, Rgb, Via};

const RS8: &str = include_str!("../data/rs8.json");
const RS8_ID: (u16, u16) = (0x36B0, 0x3005);

/// LED under each matrix position of the RS8, from the RS8 V2 firmware (0002); 255 = none.
const RS8_LEDS: [[u8; 16]; 6] = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31],
    [33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48],
    [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 255, 62, 32, 49],
    [63, 255, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 255, 74, 75, 255],
    [76, 77, 78, 255, 255, 79, 255, 255, 255, 80, 81, 82, 83, 84, 85, 86],
];

/// Pseudo control holding r,g,b for every key of the definition.
const KEY_COLORS: &str = "keylab_keys";
/// Seconds without a key press before the lights go off; the firmware applies it to 2.4G and Bluetooth only.
const IDLE: &str = "keylab_idle";
const BACKLIGHT_EFFECT: &str = "id_qmk_rgb_matrix_effect";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    vid: u16,
    pid: u16,
    product: String,
    definition_id: Option<String>,
    /// The 2.4G receiver or Bluetooth: lights can be sent, nothing can be read.
    wireless: bool,
    bluetooth: bool,
}

#[derive(Serialize)]
struct Summary { id: String, name: String, vid: u16, pid: u16, builtin: bool }

#[derive(Serialize)]
struct ImportError { file: String, message: String }

#[derive(Serialize)]
struct Imported { added: Vec<String>, errors: Vec<ImportError> }

#[derive(Serialize)]
struct Session {
    demo: bool,
    device: Device,
    definition: Definition,
    protocol: u16,
    legends: Vec<String>,
    values: BTreeMap<String, Vec<u8>>,
    unavailable: Vec<String>,
    #[serde(rename = "keyLeds")]
    key_leds: Vec<Option<u8>>,
    /// Keys with edits from an earlier session that were never saved on the keyboard.
    unsaved: Vec<String>,
}

struct Active {
    via: Via,
    demo: bool,
    vid: u16,
    pid: u16,
    controls: HashMap<String, Control>,
    /// Channels changed since the last save.
    touched: BTreeSet<u8>,
    /// Only when the firmware has the KeyLab channel.
    pixels: Option<Pixels>,
    /// What the keyboard has, kept for use without a cable. `None` when its firmware cannot listen without one.
    state: Option<Known>,
    state_changed: bool,
    /// Set when changes go through the 2.4G receiver.
    air: Option<Sender>,
    bluetooth: bool,
}

struct Pixels {
    /// LED of each key, in definition order.
    leds: Vec<Option<u8>>,
    /// Colours the keyboard has now.
    sent: BTreeMap<u8, Rgb>,
}

impl Active {
    fn set(&mut self, key: &str, data: &[u8]) -> Result<(), String> {
        if key == KEY_COLORS {
            return self.set_key_colors(data);
        }
        let c = self.controls.get(key).ok_or("Điều khiển này không có trong file JSON.")?;
        if data.len() != c.len {
            return Err("Giá trị không hợp lệ.".into());
        }
        self.via.set_value(&c.path, data)?;
        self.touched.insert(c.path[0]);
        let path = c.path.clone();
        self.know(&path, data);
        Ok(())
    }

    /// Carries on from an earlier session without a cable.
    fn resume(&mut self, before: &Known) {
        self.touched = before.touched.clone();
        if let Some(s) = &mut self.state { s.receiver = before.receiver && !self.bluetooth }
        // Bluetooth proves that the keyboard is there. The receiver may have been talking to nobody.
        if before.unsent || (self.bluetooth && before.receiver) { self.resend() }
    }

    /// Everything again without a cable. Unsaved edits stay unsaved; what counts as saved is saved again.
    fn resend(&self) {
        let (Some(air), Some(s)) = (&self.air, &self.state) else { return };
        let mut values: Vec<_> = s.values.iter().map(|(path, v)| {
            let raw = if *path == [3, 1] { as_written(self.vid, self.pid, "id_qmk_rgb_matrix_brightness", v.clone()) } else { v.clone() };
            (path.clone(), raw)
        }).collect();
        values.push((vec![via::KEYLAB, 3], vec![s.idle]));
        air.resend(values, &s.pixels[..87], link::LIGHTS.into_iter().filter(|ch| !self.touched.contains(ch)).collect());
    }

    fn know(&mut self, path: &[u8], data: &[u8]) {
        let Some(s) = &mut self.state else { return };
        let data = as_reported(path, data);
        match s.values.iter_mut().find(|v| v.0 == path) {
            _ if path == [via::KEYLAB, 3] => s.idle = data[0],
            Some(v) => v.1 = data,
            None => s.values.push((path.into(), data)),
        }
        self.state_changed = true;
    }

    fn set_key_colors(&mut self, data: &[u8]) -> Result<(), String> {
        let p = self.pixels.as_mut().ok_or("Firmware hiện tại của bàn phím chưa hỗ trợ màu từng phím.")?;
        if data.len() != p.leds.len() * 3 {
            return Err("Giá trị không hợp lệ.".into());
        }
        let mut want: BTreeMap<u8, Rgb> =
            p.leds.iter().zip(data.chunks(3)).filter_map(|(led, c)| Some(((*led)?, [c[0], c[1], c[2]]))).collect();
        want.retain(|led, c| p.sent.get(led) != Some(c));
        for (first, count) in runs(want.keys().copied()) {
            let colors: Vec<Rgb> = want.range(first..).take(count).map(|(_, c)| *c).collect();
            self.via.set_pixels(first, &colors)?;
            self.touched.insert(via::KEYLAB);
            if let Some(s) = &mut self.state {
                s.pixels[first as usize..][..count].copy_from_slice(&colors);
                self.state_changed = true;
            }
            p.sent.extend((first..).zip(colors));
        }
        Ok(())
    }
}

/// Groups ascending LED numbers into (first, count) that fit one report each.
fn runs(leds: impl Iterator<Item = u8>) -> Vec<(u8, usize)> {
    let mut out: Vec<(u8, usize)> = vec![];
    for led in leds {
        match out.last_mut() {
            Some((first, n)) if *n < via::MAX_PIXELS && *first as usize + *n == led as usize => *n += 1,
            _ => out.push((led, 1)),
        }
    }
    out
}

#[derive(Default)]
struct App { active: Mutex<Option<Active>> }

fn lock(m: &Mutex<Option<Active>>) -> MutexGuard<'_, Option<Active>> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ---- storage -------------------------------------------------------------

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("definitions");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Không tạo được thư mục dữ liệu: {e}"))?;
    Ok(dir)
}

fn choices_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.with_file_name("choices.json"))
}

/// The RS8 as last seen, for the 2.4G receiver.
fn known_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.with_file_name("rs8-state.json"))
}

fn known(app: &AppHandle) -> Option<Known> {
    let s: Known = serde_json::from_slice(&std::fs::read(known_file(app).ok()?).ok()?).ok()?;
    s.usable().then_some(s)
}

fn keep(app: &AppHandle, a: &mut Active) {
    let unsent = a.air.as_ref().map(Sender::status).is_some_and(|s| s.pending > 0 || s.error.is_some());
    let receiver = !a.bluetooth && a.air.as_ref().is_some_and(Sender::used);
    if let Some(s) = a.state.as_mut().filter(|s| s.unsent != unsent || s.touched != a.touched || (receiver && !s.receiver)) {
        s.unsent = unsent;
        s.touched = a.touched.clone();
        s.receiver |= receiver;
        a.state_changed = true;
    }
    if !a.state_changed || a.demo { return }
    if let (Some(s), Ok(file)) = (&a.state, known_file(app)) {
        if serde_json::to_vec(s).is_ok_and(|b| std::fs::write(file, b).is_ok()) {
            a.state_changed = false;
        }
    }
}

fn choices(app: &AppHandle) -> HashMap<String, String> {
    choices_file(app).ok()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn definitions(app: &AppHandle) -> Result<Vec<Definition>, String> {
    let mut all = vec![definition::parse(RS8, true)?];
    let files = std::fs::read_dir(data_dir(app)?).map_err(|e| e.to_string())?;
    for f in files.flatten() {
        if let Some(d) = std::fs::read_to_string(f.path()).ok().and_then(|t| definition::parse(&t, false).ok()) {
            if all.iter().all(|x| x.id != d.id) {
                all.push(d);
            }
        }
    }
    all[1..].sort_by_key(|d| d.name.to_lowercase());
    Ok(all)
}

fn find_definition(app: &AppHandle, id: &str) -> Result<Definition, String> {
    definitions(app)?.into_iter().find(|d| d.id == id).ok_or_else(|| "Không tìm thấy file JSON này trong app.".into())
}

// ---- helpers -------------------------------------------------------------

fn menu_controls(def: &Definition) -> HashMap<String, Control> {
    def.controls().into_iter().map(|c| (c.key.clone(), c)).collect()
}

fn add_effect(nodes: &mut [Node], value: u8) {
    for n in nodes {
        match &mut n.body {
            Body::Group { children } => add_effect(children, value),
            Body::Dropdown { key, options, .. } if key == BACKLIGHT_EFFECT => options.push(Choice { label: "Từng phím".into(), value }),
            _ => {}
        }
    }
}

fn idle_menu(path: Vec<u8>) -> Node {
    let options = [(10, "10 giây"), (15, "15 giây"), (20, "20 giây"), (30, "30 giây"), (60, "1 phút"), (120, "2 phút"), (0, "Không tự tắt")]
        .map(|(value, label)| Choice { label: label.into(), value })
        .into();
    let list = Node { label: "Tắt đèn khi không gõ".into(), show_if: None, body: Body::Dropdown { key: IDLE.into(), path, options } };
    Node { label: "Tiết kiệm pin".into(), show_if: None, body: Body::Group { children: vec![list] } }
}

/// Device id of the RS8 over Bluetooth.
const BLUETOOTH: &str = "bluetooth";

fn device_id(path: &str) -> String { path.to_string() }

fn scan(app: &AppHandle) -> Result<(HidApi, Vec<Device>), String> {
    let api = HidApi::new().map_err(|e| format!("Không đọc được danh sách thiết bị: {e}"))?;
    let defs = definitions(app)?;
    let picks = choices(app);
    let rs8 = known(app).map(|_| defs[0].id.clone());
    let list = api.device_list()
        .filter(|d| d.usage_page() == via::USAGE_PAGE && d.usage() == via::USAGE)
        .map(|d| {
            let (vid, pid) = (d.vendor_id(), d.product_id());
            let picked = picks.get(&format!("{vid:04x}:{pid:04x}")).filter(|id| defs.iter().any(|x| &x.id == *id)).cloned();
            let wireless = (vid, pid) == link::DONGLE;
            if wireless {
                let product = d.product_string().unwrap_or("").trim().to_string();
                return Device { id: device_id(&d.path().to_string_lossy()), vid, pid, product, definition_id: rs8.clone(), wireless, bluetooth: false };
            }
            Device {
                id: device_id(&d.path().to_string_lossy()),
                vid, pid,
                product: d.product_string().unwrap_or("").trim().to_string(),
                definition_id: picked.or_else(|| defs.iter().find(|x| x.vid == vid && x.pid == pid).map(|x| x.id.clone())),
                wireless,
                bluetooth: false,
            }
        })
        .chain(battery::wireless().into_iter().filter(battery::Wireless::is_rs8).take(1).map(|k| Device {
            id: BLUETOOTH.into(), vid: RS8_ID.0, pid: RS8_ID.1, product: k.name, definition_id: rs8.clone(), wireless: true, bluetooth: true,
        }))
        .collect();
    Ok((api, list))
}

/// The RS8 accepts backlight brightness as 0..160 but reports it scaled to 0..255
/// (measured on the real keyboard); convert back to the scale it accepts.
fn as_written(vid: u16, pid: u16, key: &str, mut v: Vec<u8>) -> Vec<u8> {
    if ((vid, pid), key) == (RS8_ID, "id_qmk_rgb_matrix_brightness") {
        v[0] = (v[0] as u32 * 160).div_ceil(255) as u8;
    }
    v
}

/// The other way round, rounded down as the keyboard does.
fn as_reported(path: &[u8], data: &[u8]) -> Vec<u8> {
    if path == [3, 1] { vec![(data[0].min(160) as u32 * 255 / 160) as u8] } else { data.to_vec() }
}

fn start(mut via: Via, device: Device, mut def: Definition, demo: bool) -> Result<(Active, Session), String> {
    let protocol = via.protocol()?;
    if !(1..=255).contains(&protocol) {
        return Err("Thiết bị trả lời không đúng giao thức VIA.".into());
    }
    // A keyboard that will not list its keymap still works; the picture just has no legends.
    let map = via.base_layer(def.rows as usize, def.cols as usize).unwrap_or_default();
    let legends = def.keys.iter()
        .map(|k| map.get(k.row as usize * def.cols as usize + k.col as usize).map(|c| via::legend(*c)).unwrap_or_default())
        .collect();
    let mut controls = menu_controls(&def);
    let (mut values, mut unavailable) = (BTreeMap::new(), vec![]);
    for (key, c) in &controls {
        // Custom values exist from protocol 11; the same opcodes meant something else before it.
        if protocol < 11 {
            unavailable.push(key.clone());
            continue;
        }
        match via.get_value(&c.path, c.len) {
            Ok(v) => { values.insert(key.clone(), as_written(device.vid, device.pid, key, v)); }
            Err(via::Error::Unsupported) => unavailable.push(key.clone()),
            Err(e) => return Err(e.into()),
        }
    }
    unavailable.sort();
    let is_rs8 = (device.vid, device.pid) == RS8_ID;
    let key_leds: Vec<Option<u8>> = if is_rs8 {
        def.keys.iter().map(|k| RS8_LEDS.get(k.row as usize)?.get(k.col as usize).copied().filter(|l| *l != 255)).collect()
    } else {
        vec![]
    };
    let info = if is_rs8 && protocol >= 11 { via.info()? } else { None };
    let (mut pixels, mut state) = (None, None);
    if let Some(info) = info {
        let used: BTreeSet<u8> = key_leds.iter().flatten().copied().collect();
        let mut sent = BTreeMap::new();
        for (first, count) in runs(used.into_iter()) {
            sent.extend((first..).zip(via.get_pixels(first, count)?));
        }
        values.insert(KEY_COLORS.into(), key_leds.iter().flat_map(|l| l.map_or([0; 3], |l| sent[&l])).collect());
        add_effect(&mut def.menus, info.effect);
        let path = vec![via::KEYLAB, 3];
        match via.get_value(&path, 1) {
            Ok(v) => {
                values.insert(IDLE.into(), v);
                controls.insert(IDLE.into(), Control { key: IDLE.into(), path: path.clone(), len: 1 });
                def.menus.push(idle_menu(path));
            }
            Err(via::Error::Unsupported) => {} // KeyLab firmware from before this setting
            Err(e) => return Err(e.into()),
        }
        if info.version >= link::MIN_VERSION {
            let mut leds = vec![[0; 3]; 124];
            for (led, c) in &sent { leds[*led as usize] = *c; }
            state = Some(Known {
                values: controls.iter().filter(|(k, _)| *k != IDLE).filter_map(|(k, c)| Some((c.path.clone(), as_reported(&c.path, values.get(k)?)))).collect(),
                keymap: map.iter().flat_map(|c| c.to_be_bytes()).collect(),
                pixels: leds,
                idle: values.get(IDLE).map_or(30, |v| v[0]),
                unsent: false,
                receiver: false,
                touched: BTreeSet::new(),
            });
        }
        pixels = Some(Pixels { leds: key_leds.clone(), sent });
    }
    let active = Active { via, demo, vid: device.vid, pid: device.pid, controls, touched: BTreeSet::new(), pixels, state_changed: state.is_some(), state, air: None, bluetooth: false };
    Ok((active, Session { demo, device, definition: def, protocol, legends, values, unavailable, key_leds, unsaved: vec![] }))
}

fn fake(def: &Definition) -> Result<Fake, String> {
    let mut f = Fake::default();
    for (key, c) in menu_controls(def) {
        let v = match c.len {
            2 => vec![32, 230],
            _ if key.contains("effect") && !key.contains("speed") => vec![1],
            _ if key.contains("speed") => vec![2],
            _ => vec![120],
        };
        f.values.insert(c.path, v);
    }
    if (def.vid, def.pid) == RS8_ID {
        f.pixels = Some(vec![[0; 3]; 124]);
        f.idle = Some(30);
    }
    Ok(f)
}

// ---- commands ("async" = off the UI thread, because HID calls block) ------

#[tauri::command(async)]
fn list_devices(app: AppHandle, state: State<'_, App>) -> Result<Vec<Device>, String> {
    if let Some(a) = lock(&state.active).as_mut() {
        keep(&app, a); // called every few seconds
    }
    Ok(scan(&app)?.1)
}

#[tauri::command(async)]
fn list_definitions(app: AppHandle) -> Result<Vec<Summary>, String> {
    Ok(definitions(&app)?.into_iter().map(|d| Summary { id: d.id, name: d.name, vid: d.vid, pid: d.pid, builtin: d.builtin }).collect())
}

#[tauri::command(async)]
fn import_definitions(app: AppHandle) -> Result<Imported, String> {
    let files = rfd::FileDialog::new().set_title("Chọn file JSON VIA").add_filter("VIA JSON", &["json"]).pick_files().unwrap_or_default();
    let dir = data_dir(&app)?;
    let mut out = Imported { added: vec![], errors: vec![] };
    for f in files {
        let done = std::fs::read_to_string(&f).map_err(|e| format!("Không đọc được file: {e}")).and_then(|text| {
            let d = definition::parse(&text, false)?;
            if d.id == definition::parse(RS8, true)?.id {
                return Err("Bàn phím này đã có sẵn trong app.".into());
            }
            std::fs::write(dir.join(format!("{}.json", d.id)), text).map_err(|e| format!("Không lưu được: {e}"))?;
            Ok(d.name)
        });
        match done {
            Ok(name) => out.added.push(name),
            Err(message) => out.errors.push(ImportError { file: f.file_name().unwrap_or_default().to_string_lossy().into(), message }),
        }
    }
    Ok(out)
}

#[tauri::command(async)]
fn remove_definition(app: AppHandle, id: String) -> Result<(), String> {
    let d = find_definition(&app, &id)?; // also proves `id` is a known, safe file name
    if d.builtin {
        return Err("Không thể xoá bàn phím có sẵn.".into());
    }
    std::fs::remove_file(data_dir(&app)?.join(format!("{}.json", d.id))).map_err(|e| format!("Không xoá được: {e}"))
}

#[tauri::command(async)]
fn connect(app: AppHandle, state: State<'_, App>, device_id: String, definition_id: String) -> Result<Session, String> {
    let mut slot = lock(&state.active);
    if let Some(a) = slot.as_mut() { keep(&app, a) }
    *slot = None; // close the old handle first
    let def = find_definition(&app, &definition_id)?;
    let (api, devices) = scan(&app)?;
    let mut device = devices.into_iter().find(|d| d.id == device_id).ok_or("Bàn phím đã bị rút ra.")?;
    device.definition_id = Some(definition_id.clone());
    if device.wireless {
        let state = known(&app).ok_or("Hãy cắm cáp USB một lần để KeyLab đọc đèn của bàn phím, sau đó mới chỉnh được khi không dây.")?;
        let path = if device.bluetooth {
            let k = battery::wireless().into_iter().find(battery::Wireless::is_rs8).ok_or("Bàn phím đã ngắt Bluetooth.")?;
            k.path
        } else {
            let keys = api.device_list()
                .find(|d| (d.vendor_id(), d.product_id()) == link::DONGLE && d.interface_number() == 0 && (d.usage_page(), d.usage()) == (1, 6))
                .ok_or("Không tìm thấy phần bàn phím của đầu thu 2.4G.")?;
            keys.path().to_string_lossy().into_owned()
        };
        let (air, sender) = Air::open(&state, &path)?;
        let bluetooth = device.bluetooth;
        let keyboard = Device { vid: RS8_ID.0, pid: RS8_ID.1, ..device };
        let (mut active, mut session) = start(Via::new(Box::new(air)), keyboard, def, false)?;
        active.air = Some(sender);
        active.bluetooth = bluetooth;
        active.resume(&state);
        session.unsaved = active.controls.iter().filter(|(_, c)| state.touched.contains(&c.path[0])).map(|(k, _)| k.clone()).collect();
        if state.touched.contains(&via::KEYLAB) { session.unsaved.push(KEY_COLORS.into()) }
        *slot = Some(active);
        return Ok(session);
    }
    let key = format!("{:04x}:{:04x}", device.vid, device.pid);
    let (active, session) = start(Via::new(Box::new(Hid::open(&api, &device_id)?)), device, def, false)?;
    if (active.vid, active.pid) == RS8_ID && active.state.is_none() {
        let _ = std::fs::remove_file(known_file(&app)?); // other firmware now, which does not listen to the receiver
    }
    let mut picks = choices(&app);
    if picks.insert(key, definition_id.clone()) != Some(definition_id) {
        let _ = std::fs::write(choices_file(&app)?, serde_json::to_vec_pretty(&picks).unwrap_or_default());
    }
    *slot = Some(active);
    Ok(session)
}

#[tauri::command(async)]
fn connect_demo(app: AppHandle, state: State<'_, App>, definition_id: String) -> Result<Session, String> {
    let def = find_definition(&app, &definition_id)?;
    let device = Device { id: "demo".into(), vid: def.vid, pid: def.pid, product: def.name.clone(), definition_id: Some(definition_id), wireless: false, bluetooth: false };
    let (active, session) = start(Via::new(Box::new(fake(&def)?)), device, def, true)?;
    *lock(&state.active) = Some(active);
    Ok(session)
}

#[tauri::command(async)]
fn disconnect(app: AppHandle, state: State<'_, App>) {
    let mut slot = lock(&state.active);
    if let Some(a) = slot.as_mut() { keep(&app, a) }
    *slot = None;
}

const NOT_CONNECTED: &str = "Chưa kết nối bàn phím.";

#[tauri::command(async)]
fn set_value(state: State<'_, App>, key: String, data: Vec<u8>) -> Result<(), String> {
    let mut slot = lock(&state.active);
    slot.as_mut().ok_or(NOT_CONNECTED)?.set(&key, &data)
}

#[tauri::command(async)]
fn save_values(app: AppHandle, state: State<'_, App>) -> Result<(), String> {
    let mut slot = lock(&state.active);
    let a = slot.as_mut().ok_or(NOT_CONNECTED)?;
    let asked = a.touched.clone();
    while let Some(&ch) = a.touched.iter().next() {
        a.via.save(ch)?;
        a.touched.remove(&ch);
    }
    keep(&app, a);
    let air = a.air.clone();
    drop(slot); // sending takes a while; the lights stay usable meanwhile
    let done = air.map_or(Ok(()), |s| s.finish());
    if done.is_err() {
        if let Some(a) = lock(&state.active).as_mut().filter(|a| a.air.is_some()) {
            a.touched.extend(asked); // the next save sends the command again
        }
    }
    done
}

/// Frames still to be sent without a cable; `None` with one.
#[tauri::command(async)]
fn link_status(state: State<'_, App>) -> Option<link::Status> {
    lock(&state.active).as_ref()?.air.as_ref().map(Sender::status)
}

#[tauri::command(async)]
fn resend(state: State<'_, App>) -> Result<(), String> {
    lock(&state.active).as_ref().ok_or(NOT_CONNECTED)?.resend();
    Ok(())
}

#[tauri::command(async)]
fn get_battery(state: State<'_, App>) -> Result<Battery, String> {
    // Held while reading: battery and lighting share one HID channel.
    let mut slot = lock(&state.active);
    let a = slot.as_mut().ok_or(NOT_CONNECTED)?;
    if a.demo {
        return Ok(Battery { status: "ok".into(), percent: Some(76), charging: Some(false), source: "Mô phỏng".into() });
    }
    if a.air.is_some() {
        return Ok(Battery { status: "unsupported".into(), percent: None, charging: None, source: "2.4G".into() });
    }
    if a.pixels.is_some() {
        return Ok(match a.via.info() {
            Ok(Some(i)) => battery::from_keylab(i.battery, i.power),
            _ => battery::keylab_error(),
        });
    }
    Ok(battery::read(a.vid, a.pid))
}

#[tauri::command(async)]
fn list_bluetooth() -> Vec<battery::Wireless> { battery::wireless() }

#[tauri::command]
fn app_version() -> &'static str { env!("CARGO_PKG_VERSION") }

fn main() {
    tauri::Builder::default()
        .manage(App::default())
        .invoke_handler(tauri::generate_handler![
            list_devices, list_definitions, import_definitions, remove_definition,
            connect, connect_demo, disconnect, set_value, save_values, get_battery, link_status, resend,
            list_bluetooth, app_version
        ])
        .build(tauri::generate_context!())
        .expect("Không khởi động được KeyLab")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(mut a) = lock(&app.state::<App>().active).take() {
                    keep(app, &mut a);
                    let air = a.air.is_some();
                    drop(a);
                    if air { std::thread::sleep(std::time::Duration::from_millis(400)) } // the lock lights are put right
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rs8_brightness_matches_measurements() {
        // (written, read back) pairs measured on an RS8
        for (set, got) in [(0, 0), (1, 1), (15, 23), (40, 63), (80, 127), (120, 191), (159, 253), (160, 255)] {
            assert_eq!(as_written(0x36B0, 0x3005, "id_qmk_rgb_matrix_brightness", vec![got]), vec![set]);
        }
        assert_eq!(as_written(0x36B0, 0x3005, "id_qmk_rgblight_brightness", vec![80]), vec![80]);
    }

    type Log = std::sync::Arc<Mutex<Vec<via::Report>>>;

    /// Records every report it is sent; fails once `left` colour writes were accepted.
    struct Spy { fake: Fake, log: Log, left: usize }
    impl via::Transport for Spy {
        fn send(&mut self, q: &via::Report) -> Result<(), via::Error> {
            if q[..3] == [7, 0x10, 2] {
                self.left = self.left.checked_sub(1).ok_or(via::Error::Io("mất kết nối".into()))?;
            }
            self.log.lock().unwrap().push(*q);
            self.fake.send(q)
        }
        fn recv(&mut self, ms: i32) -> Result<Option<via::Report>, via::Error> { self.fake.recv(ms) }
    }

    fn session(id: (u16, u16), live: bool, left: usize) -> (Active, Session, Log) {
        let def = definition::parse(RS8, true).unwrap();
        let device = Device { id: "demo".into(), vid: id.0, pid: id.1, product: String::new(), definition_id: None, wireless: false, bluetooth: false };
        let mut fake = fake(&def).unwrap();
        if !live {
            fake.pixels = None;
        }
        let log = Log::default();
        let (a, s) = start(Via::new(Box::new(Spy { fake, log: log.clone(), left })), device, def, true).unwrap();
        (a, s, log)
    }

    fn effects(nodes: &[Node]) -> Vec<Choice> {
        nodes.iter().flat_map(|n| match &n.body {
            Body::Group { children } => effects(children),
            Body::Dropdown { key, options, .. } if key == BACKLIGHT_EFFECT => options.clone(),
            _ => vec![],
        }).collect()
    }

    /// Takes the reports sent on channel 0x10 so far.
    fn keylab_reports(log: &Log) -> Vec<via::Report> {
        log.lock().unwrap().drain(..).filter(|r| (7..=9).contains(&r[0]) && r[1] == 0x10).collect()
    }

    /// `rgb(led)` for each key.
    fn paint(s: &Session, rgb: impl Fn(u8) -> Rgb) -> Vec<u8> {
        s.key_leds.iter().flat_map(|l| rgb(l.unwrap())).collect()
    }

    fn report(first: u8, colors: &[Rgb]) -> via::Report {
        let mut r = [0; 32];
        r[..5].copy_from_slice(&[7, 0x10, 2, first, colors.len() as u8]);
        r[5..5 + colors.len() * 3].copy_from_slice(&colors.concat());
        r
    }

    #[test]
    fn demo_rs8_is_live() {
        let (_, s, _) = session(RS8_ID, true, 0);
        assert_eq!((s.values.len(), s.unavailable.len()), (14, 0));
        assert_eq!(s.values[KEY_COLORS], vec![0; 87 * 3]);
        assert_eq!(s.key_leds.iter().flatten().count(), 87);
        let options = effects(&s.definition.menus);
        assert_eq!(options.last(), Some(&Choice { label: "Từng phím".into(), value: 46 }));
        for (value, label) in [(15, "rainbow_moving_chevron"), (16, "cycle_out_in"), (17, "cycle_out_in_dual"), (43, "starlight_dual_sat"), (44, "starlight_dual_hue")] {
            assert_eq!(options.iter().find(|o| o.value == value).unwrap().label, label);
        }
        assert!(serde_json::to_value(&s).unwrap()["keyLeds"].is_array());
    }

    #[test]
    fn idle_time_is_set_and_saved() {
        let (mut a, s, log) = session(RS8_ID, true, 99);
        assert_eq!(s.values[IDLE], vec![30]);
        assert_eq!(s.definition.menus.last().unwrap().label, "Tiết kiệm pin");
        keylab_reports(&log);
        a.set(IDLE, &[10]).unwrap();
        assert_eq!(keylab_reports(&log)[0][..4], [7, 0x10, 3, 10]);
        assert_eq!(a.via.get_value(&[0x10, 3], 1), Ok(vec![10]));
        assert!(a.touched.contains(&0x10));
    }

    #[test]
    fn older_keylab_firmware_has_no_idle_time() {
        let def = definition::parse(RS8, true).unwrap();
        let device = Device { id: "demo".into(), vid: RS8_ID.0, pid: RS8_ID.1, product: String::new(), definition_id: None, wireless: false, bluetooth: false };
        let mut fake = fake(&def).unwrap();
        fake.idle = None;
        let (mut a, s) = start(Via::new(Box::new(fake)), device, def, false).unwrap();
        assert!(s.values.contains_key(KEY_COLORS) && !s.values.contains_key(IDLE));
        assert!(s.unavailable.is_empty() && a.set(IDLE, &[10]).is_err());
    }

    #[test]
    fn known_state_rebuilds_the_session() {
        let (mut a, s, _) = session(RS8_ID, true, 99);
        a.set("id_qmk_rgb_matrix_brightness", &[77]).unwrap();
        a.set("id_qmk_rgblight_brightness", &[33]).unwrap();
        a.set(IDLE, &[10]).unwrap();
        a.set(KEY_COLORS, &paint(&s, |l| [l, 1, 2])).unwrap();
        assert!(a.state_changed);
        let text = serde_json::to_string(a.state.as_ref().unwrap()).unwrap();
        let again: Known = serde_json::from_str(&text).unwrap();
        assert!(again.usable());
        let device = Device { id: "x".into(), vid: RS8_ID.0, pid: RS8_ID.1, product: String::new(), definition_id: None, wireless: true, bluetooth: false };
        let (_, t) = start(Via::new(Box::new(again.fake())), device, definition::parse(RS8, true).unwrap(), false).unwrap();
        let mut want = s.values.clone();
        want.insert("id_qmk_rgb_matrix_brightness".into(), vec![77]);
        want.insert("id_qmk_rgblight_brightness".into(), vec![33]);
        want.insert(IDLE.into(), vec![10]);
        want.insert(KEY_COLORS.into(), paint(&s, |l| [l, 1, 2]));
        assert_eq!((t.values, t.legends), (want, s.legends));
    }

    #[test]
    fn carries_on_without_a_cable() {
        // (sent to the receiver, unsent, now on Bluetooth) -> everything is sent again
        for (receiver, unsent, bluetooth, again) in [(false, false, true, false), (true, false, true, true), (true, false, false, false), (false, true, false, true)] {
            let (mut a, ..) = session(RS8_ID, true, 99);
            let before = Known { receiver, unsent, touched: [3].into(), ..Default::default() };
            a.air = Some(Sender::default());
            a.bluetooth = bluetooth;
            a.resume(&before);
            assert_eq!(a.air.as_ref().unwrap().used(), again);
            assert_eq!(a.touched, before.touched);
            assert_eq!(a.state.unwrap().receiver, receiver && !bluetooth);
        }
    }

    #[test]
    fn brightness_scales_match_measurements() {
        for (set, got) in [(0, 0), (1, 1), (15, 23), (40, 63), (80, 127), (120, 191), (159, 253), (160, 255)] {
            assert_eq!(as_reported(&[3, 1], &[set]), vec![got]);
        }
    }

    #[test]
    fn vendor_firmware_is_not_live() {
        let (mut a, s, log) = session(RS8_ID, false, 99);
        assert_eq!((s.values.len(), s.unavailable.len(), s.key_leds.len()), (12, 0, 87));
        assert!(effects(&s.definition.menus).iter().all(|o| o.value != 46));
        assert_eq!(keylab_reports(&log).len(), 1); // the probe
        assert!(a.set(KEY_COLORS, &[1; 87 * 3]).is_err());
        assert!(keylab_reports(&log).is_empty() && a.touched.is_empty());
    }

    #[test]
    fn other_keyboards_never_see_the_channel() {
        for id in [(0x36B0, 0x3002), (0x1234, 0x3005)] {
            let (mut a, s, log) = session(id, true, 99);
            assert!(s.key_leds.is_empty() && !s.values.contains_key(KEY_COLORS));
            assert!(a.set(KEY_COLORS, &[]).is_err());
            assert!(keylab_reports(&log).is_empty());
        }
    }

    #[test]
    fn only_changed_leds_are_sent() {
        let (mut a, s, log) = session(RS8_ID, true, 99);
        keylab_reports(&log);
        let base = |l| if [3, 4, 60, 62].contains(&l) { [l, 1, 2] } else { [0; 3] };
        a.set(KEY_COLORS, &paint(&s, base)).unwrap();
        assert_eq!(keylab_reports(&log), [report(3, &[[3, 1, 2], [4, 1, 2]]), report(60, &[[60, 1, 2]]), report(62, &[[62, 1, 2]])]);
        assert!(a.touched.contains(&0x10));
        a.set(KEY_COLORS, &paint(&s, base)).unwrap();
        assert!(keylab_reports(&log).is_empty());

        a.set(KEY_COLORS, &paint(&s, |l| if (20..31).contains(&l) { [9; 3] } else { base(l) })).unwrap();
        assert_eq!(keylab_reports(&log), [report(20, &[[9; 3]; 9]), report(29, &[[9; 3]; 2])]);

        for n in [0, 3, 87 * 3 - 1, 87 * 3 + 3] {
            assert!(a.set(KEY_COLORS, &vec![5; n]).is_err());
        }
        assert!(keylab_reports(&log).is_empty());
    }

    #[test]
    fn unacknowledged_leds_stay_pending() {
        let (mut a, s, log) = session(RS8_ID, true, 1);
        keylab_reports(&log);
        assert!(a.set(KEY_COLORS, &paint(&s, |l| if l < 18 { [7; 3] } else { [0; 3] })).is_err());
        assert_eq!(keylab_reports(&log), [report(0, &[[7; 3]; 9])]);
        let sent = &a.pixels.as_ref().unwrap().sent;
        assert_eq!((sent[&8], sent[&9]), ([7; 3], [0; 3]));
    }
}

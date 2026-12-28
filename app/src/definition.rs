//! Reads VIA keyboard definitions (v3 and v2 JSON) into the shape the UI uses.
//! Anything the app cannot show is skipped, so one odd control never blocks a keyboard.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub id: String,
    pub name: String,
    pub vid: u16,
    pub pid: u16,
    pub rows: u8,
    pub cols: u8,
    pub builtin: bool,
    pub keys: Vec<Key>,
    pub menus: Vec<Node>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Key {
    pub row: u8,
    pub col: u8,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub x2: f64,
    pub y2: f64,
    pub w2: f64,
    pub h2: f64,
    pub r: f64,
    pub rx: f64,
    pub ry: f64,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Choice {
    pub label: String,
    pub value: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Node {
    pub label: String,
    #[serde(rename = "showIf", skip_serializing_if = "Option::is_none")]
    pub show_if: Option<String>,
    #[serde(flatten)]
    pub body: Body,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Body {
    Group { children: Vec<Node> },
    Range { key: String, path: Vec<u8>, min: u16, max: u16, bytes: u8 },
    Dropdown { key: String, path: Vec<u8>, options: Vec<Choice> },
    Toggle { key: String, path: Vec<u8>, off: u8, on: u8 },
    Color { key: String, path: Vec<u8> },
}

/// One value stored on the keyboard: where it lives and how many data bytes it has.
#[derive(Debug, Clone, PartialEq)]
pub struct Control {
    pub key: String,
    pub path: Vec<u8>,
    pub len: usize,
}

impl Definition {
    /// Every distinct value in the menus, in menu order.
    pub fn controls(&self) -> Vec<Control> {
        fn walk(nodes: &[Node], out: &mut Vec<Control>) {
            for node in nodes {
                let (key, path, len) = match &node.body {
                    Body::Group { children } => {
                        walk(children, out);
                        continue;
                    }
                    Body::Range { key, path, bytes, .. } => (key, path, *bytes as usize),
                    Body::Dropdown { key, path, .. } | Body::Toggle { key, path, .. } => (key, path, 1),
                    Body::Color { key, path } => (key, path, 2),
                };
                match out.iter_mut().find(|c| &c.key == key) {
                    Some(seen) => seen.len = seen.len.max(len),
                    None => out.push(Control { key: key.clone(), path: path.clone(), len }),
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.menus, &mut out);
        out
    }
}

pub fn parse(text: &str, builtin: bool) -> Result<Definition, String> {
    let text = text.trim_start_matches('\u{feff}');
    let root: Value = serde_json::from_str(text).map_err(|e| {
        format!("File không phải JSON hợp lệ (dòng {}, cột {}).", e.line(), e.column())
    })?;
    let not_via = |what: &str| format!("Đây không phải file định nghĩa bàn phím VIA: {what}.");
    let obj = root.as_object().ok_or_else(|| not_via("nội dung không phải một đối tượng JSON"))?;

    // A few files name several variants of one board: {"options": ["A", "B"], ...}.
    let name = obj
        .get("name")
        .and_then(|n| match n.get("options").and_then(Value::as_array) {
            Some(names) => Some(names.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" / ")),
            None => n.as_str().map(|s| s.trim().to_string()),
        })
        .filter(|s| !s.is_empty())
        .ok_or_else(|| not_via("thiếu tên bàn phím (name)"))?;
    let vid = usb_id(obj.get("vendorId")).ok_or_else(|| not_via("thiếu hoặc sai mã hãng (vendorId)"))?;
    let pid = usb_id(obj.get("productId")).ok_or_else(|| not_via("thiếu hoặc sai mã sản phẩm (productId)"))?;

    let dim = |field: &str| {
        root.pointer(&format!("/matrix/{field}"))
            .and_then(Value::as_u64)
            .and_then(|n| u8::try_from(n).ok())
            .filter(|n| *n > 0)
    };
    let (rows, cols) = dim("rows")
        .zip(dim("cols"))
        .ok_or_else(|| not_via("thiếu hoặc sai kích thước ma trận phím (matrix)"))?;

    let keymap = root
        .pointer("/layouts/keymap")
        .and_then(Value::as_array)
        .ok_or_else(|| not_via("thiếu sơ đồ phím (layouts.keymap)"))?;
    let keys = parse_keymap(keymap, rows, cols);
    if keys.is_empty() {
        return Err(not_via("sơ đồ phím không có phím nào dùng được"));
    }

    let mut menus = Vec::new();
    match obj.get("menus").and_then(Value::as_array) {
        Some(items) => menus.extend(items.iter().flat_map(parse_item)),
        None => {
            if let Some(lighting) = obj.get("lighting") {
                menus.extend(v2_lighting(lighting));
            }
        }
    }
    if let Some(items) = obj.get("customMenus").and_then(Value::as_array) {
        menus.extend(items.iter().flat_map(parse_item));
    }
    separate_shared_keys(&mut menus, &mut HashMap::new());

    let id = format!("{vid:04x}-{pid:04x}-{}", slug(&name));
    Ok(Definition { id, name, vid, pid, rows, cols, builtin, keys, menus })
}

fn usb_id(value: Option<&Value>) -> Option<u16> {
    match value? {
        Value::Number(n) => u16::try_from(n.as_u64()?).ok(),
        Value::String(s) => {
            let s = s.trim();
            let digits = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).unwrap_or(s);
            u16::from_str_radix(digits, 16).ok()
        }
        _ => None,
    }
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    if out.is_empty() { "keyboard".into() } else { out.into() }
}

// ---------------------------------------------------------------- key layout

/// "row,col" or "group,option". Some files use a full-width comma.
fn pair(label: &str) -> Option<(u32, u32)> {
    let (a, b) = label.trim().split_once([',', '，'])?;
    Some((a.trim().parse().ok()?, b.trim().parse().ok()?))
}

/// Walks a keyboard-layout-editor keymap. Legend 0 is the matrix position and
/// legend 3 the layout option; labels without a position (encoders) are skipped.
fn parse_keymap(keymap: &[Value], rows: u8, cols: u8) -> Vec<Key> {
    let mut keys = Vec::new();
    let mut color = "#cccccc".to_string();
    let (mut r, mut rx, mut ry) = (0.0, 0.0, 0.0);
    let mut y = 0.0;

    for row in keymap.iter().filter_map(Value::as_array) {
        let mut x = 0.0; // relative to rx
        let (mut w, mut h) = (1.0, 1.0);
        let (mut x2, mut y2, mut w2, mut h2) = (None, None, None, None);
        let mut decal = false;

        for item in row {
            if let Some(props) = item.as_object() {
                let num = |name: &str| props.get(name).and_then(Value::as_f64);
                r = num("r").unwrap_or(r);
                if num("rx").is_some() || num("ry").is_some() {
                    rx = num("rx").unwrap_or(rx);
                    ry = num("ry").unwrap_or(ry);
                    y = ry;
                }
                x += num("x").unwrap_or(0.0);
                y += num("y").unwrap_or(0.0);
                w = num("w").unwrap_or(w);
                h = num("h").unwrap_or(h);
                x2 = num("x2").or(x2);
                y2 = num("y2").or(y2);
                w2 = num("w2").or(w2);
                h2 = num("h2").or(h2);
                decal = props.get("d").and_then(Value::as_bool).unwrap_or(decal);
                if let Some(c) = props.get("c").and_then(Value::as_str) {
                    color = c.to_string();
                }
            } else if let Some(text) = item.as_str() {
                let mut labels = text.split('\n');
                let position = labels.next().and_then(pair);
                let option = labels.nth(2).and_then(pair).map_or(0, |(_, option)| option);
                if let Some((row, col)) = position {
                    if !decal && option == 0 && row < rows as u32 && col < cols as u32 {
                        keys.push(Key {
                            row: row as u8,
                            col: col as u8,
                            x: x + rx,
                            y,
                            w,
                            h,
                            x2: x2.unwrap_or(0.0),
                            y2: y2.unwrap_or(0.0),
                            w2: w2.unwrap_or(w),
                            h2: h2.unwrap_or(h),
                            r,
                            rx,
                            ry,
                            color: color.clone(),
                        });
                    }
                }
                x += w;
                (w, h) = (1.0, 1.0);
                (x2, y2, w2, h2) = (None, None, None, None);
                decal = false;
            }
        }
        y += 1.0;
    }

    // Move the layout so its rotated bounding box starts at 0,0.
    let (mut min_x, mut min_y) = (f64::INFINITY, f64::INFINITY);
    for k in &keys {
        let (sin, cos) = k.r.to_radians().sin_cos();
        for px in [k.x.min(k.x + k.x2), (k.x + k.w).max(k.x + k.x2 + k.w2)] {
            for py in [k.y.min(k.y + k.y2), (k.y + k.h).max(k.y + k.y2 + k.h2)] {
                let (dx, dy) = (px - k.rx, py - k.ry);
                min_x = min_x.min(k.rx + dx * cos - dy * sin);
                min_y = min_y.min(k.ry + dx * sin + dy * cos);
            }
        }
    }
    for k in &mut keys {
        k.x -= min_x;
        k.rx -= min_x;
        k.y -= min_y;
        k.ry -= min_y;
    }
    keys
}

// --------------------------------------------------------------------- menus

/// One menu entry. Returns several nodes when an unnamed, unconditional group is unwrapped.
fn parse_item(item: &Value) -> Vec<Node> {
    if let Some(name) = item.as_str() {
        return common_menu(name);
    }
    let Some(obj) = item.as_object() else { return Vec::new() };
    let label = obj.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let show_if = obj
        .get("showIf")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(content) = obj.get("content").and_then(Value::as_array) else { return Vec::new() };

    let Some(kind) = obj.get("type").and_then(Value::as_str) else {
        let children: Vec<Node> = content.iter().filter(|c| c.is_object()).flat_map(parse_item).collect();
        if children.is_empty() {
            return Vec::new();
        }
        if label.is_empty() && show_if.is_none() {
            return children;
        }
        return vec![Node { label, show_if, body: Body::Group { children } }];
    };
    parse_control(kind, content, obj.get("options"), obj.get("bytes"))
        .map(|body| Node { label, show_if, body })
        .into_iter()
        .collect()
}

fn parse_control(kind: &str, content: &[Value], options: Option<&Value>, bytes: Option<&Value>) -> Option<Body> {
    let key = content.first()?.as_str()?.to_string();
    let path: Vec<u8> = content[1..].iter().map(as_byte).collect::<Option<_>>()?;
    if path.len() < 2 {
        return None;
    }
    let options = options.and_then(Value::as_array);
    match kind {
        "range" => {
            let (min, max) = match options {
                Some(o) => (as_word(o.first()?)?, as_word(o.get(1)?)?),
                None => (0, 255),
            };
            let bytes = match bytes.and_then(Value::as_u64) {
                Some(n @ 1..=2) => n as u8,
                Some(_) => return None,
                None => 1,
            };
            let bytes = if max > 255 { 2 } else { bytes };
            (min < max).then_some(Body::Range { key, path, min, max, bytes })
        }
        "dropdown" => {
            let options: Vec<Choice> = options?
                .iter()
                .enumerate()
                .filter_map(|(i, o)| match o {
                    Value::String(s) => Some(Choice { label: s.clone(), value: u8::try_from(i).ok()? }),
                    Value::Array(a) => {
                        Some(Choice { label: a.first()?.as_str()?.to_string(), value: as_byte(a.get(1)?)? })
                    }
                    _ => None,
                })
                .collect();
            (!options.is_empty()).then_some(Body::Dropdown { key, path, options })
        }
        "toggle" => {
            let (off, on) = match options {
                Some(o) if !o.is_empty() => (single_byte(o.first()?)?, single_byte(o.get(1)?)?),
                _ => (0, 1),
            };
            Some(Body::Toggle { key, path, off, on })
        }
        "color" => Some(Body::Color { key, path }),
        _ => None, // button, keycode, label, color-palette...
    }
}

fn as_word(v: &Value) -> Option<u16> {
    let n = v.as_f64()?;
    (n.fract() == 0.0 && (0.0..=65535.0).contains(&n)).then_some(n as u16)
}

fn as_byte(v: &Value) -> Option<u8> {
    u8::try_from(as_word(v)?).ok()
}

fn single_byte(v: &Value) -> Option<u8> {
    match v.as_array() {
        Some(a) if a.len() == 1 => as_byte(&a[0]),
        Some(_) => None,
        None => as_byte(v),
    }
}

/// Values are looked up by key, so a key reused for another address needs its own name.
fn separate_shared_keys(nodes: &mut [Node], seen: &mut HashMap<String, Vec<u8>>) {
    for node in nodes {
        match &mut node.body {
            Body::Group { children } => separate_shared_keys(children, seen),
            Body::Range { key, path, .. }
            | Body::Dropdown { key, path, .. }
            | Body::Toggle { key, path, .. }
            | Body::Color { key, path } => {
                let first = seen.entry(key.clone()).or_insert_with(|| path.clone());
                if first != path {
                    let suffix: Vec<String> = path.iter().map(u8::to_string).collect();
                    *key = format!("{key}@{}", suffix.join("."));
                }
            }
        }
    }
}

// ----------------------------------------------- menus VIA refers to by name

fn node(label: &str, show_if: Option<String>, body: Body) -> Node {
    Node { label: label.into(), show_if, body }
}

fn group(label: &str, children: Vec<Node>) -> Node {
    node(label, None, Body::Group { children })
}

fn choices(labels: Vec<String>) -> Vec<Choice> {
    labels
        .into_iter()
        .enumerate()
        .filter_map(|(i, label)| Some(Choice { label, value: u8::try_from(i).ok()? }))
        .collect()
}

/// Brightness, effect, speed and colour: QMK numbers these 1..4 on every RGB channel.
fn rgb_menu(title: &str, prefix: &str, channel: u8, effects: Vec<String>, colorless: &[u8]) -> Node {
    let key = |name: &str| format!("id_qmk_{prefix}_{name}");
    let effect_is_not = |n: &u8| format!("{{{}}} != {n}", key("effect"));
    let color_if: Vec<String> = colorless.iter().map(effect_is_not).collect();
    let byte_range = |name: &str, id: u8| Body::Range {
        key: key(name),
        path: vec![channel, id],
        min: 0,
        max: 255,
        bytes: 1,
    };
    group(
        title,
        vec![
            node("Brightness", None, byte_range("brightness", 1)),
            node(
                "Effect",
                None,
                Body::Dropdown { key: key("effect"), path: vec![channel, 2], options: choices(effects) },
            ),
            node("Effect Speed", Some(effect_is_not(&0)), byte_range("effect_speed", 3)),
            node("Color", Some(color_if.join(" && ")), Body::Color { key: key("color"), path: vec![channel, 4] }),
        ],
    )
}

fn backlight_menu() -> Node {
    group(
        "Backlight",
        vec![
            node(
                "Backlight Brightness",
                None,
                Body::Range { key: "id_qmk_backlight_brightness".into(), path: vec![1, 1], min: 0, max: 255, bytes: 1 },
            ),
            node(
                "Backlight Effect",
                None,
                Body::Dropdown {
                    key: "id_qmk_backlight_effect".into(),
                    path: vec![1, 2],
                    options: choices(vec!["Off".into(), "Breathing".into()]),
                },
            ),
        ],
    )
}

fn rgblight_effects() -> Vec<String> {
    let mut out = vec!["All Off".to_string(), "Solid Color".to_string()];
    let mut family = |name: &str, count: u8| {
        if count == 0 {
            out.push(name.to_string());
        }
        out.extend((1..=count).map(|n| format!("{name} {n}")));
    };
    for (name, count) in [
        ("Breathing", 4),
        ("Rainbow Mood", 3),
        ("Rainbow Swirl", 6),
        ("Snake", 6),
        ("Knight", 3),
        ("Christmas", 0),
        ("Gradient", 10),
        ("RGB Test", 0),
        ("Alternating", 0),
        ("Twinkle", 6),
    ] {
        family(name, count);
    }
    out
}

/// The RGB Matrix effect numbers of a QMK build with every effect enabled.
const RGB_MATRIX_EFFECTS: &str = "All Off|Solid Color|Alphas Mods|Gradient Up/Down|Gradient Left/Right|Breathing|\
Band Sat.|Band Val.|Pinwheel Sat.|Pinwheel Val.|Spiral Sat.|Spiral Val.|Cycle All|Cycle Left/Right|Cycle Up/Down|\
Rainbow Moving Chevron|Cycle Out/In|Cycle Out/In Dual|Cycle Pinwheel|Cycle Spiral|Dual Beacon|Rainbow Beacon|\
Rainbow Pinwheels|Raindrops|Jellybean Raindrops|Hue Breathing|Hue Pendulum|Hue Wave|Pixel Rain|Pixel Flow|\
Pixel Fractal|Typing Heatmap|Digital Rain|Solid Reactive Simple|Solid Reactive|Solid Reactive Wide|\
Solid Reactive Multi Wide|Solid Reactive Cross|Solid Reactive Multi Cross|Solid Reactive Nexus|\
Solid Reactive Multi Nexus|Splash|Multi Splash|Solid Splash|Solid Multi Splash";

fn underglow_menu() -> Node {
    rgb_menu("Underglow", "rgblight", 2, rgblight_effects(), &[0, 35])
}

fn common_menu(name: &str) -> Vec<Node> {
    let sections = match name {
        "qmk_backlight" => vec![backlight_menu()],
        "qmk_rgblight" => vec![underglow_menu()],
        "qmk_backlight_rgblight" => vec![backlight_menu(), underglow_menu()],
        "qmk_rgb_matrix" => vec![rgb_menu(
            "Backlight",
            "rgb_matrix",
            3,
            RGB_MATRIX_EFFECTS.split('|').map(str::to_string).collect(),
            &[0, 24, 28, 29, 32],
        )],
        "qmk_audio" => {
            let toggle = |label: &str, key: &str, id: u8| {
                node(label, None, Body::Toggle { key: key.into(), path: vec![4, id], off: 0, on: 1 })
            };
            return vec![group(
                "Audio",
                vec![group(
                    "General",
                    vec![
                        toggle("Audio Enable", "id_qmk_audio_enable", 1),
                        toggle("Audio Clicky Enable", "id_qmk_audio_clicky_enable", 2),
                    ],
                )],
            )];
        }
        _ => return Vec::new(),
    };
    vec![group("Lighting", sections)]
}

/// v2 `lighting`: a preset name, or `{extends, supportedLightingValues, effects, underglowEffects}`.
/// The QMK presets have exact v3 equivalents. The wt_* ones use another value set, so they give no menu.
fn v2_lighting(lighting: &Value) -> Vec<Node> {
    if let Some(name) = lighting.as_str() {
        return common_menu(name);
    }
    let Some(base) = lighting.get("extends").and_then(Value::as_str) else { return Vec::new() };
    let mut menus = common_menu(base);

    if let Some(values) = lighting.get("supportedLightingValues").and_then(Value::as_array) {
        let supported: Vec<u64> = values.iter().filter_map(Value::as_u64).collect();
        retain_controls(&mut menus, &|path| {
            let v2_value = match path {
                [1, 1] => 0x09,
                [1, 2] => 0x0a,
                [2, id] => 0x7f + *id as u64,
                _ => return false,
            };
            supported.contains(&v2_value)
        });
    }
    for (field, channel) in [("effects", 1), ("underglowEffects", 2)] {
        let labels: Vec<(String, bool)> = lighting
            .get(field)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|e| Some((e.get(0)?.as_str()?.to_string(), e.get(1).and_then(Value::as_u64) != Some(0))))
            .collect();
        if !labels.is_empty() {
            replace_effects(&mut menus, channel, &labels);
        }
    }
    menus
}

fn retain_controls(nodes: &mut Vec<Node>, keep: &dyn Fn(&[u8]) -> bool) {
    nodes.retain_mut(|node| match &mut node.body {
        Body::Group { children } => {
            retain_controls(children, keep);
            !children.is_empty()
        }
        Body::Range { path, .. } | Body::Dropdown { path, .. } | Body::Toggle { path, .. } | Body::Color { path, .. } => {
            keep(path)
        }
    });
}

/// `effects` is (label, uses a colour), in effect-number order.
fn replace_effects(nodes: &mut [Node], channel: u8, effects: &[(String, bool)]) {
    for node in nodes {
        match &mut node.body {
            Body::Group { children } => replace_effects(children, channel, effects),
            Body::Dropdown { path, options, .. } if path[..] == [channel, 2] => {
                *options = choices(effects.iter().map(|(label, _)| label.clone()).collect());
            }
            Body::Color { path, .. } if path[..] == [channel, 4] => {
                let without: Vec<String> = effects
                    .iter()
                    .enumerate()
                    .filter(|(_, (_, colored))| !colored)
                    .map(|(i, _)| format!("{{id_qmk_rgblight_effect}} != {i}"))
                    .collect();
                node.show_if = (!without.is_empty()).then(|| without.join(" && "));
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn board(keymap: Value, extra: Value) -> Definition {
        let mut v = json!({"name": "Bàn phím Test!", "vendorId": "0xAbCd", "productId": "0X00f1",
            "matrix": {"rows": 4, "cols": 4}, "layouts": {"keymap": keymap}});
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        parse(&v.to_string(), false).unwrap()
    }
    fn menus(items: Value) -> Definition {
        board(json!([["0,0"]]), json!({ "menus": items }))
    }
    fn near(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "{a} != {b}");
    }

    #[test]
    fn rs8() {
        let d = parse(include_str!("../data/rs8.json"), true).unwrap();
        assert_eq!((d.id.as_str(), d.rows, d.cols), ("36b0-3005-rs-8", 6, 16));
        assert_eq!(d.keys.len(), 87);
        assert_eq!(d.controls().len(), 12);
        let Body::Group { children } = &d.menus[0].body else { panic!() };
        let names: Vec<_> = children.iter().map(|n| n.label.as_str()).collect();
        assert_eq!(names, ["logo", "Backlight", "side"]);
        let right = d.keys.iter().map(|k| k.x + k.w).fold(0.0, f64::max);
        near(right, 18.25);
        // The ANSI Enter, not the ISO one, and Delete placed past the ISO key.
        let enter = d.keys.iter().find(|k| (k.row, k.col) == (3, 13)).unwrap();
        near(enter.x, 12.75);
        near(enter.w, 2.25);
        near(d.keys.iter().find(|k| (k.row, k.col) == (2, 14)).unwrap().x, 15.25);
    }

    #[test]
    fn ids_bom_and_slug() {
        let d = board(json!([["0,0"]]), json!({}));
        assert_eq!((d.vid, d.pid), (0xabcd, 0x00f1));
        assert_eq!(d.id, "abcd-00f1-b-n-ph-m-test");
        let d = board(json!([["0,0"]]), json!({"name": {"options": ["A 1", "B"], "content": ["v", 0, 245]}}));
        assert_eq!((d.name.as_str(), d.id.as_str()), ("A 1 / B", "abcd-00f1-a-1-b"));
        let text = format!("\u{feff}{}", include_str!("../data/rs8.json"));
        assert!(parse(&text, true).is_ok());
    }

    #[test]
    fn rejects_other_files() {
        for text in ["{", "[]", "{}", r#"{"name":"x","dependencies":{}}"#,
            r#"{"name":"x","vendorId":"0x1","productId":"zz"}"#,
            r#"{"name":"x","vendorId":"0x1","productId":"0x2","matrix":{"rows":0,"cols":2}}"#,
            r#"{"name":"x","vendorId":"0x1","productId":"0x2","matrix":{"rows":1,"cols":2},"layouts":{"keymap":[["e0"]]}}"#]
        {
            let err = parse(text, false).unwrap_err();
            assert!(err.contains("VIA") || err.contains("JSON"), "{err}");
        }
    }

    #[test]
    fn layout_skips_decals_options_encoders_and_out_of_range() {
        let d = board(
            json!([{"name": "meta"},
                [{"d": true}, "0,0", "0,1", {"c": "#777777", "w": 2}, "0,2\n\n\n0,1", "0,3\n\n\n0,0",
                 "\n\n\n\n\n\n\n\n\ne0", "1,0\n\n\n\n\n\n\n\n\ne1", "9,9"]]),
            json!({}),
        );
        let at: Vec<_> = d.keys.iter().map(|k| (k.row, k.col, k.x)).collect();
        assert_eq!(at, [(0, 1, 0.0), (0, 3, 3.0), (1, 0, 5.0)]);
        assert_eq!(d.keys[1].color, "#777777");
    }

    #[test]
    fn second_rectangle_defaults_and_iso() {
        let d = board(json!([["0,0", {"w": 1.25, "h": 2, "w2": 1.5, "h2": 1, "x2": -0.25, "x": 0.25}, "0,1"]]), json!({}));
        assert_eq!((d.keys[0].w2, d.keys[0].h2), (1.0, 1.0));
        let iso = &d.keys[1];
        assert_eq!((iso.x, iso.x2, iso.w2, iso.h2), (1.25, -0.25, 1.5, 1.0));
    }

    #[test]
    fn rotation_is_normalised() {
        // A key turned 90 degrees about (5,5) covers x 4..5, y 5..6.
        let d = board(json!([[{"r": 90, "rx": 5, "ry": 5}, "0,0"], ["0,1"]]), json!({}));
        let (a, b) = (&d.keys[0], &d.keys[1]);
        near(b.x, a.x);
        near(b.y - a.y, 1.0);
        near(a.rx, 2.0); // second key covers x 3..4, so everything moves left by 3
        near(a.ry, 0.0);
    }

    #[test]
    fn controls_and_unknown_types() {
        let d = menus(json!([{"label": "L", "content": [
            {"label": "wrap", "showIf": "{a} == 1", "content": [
                {"content": [{"label": "R", "type": "range", "options": [0, 1000], "content": ["r", 0, 7, 3]}]}]},
            {"label": "D", "type": "dropdown", "options": ["A", ["B", 9, 1], ["C", 300]], "content": ["d", 1, 2]},
            {"label": "T", "type": "toggle", "options": [[2], [5]], "content": ["t", 1, 3]},
            {"label": "T2", "type": "toggle", "content": ["t2", 1, 4]},
            {"label": "C", "type": "color", "content": ["c", 1, 5]},
            {"label": "B", "type": "button", "content": ["b", 1, 6]},
            {"label": "?", "type": "hologram", "content": ["h", 1, 7]},
            {"label": "bad", "type": "range", "content": ["x"]},
            {"label": "text", "content": "hello"}]}, "qmk_unknown", {"label": "Empty", "content": []}]));
        assert_eq!(d.menus.len(), 1);
        let v = serde_json::to_value(&d.menus[0]).unwrap();
        assert_eq!(v["children"].as_array().unwrap().len(), 5);
        assert_eq!(v["children"][0]["showIf"], "{a} == 1");
        assert_eq!(v["children"][0]["children"][0],
            json!({"label": "R", "kind": "range", "key": "r", "path": [0, 7, 3], "min": 0, "max": 1000, "bytes": 2}));
        assert_eq!(v["children"][1]["options"], json!([{"label": "A", "value": 0}, {"label": "B", "value": 9}]));
        assert_eq!((&v["children"][2]["off"], &v["children"][2]["on"]), (&json!(2), &json!(5)));
        let lens: Vec<_> = d.controls().iter().map(|c| c.len).collect();
        assert_eq!(lens, [2, 1, 1, 1, 2]);
    }

    #[test]
    fn same_key_different_address() {
        let c = |p: u8| json!({"label": "x", "type": "color", "content": ["k", 1, p]});
        let d = menus(json!([{"label": "L", "content": [c(1), c(1), c(2)]}]));
        let keys: Vec<_> = d.controls().into_iter().map(|c| c.key).collect();
        assert_eq!(keys, ["k", "k@1.2"]);
    }

    #[test]
    fn named_menus() {
        let d = menus(json!(["qmk_rgb_matrix", "qmk_backlight_rgblight", "qmk_audio"]));
        assert_eq!(d.controls().len(), 4 + 6 + 2);
        assert_eq!(RGB_MATRIX_EFFECTS.split('|').count(), 45);
        let glow = rgblight_effects();
        assert_eq!((glow.len(), glow[24].as_str(), glow[35].as_str()), (43, "Christmas", "RGB Test"));
    }

    #[test]
    fn v2_lighting_forms() {
        let v2 = |l: Value| board(json!([["0,0"]]), json!({ "lighting": l }));
        assert_eq!(v2(json!("qmk_rgblight")).controls().len(), 4);
        assert!(v2(json!("none")).menus.is_empty());
        assert!(v2(json!("wt_rgb_backlight")).menus.is_empty());
        let d = v2(json!({"extends": "qmk_rgblight", "supportedLightingValues": [128, 129, 131],
            "underglowEffects": [["Off", 0], ["Solid", 1], ["Wave", 0]]}));
        assert_eq!(d.controls().iter().map(|c| c.path[1]).collect::<Vec<_>>(), [1, 2, 4]);
        let v = serde_json::to_value(&d.menus).unwrap();
        let glow = &v[0]["children"][0]["children"];
        assert_eq!(glow[1]["options"].as_array().unwrap().len(), 3);
        assert_eq!(glow[2]["showIf"], "{id_qmk_rgblight_effect} != 0 && {id_qmk_rgblight_effect} != 2");
    }
}

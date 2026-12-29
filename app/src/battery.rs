//! Battery level. A percentage is returned only when the device itself reported it.
//!
//! * USB on the RDMCTMZT platform (VID 36B0; the 2.4G dongle is left alone, the RS8 does not answer through it): documented `AA <cmd>` frames on FF60:0061.
//!   Reply: `AA 30 00 00 18 00 00 55 <percent> ..`; status 0F = refused; VIA-only firmware answers FF.
//! * Bluetooth: the battery property Windows keeps for the paired device, used only while connected.

use serde::Serialize;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Battery {
    /// "ok" | "unsupported" | "unavailable"
    pub status: String,
    pub percent: Option<u8>,
    /// `None` over the `AA` frames (their state byte was seen set on unplugged keyboards); known on the KeyLab channel.
    pub charging: Option<bool>,
    pub source: String,
}

impl Battery {
    fn ok(percent: u8, source: &str) -> Self {
        Self { status: "ok".into(), percent: Some(percent), charging: None, source: source.into() }
    }
    fn none(status: &str, source: &str) -> Self {
        Self { status: status.into(), percent: None, charging: None, source: source.into() }
    }
}

/// A keyboard connected to this PC over Bluetooth, with the level Windows has for it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Wireless {
    pub name: String,
    pub percent: Option<u8>,
    /// Path of its first keyboard interface, for the lock lights. Holds the Bluetooth address: not for the UI.
    #[serde(skip)]
    pub path: String,
}

impl Wireless {
    pub fn is_rs8(&self) -> bool { self.name.to_ascii_lowercase().replace(' ', "").starts_with("rs8") }
}

/// Bluetooth keyboards connected right now. They cannot be matched by VID/PID: the RS8, for one, does not expose them.
pub fn wireless() -> Vec<Wireless> {
    bluetooth::keyboards()
}

const VID: u16 = 0x36B0;
/// 3005 is the wired Riccks RS8; the others are keyboards for which the commands are documented.
const PIDS: [u16; 5] = [0x3004, 0x3005, 0x3009, 0x3012, 0x302B];

const START: u8 = 0x10;
const STOP: u8 = 0x11;
const BATTERY: u8 = 0x30;
const START_LEN: u8 = 0x1A;
const BATTERY_LEN: u8 = 0x18;
const TIMEOUT: Duration = Duration::from_millis(600);

pub fn read(vid: u16, pid: u16) -> Battery {
    if vid == VID && PIDS.contains(&pid) {
        if let Some(b) = read_rdr(pid) {
            return b;
        }
    }
    bluetooth::read(vid, pid)
        .unwrap_or_else(|| Battery::none("unsupported", "Bàn phím không cung cấp mức pin cho máy tính"))
}

/// From the KeyLab channel of the new RS8 firmware. Power: 0 battery, 1 charging, 2 full.
pub fn from_keylab(percent: u8, power: u8) -> Battery {
    if !(1..=100).contains(&percent) {
        return Battery::none("unavailable", "Cáp USB: bàn phím chưa có mức pin");
    }
    Battery { charging: Some(power == 1), ..Battery::ok(percent, "Cáp USB") }
}

pub fn keylab_error() -> Battery {
    Battery::none("unavailable", "Cáp USB: lỗi giao tiếp")
}

#[derive(Debug, PartialEq)]
enum Reply {
    Accepted,
    Percent(u8),
    /// Status 0F: no session open yet, or the level is not ready.
    Refused,
    /// The dongle answered but no keyboard is linked, or the level is not a valid one.
    NoLevel,
    /// FF: the firmware does not know the command.
    Unknown,
}

fn frame(cmd: u8, len: u8) -> [u8; 33] {
    let mut f = [0u8; 33]; // [0] = report id; hidapi pads to the real report size
    f[1] = 0xAA;
    f[2] = cmd;
    f[5] = len;
    f
}

/// `None` = not an answer to this request (other traffic on the same channel).
fn parse(f: &[u8], cmd: u8, len: u8) -> Option<Reply> {
    if f.len() < 14 || f[1] != cmd || f[2] != 0 || f[3] != 0 || f[4] != len {
        return None;
    }
    match (f[0], f[7]) {
        (0xFF, _) => Some(Reply::Unknown),
        (0xAA, 0x0F) => Some(Reply::Refused),
        (0xAA, 0x55) if cmd != BATTERY => Some(Reply::Accepted),
        (0xAA, 0x55) if f[13] != 0x02 && (1..=100).contains(&f[8]) => Some(Reply::Percent(f[8])),
        (0xAA, 0x55) => Some(Reply::NoLevel),
        _ => None,
    }
}

fn exchange(dev: &hidapi::HidDevice, cmd: u8, len: u8) -> Result<Option<Reply>, hidapi::HidError> {
    let mut buf = [0u8; 65];
    for _ in 0..32 {
        if dev.read_timeout(&mut buf, 0)? == 0 {
            break;
        }
    }
    dev.write(&frame(cmd, len))?;
    let deadline = Instant::now() + TIMEOUT;
    while Instant::now() < deadline {
        let n = dev.read_timeout(&mut buf, 50)?;
        if let Some(r) = parse(&buf[..n], cmd, len) {
            return Ok(Some(r));
        }
    }
    Ok(None)
}

/// `None` when the raw HID interface is not present.
fn read_rdr(pid: u16) -> Option<Battery> {
    let source = "Cáp USB";
    let api = hidapi::HidApi::new().ok()?;
    let path = api
        .device_list()
        .find(|d| d.vendor_id() == VID && d.product_id() == pid && d.usage_page() == 0xFF60 && d.usage() == 0x61)?
        .path()
        .to_owned();
    let Ok(dev) = api.open_path(&path) else {
        return Some(Battery::none("unavailable", &format!("{source}: không mở được thiết bị")));
    };
    let mut accepted = false;
    let result = query(&dev, &mut accepted);
    if accepted {
        let _ = dev.write(&frame(STOP, START_LEN)); // close the session we opened
    }
    Some(match result {
        Ok(Some(Reply::Percent(p))) => Battery::ok(p, source),
        Ok(Some(Reply::Unknown)) => {
            Battery::none("unsupported", &format!("{source}: firmware hiện tại không hỗ trợ đọc pin"))
        }
        Ok(None) => Battery::none(
            "unavailable",
            &format!("{source}: không có phản hồi (bàn phím đang tắt, ngủ hoặc firmware không hỗ trợ)"),
        ),
        Ok(_) => Battery::none("unavailable", &format!("{source}: bàn phím chưa kết nối hoặc chưa có mức pin")),
        Err(_) => Battery::none("unavailable", &format!("{source}: lỗi giao tiếp")),
    })
}

fn query(dev: &hidapi::HidDevice, accepted: &mut bool) -> Result<Option<Reply>, hidapi::HidError> {
    let mut last = None;
    for _ in 0..2 {
        let start = exchange(dev, START, START_LEN)?;
        if start == Some(Reply::Unknown) {
            return Ok(start);
        }
        *accepted |= start == Some(Reply::Accepted);
        last = exchange(dev, BATTERY, BATTERY_LEN)?;
        if last != Some(Reply::Refused) {
            break;
        }
    }
    Ok(last)
}

#[cfg(windows)]
mod bluetooth {
    use super::Battery;
    use std::ffi::c_void;

    #[repr(C)]
    struct PropKey {
        d1: u32,
        d2: u16,
        d3: u16,
        d4: [u8; 8],
        pid: u32,
    }
    /// Bluetooth battery level, as shown in Windows Settings (byte).
    const BATTERY: PropKey =
        PropKey { d1: 0x104EA319, d2: 0x6EE2, d3: 0x4701, d4: [0xBD, 0x47, 0x8D, 0xDB, 0xF4, 0x25, 0xBB, 0xE5], pid: 2 };
    /// Whether the paired device is connected right now (boolean byte).
    const CONNECTED: PropKey =
        PropKey { d1: 0x83DA6326, d2: 0x97A6, d3: 0x4088, d4: [0x94, 0x53, 0xA1, 0x92, 0x3F, 0x57, 0x3B, 0x29], pid: 15 };

    #[link(name = "cfgmgr32")]
    extern "system" {
        fn CM_Get_Device_ID_List_SizeW(len: *mut u32, filter: *const u16, flags: u32) -> u32;
        fn CM_Get_Device_ID_ListW(filter: *const u16, buf: *mut u16, len: u32, flags: u32) -> u32;
        fn CM_Locate_DevNodeW(node: *mut u32, id: *const u16, flags: u32) -> u32;
        fn CM_Get_Parent(parent: *mut u32, node: u32, flags: u32) -> u32;
        fn CM_Get_DevNode_PropertyW(
            node: u32, key: *const PropKey, kind: *mut u32, buf: *mut c_void, size: *mut u32, flags: u32,
        ) -> u32;
    }
    const FILTER_ENUMERATOR_PRESENT: u32 = 0x1 | 0x100;

    fn byte(node: u32, key: &PropKey) -> Option<u8> {
        let (mut kind, mut value, mut size) = (0u32, 0u8, 1u32);
        // SAFETY: all pointers are to live locals and `size` is the size of `value`.
        let rc = unsafe {
            CM_Get_DevNode_PropertyW(node, key, &mut kind, (&mut value as *mut u8).cast(), &mut size, 0)
        };
        (rc == 0 && size == 1).then_some(value)
    }

    const CLASS: PropKey = device_key(9);
    const FRIENDLY_NAME: PropKey = device_key(14);
    const fn device_key(pid: u32) -> PropKey {
        PropKey { d1: 0xA45C254E, d2: 0xDF1C, d3: 0x4EFD, d4: [0x80, 0x20, 0x67, 0xD1, 0x46, 0xA8, 0x50, 0xE0], pid }
    }

    fn text(node: u32, key: &PropKey) -> Option<String> {
        let mut buf = [0u16; 256];
        let (mut kind, mut size) = (0u32, 512u32);
        // SAFETY: `size` is the size of `buf` in bytes and all pointers are to live locals.
        let rc = unsafe { CM_Get_DevNode_PropertyW(node, key, &mut kind, buf.as_mut_ptr().cast(), &mut size, 0) };
        (rc == 0).then(|| String::from_utf16_lossy(&buf[..size as usize / 2]).trim_end_matches('\0').to_string())
    }

    pub fn keyboards() -> Vec<super::Wireless> {
        let mut seen = vec![];
        let mut out = vec![];
        let mut ids = hid_ids();
        ids.sort(); // the interface with the lock lights comes first
        for id in ids.iter().filter(|id| !id.to_ascii_uppercase().starts_with(r"HID\VID_")) {
            let wide: Vec<u16> = id.encode_utf16().chain([0]).collect();
            let mut node = 0u32;
            // SAFETY: `wide` is NUL terminated.
            if unsafe { CM_Locate_DevNodeW(&mut node, wide.as_ptr(), 0) } != 0 || text(node, &CLASS).as_deref() != Some("Keyboard") {
                continue;
            }
            // HID node -> GATT service -> the paired device, which carries the name.
            for _ in 0..5 {
                let mut parent = 0u32;
                // SAFETY: `parent` is a live local.
                if unsafe { CM_Get_Parent(&mut parent, node, 0) } != 0 {
                    break;
                }
                node = parent;
                if text(node, &CLASS).as_deref() == Some("Bluetooth") && byte(node, &CONNECTED).is_some_and(|c| c != 0) {
                    if !seen.contains(&node) {
                        seen.push(node);
                        out.push(super::Wireless {
                            name: text(node, &FRIENDLY_NAME).unwrap_or_else(|| "Bàn phím Bluetooth".into()),
                            percent: byte(node, &BATTERY).filter(|p| *p <= 100),
                            path: format!(r"\\?\{}#{{}}", id.replace('\\', "#")),
                        });
                    }
                    break;
                }
            }
        }
        out
    }

    fn hid_ids() -> Vec<String> {
        let filter: Vec<u16> = "HID\0".encode_utf16().collect();
        let mut len = 0u32;
        // SAFETY: `filter` is NUL terminated and `buf` holds exactly `len` elements.
        unsafe {
            if CM_Get_Device_ID_List_SizeW(&mut len, filter.as_ptr(), FILTER_ENUMERATOR_PRESENT) != 0 {
                return vec![];
            }
            let mut buf = vec![0u16; len as usize];
            if CM_Get_Device_ID_ListW(filter.as_ptr(), buf.as_mut_ptr(), len, FILTER_ENUMERATOR_PRESENT) != 0 {
                return vec![];
            }
            buf.split(|c| *c == 0).filter(|s| !s.is_empty()).map(String::from_utf16_lossy).collect()
        }
    }

    /// Bluetooth HID ids look like `HID\{00001812-..}_DEV_VID&0236B0_PID&3005_..` (USB ones use `VID_`).
    pub(super) fn matches(id: &str, vid: u16, pid: u16) -> bool {
        let id = id.to_ascii_uppercase();
        id.split_once("VID&").is_some_and(|(_, rest)| {
            let vid_part = rest.split(['_', '&', '\\']).next().unwrap_or("");
            vid_part.len() >= 4 && vid_part.ends_with(&format!("{vid:04X}")) && rest.contains(&format!("PID&{pid:04X}"))
        })
    }

    pub fn read(vid: u16, pid: u16) -> Option<Battery> {
        let mut found = false;
        for id in hid_ids().iter().filter(|id| matches(id, vid, pid)) {
            found = true;
            let wide: Vec<u16> = id.encode_utf16().chain([0]).collect();
            let mut node = 0u32;
            // SAFETY: `wide` is NUL terminated.
            if unsafe { CM_Locate_DevNodeW(&mut node, wide.as_ptr(), 0) } != 0 {
                continue;
            }
            // The level sits on the Bluetooth device a few levels above the HID node.
            for _ in 0..5 {
                if let Some(level) = byte(node, &BATTERY) {
                    // Windows keeps the last level after a disconnect; that would be stale.
                    if byte(node, &CONNECTED) == Some(0) || level > 100 {
                        break;
                    }
                    return Some(Battery::ok(level, "Bluetooth"));
                }
                let mut parent = 0u32;
                // SAFETY: `parent` is a live local.
                if unsafe { CM_Get_Parent(&mut parent, node, 0) } != 0 {
                    break;
                }
                node = parent;
            }
        }
        found.then(|| Battery::none("unavailable", "Bluetooth: chưa kết nối hoặc Windows chưa có mức pin"))
    }
}

#[cfg(not(windows))]
mod bluetooth {
    pub fn keyboards() -> Vec<super::Wireless> {
        vec![]
    }
    pub fn read(_: u16, _: u16) -> Option<super::Battery> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(head: &[u8]) -> [u8; 32] {
        let mut f = [0u8; 32];
        f[..head.len()].copy_from_slice(head);
        f
    }

    #[test]
    fn captured_replies() {
        // Published captures from two sibling keyboards on the same 36B0:3002 dongle.
        let wave75 = reply(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x55, 0x59, 0]);
        let p75 = reply(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x55, 0x64, 1]);
        assert_eq!(parse(&wave75, BATTERY, BATTERY_LEN), Some(Reply::Percent(89)));
        assert_eq!(parse(&p75, BATTERY, BATTERY_LEN), Some(Reply::Percent(100)));
    }

    #[test]
    fn never_invents_a_level() {
        let p = |h: &[u8]| parse(&reply(h), BATTERY, BATTERY_LEN);
        assert_eq!(p(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x0F, 50]), Some(Reply::Refused));
        assert_eq!(p(&[0xFF, 0x30, 0, 0, 0x18, 0, 0, 0, 50]), Some(Reply::Unknown));
        assert_eq!(p(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x55, 0]), Some(Reply::NoLevel));
        assert_eq!(p(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x55, 101]), Some(Reply::NoLevel));
        assert_eq!(p(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0x55, 50, 0, 0, 0, 0, 2]), Some(Reply::NoLevel));
        assert_eq!(p(&[0xAA, 0x30, 0, 0, 0x18, 0, 0, 0, 50]), None); // echo of the request
        assert_eq!(p(&[0x08, 0x03, 1, 80]), None); // VIA traffic
        assert_eq!(parse(&[], BATTERY, BATTERY_LEN), None);
    }

    #[test]
    fn keylab_levels() {
        let b = from_keylab(80, 1);
        assert_eq!((b.status.as_str(), b.percent, b.charging, b.source.as_str()), ("ok", Some(80), Some(true), "Cáp USB"));
        assert_eq!(from_keylab(100, 2).charging, Some(false));
        for bad in [0, 101, 255] {
            assert_eq!((from_keylab(bad, 0).status.as_str(), from_keylab(bad, 0).percent), ("unavailable", None));
        }
    }

    #[cfg(windows)]
    #[test]
    fn bluetooth_ids() {
        let id = r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&0236B0_PID&3005_REV&0001_AA\9&1&0&0000";
        assert!(bluetooth::matches(id, 0x36B0, 0x3005));
        assert!(!bluetooth::matches(id, 0x36B0, 0x3002));
        assert!(!bluetooth::matches(r"HID\VID_36B0&PID_3005&MI_01\9&1", 0x36B0, 0x3005));
    }
}

//! VIA raw-HID protocol: 32-byte reports on usage page FF60, usage 61.
use hidapi::{HidApi, HidDevice};
use std::ffi::CString;
use std::time::{Duration, Instant};

pub const USAGE_PAGE: u16 = 0xFF60;
pub const USAGE: u16 = 0x61;
const LEN: usize = 32;
/// Channel of the KeyLab firmware for the RS8: battery and per-key colours.
pub const KEYLAB: u8 = 0x10;
/// Colours that fit in one report.
pub const MAX_PIXELS: usize = 9;
pub type Rgb = [u8; 3];
pub type Report = [u8; LEN];

#[derive(Debug, PartialEq)]
pub enum Error {
    /// The firmware answered, but does not know this command or value.
    Unsupported,
    Io(String),
}

impl From<Error> for String {
    fn from(e: Error) -> String {
        match e {
            Error::Unsupported => "Bàn phím không hỗ trợ lệnh này.".into(),
            Error::Io(m) => m,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Info {
    pub version: u8,
    pub battery: u8,
    /// 0 battery, 1 charging, 2 full.
    pub power: u8,
    /// Backlight effect number that shows the per-key colours.
    pub effect: u8,
}

pub trait Transport: Send {
    fn send(&mut self, report: &Report) -> Result<(), Error>;
    /// `None` when nothing arrived in time.
    fn recv(&mut self, timeout_ms: i32) -> Result<Option<Report>, Error>;
}

pub struct Hid(HidDevice);

impl Hid {
    pub fn open(api: &HidApi, path: &str) -> Result<Self, String> {
        let path = CString::new(path).map_err(|e| e.to_string())?;
        api.open_path(&path)
            .map(Hid)
            .map_err(|e| format!("Không mở được bàn phím ({e}). Hãy đóng VIA hoặc phần mềm bàn phím khác rồi thử lại."))
    }
}

fn io(e: hidapi::HidError) -> Error {
    Error::Io(format!("Mất kết nối với bàn phím ({e})."))
}

impl Transport for Hid {
    fn send(&mut self, report: &Report) -> Result<(), Error> {
        let mut buf = [0u8; LEN + 1]; // leading report id 0
        buf[1..].copy_from_slice(report);
        self.0.write(&buf).map(|_| ()).map_err(io)
    }
    fn recv(&mut self, timeout_ms: i32) -> Result<Option<Report>, Error> {
        let mut buf = [0u8; LEN];
        let n = self.0.read_timeout(&mut buf, timeout_ms).map_err(io)?;
        Ok((n > 0).then_some(buf))
    }
}

pub struct Via {
    io: Box<dyn Transport>,
    timeout: Duration,
}

impl Via {
    pub fn new(io: Box<dyn Transport>) -> Self {
        Via { io, timeout: Duration::from_millis(1000) }
    }

    /// Sends a command and waits for the reply that echoes its first `echo` bytes.
    fn call(&mut self, req: &[u8], echo: usize) -> Result<Report, Error> {
        while self.io.recv(0)?.is_some() {} // drop stale replies
        let mut out = [0u8; LEN];
        out[..req.len()].copy_from_slice(req);
        self.io.send(&out)?;
        let end = Instant::now() + self.timeout;
        loop {
            let left = end.saturating_duration_since(Instant::now()).as_millis() as i32;
            if left <= 0 {
                return Err(Error::Io("Bàn phím không trả lời. Hãy cắm cáp USB và gạt sang chế độ USB.".into()));
            }
            if let Some(r) = self.io.recv(left)? {
                if r[0] == 0xFF && r[1..echo] == req[1..echo] {
                    return Err(Error::Unsupported);
                }
                if r[..echo] == req[..echo] {
                    return Ok(r);
                }
            }
        }
    }

    pub fn protocol(&mut self) -> Result<u16, Error> {
        let r = self.call(&[0x01], 1)?;
        Ok(u16::from_be_bytes([r[1], r[2]]))
    }

    /// Layer 0 keycodes, used only to print legends on the picture.
    pub fn base_layer(&mut self, rows: usize, cols: usize) -> Result<Vec<u16>, Error> {
        let total = rows * cols * 2;
        let mut bytes = Vec::with_capacity(total);
        while bytes.len() < total {
            let n = (total - bytes.len()).min(28);
            let off = (bytes.len() as u16).to_be_bytes();
            let r = self.call(&[0x12, off[0], off[1], n as u8], 4)?;
            bytes.extend_from_slice(&r[4..4 + n]);
        }
        Ok(bytes.chunks(2).map(|b| u16::from_be_bytes([b[0], b[1]])).collect())
    }

    pub fn get_value(&mut self, path: &[u8], len: usize) -> Result<Vec<u8>, Error> {
        let req = Self::request(0x08, path, &[], len)?;
        let r = self.call(&req, 1 + path.len())?;
        Ok(r[1 + path.len()..1 + path.len() + len].to_vec())
    }

    pub fn set_value(&mut self, path: &[u8], data: &[u8]) -> Result<(), Error> {
        let req = Self::request(0x07, path, data, 0)?;
        self.call(&req, 1 + path.len()).map(|_| ())
    }

    pub fn save(&mut self, channel: u8) -> Result<(), Error> {
        self.call(&[0x09, channel], 2).map(|_| ())
    }

    /// `None` when the firmware has no KeyLab channel.
    pub fn info(&mut self) -> Result<Option<Info>, Error> {
        match self.call(&[0x08, KEYLAB, 1], 3) {
            Ok(r) if r[3..5] == *b"KL" => Ok(Some(Info { version: r[5], battery: r[6], power: r[7], effect: r[10] })),
            Ok(_) | Err(Error::Unsupported) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// At most `MAX_PIXELS` consecutive LEDs.
    pub fn get_pixels(&mut self, first: u8, count: usize) -> Result<Vec<Rgb>, Error> {
        let v = self.get_value(&[KEYLAB, 2, first, count as u8], count * 3)?;
        Ok(v.chunks(3).map(|c| [c[0], c[1], c[2]]).collect())
    }

    /// At most `MAX_PIXELS` consecutive LEDs.
    pub fn set_pixels(&mut self, first: u8, colors: &[Rgb]) -> Result<(), Error> {
        self.set_value(&[KEYLAB, 2, first, colors.len() as u8], &colors.concat())
    }

    fn request(cmd: u8, path: &[u8], data: &[u8], reply: usize) -> Result<Vec<u8>, Error> {
        if path.len() < 2 || 1 + path.len() + data.len().max(reply) > LEN {
            return Err(Error::Io("File JSON có đường dẫn điều khiển không hợp lệ.".into()));
        }
        Ok([&[cmd], path, data].concat())
    }
}

/// Simulated keyboard for demo mode and tests.
#[derive(Default)]
pub struct Fake {
    pub values: std::collections::HashMap<Vec<u8>, Vec<u8>>,
    pub keymap: Vec<u8>,
    pub saved: Vec<u8>,
    /// Per-key colours; `None` = vendor firmware, which does not know the KeyLab channel.
    pub pixels: Option<Vec<Rgb>>,
    /// Seconds until the lights go off; `None` = KeyLab firmware from before this setting.
    pub idle: Option<u8>,
    pub queue: std::collections::VecDeque<Report>,
}

impl Fake {
    /// Whether the last command was answered with FF.
    pub fn refused(&self) -> bool { self.queue.back().is_some_and(|r| r[0] == 0xFF) }

    /// `None` = refused with FF.
    fn keylab(&mut self, q: &Report, r: &mut Report) -> Option<()> {
        let px = self.pixels.as_mut()?;
        let (first, count) = (q[3] as usize, q[4] as usize);
        match (q[0], q[2]) {
            (0x08, 1) => r[3..11].copy_from_slice(&[b'K', b'L', 3, 76, 0, 2, 124, 46]),
            (0x07 | 0x08, 2) if count <= MAX_PIXELS => {
                for (p, b) in px.get_mut(first..first + count)?.iter_mut().zip(r[5..].chunks_mut(3)) {
                    if q[0] == 7 { p.copy_from_slice(b) } else { b.copy_from_slice(p) }
                }
            }
            (0x07, 3) => *self.idle.as_mut()? = q[3],
            (0x08, 3) => r[3] = self.idle?,
            (0x09, _) => self.saved.push(KEYLAB),
            _ => return None,
        }
        Some(())
    }
}

impl Transport for Fake {
    fn send(&mut self, q: &Report) -> Result<(), Error> {
        let mut r = *q;
        // Value paths are [channel, id]; longer paths work because the longest match wins.
        let known = |vals: &std::collections::HashMap<Vec<u8>, Vec<u8>>| {
            vals.keys().filter(|p| q[1..].starts_with(p)).max_by_key(|p| p.len()).cloned()
        };
        match q[0] {
            0x01 => r[1..3].copy_from_slice(&[0, 12]),
            0x12 => {
                let off = u16::from_be_bytes([q[1], q[2]]) as usize;
                for i in 0..q[3] as usize {
                    r[4 + i] = self.keymap.get(off + i).copied().unwrap_or(0);
                }
            }
            0x07..=0x09 if q[1] == KEYLAB => {
                if self.keylab(q, &mut r).is_none() {
                    r[0] = 0xFF;
                }
            }
            0x07 | 0x08 => match known(&self.values) {
                Some(p) => {
                    let at = 1 + p.len();
                    let v = self.values.get_mut(&p).unwrap();
                    let n = v.len();
                    if q[0] == 7 { v.copy_from_slice(&q[at..at + n]) } else { r[at..at + n].copy_from_slice(v) }
                }
                None => r[0] = 0xFF,
            },
            0x09 => self.saved.push(q[1]),
            _ => r[0] = 0xFF,
        }
        self.queue.push_back(r);
        Ok(())
    }
    fn recv(&mut self, _: i32) -> Result<Option<Report>, Error> {
        Ok(self.queue.pop_front())
    }
}

/// Short legend for a basic keycode; anything else stays blank.
pub fn legend(code: u16) -> String {
    let c = code & 0xFF;
    if code > 0x1FFF && !(0x2000..0x5000).contains(&code) {
        return match code { 0x5220..=0x523F => format!("Fn{}", code & 0x1F), _ => String::new() };
    }
    const SYM: [&str; 18] = ["Enter", "Esc", "Bksp", "Tab", "", "-", "=", "[", "]", "\\", "#", ";", "'", "`", ",", ".", "/", "Caps"];
    const NAV: [&str; 13] = ["PrtSc", "ScrLk", "Pause", "Ins", "Home", "PgUp", "Del", "End", "PgDn", "→", "←", "↓", "↑"];
    const PAD: [&str; 17] = ["Num", "/", "*", "-", "+", "Enter", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "."];
    const MOD: [&str; 8] = ["Ctrl", "Shift", "Alt", "Win", "Ctrl", "Shift", "Alt", "Win"];
    let i = c as usize;
    match c {
        0x04..=0x1D => ((b'A' + (c - 4) as u8) as char).to_string(),
        0x1E..=0x27 => ((c - 0x1D) % 10).to_string(),
        0x28..=0x39 => SYM[i - 0x28].into(),
        0x3A..=0x45 => format!("F{}", c - 0x39),
        0x46..=0x52 => NAV[i - 0x46].into(),
        0x53..=0x63 => PAD[i - 0x53].into(),
        0x64 => "\\".into(),
        0x65 => "Menu".into(),
        0xE0..=0xE7 => MOD[i - 0xE0].into(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn via(f: Fake) -> Via { Via::new(Box::new(f)) }

    #[test]
    fn values_round_trip_and_unknown_is_unsupported() {
        let mut f = Fake::default();
        f.values.insert(vec![3, 1], vec![80]);
        f.values.insert(vec![3, 4], vec![10, 200]);
        let mut v = via(f);
        assert_eq!(v.protocol(), Ok(12));
        v.set_value(&[3, 4], &[99, 7]).unwrap();
        assert_eq!(v.get_value(&[3, 4], 2), Ok(vec![99, 7]));
        assert_eq!(v.get_value(&[3, 1], 1), Ok(vec![80]));
        assert_eq!(v.get_value(&[9, 1], 1), Err(Error::Unsupported));
        assert!(v.get_value(&[3], 1).is_err());
        assert!(v.set_value(&[3, 1], &[0; 32]).is_err());
    }

    #[test]
    fn keylab_channel() {
        let mut vendor = via(Fake::default());
        assert_eq!(vendor.info(), Ok(None));
        assert_eq!(vendor.save(KEYLAB), Err(Error::Unsupported));

        let mut v = via(Fake { pixels: Some(vec![[0; 3]; 124]), ..Default::default() });
        assert_eq!(v.info(), Ok(Some(Info { version: 3, battery: 76, power: 0, effect: 46 })));
        let colors: Vec<Rgb> = (1..=9).map(|i| [i, i + 100, 255 - i]).collect();
        v.set_pixels(115, &colors).unwrap();
        assert_eq!(v.get_pixels(115, 9), Ok(colors));
        assert_eq!(v.get_pixels(114, 1), Ok(vec![[0; 3]]));
        assert_eq!(v.get_pixels(116, 9), Err(Error::Unsupported));
        assert!(v.set_pixels(0, &[[1; 3]; 10]).is_err());
        assert_eq!(v.save(KEYLAB), Ok(()));
    }

    /// Answers every request with a bare echo.
    struct Echo(Option<Report>);
    impl Transport for Echo {
        fn send(&mut self, q: &Report) -> Result<(), Error> { self.0 = Some(*q); Ok(()) }
        fn recv(&mut self, _: i32) -> Result<Option<Report>, Error> { Ok(self.0.take()) }
    }

    #[test]
    fn reply_without_signature_is_not_keylab() {
        assert_eq!(Via::new(Box::new(Echo(None))).info(), Ok(None));
    }

    #[test]
    fn keymap_spans_several_reports() {
        let codes: Vec<u16> = (0..96).collect();
        let f = Fake { keymap: codes.iter().flat_map(|c| c.to_be_bytes()).collect(), ..Default::default() };
        assert_eq!(via(f).base_layer(6, 16).unwrap(), codes);
    }

    struct Noisy(Vec<Report>);
    impl Transport for Noisy {
        fn send(&mut self, q: &Report) -> Result<(), Error> {
            let mut other = *q;
            other[0] = 0x55;
            let mut good = *q;
            good[2] = 11;
            self.0 = vec![good, other]; // popped from the back: unrelated report first
            Ok(())
        }
        fn recv(&mut self, _: i32) -> Result<Option<Report>, Error> { Ok(self.0.pop()) }
    }

    #[test]
    fn unrelated_reports_are_skipped() {
        assert_eq!(Via::new(Box::new(Noisy(vec![]))).protocol(), Ok(11));
    }

    #[test]
    fn legends() {
        assert_eq!(legend(0x04), "A");
        assert_eq!(legend(0x27), "0");
        assert_eq!(legend(0x39), "Caps");
        assert_eq!(legend(0x52), "↑");
        assert_eq!(legend(0x5221), "Fn1");
        assert_eq!(legend(0x7E05), "");
    }
}

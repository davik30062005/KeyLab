//! Lights over the RS8's 2.4G receiver (KeyLab firmware 3 or later).
//!
//! The only thing a PC can send that way is the Num/Caps/Scroll light byte, so commands travel through it.
//! Every change of the 3 bits is one symbol, d = (new - old - 1) mod 8: 0-3 are two data bits, high bits first;
//! 4,4 starts a frame. Frame: length n, n bytes, CRC-8 (poly 07, init FF) over both.
//! n = 1: save that channel; otherwise channel, value id, data. Nothing comes back, so everything is sent twice
//! and reads are answered from what was last known (`State`).

use crate::via::{self, Fake, Report, Rgb, Transport};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const DONGLE: (u16, u16) = (0x36B0, 0x3002);
/// First firmware version (info reply) that listens.
pub const MIN_VERSION: u8 = 3;
/// The keyboard looks every 24 ms while data arrives, and every 120 ms otherwise.
const SYMBOL: Duration = Duration::from_millis(40);
const WAKE: Duration = Duration::from_millis(250);
/// Below this pause the keyboard still looks fast.
const AWAKE: Duration = Duration::from_millis(1000);
const MAX_RUNS: usize = 11; // the keyboard takes 28 bytes a frame

/// What the keyboard was last told or last reported, in the form it reports it.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct State {
    pub values: Vec<(Vec<u8>, Vec<u8>)>,
    pub keymap: Vec<u8>,
    pub pixels: Vec<Rgb>,
    pub idle: u8,
    /// The keyboard may not have got all of this: the app stopped, or sending failed, before the end.
    #[serde(default)]
    pub unsent: bool,
}

/// Channels that hold light settings.
pub const LIGHTS: [u8; 4] = [2, 3, 4, via::KEYLAB];

impl State {
    pub fn usable(&self) -> bool {
        self.pixels.len() == 124 && self.idle != 1 && !self.values.is_empty()
    }
    pub fn fake(&self) -> Fake {
        Fake {
            values: self.values.iter().cloned().collect(),
            keymap: self.keymap.clone(),
            pixels: Some(self.pixels.clone()),
            idle: Some(self.idle),
            ..Default::default()
        }
    }
}

// ---- frames ----------------------------------------------------------------

fn crc(bytes: &[u8]) -> u8 {
    bytes.iter().fold(0xFF, |c, b| (0..8).fold(c ^ b, |c, _| if c & 0x80 != 0 { (c << 1) ^ 7 } else { c << 1 }))
}

/// Light levels that carry `payload`, starting from `level`.
fn symbols(payload: &[u8], level: &mut u8) -> Vec<u8> {
    let mut frame = vec![payload.len() as u8];
    frame.extend(payload);
    frame.push(crc(&frame));
    let bits = frame.iter().flat_map(|b| [b >> 6, b >> 4 & 3, b >> 2 & 3, b & 3]);
    [4, 4].into_iter().chain(bits).map(|d| {
        *level = (*level + 1 + d) & 7;
        *level
    }).collect()
}

fn rgb565(c: Rgb) -> u16 {
    (c[0] as u16 & 0xF8) << 8 | (c[1] as u16 & 0xFC) << 3 | c[2] as u16 >> 3
}

/// The frame that lights the most LEDs for its length, with those LEDs removed from `leds`:
/// one colour on many LEDs, or up to 8 neighbours with a colour each.
fn take_color(leds: &mut BTreeMap<u8, Rgb>) -> Option<(Vec<u8>, BTreeMap<u8, Rgb>)> {
    let mut groups: BTreeMap<u16, Vec<u8>> = BTreeMap::new();
    for (led, c) in leds.iter() {
        groups.entry(rgb565(*c)).or_default().push(*led);
    }
    let (color, members) = groups.into_iter().max_by_key(|(_, l)| l.len())?;
    let (&start, _) = leds.iter().next()?;
    let row: Vec<(u8, Rgb)> = (start..=start.saturating_add(7)).map_while(|l| Some((l, *leds.get(&l)?))).collect();
    let mut runs: Vec<(u8, u8)> = vec![];
    let mut taken = BTreeMap::new();
    for led in members {
        let full = runs.len() == MAX_RUNS;
        match runs.last_mut() {
            Some((first, n)) if *first + *n == led => *n += 1,
            _ if full => break,
            _ => runs.push((led, 1)),
        }
        taken.insert(led, leds[&led]);
    }
    // bytes per LED, each frame with its length, CRC and start mark (worth half a byte)
    let cost = |payload: usize, n: usize| (2 * payload + 5) as f32 / n as f32;
    if cost(4 + 3 * row.len(), row.len()) < cost(5 + 2 * runs.len(), taken.len()) {
        let mut p = vec![via::KEYLAB, 2, start, row.len() as u8];
        p.extend(row.iter().flat_map(|(_, c)| c));
        leds.retain(|l, _| !row.iter().any(|(r, _)| r == l));
        return Some((p, row.into_iter().collect()));
    }
    leds.retain(|l, _| !taken.contains_key(l));
    let mut p = vec![via::KEYLAB, 5, (color >> 8) as u8, color as u8, runs.len() as u8];
    p.extend(runs.iter().flat_map(|(first, n)| [*first, *n]));
    Some((p, taken))
}

// ---- queue -----------------------------------------------------------------

type Value = (Vec<u8>, Vec<u8>); // path, data

#[derive(Default)]
struct Pass { values: Vec<Value>, leds: BTreeMap<u8, Rgb>, saves: BTreeSet<u8> }

impl Pass {
    fn put(&mut self, v: Value) {
        self.values.retain(|x| x.0 != v.0);
        self.values.push(v);
    }
    fn len(&self) -> usize {
        self.values.len() + self.saves.len() + self.leds.values().map(|c| rgb565(*c)).collect::<BTreeSet<_>>().len()
    }
}

#[derive(Default)]
struct Queue {
    first: Pass,
    /// Sent once already.
    again: Pass,
    /// Last data sent or waiting for each value, so an unchanged one is not sent again.
    known: BTreeMap<Vec<u8>, Vec<u8>>,
    sending: bool,
    closed: bool,
    /// Something was lost; stays until everything is sent again.
    error: Option<String>,
}

impl Queue {
    fn add(&mut self, r: &Report) {
        let (ch, id) = (r[1], r[2]);
        match r[0] {
            0x09 => { self.again.saves.remove(&ch); self.first.saves.insert(ch); }
            0x07 if (ch, id) == (via::KEYLAB, 2) => {
                for (led, c) in (r[3]..).zip(r[5..].chunks(3)).take(r[4] as usize) {
                    self.again.leds.remove(&led);
                    self.first.leds.insert(led, [c[0], c[1], c[2]]);
                }
            }
            0x07 => {
                let path = vec![ch, id];
                let data = r[3..3 + if id == 4 { 2 } else { 1 }].to_vec();
                if self.known.insert(path.clone(), data.clone()).as_ref() != Some(&data) {
                    self.again.values.retain(|v| v.0 != path);
                    self.first.put((path, data));
                }
            }
            _ => {}
        }
    }

    /// The next frame. Saves wait until every colour was sent twice.
    fn next(&mut self) -> Option<Vec<u8>> {
        for second in [false, true] {
            let pass = if second { &mut self.again } else { &mut self.first };
            if !pass.values.is_empty() {
                let v = pass.values.remove(0);
                let frame = [&v.0[..], &v.1[..]].concat();
                if !second { self.again.put(v); }
                return Some(frame);
            }
            if let Some((frame, leds)) = take_color(&mut pass.leds) {
                if !second { self.again.leds.extend(leds); }
                return Some(frame);
            }
        }
        if let Some(ch) = self.first.saves.pop_first() {
            self.again.saves.insert(ch);
            return Some(vec![ch]);
        }
        self.again.saves.pop_first().map(|ch| vec![ch])
    }

    fn pending(&self) -> usize { self.first.len() * 2 + self.again.len() + self.sending as usize }

    fn fail(&mut self, e: String) {
        *self = Queue { closed: self.closed, error: Some(e), ..Default::default() };
    }
}

#[derive(Serialize)]
pub struct Status { pub pending: usize, pub error: Option<String> }

/// Shared between the session and the sending thread.
#[derive(Clone, Default)]
pub struct Sender(Arc<(Mutex<Queue>, Condvar)>);

impl Sender {
    fn lock(&self) -> MutexGuard<'_, Queue> { self.0 .0.lock().unwrap_or_else(|e| e.into_inner()) }

    pub fn status(&self) -> Status {
        let q = self.lock();
        Status { pending: q.pending(), error: q.error.clone() }
    }

    /// Sends every value and colour again, then saves `saves`: the keyboard may have slept, or been changed with its own keys.
    pub fn resend(&self, values: Vec<(Vec<u8>, Vec<u8>)>, pixels: &[Rgb], saves: Vec<u8>) {
        let mut q = self.lock();
        q.error = None;
        for v in values {
            q.known.insert(v.0.clone(), v.1.clone());
            q.again.values.retain(|x| x.0 != v.0);
            q.first.put(v);
        }
        q.again.leds.clear();
        q.first.leds.extend((0..).zip(pixels.iter().copied()));
        for ch in saves {
            q.again.saves.remove(&ch);
            q.first.saves.insert(ch);
        }
        drop(q);
        self.0 .1.notify_all();
    }

    /// Blocks until everything was sent.
    pub fn finish(&self) -> Result<(), String> {
        loop {
            let q = self.lock();
            if let Some(e) = &q.error { return Err(e.clone()); }
            if q.closed { return Err("Đã ngắt kết nối 2.4G trước khi gửi xong.".into()); }
            if q.pending() == 0 { return Ok(()); }
            drop(q);
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn close(&self) {
        self.lock().closed = true;
        self.0 .1.notify_all();
    }

    fn run(&self, mut lights: impl Lights) {
        let mut level = 0;
        let mut last: Option<Instant> = None; // last symbol of the burst under way
        loop {
            let frame = {
                let mut q = self.lock();
                loop {
                    if q.closed {
                        drop(q);
                        if last.is_some() { let _ = lights.set(lights.locks()); }
                        return;
                    }
                    if let Some(f) = q.next() { q.sending = true; break f; }
                    if last.take().is_some() {
                        q.sending = false;
                        drop(q);
                        let _ = lights.set(lights.locks()); // the real lock lights again
                        q = self.lock();
                        continue;
                    }
                    q = self.0 .1.wait(q).unwrap_or_else(|e| e.into_inner());
                }
            };
            let sent = (|| {
                if last.is_none_or(|t| t.elapsed() > AWAKE) {
                    // A known level, held long enough to be seen at the slow pace.
                    level = (lights.locks() + 1) & 7;
                    lights.set(level)?;
                    lights.wait(WAKE);
                }
                for l in symbols(&frame, &mut level) {
                    if self.lock().closed { break; }
                    lights.set(l)?;
                    lights.wait(SYMBOL);
                }
                Ok(())
            })();
            match sent {
                Ok(()) => last = Some(Instant::now()),
                Err(e) => {
                    self.lock().fail(e);
                    let _ = lights.set(lights.locks());
                    last = None;
                }
            }
        }
    }
}

// ---- transport -------------------------------------------------------------

/// Answers like the keyboard would, and queues every change for the air.
pub struct Air { shadow: Fake, sender: Sender }

impl Air {
    pub fn open(state: &State, keyboard: &str) -> Result<(Self, Sender), String> {
        let lights = windows::Keyboard::open(keyboard)?;
        let sender = Sender::default();
        let worker = sender.clone();
        std::thread::spawn(move || worker.run(lights));
        Ok((Air { shadow: state.fake(), sender: sender.clone() }, sender))
    }
}

impl Drop for Air {
    fn drop(&mut self) { self.sender.close(); }
}

impl Transport for Air {
    fn send(&mut self, r: &Report) -> Result<(), via::Error> {
        self.shadow.send(r)?;
        if matches!(r[0], 7 | 9) && !self.shadow.refused() {
            self.sender.lock().add(r);
            self.sender.0 .1.notify_all();
        }
        Ok(())
    }
    fn recv(&mut self, ms: i32) -> Result<Option<Report>, via::Error> { self.shadow.recv(ms) }
}

/// The three lock lights: bit 0 Num, 1 Caps, 2 Scroll.
trait Lights {
    fn set(&mut self, level: u8) -> Result<(), String>;
    /// What they should show for the PC's lock keys.
    fn locks(&self) -> u8;
    fn wait(&self, t: Duration) { std::thread::sleep(t) }
}

mod windows {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(name: *const u16, access: u32, share: u32, sa: *const c_void, how: u32, flags: u32, template: *mut c_void) -> *mut c_void;
        fn DeviceIoControl(h: *mut c_void, code: u32, input: *const c_void, len: u32, out: *mut c_void, out_len: u32, got: *mut u32, ov: *mut c_void) -> i32;
        fn CloseHandle(h: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    extern "system" { fn GetKeyState(key: i32) -> i16; }
    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(ms: u32) -> u32;
        fn timeEndPeriod(ms: u32) -> u32;
    }

    const IOCTL_KEYBOARD_SET_INDICATORS: u32 = 0x000B_0008;
    const KEYBOARD_INTERFACE: &str = "{884b96c3-56ef-11d1-bc8c-00a0c91405dd}";

    pub struct Keyboard(*mut c_void);
    unsafe impl Send for Keyboard {} // a kernel handle works from any thread

    impl Keyboard {
        /// `hid_path`: the HID path of the keyboard; Windows' keyboard driver has the same one with another interface id.
        pub fn open(hid_path: &str) -> Result<Self, String> {
            let base = hid_path.rfind("#{").map(|i| &hid_path[..=i]).ok_or("Đường dẫn đầu thu 2.4G không hợp lệ.")?;
            let wide: Vec<u16> = format!("{base}{KEYBOARD_INTERFACE}").encode_utf16().chain([0]).collect();
            let h = unsafe { CreateFileW(wide.as_ptr(), 0, 3, null(), 3, 0, null_mut()) };
            if h as isize == -1 {
                return Err(format!("Không mở được đầu thu 2.4G (mã {}).", unsafe { GetLastError() }));
            }
            Ok(Keyboard(h))
        }
    }

    impl Drop for Keyboard {
        fn drop(&mut self) { unsafe { CloseHandle(self.0); } }
    }

    impl super::Lights for Keyboard {
        fn set(&mut self, level: u8) -> Result<(), String> {
            // Windows' order is Scroll, Num, Caps.
            let flags = (level & 3) << 1 | level >> 2;
            let input = [0u8, 0, flags, 0];
            let mut got = 0;
            let ok = unsafe { DeviceIoControl(self.0, IOCTL_KEYBOARD_SET_INDICATORS, input.as_ptr().cast(), 4, null_mut(), 0, &mut got, null_mut()) };
            if ok == 0 {
                return Err(format!("Không gửi được qua đầu thu 2.4G (mã {}).", unsafe { GetLastError() }));
            }
            Ok(())
        }
        fn locks(&self) -> u8 {
            let on = |key| (unsafe { GetKeyState(key) } & 1) as u8;
            on(0x90) | on(0x14) << 1 | on(0x91) << 2
        }
        fn wait(&self, t: std::time::Duration) {
            unsafe { timeBeginPeriod(1) };
            std::thread::sleep(t);
            unsafe { timeEndPeriod(1) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decodes light levels the way the firmware does.
    #[derive(Default)]
    struct Ear { level: u8, starts: u8, open: bool, bits: Vec<u8>, frames: Vec<Vec<u8>> }
    impl Ear {
        fn hear(&mut self, l: u8) {
            if l == self.level { return; }
            let d = l.wrapping_sub(self.level + 1) & 7;
            self.level = l;
            if d == 4 {
                self.starts += 1;
                self.open = self.starts == 2;
                if self.open { self.starts = 0; self.bits.clear(); }
                return;
            }
            self.starts = 0;
            if !self.open { return; }
            if d > 3 { self.open = false; return; }
            self.bits.push(d);
            let b: Vec<u8> = self.bits.chunks_exact(4).map(|c| c.iter().fold(0, |x, d| x << 2 | d)).collect();
            if self.bits.len() % 4 == 0 && b.len() == b[0] as usize + 2 {
                self.open = false;
                if crc(&b[..b.len() - 1]) == b[b.len() - 1] { self.frames.push(b[1..b.len() - 1].to_vec()); }
            }
        }
    }

    #[derive(Clone, Default)]
    struct Desk { ear: Arc<Mutex<Ear>>, locks: u8, broken: bool }
    impl Lights for Desk {
        fn set(&mut self, l: u8) -> Result<(), String> {
            if self.broken { return Err("rút ra".into()); }
            self.ear.lock().unwrap().hear(l);
            Ok(())
        }
        fn locks(&self) -> u8 { self.locks }
        fn wait(&self, _: Duration) {}
    }

    fn state() -> State {
        State {
            values: vec![(vec![3, 1], vec![200]), (vec![3, 4], vec![1, 2]), (vec![2, 2], vec![5])],
            pixels: vec![[0; 3]; 124], idle: 30, ..Default::default()
        }
    }

    fn talk(locks: u8, reports: &[&[u8]]) -> (Vec<Vec<u8>>, u8) {
        let sender = Sender::default();
        let mut air = Air { shadow: state().fake(), sender: sender.clone() };
        for r in reports {
            let mut q = [0; 32];
            q[..r.len()].copy_from_slice(r);
            air.send(&q).unwrap();
        }
        let desk = Desk { locks, ear: Arc::new(Mutex::new(Ear { level: locks, ..Default::default() })), ..Default::default() };
        let (d, s) = (desk.clone(), sender.clone());
        let t = std::thread::spawn(move || s.run(d));
        sender.finish().unwrap();
        drop(air);
        t.join().unwrap();
        let ear = desk.ear.lock().unwrap();
        (ear.frames.clone(), ear.level)
    }

    #[test]
    fn same_symbols_as_the_tested_tool() {
        // Sent with success to the real keyboard's emulator and checked against an independent implementation.
        let text: String = symbols(&[4, 1, 77], &mut 0).iter().map(|l| l.to_string()).collect();
        assert_eq!(text, "5234512356701356247346");
    }

    #[test]
    fn sent_twice_latest_value_wins_saves_last() {
        for locks in 0..8 {
            let (frames, level) = talk(locks, &[&[9, 3], &[7, 3, 1, 10], &[7, 3, 4, 9, 8], &[7, 3, 1, 20], &[7, 9, 9, 1], &[8, 3, 1]]);
            let pass: [&[u8]; 2] = [&[3, 4, 9, 8], &[3, 1, 20]];
            assert_eq!(frames, [pass[0], pass[1], pass[0], pass[1], &[3], &[3]]);
            assert_eq!(level, locks);
        }
    }

    #[test]
    fn colours_are_grouped() {
        let red = |first: u8| [7, 0x10, 2, first, 3, 255, 0, 0, 255, 0, 0, 255, 0, 0];
        let (frames, _) = talk(0, &[&red(5), &red(8), &red(20), &[7, 0x10, 2, 40, 1, 0, 0, 255]]);
        assert_eq!(frames[..2], [vec![0x10, 5, 0xF8, 0, 2, 5, 6, 20, 3], vec![0x10, 5, 0, 0x1F, 1, 40, 1]]);
        assert_eq!(frames.len(), 4);
    }

    #[test]
    fn many_runs_are_split() {
        let mut leds: BTreeMap<u8, Rgb> = (0..60).step_by(2).map(|l| (l, [255; 3])).collect();
        let mut seen = 0;
        while let Some((p, taken)) = take_color(&mut leds) {
            assert!(p.len() <= 28 && p[4] as usize == taken.len() && taken.len() <= MAX_RUNS);
            seen += taken.len();
        }
        assert_eq!(seen, 30);
    }

    #[test]
    fn different_neighbours_share_a_frame() {
        let mut leds: BTreeMap<u8, Rgb> = (0..87).map(|l| (l, [l << 3, l << 5, l >> 3 << 3])).collect();
        let (mut frames, mut seen) = (0, 0);
        while let Some((p, taken)) = take_color(&mut leds) {
            assert!(p.len() <= 28);
            assert_eq!(p[..2], [0x10, 2]);
            assert_eq!(p[4..], taken.values().flatten().copied().collect::<Vec<_>>());
            (frames, seen) = (frames + 1, seen + taken.len());
        }
        assert_eq!((frames, seen), (11, 87));
    }

    #[test]
    fn resend_repeats_everything() {
        let sender = Sender::default();
        for _ in 0..2 {
            sender.resend(vec![(vec![3, 1], vec![9])], &[[0; 3]; 87], vec![3]);
            let mut q = sender.lock();
            let frames: Vec<_> = std::iter::from_fn(|| q.next()).collect();
            let want = [vec![3, 1, 9], vec![0x10, 5, 0, 0, 1, 0, 87]];
            assert_eq!(frames, [&want[..], &want[..], &[vec![3], vec![3]]].concat());
        }
    }

    #[test]
    fn a_failure_is_reported() {
        let sender = Sender::default();
        let mut air = Air { shadow: state().fake(), sender: sender.clone() };
        let mut q = [0; 32];
        q[..4].copy_from_slice(&[7, 3, 1, 9]);
        air.send(&q).unwrap();
        let s = sender.clone();
        let t = std::thread::spawn(move || s.run(Desk { broken: true, ..Default::default() }));
        assert_eq!(sender.finish(), Err("rút ra".into()));
        assert_eq!(sender.status().pending, 0);
        q[..3].copy_from_slice(&[9, 3, 0]);
        air.send(&q).unwrap(); // a save alone does not hide that a value was lost
        assert!(sender.finish().is_err());
        sender.resend(vec![], &[], vec![]);
        assert!(sender.status().error.is_none());
        drop(air);
        t.join().unwrap();
    }
}

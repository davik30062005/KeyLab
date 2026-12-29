# KeyLab – internal contract

Scope: show battery %, change LEDs, load many VIA JSON files. No key remapping.

## Definition (Rust `definition.rs`, serialised camelCase to the UI)
Definition { id, name, vid, pid, rows, cols, builtin, keys: Key[], menus: Node[] }
  id = "vvvv-pppp-<slug of name>" (lowercase hex)
Key { row, col, x, y, w, h, x2, y2, w2, h2, r, rx, ry, color }   units = 1u; only the default layout option is included
Node is tagged by `kind`; every node has `label` and optional `showIf` (raw VIA expression string)
  group    { children: Node[] }
  range    { key, path: u8[], min, max, bytes: 1|2 }   (2 bytes = big endian)
  dropdown { key, path, options: [{label, value}] }
  toggle   { key, path, off, on }
  color    { key, path }                               (data = [hue, sat], 0..255)
`key` is VIA's content id, e.g. "id_qmk_rgblight_effect"; `path` = [channel, valueId, ...].

pub fn parse(text: &str, builtin: bool) -> Result<Definition, String>   // error text in Vietnamese

## Commands (window.__TAURI__.core.invoke; failures reject with a Vietnamese string)
list_devices()                      -> Device[]
  Device { id, vid, pid, product, definitionId: string|null }     definitionId = exact VID/PID match or remembered choice
list_definitions()                  -> { id, name, vid, pid, builtin }[]
import_definitions()                -> { added: string[], errors: { file, message }[] }   (native multi-file picker)
remove_definition({ id })           -> null
connect({ deviceId, definitionId }) -> Session        (remembers the choice for that VID/PID)
connect_demo({ definitionId })      -> Session        (simulated keyboard, battery 76%)
disconnect()                        -> null
set_value({ key, data: u8[] })      -> null           applies live, not persisted on the keyboard
save_values()                       -> null           persists to the keyboard
app_version()                       -> string
get_battery()                       -> Battery
  Battery { status: "ok"|"unsupported"|"unavailable", percent: number|null, charging: bool|null, source: string }
Session { demo, device: Device, definition: Definition, protocol: number, legends: string[] (same order as definition.keys),
          values: { [key]: u8[] }, unavailable: string[] (keys the firmware rejected) }

## Battery (Rust `battery.rs`)
pub struct Battery (as above); pub fn read(vid: u16, pid: u16) -> Battery

## Bluetooth
list_bluetooth() -> { name, percent: number|null }[]    keyboards connected over Bluetooth right now (battery only; no LED control)

## Profiles
Lighting profiles live in localStorage (`profiles:<definition id>`), not in the backend.

## Per-key colours (new RS8 firmware, VIA channel 0x10)
Only tried on 36B0:3005. Any other keyboard: `keyLeds: []`, no per-key UI, and the channel is never sent.
Wire format (32-byte reports, replies echo the request):
  get info   `08 10 01`                    -> `08 10 01 'K' 'L' ver battery% power mode ledCount effectId`
             power: 0 battery, 1 charging, 2 full. effectId = backlight effect number that shows the per-key colours.
             The vendor firmware answers FF (unsupported): per-key colours are then "not live".
  set pixels `07 10 02 first count r g b ...`   count <= 9, consecutive LED numbers
  get pixels `08 10 02 first count`             -> `08 10 02 first count r g b ...`
  save       `09 10`
Session gains `keyLeds: (number|null)[]`, same order as definition.keys (null = that key has no LED).
Live only: `values["keylab_keys"]` = flat r,g,b per definition key (3 * keys.length numbers, 0..255; keys without LED = 0,0,0),
and the option { label: "Từng phím", value: effectId } is appended to the dropdown `id_qmk_rgb_matrix_effect`.
Not live: `keyLeds` is still filled, `values` has no "keylab_keys". The UI lets people design colours, keeps them on the PC,
says plainly that the current firmware does not show them, and never sends them or counts them as unsaved.
set_value({ key: "keylab_keys", data }) takes the whole array; the backend sends only LEDs that changed. save_values() also saves channel 0x10.
The demo keyboard for the RS8 is live (effectId 46, all colours 0).
get_battery() uses info when live: percent from the reply, charging = (power == 1), source "Cáp USB".

## 2.4G receiver (36B0:3002)
Its VIA interface is never opened: the RS8 does not answer there. Lights are sent through the Num/Caps/Scroll light byte of its
keyboard interface (`link.rs`, frame format there), KeyLab firmware 3 or later only. Nothing can be read back, so the state last seen over
the cable is kept in `rs8-state.json` (app data) and updated with every change.
Device gains `wireless: bool`; `definitionId` of the receiver is null until that state exists. A wireless Session has `device.wireless`.
link_status() -> { pending: number, error: string|null } | null      frames still to send
resend()      -> null                                                 sends every value and colour again, and saves the channels without unsaved edits
save_values() waits until everything was sent. get_battery() is "unsupported".
Bluetooth works the same way: Device { id: "bluetooth", bluetooth: true, wireless: true }, found by its name. The battery comes from list_bluetooth.
Session.unsaved: string[] = keys whose edits were never saved before a connection without a cable was lost.
Its link is made fast (Windows 11) only while sending.

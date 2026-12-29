# KeyLab

KeyLab là ứng dụng Windows (Tauri 2 + Rust, giao diện HTML/JS thuần) để điều chỉnh bàn phím Riccks RS8 V2.

Phiên bản hiện tại: **0.5.0**. File cài đặt: `KeyLab-Setup-0.5.0.exe`.

## Tính năng

- Đổi đèn LED (màu, độ sáng, hiệu ứng) của bàn phím khi cắm cáp USB hoặc không dây qua đầu thu 2.4G và Bluetooth (không dây cần firmware tùy chỉnh bản 4).
- Thời gian tắt đèn khi rảnh: đặt số giây (khoảng 10 đến 30 giây) để đèn tắt khi không bấm phím, giúp tiết kiệm pin. Chỉ áp dụng khi dùng 2.4G hoặc Bluetooth. Cần firmware tùy chỉnh bản 3 trở lên.
- Xem phần trăm pin của bàn phím qua Bluetooth.
- Xem phần trăm pin khi cắm cáp USB (cần firmware tùy chỉnh của tác giả).
- Nạp nhiều file cấu hình JSON kiểu VIA.
- Tô màu từng phím, khi bàn phím đang chạy firmware KeyLab.
- Hình bàn phím chạy đúng hiệu ứng đang chọn, tính theo cùng công thức với firmware (QMK), kèm tên và mô tả tiếng Việt. Có cả đèn logo và đèn viền của RS8.

## Đổi đèn khi không cắm cáp

**Qua 2.4G hoặc Bluetooth** (firmware tùy chỉnh bản 4): mở KeyLab và cắm cáp một lần để ứng dụng đọc đèn hiện tại, sau đó rút cáp và gạt sang chế độ không dây. Mỗi thay đổi tới bàn phím sau khoảng 1 đến 2 giây; tô mỗi phím một màu cho cả bàn phím có thể mất gần 2 phút. Đường này chỉ gửi được một chiều: nếu đèn không đổi theo, gõ vài phím rồi bấm **Gửi lại tất cả**. Đèn Num và Caps có thể nháy khi đang gửi.

Qua Bluetooth, Windows 11 cho tốc độ gần bằng 2.4G. Trên Windows 10 việc gửi chậm hơn nhiều.

Khi dùng không dây, có thể đổi đèn trực tiếp trên bàn phím bằng cách giữ **Fn** và bấm:

| Đèn | Phím | Tác dụng |
|---|---|---|
| Đèn nền phím | `\` | đổi hiệu ứng |
| Đèn nền phím | `Enter` | đổi màu |
| Đèn nền phím | `↑` `↓` | sáng, tối |
| Đèn nền phím | `←` `→` | chậm, nhanh |
| Đèn nền phím | `Delete` | bật, tắt |
| Đèn logo | `Space` | đổi hiệu ứng |
| Đèn logo | `Shift phải` | đổi màu |
| Đèn logo | `=` `-` | sáng, tối |
| Đèn viền | `/` | đổi hiệu ứng |
| Đèn viền | `Ctrl phải` | đổi màu |
| Đèn viền | `.` `,` | sáng, tối |
| Pin | `Backspace` | giữ để xem mức pin, sáng đủ 10 phím số là đầy |

## Giới hạn quan trọng

- Tô màu từng phím và xem pin qua cáp cần firmware tùy chỉnh của tác giả dành cho Riccks RS8 V2. Firmware đó **không** được đưa vào repo này.
- Pin qua chế độ 2.4G chưa được hỗ trợ trong ứng dụng. Bàn phím không gửi mức pin qua 2.4G.
- Dự án không liên kết với Riccks.
- `app/data/rs8.json` là file định nghĩa VIA do nhà sản xuất bàn phím cung cấp.

## Cài đặt

1. Tải `KeyLab-Setup-0.5.0.exe` từ mục Releases.
2. Chạy file cài đặt. Nếu máy đã có KeyLab, nó được cập nhật tại chỗ và giữ nguyên profile đèn. Cài đặt theo từng người dùng, không cần quyền quản trị.
3. Trình cài đặt chưa được ký số, nên Windows SmartScreen có thể hiện cảnh báo. Chọn "More info" rồi "Run anyway" nếu bạn tin tưởng nguồn tải.
4. Yêu cầu Windows 10/11 và Microsoft Edge WebView2 Runtime (thường đã có sẵn).

Cũng có thể dùng trực tiếp `KeyLab.exe` trong mục Releases mà không cần cài đặt.

## Tự build

Yêu cầu: Rust (toolchain MSVC) và Inno Setup 6 hoặc 7 nếu muốn tạo file cài đặt.

```bash
cd app
cargo build --release
cargo test
```

Tạo file cài đặt:

```bash
ISCC.exe /DMyAppExe=<đường dẫn tới KeyLab.exe> app\installer\KeyLab.iss
```

File cài đặt được tạo ra ở thư mục gốc của repo.

## Giấy phép

KeyLab là phần mềm nguồn mở theo giấy phép GNU GPL phiên bản 2 hoặc mới hơn (GPL-2.0-or-later), xem file `LICENSE`. Công thức hiệu ứng đèn được chuyển từ QMK Firmware; nguồn và giấy phép của phần này nằm trong `THIRD-PARTY.md`. `app/data/rs8.json` là file của nhà sản xuất bàn phím và không thuộc giấy phép này.

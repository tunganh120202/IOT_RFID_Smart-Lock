# RFID Smart Lock v3

Khóa cửa thông minh RFID + PIN trên ESP32, mô phỏng bằng Wokwi, giám sát và
điều khiển từ xa qua MQTT, Node-RED và Web Dashboard.

Đồ án môn Internet of Things — HUIT, đề tài 08.

## Tính năng

- Xác thực hai lớp: quẹt thẻ RFID (RC522) + nhập PIN trên keypad.
- Menu admin ngay tại cửa: thêm/xóa thẻ, lưu vào NVS (không mất khi khởi động lại).
- Cảm biến cửa (reed switch) có chống dội; tự khóa lại sau khi cửa đóng.
- Cảnh báo: mở cửa cưỡng bức (`forced_open`), giữ cửa quá lâu (`door_held`),
  khóa tạm sau nhiều lần sai (`authentication_lockout`, thời gian tăng dần 30 s → 5 phút).
- Relay + servo chốt khóa, OLED hiển thị trạng thái, buzzer và LED cảnh báo.
- MQTT hai chiều: uplink trạng thái/sự kiện/cảnh báo, downlink lệnh có chữ ký
  HMAC-SHA256 + nonce chống phát lại, ESP32 trả ACK cho từng lệnh.
- Node-RED: kiểm tra payload, lưu lịch sử, chạy rule (thiết bị offline, quẹt
  thẻ ngoài giờ hành chính...), gửi email cảnh báo có chống spam (cooldown 5 phút).
- Web Dashboard không dùng thư viện ngoài, chạy offline, có chế độ sáng/tối,
  mọi trạng thái có icon + chữ (không chỉ dựa vào màu).

## Kiến trúc 4 tầng

```
┌──────────────────────┐   MQTT    ┌──────────────┐   MQTT    ┌───────────────────┐   HTTP   ┌──────────────────┐
│ 1. Thiết bị (Wokwi)  │ ───────▶ │ 2. Broker     │ ───────▶ │ 3. Node-RED        │ ───────▶ │ 4. Dashboard /    │
│ ESP32, RC522, keypad │ ◀─────── │ HiveMQ public │ ◀─────── │ rule, lịch sử, API │ ◀─────── │    Email cảnh báo │
└──────────────────────┘           └──────────────┘           └───────────────────┘           └──────────────────┘
```

Node-RED không chạy bên trong Wokwi; hai bên chỉ gặp nhau qua MQTT broker.

## Cấu trúc thư mục

```
.
├── src/main.cpp              # Firmware ESP32 (state machine, MQTT, UI)
├── include/config.h          # WiFi, broker, token HMAC, topic prefix, mức relay, góc servo
├── diagram.json              # Sơ đồ mạch Wokwi
├── wokwi.toml                # Cấu hình Wokwi trỏ tới firmware đã build
├── platformio.ini            # Cấu hình PlatformIO + thư viện
├── tests/boot.test.yaml      # Smoke test cho Wokwi CLI
├── Containerfile             # Image Node-RED kèm node-red-node-email
├── .env.example              # Mẫu biến môi trường cho Node-RED
└── node-red/
    ├── generate-flow.js      # Sinh node-red-flow.json
    ├── validate-flow.js      # Kiểm tra flow đã sinh
    ├── node-red-flow.json    # Flow để Import (file sinh ra, không sửa tay)
    └── dashboard/            # index.html, styles.css, app.js của dashboard
```

## Phần cứng (mô phỏng)

| Linh kiện | Chân ESP32 |
|---|---|
| RC522 (SPI) | SS = GPIO5, RST = GPIO27 |
| Reed switch (cửa) | GPIO34 |
| Relay khóa (active-low) | GPIO2 |
| Servo chốt khóa | GPIO16 (0° = khóa, 90° = mở) |
| LED cảnh báo | GPIO15 |
| Buzzer | GPIO17 |
| OLED SSD1306 (I2C) | SDA = GPIO21, SCL = GPIO22 |
| Keypad 4x4 | xem `diagram.json` |

## Yêu cầu

- VS Code / VSCodium với extension **PlatformIO IDE** và **Wokwi for VS Code**
  (cần license Wokwi miễn phí).
- **Podman** (hoặc Docker — thay `podman` bằng `docker` trong các lệnh bên dưới).
- Tài khoản email có SMTP (Gmail cần App Password) nếu muốn nhận cảnh báo qua email.

## 1. Chạy mô phỏng Wokwi

1. Mở thư mục dự án (thư mục chứa `platformio.ini`).
2. Chạy **PlatformIO: Build** (hoặc `pio run`).
3. Chạy **Wokwi: Start Simulator**.
4. Để công tắc cửa ở `CLOSED` khi khởi động.
5. Chờ Serial Monitor báo `[MQTT] connected`.

Tài khoản demo:

| Mục | Giá trị |
|---|---|
| Thẻ hợp lệ | UID `13:37:CA:FE` (thẻ xanh) |
| PIN người dùng | `2468#` |
| Menu admin | `A` → `9999#`; `B` thêm thẻ, `C` xóa thẻ, `D` thoát |

## 2. Chạy Node-RED

### Cấu hình biến môi trường

```bash
cp .env.example .env.local
```

Sửa `.env.local` (file này đã nằm trong `.gitignore`, **không commit**):

| Biến | Ý nghĩa |
|---|---|
| `RFIDLOCK_CMD_TOKEN` | Khóa HMAC ký lệnh. **Bắt buộc**, phải trùng `COMMAND_TOKEN` trong `include/config.h` |
| `RFIDLOCK_DEVICE_ID` | Tùy chọn: ghim dashboard vào một chip ID (dòng `[DEVICE]` ở Serial) |
| `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT` | Máy chủ SMTP, ví dụ `smtp.gmail.com` / `587` |
| `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASS` | Tài khoản gửi (Gmail: App Password 16 ký tự) |
| `EMAIL_TO` | Địa chỉ nhận cảnh báo |

Thiếu bất kỳ biến `EMAIL_*` nào thì kênh email tự tắt, cảnh báo chỉ hiện ở
debug sidebar. Thiếu `RFIDLOCK_CMD_TOKEN` thì API lệnh trả HTTP 500.

### Build image và chạy container

Image gốc `nodered/node-red` không có node `e-mail`, nên phải build image từ
`Containerfile` trước:

```bash
podman build -t rfid-node-red-img .
podman volume create rfid-node-red-data

podman run -d \
  --name rfid-node-red \
  --memory=512m --cpus=1 \
  -p 127.0.0.1:1880:1880 \
  -v rfid-node-red-data:/data \
  --env-file .env.local \
  -e TZ=Asia/Ho_Chi_Minh \
  -e OFFICE_HOURS_START='08:00' \
  -e OFFICE_HOURS_END='18:00' \
  -e OFFICE_DAYS='1-5' \
  rfid-node-red-img
```

- `TZ=Asia/Ho_Chi_Minh` là bắt buộc, nếu không rule "ngoài giờ" sẽ lệch 7 tiếng.
- `OFFICE_DAYS` nhận khoảng `1-5` hoặc danh sách `1,3,5` (1 = Thứ Hai … 7 = Chủ Nhật).

### Import flow

1. Mở Node-RED editor: <http://127.0.0.1:1880>
2. Menu → **Import** → chọn `node-red/node-red-flow.json`
   (nếu import lại, chọn **Replace existing nodes**).
3. Nhấn **Deploy**.

| Thành phần | URL |
|---|---|
| Node-RED editor | `http://127.0.0.1:1880` |
| Web Dashboard | `http://127.0.0.1:1880/rfidlock` |
| API trạng thái (GET) | `http://127.0.0.1:1880/rfidlock/api/state` |
| API lệnh (POST) | `http://127.0.0.1:1880/rfidlock/api/command` |

Xem log: `podman logs -f rfid-node-red` — dừng: `podman stop rfid-node-red`.

### (Tùy chọn) Giữ lịch sử qua các lần restart

Mặc định Node-RED chỉ lưu context trong RAM. Bật lưu ra file:

```bash
podman exec rfid-node-red sh -c "sed -i '/\\/\\/contextStorage:/,/\\/\\/},/ s#^\\s*//##' /data/settings.js"
podman restart rfid-node-red
podman logs rfid-node-red | grep 'Context store'
```

Log phải có dòng `Context store : 'default' [module=localfilesystem]`.

## 3. Sửa code và kiểm tra

**Firmware:**

```bash
pio run
```

**Node-RED** — không sửa tay `node-red/node-red-flow.json`. Sửa
`generate-flow.js` hoặc các file trong `node-red/dashboard/`, sau đó sinh lại
và kiểm tra flow (không cần cài Node.js trên máy):

```bash
podman run --rm -v "$PWD":/work:Z -w /work --entrypoint node rfid-node-red-img node-red/generate-flow.js
podman run --rm -v "$PWD":/work:Z -w /work --entrypoint node rfid-node-red-img node-red/validate-flow.js
```

`validate-flow.js` phải in ra `PASS: ...`. Sau đó Import lại flow vào Node-RED.

## MQTT topics

Topic gốc: `huit/iot08/rfidlock-v3-023fb2/{device_id}` (`{device_id}` là chip ID
12 ký tự hex in ở Serial). Prefix đặt ở `MQTT_TOPIC_PREFIX` (`include/config.h`)
và `TOPIC_PREFIX` (`node-red/generate-flow.js`), hai chỗ phải trùng nhau.

| Topic | Hướng | Nội dung |
|---|---|---|
| `/state` | ESP32 → Node-RED | Trạng thái khóa/cửa/mạng, heartbeat 15 s (retain) |
| `/event` | ESP32 → Node-RED | Quẹt thẻ, đóng/mở cửa, admin, boot... |
| `/alarm` | ESP32 → Node-RED | `forced_open`, `door_held`, `authentication_lockout`, `boot_door_open` |
| `/availability` | ESP32 → Node-RED | `online` / `offline` (LWT, retain) |
| `/cmd` | Node-RED → ESP32 | Lệnh có chữ ký HMAC: `unlock`, `clear_alarm`, `status`, `reset_failures`, `enroll`, `revoke` |
| `/ack` | ESP32 → Node-RED | Kết quả chấp nhận/từ chối lệnh |

## Kịch bản demo

1. Chạy Node-RED và mở dashboard.
2. Start Wokwi, chờ `[MQTT] connected`.
3. Quẹt thẻ xanh, nhập `2468#` → relay đóng, servo rút chốt, dashboard báo mở khóa.
4. Gạt cửa OPEN rồi CLOSED → hệ thống tự khóa lại.
5. Khi đang khóa, gạt cửa OPEN → cảnh báo `forced_open` (dashboard + email).
6. Đóng cửa, gửi `clear_alarm` từ dashboard → quan sát ACK.
7. Gửi `unlock` từ dashboard → chứng minh điều khiển từ xa.
8. Quẹt thẻ sai / nhập PIN sai 3 lần → khóa tạm (lockout).

## Lưu ý bảo mật

- Đây là cấu hình demo: broker công cộng `broker.hivemq.com:1883`, không TLS.
  Bản triển khai thật cần broker riêng có xác thực, TLS và ACL.
- Đổi `COMMAND_TOKEN` trong `include/config.h` và `RFIDLOCK_CMD_TOKEN` trong
  `.env.local` thành giá trị riêng trước khi demo.
- Không commit `.env.local` hay bất kỳ mật khẩu/token thật nào.
- Dashboard chỉ bind vào `127.0.0.1`, chỉ truy cập được từ máy chạy container.

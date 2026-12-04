#pragma once

// Cau hinh demo Wokwi. Khong dung cac gia tri nay cho san pham that.
constexpr char WIFI_SSID[] = "Wokwi-GUEST";
constexpr char WIFI_PASSWORD[] = "";

// Broker cong cong giup Wokwi va Node-RED ket noi ngay ma khong can VPN/gateway.
// Khi bao cao, ghi ro day la cau hinh demo; ban that phai dung broker rieng + TLS/ACL.
constexpr char MQTT_HOST[] = "broker.hivemq.com";
constexpr uint16_t MQTT_PORT = 1883;
constexpr char MQTT_USERNAME[] = "";
constexpr char MQTT_PASSWORD[] = "";

// Khoa HMAC-SHA256 chia se truoc, phai trung voi RFIDLOCK_CMD_TOKEN trong Node-RED.
// Khoa KHONG bao gio duoc gui len MQTT; chi chu ky HMAC cua lenh di tren day.
constexpr char COMMAND_TOKEN[] = "iot08-demo-change-me";

// Prefix rieng cua nhom (hau to ngau nhien) de khong va cham voi nhom khac dung
// cung repo tren broker cong cong. Phai trung TOPIC_PREFIX trong generate-flow.js.
constexpr char MQTT_TOPIC_PREFIX[] = "huit/iot08/rfidlock-v3-023fb2";
constexpr char MASTER_PIN[] = "9999";

// Module relay 5V that (va relay1 trong diagram.json, attrs.transistor="pnp")
// la active-low: keo pin IN xuong LOW thi relay dong (nang luong hoa) va mo khoa.
// Doi sang module active-high thi chi doi hang so nay, khong sua rai rac trong code.
constexpr uint8_t LOCK_ACTIVE_LEVEL = LOW;

// Servo chot khoa (servo1 trong diagram.json): quay cung luc voi relay de thay
// duoc chot co khi. Goc dat o day, khong hard-code trong code.
// 0 do = chot cai (khoa), 90 do = chot rut (mo).
constexpr uint8_t LOCK_SERVO_LOCKED_DEG = 0;
constexpr uint8_t LOCK_SERVO_UNLOCKED_DEG = 90;


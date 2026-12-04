#include <Arduino.h>
#include <ctype.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <SPI.h>
#include <MFRC522.h>
#include <Keypad.h>
#include <Preferences.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include "mbedtls/md.h"

#include "config.h"

// ================================================================
// RFID SMART LOCK V3 - HUIT IoT topic 08
// Device + network layer for Wokwi/PlatformIO.
// - RFID + PIN, runtime enrollment, NVS persistence
// - debounced door sensor, forced-open/held-open alarms
// - non-blocking UI/network handling
// - MQTT uplink/downlink, LWT availability and explicit command ACK
// ================================================================

// ---------------- Pins ----------------
constexpr uint8_t RFID_SS_PIN = 5;
constexpr uint8_t RFID_RST_PIN = 27;
// GPIO34 chi la chan vao va KHONG co dien tro keo len noi. Wokwi: cong tac gat
// noi thang GND/3V3 nen khong can. Phan cung that (MC-38 hai day): them dien
// tro 10k keo len 3V3 o chan nay.
constexpr uint8_t DOOR_PIN = 34;
constexpr uint8_t LOCK_OUTPUT_PIN = 2;   // Relay IN; active-low module, xem LOCK_ACTIVE_LEVEL trong config.h
constexpr uint8_t LOCK_SERVO_PIN = 16;   // Servo chot khoa, xem LOCK_SERVO_*_DEG trong config.h
constexpr uint8_t ALARM_LED_PIN = 15;
constexpr uint8_t BUZZER_PIN = 17;
constexpr uint8_t I2C_SDA_PIN = 21;
constexpr uint8_t I2C_SCL_PIN = 22;

// MC-38 is normally closed: LOW=closed, HIGH=open.
constexpr uint8_t DOOR_OPEN_LEVEL = HIGH;

// Servo: xung 50 Hz qua LEDC. tone() cua buzzer dung kenh 0 (timer 0), nen
// servo dung kenh 2 (timer 1) de hai ben khong doi tan so cua nhau.
constexpr uint8_t LOCK_SERVO_LEDC_CHANNEL = 2;
constexpr uint32_t SERVO_PWM_HZ = 50;
constexpr uint8_t SERVO_PWM_BITS = 16;
constexpr uint32_t SERVO_PERIOD_US = 1000000UL / SERVO_PWM_HZ;
constexpr uint32_t SERVO_MIN_US = 544;    // 0 do  (cung moc voi thu vien Servo cua Arduino)
constexpr uint32_t SERVO_MAX_US = 2400;   // 180 do

// ---------------- Timing ----------------
constexpr uint32_t DOOR_DEBOUNCE_MS = 60;
constexpr uint32_t RELOCK_MS = 5000;
constexpr uint32_t PIN_TIMEOUT_MS = 10000;
constexpr uint32_t ADMIN_SESSION_TIMEOUT_MS = 45000;
constexpr uint32_t DOOR_HELD_MS = 15000;
constexpr uint32_t WIFI_RETRY_MS = 10000;
constexpr uint32_t MQTT_RETRY_MS = 3000;
constexpr uint32_t STATE_HEARTBEAT_MS = 15000;
constexpr uint32_t LOCKOUT_BACKOFF_MS[] = {30000UL, 60000UL, 120000UL, 300000UL};
constexpr uint8_t LOCKOUT_BACKOFF_COUNT = sizeof(LOCKOUT_BACKOFF_MS) / sizeof(LOCKOUT_BACKOFF_MS[0]);
constexpr uint8_t FAILURE_THRESHOLD = 3;

// ---------------- Devices ----------------
WiFiClient networkClient;
PubSubClient mqtt(networkClient);
MFRC522 rfid(RFID_SS_PIN, RFID_RST_PIN);
Preferences prefs;
Adafruit_SSD1306 oled(128, 64, &Wire, -1);
bool oledReady = false;

constexpr byte KEYPAD_ROWS = 4;
constexpr byte KEYPAD_COLS = 4;
char keypadMap[KEYPAD_ROWS][KEYPAD_COLS] = {
  {'1', '2', '3', 'A'},
  {'4', '5', '6', 'B'},
  {'7', '8', '9', 'C'},
  {'*', '0', '#', 'D'}
};
byte keypadRowPins[KEYPAD_ROWS] = {13, 12, 14, 4};
byte keypadColPins[KEYPAD_COLS] = {32, 33, 25, 26};
Keypad keypad = Keypad(makeKeymap(keypadMap), keypadRowPins, keypadColPins, KEYPAD_ROWS, KEYPAD_COLS);

// ---------------- Users ----------------
constexpr uint8_t MAX_USERS = 12;
String userUids[MAX_USERS];
String userPins[MAX_USERS];
uint8_t userCount = 0;

enum AddUserResult { USER_ADDED, USER_UPDATED, USER_FULL, USER_INVALID };

// ---------------- State ----------------
enum LockState { LOCKED, UNLOCKED, ALARM, LOCKOUT };
enum InputMode { INPUT_IDLE, INPUT_USER_PIN, INPUT_ADMIN_PIN, INPUT_ADMIN_MENU,
                 INPUT_ENROLL_CARD, INPUT_ENROLL_PIN, INPUT_REVOKE_CARD };

LockState lockState = LOCKED;
InputMode inputMode = INPUT_IDLE;

uint8_t failureCount = 0;
uint8_t lockoutLevel = 0;
uint32_t unlockDeadline = 0;
uint32_t lockoutDeadline = 0;
uint32_t inputDeadline = 0;
uint32_t adminMenuDeadline = 0;
uint32_t transientUiDeadline = 0;
uint32_t lastWifiAttempt = 0;
uint32_t lastMqttAttempt = 0;
uint32_t lastHeartbeat = 0;
uint32_t eventSequence = 0;
uint32_t lastCommandNonce = 0;

bool rawDoorOpen = false;
bool stableDoorOpen = false;
bool accessDoorOpened = false;
bool doorHeldRaised = false;
uint32_t rawDoorChangedAt = 0;
uint32_t doorOpenedAt = 0;

String inputBuffer;
String pendingUid;
String enrollmentUid;

String deviceId;
String topicRoot;
String topicState;
String topicEvent;
String topicAlarm;
String topicCommand;
String topicAck;
String topicAvailability;

// ---------------- Small offline queue ----------------
struct PendingPublish {
  String topic;
  String payload;
  bool retained;
};
constexpr uint8_t QUEUE_CAPACITY = 10;
PendingPublish publishQueue[QUEUE_CAPACITY];
uint8_t queueSize = 0;
uint32_t droppedMessages = 0;

// ================================================================
// Time helpers (safe across millis() rollover)
// ================================================================
bool elapsed(uint32_t now, uint32_t since, uint32_t interval) {
  return static_cast<uint32_t>(now - since) >= interval;
}

bool deadlineReached(uint32_t now, uint32_t deadline) {
  return static_cast<int32_t>(now - deadline) >= 0;
}

// ================================================================
// Validation and NVS
// ================================================================
bool validUid(const String &uid) {
  if (uid.length() < 8 || uid.length() > 20 || (uid.length() % 2) != 0) return false;
  for (size_t i = 0; i < uid.length(); ++i) {
    if (!isxdigit(static_cast<unsigned char>(uid[i]))) return false;
  }
  return true;
}

bool validPin(const String &pin) {
  if (pin.length() < 4 || pin.length() > 8) return false;
  for (size_t i = 0; i < pin.length(); ++i) {
    if (!isdigit(static_cast<unsigned char>(pin[i]))) return false;
  }
  return true;
}

int findUser(const String &uid) {
  for (uint8_t i = 0; i < userCount; ++i) {
    if (userUids[i] == uid) return i;
  }
  return -1;
}

void saveUsers() {
  String encoded;
  for (uint8_t i = 0; i < userCount; ++i) {
    if (i) encoded += ';';
    encoded += userUids[i] + ':' + userPins[i];
  }
  prefs.putString("users", encoded);
}

void loadUsers() {
  userCount = 0;
  String encoded = prefs.getString("users", "");
  if (encoded.length() == 0) {
    userUids[0] = "1337CAFE";
    userPins[0] = "2468";
    userCount = 1;
    saveUsers();
    return;
  }

  int start = 0;
  while (start < static_cast<int>(encoded.length()) && userCount < MAX_USERS) {
    int separator = encoded.indexOf(';', start);
    if (separator < 0) separator = encoded.length();
    String pair = encoded.substring(start, separator);
    int colon = pair.indexOf(':');
    if (colon > 0) {
      String uid = pair.substring(0, colon);
      String pin = pair.substring(colon + 1);
      uid.toUpperCase();
      if (validUid(uid) && validPin(pin)) {
        userUids[userCount] = uid;
        userPins[userCount] = pin;
        ++userCount;
      }
    }
    start = separator + 1;
  }

  if (userCount == 0) {
    userUids[0] = "1337CAFE";
    userPins[0] = "2468";
    userCount = 1;
    saveUsers();
  }
}

AddUserResult addUser(String uid, const String &pin) {
  uid.toUpperCase();
  if (!validUid(uid) || !validPin(pin)) return USER_INVALID;
  int index = findUser(uid);
  if (index >= 0) {
    userPins[index] = pin;
    saveUsers();
    return USER_UPDATED;
  }
  if (userCount >= MAX_USERS) return USER_FULL;
  userUids[userCount] = uid;
  userPins[userCount] = pin;
  ++userCount;
  saveUsers();
  return USER_ADDED;
}

bool removeUser(String uid) {
  uid.toUpperCase();
  int index = findUser(uid);
  if (index < 0) return false;
  for (uint8_t i = index; i + 1 < userCount; ++i) {
    userUids[i] = userUids[i + 1];
    userPins[i] = userPins[i + 1];
  }
  --userCount;
  saveUsers();
  return true;
}

// ================================================================
// OLED and outputs
// ================================================================
const char *stateName() {
  switch (lockState) {
    case LOCKED: return "LOCKED";
    case UNLOCKED: return "UNLOCKED";
    case ALARM: return "ALARM";
    case LOCKOUT: return "LOCKOUT";
  }
  return "UNKNOWN";
}

void displayLines(const String &title, const String &line2 = "", const String &line3 = "") {
  if (!oledReady) return;
  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(2);
  oled.setCursor(0, 0);
  oled.println(title);
  oled.setTextSize(1);
  if (line2.length() > 0) {
    oled.setCursor(0, 27);
    oled.println(line2);
  }
  if (line3.length() > 0) {
    oled.setCursor(0, 43);
    oled.println(line3);
  }
  oled.setCursor(93, 56);
  oled.print(mqtt.connected() ? "MQTT" : "----");
  oled.display();
}

void showState() {
  String detail;
  switch (lockState) {
    case LOCKED: detail = "Quet the de mo"; break;
    case UNLOCKED: detail = "Da rut chot, mo khoa"; break;
    case ALARM: detail = "CANH BAO BAT THUONG"; break;
    case LOCKOUT: detail = "Tam khoa xac thuc"; break;
  }
  displayLines(stateName(), detail, stableDoorOpen ? "Door: OPEN" : "Door: CLOSED");
}

void showTemporary(const String &title, const String &line2 = "", const String &line3 = "", uint32_t duration = 900) {
  displayLines(title, line2, line3);
  transientUiDeadline = millis() + duration;
}

void writeLockServo(uint8_t degrees) {
  static int lastDegrees = -1;
  if (degrees == lastDegrees) return;
  lastDegrees = degrees;
  uint32_t pulseUs = SERVO_MIN_US + (SERVO_MAX_US - SERVO_MIN_US) * min<uint32_t>(degrees, 180) / 180;
  ledcWrite(LOCK_SERVO_LEDC_CHANNEL, pulseUs * ((1UL << SERVO_PWM_BITS) - 1) / SERVO_PERIOD_US);
}

void applyOutputs() {
  uint8_t lockInactiveLevel = LOCK_ACTIVE_LEVEL == HIGH ? LOW : HIGH;
  bool unlocked = lockState == UNLOCKED;
  digitalWrite(LOCK_OUTPUT_PIN, unlocked ? LOCK_ACTIVE_LEVEL : lockInactiveLevel);
  writeLockServo(unlocked ? LOCK_SERVO_UNLOCKED_DEG : LOCK_SERVO_LOCKED_DEG);
  digitalWrite(ALARM_LED_PIN, (lockState == ALARM || lockState == LOCKOUT) ? HIGH : LOW);
  static bool buzzing = false;
  if (lockState == ALARM) { tone(BUZZER_PIN, 1000); buzzing = true; }
  else if (buzzing) { noTone(BUZZER_PIN); buzzing = false; }
}

void denyFeedback() {
  if (lockState != ALARM) tone(BUZZER_PIN, 800, 140);
}

// ================================================================
// MQTT publish helpers
// ================================================================
// A retained topic only ever needs its newest payload: anything still queued for
// it is older than what the caller is about to publish, so it must not be flushed
// later and overwrite the fresh value on the broker.
void dropQueuedRetained(const String &topic) {
  uint8_t kept = 0;
  for (uint8_t i = 0; i < queueSize; ++i) {
    if (publishQueue[i].retained && publishQueue[i].topic == topic) continue;
    if (kept != i) publishQueue[kept] = publishQueue[i];
    ++kept;
  }
  queueSize = kept;
}

void enqueuePublish(const String &topic, const String &payload, bool retained) {
  if (queueSize == QUEUE_CAPACITY) {
    for (uint8_t i = 1; i < queueSize; ++i) publishQueue[i - 1] = publishQueue[i];
    --queueSize;
    ++droppedMessages;
  }
  publishQueue[queueSize++] = PendingPublish{topic, payload, retained};
}

void publishOrQueue(const String &topic, const String &payload, bool retained = false) {
  if (retained) dropQueuedRetained(topic);
  if (mqtt.connected() && mqtt.publish(topic.c_str(), payload.c_str(), retained)) return;
  enqueuePublish(topic, payload, retained);
}

template <size_t CAPACITY>
String jsonString(const StaticJsonDocument<CAPACITY> &document) {
  String output;
  serializeJson(document, output);
  return output;
}

void publishState() {
  StaticJsonDocument<384> doc;
  uint32_t now = millis();
  doc["schema"] = 1;
  doc["device_id"] = deviceId;
  doc["state"] = stateName();
  doc["door"] = stableDoorOpen ? "open" : "closed";
  doc["users"] = userCount;
  doc["fail_count"] = failureCount;
  doc["wifi"] = WiFi.status() == WL_CONNECTED;
  doc["mqtt"] = mqtt.connected();
  doc["queue_depth"] = queueSize;
  doc["dropped_messages"] = droppedMessages;
  doc["lockout_remaining_ms"] = lockState == LOCKOUT && !deadlineReached(now, lockoutDeadline)
                                   ? static_cast<uint32_t>(lockoutDeadline - now) : 0;
  doc["uptime_ms"] = now;
  String payload = jsonString(doc);
  publishOrQueue(topicState, payload, true);
  Serial.print("[STATE] ");
  Serial.println(payload);
}

void publishEvent(const char *event, const String &uid, const char *result, const char *source) {
  StaticJsonDocument<384> doc;
  ++eventSequence;
  doc["schema"] = 1;
  doc["device_id"] = deviceId;
  doc["event_id"] = deviceId + "-" + String(eventSequence);
  doc["event"] = event;
  if (uid.length() > 0) doc["uid"] = uid;
  doc["result"] = result;
  doc["source"] = source;
  doc["uptime_ms"] = millis();
  String payload = jsonString(doc);
  publishOrQueue(topicEvent, payload);
  Serial.print("[EVENT] ");
  Serial.println(payload);
}

void publishAlarm(const char *alarmType, const char *detail) {
  StaticJsonDocument<384> doc;
  ++eventSequence;
  doc["schema"] = 1;
  doc["device_id"] = deviceId;
  doc["event_id"] = deviceId + "-" + String(eventSequence);
  doc["alarm"] = alarmType;
  doc["detail"] = detail;
  doc["door"] = stableDoorOpen ? "open" : "closed";
  doc["uptime_ms"] = millis();
  String payload = jsonString(doc);
  publishOrQueue(topicAlarm, payload);
  Serial.print("[ALARM] ");
  Serial.println(payload);
}

void publishAck(const String &requestId, const String &command, const char *status, const char *reason) {
  StaticJsonDocument<384> doc;
  doc["schema"] = 1;
  doc["device_id"] = deviceId;
  doc["request_id"] = requestId;
  doc["command"] = command;
  doc["status"] = status;
  doc["reason"] = reason;
  doc["state"] = stateName();
  doc["uptime_ms"] = millis();
  String payload = jsonString(doc);
  publishOrQueue(topicAck, payload);
  Serial.print("[ACK] ");
  Serial.println(payload);
}

void flushPublishQueue() {
  if (!mqtt.connected() || queueSize == 0) return;
  if (!mqtt.publish(publishQueue[0].topic.c_str(), publishQueue[0].payload.c_str(), publishQueue[0].retained)) return;
  for (uint8_t i = 1; i < queueSize; ++i) publishQueue[i - 1] = publishQueue[i];
  --queueSize;
}

// ================================================================
// State transitions
// ================================================================
void cancelInput() {
  inputMode = INPUT_IDLE;
  inputBuffer = "";
  pendingUid = "";
  enrollmentUid = "";
}

void transitionLocked(const char *reason = "locked") {
  lockState = LOCKED;
  cancelInput();
  accessDoorOpened = false;
  applyOutputs();
  showState();
  publishEvent("lock", "", reason, "device");
  publishState();
}

void grantAccess(const String &uid, const char *result, const char *source) {
  uint32_t now = millis();
  lockState = UNLOCKED;
  cancelInput();
  unlockDeadline = now + RELOCK_MS;
  accessDoorOpened = stableDoorOpen;
  if (stableDoorOpen) doorOpenedAt = now;
  doorHeldRaised = false;
  failureCount = 0;
  lockoutLevel = 0;
  applyOutputs();
  showState();
  publishEvent("access", uid, result, source);
  publishState();
}

void triggerAlarm(const char *alarmType, const char *detail) {
  lockState = ALARM;
  cancelInput();
  applyOutputs();
  showState();
  publishAlarm(alarmType, detail);
  publishState();
}

void enterLockout() {
  if (lockState == ALARM) return;
  uint8_t index = lockoutLevel < LOCKOUT_BACKOFF_COUNT ? lockoutLevel : LOCKOUT_BACKOFF_COUNT - 1;
  uint32_t duration = LOCKOUT_BACKOFF_MS[index];
  if (lockoutLevel + 1 < LOCKOUT_BACKOFF_COUNT) ++lockoutLevel;
  failureCount = 0;
  lockState = LOCKOUT;
  cancelInput();
  lockoutDeadline = millis() + duration;
  applyOutputs();
  showState();
  char detail[48];
  snprintf(detail, sizeof(detail), "cooldown_ms=%lu", static_cast<unsigned long>(duration));
  publishAlarm("authentication_lockout", detail);
  publishState();
}

void registerFailure(const String &uid, const char *reason) {
  ++failureCount;
  publishEvent("access", uid, reason, "local");
  denyFeedback();
  showTemporary("TU CHOI", reason);
  if (lockState != ALARM && failureCount >= FAILURE_THRESHOLD) enterLockout();
  else publishState();
}

// Dung chung failureCount/enterLockout voi PIN nguoi dung: brute-force admin PIN
// bi khoa cham nhat cung nguong FAILURE_THRESHOLD, va ke ca cung ngan sach voi
// PIN nguoi dung nen thuc te chat hon.
void registerAdminFailure() {
  ++failureCount;
  publishEvent("admin", "", "wrong_admin_pin", "keypad");
  denyFeedback();
  showTemporary("SAI PIN", "Admin bi tu choi");
  if (lockState != ALARM && failureCount >= FAILURE_THRESHOLD) enterLockout();
  else publishState();
}

// ================================================================
// MQTT downlink
// ================================================================
bool knownCommand(const String &command) {
  return command == "unlock" || command == "clear_alarm" || command == "status" ||
         command == "reset_failures" || command == "enroll" || command == "revoke";
}

// No early exit: the loop cost must not depend on where the first mismatch is.
bool constantTimeEquals(const char *a, const char *b, size_t len) {
  volatile uint8_t diff = 0;
  for (size_t i = 0; i < len; i++) diff |= (uint8_t)a[i] ^ (uint8_t)b[i];
  return diff == 0;
}

constexpr size_t HMAC_SHA256_LEN = 32;
constexpr size_t HMAC_HEX_LEN = HMAC_SHA256_LEN * 2;

bool verifyCommandSignature(const String &message, const char *sigHex) {
  // Signature length is public; rejecting on it leaks nothing about the key.
  if (strlen(sigHex) != HMAC_HEX_LEN) return false;

  uint8_t digest[HMAC_SHA256_LEN];
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (mbedtls_md_hmac(info,
                      reinterpret_cast<const unsigned char *>(COMMAND_TOKEN), strlen(COMMAND_TOKEN),
                      reinterpret_cast<const unsigned char *>(message.c_str()), message.length(),
                      digest) != 0) {
    return false;
  }

  static const char hexDigits[] = "0123456789abcdef";
  char expected[HMAC_HEX_LEN + 1];
  for (size_t i = 0; i < HMAC_SHA256_LEN; i++) {
    expected[i * 2] = hexDigits[digest[i] >> 4];
    expected[i * 2 + 1] = hexDigits[digest[i] & 0x0F];
  }
  expected[HMAC_HEX_LEN] = '\0';
  return constantTimeEquals(expected, sigHex, HMAC_HEX_LEN);
}

void onMqttMessage(char *topic, byte *payload, unsigned int length) {
  if (String(topic) != topicCommand) return;

  String requestId = "unknown";
  String command = "unknown";
  if (length == 0 || length > 512) {
    publishAck(requestId, command, "rejected", "invalid_length");
    return;
  }

  StaticJsonDocument<640> doc;
  DeserializationError error = deserializeJson(doc, payload, length);
  if (error) {
    publishAck(requestId, command, "rejected", "invalid_json");
    return;
  }

  requestId = doc["request_id"] | "unknown";
  command = doc["cmd"] | "";
  const char *sig = doc["sig"] | "";
  uint32_t nonce = doc["nonce"] | 0;
  String uid = String(doc["uid"] | "");
  String pin = String(doc["pin"] | "");

  if (requestId.length() < 4 || requestId.length() > 64) {
    publishAck("invalid", command, "rejected", "invalid_request_id");
    return;
  }
  // Signed exactly as received (before normalisation) so the check covers what was on the wire.
  String signedMessage = requestId + "|" + command + "|" + String(nonce) + "|" + uid + "|" + pin;
  if (!verifyCommandSignature(signedMessage, sig)) {
    publishAck(requestId, command, "rejected", "authentication_failed");
    return;
  }
  if (!knownCommand(command)) {
    publishAck(requestId, command, "rejected", "unknown_command");
    return;
  }
  if (nonce == 0 || nonce <= lastCommandNonce) {
    publishAck(requestId, command, "rejected", "replayed_or_old_nonce");
    return;
  }

  if (command == "enroll") {
    uid.toUpperCase();
    if (!validUid(uid) || !validPin(pin)) {
      publishAck(requestId, command, "rejected", "invalid_uid_or_pin");
      return;
    }
  } else if (command == "revoke") {
    uid.toUpperCase();
    if (!validUid(uid)) {
      publishAck(requestId, command, "rejected", "invalid_uid");
      return;
    }
  }

  // Consume the nonce only after authentication, command and parameters are valid.
  lastCommandNonce = nonce;
  prefs.putULong("cmd_nonce", lastCommandNonce);

  if (command == "unlock") {
    // Emergency override on purpose: unlike clear_alarm and RFID+PIN, remote unlock
    // clears ALARM even with the door open. It must never do so silently.
    if (lockState == ALARM) {
      publishEvent("alarm_cleared_remote", "", stableDoorOpen ? "override_door_open" : "override", "node_red");
    }
    grantAccess("REMOTE", "remote_unlock", "node_red");
    publishAck(requestId, command, "accepted", "relay_energized");
  } else if (command == "clear_alarm") {
    if (lockState != ALARM) publishAck(requestId, command, "rejected", "not_in_alarm");
    else if (stableDoorOpen) publishAck(requestId, command, "rejected", "close_door_first");
    else {
      transitionLocked("alarm_cleared_remote");
      publishAck(requestId, command, "accepted", "alarm_cleared");
    }
  } else if (command == "status") {
    publishState();
    publishAck(requestId, command, "accepted", "state_published");
  } else if (command == "reset_failures") {
    failureCount = 0;
    lockoutLevel = 0;
    if (lockState == LOCKOUT) transitionLocked("lockout_reset_remote");
    else publishState();
    publishAck(requestId, command, "accepted", "failure_counter_reset");
  } else if (command == "enroll") {
    AddUserResult result = addUser(uid, pin);
    if (result == USER_FULL) publishAck(requestId, command, "rejected", "user_store_full");
    else if (result == USER_INVALID) publishAck(requestId, command, "rejected", "invalid_uid_or_pin");
    else {
      const char *resultText = result == USER_ADDED ? "enrolled" : "updated";
      publishEvent("admin", uid, resultText, "node_red");
      publishState();
      publishAck(requestId, command, "accepted", resultText);
    }
  } else if (command == "revoke") {
    if (!removeUser(uid)) publishAck(requestId, command, "rejected", "uid_not_found");
    else {
      publishEvent("admin", uid, "revoked", "node_red");
      publishState();
      publishAck(requestId, command, "accepted", "revoked");
    }
  }
}

void serviceWifi(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) return;
  if (!elapsed(now, lastWifiAttempt, WIFI_RETRY_MS)) return;
  lastWifiAttempt = now;
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.println("[WIFI] reconnecting");
}

void serviceMqtt(uint32_t now) {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (!elapsed(now, lastMqttAttempt, MQTT_RETRY_MS)) return;
  lastMqttAttempt = now;

  String clientId = "rfidlock-" + deviceId + "-" + String(esp_random() & 0xFFFF, HEX);
  bool connected;
  if (strlen(MQTT_USERNAME) > 0) {
    connected = mqtt.connect(clientId.c_str(), MQTT_USERNAME, MQTT_PASSWORD,
                             topicAvailability.c_str(), 1, true, "offline");
  } else {
    connected = mqtt.connect(clientId.c_str(), nullptr, nullptr,
                             topicAvailability.c_str(), 1, true, "offline");
  }

  if (!connected) {
    Serial.print("[MQTT] connect failed rc=");
    Serial.println(mqtt.state());
    return;
  }

  mqtt.subscribe(topicCommand.c_str(), 1);
  mqtt.publish(topicAvailability.c_str(), "online", true);
  Serial.println("[MQTT] connected");
  publishState();
}

// ================================================================
// Keypad and RFID
// ================================================================
String readUid() {
  String uid;
  for (byte i = 0; i < rfid.uid.size; ++i) {
    if (rfid.uid.uidByte[i] < 0x10) uid += '0';
    uid += String(rfid.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();
  return uid;
}

void beginUserPin(const String &uid) {
  pendingUid = uid;
  inputBuffer = "";
  inputMode = INPUT_USER_PIN;
  inputDeadline = millis() + PIN_TIMEOUT_MS;
  displayLines("NHAP PIN", "Bam # de xac nhan", "* de xoa");
}

void handleKey(char key) {
  inputDeadline = millis() + PIN_TIMEOUT_MS;

  switch (inputMode) {
    case INPUT_IDLE:
      if (key == 'A' && lockState == LOCKED) {
        inputMode = INPUT_ADMIN_PIN;
        inputBuffer = "";
        displayLines("ADMIN", "Nhap PIN + #");
      }
      break;

    case INPUT_USER_PIN:
      if (key == '#') {
        int user = findUser(pendingUid);
        String uid = pendingUid;
        if (user >= 0 && inputBuffer == userPins[user]) {
          // Cung dieu kien cua-phai-dong nhu clear_alarm tu xa: khong duoc am
          // tham xoa ALARM chi vi quet dung the + dung PIN trong khi cua con mo.
          if (lockState == ALARM && stableDoorOpen) {
            cancelInput();
            publishEvent("access", uid, "close_door_first", "rfid_pin");
            denyFeedback();
            showTemporary("DONG CUA TRUOC", "Chua the xoa canh bao");
          } else {
            if (lockState == ALARM) publishEvent("alarm_cleared_local", uid, "cleared", "rfid_pin");
            grantAccess(uid, "granted", "rfid_pin");
          }
        } else {
          cancelInput();
          registerFailure(uid, "wrong_pin");
        }
      } else if (key == '*') inputBuffer = "";
      else if (isdigit(static_cast<unsigned char>(key)) && inputBuffer.length() < 8) inputBuffer += key;
      break;

    case INPUT_ADMIN_PIN:
      if (key == '#') {
        if (inputBuffer == MASTER_PIN) {
          inputMode = INPUT_ADMIN_MENU;
          inputBuffer = "";
          adminMenuDeadline = millis() + ADMIN_SESSION_TIMEOUT_MS;
          displayLines("ADMIN", "B: them | C: xoa", "D: thoat");
        } else {
          cancelInput();
          registerAdminFailure();
        }
      } else if (key == '*') inputBuffer = "";
      else if (isdigit(static_cast<unsigned char>(key)) && inputBuffer.length() < 8) inputBuffer += key;
      break;

    case INPUT_ADMIN_MENU:
      if (key == 'B') {
        inputMode = INPUT_ENROLL_CARD;
        displayLines("THEM THE", "Quet the moi");
      } else if (key == 'C') {
        inputMode = INPUT_REVOKE_CARD;
        displayLines("XOA THE", "Quet the can xoa");
      } else if (key == 'D') {
        cancelInput();
        showState();
      }
      break;

    case INPUT_ENROLL_PIN:
      if (key == '#') {
        AddUserResult result = addUser(enrollmentUid, inputBuffer);
        String uid = enrollmentUid;
        cancelInput();
        if (result == USER_ADDED || result == USER_UPDATED) {
          const char *text = result == USER_ADDED ? "enrolled" : "updated";
          publishEvent("admin", uid, text, "keypad");
          publishState();
          showTemporary(result == USER_ADDED ? "DA THEM" : "DA CAP NHAT", uid);
        } else if (result == USER_FULL) {
          publishEvent("admin", uid, "store_full", "keypad");
          showTemporary("THAT BAI", "Bo nho da day");
        } else {
          showTemporary("THAT BAI", "PIN 4-8 chu so");
        }
      } else if (key == '*') inputBuffer = "";
      else if (isdigit(static_cast<unsigned char>(key)) && inputBuffer.length() < 8) inputBuffer += key;
      break;

    case INPUT_ENROLL_CARD:
    case INPUT_REVOKE_CARD:
      if (key == 'D' || key == '*') {
        cancelInput();
        showState();
      }
      break;

    default:
      break;
  }
}

void handleCard() {
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) return;
  String uid = readUid();
  Serial.print("[CARD] ");
  Serial.println(uid);

  if (inputMode == INPUT_ENROLL_CARD) {
    enrollmentUid = uid;
    inputBuffer = "";
    inputMode = INPUT_ENROLL_PIN;
    inputDeadline = millis() + PIN_TIMEOUT_MS;
    displayLines("THEM THE", uid, "Nhap PIN + #");
  } else if (inputMode == INPUT_REVOKE_CARD) {
    cancelInput();
    if (removeUser(uid)) {
      publishEvent("admin", uid, "revoked", "keypad");
      publishState();
      showTemporary("DA XOA", uid);
    } else {
      publishEvent("admin", uid, "uid_not_found", "keypad");
      showTemporary("KHONG CO THE", uid);
    }
  } else if (inputMode == INPUT_IDLE && lockState != LOCKOUT) {
    if (findUser(uid) >= 0) beginUserPin(uid);
    else registerFailure(uid, "unknown_card");
  }

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
}

// ================================================================
// Door service
// ================================================================
bool readDoorOpen() {
  return digitalRead(DOOR_PIN) == DOOR_OPEN_LEVEL;
}

void onDoorChanged(bool open, uint32_t now) {
  stableDoorOpen = open;
  publishEvent("door", "", open ? "opened" : "closed", "reed_switch");

  if (open) {
    doorOpenedAt = now;
    doorHeldRaised = false;
    if (lockState == UNLOCKED) accessDoorOpened = true;
    else triggerAlarm("forced_open", "door opened without active authorization");
  } else {
    doorOpenedAt = 0;
    doorHeldRaised = false;
    if (lockState == UNLOCKED && accessDoorOpened) transitionLocked("door_closed_after_access");
    else {
      publishState();
      if (transientUiDeadline == 0) showState();
    }
  }
}

void serviceDoor(uint32_t now) {
  bool sample = readDoorOpen();
  if (sample != rawDoorOpen) {
    rawDoorOpen = sample;
    rawDoorChangedAt = now;
  }
  if (rawDoorOpen != stableDoorOpen && elapsed(now, rawDoorChangedAt, DOOR_DEBOUNCE_MS)) {
    onDoorChanged(rawDoorOpen, now);
  }

  if (stableDoorOpen && lockState == UNLOCKED && !doorHeldRaised &&
      elapsed(now, doorOpenedAt, DOOR_HELD_MS)) {
    doorHeldRaised = true;
    triggerAlarm("door_held", "authorized door remained open too long");
  }
}

// ================================================================
// Setup and loop
// ================================================================
void setupTopics() {
  uint64_t chip = ESP.getEfuseMac();
  char id[13];
  snprintf(id, sizeof(id), "%04X%08X",
           static_cast<uint16_t>(chip >> 32), static_cast<uint32_t>(chip));
  deviceId = id;
  topicRoot = String(MQTT_TOPIC_PREFIX) + "/" + deviceId;
  topicState = topicRoot + "/state";
  topicEvent = topicRoot + "/event";
  topicAlarm = topicRoot + "/alarm";
  topicCommand = topicRoot + "/cmd";
  topicAck = topicRoot + "/ack";
  topicAvailability = topicRoot + "/availability";
}

void setup() {
  Serial.begin(115200);
  pinMode(DOOR_PIN, INPUT);
  pinMode(LOCK_OUTPUT_PIN, OUTPUT);
  ledcSetup(LOCK_SERVO_LEDC_CHANNEL, SERVO_PWM_HZ, SERVO_PWM_BITS);
  ledcAttachPin(LOCK_SERVO_PIN, LOCK_SERVO_LEDC_CHANNEL);
  pinMode(ALARM_LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);

  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  oledReady = oled.begin(SSD1306_SWITCHCAPVCC, 0x3C);

  SPI.begin();
  rfid.PCD_Init();

  prefs.begin("rfidlock", false);
  loadUsers();
  lastCommandNonce = prefs.getULong("cmd_nonce", 0);
  setupTopics();

  rawDoorOpen = readDoorOpen();
  stableDoorOpen = rawDoorOpen;
  rawDoorChangedAt = millis();
  if (stableDoorOpen) doorOpenedAt = millis();

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(768);
  mqtt.setKeepAlive(60);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiAttempt = millis();

  lockState = LOCKED;
  applyOutputs();
  showState();

  Serial.println("[BOOT] RFID Smart Lock v3 ready");
  Serial.print("[DEVICE] ");
  Serial.println(deviceId);
  Serial.print("[TOPIC_ROOT] ");
  Serial.println(topicRoot);
  Serial.print("[RFID_VERSION] 0x");
  Serial.println(rfid.PCD_ReadRegister(MFRC522::VersionReg), HEX);

  publishEvent("boot", "", "ready", "device");
  publishState();
  if (stableDoorOpen) triggerAlarm("boot_door_open", "door was open at startup");
}

void loop() {
  uint32_t now = millis();

  serviceWifi(now);
  serviceMqtt(now);
  mqtt.loop();
  flushPublishQueue();
  serviceDoor(now);

  if (lockState == LOCKOUT && deadlineReached(now, lockoutDeadline)) {
    transitionLocked("lockout_expired");
  }
  if (lockState == UNLOCKED && !stableDoorOpen && deadlineReached(now, unlockDeadline)) {
    transitionLocked("unlock_timeout");
  }

  if (inputMode != INPUT_IDLE && inputMode != INPUT_ADMIN_MENU && deadlineReached(now, inputDeadline)) {
    if (inputMode == INPUT_USER_PIN) publishEvent("access", pendingUid, "pin_timeout", "keypad");
    else publishEvent("admin", "", "input_timeout", "keypad");
    cancelInput();
    showTemporary("HET THOI GIAN", "Thu lai thao tac");
  }
  if (inputMode == INPUT_ADMIN_MENU && deadlineReached(now, adminMenuDeadline)) {
    publishEvent("admin", "", "session_timeout", "keypad");
    cancelInput();
    showTemporary("HET PHIEN ADMIN", "Thu lai tu dau");
  }

  if (transientUiDeadline != 0 && deadlineReached(now, transientUiDeadline)) {
    transientUiDeadline = 0;
    showState();
    applyOutputs();
  }

  char key = keypad.getKey();
  if (key) handleKey(key);
  if (lockState != LOCKOUT) handleCard();

  if (elapsed(now, lastHeartbeat, STATE_HEARTBEAT_MS)) {
    lastHeartbeat = now;
    publishState();
  }
}

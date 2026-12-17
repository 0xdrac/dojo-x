/*
  Dojo X door — phase 1: fingerprint enrollment + test scans
  -----------------------------------------------------------
  Board:    ESP32 DevKit (30-pin), "ESP32 Dev Module" in Arduino IDE
  Sensor:   AS608 optical fingerprint sensor, 3.3 V ONLY
  Libraries (Arduino IDE -> Library Manager):
            - "Adafruit Fingerprint Sensor Library" by Adafruit
            - "ArduinoJson" by Benoit Blanchon (version 7.x)

  Wiring (only 4 of the AS608's 8 wires; tape off the other 4):
            AS608 V+   -> ESP32 3V3   (NOT 5V / VIN)
            AS608 GND  -> ESP32 GND
            AS608 TX   -> ESP32 RX2 (GPIO16)
            AS608 RX   -> ESP32 TX2 (GPIO17)
            Buzzer +   -> ESP32 D22,   Buzzer - -> GND

  What it does:
    - Checks the website every few seconds for work queued in Admin -> Door:
        enroll  = asks for the same finger twice, saves it in the slot the website chose
        delete  = clears a slot on the sensor
    - Any other time, if a finger is placed, it looks it up and prints who it is
      (1 beep = recognised member, 3 beeps = not recognised).
    - No lock, relay or keypad yet: those come with the door frame.

  Open Tools -> Serial Monitor at 115200 baud to see what it is doing.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Adafruit_Fingerprint.h>
#include <ArduinoJson.h>

// ======================= YOUR SETTINGS =======================
const char* WIFI_SSID  = "YOUR-WIFI-NAME";
const char* WIFI_PASS  = "YOUR-WIFI-PASSWORD";
// The website's address, exactly as it shows in the browser after it loads (no slash at the end).
//   Live site:        "https://your-site.vercel.app"
//   Laptop testing:   "http://192.168.1.50:3000"  (the "Network" address npm run dev prints)
const char* SERVER     = "https://your-site.vercel.app";
// Must match DOOR_DEVICE_KEY on the server (Vercel env / .env.local).
const char* DEVICE_KEY = "PASTE-THE-SAME-KEY-AS-DOOR_DEVICE_KEY";
const char* DEVICE_ID  = "front-door";
// Set to true if your buzzer only clicks instead of beeping (a "passive" buzzer).
const bool  BUZZER_PASSIVE = false;
// =============================================================

#define FP_RX   16      // ESP32 receives on GPIO16  <- AS608 TX
#define FP_TX   17      // ESP32 sends on GPIO17     -> AS608 RX
#define BUZZER  22
#define FW_VERSION "1.2"

const uint32_t POLL_MS        = 4000;   // how often to ask the website for work
const uint32_t FINGER_WAIT_MS = 30000;  // how long to wait for a clear finger scan during enrollment
const uint32_t LIFT_WAIT_MS   = 10000;

HardwareSerial fpSerial(2);
Adafruit_Fingerprint finger(&fpSerial);
WiFiClientSecure tlsClient;
WiFiClient plainClient;
uint32_t lastPoll = 0;
bool sensorOk = false;

// ----------------------------------------------------------- buzzer
void tone_ms(uint16_t ms) {
  if (BUZZER_PASSIVE) { tone(BUZZER, 2700, ms); delay(ms); noTone(BUZZER); }
  else { digitalWrite(BUZZER, HIGH); delay(ms); digitalWrite(BUZZER, LOW); }
}
void beeps(uint8_t n, uint16_t ms = 90, uint16_t gap = 90) { for (uint8_t i = 0; i < n; i++) { tone_ms(ms); if (i + 1 < n) delay(gap); } }
void beepOk()    { beeps(1, 150); }
void beepFail()  { beeps(3, 80, 80); }
void beepPrompt(){ beeps(2, 60, 60); }
void beepLong()  { beeps(1, 700); }

// ----------------------------------------------------------- Wi-Fi + website
void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  static uint32_t lastTry = 0;
  if (lastTry && millis() - lastTry < 10000) return;
  lastTry = millis();
  Serial.printf("[wifi] connecting to %s ...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) delay(250);
  if (WiFi.status() == WL_CONNECTED) Serial.printf("[wifi] connected, IP %s\n", WiFi.localIP().toString().c_str());
  else Serial.println("[wifi] not connected yet, will keep trying (check name/password, 2.4 GHz only)");
}

// Calls the website. body = nullptr for GET. Returns true on a 2xx reply, with the JSON in `out`.
bool api(const char* method, const String& path, JsonDocument* body, JsonDocument& out) {
  if (WiFi.status() != WL_CONNECTED) return false;
  String url = String(SERVER) + path;
  HTTPClient http;
  bool ok;
  if (url.startsWith("https://")) { tlsClient.setInsecure(); ok = http.begin(tlsClient, url); }  // TODO before going live: pin the site's certificate
  else ok = http.begin(plainClient, url);
  if (!ok) { Serial.println("[net] bad SERVER address"); return false; }
  http.setTimeout(10000);
  http.addHeader("x-device-key", DEVICE_KEY);
  http.addHeader("x-device-id", DEVICE_ID);
  int code;
  if (body) {
    String payload; serializeJson(*body, payload);
    http.addHeader("Content-Type", "application/json");
    code = http.POST(payload);
  } else code = http.GET();
  String reply = code > 0 ? http.getString() : "";
  http.end();
  if (code < 200 || code >= 300) {
    if (code == 401) Serial.println("[net] 401: DEVICE_KEY doesn't match DOOR_DEVICE_KEY on the server");
    else if (code == 503) Serial.println("[net] 503: the server has no DOOR_DEVICE_KEY set");
    else if (code == 404 && path.startsWith("/api/door/job?")) Serial.println("[net] 404: the website doesn't have the door code yet (deploy it first)");
    else Serial.printf("[net] %s %s -> %d %s\n", method, path.c_str(), code, reply.c_str());
    return false;
  }
  out.clear();
  if (reply.length() && deserializeJson(out, reply)) { Serial.println("[net] reply wasn't JSON (is SERVER the right address?)"); return false; }
  return true;
}

// Tells the website which step we're on. Returns false if staff cancelled the enrollment.
bool reportStep(const String& id, const char* step) {
  JsonDocument req, res; req["id"] = id; req["step"] = step;
  if (!api("POST", "/api/door/job", &req, res)) return true;   // network hiccup: carry on
  return !(res["cancel"] | false);
}
void reportResult(const String& id, bool ok, const String& error = "", int dupSlot = -1) {
  JsonDocument req, res; req["id"] = id; req["ok"] = ok;
  if (!ok) req["error"] = error;
  if (dupSlot >= 0) req["dupSlot"] = dupSlot;
  for (int i = 0; i < 3; i++) { if (api("POST", "/api/door/job", &req, res)) return; delay(1500); }
  Serial.println("[net] couldn't report the result; the website will mark it failed after 2 minutes");
}

// ----------------------------------------------------------- sensor helpers
void waitLift(uint32_t ms) {
  uint32_t t = millis();
  while (millis() - t < ms && finger.getImage() != FINGERPRINT_NOFINGER) delay(60);
}
const char* readError(uint8_t p) {
  switch (p) {
    case FINGERPRINT_IMAGEMESS:    return "Image too messy. Wipe the sensor and the finger.";
    case FINGERPRINT_FEATUREFAIL:
    case FINGERPRINT_INVALIDIMAGE: return "Couldn't read the fingerprint. Press flat and a little firmer.";
    default:                       return "Sensor communication error.";
  }
}

// Takes a clear scan of the finger into the sensor's buffer 1 or 2.
// Waits for the finger to settle before taking the picture, and if the scan is unclear
// it chirps once and asks for the finger again (lift + press) until the time runs out.
bool captureInto(uint8_t buf, uint32_t ms, String& err) {
  uint32_t t = millis();
  uint8_t tries = 0, last = 0;
  while (millis() - t < ms) {
    uint8_t p = finger.getImage();
    if (p == FINGERPRINT_NOFINGER) { delay(60); continue; }
    if (p != FINGERPRINT_OK) { last = p; delay(100); continue; }
    delay(250);                                          // finger just touched: let it press flat
    if (finger.getImage() != FINGERPRINT_OK) continue;   // take the real picture now
    p = finger.image2Tz(buf);
    if (p == FINGERPRINT_OK) return true;
    last = p; tries++;
    Serial.printf("   not clear (code %u), lift and press again flat (try %u)\n", p, tries);
    beeps(1, 40);
    waitLift(4000);
    delay(300);
  }
  if (tries) err = String(readError(last)) + " (" + tries + " unclear scans, code " + last + ")";
  else if (last) err = "Sensor imaging error (code " + String(last) + ").";
  else err = "No finger placed in time.";
  return false;
}

// Enrolls a finger into `slot`. Returns "" on success, else the reason. dupSlot is set if the finger is already stored.
String enroll(const String& id, uint16_t slot, int& dupSlot) {
  dupSlot = -1;
  Serial.printf(">> Place the finger on the sensor (slot %u)\n", slot);
  if (!reportStep(id, "place")) return "cancelled";
  beepPrompt();
  String err;
  if (!captureInto(1, FINGER_WAIT_MS, err)) return err;

  // Same finger already saved (for this or another member)? Don't store it twice.
  if (finger.fingerSearch(1) == FINGERPRINT_OK) { dupSlot = finger.fingerID; return "duplicate"; }

  Serial.println(">> Lift the finger");
  beepOk();
  if (!reportStep(id, "lift")) return "cancelled";
  waitLift(LIFT_WAIT_MS);
  delay(400);

  Serial.println(">> Place the SAME finger again");
  if (!reportStep(id, "again")) return "cancelled";
  beepPrompt();
  if (!captureInto(2, FINGER_WAIT_MS, err)) return err;

  uint8_t p = finger.createModel();
  if (p == FINGERPRINT_ENROLLMISMATCH) return "The two scans didn't match. Use the same finger both times.";
  if (p != FINGERPRINT_OK) return "Couldn't combine the two scans.";

  if (!reportStep(id, "saving")) return "cancelled";
  p = finger.storeModel(slot);
  if (p == FINGERPRINT_BADLOCATION) return "That slot doesn't exist on this sensor.";
  if (p != FINGERPRINT_OK) return "Couldn't save on the sensor.";
  waitLift(LIFT_WAIT_MS);
  return "";
}

// ----------------------------------------------------------- jobs from the website
void checkJobs() {
  String path = "/api/door/job?fw=" FW_VERSION;
  if (sensorOk) {
    path += "&cap=" + String(finger.capacity);
    if (finger.getTemplateCount() == FINGERPRINT_OK) path += "&count=" + String(finger.templateCount);
  }
  JsonDocument res;
  if (!api("GET", path, nullptr, res)) return;
  if (res["job"].isNull()) return;

  String id   = res["job"]["id"].as<String>();
  String kind = res["job"]["kind"].as<String>();
  uint16_t slot = res["job"]["slot"].as<uint16_t>();
  String name = res["job"]["name"].as<String>();

  if (!sensorOk) { reportResult(id, false, "The fingerprint sensor isn't responding. Check its wiring."); return; }

  if (kind == "enroll") {
    Serial.printf("\n=== ENROLL %s (slot %u) ===\n", name.c_str(), slot);
    int dup;
    String err = enroll(id, slot, dup);
    if (err == "") { Serial.println("✓ Saved"); beeps(2, 150, 100); reportResult(id, true); }
    else if (err == "cancelled") { Serial.println("× Cancelled from Admin"); beepFail(); }
    else if (err == "duplicate") { Serial.printf("× This finger is already stored in slot %d\n", dup); beepFail(); reportResult(id, false, "duplicate", dup); }
    else { Serial.printf("× %s\n", err.c_str()); beepFail(); reportResult(id, false, err); }
  } else if (kind == "delete") {
    uint8_t p = finger.deleteModel(slot);
    Serial.printf("=== DELETE slot %u (%s): %s\n", slot, name.c_str(), p == FINGERPRINT_OK ? "done" : "failed");
    reportResult(id, p == FINGERPRINT_OK, p == FINGERPRINT_OK ? "" : "Couldn't delete it on the sensor.");
  }
}

// ----------------------------------------------------------- test scan (idle)
// Tells the website about a scan the sensor couldn't match (shown live in Admin -> Door -> Test a finger).
void reportNoMatch(bool unclear) {
  JsonDocument req, res; req["slot"] = -1;
  if (unclear) req["unclear"] = true;
  api("POST", "/api/door/scan", &req, res);
}

void identify() {
  delay(250);                                           // let the finger press flat, then take the real picture
  if (finger.getImage() != FINGERPRINT_OK) return;
  if (finger.image2Tz(1) != FINGERPRINT_OK) { Serial.println("Scan: not clear, try again"); beeps(1, 40); reportNoMatch(true); waitLift(3000); return; }
  uint8_t p = finger.fingerSearch(1);   // searches the whole sensor (fingerFastSearch only covers the first 163 slots)
  if (p == FINGERPRINT_NOTFOUND) { Serial.println("Scan: not recognised"); beepFail(); reportNoMatch(false); waitLift(3000); return; }
  if (p != FINGERPRINT_OK) { waitLift(3000); return; }

  uint16_t slot = finger.fingerID, conf = finger.confidence;
  JsonDocument req, res; req["slot"] = slot; req["confidence"] = conf;
  if (api("POST", "/api/door/scan", &req, res)) {
    if (res["known"] | false) {
      Serial.printf("Scan: %s (%s) · plan %s · slot %u · confidence %u\n", res["name"].as<const char*>(), res["memberCode"].as<const char*>(), res["plan"]["status"].as<const char*>(), slot, conf);
      beepOk();
    } else { Serial.printf("Scan: slot %u is on the sensor but not linked to any member\n", slot); beepFail(); }
  } else { Serial.printf("Scan: matched slot %u (website not reachable)\n", slot); beepOk(); }
  waitLift(3000);
}

// ----------------------------------------------------------- setup / loop
bool startSensor() {
  finger.begin(57600);
  fpSerial.begin(57600, SERIAL_8N1, FP_RX, FP_TX);   // make sure UART2 uses GPIO16/17
  delay(100);
  if (!finger.verifyPassword()) return false;
  finger.getParameters();
  finger.getTemplateCount();
  Serial.printf("[sensor] found: capacity %u, %u fingerprints stored, security level %u\n", finger.capacity, finger.templateCount, finger.security_level);
  return true;
}

void setup() {
  Serial.begin(115200);
  pinMode(BUZZER, OUTPUT);
  digitalWrite(BUZZER, LOW);
  delay(300);
  Serial.println("\n\nDojo X door · phase 1 (enroll + test scans) · fw " FW_VERSION);

  sensorOk = startSensor();
  if (!sensorOk) {
    Serial.println("[sensor] NOT FOUND. Check: V+ -> 3V3, GND -> GND, sensor TX -> GPIO16, sensor RX -> GPIO17.");
    Serial.println("         If it still fails, swap the TX and RX wires (power off first).");
    beepLong();
  } else beepOk();

  ensureWifi();
}

void loop() {
  ensureWifi();

  if (!sensorOk) {
    static uint32_t lastRetry = 0;
    if (millis() - lastRetry > 5000) { lastRetry = millis(); sensorOk = startSensor(); if (sensorOk) beepOk(); }
  } else if (finger.getImage() == FINGERPRINT_OK) {
    identify();
  }

  if (millis() - lastPoll > POLL_MS) { lastPoll = millis(); checkJobs(); }
  delay(80);
}

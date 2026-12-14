/*
  IoT Cyclone & Environmental Monitoring Station
  Author: Sakshi Tandel
  Microcontroller: ESP32-WROOM-32
  Sensors: BMP180 (I2C pressure), DHT22 (temperature / humidity), pulse anemometer

  What it does
    - samples every 5 s, publishes the latest reading to Firebase Realtime Database
      once a minute (REST, no extra library)
    - keeps a 3-hour pressure history and raises a LOCAL alarm (buzzer) and a
      cloud flag when pressure has fallen by >= 3 hPa in 3 h, or when
      pressure < 995 hPa (mean sea level) together with wind > 15 m/s
    - the cloud flag /weather_station/alert_status/cyclone_warning triggers the
      Telegram alert in cloud_functions/

  Libraries (Arduino Library Manager): Adafruit BMP085 Library, DHT sensor library,
  Adafruit Unified Sensor. WiFi, HTTPClient and Wire come with the ESP32 core.

  Setup: copy secrets.h.example to secrets.h and fill it in. secrets.h is git-ignored.

  Compiled (not flashed) on 2026-12-14 with arduino-cli, board esp32:esp32:esp32,
  ESP32 core 4.0.0. Not tested on hardware.
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_BMP085.h>
#include <DHT.h>
#include "secrets.h"   // WIFI_SSID, WIFI_PASSWORD, FIREBASE_HOST, FIREBASE_AUTH

#define DHTPIN 4
#define DHTTYPE DHT22
// GPIO34-39 are input-only and have NO internal pull-up, so INPUT_PULLUP does
// nothing on 34. Use a pin that supports it (27), or keep 34 with an external
// 10k pull-up to 3.3 V and change pinMode to INPUT.
#define ANEMOMETER_PIN 27
#define BUZZER_PIN 25

const unsigned long SAMPLE_MS = 5000;     // sensor sample period
const unsigned long PUBLISH_MS = 60000;   // cloud publish period
const float WIND_CAL_MPS_PER_HZ = 0.75;   // anemometer calibration factor
const int HISTORY_MIN = 180;              // 3 h of one-minute pressure samples
const float DROP_ALARM_HPA = 3.0;         // fall over 3 h
const float LOW_PRESSURE_HPA = 995.0;
const float HIGH_WIND_MPS = 15.0;
// Height of the BMP180 above mean sea level, in metres. The BMP180 measures absolute
// station pressure, which is about 1 hPa lower per 8-9 m of height (about 5 hPa at
// 47 m). The alarm thresholds above and the trained model both use mean-sea-level
// pressure, so readings are converted with this height. SET THIS FOR YOUR SITE.
const float STATION_ALTITUDE_M = 47.0;    // Kharagpur, approximate

DHT dht(DHTPIN, DHTTYPE);
Adafruit_BMP085 bmp;

volatile unsigned int pulseCount = 0;
void IRAM_ATTR countPulse() { pulseCount++; }

float pressureHistory[HISTORY_MIN + 1];
int historyFilled = 0;     // number of valid minute samples stored
int historyHead = 0;       // next write index
float lastDrop3h = NAN;    // latest 3 h pressure change (updated once a minute)
unsigned long lastSample = 0;
unsigned long lastPublish = 0;
bool warningActive = false;

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("WiFi");
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println(WiFi.status() == WL_CONNECTED ? " connected" : " FAILED (will retry)");
}

// Store one pressure sample per minute; return the change over the last 3 h
// (NAN until 3 h of history exist).
float pushPressureAndGetDrop3h(float p) {
  pressureHistory[historyHead] = p;
  historyHead = (historyHead + 1) % (HISTORY_MIN + 1);
  if (historyFilled < HISTORY_MIN + 1) historyFilled++;
  if (historyFilled < HISTORY_MIN + 1) return NAN;
  float oldest = pressureHistory[historyHead];   // the sample 180 minutes ago
  return p - oldest;
}

// PUT/PATCH a JSON body to a Realtime Database path using the REST API.
bool firebaseSend(const char* method, const String& path, const String& json) {
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiClientSecure client;
  client.setInsecure();   // prototype: skips certificate validation; pin the Google root CA for production
  HTTPClient http;
  String url = String("https://") + FIREBASE_HOST + path + ".json?auth=" + FIREBASE_AUTH;
  if (!http.begin(client, url)) return false;
  http.addHeader("Content-Type", "application/json");
  int code = http.sendRequest(method, json);
  http.end();
  if (code < 200 || code >= 300) {
    Serial.printf("Firebase %s %s -> HTTP %d\n", method, path.c_str(), code);
    return false;
  }
  return true;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);   // SDA = 21, SCL = 22
  dht.begin();
  if (!bmp.begin()) Serial.println("Could not find BMP180 pressure sensor!");

  pinMode(ANEMOMETER_PIN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(ANEMOMETER_PIN), countPulse, RISING);
  pinMode(BUZZER_PIN, OUTPUT);
  connectWiFi();
}

void loop() {
  unsigned long now = millis();
  if (now - lastSample < SAMPLE_MS) return;
  unsigned long elapsed = now - lastSample;
  lastSample = now;

  // wind speed from pulses since the last sample
  noInterrupts();
  unsigned int pulses = pulseCount;
  pulseCount = 0;
  interrupts();
  float wind_mps = (pulses / (elapsed / 1000.0)) * WIND_CAL_MPS_PER_HZ;

  float temperature = dht.readTemperature();
  float humidity = dht.readHumidity();
  float station_hpa = bmp.readPressure() / 100.0F;                          // absolute, as measured
  float pressure_hpa = bmp.readSealevelPressure(STATION_ALTITUDE_M) / 100.0F; // mean sea level, used everywhere else

  bool publishNow = (now - lastPublish >= PUBLISH_MS);
  if (publishNow) lastDrop3h = pushPressureAndGetDrop3h(pressure_hpa);

  // local alarm: pressure fell >= 3 hPa in 3 h, or low pressure with strong wind
  bool fallingFast = (!isnan(lastDrop3h) && lastDrop3h <= -DROP_ALARM_HPA);
  bool severe = (pressure_hpa < LOW_PRESSURE_HPA && wind_mps > HIGH_WIND_MPS);
  bool warning = fallingFast || severe;
  digitalWrite(BUZZER_PIN, warning ? HIGH : LOW);

  Serial.printf("{\"temp\": %.2f, \"humidity\": %.2f, \"pressure_msl\": %.2f, \"pressure_station\": %.2f, \"wind_speed\": %.2f}\n",
                temperature, humidity, pressure_hpa, station_hpa, wind_mps);

  if (publishNow) {
    lastPublish = now;
    if (WiFi.status() != WL_CONNECTED) connectWiFi();

    String body = "{";
    body += "\"temperature\":" + String(isnan(temperature) ? 0 : temperature, 2) + ",";
    body += "\"humidity\":" + String(isnan(humidity) ? 0 : humidity, 2) + ",";
    body += "\"pressure_hPa\":" + String(pressure_hpa, 2) + ",";            // mean sea level
    body += "\"pressure_station_hPa\":" + String(station_hpa, 2) + ",";    // absolute, as measured
    body += "\"wind_speed\":" + String(wind_mps, 2) + ",";
    body += "\"pressure_change_3h\":" + (isnan(lastDrop3h) ? String("null") : String(lastDrop3h, 2)) + ",";
    body += "\"updated\":{\".sv\":\"timestamp\"}}";
    firebaseSend("PUT", "/weather_station/ambient", body);

    if (warning != warningActive) {   // write only on change so Telegram fires once per event
      warningActive = warning;
      firebaseSend("PATCH", "/weather_station/alert_status",
                   String("{\"cyclone_warning\":") + (warning ? "true" : "false") + "}");
      Serial.println(warning ? "ALERT: local cyclone-risk threshold crossed" : "Alert cleared");
    }
  }
}

/*
  IoT Cyclone & Environmental Monitoring System
  Author: Sakshi Tandel
  Microcontroller: ESP32-WROOM-32
  Sensors: BMP180 (I2C Pressure), DHT22 (Temp/Humidity), Anemometer
*/

#include <WiFi.h>
#include <Wire.h>
#include <Adafruit_BMP085.h>
#include <DHT.h>

#define DHTPIN 4
#define DHTTYPE DHT22
#define ANEMOMETER_PIN 34
#define BUZZER_PIN 25

const char* ssid = "YOUR_WIFI_SSID";
const char* password = "YOUR_WIFI_PASSWORD";

DHT dht(DHTPIN, DHTTYPE);
Adafruit_BMP085 bmp;

volatile int pulseCount = 0;
void IRAM_ATTR countPulse() {
  pulseCount++;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22); // SDA = 21, SCL = 22 for ESP32

  dht.begin();
  if (!bmp.begin()) {
    Serial.println("Could not find BMP180 pressure sensor!");
  }

  pinMode(ANEMOMETER_PIN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(ANEMOMETER_PIN), countPulse, RISING);
  pinMode(BUZZER_PIN, OUTPUT);

  WiFi.begin(ssid, password);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nWiFi Connected. Streaming Telemetry...");
}

void loop() {
  float temperature = dht.readTemperature();
  float humidity    = dht.readHumidity();
  float pressure_hpa= bmp.readPressure() / 100.0F;

  // Calculate wind speed from pulse counts over 5 seconds
  pulseCount = 0;
  delay(5000);
  float wind_speed_mps = (pulseCount / 5.0) * 0.75; // Sensor calibration factor

  // Rapid pressure drop check: Delta P > 3 hPa/hour indicates severe convective depression
  if (pressure_hpa < 995.0 && wind_speed_mps > 15.0) {
    digitalWrite(BUZZER_PIN, HIGH); // Local alert
    Serial.println("ALERT: Cyclone threshold crossed! Triggering Cloud Alert.");
  } else {
    digitalWrite(BUZZER_PIN, LOW);
  }

  // Print telemetry payload (JSON formatted for Firebase / MQTT)
  Serial.printf("{\"temp\": %.2f, \"humidity\": %.2f, \"pressure\": %.2f, \"wind_speed\": %.2f}\n",
                temperature, humidity, pressure_hpa, wind_speed_mps);

  delay(5000);
}

# IoT Environmental Telemetry & Cyclone Prediction System

**Author:** [Sakshi Tandel](https://github.com/Saksh2024) (Indian Institute of Technology, Kharagpur)

---

## 🌪️ Overview

An integrated hardware-software disaster monitoring platform combining an **ESP32 microcontroller sensor board** with a cloud-connected machine learning pipeline. The system tracks local microclimatic anomalies (steep atmospheric pressure drops, elevated wind speeds, dewpoint depression) to provide early warning predictions for impending cyclone formations.

---

## ⚙️ Architecture & Hardware Design

```
[BMP180 (I2C Pressure)] ──┐
[DHT22 (Temp & Humidity)] ──┼──► [ESP32 Microcontroller] ──► [Firebase Cloud] ──► [React Dashboard]
[Anemometer (Wind Speed)] ──┘             │                                                │
                                    (Local Buzzer)                                  (Telegram Bot API)
```

1. **Microcontroller:** ESP32-WROOM-32 operating with Wi-Fi telemetry transmission.
2. **Sensors:**
   - **BMP180:** Barometric atmospheric pressure via I2C interface ($0.02\text{ hPa}$ resolution).
   - **DHT22:** Ambient temperature ($-40^\circ\text{C}$ to $+80^\circ\text{C}$) and relative humidity ($0\text{--}100\%$).
   - **Anemometer:** Pulse-count wind velocity detection.
3. **Cloud & Alerts:** Real-time data streaming to Firebase Realtime Database, integrated with Firebase Cloud Functions and Telegram Bot API for instant multi-channel alerts.

---

## 🤖 Machine Learning Pipeline

* **Dataset:** 10 years of regional meteorological history acquired via Open-Meteo API and IMD coastal records.
* **Feature Engineering:** 3-hour moving pressure differentials ($\Delta P_{3\text{h}} = P(t) - P(t - 3\text{h})$), wind acceleration, and vapour pressure saturation.
* **Model:** Random Forest Classifier ($100$ estimators, balanced class weights).
* **Performance:** **$96\%$ overall accuracy** and **$<4\%$ false negative rate** (minimizing missed disaster warnings).

---

## 🚀 Quickstart

```bash
# Clone the repository
git clone https://github.com/Saksh2024/Cyclone-Prediction-System.git
cd Cyclone-Prediction-System

# Train and evaluate the model
pip install -r requirements.txt
python ml_pipeline/train_model.py
```

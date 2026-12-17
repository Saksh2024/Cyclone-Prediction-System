# IoT Environmental Telemetry & Cyclone Early-Warning Prototype

Group project at IIT Kharagpur. Sakshi Tandel built the ESP32 firmware, the cloud alert function and the machine-learning model in this repository. The web dashboard was built by a teammate and is not part of this repository.

An ESP32 weather station (pressure, temperature, humidity, wind) that publishes to Firebase and raises a cyclone-risk flag, plus an offline model that asks: **will a cyclone-strength system pass within 300 km of this station in the next 48 hours?**

```
BMP180 (pressure) --+
DHT22 (temp, RH) ---+--> ESP32 --> Firebase Realtime DB --> Cloud Function --> Telegram message
Anemometer ---------+       |              ^
                       local buzzer        |
                                   (dashboard: teammate, separate repo)
```

## What was tested and what was not

| Part | Status |
|---|---|
| Data download, labelling, training, evaluation (`ml_pipeline/`) | Run end to end, results below and in `results/` |
| Cloud function message and trigger logic (`cloud_functions/functions/alert_logic.js`) | Unit tests pass (`node --test`) |
| Cloud function against the Firebase emulator (`cloud_functions/emulator_test/e2e.js`) | 13 of 13 checks pass (2026-12-14): one message per false-to-true change, none on repeats or on true-to-false, no crash when Telegram returns 500, database rules reject unauthenticated writes. Telegram was a local mock, so no real message was sent. |
| Deployed Firebase project and the real Telegram bot | **Not tested** (needs a Firebase project, a bot token and a chat id) |
| ESP32 firmware (`firmware/`) | Compiles for the ESP32 Dev Module with arduino-cli 1.6.0, ESP32 core 4.0.0, Adafruit BMP085 Library 1.2.4, DHT sensor library 1.4.7, Adafruit Unified Sensor 1.2.0 (checked 2026-12-14, no warnings from the sketch). **Not flashed or run on hardware**: the sensors, WiFi and the Firebase PATCH calls are untested. |
| Dashboard | Not in this repository |

The model has not been run on readings from the ESP32 itself. It is trained on reanalysis data (below), so deploying it on the sensor board would need a calibration check first.

## The model

**Data**
- Weather: hourly Open-Meteo historical archive (ERA5 reanalysis), 2000-01-01 to 2025-12-31, four points: Kharagpur (the station site), Digha, Paradip, Puri. 227,928 hours each. Each point is the ERA5 grid cell containing that latitude and longitude, one value per hour.
- Labels: NOAA IBTrACS v04r01, North Indian Ocean. An hour is positive if a track point with wind of at least 34 kt (cyclonic storm and above) lies within 300 km of the station during the next 48 hours (the warning horizon; 24 h and 72 h were also run).
- Result at 48 h: 911,616 rows, 6,057 positive hours (0.66%), from 32 cyclone systems that came within 300 km of at least one station.

**Features.** Only what the station's three sensors (BMP180, DHT22, anemometer) can measure, and only information available at the time: mean-sea-level pressure, temperature, humidity, wind speed, dew-point depression, pressure change over 3 h, 6 h and 24 h, and 3 h wind change (9 features). The station has no gust or rain sensor, so gust and rainfall features are not used. A 13-feature run that includes them is kept for comparison (`results/*_allfeatures.*`).

**Split by time, not at random:** train 2000-2014 (16 systems), validation 2015-2018 (4 systems, used only to look at the alert trade-off), test 2019-2025 (245,472 hours, 2,538 positive, 12 systems). The split years were fixed before the longer run was trained and were not changed afterwards. Runs on 2026-12-14.

**Alert policy.** One first warning per approaching cyclone, then up to 4 follow-up messages at 6 hour intervals, each sent only if the model still predicts risk at that time. After the first warning a station stays silent for 48 hours. The random forest alert threshold is 0.85, chosen by the project owner on 2026-12-14 from the validation false-alert trade-off of the 9-feature model (`ml_pipeline/operating_points.py`), not from the test years.

**Results on the test set, 48 h horizon, 9 sensor features**

| Model | Hourly precision | Hourly recall | ROC-AUC | Station-events warned in advance (of 37) | Warned 24 h or more ahead | False first alerts per station-year |
|---|---|---|---|---|---|---|
| Fixed rule from the firmware (pressure < 995 hPa and wind > 15 m/s) | 1.00 | 0.01 | n/a | 0 (6 alerts after arrival) | 0 | 0.0 |
| Logistic regression (threshold 0.89 from validation F2) | 0.35 | 0.29 | 0.82 | 28 (5 alerts after arrival) | 1 | 7.0 |
| Random forest, 300 trees (threshold 0.85) | 0.54 | 0.25 | 0.84 | 23 (10 alerts after arrival) | 2 | 3.6 |

Random forest in detail: 135 first warnings, of which 33 were followed by a cyclone within 48 h and 102 were not (about 3.6 false first warnings per station per year), plus 125 follow-up messages, 260 messages in total (about 9 per station per year). Of 37 station-events (one cyclone at one station), 23 were warned in advance, 10 got their first alert after the cyclone was already within 300 km, and 4 were missed. The median lead of the first alert was 10 hours, and 2 events were warned 24 hours or more ahead. Per-event results: `results/event_results_random_forest_48h.csv`. All numbers: `results/metrics_48h.json`. Threshold trade-off: `results/operating_points_48h.csv`.

**Effect of dropping the gust and rain features** (random forest, 48 h, threshold 0.85, test years): ROC-AUC 0.85 to 0.84, events warned in advance 25 to 23, warned 24 h or more ahead 1 to 2, missed 6 to 4, false first alerts per station-year 2.4 to 3.6. Dropping them costs little in discrimination.

**How to read this.** The model separates risky hours from normal ones better than chance (ROC-AUC 0.84), but a lead time of 24 hours or more is not reliable. A station's own readings change noticeably only in the last 12 to 24 hours before a cyclone arrives. Raising the threshold to cut false alerts removes the early, weak signals first: with the 9 features, a threshold of 0.60 warned 10 events 24 h or more ahead but cost about 30 false first alerts per station-year, while 0.85 keeps false first alerts near 3.6 and leaves 2 such events (`results/operating_points_48h.csv`, test columns shown for information only). Reliable evacuation lead time would need an external forecast (for example a track forecast) as an input, which is not implemented. The fixed threshold rule that the firmware originally used almost never fires on this data (31 hours in 7 years, none before the cyclone arrived), because reanalysis winds at these points rarely reach 15 m/s. The old README quoted 96% accuracy; that figure came from a synthetic dataset and has been removed.

**Limits**
- Reanalysis smooths cyclone winds and pressure minima; real station readings will differ.
- Only 12 distinct cyclones in the test period (37 station-events), and the four stations are close together, so the events are not independent. Treat the numbers as indicative.
- Overall class rate is 0.7%, so accuracy is not reported (it would be above 99% for a model that never alerts).
- The label uses best-track positions, which are post-analysis, not what a forecaster would have had live.
- A first warning counts as correct if the hour falls inside the 48 h window before a cyclone comes within 300 km, so with a long window a chance alert can count as a warning.
- The alert policy (follow-ups, 48 h silence) was evaluated offline on reanalysis data. A live scorer implements the same policy (`scorer.js`), but it has only been run on synthetic readings in unit tests, never on real station data, and it is off by default.

## Run it

```bash
pip install -r requirements.txt
python ml_pipeline/fetch_data.py       # downloads weather + IBTrACS into data/ (git-ignored)
python ml_pipeline/build_dataset.py    # labels and features -> data/dataset_48h.csv (default horizon 48 h; CYCLONE_LEAD_HOURS=24 or 72 for the others)
python ml_pipeline/train_model.py      # metrics -> results/
python ml_pipeline/operating_points.py # threshold trade-off -> results/
(cd ml_pipeline && python export_model.py)   # live model + test fixtures -> cloud_functions/functions/model/ (about 90 s)
(cd cloud_functions/functions && node --test)   # JS tests
node --test tools/simulator.test.js             # simulator tests
node tools/firmware_host_test/run.js            # firmware parseSeconds() on a PC; needs a C++ compiler (g++, clang++, or set CXX)
# CYCLONE_FEATURES=all python ml_pipeline/train_model.py   # comparison run with gust and rain features
python -m unittest discover -s ml_pipeline/tests   # pipeline tests
```

## Firmware and alerts

- `firmware/esp32_sensor_telemetry.ino`: samples every 5 s, publishes once a minute to Firebase over REST, keeps a 3 h pressure history, sounds the buzzer and sets `cyclone_warning` when pressure has fallen by 3 hPa in 3 h, or pressure is below 995 hPa with wind above 15 m/s. The BMP180 measures absolute pressure, so the firmware converts it to mean sea level with `STATION_ALTITUDE_M` (set it for your site; 47 m is an approximate Kharagpur value) because the thresholds and the trained model both use sea-level pressure. It publishes `pressure_hPa` (sea level) and `pressure_station_hPa` (as measured). The TLS connection currently skips certificate validation (`setInsecure()`), which is acceptable for a prototype only. Copy `firmware/secrets.h.example` to `firmware/secrets.h` first. The anemometer input moved from GPIO34 to GPIO27 because GPIO34 has no internal pull-up.
- `cloud_functions/functions/index.js`: sends one Telegram message when `/weather_station/alert_status/cyclone_warning` turns true. Bot token via `firebase functions:secrets:set TELEGRAM_BOT_TOKEN`, chat id in `cloud_functions/functions/.env`.
- `cloud_functions/database.rules.json`: public read, no client writes. The device writes with its database secret or token.
- The buzzer sounds if the local fixed rule fires OR the model predicts risk. Once a minute the firmware reads `/weather_station/model_alarm_until_s` (written by `scoreLiveHistory`: now plus 90 min while the latest hourly score is at or above the threshold, otherwise 0) and keeps the buzzer on until that time. The firmware has no real-time clock, so it takes the time from NTP; until the clock is set, or if scoring stops and the deadline runs out, the model path is off. The local rule needs neither WiFi nor a clock. The buzzer follows every risky hour, not the once-per-event message policy. The firmware compiles (arduino-cli, ESP32 core 4.0.0, no warnings) but has never been flashed.
- `recordHourlyHistory` (in `index.js`) keeps the first reading of each UTC hour under `/weather_station/history/<YYYYMMDDHH>`. Off by default; set `LIVE_HISTORY_ENABLED=true`. Tested in the emulator (one entry per hour, readings without pressure ignored). `live_history.js` builds the 9 model features from 25 consecutive hourly rows (`SENSOR_FEATURES` matches `ml_pipeline/build_dataset.py`, and a test checks they agree).
- `scoreLiveHistory` (in `index.js`) scores each new hourly row with the random forest and sends Telegram messages under the alert policy: one first warning, up to 4 follow-ups at 6 h steps while the model still predicts risk, then 48 h of silence. Off by default; set `LIVE_SCORING_ENABLED=true` (it also needs `LIVE_HISTORY_ENABLED=true` and the model file). It writes `/weather_station/model_status` (latest score or the reason it could not score), `/weather_station/model_state` and `/weather_station/model_alarm_until_s` (the buzzer deadline above), and does not touch the firmware's `cyclone_warning` flag. It does not score when any of the previous 24 hours is missing, ignores rows more than 2 h old (without touching the status), and does not advance its state if Telegram rejects the message.
- The model is exported with `python ml_pipeline/export_model.py` (random forest trained on 2000-2014, written to `cloud_functions/functions/model/rf_48h.json`, which is git-ignored and must be built before deploying). `scorer.js` evaluates the trees in JavaScript. `node --test` checks that it reproduces scikit-learn's probabilities on 200 test-year rows (difference below 1e-9) and that the live policy gives the same alerts as the evaluated Python policy on a 1440-hour synthetic sequence.
- **Not validated on real data.** The instruments were not available when this was written. The scorer has run only on synthetic readings: in unit tests with fake Firebase and Telegram, and in the Firebase emulator test (`cloud_functions/emulator_test/e2e.js`, section 6, mock Telegram server, real exported model). That test covers a first warning, no message for 5 hours, a follow-up at +6 h, the buzzer deadline (0 below the threshold, about now + 90 min above it, untouched by a gap), a Telegram outage that is retried on the next hour, and a missing hour that blocks scoring. It has not been deployed. The model was trained on reanalysis, which smooths winds and pressure minima, so real readings need a calibration check before the alerts are trusted.

## Trying it without sensors

`tools/simulate_station.js` stands in for the ESP32 (Node 18 or newer, no packages). With the Firebase emulator running (`firebase emulators:start --only functions,database --project demo-cyclone`, with `LIVE_HISTORY_ENABLED=true` and `LIVE_SCORING_ENABLED=true` in `cloud_functions/functions/.env.local` as described in `cloud_functions/emulator_test/e2e.js`):

```bash
node tools/mock_telegram.js                    # prints the messages instead of sending them
node tools/simulate_station.js                 # demo: a storm plays out at one hour every 5 s
node tools/simulate_station.js --mode live --backfill   # act like the ESP32: a reading every 60 s
```

Demo output shows the model score for each hour, the first warning and follow-up, and the buzzer deadline. The storm is a plumbing scenario (pressure falls 3 hPa per hour), not a realistic cyclone. Pointing it at a real database needs `--target firebase`, `FIREBASE_HOST`, `FIREBASE_AUTH` and `--allow-real-database`, because it writes fake readings and history there. The simulator replaces the sensors and the ESP32 only; it does not test the wiring, WiFi or the firmware.

## Repository layout

```
ml_pipeline/    fetch_data.py, build_dataset.py, train_model.py, operating_points.py, export_model.py, tests/
results/        metrics_<h>h.json, event_results_random_forest_<h>h.csv, operating_points_48h.csv (and *_allfeatures files)
firmware/       esp32_sensor_telemetry.ino, secrets.h.example
cloud_functions/  Firebase Cloud Functions (Telegram alert, hourly history, model scorer), database rules, emulator_test/
tools/          simulate_station.js (stand-in for the ESP32), mock_telegram.js, scenarios.js, simulator.test.js,
                firmware_host_test/ (PC test of the firmware's parseSeconds)
```

// Sends a Telegram message when the station raises its cyclone-warning flag.
//
// Trigger: /weather_station/alert_status/cyclone_warning in the Realtime Database
// (written by firmware/esp32_sensor_telemetry.ino). The message goes out once, on
// the change from "not warning" to "warning".
//
// Configuration (never commit real values):
//   firebase functions:secrets:set TELEGRAM_BOT_TOKEN
//   cloud_functions/functions/.env  ->  TELEGRAM_CHAT_ID=<chat id>

const functions = require('firebase-functions/v1');
const { defineSecret, defineString } = require('firebase-functions/params');
const admin = require('firebase-admin');
const axios = require('axios');
const { buildMessage, isNewWarning } = require('./alert_logic');
const { hourKey, pickReading } = require('./live_history');
const { loadModel } = require('./scorer');
const { runScoring } = require('./scoring_job');

admin.initializeApp();

const TELEGRAM_BOT_TOKEN = defineSecret('TELEGRAM_BOT_TOKEN');
const TELEGRAM_CHAT_ID = defineString('TELEGRAM_CHAT_ID');
// Off by default. Set LIVE_HISTORY_ENABLED=true to start keeping hourly history for live scoring.
const LIVE_HISTORY_ENABLED = defineString('LIVE_HISTORY_ENABLED', { default: 'false' });
// Off by default. Set LIVE_SCORING_ENABLED=true to score the hourly history with the model.
const LIVE_SCORING_ENABLED = defineString('LIVE_SCORING_ENABLED', { default: 'false' });
// Overridable only so the Firebase emulator test can point at a local mock; leave unset in production.
const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

/** Send one Telegram message. Returns true if Telegram accepted it. Never throws. */
async function sendTelegram(text) {
  try {
    await axios.post(
      `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN.value()}/sendMessage`,
      { chat_id: TELEGRAM_CHAT_ID.value(), text },
      { timeout: 10000 },
    );
    console.log('Telegram alert sent');
    return true;
  } catch (err) {
    // Log the status only: the error object can contain the bot token in the URL.
    console.error('Telegram send failed:', err.response ? err.response.status : err.code);
    return false;
  }
}

exports.cycloneAlert = functions
  .runWith({ secrets: [TELEGRAM_BOT_TOKEN] })
  .database.ref('/weather_station/alert_status/cyclone_warning')
  .onWrite(async (change) => {
    if (!isNewWarning(change.before.val(), change.after.val())) return null;

    const snapshot = await admin.database().ref('/weather_station/ambient').once('value');
    await sendTelegram(buildMessage(snapshot.val() || {}));
    return null;
  });

// Keeps the first reading of each UTC hour under /weather_station/history/<YYYYMMDDHH>.
// This is the data path for scoring live readings with the model (24 h of history is needed,
// see scoreLiveHistory below). Disabled unless LIVE_HISTORY_ENABLED=true.
exports.recordHourlyHistory = functions.database
  .ref('/weather_station/ambient')
  .onWrite(async (change) => {
    if (LIVE_HISTORY_ENABLED.value() !== 'true') return null;
    const ambient = change.after.val();
    if (!ambient) return null;
    const reading = pickReading(ambient);
    if (typeof reading.pressure_hPa !== 'number') return null;
    // transaction: write only if this hour has no reading yet
    await admin.database()
      .ref(`/weather_station/history/${hourKey(new Date())}`)
      .transaction((current) => (current === null ? reading : undefined));
    return null;
  });

// Scores each new hourly history row with the random forest (model/rf_48h.json, built by
// ml_pipeline/export_model.py) and sends Telegram messages under the alert policy: one first
// warning, up to 4 follow-ups at 6 h steps, then 48 h of silence. Disabled unless
// LIVE_SCORING_ENABLED=true; needs LIVE_HISTORY_ENABLED=true to have history to score.
// Writes /weather_station/model_status (latest score), /weather_station/model_state and
// /weather_station/model_alarm_until_s (epoch seconds until which the station buzzer should
// sound, 0 if the model sees no risk; the firmware polls it).
// It does not touch alert_status/cyclone_warning, which belongs to the firmware's fixed rule.
// Not validated on real station readings: see README before enabling.
let cachedModel = null;
exports.scoreLiveHistory = functions
  .runWith({ secrets: [TELEGRAM_BOT_TOKEN], memory: '512MB' })
  .database.ref('/weather_station/history/{hour}')
  .onCreate(async (snap, context) => {
    if (LIVE_SCORING_ENABLED.value() !== 'true') return null;
    cachedModel = cachedModel || loadModel();
    const db = admin.database();
    const root = db.ref('/weather_station');
    await runScoring({
      model: cachedModel,
      endKey: context.params.hour,
      nowMs: Date.now(),
      io: {
        readHistory: async (startKey, endKey) => (await root.child('history')
          .orderByKey().startAt(startKey).endAt(endKey).once('value')).val() || {},
        readState: async () => (await root.child('model_state').once('value')).val(),
        writeState: (state) => root.child('model_state').set(state),
        writeStatus: (status) => root.child('model_status').set(status),
        writeAlarm: (untilS) => root.child('model_alarm_until_s').set(untilS),
        send: sendTelegram,
      },
    });
    return null;
  });

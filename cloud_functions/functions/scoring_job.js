// The live scoring step, with all input and output injected so it can be tested without Firebase.
// index.js wires it to the Realtime Database and Telegram (scoreLiveHistory).
//
// Called once per new hourly history row. It never throws for bad data: it records why it did
// not score and leaves the alert state alone.

const { scoreHour, HOUR_MS } = require('./scorer');
const { hourKey, parseHourKey } = require('./live_history');
const { buildModelMessage } = require('./alert_logic');

const MAX_AGE_HOURS = 2;   // ignore rows older than this (late or backfilled writes must not alert)
// While the model predicts risk, the station buzzer may sound for this long after the score.
// Scores arrive hourly, so 90 min bridges one cycle; if scoring stops, the buzzer stops too.
const ALARM_HOLD_S = 90 * 60;

/**
 * io = {
 *   readHistory(startKey, endKey) -> object keyed by hour key,
 *   readState() -> { lastFirstMs } | null,
 *   writeState(state), writeStatus(status), writeAlarm(untilEpochSeconds),
 *   send(text) -> Promise<boolean>   (true if Telegram accepted the message)
 * }
 */
async function runScoring({ model, endKey, nowMs, io }) {
  const end = parseHourKey(endKey);
  if (!end) return { status: 'bad_key' };
  if (nowMs - end.getTime() > MAX_AGE_HOURS * HOUR_MS) {
    // Write nothing: a late or backfilled row must not overwrite the status of the latest hour.
    return { status: 'stale_row_ignored' };
  }

  const history = await io.readHistory(hourKey(new Date(end.getTime() - 24 * HOUR_MS)), endKey);
  const prior = await io.readState();
  const r = scoreHour(model, history, endKey, prior);

  if (r.status !== 'scored') {
    await io.writeStatus({ hour: endKey, status: r.status, checked_at_ms: nowMs });
    return r;
  }

  let alert = null;
  let state = r.state;
  if (r.kind) {
    const sent = await io.send(buildModelMessage(r.kind, r.probability, r.features));
    if (sent) {
      alert = r.kind;
      await io.writeState(r.state);
    } else {
      // Telegram failed: keep the old state so the next hourly score tries the first warning again.
      alert = `${r.kind}_send_failed`;
      state = prior || { lastFirstMs: null };
    }
  }
  // The station reads this one number back (firmware: modelAlarmUntilS) and sounds its buzzer
  // while the clock is before it. 0 means no model alarm. Rows that could not be scored leave it
  // alone, so it simply runs out.
  await io.writeAlarm(r.predicted ? Math.floor(nowMs / 1000) + ALARM_HOLD_S : 0);
  await io.writeStatus({
    hour: endKey,
    status: 'scored',
    probability: Math.round(r.probability * 1000) / 1000,
    threshold: r.threshold,
    predicted: r.predicted,
    alert,
    checked_at_ms: nowMs,
  });
  return { ...r, alert, state };
}

module.exports = { runScoring, MAX_AGE_HOURS, ALARM_HOLD_S };

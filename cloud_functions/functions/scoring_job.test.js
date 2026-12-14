// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { runScoring, ALARM_HOLD_S } = require('./scoring_job');
const { hourKey, parseHourKey } = require('./live_history');

const HOUR = 3600 * 1000;
const END = '2026121415';
const endMs = parseHourKey(END).getTime();

// Forest with one stump that says "risk" when pressure_msl is below 1000.
const model = {
  features: ['pressure_msl', 'temperature_2m', 'relative_humidity_2m', 'wind_speed_10m', 'dpd', 'dp3', 'dp6', 'dp24', 'dwind3'],
  alert_threshold: 0.5,
  trees: [{ f: [0, -1, -1], t: [1000, 0, 0], l: [1, -1, -1], r: [2, -1, -1], v: [0, 1.0, 0.0] }],
};

function history(pressure, skipBack) {
  const h = {};
  for (let back = 0; back < 25; back++) {
    if (back === skipBack) continue;
    h[hourKey(new Date(endMs - back * HOUR))] = { temperature: 27, humidity: 80, pressure_hPa: pressure, wind_speed: 5 };
  }
  return h;
}

function fakeIo({ hist, state = null, sendOk = true }) {
  const log = { sent: [], states: [], statuses: [], alarms: [] };
  return {
    log,
    io: {
      readHistory: async () => hist,
      readState: async () => state,
      writeState: async (s) => log.states.push(s),
      writeStatus: async (s) => log.statuses.push(s),
      writeAlarm: async (u) => log.alarms.push(u),
      send: async (text) => { log.sent.push(text); return sendOk; },
    },
  };
}

test('risk: sends a first warning, stores the state, records the status', async () => {
  const f = fakeIo({ hist: history(990) });
  const r = await runScoring({ model, endKey: END, nowMs: endMs + 60000, io: f.io });
  assert.strictEqual(r.alert, 'first');
  assert.strictEqual(f.log.sent.length, 1);
  assert.match(f.log.sent[0], /Cyclone risk alert/);
  assert.deepStrictEqual(f.log.states, [{ lastFirstMs: endMs }]);
  assert.strictEqual(f.log.statuses[0].status, 'scored');
  assert.strictEqual(f.log.statuses[0].alert, 'first');
  assert.strictEqual(f.log.statuses[0].probability, 1);
});

test('no risk: nothing sent, state untouched, status still written', async () => {
  const f = fakeIo({ hist: history(1010), state: { lastFirstMs: 42 } });
  await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(f.log.sent.length, 0);
  assert.strictEqual(f.log.states.length, 0);
  assert.strictEqual(f.log.statuses[0].alert, null);
  assert.strictEqual(f.log.statuses[0].predicted, false);
});

test('risk 6 h after a first warning sends a follow-up and keeps the original state', async () => {
  const f = fakeIo({ hist: history(990), state: { lastFirstMs: endMs - 6 * HOUR } });
  const r = await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(r.alert, 'followup');
  assert.match(f.log.sent[0], /follow-up/);
});

test('risk 5 h after a first warning: silent', async () => {
  const f = fakeIo({ hist: history(990), state: { lastFirstMs: endMs - 5 * HOUR } });
  await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(f.log.sent.length, 0);
});

test('Telegram failure: state is not advanced, so the next hour tries the first warning again', async () => {
  const f = fakeIo({ hist: history(990), sendOk: false });
  const r = await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(r.alert, 'first_send_failed');
  assert.strictEqual(f.log.states.length, 0);
  assert.strictEqual(f.log.statuses[0].alert, 'first_send_failed');
});

test('a gap in the history: no score, no alert, reason recorded', async () => {
  const f = fakeIo({ hist: history(990, 7) });
  const r = await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(r.status, 'insufficient_history');
  assert.strictEqual(f.log.sent.length, 0);
  assert.strictEqual(f.log.statuses[0].status, 'insufficient_history');
});

test('a late or backfilled row is ignored: no alert, and it does not overwrite the latest status', async () => {
  const f = fakeIo({ hist: history(990) });
  const r = await runScoring({ model, endKey: END, nowMs: endMs + 3 * HOUR, io: f.io });
  assert.strictEqual(r.status, 'stale_row_ignored');
  assert.strictEqual(f.log.sent.length, 0);
  assert.strictEqual(f.log.statuses.length, 0);
  assert.strictEqual(f.log.states.length, 0);
});

test('a malformed key is rejected without touching anything', async () => {
  const f = fakeIo({ hist: {} });
  const r = await runScoring({ model, endKey: 'not-a-key', nowMs: endMs, io: f.io });
  assert.strictEqual(r.status, 'bad_key');
  assert.strictEqual(f.log.statuses.length, 0);
});

test('buzzer alarm: while the model predicts risk, the deadline is now + 90 min', async () => {
  const f = fakeIo({ hist: history(990) });
  const now = endMs + 60000;
  await runScoring({ model, endKey: END, nowMs: now, io: f.io });
  assert.deepStrictEqual(f.log.alarms, [Math.floor(now / 1000) + ALARM_HOLD_S]);
  assert.strictEqual(ALARM_HOLD_S, 5400);
});

test('buzzer alarm: risk predicted but already warned (no message) still keeps the alarm on', async () => {
  const f = fakeIo({ hist: history(990), state: { lastFirstMs: endMs - 5 * HOUR } });
  await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(f.log.sent.length, 0);
  assert.deepStrictEqual(f.log.alarms, [Math.floor(endMs / 1000) + ALARM_HOLD_S]);
});

test('buzzer alarm: no predicted risk writes 0 (clears it)', async () => {
  const f = fakeIo({ hist: history(1010) });
  await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.deepStrictEqual(f.log.alarms, [0]);
});

test('buzzer alarm: not touched when the hour cannot be scored, or the row is stale', async () => {
  const gap = fakeIo({ hist: history(990, 7) });
  await runScoring({ model, endKey: END, nowMs: endMs, io: gap.io });
  assert.strictEqual(gap.log.alarms.length, 0);
  const stale = fakeIo({ hist: history(990) });
  await runScoring({ model, endKey: END, nowMs: endMs + 3 * HOUR, io: stale.io });
  assert.strictEqual(stale.log.alarms.length, 0);
});

test('buzzer alarm: still written when Telegram fails (the local alarm does not depend on Telegram)', async () => {
  const f = fakeIo({ hist: history(990), sendOk: false });
  await runScoring({ model, endKey: END, nowMs: endMs, io: f.io });
  assert.strictEqual(f.log.alarms.length, 1);
  assert.ok(f.log.alarms[0] > 0);
});

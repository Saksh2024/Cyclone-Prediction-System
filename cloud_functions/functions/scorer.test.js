// Run with: node --test
// The model-dependent tests need model/rf_48h.json (python ml_pipeline/export_model.py) and
// are skipped with a reason if it is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  loadModel, predictProbability, decideAlert, scoreHour, HOUR_MS,
} = require('./scorer');
const { SENSOR_FEATURES, hourKey, parseHourKey, windowRows } = require('./live_history');
const { buildModelMessage } = require('./alert_logic');

const MODEL_FILE = path.join(__dirname, 'model', 'rf_48h.json');
const hasModel = fs.existsSync(MODEL_FILE);
const modelTest = (name, fn) => test(name, { skip: hasModel ? false : 'model/rf_48h.json not built' }, fn);

// A tiny hand-made forest: two trees on a 2-feature model, easy to verify by hand.
const tiny = {
  features: ['a', 'b'],
  alert_threshold: 0.5,
  trees: [
    { f: [0, -1, -1], t: [10, 0, 0], l: [1, -1, -1], r: [2, -1, -1], v: [0, 0.2, 0.8] },
    { f: [1, -1, -1], t: [5, 0, 0], l: [1, -1, -1], r: [2, -1, -1], v: [0, 0.0, 1.0] },
  ],
};

test('tree walk: <= goes left, > goes right, forest averages trees', () => {
  assert.strictEqual(predictProbability(tiny, { a: 10, b: 5 }), (0.2 + 0.0) / 2);   // equal goes left
  assert.strictEqual(predictProbability(tiny, { a: 10.5, b: 5.5 }), (0.8 + 1.0) / 2);
  assert.strictEqual(predictProbability(tiny, { a: 1, b: 9 }), (0.2 + 1.0) / 2);
});

test('missing or non-finite feature gives null, not a guess', () => {
  assert.strictEqual(predictProbability(tiny, { a: 1 }), null);
  assert.strictEqual(predictProbability(tiny, { a: 1, b: NaN }), null);
  assert.strictEqual(predictProbability(tiny, null), null);
});

modelTest('JS forest reproduces scikit-learn probabilities (parity fixture)', () => {
  const model = loadModel(MODEL_FILE);
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'model', 'parity_48h.json'), 'utf8'));
  assert.deepStrictEqual(model.features, fx.features);
  let worst = 0;
  fx.rows.forEach((row, i) => {
    const feats = Object.fromEntries(model.features.map((k, j) => [k, row[j]]));
    worst = Math.max(worst, Math.abs(predictProbability(model, feats) - fx.probability[i]));
  });
  assert.ok(worst < 1e-9, `largest difference ${worst}`);
});

modelTest('the model uses exactly the features the station can measure', () => {
  assert.deepStrictEqual(loadModel(MODEL_FILE).features, SENSOR_FEATURES);
});

// Replay the predictions through the policy, one hour at a time, like the live function does.
function replay(predicted, startMs) {
  let state = { lastFirstMs: null };
  const first = [];
  const followup = [];
  predicted.forEach((p, i) => {
    const r = decideAlert(state, startMs + i * HOUR_MS, p === 1);
    state = r.state;
    first.push(r.kind === 'first' ? 1 : 0);
    followup.push(r.kind === 'followup' ? 1 : 0);
  });
  return { first, followup };
}

test('policy: first warning, follow-ups at 6 h steps, silence for 48 h', () => {
  const start = Date.UTC(2026, 0, 1);
  const all = new Array(120).fill(1);                  // model says "risk" every hour for 5 days
  const { first, followup } = replay(all, start);
  const at = (arr) => arr.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  assert.deepStrictEqual(at(first), [0, 48, 96]);      // a new first warning every 48 h
  // follow-ups at +6, +12, +18, +24 h after each first warning (the 4th after hour 96 is hour 120, outside the replay)
  assert.deepStrictEqual(at(followup), [6, 12, 18, 24, 54, 60, 66, 72, 102, 108, 114]);
});

test('policy: a follow-up needs the model to still predict risk at that hour', () => {
  const start = Date.UTC(2026, 0, 1);
  const p = new Array(40).fill(0);
  p[0] = 1; p[12] = 1;                                 // risk at hour 0 and 12 only
  const { first, followup } = replay(p, start);
  assert.deepStrictEqual(first.indexOf(1), 0);
  assert.strictEqual(first.reduce((a, b) => a + b), 1);
  assert.deepStrictEqual(followup.map((v, i) => (v ? i : -1)).filter((i) => i >= 0), [12]);
});

test('policy matches the Python alert_schedule that produced the reported results', (t) => {
  const file = path.join(__dirname, 'model', 'policy_fixture.json');
  if (!fs.existsSync(file)) return t.skip('policy_fixture.json not built');
  const fx = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { first, followup } = replay(fx.predicted, Date.parse(fx.start));
  assert.deepStrictEqual(first, fx.first);
  assert.deepStrictEqual(followup, fx.followup);
  assert.ok(fx.first.some((v) => v) && fx.followup.some((v) => v), 'fixture exercises both alert kinds');
});

test('policy never mutates the state it is given', () => {
  const s = { lastFirstMs: 5 };
  decideAlert(s, 5 + 6 * HOUR_MS, true);
  assert.deepStrictEqual(s, { lastFirstMs: 5 });
});

// ---- scoreHour on synthetic history ----
function makeHistory(endKey, build) {
  const end = parseHourKey(endKey).getTime();
  const h = {};
  for (let back = 0; back < 30; back++) {
    const i = 29 - back;                               // 0 = oldest of the 30 rows
    h[hourKey(new Date(end - back * HOUR_MS))] = build(i);
  }
  return h;
}
const calm = () => ({ temperature: 27, humidity: 70, pressure_hPa: 1008, wind_speed: 3 });
// a pressure fall of 0.5 hPa/h and rising wind over the last 24 h
const approaching = (i) => ({ temperature: 27, humidity: 90, pressure_hPa: 1008 - 0.5 * i, wind_speed: 3 + 0.4 * i });
const END = '2026121415';

test('hour key round trip, and malformed keys are rejected', () => {
  assert.strictEqual(hourKey(parseHourKey('2026121403')), '2026121403');
  assert.strictEqual(parseHourKey('2026133103'), null);   // month 13 would silently roll over
  assert.strictEqual(parseHourKey('abc'), null);
});

test('windowRows: null when any hour in the 25 h window is missing', () => {
  const h = makeHistory(END, calm);
  assert.strictEqual(windowRows(h, END).length, 25);
  delete h[hourKey(new Date(parseHourKey(END).getTime() - 10 * HOUR_MS))];
  assert.strictEqual(windowRows(h, END), null);
});

test('scoreHour: a gap means no score and unchanged state', () => {
  const h = makeHistory(END, calm);
  delete h[hourKey(new Date(parseHourKey(END).getTime() - 3 * HOUR_MS))];
  const r = scoreHour(tiny, h, END, { lastFirstMs: 123 });
  assert.strictEqual(r.status, 'insufficient_history');
  assert.deepStrictEqual(r.state, { lastFirstMs: 123 });
});

test('scoreHour: a reading with a missing value means no score', () => {
  const h = makeHistory(END, calm);
  delete h[END].humidity;
  assert.strictEqual(scoreHour(tiny, h, END, null).status, 'missing_values');
});

modelTest('scoreHour with the real model: calm weather is quiet, an approaching system alerts once', () => {
  const model = loadModel(MODEL_FILE);
  const quiet = scoreHour(model, makeHistory(END, calm), END, null);
  assert.strictEqual(quiet.status, 'scored');
  assert.strictEqual(quiet.kind, null);
  assert.ok(quiet.probability < model.alert_threshold, `calm score ${quiet.probability}`);

  const storm = scoreHour(model, makeHistory(END, approaching), END, null);
  assert.strictEqual(storm.status, 'scored');
  assert.ok(storm.probability > quiet.probability, 'approaching scores higher than calm');
  // do not assert the exact alert: whether this idealised ramp crosses 0.85 is a property of the
  // model, not of the plumbing. Check the plumbing with a forced threshold instead.
  const forced = scoreHour({ ...model, alert_threshold: storm.probability }, makeHistory(END, approaching), END, null);
  assert.strictEqual(forced.kind, 'first');
  assert.strictEqual(forced.state.lastFirstMs, parseHourKey(END).getTime());
  const again = scoreHour({ ...model, alert_threshold: storm.probability }, makeHistory(END, approaching), END, forced.state);
  assert.strictEqual(again.kind, null);                // same hour again: neither first nor 6 h follow-up
});

test('model message: first vs follow-up, with the score and the disclaimer', () => {
  const f = { pressure_msl: 994.2, dp3: -3.1, wind_speed_10m: 14.8 };
  const first = buildModelMessage('first', 0.91, f);
  assert.match(first, /may come within 48 hours/);
  assert.match(first, /Model score: 91 %/);
  assert.match(first, /Sea-level pressure: 994\.2 hPa/);
  assert.match(first, /not an official warning/);
  assert.match(buildModelMessage('followup', 0.9, f), /still estimates a risk/);
  assert.match(buildModelMessage('first', 0.9, null), /Wind speed: n\/a/);
});

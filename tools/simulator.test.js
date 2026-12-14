// Run from the repo root:  node --test tools/simulator.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { parseArgs, buildUrl, headers } = require('./simulate_station');
const { rowAt, ambientAt, SCENARIOS } = require('./scenarios');

const FN = path.join(__dirname, '..', 'cloud_functions', 'functions');
const MODEL_FILE = path.join(FN, 'model', 'rf_48h.json');

test('defaults: demo mode against the emulator, storm scenario, 5 s steps', () => {
  const o = parseArgs([]);
  assert.deepStrictEqual([o.target, o.mode, o.scenario, o.interval, o.hours], ['emulator', 'demo', 'storm', 5, 14]);
});

test('live mode defaults to a 60 s interval like the firmware', () => {
  assert.strictEqual(parseArgs(['--mode', 'live']).interval, 60);
  assert.strictEqual(parseArgs(['--mode', 'live', '--interval', '2']).interval, 2);
});

test('bad options are rejected with a clear message', () => {
  assert.throws(() => parseArgs(['--scenario', 'flood']), /--scenario must be calm or storm/);
  assert.throws(() => parseArgs(['--mode', 'x']), /--mode/);
  assert.throws(() => parseArgs(['--interval', '0']), /positive/);
  assert.throws(() => parseArgs(['--hours', 'abc']), /positive/);
  assert.throws(() => parseArgs(['--nope']), /unknown option/);
  assert.throws(() => parseArgs(['--ns']), /needs a value/);
});

test('a real database needs credentials in the environment AND an explicit confirmation', () => {
  assert.throws(() => parseArgs(['--target', 'firebase'], {}), /FIREBASE_HOST and FIREBASE_AUTH/);
  const env = { FIREBASE_HOST: 'demo-default-rtdb.firebaseio.com', FIREBASE_AUTH: 's3cret' };
  assert.throws(() => parseArgs(['--target', 'firebase'], env), /--allow-real-database/);
  const o = parseArgs(['--target', 'firebase', '--allow-real-database'], env);
  assert.strictEqual(o.host, env.FIREBASE_HOST);
});

test('urls: emulator uses the namespace and admin token, firebase uses the secret in the query', () => {
  const e = parseArgs([]);
  assert.strictEqual(buildUrl(e, '/weather_station/ambient'), 'http://127.0.0.1:9000/weather_station/ambient.json?ns=demo-cyclone');
  assert.strictEqual(headers(e).Authorization, 'Bearer owner');
  const f = parseArgs(['--target', 'firebase', '--allow-real-database'], { FIREBASE_HOST: 'h.firebaseio.com', FIREBASE_AUTH: 'a b' });
  assert.strictEqual(buildUrl(f, '/x'), 'https://h.firebaseio.com/x.json?auth=a%20b');
  assert.strictEqual(headers(f).Authorization, undefined);
});

test('scenarios: calm is constant, storm falls and strengthens from hour 0, unknown name throws', () => {
  for (const i of [-5, 0, 7]) assert.deepStrictEqual(rowAt('calm', i), rowAt('calm', -1));
  assert.deepStrictEqual(rowAt('storm', -1), rowAt('calm', -1));
  assert.strictEqual(rowAt('storm', 0).pressure_hPa, 1005);
  assert.strictEqual(rowAt('storm', 3).pressure_hPa, 996);
  assert.ok(rowAt('storm', 4).wind_speed > rowAt('storm', 3).wind_speed);
  assert.ok(rowAt('storm', 40).humidity <= 95);
  assert.throws(() => rowAt('flood', 0), /unknown scenario/);
  assert.deepStrictEqual(SCENARIOS, ['calm', 'storm']);
});

test('ambient reading has the fields the firmware publishes, with a consistent 3 h change', () => {
  const a = ambientAt('storm', 5);
  for (const k of ['temperature', 'humidity', 'pressure_hPa', 'pressure_station_hPa', 'wind_speed', 'pressure_change_3h']) {
    assert.strictEqual(typeof a[k], 'number', k);
  }
  assert.strictEqual(a.pressure_change_3h, rowAt('storm', 5).pressure_hPa - rowAt('storm', 2).pressure_hPa);
  assert.ok(a.pressure_station_hPa < a.pressure_hPa);   // station pressure is below sea-level pressure
});

test('the storm still crosses the real model threshold at hour 3 and stays above (needs rf_48h.json)',
  { skip: fs.existsSync(MODEL_FILE) ? false : 'model/rf_48h.json not built' }, () => {
    const { loadModel, scoreHour } = require(path.join(FN, 'scorer'));
    const { hourKey } = require(path.join(FN, 'live_history'));
    const model = loadModel(MODEL_FILE);
    const base = Date.UTC(2026, 11, 14, 10);
    const hist = {};
    for (let i = -30; i <= 11; i++) hist[hourKey(new Date(base + i * 3600e3))] = rowAt('storm', i);
    const flagged = [];
    for (let i = 0; i <= 11; i++) flagged.push(scoreHour(model, hist, hourKey(new Date(base + i * 3600e3)), null).predicted);
    assert.deepStrictEqual(flagged, [false, false, false, ...new Array(9).fill(true)]);
  });

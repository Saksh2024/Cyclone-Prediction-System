// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { hourKey, pickReading, dewPointDepression, buildFeatures, SENSOR_FEATURES } = require('./live_history');

test('hour key is the UTC hour', () => {
  assert.strictEqual(hourKey(new Date('2026-12-14T03:25:10Z')), '2026121403');
  assert.strictEqual(hourKey(new Date('2026-01-02T23:59:59Z')), '2026010223');
});

test('pickReading keeps only numeric station fields', () => {
  assert.deepStrictEqual(pickReading({ temperature: 27, humidity: 'x', wind_speed: 3, junk: 1 }), { temperature: 27, wind_speed: 3 });
});

test('dew point depression matches the Python pipeline values', () => {
  assert.ok(Math.abs(dewPointDepression(28, 100)) < 1e-9);
  assert.ok(Math.abs(dewPointDepression(25, 50) - 11.1) < 0.2);
});

const hourlyRows = (n) => Array.from({ length: n }, (_, i) => ({
  temperature: 28, humidity: 80, pressure_hPa: 1000 - i * 0.5, wind_speed: 2 + i * 0.1,
}));

test('features need 25 hourly rows', () => {
  assert.strictEqual(buildFeatures(hourlyRows(24)), null);
  assert.ok(buildFeatures(hourlyRows(25)));
});

test('pressure and wind changes are current minus past', () => {
  const f = buildFeatures(hourlyRows(25));          // pressure falls 0.5 hPa per hour, wind rises 0.1 m/s per hour
  assert.ok(Math.abs(f.pressure_msl - 988) < 1e-9);
  assert.ok(Math.abs(f.dp3 - -1.5) < 1e-9);
  assert.ok(Math.abs(f.dp6 - -3) < 1e-9);
  assert.ok(Math.abs(f.dp24 - -12) < 1e-9);
  assert.ok(Math.abs(f.dwind3 - 0.3) < 1e-9);
  assert.deepStrictEqual(Object.keys(f).sort(), [...SENSOR_FEATURES].sort());
});

test('no look-ahead: older rows beyond 24 h do not change the newest features', () => {
  const rows = hourlyRows(30);
  const same = buildFeatures(rows);
  const changedOld = rows.map((r, i) => (i < 5 ? { ...r, pressure_hPa: 1 } : r));
  assert.deepStrictEqual(buildFeatures(changedOld), same);
});

test('a missing value gives null, not a wrong number', () => {
  const rows = hourlyRows(25);
  delete rows[21].pressure_hPa;                      // the t-3 sample (newest is index 24)
  assert.strictEqual(buildFeatures(rows), null);
});

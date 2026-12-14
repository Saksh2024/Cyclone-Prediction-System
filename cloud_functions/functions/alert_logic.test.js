// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const { buildMessage, isNewWarning } = require('./alert_logic');

test('alerts only on the change to true', () => {
  assert.strictEqual(isNewWarning(undefined, true), true);
  assert.strictEqual(isNewWarning(false, true), true);
  assert.strictEqual(isNewWarning(true, true), false);
  assert.strictEqual(isNewWarning(true, false), false);
  assert.strictEqual(isNewWarning(false, false), false);
});

test('message includes readings and survives missing data', () => {
  const full = buildMessage({ pressure_hPa: 993.42, pressure_change_3h: -3.4, wind_speed: 16.1, temperature: 27.3, humidity: 91 });
  assert.match(full, /Pressure: 993\.4 hPa/);
  assert.match(full, /3 h pressure change: -3\.4 hPa/);
  assert.match(buildMessage({}), /Pressure: n\/a/);
});

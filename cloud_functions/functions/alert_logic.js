// Pure helpers for the alert function (kept separate so they can be tested without Firebase).

const fmt = (value, unit, digits = 1) =>
  typeof value === 'number' ? `${value.toFixed(digits)} ${unit}` : 'n/a';

/** Build the alert text from the latest reading. */
function buildMessage(data) {
  return [
    'Cyclone risk alert from the weather station',
    `Pressure: ${fmt(data.pressure_hPa, 'hPa')}`,
    `3 h pressure change: ${fmt(data.pressure_change_3h, 'hPa')}`,
    `Wind speed: ${fmt(data.wind_speed, 'm/s')}`,
    `Temperature: ${fmt(data.temperature, 'C')}`,
    `Humidity: ${fmt(data.humidity, '%', 0)}`,
  ].join('\n');
}

/**
 * Text for a message from the model scorer. kind is 'first' or 'followup'.
 * `features` are the model inputs (pressure_msl, dp3, wind_speed_10m ...) of the scored hour.
 */
function buildModelMessage(kind, probability, features) {
  const f = features || {};
  const head = kind === 'followup'
    ? 'Cyclone risk follow-up: the model still estimates a risk'
    : 'Cyclone risk alert: the model estimates a cyclone may come within 48 hours';
  return [
    head,
    `Model score: ${fmt(probability * 100, '%', 0)}`,
    `Sea-level pressure: ${fmt(f.pressure_msl, 'hPa')}`,
    `3 h pressure change: ${fmt(f.dp3, 'hPa')}`,
    `Wind speed: ${fmt(f.wind_speed_10m, 'm/s')}`,
    'This is an automatic estimate from one station, not an official warning. Follow IMD advisories.',
  ].join('\n');
}

/** True only when the flag goes from falsy to true (also covers the first write). */
function isNewWarning(before, after) {
  return !before && after === true;
}

module.exports = { buildMessage, buildModelMessage, isNewWarning };

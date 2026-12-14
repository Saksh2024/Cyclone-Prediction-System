// Helpers for connecting the model to live readings (pure functions, tested without Firebase).
//
// The ESP32 overwrites /weather_station/ambient once a minute, so there is no history to
// score. recordHourlyHistory (index.js) keeps the first reading of each UTC hour under
// /weather_station/history/<YYYYMMDDHH>. buildFeatures() turns the latest 25 hourly rows into
// the features the Python model (ml_pipeline/build_dataset.py) uses, for the ones the
// station can actually measure.
//
// NOT AVAILABLE from this station: wind_gusts_10m, precipitation, gust_max6, rain6 (there is
// no gust or rain sensor in the firmware). The live model is therefore the 9-feature one
// (SENSOR_FEATURES below); the 13-feature run is kept only as a comparison. See README.

const SENSOR_FEATURES = [
  'pressure_msl', 'temperature_2m', 'relative_humidity_2m', 'wind_speed_10m',
  'dpd', 'dp3', 'dp6', 'dp24', 'dwind3',
];

/** UTC hour key, e.g. 2026-12-14T03:25Z -> "2026121403". */
function hourKey(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}`;
}

/** Inverse of hourKey: "2026121403" -> Date at 2026-12-14T03:00Z, or null if malformed. */
function parseHourKey(key) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})$/.exec(String(key));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]));
  return hourKey(d) === key ? d : null;
}

/**
 * The 25 hourly rows ending at `endKey` (oldest first), from a history object keyed by hour key.
 * Returns null if the key is malformed or any of the 25 hours has no row, because the features
 * assume consecutive hours (a gap would turn "3 h change" into some other interval).
 */
function windowRows(history, endKey) {
  const end = parseHourKey(endKey);
  if (!end || !history) return null;
  const rows = [];
  for (let back = 24; back >= 0; back--) {
    const row = history[hourKey(new Date(end.getTime() - back * 3600 * 1000))];
    if (!row || typeof row !== 'object') return null;
    rows.push(row);
  }
  return rows;
}

/** Keep only the fields worth storing from an /ambient reading. */
function pickReading(ambient) {
  const keep = ['temperature', 'humidity', 'pressure_hPa', 'pressure_station_hPa', 'wind_speed', 'updated'];
  const out = {};
  for (const k of keep) if (typeof ambient[k] === 'number') out[k] = ambient[k];
  return out;
}

/** Temperature minus dew point (Magnus formula), same as build_dataset.dew_point_depression. */
function dewPointDepression(tempC, rh) {
  const a = 17.62;
  const b = 243.12;
  const r = Math.min(Math.max(rh, 1), 100);
  const gamma = Math.log(r / 100) + (a * tempC) / (b + tempC);
  const dew = (b * gamma) / (a - gamma);
  return tempC - dew;
}

/**
 * rows: hourly readings in time order, oldest first, one per consecutive hour.
 * Returns the feature object for the newest row, or null if fewer than 25 rows or any needed
 * value is missing. Only past and present values are used (no look-ahead).
 */
function buildFeatures(rows) {
  if (!Array.isArray(rows) || rows.length < 25) return null;
  const n = rows.length - 1;
  const cur = rows[n];
  const need = (r, k) => (r && typeof r[k] === 'number' ? r[k] : NaN);
  const p = (i) => need(rows[n - i], 'pressure_hPa');
  const w = (i) => need(rows[n - i], 'wind_speed');
  const f = {
    pressure_msl: p(0),
    temperature_2m: need(cur, 'temperature'),
    relative_humidity_2m: need(cur, 'humidity'),
    wind_speed_10m: w(0),
    dp3: p(0) - p(3),
    dp6: p(0) - p(6),
    dp24: p(0) - p(24),
    dwind3: w(0) - w(3),
  };
  f.dpd = dewPointDepression(f.temperature_2m, f.relative_humidity_2m);
  return SENSOR_FEATURES.every((k) => Number.isFinite(f[k])) ? f : null;
}

module.exports = {
  SENSOR_FEATURES, hourKey, parseHourKey, windowRows, pickReading, dewPointDepression, buildFeatures,
};

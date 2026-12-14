// Synthetic station readings, shared by the station simulator (simulate_station.js) and the
// Firebase emulator test (cloud_functions/emulator_test/e2e.js), so both use one definition.
//
// These are plumbing scenarios, not realistic weather. 'storm' falls 3 hPa per hour and raises
// the wind 1.5 m/s per hour from storm hour 0; with the exported 48 h forest the score first
// crosses the 0.85 alert threshold at storm hour 3 (checked in simulator.test.js, which fails
// if a rebuilt model no longer does that). Hours before 0 are calm.

const SCENARIOS = ['calm', 'storm'];

const CALM = { temperature: 27, humidity: 70, pressure_hPa: 1008, wind_speed: 3 };

/** The hourly reading at storm hour i (i < 0 is before the storm). */
function rowAt(scenario, i) {
  if (!SCENARIOS.includes(scenario)) throw new Error(`unknown scenario "${scenario}" (use ${SCENARIOS.join(' or ')})`);
  if (scenario === 'calm' || i < 0) return { ...CALM };
  const k = i + 1;
  return {
    temperature: 27,
    humidity: Math.min(95, 70 + 5 * k),
    pressure_hPa: 1008 - 3 * k,
    wind_speed: 3 + 1.5 * k,
  };
}

/** What the ESP32 publishes to /weather_station/ambient for storm hour i. */
function ambientAt(scenario, i) {
  const row = rowAt(scenario, i);
  return {
    ...row,
    pressure_station_hPa: Math.round((row.pressure_hPa - 5.5) * 100) / 100,   // about 47 m above sea level
    pressure_change_3h: Math.round((row.pressure_hPa - rowAt(scenario, i - 3).pressure_hPa) * 100) / 100,
  };
}

module.exports = { SCENARIOS, rowAt, ambientAt };

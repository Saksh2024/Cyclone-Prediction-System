#!/usr/bin/env node
// A stand-in for the ESP32 weather station, for running the cloud half of the system with no
// sensors. It writes the same database paths the firmware writes. Needs Node 18 or newer, no packages.
//
//   node tools/simulate_station.js                       demo: fast-forward a storm, one hour every 5 s
//   node tools/simulate_station.js --mode live --backfill  behave like the ESP32: a reading every 60 s
//
// Modes
//   demo  Writes 30 calm hourly history rows, then one hourly row every --interval seconds
//         (default 5) following the scenario, and prints what the scorer made of each hour
//         (model_status) and the buzzer deadline. Hour keys run ahead of the clock, which is
//         what lets a day of weather play out in about a minute. Does not write /ambient.
//         It first overwrites the previous 30 hours of history and clears the hours it is about
//         to play (the scorer only runs on newly created rows), so it replaces real history in
//         those hours on a real database.
//   live  Publishes /weather_station/ambient every --interval seconds (default 60) exactly as the
//         firmware does. Storm hour 0 is the moment you start it, so a storm takes about 4 real
//         hours to cross the alert threshold. --backfill first writes the previous 24 hourly
//         history rows so scoring can start at once instead of after 25 hours.
//
// Targets
//   --target emulator   Firebase emulator on 127.0.0.1 (--port 9000, --ns demo-cyclone). Default.
//   --target firebase   A real Realtime Database. Reads FIREBASE_HOST and FIREBASE_AUTH from the
//                       environment (the same values as firmware/secrets.h) and needs
//                       --allow-real-database, because it writes FAKE readings and history there.
//                       Use a scratch project, not one whose data you care about.
//
// Other options: --scenario calm|storm (default storm), --hours N (demo, default 14), --once (live).
// To see the Telegram messages locally, run `node tools/mock_telegram.js` first.

const { hourKey } = require('../cloud_functions/functions/live_history');
const { SCENARIOS, rowAt, ambientAt } = require('./scenarios');

const H = 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv, env = process.env) {
  const o = {
    target: 'emulator', scenario: 'storm', mode: 'demo', interval: null, hours: 14,
    backfill: false, once: false, ns: 'demo-cyclone', port: 9000, allowRealDatabase: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    switch (a) {
      case '--target': o.target = next(); break;
      case '--scenario': o.scenario = next(); break;
      case '--mode': o.mode = next(); break;
      case '--interval': o.interval = Number(next()); break;
      case '--hours': o.hours = Number(next()); break;
      case '--ns': o.ns = next(); break;
      case '--port': o.port = Number(next()); break;
      case '--backfill': o.backfill = true; break;
      case '--once': o.once = true; break;
      case '--allow-real-database': o.allowRealDatabase = true; break;
      default: throw new Error(`unknown option ${a}`);
    }
  }
  if (!['emulator', 'firebase'].includes(o.target)) throw new Error('--target must be emulator or firebase');
  if (!SCENARIOS.includes(o.scenario)) throw new Error(`--scenario must be ${SCENARIOS.join(' or ')}`);
  if (!['demo', 'live'].includes(o.mode)) throw new Error('--mode must be demo or live');
  if (o.interval === null) o.interval = o.mode === 'live' ? 60 : 5;
  for (const k of ['interval', 'hours', 'port']) {
    if (!Number.isFinite(o[k]) || o[k] <= 0) throw new Error(`--${k} must be a positive number`);
  }
  if (o.target === 'firebase') {
    o.host = env.FIREBASE_HOST;
    o.auth = env.FIREBASE_AUTH;
    if (!o.host || !o.auth) throw new Error('--target firebase needs FIREBASE_HOST and FIREBASE_AUTH in the environment');
    if (!o.allowRealDatabase) {
      throw new Error('--target firebase writes fake readings and history into that database; add --allow-real-database to confirm');
    }
  }
  return o;
}

function buildUrl(o, path) {
  if (o.target === 'emulator') return `http://127.0.0.1:${o.port}${path}.json?ns=${o.ns}`;
  return `https://${o.host}${path}.json?auth=${encodeURIComponent(o.auth)}`;
}

function headers(o) {
  const h = { 'Content-Type': 'application/json' };
  if (o.target === 'emulator') h.Authorization = 'Bearer owner';   // the emulator's admin token
  return h;
}

// Errors name the method and path only, never the URL (it carries the database secret).
async function call(o, method, path, body) {
  const res = await fetch(buildUrl(o, path), {
    method, headers: headers(o), body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}`);
  return method === 'GET' ? res.json() : null;
}

const key = (baseMs, i) => hourKey(new Date(baseMs + i * H));

async function waitForStatus(o, hourK, ms = 15000) {
  const t = Date.now();
  let s = null;
  while (Date.now() - t < ms) {
    s = await call(o, 'GET', '/weather_station/model_status');
    if (s && s.hour === hourK) return s;
    await sleep(250);
  }
  return s;
}

function describe(i, s) {
  if (!s) return `hour ${i}: no model_status yet (is scoreLiveHistory deployed with LIVE_SCORING_ENABLED=true?)`;
  if (s.status !== 'scored') return `hour ${i}: not scored (${s.status})`;
  const alert = s.alert ? `  -> ${s.alert}` : '';
  return `hour ${i}: score ${s.probability.toFixed(2)} (alert at ${s.threshold})${s.predicted ? '  RISK' : ''}${alert}`;
}

async function runDemo(o) {
  const base = Math.floor(Date.now() / H) * H - H;   // storm hour 0 = previous UTC hour (row age 1-2 h)
  console.log(`demo: scenario "${o.scenario}", ${o.hours} hours, one every ${o.interval} s`);
  await call(o, 'PUT', '/weather_station/model_status', null);
  await call(o, 'PUT', '/weather_station/model_state', null);
  await call(o, 'PUT', '/weather_station/model_alarm_until_s', null);
  const calm = {};
  for (let i = -30; i < 0; i++) calm[key(base, i)] = rowAt(o.scenario, i);
  await call(o, 'PATCH', '/weather_station/history', calm);
  // The scorer runs when a history row is CREATED. Rows left from an earlier run would only be
  // updated and would score nothing, so remove the keys about to be played first.
  const clear = {};
  for (let i = 0; i < o.hours; i++) clear[key(base, i)] = null;
  await call(o, 'PATCH', '/weather_station/history', clear);
  console.log('wrote 30 calm hours of history, starting the scenario');
  await sleep(4000);   // let the triggers for the backfilled rows finish (they are ignored as old)
  for (let i = 0; i < o.hours; i++) {
    await call(o, 'PUT', `/weather_station/history/${key(base, i)}`, rowAt(o.scenario, i));
    console.log(describe(i, await waitForStatus(o, key(base, i))));
    if (i < o.hours - 1) await sleep(o.interval * 1000);
  }
  const until = await call(o, 'GET', '/weather_station/model_alarm_until_s');
  const left = until ? Math.round(until - Date.now() / 1000) : 0;
  console.log(left > 0
    ? `buzzer: the station would sound until ${new Date(until * 1000).toISOString()} (${Math.round(left / 60)} min from now)`
    : 'buzzer: the model alarm is off');
}

async function runLive(o) {
  const start = Date.now();
  const nowHour = Math.floor(start / H) * H;
  console.log(`live: scenario "${o.scenario}", a reading every ${o.interval} s (Ctrl+C to stop)`);
  if (o.backfill) {
    const rows = {};
    for (let back = 24; back >= 1; back--) rows[key(nowHour, -back)] = rowAt(o.scenario, -1);
    await call(o, 'PATCH', '/weather_station/history', rows);
    console.log('wrote the previous 24 hourly history rows');
  }
  for (;;) {
    const i = Math.floor((Date.now() - start) / H);   // storm hour, counted from when this was started
    const body = { ...ambientAt(o.scenario, i), updated: { '.sv': 'timestamp' } };
    await call(o, 'PUT', '/weather_station/ambient', body);
    console.log(`${new Date().toISOString()}  storm hour ${i}: ${body.pressure_hPa} hPa, ${body.wind_speed} m/s, 3 h change ${body.pressure_change_3h}`);
    if (o.once) return;
    await sleep(o.interval * 1000);
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await (o.mode === 'demo' ? runDemo(o) : runLive(o));
}

if (require.main === module) {
  main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
}

module.exports = { parseArgs, buildUrl, headers };

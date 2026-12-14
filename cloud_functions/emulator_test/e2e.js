// Emulator test for the Telegram alert function, the database rules and the model scorer
// (scoreLiveHistory, section 6; needs cloud_functions/functions/model/rf_48h.json, built by
// ml_pipeline/export_model.py).
//
// Needs: Node, Java 21+ (for the database emulator), firebase-tools, and
//   cloud_functions/functions/.secret.local  ->  TELEGRAM_BOT_TOKEN=fake-token-for-emulator
//   cloud_functions/functions/.env.local     ->  TELEGRAM_CHAT_ID=12345
//                                                TELEGRAM_API_BASE=http://127.0.0.1:9999
//                                                LIVE_HISTORY_ENABLED=true
//                                                LIVE_SCORING_ENABLED=true
// (both files are git-ignored; they point the function at the mock Telegram server below, so
// no real message is ever sent)
//
// 1. From the repo root:   firebase emulators:start --only functions,database --project demo-cyclone
// 2. In another terminal:  node cloud_functions/emulator_test/e2e.js
//
// Why two namespaces: the emulator listens for the function trigger on the namespace named
// after the project, but loads database.rules.json onto "<project>-default-rtdb", so the rule
// checks and the trigger checks use different namespaces. Writes use the emulator "owner"
// token, which stands in for the device credential.
// End-to-end test of the Telegram alert function against the Firebase emulators.
// Mock Telegram API on :9999. Database emulator on :9000.
const http = require('http');
const assert = require('node:assert');
const { loadModel, scoreHour } = require('../functions/scorer');   // used only for the scenario precondition check
const { hourKey } = require('../functions/live_history');
const { rowAt: scenarioRow } = require('../../tools/scenarios');
const PROJECT = 'demo-cyclone';
const NS = PROJECT;                         // the namespace the function trigger listens on
const RULES_NS = PROJECT + '-default-rtdb';  // the namespace the repo's database.rules.json is loaded onto
const DB = `http://127.0.0.1:9000`;
const received = [];
let failMode = false;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    received.push({ url: req.url, body: JSON.parse(body || '{}') });
    res.statusCode = failMode ? 500 : 200;
    res.end('{"ok":true}');
  });
}).listen(9999);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (p) => `${DB}${p}.json?ns=${NS}`;
const owner = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const put = (p, b, h = owner, m = 'PUT') => fetch(url(p), { method: m, headers: h, body: JSON.stringify(b) });
async function waitFor(n, ms = 15000) {
  const t = Date.now();
  while (received.length < n && Date.now() - t < ms) await sleep(250);
  return received.length;
}
const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + e.message]); } };

(async () => {
  // rules (checked on the namespace where the repo rules are loaded)
  const rurl = (p) => `${DB}${p}.json?ns=${RULES_NS}`;
  const json = { 'Content-Type': 'application/json' };
  await fetch(rurl('/weather_station/ambient'), { method: 'PUT', headers: owner, body: JSON.stringify({ pressure_hPa: 993.4 }) });
  const denied = await fetch(rurl('/weather_station/ambient'), { method: 'PUT', headers: json, body: JSON.stringify({ x: 1 }) });
  check('rules: unauthenticated write to /weather_station is rejected', () => assert.strictEqual(denied.status, 401));
  const deniedFlag = await fetch(rurl('/weather_station/alert_status'), { method: 'PATCH', headers: json, body: JSON.stringify({ cyclone_warning: true }) });
  check('rules: unauthenticated write of the warning flag is rejected', () => assert.strictEqual(deniedFlag.status, 401));
  const pubRead = await fetch(rurl('/weather_station/ambient'));
  check('rules: public read of /weather_station works', () => assert.strictEqual(pubRead.status, 200));
  const otherRead = await fetch(rurl('/something_else'));
  check('rules: read outside /weather_station is rejected', () => assert.strictEqual(otherRead.status, 401));

  // device writes (owner stands in for the device credential) on the trigger namespace
  await put('/weather_station/ambient', { temperature: 27.3, humidity: 91, pressure_hPa: 993.42, pressure_station_hPa: 988.1, pressure_change_3h: -3.4, wind_speed: 16.1 });

  // 1: flag false -> no message
  await put('/weather_station/alert_status', { cyclone_warning: false }, owner, 'PATCH');
  await sleep(4000);
  check('flag written as false sends nothing', () => assert.strictEqual(received.length, 0));

  // 2: flag true -> exactly one message
  await put('/weather_station/alert_status', { cyclone_warning: true }, owner, 'PATCH');
  const n1 = await waitFor(1);
  await sleep(2000);
  check('false -> true sends exactly one message', () => assert.strictEqual(received.length, 1, `got ${n1}/${received.length}`));
  if (received[0]) {
    check('message goes to the configured chat id', () => assert.strictEqual(received[0].body.chat_id, '12345'));
    check('message path uses the configured token', () => assert.match(received[0].url, /^\/botfake-token-for-emulator\/sendMessage$/));
    check('message carries the live readings', () => {
      assert.match(received[0].body.text, /Pressure: 993\.4 hPa/);
      assert.match(received[0].body.text, /3 h pressure change: -3\.4 hPa/);
      assert.match(received[0].body.text, /Wind speed: 16\.1 m\/s/);
    });
  }

  // 3: true again -> no new message
  await put('/weather_station/alert_status', { cyclone_warning: true }, owner, 'PATCH');
  await sleep(4000);
  check('true -> true (repeat write) sends nothing more', () => assert.strictEqual(received.length, 1));

  // 4: clear then raise again -> second message
  await put('/weather_station/alert_status', { cyclone_warning: false }, owner, 'PATCH');
  await sleep(2500);
  check('true -> false sends nothing', () => assert.strictEqual(received.length, 1));
  await put('/weather_station/alert_status', { cyclone_warning: true }, owner, 'PATCH');
  await waitFor(2);
  check('a new false -> true sends a second message', () => assert.strictEqual(received.length, 2));

  // 5: Telegram outage -> function must not crash (checked in the emulator log by the caller)
  failMode = true;
  await put('/weather_station/alert_status', { cyclone_warning: false }, owner, 'PATCH');
  await sleep(2500);
  await put('/weather_station/alert_status', { cyclone_warning: true }, owner, 'PATCH');
  await waitFor(3);
  await sleep(2000);
  check('function still called Telegram during an outage (500)', () => assert.strictEqual(received.length, 3));

  // 6: model scoring (scoreLiveHistory). Needs LIVE_SCORING_ENABLED=true in .env.local.
  // The history is synthetic and the "storm" is a plumbing scenario (pressure falls 3 hPa/h, wind
  // rises 1.5 m/s/h), not a realistic cyclone: it was chosen so the real exported forest crosses
  // its threshold at storm hour 3 and stays above it. A precondition check below fails loudly
  // if a rebuilt model no longer does that.
  failMode = false;
  await sleep(3000);                          // let earlier recordHourlyHistory triggers finish
  const H = 3600 * 1000;
  const base = Math.floor(Date.now() / H) * H - H;   // storm hour 0 = the previous UTC hour (row age 1-2 h)
  const key = (i) => hourKey(new Date(base + i * H));
  const rowAt = (i) => scenarioRow('storm', i);   // tools/scenarios.js, shared with the simulator
  const model = loadModel();
  const local = {};
  for (let i = -30; i <= 13; i++) local[key(i)] = rowAt(i);
  const offline = (i) => scoreHour(model, local, key(i), null);
  const flagged = [];
  for (let i = 0; i <= 11; i++) flagged.push(offline(i).predicted);
  check('precondition: the real model flags storm hours 3 to 11 and not hours 0 to 2',
    () => assert.deepStrictEqual(flagged, [false, false, false, ...new Array(9).fill(true)]));

  await put('/weather_station/history', null);
  await put('/weather_station/model_status', null);
  await put('/weather_station/model_state', null);
  await put('/weather_station/model_alarm_until_s', null);
  const m0 = received.length;
  const getJson = async (p) => (await fetch(url(p))).json();
  async function statusFor(i, ms = 15000) {
    const t = Date.now();
    let s = null;
    while (Date.now() - t < ms) {
      s = await getJson('/weather_station/model_status');
      if (s && s.hour === key(i)) return s;
      await sleep(250);
    }
    return s;
  }
  const writeHour = (i) => put(`/weather_station/history/${key(i)}`, rowAt(i));

  // 30 calm hours in one write; their triggers are stale or lack a full window, so nothing is scored
  const calm = {};
  for (let i = -30; i < 0; i++) calm[key(i)] = rowAt(i);
  await put('/weather_station/history', calm, owner, 'PATCH');
  await sleep(6000);
  check('calm history alone sends nothing', () => assert.strictEqual(received.length, m0));

  const st = {};
  for (const i of [0, 1, 2]) {
    await writeHour(i);
    st[i] = await statusFor(i);
  }
  check('storm hours 0 to 2 are scored below the threshold: no alert', () => {
    for (const i of [0, 1, 2]) {
      assert.strictEqual(st[i].status, 'scored', JSON.stringify(st[i]));
      assert.strictEqual(st[i].predicted, false);
      assert.strictEqual(st[i].alert, undefined);   // a null is not stored, so the field is absent
      assert.ok(st[i].probability < st[i].threshold);
    }
    assert.strictEqual(received.length, m0);
  });

  const alarmBelow = await getJson('/weather_station/model_alarm_until_s');
  check('buzzer deadline is 0 while the model sees no risk', () => assert.strictEqual(alarmBelow, 0));

  await writeHour(3);
  st[3] = await statusFor(3);
  await waitFor(m0 + 1);
  const alarmAt3 = await getJson('/weather_station/model_alarm_until_s');
  check('when the model predicts risk the buzzer deadline is about now + 90 min', () => {
    const left = alarmAt3 - Date.now() / 1000;
    assert.ok(left > 5400 - 120 && left <= 5400 + 5, `deadline is ${left} s ahead`);
  });
  check('storm hour 3 crosses the threshold: first warning sent once', () => {
    assert.strictEqual(st[3].alert, 'first', JSON.stringify(st[3]));
    assert.ok(st[3].probability >= st[3].threshold);
    assert.strictEqual(received.length, m0 + 1);
    assert.match(received[m0].body.text, /Cyclone risk alert/);
    assert.match(received[m0].body.text, /Model score: \d+ %/);
    assert.match(received[m0].body.text, /not an official warning/);
    assert.strictEqual(received[m0].body.chat_id, '12345');
  });
  const state3 = await getJson('/weather_station/model_state');
  check('the first warning time is stored in model_state', () => assert.deepStrictEqual(state3, { lastFirstMs: base + 3 * H }));

  for (const i of [4, 5, 6, 7, 8]) {
    await writeHour(i);
    st[i] = await statusFor(i);
  }
  check('hours 4 to 8 (still risky, inside the 6 h gap): no message', () => {
    for (const i of [4, 5, 6, 7, 8]) {
      assert.strictEqual(st[i].predicted, true);
      assert.strictEqual(st[i].alert, undefined, `hour ${i}: ${JSON.stringify(st[i])}`);
    }
    assert.strictEqual(received.length, m0 + 1);
  });

  await writeHour(9);
  st[9] = await statusFor(9);
  await waitFor(m0 + 2);
  check('6 h after the first warning, still risky: one follow-up', () => {
    assert.strictEqual(st[9].alert, 'followup', JSON.stringify(st[9]));
    assert.strictEqual(received.length, m0 + 2);
    assert.match(received[m0 + 1].body.text, /follow-up/);
  });
  const state9 = await getJson('/weather_station/model_state');
  check('model_state unchanged by the follow-up', () => assert.deepStrictEqual(state9, { lastFirstMs: base + 3 * H }));

  // Telegram outage on a first warning: state must not advance, so the next hour retries it
  await put('/weather_station/model_state', null);
  failMode = true;
  await writeHour(10);
  st[10] = await statusFor(10);
  await waitFor(m0 + 3);
  const stateFail = await getJson('/weather_station/model_state');
  check('Telegram down on a first warning: attempted, recorded as failed, state not advanced', () => {
    assert.strictEqual(st[10].alert, 'first_send_failed', JSON.stringify(st[10]));
    assert.strictEqual(received.length, m0 + 3);
    assert.strictEqual(stateFail, null);
  });
  failMode = false;
  await writeHour(11);
  st[11] = await statusFor(11);
  await waitFor(m0 + 4);
  const stateRetry = await getJson('/weather_station/model_state');
  check('next hour, Telegram back: the first warning is sent and stored', () => {
    assert.strictEqual(st[11].alert, 'first', JSON.stringify(st[11]));
    assert.strictEqual(received.length, m0 + 4);
    assert.deepStrictEqual(stateRetry, { lastFirstMs: base + 11 * H });
  });

  // a missing hour (12 skipped): no score, no message
  await writeHour(13);
  const stGap = await statusFor(13);
  const alarmGap = await getJson('/weather_station/model_alarm_until_s');
  check('a missing hour in the 25 h window: not scored, no message, buzzer deadline left alone', () => {
    assert.strictEqual(stGap.status, 'insufficient_history', JSON.stringify(stGap));
    assert.strictEqual(received.length, m0 + 4);
    assert.ok(alarmGap > Date.now() / 1000, 'deadline from the last scored risky hour is still in force');
  });

  for (const [r, n] of results) console.log(r, n);
  console.log(`${results.filter((x) => x[0] === 'PASS').length}/${results.length} passed`);
  server.close();
  process.exit(results.some((x) => x[0] === 'FAIL') ? 1 : 0);
})();

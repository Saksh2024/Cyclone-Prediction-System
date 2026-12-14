// Scores live readings with the exported random forest and applies the alert policy.
// Pure functions, no Firebase: tested in scorer.test.js.
//
// The model file is written by ml_pipeline/export_model.py (model/rf_<h>h.json). The tree walk
// reproduces scikit-learn's predict_proba: each tree gives the class-1 fraction of the leaf the
// row lands in, and the forest averages them. scikit-learn casts features to float32 before
// comparing with a threshold, so Math.fround is applied here too.
//
// The alert policy mirrors alert_schedule() in ml_pipeline/train_model.py, the version that was
// evaluated on the test years (scorer.test.js checks both give the same answers on one fixture):
//   - first warning when the model predicts risk and the last first warning is at least
//     HOLD_HOURS ago (or there was none);
//   - then up to REMINDERS follow-ups at REMINDER_INTERVAL_H hour steps after the first warning,
//     each sent only if the model still predicts risk in that hour.

const fs = require('fs');
const path = require('path');
const { buildFeatures, parseHourKey, windowRows } = require('./live_history');

const HOLD_HOURS = 48;          // equals the label horizon (LEAD_HOURS) of the 48 h model
const REMINDERS = 4;
const REMINDER_INTERVAL_H = 6;
const HOUR_MS = 3600 * 1000;

function loadModel(file) {
  const p = file || path.join(__dirname, 'model', 'rf_48h.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/** Class-1 probability of one tree for a feature vector (array in model.features order). */
function treeProbability(tree, x) {
  let node = 0;
  while (tree.f[node] !== -1) {
    node = x[tree.f[node]] <= tree.t[node] ? tree.l[node] : tree.r[node];
  }
  return tree.v[node];
}

/**
 * Forest probability for a feature object (keys = model.features). Returns null if any
 * feature is missing or not a finite number.
 */
function predictProbability(model, features) {
  const x = new Float64Array(model.features.length);
  for (let i = 0; i < x.length; i++) {
    const v = features ? features[model.features[i]] : undefined;
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    x[i] = Math.fround(v);
  }
  let sum = 0;
  for (const tree of model.trees) sum += treeProbability(tree, x);
  return sum / model.trees.length;
}

/**
 * One scoring step of the alert policy.
 * state: { lastFirstMs: number|null }  (time of the last first warning)
 * nowMs: the hour being scored (use the top of the UTC hour)
 * predicted: true if probability >= threshold
 * Returns { kind: 'first' | 'followup' | null, state }. Does not mutate `state`.
 */
function decideAlert(state, nowMs, predicted) {
  const last = state && typeof state.lastFirstMs === 'number' ? state.lastFirstMs : null;
  if (!predicted) return { kind: null, state: { lastFirstMs: last } };
  if (last === null || nowMs - last >= HOLD_HOURS * HOUR_MS) {
    return { kind: 'first', state: { lastFirstMs: nowMs } };
  }
  const since = nowMs - last;
  for (let k = 1; k <= REMINDERS; k++) {
    if (since === k * REMINDER_INTERVAL_H * HOUR_MS) return { kind: 'followup', state: { lastFirstMs: last } };
  }
  return { kind: null, state: { lastFirstMs: last } };
}

/**
 * Score the hour `endKey` (e.g. "2026121403") from a history object keyed by hour key.
 * Returns { status: 'scored', probability, threshold, predicted, kind, state, features }
 * or { status: 'insufficient_history' | 'missing_values', state } when it cannot score
 * (state is returned unchanged then, so a gap never produces or resets an alert).
 */
function scoreHour(model, history, endKey, state) {
  const unchanged = { lastFirstMs: state && typeof state.lastFirstMs === 'number' ? state.lastFirstMs : null };
  const rows = windowRows(history, endKey);
  if (!rows) return { status: 'insufficient_history', state: unchanged };
  const features = buildFeatures(rows);
  if (!features) return { status: 'missing_values', state: unchanged };
  const probability = predictProbability(model, features);
  if (probability === null) return { status: 'missing_values', state: unchanged };
  const predicted = probability >= model.alert_threshold;
  const { kind, state: next } = decideAlert(unchanged, parseHourKey(endKey).getTime(), predicted);
  return {
    status: 'scored', probability, threshold: model.alert_threshold, predicted, kind, state: next, features,
  };
}

module.exports = {
  HOLD_HOURS, REMINDERS, REMINDER_INTERVAL_H, HOUR_MS,
  loadModel, treeProbability, predictProbability, decideAlert, scoreHour,
};

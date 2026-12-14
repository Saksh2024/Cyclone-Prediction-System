"""
Export the trained random forest to JSON so the Cloud Function can score live readings
without Python (cloud_functions/functions/scorer.js evaluates it).

The forest is the same one train_model.py evaluates: same hyperparameters (make_random_forest),
same 9 sensor features, trained on 2000-2014 only. Validation and test years are not used to
fit it, so the reported test numbers describe this exact model.

Also writes a small parity fixture (feature rows plus the probabilities scikit-learn gives for
them). The JS tests check that scorer.js reproduces those probabilities, so a mismatch between
the two implementations is caught.

Run from ml_pipeline/ (needs data/dataset_<h>h.csv from build_dataset.py):
    python export_model.py
"""

import json
from pathlib import Path

import numpy as np

from build_dataset import LEAD_HOURS, SENSOR_FEATURES
from train_model import RF_ALERT_THRESHOLD, SEED, load_splits, make_random_forest

FUNCTIONS_DIR = Path(__file__).resolve().parent.parent / "cloud_functions" / "functions"
MODEL_PATH = FUNCTIONS_DIR / "model" / f"rf_{LEAD_HOURS}h.json"
FIXTURE_PATH = FUNCTIONS_DIR / "model" / f"parity_{LEAD_HOURS}h.json"
FIXTURE_ROWS = 200


def tree_arrays(tree):
    """Flat arrays for one tree: feature index (-1 = leaf), threshold, left, right, P(class 1)."""
    t = tree.tree_
    counts = t.value[:, 0, :]
    p1 = counts[:, 1] / counts.sum(axis=1)
    leaf = t.children_left == -1
    return {
        "f": [-1 if x else int(f) for x, f in zip(leaf, t.feature)],
        "t": [0.0 if x else float(th) for x, th in zip(leaf, t.threshold)],
        "l": [int(x) for x in t.children_left],
        "r": [int(x) for x in t.children_right],
        "v": [float(v) if x else 0.0 for x, v in zip(leaf, p1)],
    }


def main():
    train, _, test = load_splits()
    rf = make_random_forest()
    rf.fit(train[SENSOR_FEATURES], train["label"])
    assert list(rf.classes_) == [0, 1]

    model = {
        "format": 1,
        "lead_hours": LEAD_HOURS,
        "features": SENSOR_FEATURES,
        "alert_threshold": RF_ALERT_THRESHOLD,
        "trained_on": "2000-2014",
        "trees": [tree_arrays(e) for e in rf.estimators_],
    }
    MODEL_PATH.parent.mkdir(exist_ok=True)
    MODEL_PATH.write_text(json.dumps(model, separators=(",", ":")))
    nodes = sum(len(t["f"]) for t in model["trees"])
    print(f"wrote {MODEL_PATH} ({MODEL_PATH.stat().st_size / 1e6:.1f} MB, "
          f"{len(model['trees'])} trees, {nodes} nodes)")

    # parity fixture: rows from the test years, spread over the whole period
    rows = test[SENSOR_FEATURES].iloc[np.linspace(0, len(test) - 1, FIXTURE_ROWS).astype(int)]
    prob = rf.predict_proba(rows)[:, 1]
    FIXTURE_PATH.write_text(json.dumps({
        "features": SENSOR_FEATURES,
        "rows": rows.values.tolist(),
        "probability": [float(p) for p in prob],
    }, separators=(",", ":")))
    print(f"wrote {FIXTURE_PATH} ({FIXTURE_ROWS} rows, seed {SEED})")
    write_policy_fixture()


def write_policy_fixture():
    """Hourly 0/1 predictions for one station plus the first warnings and follow-ups that
    train_model.alert_schedule (the evaluated policy) produces for them. scorer.test.js replays
    the predictions through decideAlert and must get the same alerts."""
    import pandas as pd
    from train_model import alert_schedule

    rng = np.random.default_rng(SEED)
    n = 24 * 60
    pred = np.zeros(n, dtype=int)
    for start in rng.choice(n - 80, size=14, replace=False):   # bursts of predicted risk, some overlapping
        pred[start:start + rng.integers(1, 40)] = 1
    pred[rng.random(n) < 0.03] = 1                              # plus isolated single-hour alerts
    start_time = pd.Timestamp("2021-06-01 00:00")
    df = pd.DataFrame({"station": "S", "time": start_time + pd.to_timedelta(np.arange(n), unit="h")})
    first, follow = alert_schedule(df, pred)
    path = FUNCTIONS_DIR / "model" / "policy_fixture.json"
    path.write_text(json.dumps({
        "start": start_time.strftime("%Y-%m-%dT%H:00:00Z"),
        "predicted": pred.tolist(), "first": first.tolist(), "followup": follow.tolist(),
    }, separators=(",", ":")))
    print(f"wrote {path} ({int(pred.sum())} predicted hours, {int(first.sum())} first, {int(follow.sum())} follow-ups)")


if __name__ == "__main__":
    main()

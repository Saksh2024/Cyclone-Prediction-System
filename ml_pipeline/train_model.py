"""
Cyclone early-warning model: "will a cyclone-strength system pass within
300 km of this station in the next LEAD_HOURS hours?" (48 by default; set the
environment variable CYCLONE_LEAD_HOURS to change it, in build_dataset and here)

Trained and evaluated on real hourly weather (Open-Meteo / ERA5) labelled with
NOAA IBTrACS best tracks. See build_dataset.py for the label rule.

Split is by TIME, never random:
    train       2000-2014
    validation  2015-2018   (used only to choose the alert threshold)
    test        2019-2025   (touched once, for the reported numbers)

Run:
    python ml_pipeline/fetch_data.py
    python ml_pipeline/build_dataset.py
    python ml_pipeline/train_model.py
"""

import json
import os
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import RandomForestClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (average_precision_score, confusion_matrix,
                             fbeta_score, precision_score, recall_score,
                             roc_auc_score)
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from build_dataset import FEATURES as ALL_FEATURES, LEAD_HOURS, SENSOR_FEATURES
from fetch_data import DATA_DIR

RESULTS_DIR = Path(__file__).resolve().parent.parent / "results"
SEED = 42
# "sensor" (default): only features the station's three sensors can measure.
# "all": also gusts and rainfall, which the station cannot measure (comparison only).
FEATURE_SET = os.environ.get("CYCLONE_FEATURES", "sensor")
FEATURES = SENSOR_FEATURES if FEATURE_SET == "sensor" else ALL_FEATURES
SUFFIX = f"{LEAD_HOURS}h" + ("" if FEATURE_SET == "sensor" else "_allfeatures")
# Operating point for the random forest, chosen by the project owner on 2026-12-14 from the
# validation false-alert/recall trade-off (results/operating_points_<h>h.csv), not from test.
# 0.85 gives about 3 false first alerts per station-year on validation for the 9-feature model.
RF_ALERT_THRESHOLD = 0.85


TRAIN_END, VAL_END = 2014, 2018   # train 2000-2014, validation 2015-2018, test 2019-2025 (fixed before any result was seen)


def split_by_year(df):
    y = df["time"].dt.year
    return df[y <= TRAIN_END], df[(y > TRAIN_END) & (y <= VAL_END)], df[y > VAL_END]


def load_splits():
    return split_by_year(pd.read_csv(DATA_DIR / f"dataset_{LEAD_HOURS}h.csv", parse_dates=["time"]))


def make_random_forest():
    """The random forest used for the reported results and for the exported live model
    (export_model.py). One definition, so they cannot drift apart."""
    return RandomForestClassifier(n_estimators=300, max_depth=12, min_samples_leaf=20,
                                  class_weight="balanced_subsample", n_jobs=-1, random_state=SEED)


def firmware_rule(df):
    """The fixed threshold rule used on the ESP32: pressure < 995 hPa and wind > 15 m/s."""
    return ((df["pressure_msl"] < 995.0) & (df["wind_speed_10m"] > 15.0)).astype(int).values


def pick_threshold(y_true, prob):
    """Threshold on the validation set that maximises F2 (recall weighted over precision)."""
    best_t, best = 0.5, -1.0
    for t in np.linspace(0.02, 0.98, 97):
        f2 = fbeta_score(y_true, (prob >= t).astype(int), beta=2, zero_division=0)
        if f2 > best:
            best_t, best = t, f2
    return float(best_t)


REMINDERS = 4            # follow-up messages after the first warning
REMINDER_INTERVAL_H = 6  # hours between follow-ups


def alert_schedule(test, y_pred, hold_hours=LEAD_HOURS, reminders=REMINDERS,
                   interval_h=REMINDER_INTERVAL_H):
    """The alert policy, applied per station on hourly 0/1 predictions.

    - First warning: the first predicted-positive hour, once the station is not
      within `hold_hours` of its previous first warning.
    - Up to `reminders` follow-ups at +interval, +2*interval, ... after the first
      warning, each sent only if the model still predicts positive at that hour.
    Returns (first, follow_up) as 0/1 arrays aligned with `test`."""
    t = test.reset_index(drop=True)
    first = np.zeros(len(t), dtype=int)
    follow = np.zeros(len(t), dtype=int)
    for station, g in t.groupby("station"):
        times = g["time"].values
        idx_by_time = dict(zip(times, g.index))
        last = None
        for i in g.index[(y_pred[g.index] == 1)]:
            now = g.at[i, "time"]
            if last is not None and (now - last) < pd.Timedelta(hours=hold_hours):
                continue
            first[i] = 1
            last = now
            for k in range(1, reminders + 1):
                j = idx_by_time.get(np.datetime64(now + pd.Timedelta(hours=interval_h * k)))
                if j is not None and y_pred[j] == 1:
                    follow[j] = 1
    return first, follow


def alert_metrics(test, alerts):
    """Count issued alerts. An alert is true if a cyclone is due within the horizon
    (the hour is labelled positive), otherwise false."""
    t = test.reset_index(drop=True)
    sel = alerts == 1
    true_a = int(t.loc[sel, "label"].sum())
    n = int(sel.sum())
    station_years = t["station"].nunique() * t["time"].dt.year.nunique()
    return {"alerts_issued": n, "true_alerts": true_a, "false_alerts": n - true_a,
            "alert_precision": round(true_a / n, 3) if n else None,
            "false_alerts_per_station_year": round((n - true_a) / station_years, 2)}


def hour_metrics(y_true, y_pred, prob=None):
    tn, fp, fn, tp = confusion_matrix(y_true, y_pred, labels=[0, 1]).ravel()
    m = {
        "test_hours": int(len(y_true)),
        "test_positive_hours": int(y_true.sum()),
        "tp": int(tp), "fp": int(fp), "fn": int(fn), "tn": int(tn),
        "precision": round(float(precision_score(y_true, y_pred, zero_division=0)), 3),
        "recall": round(float(recall_score(y_true, y_pred, zero_division=0)), 3),
        "false_negative_rate": round(float(fn / max(fn + tp, 1)), 3),
    }
    if prob is not None:
        m["pr_auc"] = round(float(average_precision_score(y_true, prob)), 3)
        m["roc_auc"] = round(float(roc_auc_score(y_true, prob)), 3)
    return m


def event_metrics(test, y_pred):
    """An event = one (station, cyclone). It counts as warned if the model alerts at
    least once during that event's label window. Also reports the lead of the first alert."""
    t = test.assign(pred=y_pred)
    rows = []
    for (station, event), g in t[t["label"] == 1].groupby(["station", "event"]):
        hit = g[g["pred"] == 1]
        lead = None
        if len(hit):
            # hours between the first alert and the cyclone first coming within the radius
            # (the label window opens LEAD_HOURS before that moment)
            arrival = g["time"].min() + pd.Timedelta(hours=LEAD_HOURS)
            lead = float((arrival - hit["time"].min()).total_seconds() / 3600.0)
        # warned = first alert came at or before the cyclone first got within the radius
        rows.append({"station": station, "event": event.rsplit("_", 1)[0],
                     "warned": bool(lead is not None and lead >= 0),
                     "alert_after_arrival": bool(lead is not None and lead < 0),
                     "first_alert_lead_hours": lead})
    ev = pd.DataFrame(rows)
    neg = t[t["label"] == 0]
    n_station_years = t["station"].nunique() * t["time"].dt.year.nunique()
    return {
        "events": int(len(ev)),
        "events_warned_in_advance": int(ev["warned"].sum()),
        "events_alert_only_after_arrival": int(ev["alert_after_arrival"].sum()),
        "events_warned_at_least_24h_ahead": int((ev["first_alert_lead_hours"] >= 24).sum()),
        "median_lead_hours_of_warned_events": (round(float(ev.loc[ev["warned"], "first_alert_lead_hours"].median()), 1)
                                               if ev["warned"].any() else None),
        "false_alarm_hours": int(neg["pred"].sum()),
        "false_alarm_hours_per_station_year": round(float(neg["pred"].sum() / n_station_years), 1),
    }, ev


def add_alert_level(test, pred):
    """Metrics for the alert policy: one first warning per event (hold = LEAD_HOURS)
    plus up to 4 follow-ups at 6 h intervals while the model still agrees."""
    alerts, follow = alert_schedule(test, pred)
    ev_summary, ev = event_metrics(test, alerts)
    years = test["station"].nunique() * test["time"].dt.year.nunique()
    return {**alert_metrics(test, alerts),
            "follow_up_messages": int(follow.sum()),
            "messages_total": int(alerts.sum() + follow.sum()),
            "messages_per_station_year": round(float((alerts.sum() + follow.sum()) / years), 1),
            "events_warned_in_advance": ev_summary["events_warned_in_advance"],
            "events_warned_at_least_24h_ahead": ev_summary["events_warned_at_least_24h_ahead"],
            "median_lead_hours_of_warned_events": ev_summary["median_lead_hours_of_warned_events"],
            "events_missed": int((~ev["warned"] & ~ev["alert_after_arrival"]).sum())}


def main():
    RESULTS_DIR.mkdir(exist_ok=True)
    train, val, test = load_splits()
    print(f"train {len(train)} rows / {int(train['label'].sum())} positive hours | "
          f"val {len(val)} / {int(val['label'].sum())} | "
          f"test {len(test)} / {int(test['label'].sum())}")

    results = {"split": {"train": "2000-2014", "validation": "2015-2018", "test": "2019-2025"},
               "features": FEATURE_SET,
               "feature_list": FEATURES,
               "label": f"cyclone-strength (>=34 kt) IBTrACS track point within 300 km in next {LEAD_HOURS} h",
               "models": {}}
    y_test = test["label"].values

    # baseline 1: the fixed threshold rule from the firmware
    pred = firmware_rule(test)
    m = hour_metrics(y_test, pred)
    m["events"], _ = event_metrics(test, pred)
    m["alert_policy"] = add_alert_level(test, pred)
    results["models"]["firmware_threshold_rule"] = m

    # baseline 2: logistic regression; model: random forest
    lr = make_pipeline(StandardScaler(),
                       LogisticRegression(max_iter=1000, class_weight="balanced", random_state=SEED))
    rf = make_random_forest()

    for name, model in [("logistic_regression", lr), ("random_forest", rf)]:
        model.fit(train[FEATURES], train["label"])
        if name == "random_forest":
            thr = RF_ALERT_THRESHOLD
        else:   # baseline: threshold from validation F2
            thr = pick_threshold(val["label"].values, model.predict_proba(val[FEATURES])[:, 1])
        prob = model.predict_proba(test[FEATURES])[:, 1]
        pred = (prob >= thr).astype(int)
        m = hour_metrics(y_test, pred, prob)
        m["alert_threshold"] = round(thr, 2)
        m["alert_threshold_source"] = ("fixed by project owner (validation trade-off)" if name == "random_forest"
                                       else "max F2 on validation")
        m["events"], ev = event_metrics(test, pred)
        m["alert_policy"] = add_alert_level(test, pred)
        results["models"][name] = m
        if name == "random_forest":
            _, ev_once = event_metrics(test, alert_schedule(test, pred)[0])
            ev_once.to_csv(RESULTS_DIR / f"event_results_random_forest_{SUFFIX}.csv", index=False)
            ev.to_csv(RESULTS_DIR / f"event_results_random_forest_hourly_{SUFFIX}.csv", index=False)
            imp = sorted(zip(FEATURES, rf.feature_importances_), key=lambda x: -x[1])
            results["random_forest_feature_importance"] = {k: round(float(v), 3) for k, v in imp}

    (RESULTS_DIR / f"metrics_{SUFFIX}.json").write_text(json.dumps(results, indent=2))
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()

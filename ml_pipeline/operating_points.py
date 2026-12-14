"""
Alert-threshold trade-off for the random forest under the alert policy
(first warning, then up to 4 follow-ups at 6 h intervals, hold = horizon).

Pick the threshold on the VALIDATION columns. The test columns are shown only so the
effect can be seen afterwards; do not tune on them.

Run:  CYCLONE_LEAD_HOURS=48 python ml_pipeline/operating_points.py
      -> results/operating_points_<LEAD_HOURS>h.csv
"""

import pandas as pd
from sklearn.ensemble import RandomForestClassifier

import train_model as tm
from build_dataset import LEAD_HOURS

THRESHOLDS = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95]


def main():
    train, val, test = tm.load_splits()
    rf = RandomForestClassifier(n_estimators=300, max_depth=12, min_samples_leaf=20,
                                class_weight="balanced_subsample", n_jobs=-1,
                                random_state=tm.SEED).fit(train[tm.FEATURES], train["label"])
    probs = {"val": (val, rf.predict_proba(val[tm.FEATURES])[:, 1]),
             "test": (test, rf.predict_proba(test[tm.FEATURES])[:, 1])}
    rows = []
    for thr in THRESHOLDS:
        row = {"threshold": thr}
        for name, (df, p) in probs.items():
            pred = (p >= thr).astype(int)
            first, follow = tm.alert_schedule(df, pred)
            am = tm.alert_metrics(df, first)
            es, _ = tm.event_metrics(df, first)
            yrs = df["station"].nunique() * df["time"].dt.year.nunique()
            row[f"{name}_events"] = es["events"]
            row[f"{name}_warned"] = es["events_warned_in_advance"]
            row[f"{name}_warned_24h_plus"] = es["events_warned_at_least_24h_ahead"]
            row[f"{name}_false_first_alerts_per_stn_yr"] = am["false_alerts_per_station_year"]
            row[f"{name}_messages_per_stn_yr"] = round(float((first.sum() + follow.sum()) / yrs), 1)
        rows.append(row)
    out = pd.DataFrame(rows)
    out.to_csv(tm.RESULTS_DIR / f"operating_points_{tm.SUFFIX}.csv", index=False)
    print(out.to_string(index=False))


if __name__ == "__main__":
    main()

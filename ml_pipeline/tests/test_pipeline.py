"""
Small tests for the data pipeline. Run from the repo root:

    python -m unittest discover -s ml_pipeline/tests -v
"""

import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import build_dataset as bd          # noqa: E402
import train_model as tm            # noqa: E402


def setUpModule():
    # the tests below are written for a 24 h horizon whatever the project default is
    bd.LEAD_HOURS = 24
    tm.LEAD_HOURS = 24


def hourly(start, hours):
    return pd.date_range(start, periods=hours, freq="h")


def weather(hours=100, seed=0):
    rng = np.random.default_rng(seed)
    return pd.DataFrame({
        "time": hourly("2022-06-01", hours),
        "pressure_msl": 1005 + rng.normal(0, 2, hours),
        "temperature_2m": 28 + rng.normal(0, 1, hours),
        "relative_humidity_2m": rng.uniform(60, 95, hours),
        "wind_speed_10m": rng.uniform(0, 10, hours),
        "wind_gusts_10m": rng.uniform(5, 15, hours),
        "precipitation": rng.uniform(0, 2, hours),
    })


class TestHaversine(unittest.TestCase):
    def test_one_degree_of_latitude(self):
        self.assertAlmostEqual(bd.haversine_km(20, 87, 21, 87), 111.19, delta=0.2)

    def test_zero_distance(self):
        self.assertAlmostEqual(float(bd.haversine_km(20, 87, 20, 87)), 0.0)


class TestDewPoint(unittest.TestCase):
    def test_saturated_air_has_zero_depression(self):
        self.assertAlmostEqual(float(bd.dew_point_depression(28.0, 100.0)), 0.0, places=6)

    def test_known_value(self):
        # 25 C at 50 % RH: dew point about 13.9 C, so depression about 11.1 C
        self.assertAlmostEqual(float(bd.dew_point_depression(25.0, 50.0)), 11.1, delta=0.2)


class TestLabel(unittest.TestCase):
    def setUp(self):
        # one track point, 12:00 on 2022-06-03, right at the station, strong enough
        self.tracks = pd.DataFrame({
            "SID": ["X1"], "NAME": ["TEST"],
            "time": [pd.Timestamp("2022-06-03 12:00")],
            "LAT": [20.0], "LON": [87.0], "wind_kt": [50.0],
        })
        self.times = hourly("2022-06-01", 100)

    def test_window_is_24h_before_the_point(self):
        label, event = bd.label_hours(self.times, 20.0, 87.0, self.tracks)
        pos = self.times[label]
        self.assertEqual(pos.min(), pd.Timestamp("2022-06-02 12:00"))   # point - 24 h, inclusive
        self.assertEqual(pos.max(), pd.Timestamp("2022-06-03 11:00"))   # point itself excluded
        self.assertEqual(int(label.sum()), 24)
        self.assertTrue(all(e == "TEST_X1" for e in event[label]))
        self.assertTrue(all(e == "" for e in event[~label]))

    def test_far_track_gives_no_label(self):
        far = self.tracks.assign(LAT=[27.0])      # about 780 km away
        label, _ = bd.label_hours(self.times, 20.0, 87.0, far)
        self.assertEqual(int(label.sum()), 0)

    def test_radius_boundary(self):
        # 2.5 deg north is about 278 km (inside), 3.0 deg is about 334 km (outside)
        inside, _ = bd.label_hours(self.times, 20.0, 87.0, self.tracks.assign(LAT=[22.5]))
        outside, _ = bd.label_hours(self.times, 20.0, 87.0, self.tracks.assign(LAT=[23.0]))
        self.assertEqual(int(inside.sum()), 24)
        self.assertEqual(int(outside.sum()), 0)

    def test_overlapping_windows_merge(self):
        second = self.tracks.assign(time=[pd.Timestamp("2022-06-03 15:00")])
        both = pd.concat([self.tracks, second], ignore_index=True)
        label, _ = bd.label_hours(self.times, 20.0, 87.0, both)
        self.assertEqual(int(label.sum()), 27)    # 24 h plus 3 more hours, no double count


class TestNoFutureLeakage(unittest.TestCase):
    def test_features_at_t_ignore_later_rows(self):
        full = weather(100)
        t = 60
        base = bd.add_features(full.iloc[: t + 1])            # data up to and including t
        # corrupt everything after t, features at t must not change
        corrupted = full.copy()
        for c in corrupted.columns.drop("time"):
            corrupted.loc[t + 1:, c] = 1e6
        after = bd.add_features(corrupted)
        cols = ["dpd", "dp3", "dp6", "dp24", "dwind3", "gust_max6", "rain6"]
        pd.testing.assert_series_equal(base.loc[t, cols], after.loc[t, cols], check_names=False)

    def test_pressure_drop_is_current_minus_past(self):
        df = weather(40)
        df["pressure_msl"] = np.arange(40, dtype=float)      # rises 1 hPa per hour
        out = bd.add_features(df)
        self.assertEqual(out.loc[10, "dp3"], 3.0)
        self.assertEqual(out.loc[30, "dp24"], 24.0)
        self.assertTrue(np.isnan(out.loc[2, "dp3"]))


class TestSplit(unittest.TestCase):
    def test_year_boundaries_do_not_overlap(self):
        t = pd.date_range("1999-12-31 23:00", "2026-01-01 00:00", freq="h")
        df = pd.DataFrame({"time": t})
        train, val, test = tm.split_by_year(df)
        self.assertEqual(train["time"].dt.year.max(), 2014)
        self.assertEqual(val["time"].dt.year.min(), 2015)
        self.assertEqual(val["time"].dt.year.max(), 2018)
        self.assertEqual(test["time"].dt.year.min(), 2019)
        self.assertEqual(len(train) + len(val) + len(test), len(df))
        self.assertLess(train["time"].max(), val["time"].min())
        self.assertLess(val["time"].max(), test["time"].min())


class TestEventMetrics(unittest.TestCase):
    def frame(self):
        # one station, one event, window of 24 h whose "arrival" is the hour after the window
        t = hourly("2022-06-02 12:00", 24)
        return pd.DataFrame({"time": t, "station": "S", "label": 1, "event": "TEST_X1"})

    def test_lead_time_and_warned(self):
        df = self.frame()
        pred = np.zeros(len(df), dtype=int)
        pred[5] = 1                                   # first alert 5 h into the window
        m, ev = tm.event_metrics(df, pred)
        self.assertEqual(ev.loc[0, "first_alert_lead_hours"], 19.0)   # 24 - 5
        self.assertTrue(ev.loc[0, "warned"])
        self.assertEqual(m["events_warned_in_advance"], 1)

    def test_missed_event(self):
        df = self.frame()
        m, ev = tm.event_metrics(df, np.zeros(len(df), dtype=int))
        self.assertFalse(ev.loc[0, "warned"])
        self.assertFalse(ev.loc[0, "alert_after_arrival"])
        self.assertTrue(pd.isna(ev.loc[0, "first_alert_lead_hours"]))

    def test_false_alarms_counted_on_negative_hours_only(self):
        df = pd.concat([self.frame(),
                        pd.DataFrame({"time": hourly("2022-07-01", 10), "station": "S",
                                      "label": 0, "event": ""})], ignore_index=True)
        pred = np.zeros(len(df), dtype=int)
        pred[-3:] = 1
        m, _ = tm.event_metrics(df, pred)
        self.assertEqual(m["false_alarm_hours"], 3)


class TestAlertCounts(unittest.TestCase):
    def frame(self, hours=200):
        return pd.DataFrame({"time": hourly("2022-06-01", hours), "station": "S",
                             "label": 0, "event": ""})

    def test_alert_counts(self):
        df = self.frame(100)
        df.loc[50:70, "label"] = 1
        alerts = np.zeros(len(df), dtype=int)
        alerts[[5, 55]] = 1                               # one false, one true
        m = tm.alert_metrics(df, alerts)
        self.assertEqual((m["alerts_issued"], m["true_alerts"], m["false_alerts"]), (2, 1, 1))


class TestAlertSchedule(unittest.TestCase):
    def frame(self, hours=200):
        return pd.DataFrame({"time": hourly("2022-06-01", hours), "station": "S",
                             "label": 0, "event": ""})

    def test_first_warning_then_followups_every_6h_while_values_support(self):
        df = self.frame()
        pred = np.zeros(len(df), dtype=int)
        pred[10:41] = 1                          # model stays above threshold for 31 h
        first, follow = tm.alert_schedule(df, pred, hold_hours=48)
        self.assertEqual(list(np.flatnonzero(first)), [10])
        self.assertEqual(list(np.flatnonzero(follow)), [16, 22, 28, 34])   # 4 follow-ups, not 5

    def test_followup_skipped_when_values_no_longer_support(self):
        df = self.frame()
        pred = np.zeros(len(df), dtype=int)
        pred[[10, 16, 28]] = 1                   # 22 h is below threshold, 28 h is above
        first, follow = tm.alert_schedule(df, pred, hold_hours=48)
        self.assertEqual(list(np.flatnonzero(follow)), [16, 28])

    def test_at_most_four_followups(self):
        df = self.frame()
        pred = np.ones(len(df), dtype=int)[:]
        first, follow = tm.alert_schedule(df, pred, hold_hours=48)
        self.assertEqual(int(follow[:48].sum()), 4)
        self.assertEqual(list(np.flatnonzero(first)), [0, 48, 96, 144, 192])   # re-arms after the hold


class TestSensorFeatures(unittest.TestCase):
    def test_only_features_the_station_can_measure(self):
        banned = {"wind_gusts_10m", "precipitation", "gust_max6", "rain6"}   # no gust or rain sensor
        self.assertFalse(banned & set(bd.SENSOR_FEATURES))
        self.assertTrue(set(bd.SENSOR_FEATURES) <= set(bd.FEATURES))
        self.assertEqual(len(bd.SENSOR_FEATURES), 9)

    def test_matches_the_cloud_function_list(self):
        js = (Path(__file__).resolve().parents[2] / "cloud_functions" / "functions" / "live_history.js").read_text()
        block = js[js.index("const SENSOR_FEATURES = ["):js.index("];", js.index("const SENSOR_FEATURES = ["))]
        names = [n.strip().strip("'") for n in block.split("[", 1)[1].replace("\n", " ").split(",") if n.strip()]
        self.assertEqual(sorted(names), sorted(bd.SENSOR_FEATURES))


if __name__ == "__main__":
    unittest.main()

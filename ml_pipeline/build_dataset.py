"""
Build the labelled modelling table from the cached downloads.

Label rule (documented in the README):
  An hour t at a station is POSITIVE if an IBTrACS best-track point of a North
  Indian Ocean system at cyclonic-storm strength or above (>= 34 kt) lies within
  LABEL_RADIUS_KM of the station at some time in (t, t + LEAD_HOURS].
So the model is asked: "will a cyclone come close within the next LEAD_HOURS hours?"

Features use only information available at time t (current values and past
changes), never anything from the future.

Run:  python ml_pipeline/build_dataset.py   ->  data/dataset_<LEAD_HOURS>h.csv
      (CYCLONE_LEAD_HOURS=48 python ml_pipeline/build_dataset.py for a 48 h horizon)
"""

import os
from pathlib import Path

import numpy as np
import pandas as pd

from fetch_data import DATA_DIR, START_DATE, STATIONS

LABEL_RADIUS_KM = 300.0
# warning horizon in hours; set with the environment variable CYCLONE_LEAD_HOURS
LEAD_HOURS = int(os.environ.get("CYCLONE_LEAD_HOURS", "48"))
MIN_WIND_KT = 34.0


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = np.radians(lat1), np.radians(lat2)
    dphi = p2 - p1
    dlmb = np.radians(lon2) - np.radians(lon1)
    a = np.sin(dphi / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dlmb / 2) ** 2
    return 2 * r * np.arcsin(np.sqrt(a))


def load_tracks():
    """IBTrACS rows at or above cyclonic-storm strength, from START_DATE onwards."""
    # row 0 of data is a units row; skip it
    t = pd.read_csv(DATA_DIR / "ibtracs_NI.csv", skiprows=[1], low_memory=False)
    t["time"] = pd.to_datetime(t["ISO_TIME"], errors="coerce")
    for c in ["LAT", "LON", "WMO_WIND", "USA_WIND"]:
        t[c] = pd.to_numeric(t[c], errors="coerce")
    # wind: agency (IMD) value where present, else JTWC value
    t["wind_kt"] = t["WMO_WIND"].fillna(t["USA_WIND"])
    t = t[(t["time"] >= START_DATE) & (t["wind_kt"] >= MIN_WIND_KT)]
    return t[["SID", "NAME", "time", "LAT", "LON", "wind_kt"]].dropna().reset_index(drop=True)


def dew_point_depression(temp_c, rh):
    """Temperature minus dew point (Magnus formula)."""
    a, b = 17.62, 243.12
    rh = np.clip(rh, 1, 100)
    gamma = np.log(rh / 100.0) + a * temp_c / (b + temp_c)
    dew = b * gamma / (a - gamma)
    return temp_c - dew


def add_features(df):
    """Add the engineered features. Every feature at row t uses rows <= t only."""
    df = df.copy()
    df["dpd"] = dew_point_depression(df["temperature_2m"], df["relative_humidity_2m"])
    df["dp3"] = df["pressure_msl"] - df["pressure_msl"].shift(3)
    df["dp6"] = df["pressure_msl"] - df["pressure_msl"].shift(6)
    df["dp24"] = df["pressure_msl"] - df["pressure_msl"].shift(24)
    df["dwind3"] = df["wind_speed_10m"] - df["wind_speed_10m"].shift(3)
    df["gust_max6"] = df["wind_gusts_10m"].rolling(6).max()
    df["rain6"] = df["precipitation"].rolling(6).sum()
    return df


def label_hours(times, lat, lon, tracks):
    """Return (label, event) arrays for the hourly timestamps `times` at one station.

    An hour is positive if a qualifying track point within LABEL_RADIUS_KM falls in
    (t, t + LEAD_HOURS], i.e. t is in [point - LEAD_HOURS, point)."""
    d = haversine_km(lat, lon, tracks["LAT"].values, tracks["LON"].values)
    near = tracks[d <= LABEL_RADIUS_KM][["SID", "NAME", "time"]]
    label = np.zeros(len(times), dtype=bool)
    event = np.array([""] * len(times), dtype=object)
    times = np.asarray(times, dtype="datetime64[ns]")
    for _, row in near.iterrows():
        lo = row["time"] - pd.Timedelta(hours=LEAD_HOURS)
        mask = (times >= np.datetime64(lo)) & (times < np.datetime64(row["time"]))
        label |= mask
        event[mask] = f"{row['NAME']}_{row['SID']}"
    return label, event


def station_frame(name, lat, lon, tracks):
    df = pd.read_csv(DATA_DIR / f"weather_{name}.csv", parse_dates=["time"])
    df = add_features(df.sort_values("time").reset_index(drop=True))
    label, event = label_hours(df["time"].values, lat, lon, tracks)
    df["station"] = name
    df["label"] = label.astype(int)
    df["event"] = event
    return df


# Features the station can actually measure with its three sensors (BMP180, DHT22, anemometer).
# No gust or rain sensor, so wind_gusts_10m, precipitation, gust_max6 and rain6 are excluded.
# Must match SENSOR_FEATURES in cloud_functions/functions/live_history.js.
SENSOR_FEATURES = [
    "pressure_msl", "temperature_2m", "relative_humidity_2m", "wind_speed_10m",
    "dpd", "dp3", "dp6", "dp24", "dwind3",
]

# All engineered features, for comparison only (the dataset keeps every column).
FEATURES = [
    "pressure_msl", "temperature_2m", "relative_humidity_2m", "wind_speed_10m",
    "wind_gusts_10m", "precipitation", "dpd", "dp3", "dp6", "dp24", "dwind3",
    "gust_max6", "rain6",
]

if __name__ == "__main__":
    tracks = load_tracks()
    print(f"{len(tracks)} track points >= {MIN_WIND_KT} kt since {START_DATE}, "
          f"{tracks['SID'].nunique()} systems")
    frames = [station_frame(n, la, lo, tracks) for n, (la, lo) in STATIONS.items()]
    out = pd.concat(frames, ignore_index=True).dropna(subset=FEATURES)
    out.to_csv(DATA_DIR / f"dataset_{LEAD_HOURS}h.csv", index=False)
    print(f"{len(out)} rows, {int(out['label'].sum())} positive hours "
          f"({100 * out['label'].mean():.2f}%)")
    pos = out[out["label"] == 1]
    years = pd.to_datetime(pos["time"]).dt.year
    print("positive hours by year:", pos.groupby(years).size().to_dict())
    print("systems that triggered at least one positive:",
          sorted({e.rsplit("_", 1)[0] for e in pos["event"].unique() if e}))

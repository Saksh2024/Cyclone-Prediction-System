"""
Download the two real data sources used by the cyclone early-warning model.

1. Hourly surface weather from the Open-Meteo historical archive (ERA5 reanalysis)
   for a few stations around the Bay of Bengal coast of eastern India.
2. NOAA IBTrACS v04r01 best-track records for the North Indian Ocean basin,
   used later to label which hours were followed by a cyclone nearby.

Files are cached in data/ (git-ignored). Run:  python ml_pipeline/fetch_data.py
"""

import time
from pathlib import Path

import pandas as pd
import requests

DATA_DIR = Path(__file__).resolve().parent.parent / "data"

# name -> (latitude, longitude). Kharagpur is the original IoT station site; the
# others are coastal points that cyclones actually cross.
STATIONS = {
    "Kharagpur": (22.32, 87.32),
    "Digha": (21.63, 87.55),
    "Paradip": (20.32, 86.61),
    "Puri": (19.81, 85.83),
}
START_DATE = "2000-01-01"
END_DATE = "2025-12-31"
HOURLY = [
    "temperature_2m",
    "relative_humidity_2m",
    "pressure_msl",
    "wind_speed_10m",
    "wind_gusts_10m",
    "precipitation",
]
OPEN_METEO_URL = "https://archive-api.open-meteo.com/v1/archive"
IBTRACS_URL = (
    "https://www.ncei.noaa.gov/data/international-best-track-archive-for-climate-stewardship-ibtracs/"
    "v04r01/access/csv/ibtracs.NI.list.v04r01.csv"
)


def fetch_station(name, lat, lon):
    out = DATA_DIR / f"weather_{name}.csv"
    if out.exists():
        print(f"  {name}: cached")
        return
    params = {
        "latitude": lat,
        "longitude": lon,
        "start_date": START_DATE,
        "end_date": END_DATE,
        "hourly": ",".join(HOURLY),
        "wind_speed_unit": "ms",
        "timezone": "UTC",
    }
    for attempt in range(4):
        r = requests.get(OPEN_METEO_URL, params=params, timeout=120)
        if r.status_code == 200:
            break
        print(f"  {name}: HTTP {r.status_code}, retrying...")
        time.sleep(15 * (attempt + 1))
    r.raise_for_status()
    df = pd.DataFrame(r.json()["hourly"])
    df.insert(1, "station", name)
    df.to_csv(out, index=False)
    print(f"  {name}: {len(df)} hourly rows -> {out.name}")


def fetch_ibtracs():
    out = DATA_DIR / "ibtracs_NI.csv"
    if out.exists():
        print("  IBTrACS: cached")
        return
    r = requests.get(IBTRACS_URL, timeout=300)
    r.raise_for_status()
    out.write_bytes(r.content)
    print(f"  IBTrACS: {len(r.content) / 1e6:.1f} MB -> {out.name}")


if __name__ == "__main__":
    DATA_DIR.mkdir(exist_ok=True)
    print("Fetching Open-Meteo hourly archive...")
    for station, (la, lo) in STATIONS.items():
        fetch_station(station, la, lo)
        time.sleep(3)
    print("Fetching IBTrACS North Indian Ocean best tracks...")
    fetch_ibtracs()
    print("Done.")

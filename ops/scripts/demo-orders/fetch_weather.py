"""Download the real daily rainfall used by generate.py.

Usage:  python fetch_weather.py [--start 2026-01-01] [--end YYYY-MM-DD] [--out weather/rain_daily.csv]

Source: Open-Meteo Historical Weather API (https://open-meteo.com/en/docs/historical-weather-api),
ERA5 reanalysis from ECMWF / Copernicus, data licence CC BY 4.0. One value per day and city: the
precipitation sum in mm over the local day (Asia/Ho_Chi_Minh). The coordinates must stay equal to
CITY_COORDINATES in apps/backend/ai-service/app/main.py, so the generator and the AI weather analysis
read the same grid cell.
"""
import argparse
import csv
import json
import urllib.parse
import urllib.request
from datetime import date, timedelta
from pathlib import Path

CITIES = {  # key: (latitude, longitude, name)
    'hcm': (10.7769, 106.7009, 'TP Ho Chi Minh (Quan 1)'),
    'dng': (16.0678, 108.2208, 'Da Nang (Hai Chau)'),
}
ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive'


def fetch(lat: float, lon: float, start: date, end: date) -> list[tuple[str, float]]:
    query = urllib.parse.urlencode({
        'latitude': lat, 'longitude': lon,
        'start_date': start.isoformat(), 'end_date': end.isoformat(),
        'daily': 'precipitation_sum', 'timezone': 'Asia/Ho_Chi_Minh',
    })
    with urllib.request.urlopen(f'{ARCHIVE_URL}?{query}', timeout=60) as resp:
        daily = json.loads(resp.read().decode('utf-8'))['daily']
    return [(day, mm) for day, mm in zip(daily['time'], daily['precipitation_sum']) if mm is not None]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--start', default='2026-01-01')
    parser.add_argument('--end', help='last day (YYYY-MM-DD), default: yesterday')
    parser.add_argument('--out', default=str(Path(__file__).parent / 'weather' / 'rain_daily.csv'))
    args = parser.parse_args()
    start = date.fromisoformat(args.start)
    end = date.fromisoformat(args.end) if args.end else date.today() - timedelta(days=1)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, 'w', encoding='utf-8', newline='') as fh:
        writer = csv.writer(fh, lineterminator='\n')
        writer.writerow(['date', 'city', 'precipitation_mm'])
        for key, (lat, lon, name) in CITIES.items():
            rows = fetch(lat, lon, start, end)
            for day, mm in rows:
                writer.writerow([day, key, mm])
            print(f'{name}: {len(rows)} days, {rows[0][0]} -> {rows[-1][0]}')
    print(f'written {out}')


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""
Convert a Fitbit Google Takeout export into whoops' canonical hr.csv and
steps.csv — no account access needed, runs entirely offline.

Get the export: takeout.google.com -> deselect all -> Fitbit -> export.
The zip contains per-day JSON files like
  Takeout/Fitbit/Global Export Data/heart_rate-2026-06-01.json
    [{"dateTime": "06/01/26 09:30:01", "value": {"bpm": 76, "confidence": 3}}]
  Takeout/Fitbit/Global Export Data/steps-2026-06-01.json
    [{"dateTime": "06/01/26 09:30:00", "value": "31"}]

Timestamps are *naive local time* in US date order — pass the same --tz to
whoops.py that your Fitbit profile uses.

  python3 fitbit_to_csv.py takeout.zip --start 2026-06-01 --end 2026-06-08
  python3 whoops.py --hr hr.csv --steps steps.csv --cal calendar.zip --tz America/New_York
"""

import argparse
import csv
import json
import os
import re
import sys
import zipfile
from datetime import datetime


def parse_dt(s):
    return datetime.strptime(s, "%m/%d/%y %H:%M:%S")


def members(path):
    """Yield (kind, date, fileobj) for heart_rate-*/steps-* JSON members."""
    pat = re.compile(r"(heart_rate|steps)-(\d{4}-\d{2}-\d{2})\.json$")
    if os.path.isdir(path):
        for root, _, files in os.walk(path):
            for f in files:
                m = pat.search(f)
                if m:
                    yield m.group(1), m.group(2), open(os.path.join(root, f))
    else:
        zf = zipfile.ZipFile(path)
        for n in zf.namelist():
            m = pat.search(n)
            if m:
                yield m.group(1), m.group(2), zf.open(n)


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("takeout", help="Takeout zip (or unpacked folder)")
    ap.add_argument("--start", help="YYYY-MM-DD (inclusive)")
    ap.add_argument("--end", help="YYYY-MM-DD (exclusive)")
    ap.add_argument("--out-hr", default="hr.csv")
    ap.add_argument("--out-steps", default="steps.csv")
    args = ap.parse_args()

    hr, steps = [], []
    n_files = 0
    for kind, date, fh in members(args.takeout):
        if args.start and date < args.start:
            continue
        if args.end and date >= args.end:
            continue
        n_files += 1
        try:
            data = json.load(fh)
        except json.JSONDecodeError:
            continue
        finally:
            fh.close()
        for row in data:
            try:
                t = parse_dt(row["dateTime"])
                v = row["value"]
                if kind == "heart_rate":
                    hr.append((t, float(v["bpm"] if isinstance(v, dict) else v)))
                else:
                    steps.append((t, float(v)))
            except (KeyError, TypeError, ValueError):
                continue
    if not hr:
        sys.exit("no heart_rate-*.json files matched — is this a Fitbit "
                 "Takeout export? (check --start/--end too)")

    hr.sort()
    steps.sort()
    with open(args.out_hr, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "bpm"])
        w.writerows((t.isoformat(), round(v) if v == int(v) else v)
                    for t, v in hr)
    with open(args.out_steps, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "steps"])
        w.writerows((t.isoformat(), round(v)) for t, v in steps)
    print(f"read {n_files} files -> {len(hr):,} HR samples ({args.out_hr}), "
          f"{len(steps):,} step samples ({args.out_steps})", file=sys.stderr)
    print("timestamps are Fitbit-local — pass the matching --tz to whoops.py",
          file=sys.stderr)


if __name__ == "__main__":
    main()

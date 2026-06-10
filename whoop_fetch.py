#!/usr/bin/env python3
"""
Pull per-minute heart rate from WHOOP's *unofficial* app API into hr.csv.

WHOOP's official developer API and CSV export only give summaries (recovery,
strain, sleep) — not the continuous heart-rate stream. The mobile app,
however, talks to an endpoint that serves your own HR time series, and the
community has long used it for personal data export. This script logs in
with your own WHOOP credentials and downloads that stream.

  python3 whoop_fetch.py --email you@example.com \
      --start 2026-06-01 --end 2026-06-08 --out hr.csv

Notes:
  * Your password is read interactively (never passed on the command line)
    and is sent only to api-7.whoop.com, the same host the app uses.
  * This endpoint is unofficial and may change or disappear at any time.
    If it stops working, the Apple Health export route in the README is
    the fallback.
  * Only use this with your own account.
"""

import argparse
import csv
import getpass
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

API = "https://api-7.whoop.com"


def _post_json(url, payload):
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def _get_json(url, token):
    req = urllib.request.Request(
        url, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def login(email, password):
    try:
        resp = _post_json(f"{API}/oauth/token", {
            "grant_type": "password",
            "issueRefresh": False,
            "username": email,
            "password": password,
        })
    except urllib.error.HTTPError as e:
        if e.code in (400, 401, 403):
            sys.exit("login failed — check email/password "
                     "(accounts using social login may not work here)")
        raise
    return resp["access_token"], resp["user"]["id"]


def fetch_day(token, user_id, day, step):
    start = day.strftime("%Y-%m-%dT00:00:00.000Z")
    end = (day + timedelta(days=1)).strftime("%Y-%m-%dT00:00:00.000Z")
    qs = urllib.parse.urlencode(
        {"start": start, "end": end, "order": "t", "step": step})
    data = _get_json(
        f"{API}/users/{user_id}/metrics/heart_rate?{qs}", token)
    return data.get("values", [])


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--email", required=True)
    ap.add_argument("--start", required=True, help="YYYY-MM-DD (UTC)")
    ap.add_argument("--end", required=True, help="YYYY-MM-DD (UTC, exclusive)")
    ap.add_argument("--step", type=int, default=60,
                    help="seconds between samples (default 60)")
    ap.add_argument("--out", default="hr.csv")
    args = ap.parse_args()

    password = getpass.getpass("WHOOP password: ")
    print("logging in ...", file=sys.stderr)
    token, user_id = login(args.email, password)

    day = datetime.strptime(args.start, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    end = datetime.strptime(args.end, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    rows = []
    while day < end:
        values = fetch_day(token, user_id, day, args.step)
        print(f"  {day.date()}  {len(values):>5} samples", file=sys.stderr)
        for v in values:
            t = datetime.fromtimestamp(v["time"] / 1000, tz=timezone.utc)
            rows.append((t.isoformat(), v["data"]))
        day += timedelta(days=1)

    if not rows:
        sys.exit("no data returned — check the date range covers days you "
                 "wore the strap")
    with open(args.out, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "bpm"])
        w.writerows(rows)
    print(f"wrote {len(rows):,} samples to {args.out}", file=sys.stderr)
    print(f"next:  python3 whoops.py --hr {args.out} --cal your_calendar.ics "
          f"--tz America/New_York --me you@example.com", file=sys.stderr)


if __name__ == "__main__":
    main()

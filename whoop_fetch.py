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


def _dig(d, *paths):
    """First non-None value among dotted paths into nested dicts."""
    for path in paths:
        cur = d
        for key in path.split("."):
            cur = cur.get(key) if isinstance(cur, dict) else None
            if cur is None:
                break
        if cur is not None:
            return cur
    return None


def fetch_summaries(token, user_id, start, end):
    """Best-effort daily recovery + workouts from the unofficial cycles API.
    The schema is undocumented and shifts — extraction is defensive."""
    qs = urllib.parse.urlencode({
        "start": start.strftime("%Y-%m-%dT00:00:00.000Z"),
        "end": end.strftime("%Y-%m-%dT00:00:00.000Z")})
    data = _get_json(f"{API}/users/{user_id}/cycles?{qs}", token)
    cycles = data if isinstance(data, list) else data.get("cycles", [])
    daily, workouts = {}, []
    for c in cycles:
        if not isinstance(c, dict):
            continue
        days = c.get("days") or []
        day = days[0] if days else _dig(c, "during.lower")
        rec = c.get("recovery") or {}
        if day and isinstance(rec, dict) and rec:
            hrv = _dig(rec, "heartRateVariabilityRmssd", "hrv")
            daily[str(day)[:10]] = {
                "recovery_pct": _dig(rec, "score", "recoveryScore"),
                "rhr": _dig(rec, "restingHeartRate", "rhr"),
                "hrv_ms": round(hrv * 1000, 1) if isinstance(hrv, float) and hrv < 1 else hrv,
            }
        for w in (_dig(c, "strain.workouts") or []):
            s = _dig(w, "during.lower", "start")
            e = _dig(w, "during.upper", "end")
            if s and e:
                workouts.append((s, e, str(_dig(w, "sportName", "sportId",
                                                "name") or "workout").lower()))
    return daily, workouts


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--email", required=True)
    ap.add_argument("--start", required=True, help="YYYY-MM-DD (UTC)")
    ap.add_argument("--end", required=True, help="YYYY-MM-DD (UTC, exclusive)")
    ap.add_argument("--step", type=int, default=60,
                    help="seconds between samples (default 60)")
    ap.add_argument("--out", default="hr.csv")
    ap.add_argument("--with-summaries", action="store_true",
                    help="also pull daily recovery + workouts into "
                         "daily.csv / workouts.csv (best effort — "
                         "unofficial schema)")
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

    if args.with_summaries:
        try:
            daily, workouts = fetch_summaries(
                token, user_id,
                datetime.strptime(args.start, "%Y-%m-%d"),
                datetime.strptime(args.end, "%Y-%m-%d"))
        except Exception as e:  # unofficial schema — fail soft
            print(f"summaries failed ({e}) — try whoop_oauth_fetch.py "
                  f"or the app's summary export zip", file=sys.stderr)
        else:
            with open("daily.csv", "w", newline="") as f:
                w = csv.writer(f)
                w.writerow(["date", "recovery_pct", "rhr", "hrv_ms"])
                for day in sorted(daily):
                    d = daily[day]
                    w.writerow([day, d["recovery_pct"], d["rhr"], d["hrv_ms"]])
            with open("workouts.csv", "w", newline="") as f:
                w = csv.writer(f)
                w.writerow(["start", "end", "type"])
                w.writerows(sorted(workouts))
            print(f"wrote {len(daily)} days to daily.csv, "
                  f"{len(workouts)} workouts to workouts.csv", file=sys.stderr)
    print(f"next:  python3 whoops.py --hr {args.out} --cal your_calendar.ics "
          f"--tz America/New_York --me you@example.com", file=sys.stderr)


if __name__ == "__main__":
    main()

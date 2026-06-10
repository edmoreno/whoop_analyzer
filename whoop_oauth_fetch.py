#!/usr/bin/env python3
"""
Pull recovery / workout context from WHOOP's *official* developer API (v2)
into whoops' canonical daily.csv + workouts.csv. Runs entirely on your
machine: OAuth2 with a localhost redirect, stdlib only.

Note: the official API has summaries only — continuous heart rate still
comes from whoop_fetch.py (unofficial) or an Apple Health export. This
script is the durable context source if the unofficial API breaks.

One-time setup at developer.whoop.com -> create an app:
  redirect URI: http://localhost:8722/callback
  scopes: read:recovery read:cycles read:workout

  python3 whoop_oauth_fetch.py --client-id ... --client-secret ... \
      --start 2026-06-01 --end 2026-06-08 --tz America/New_York

  python3 whoops.py --hr hr.csv --cal cal.zip --context daily.csv --workouts workouts.csv
"""

import argparse
import csv
import http.server
import json
import secrets
import sys
import threading
import urllib.parse
import urllib.request
from datetime import datetime

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth"
TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token"
API = "https://api.prod.whoop.com/developer/v2"
REDIRECT = "http://localhost:8722/callback"
SCOPES = "read:recovery read:cycles read:workout"


def get_code(auth_url):
    result = {}
    done = threading.Event()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            result["code"] = (q.get("code") or [None])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b"<h2>whoops: connected - you can close this tab.</h2>")
            done.set()

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("localhost", 8722), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print("opening browser for WHOOP consent ...", file=sys.stderr)
    import webbrowser
    if not webbrowser.open(auth_url):
        print(f"open this URL yourself:\n  {auth_url}", file=sys.stderr)
    done.wait(timeout=300)
    srv.shutdown()
    if not result.get("code"):
        sys.exit("no authorization code received (timed out?)")
    return result["code"]


def login(client_id, client_secret):
    state = secrets.token_urlsafe(16)
    auth = AUTH_URL + "?" + urllib.parse.urlencode({
        "response_type": "code", "client_id": client_id,
        "redirect_uri": REDIRECT, "scope": SCOPES, "state": state,
    })
    code = get_code(auth)
    req = urllib.request.Request(
        TOKEN_URL,
        data=urllib.parse.urlencode({
            "grant_type": "authorization_code", "code": code,
            "client_id": client_id, "client_secret": client_secret,
            "redirect_uri": REDIRECT,
        }).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)["access_token"]


def paged(path, token, params):
    """Yield records across nextToken pages."""
    next_token = None
    for _ in range(50):
        q = dict(params)
        if next_token:
            q["nextToken"] = next_token
        url = f"{API}{path}?{urllib.parse.urlencode(q)}"
        req = urllib.request.Request(
            url, headers={"Authorization": f"Bearer {token}"})
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.load(r)
        yield from data.get("records", [])
        next_token = data.get("next_token") or data.get("nextToken")
        if not next_token:
            return


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--client-id", required=True)
    ap.add_argument("--client-secret", required=True)
    ap.add_argument("--start", required=True, help="YYYY-MM-DD")
    ap.add_argument("--end", required=True, help="YYYY-MM-DD (exclusive)")
    ap.add_argument("--tz", default="UTC",
                    help="zone used to assign each cycle to a calendar day")
    ap.add_argument("--out-daily", default="daily.csv")
    ap.add_argument("--out-workouts", default="workouts.csv")
    args = ap.parse_args()

    tz = ZoneInfo(args.tz) if (ZoneInfo and args.tz != "UTC") else None
    token = login(args.client_id, args.client_secret)
    span = {"start": f"{args.start}T00:00:00.000Z",
            "end": f"{args.end}T00:00:00.000Z", "limit": 25}

    def local_date(iso):
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        return (dt.astimezone(tz) if tz else dt).date().isoformat()

    cycles = {}   # cycle id -> local date of cycle start
    for rec in paged("/cycle", token, span):
        if rec.get("id") is not None and rec.get("start"):
            cycles[rec["id"]] = local_date(rec["start"])

    daily = {}
    for rec in paged("/recovery", token, span):
        score = rec.get("score") or {}
        day = cycles.get(rec.get("cycle_id"))
        if not day and rec.get("created_at"):
            day = local_date(rec["created_at"])
        if not day:
            continue
        daily[day] = {
            "recovery_pct": score.get("recovery_score"),
            "rhr": score.get("resting_heart_rate"),
            "hrv_ms": score.get("hrv_rmssd_milli"),
        }

    workouts = []
    for rec in paged("/activity/workout", token, span):
        if rec.get("start") and rec.get("end"):
            workouts.append((rec["start"], rec["end"],
                             (rec.get("sport_name") or "workout").lower()))

    with open(args.out_daily, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["date", "recovery_pct", "rhr", "hrv_ms"])
        for day in sorted(daily):
            d = daily[day]
            w.writerow([day, d["recovery_pct"], d["rhr"], d["hrv_ms"]])
    with open(args.out_workouts, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["start", "end", "type"])
        w.writerows(sorted(workouts))
    print(f"wrote {len(daily)} days ({args.out_daily}), "
          f"{len(workouts)} workouts ({args.out_workouts})", file=sys.stderr)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Pull 1-minute intraday heart rate + steps from the official Fitbit Web API
into whoops' canonical hr.csv / steps.csv. Runs entirely on your machine:
OAuth2 PKCE with a localhost redirect, token cached locally, stdlib only.

One-time setup (2 minutes):
  1. dev.fitbit.com -> Manage -> Register an App
  2. application type: **Personal**  (this is what unlocks your own
     intraday data), redirect URL: http://localhost:8721/
  3. note the Client ID

  python3 fitbit_fetch.py --client-id 23ABCD --start 2026-06-01 --end 2026-06-08

Timestamps are written in your Fitbit profile's local time — pass the
matching --tz to whoops.py.
"""

import argparse
import base64
import csv
import hashlib
import http.server
import json
import os
import secrets
import sys
import threading
import urllib.parse
import urllib.request
import webbrowser
from datetime import date, timedelta

AUTH_URL = "https://www.fitbit.com/oauth2/authorize"
TOKEN_URL = "https://api.fitbit.com/oauth2/token"
API = "https://api.fitbit.com"
REDIRECT = "http://localhost:8721/"
SCOPES = "heartrate activity"
TOKEN_FILE = os.path.expanduser("~/.whoops_fitbit_token.json")


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def get_code(auth_url):
    """Open the browser, catch the redirect on localhost, return ?code=."""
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

    srv = http.server.HTTPServer(("localhost", 8721), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    print("opening browser for Fitbit consent ...", file=sys.stderr)
    if not webbrowser.open(auth_url):
        print(f"open this URL yourself:\n  {auth_url}", file=sys.stderr)
    done.wait(timeout=300)
    srv.shutdown()
    if not result.get("code"):
        sys.exit("no authorization code received (timed out?)")
    return result["code"]


def post_form(url, fields):
    req = urllib.request.Request(
        url, data=urllib.parse.urlencode(fields).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def login(client_id):
    if os.path.exists(TOKEN_FILE):
        tok = json.load(open(TOKEN_FILE))
        try:
            return refresh(client_id, tok)["access_token"]
        except Exception:
            pass  # fall through to a fresh consent
    verifier = b64url(secrets.token_bytes(48))
    challenge = b64url(hashlib.sha256(verifier.encode()).digest())
    auth = AUTH_URL + "?" + urllib.parse.urlencode({
        "response_type": "code", "client_id": client_id, "scope": SCOPES,
        "redirect_uri": REDIRECT,
        "code_challenge": challenge, "code_challenge_method": "S256",
    })
    code = get_code(auth)
    tok = post_form(TOKEN_URL, {
        "client_id": client_id, "grant_type": "authorization_code",
        "code": code, "code_verifier": verifier, "redirect_uri": REDIRECT,
    })
    save_token(tok)
    return tok["access_token"]


def refresh(client_id, tok):
    new = post_form(TOKEN_URL, {
        "client_id": client_id, "grant_type": "refresh_token",
        "refresh_token": tok["refresh_token"],
    })
    save_token(new)
    return new


def save_token(tok):
    with open(TOKEN_FILE, "w") as f:
        json.dump(tok, f)
    os.chmod(TOKEN_FILE, 0o600)
    print(f"token cached in {TOKEN_FILE} (delete it to disconnect)",
          file=sys.stderr)


def get_json(path, token):
    req = urllib.request.Request(
        API + path, headers={"Authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def fetch_day(token, day, resource):
    data = get_json(f"/1/user/-/activities/{resource}/date/{day}/1d/1min.json",
                    token)
    sets = data.get(f"activities-{resource}-intraday", {}).get("dataset", [])
    return [(f"{day}T{p['time']}", p["value"]) for p in sets]


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--client-id", required=True,
                    help="your Personal app's client id (dev.fitbit.com)")
    ap.add_argument("--start", required=True, help="YYYY-MM-DD (inclusive)")
    ap.add_argument("--end", required=True, help="YYYY-MM-DD (exclusive)")
    ap.add_argument("--out-hr", default="hr.csv")
    ap.add_argument("--out-steps", default="steps.csv")
    args = ap.parse_args()

    token = login(args.client_id)
    day = date.fromisoformat(args.start)
    end = date.fromisoformat(args.end)
    hr, steps = [], []
    while day < end:
        got_hr = fetch_day(token, day, "heart")
        got_st = fetch_day(token, day, "steps")
        print(f"  {day}  {len(got_hr):>5} HR · {len(got_st):>5} step minutes",
              file=sys.stderr)
        hr += got_hr
        steps += [(t, v) for t, v in got_st if v]
        day += timedelta(days=1)
    if not hr:
        sys.exit("no intraday data returned — is the app type 'Personal'?")

    with open(args.out_hr, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "bpm"])
        w.writerows(hr)
    with open(args.out_steps, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "steps"])
        w.writerows(steps)
    print(f"wrote {len(hr):,} HR samples ({args.out_hr}), "
          f"{len(steps):,} step minutes ({args.out_steps})", file=sys.stderr)
    print("timestamps are Fitbit-profile local — pass the matching --tz "
          "to whoops.py", file=sys.stderr)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""
Generate a synthetic week of per-minute heart rate + a work calendar so
whoops.py can be demoed without real data.

The cast and meeting mix mirror the original screenshot this project
replicates: pm_growth is the prime suspect, senior_dev is secretly calming,
and the manager looks stressful (naive) but is mostly neutral once you
control for who else is in the room (ridge).

  python3 make_demo.py            # writes demo/hr.csv, demo/calendar_events.json
"""

import csv
import json
import math
import os
import random
from datetime import datetime, timedelta

WEEK = datetime(2026, 6, 1)  # Monday

# (title, weekday, "HH:MM", minutes, attendees, true HR elevation in bpm)
MEETINGS = [
    ("ios standup",      0, "09:30", 25, ["manager", "ios_engg", "engg_1", "pm_growth"],                          11.3),
    ("growth review",    1, "10:00", 60, ["manager", "pm_growth", "team_1_person", "team_2_person"],              11.0),
    ("sprint planning",  2, "09:30", 60, ["manager", "pm_growth", "team_1_person"],                               10.8),
    ("q3 town hall",     3, "09:30", 45, ["manager", "pm_growth", "team_1_person"],                                9.2),
    ("backlog grooming", 3, "11:00", 60, ["pm_growth", "engg_1", "team_2_person"],                                 9.1),
    ("launch sync",      0, "11:00", 45, ["pm_growth", "manager", "ios_engg"],                                     8.2),
    ("perf triage",      2, "11:30", 45, ["manager", "ios_engg", "engg_2", "pm_growth"],                           7.3),
    ("eng all hands",    3, "16:00", 60, ["manager", "senior_dev", "ios_engg", "engg_1", "engg_2", "pm_growth"],   5.5),
    ("release planning", 4, "10:00", 60, ["manager", "pm_growth", "senior_dev", "engg_1", "engg_2"],               5.4),
    ("design sync",      1, "13:30", 45, ["ios_engg", "senior_dev", "engg_1"],                                     2.0),
    ("bug triage",       2, "14:00", 40, ["ios_engg", "engg_1", "engg_2"],                                         2.0),
    ("1:1 manager",      0, "14:00", 30, ["manager"],                                                              1.6),
    ("eng weekly",       1, "15:00", 45, ["manager", "senior_dev", "ios_engg", "engg_1", "engg_2"],                0.1),
    ("arch chat",        3, "14:30", 45, ["manager", "senior_dev", "ios_engg", "engg_1"],                         -0.1),
    ("pairing session",  4, "13:00", 60, ["manager", "senior_dev", "engg_1"],                                     -0.9),
    ("retro",            0, "16:00", 45, ["manager", "senior_dev", "engg_1", "engg_2"],                           -2.4),
    ("demo prep",        2, "16:30", 45, ["senior_dev", "ios_engg", "engg_2"],                                    -2.9),
    ("week wrap",        4, "16:30", 30, ["senior_dev", "manager"],                                               -3.9),
]

# minutes with no HR sample (watch off / charging)
GAPS = {
    4: [(3 * 60 + 11, 2), (4 * 60 + 50, 1), (5 * 60 + 31, 1)],   # Fri: 4 pts
    5: [(10 * 60, 399)],                                          # Sat: partial wear
    6: [(2 * 60 + 17, 2), (23 * 60 + 59, 1)],                     # Sun: 3 pts
}


def circadian(hour):
    if hour < 6:
        return 55.0
    if hour < 8:
        return 55.0 + (hour - 6) / 2.0 * 13.0
    if hour < 21:
        return 68.0
    return 68.0 - (hour - 21) / 3.0 * 12.0


def generate(outdir="demo", seed=115):
    rng = random.Random(seed)
    os.makedirs(outdir, exist_ok=True)

    events = []
    windows = []  # (start_min_abs, dur, amp)
    for title, wd, hhmm, dur, attendees, target in MEETINGS:
        h, mi = map(int, hhmm.split(":"))
        start = WEEK + timedelta(days=wd, hours=h, minutes=mi)
        end = start + timedelta(minutes=dur)
        events.append({
            "title": title,
            "start": start.isoformat(),
            "end": end.isoformat(),
            "attendees": attendees,
        })
        amp = (target + rng.gauss(0, 0.25)) * dur / (dur - 2)
        start_abs = int((start - WEEK).total_seconds() // 60)
        windows.append((start_abs, dur, amp))

    cal_path = os.path.join(outdir, "calendar_events.json")
    with open(cal_path, "w") as f:
        json.dump(events, f, indent=2)

    gap_minutes = set()
    for wd, gaps in GAPS.items():
        for start_min, n in gaps:
            for k in range(n):
                gap_minutes.add(wd * 1440 + start_min + k)

    p1, p2 = rng.uniform(0, 2 * math.pi), rng.uniform(0, 2 * math.pi)
    hr_path = os.path.join(outdir, "hr.csv")
    with open(hr_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "bpm"])
        for m in range(7 * 1440):
            if m in gap_minutes:
                continue
            t = WEEK + timedelta(minutes=m)
            v = circadian(t.hour + t.minute / 60.0)
            v += 2.0 * math.sin(2 * math.pi * m / 300.0 + p1)
            v += 1.5 * math.sin(2 * math.pi * m / 720.0 + p2)
            v += rng.gauss(0, 6.9)
            for start_abs, dur, amp in windows:
                off = m - start_abs
                if 0 <= off < dur:
                    v += amp * min(1.0, (off + 1) / 2.0, (dur - off) / 2.0)
            w.writerow([t.isoformat(), round(max(40, min(185, v)))])

    return hr_path, cal_path


if __name__ == "__main__":
    hr, cal = generate()
    print(f"wrote {hr} and {cal}")
    print("now run:  python3 whoops.py --hr demo/hr.csv "
          "--cal demo/calendar_events.json")

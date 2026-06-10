#!/usr/bin/env python3
"""
Generate a synthetic week of per-minute heart rate + a work calendar (plus
steps, workouts and daily recovery context) so whoops.py can be demoed
without real data.

The cast and meeting mix mirror the original screenshot this project
replicates: pm_growth is the prime suspect, senior_dev is secretly calming,
and the manager looks stressful (naive) but is mostly neutral once you
control for who else is in the room (ridge).

The context streams exist to demonstrate the analysis upgrades:
  * a Tuesday "walk & talk 1:1" — huge raw dbpm, but it's all walking, so
    the motion filter badges it and keeps it out of the attendee model
  * a Thursday morning gym session right inside the town hall's baseline
    window — workout exclusion keeps the baseline honest
  * a pre-meeting HR ramp before "growth review" — the dread metric
  * daily recovery scores that sag as the week's meetings pile up

  python3 make_demo.py    # writes demo/hr.csv, calendar_events.json,
                          #        steps.csv, workouts.csv, daily.csv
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

# the walking meeting: looks like the most stressful slot of the week until
# the motion filter notices it's 100% steps (uses the secondary RNG so the
# base noise sequence — and the calibrated numbers above — stay unchanged)
WALK_MEETING = ("walk & talk 1:1", 1, "12:45", 30, ["ios_engg"], 24.0)

# (weekday, start_min, dur_min, steps_per_min, hr_bump, workout_label|None)
ACTIVITY = [
    (0, 7 * 60,        45,   0, 38.0, "strength"),    # Mon gym
    (3, 8 * 60 + 5,    45,   0, 38.0, "strength"),    # Thu gym, inside the town hall baseline window
    (5, 8 * 60,        90, 112, 42.0, "hike"),        # Sat hike
    (0, 12 * 60 + 10,  20,  95, 12.0, None),          # lunch walks
    (1, 12 * 60 + 10,  20,  95, 12.0, None),
    (2, 12 * 60 + 10,  20,  95, 12.0, None),
    (3, 12 * 60 + 10,  20,  95, 12.0, None),
    (4, 12 * 60 + 10,  20,  95, 12.0, None),
    (3, 9 * 60 + 30,    8,  55,  9.0, None),          # walking into the town hall
]

DREAD = (1, 10 * 60, 15, 8.0)  # ramp up to +8 in the 15 min before growth review

DAILY = [  # (recovery %, rhr, hrv) — recovery sags as the week piles up
    (67, 52, 78), (71, 53, 82), (58, 54, 64), (45, 56, 52),
    (33, 58, 41), (78, 52, 88), (85, 51, 95),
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


def _meeting_window(rng, wd, hhmm, dur, target):
    h, mi = map(int, hhmm.split(":"))
    start = WEEK + timedelta(days=wd, hours=h, minutes=mi)
    amp = (target + rng.gauss(0, 0.25)) * dur / (dur - 2)
    start_abs = int((start - WEEK).total_seconds() // 60)
    return start, start_abs, amp


def generate(outdir="demo", seed=115):
    rng = random.Random(seed)        # base noise — calibrated, do not touch
    rng2 = random.Random(seed + 1)   # everything added later
    os.makedirs(outdir, exist_ok=True)

    events = []
    windows = []  # (start_min_abs, dur, amp)
    for title, wd, hhmm, dur, attendees, target in MEETINGS:
        start, start_abs, amp = _meeting_window(rng, wd, hhmm, dur, target)
        events.append({"title": title, "start": start.isoformat(),
                       "end": (start + timedelta(minutes=dur)).isoformat(),
                       "attendees": attendees})
        windows.append((start_abs, dur, amp))

    title, wd, hhmm, dur, attendees, target = WALK_MEETING
    start, start_abs, amp = _meeting_window(rng2, wd, hhmm, dur, target)
    events.append({"title": title, "start": start.isoformat(),
                   "end": (start + timedelta(minutes=dur)).isoformat(),
                   "attendees": attendees})
    walk_meeting_win = (start_abs, dur, amp)

    cal_path = os.path.join(outdir, "calendar_events.json")
    with open(cal_path, "w") as f:
        json.dump(events, f, indent=2)

    # --- extra deterministic signal: activity bumps, steps, dread ramp ---
    extra = {}        # minute -> hr bump
    steps = {}        # minute -> steps/min
    workouts = []     # (start_dt, end_dt, label)
    for wd, start_min, dur, spm, bump, label in ACTIVITY:
        m0 = wd * 1440 + start_min
        for k in range(dur):
            extra[m0 + k] = extra.get(m0 + k, 0) + bump
            if spm:
                steps[m0 + k] = max(steps.get(m0 + k, 0), spm)
        if label:
            s = WEEK + timedelta(minutes=m0)
            workouts.append((s, s + timedelta(minutes=dur), label))
    wd, end_min, ramp, peak = DREAD
    for k in range(ramp):
        m = wd * 1440 + end_min - ramp + k
        extra[m] = extra.get(m, 0) + peak * (k + 1) / ramp
    ws, wdur, wamp = walk_meeting_win
    for k in range(wdur):
        steps[ws + k] = max(steps.get(ws + k, 0), 105)
        extra[ws + k] = extra.get(ws + k, 0)  # elevation comes via windows
    # ambient sub-threshold steps during the day
    for m in range(7 * 1440):
        t = WEEK + timedelta(minutes=m)
        if 8 <= t.hour < 21 and rng2.random() < 0.12:
            steps[m] = max(steps.get(m, 0), rng2.uniform(4, 26))

    gap_minutes = set()
    for wd, gaps in GAPS.items():
        for start_min, n in gaps:
            for k in range(n):
                gap_minutes.add(wd * 1440 + start_min + k)

    p1, p2 = rng.uniform(0, 2 * math.pi), rng.uniform(0, 2 * math.pi)
    all_windows = windows + [walk_meeting_win]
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
            for start_abs, dur, amp in all_windows:
                off = m - start_abs
                if 0 <= off < dur:
                    v += amp * min(1.0, (off + 1) / 2.0, (dur - off) / 2.0)
            v += extra.get(m, 0)
            w.writerow([t.isoformat(), round(max(40, min(185, v)))])

    steps_path = os.path.join(outdir, "steps.csv")
    with open(steps_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["timestamp", "steps"])
        for m in sorted(steps):
            w.writerow([(WEEK + timedelta(minutes=m)).isoformat(),
                        round(steps[m])])

    workouts_path = os.path.join(outdir, "workouts.csv")
    with open(workouts_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["start", "end", "type"])
        for s, e, label in workouts:
            w.writerow([s.isoformat(), e.isoformat(), label])

    daily_path = os.path.join(outdir, "daily.csv")
    with open(daily_path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["date", "recovery_pct", "rhr", "hrv_ms"])
        for i, (rec, rhr, hrv) in enumerate(DAILY):
            w.writerow([(WEEK + timedelta(days=i)).date().isoformat(),
                        rec, rhr, hrv])

    return {"hr": hr_path, "cal": cal_path, "steps": steps_path,
            "workouts": workouts_path, "daily": daily_path}


if __name__ == "__main__":
    paths = generate()
    print("wrote " + ", ".join(sorted(paths.values())))
    print("now run:  python3 whoops.py --demo")

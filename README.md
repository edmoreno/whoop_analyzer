# whoops

Hook your WHOOP up to your work calendar and find out which coworker spikes
your heart rate.

This is a faithful replica of @the2ndfloorguy's viral "coworker stress
leaderboard" post: it joins
per-minute heart rate with calendar events, scores every meeting against a
90-minute local baseline, then fits a ridge regression over attendees so the
person who *causes* the spikes gets the credit — not the manager who simply
attends everything.

No dependencies. Python 3.9+, standard library only.

## Quickstart (no data needed)

```
python3 whoops.py --demo
```

generates a synthetic week in `./demo/` and prints the full report:

```
[whoops]  hr.csv  ->  per-minute heart rate
          Mon 2026-06-01    1,440 pts
          ...
          Sat 2026-06-06    1,041 pts    partial wear
[whoops]  9,674 HR points

[cal]     calendar_events.json  ->  18 meetings, 8 attendees
[run]     scoring each meeting vs 90-min local baseline ...
[run]     fitting attendee model (ridge) ...

MEETING STRESS   mean HR over surrounding baseline

   dbpm      z  elev  meeting             attendees
  +12.5   1.80   63%   sprint planning    manager, pm_growth, team_1_person
  +11.1   1.61   60%   ios standup        manager, ios_engg, engg_1, pm_growth
   ...
   -4.9  -0.67    2%   retro              manager, senior_dev, engg_1, engg_2

PER-PERSON   ranked by ridge marginal effect (bpm)

  attendee         n   naive   ridge  rel    calming 0 stress
  pm_growth        9    9.79    6.00  high          |████████   prime suspect
  team_1_person    3    8.07    2.60  med           |███        mild stressor
  ios_engg         9   -0.18    1.65  high          |██         slightly raises HR
  engg_1          10   -2.04    1.41  high          |██         slightly raises HR
  team_2_person    2    6.80    0.68  low           |█          thin data
  manager         14    1.68    0.00  high          |           neutral
  engg_2           7   -3.42   -1.38  high        ██|           calming
  senior_dev       9   -7.93   -3.21  high      ████|           calming

wrote meeting_scores.csv, person_scores.csv
```

Note the manager: high naive score (they're in every stressful room) but
~zero ridge effect once you control for who else was there. The regression
is the whole point.

## Run it on your own week

```
python3 whoops.py --hr hr.csv --cal calendar.ics \
    --tz America/New_York --me you@yourco.com --aliases aliases.json
```

### 1. Heart rate (`--hr`), pick whichever works for you

* **Unofficial WHOOP API** — WHOOP's official export only has daily
  summaries, but the app's own API serves your continuous HR stream:

  ```
  python3 whoop_fetch.py --email you@example.com \
      --start 2026-06-01 --end 2026-06-08 --out hr.csv
  ```

  Unofficial, may break, your account only.

* **Apple Health export** — if WHOOP syncs to Apple Health: iPhone Health
  app → profile picture → *Export All Health Data*, then pass the zip
  straight in: `--hr export.zip` (heart-rate records are filtered to the
  WHOOP source automatically).

* **Any CSV** with a time column and a bpm column
  (`timestamp,bpm` / `time,heart_rate` / epoch ms — all auto-detected).
  Samples are binned to per-minute means on load.

### 2. Calendar (`--cal`)

* **Google Calendar**: Settings → *Import & export* → Export, unzip, pass
  the `.ics`. Recurring meetings (daily/weekly rules, exceptions) are
  expanded; all-day events, cancellations, declined invites and meeting
  rooms are dropped.
* **Outlook**: export `.ics` or CSV.
* **Anything else**: a JSON list of
  `{"title", "start", "end", "attendees": ["a@x.com", ...]}`.

### 3. Useful flags

| flag | what it does |
|---|---|
| `--tz` | timezone for naive timestamps + the per-day wear report |
| `--me` | substring of your email/name — you're in every meeting, so you're excluded from the model |
| `--aliases aliases.json` | mask coworkers: `{"jane@corp.com": "manager", "bob": "pm_growth"}` (substring match, applied before anything is printed or written) |
| `--baseline 90` | minutes of baseline on each side of a meeting |
| `--lam 1.0` | ridge penalty; `--lam auto` picks it by leave-one-out CV |
| `--min-coverage 0.5` | drop meetings where the strap was off |
| `--no-color` / `--color` | force plain / force ANSI |

Outputs `meeting_scores.csv` and `person_scores.csv` wherever you run it.

## How the scoring works

* **dbpm** — mean HR during the meeting minus the local baseline: the mean
  of the surrounding ±90 min, excluding minutes inside *any* meeting. Local
  baselines absorb circadian drift and that second coffee.
* **z** — dbpm divided by the baseline's standard deviation.
* **elev** — share of meeting minutes more than 1.5σ above baseline.
* **naive** — mean dbpm of meetings the person attends minus meetings they
  don't. Simple, and confounded: attend lots of meetings, inherit their
  average.
* **ridge** — coefficients of a ridge regression (`dbpm ~ attendees`,
  one-hot, centered, λ=1 by default). Each coefficient is that person's
  *marginal* bpm effect holding the rest of the room constant.
* **rel** — reliability tier from sample size (n ≥ 6 high, 3–5 med, ≤ 2
  low → "thin data").

## Obligatory disclaimer

A week of confounded observational heart-rate data is not a personality
assessment. Deadlines, caffeine, stair sprints to conference rooms, and
back-to-back scheduling all land on whoever happens to be in the invite.
Treat the leaderboard as a conversation piece — keep names masked, and
think about it daily anyway.

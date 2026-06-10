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

## Nothing leaves your machine

This is built so you never have to hand your health or calendar data to
anyone — including an LLM:

* `whoops.py` makes **zero network calls**. It reads local files, prints a
  report, writes two CSVs. That's all. (`grep` it: no `urllib`, no
  `requests`, no sockets.)
* It consumes the raw exports **directly** — the Apple Health `export.zip`
  and the Google Calendar export `.zip` work as-is, no preprocessing, no
  third-party converters.
* The only script that touches the network is `whoop_fetch.py`, which talks
  exclusively to WHOOP's own API with your credentials, from your machine.
* The analysis is **deterministic**: same input files, same numbers, every
  run. There's no sampling and no LLM anywhere in the pipeline — scoring is
  arithmetic against a local baseline, and the leaderboard is a closed-form
  ridge regression (fixed λ=1 by default; `--lam auto` is a deterministic
  grid search).
* `--redact` pseudonymizes every attendee and meeting title
  (`person_01`, `meeting_01`, ...) so the printed report and the output
  CSVs are safe to share or post; the decode mapping is written only to a
  local `redaction_map.json`.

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

Straight from the raw exports, no preprocessing:

```
python3 whoops.py --hr export.zip --cal calendar_export.zip \
    --tz America/New_York --me you@yourco.com --redact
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
  WHOOP source; `--hr-source any` uses everything, e.g. an Apple Watch).

* **Any CSV** with a time column and a bpm column
  (`timestamp,bpm` / `time,heart_rate` / epoch ms — all auto-detected).
  Samples are binned to per-minute means on load.

* **WHOOP's official summary export** zip is detected and explained — it
  only contains daily summaries, not the per-minute stream, so use one of
  the routes above.

### 2. Calendar (`--cal`)

* **Google Calendar**: Settings → *Import & export* → Export — pass the
  downloaded `.zip` directly (or a single `.ics`). Recurring meetings are
  expanded with their exceptions: rescheduled and cancelled occurrences
  (RECURRENCE-ID) are resolved, and all-day events, cancellations, declined
  invites and meeting rooms are dropped. With several calendars in the zip,
  `--cal-name work` picks one; duplicates across calendars are deduped.
* **Outlook**: export `.ics` or CSV.
* **Anything else**: a JSON list of
  `{"title", "start", "end", "attendees": ["a@x.com", ...]}`.

### 3. Useful flags

| flag | what it does |
|---|---|
| `--tz` | timezone for naive timestamps + the per-day wear report |
| `--me` | substring of your email/name — you're in every meeting, so you're excluded from the model |
| `--aliases aliases.json` | mask coworkers: `{"jane@corp.com": "manager", "bob": "pm_growth"}` (substring match, applied before anything is printed or written) |
| `--redact` | pseudonymize people and titles in everything printed/written; decode map stays in a local `redaction_map.json` |
| `--hr-source whoop` | Apple Health source filter (`any` = all sources) |
| `--cal-name SUBSTR` | pick one calendar out of an export zip |
| `--baseline 90` | minutes of baseline on each side of a meeting |
| `--lam 1.0` | ridge penalty; `--lam auto` picks it by leave-one-out CV |
| `--min-coverage 0.5` | drop meetings where the strap was off |
| `--no-color` / `--color` | force plain / force ANSI |

Outputs `meeting_scores.csv` and `person_scores.csv` wherever you run it.

Want the shareable screenshot-style image without screenshotting?
`pip install pillow`, then:

```
python3 whoops.py --hr ... --cal ... --redact --color | python3 render_png.py -o whoops.png
```

## Web UI (React, just as private)

Prefer not to live in a terminal? `web/` has a React version of the whole
thing — drag in the same raw exports, get the meeting heat-map and the
leaderboard as a proper UI, click a person to trace their meetings, toggle
redaction, download the CSVs.

```
cd web
npm install
npm run dev        # or: npm run build && npx vite preview
```

Privacy properties are identical to the CLI: the app is static files, your
exports are parsed **in the browser** (zips included — Apple Health exports
are stream-scanned in a Web Worker, so multi-GB files work without freezing
the page), and nothing is ever uploaded. Build it once and it runs from
`file://` or fully offline. The one optional network feature — the Fitbit
panel — talks exclusively to fitbit.com to pull your own data *into* the
page.

The browser engine is a line-for-line port of `whoops.py`; `npm test`
checks it reproduces the Python tool's numbers exactly across three flag
variants (plain / motion-filtered / controls), and CI runs the whole chain
on every push.

## Context data: the motion filter, recovery, dread & error bars

Add optional context and the analysis gets meaningfully more honest:

```
python3 whoops.py --hr export.zip --cal calendar_export.zip \
    --context whoop_summary.zip --tz America/New_York --me you@co.com
```

* **Motion filter** — walking/workout minutes (steps > 30/min or inside a
  workout) are excluded from meeting scores *and* baselines, each meeting
  shows `act%`, and mostly-walking meetings are badged `~` and kept out of
  the leaderboard model. No more "the walking 1:1 looks like a heart attack".
  Steps and workouts come from the Apple Health zip automatically, from
  `--steps steps.csv` / `--workouts workouts.csv`, or from the WHOOP summary
  export.
* **`--context whoop_summary.zip`** — the official WHOOP app export (Profile
  → Data Export), which has no heart rate but *does* have daily recovery /
  RHR / HRV and workout times: recovery badges per day + workout exclusion.
* **dread** — HR elevation in the 15 min *before* a meeting starts; the
  report calls out the most-dreaded meeting. **linger** — minutes until your
  HR settles after it ends.
* **Jackknife 95% intervals** on every leaderboard coefficient (`±ci`), a
  reliability tier derived from them, and a warning when two people share
  ≥80% of meetings (their effects aren't separable).
* **`--controls`** — opt-in covariates (duration, time of day, size,
  back-to-back) for a "holding context constant" leaderboard. Use with
  multiple weeks of data; it warns when over-parameterized.

Full definitions and caveats: [docs/METHODS.md](docs/METHODS.md).

## Fitbit support

* **No-auth route**: [Google Takeout](https://takeout.google.com) → Fitbit →
  export, then `python3 fitbit_to_csv.py takeout.zip` → `hr.csv` +
  `steps.csv` (~5-second intraday HR).
* **API route** (1-min intraday HR + steps, official Web API): register a
  free **Personal**-type app at dev.fitbit.com, then either
  `python3 fitbit_fetch.py --client-id ... --start ... --end ...` (OAuth
  PKCE with a localhost redirect, stdlib only), or use the *"fetch from
  Fitbit"* panel in the web app — browser-direct PKCE, token stays in your
  browser, requests go only to fitbit.com.

## WHOOP recovery/workout context via API

* `python3 whoop_fetch.py ... --with-summaries` — best-effort daily recovery
  + workouts from the unofficial API in the same login.
* `python3 whoop_oauth_fetch.py --client-id ... --client-secret ...` — the
  same context from the **official** WHOOP developer API (durable, but still
  no continuous HR there), written to `daily.csv` + `workouts.csv` for
  `--context` / `--workouts`.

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

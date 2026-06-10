# How the numbers are made (and how much to trust them)

Everything below is implemented twice — `whoops.py` (CLI) and
`web/src/analysis.js` (browser) — and `web/test/parity.mjs` asserts both
produce identical numbers on the demo dataset across three flag variants.
Everything is deterministic: same inputs, same outputs, no sampling.

## Per-meeting scoring

* **Baseline**: for each meeting, the mean and population SD of per-minute HR
  in the ±90 min around it (configurable), excluding minutes inside *any*
  meeting and any excluded minutes (see motion filter). Local baselines absorb
  circadian drift, caffeine, and day-level state — which is also why a
  recovery-adjusted score is mostly redundant; recovery is shown as context
  instead.
* **dbpm** = mean(meeting minutes) − baseline mean. **z** = dbpm / baseline SD.
* **elev** = share of scored minutes more than 1.5·SD above baseline.
* **dread (`pre_dbpm`)** = mean of the last 15 free minutes before the start,
  minus baseline. Null when fewer than 8 free minutes exist (back-to-back).
* **linger** = minutes after the end until a 5-minute rolling mean returns to
  baseline + dbpm/2. Censored (null) by the next meeting or at 60 min. Zero
  for meetings that weren't elevated.
* **Skipped meetings**: less than 50% HR coverage, or fewer than 20 usable
  baseline minutes. Note the bias this creates: on densely packed days the
  baseline can starve, so *heavy meeting days are underrepresented*.

## Motion filter

A minute is **excluded** when steps > 30/min or it falls inside a workout
interval. Excluded minutes don't count toward meeting scores *or* baselines.
Each meeting reports `active%`; meetings over 50% active are scored on their
raw minutes, badged, and **left out of the attendee model** entirely.

Two-sided caveat: walking inflates HR for non-stress reasons (the filter's
purpose), but pacing during a genuinely stressful call is real signal being
discarded. That's why exclusion is never silent — the share is always shown.

## The attendee model

* **naive** = mean dbpm of meetings the person attends minus meetings they
  don't. Easy to read, badly confounded — attend everything, inherit the
  average.
* **ridge** = coefficients of ridge regression (λ=1 by default) of meeting
  dbpm on attendee one-hots, columns and target centered. Interpretation:
  marginal bpm effect of that person *holding the rest of the room constant*.
  Ridge shrinks toward zero by design, so coefficients are conservative —
  "ridge 6.0" does not mean a causal 6 bpm.
* **±ci** = leave-one-meeting-out **jackknife** 95% interval
  (1.96 · jackknife SE). Chosen over bootstrap because it's deterministic.
  `rel` derives from the interval (≤1.5 high, ≤3.5 med, else low; ≤2 meetings
  is always "thin data").
* **Collinearity**: when two people share ≥80% of their meetings (Jaccard),
  their effects are formally near-inseparable — ridge splits the credit
  arbitrarily smoothly. A warning is printed; the jackknife usually also blows
  up their intervals.
* **`--controls`** adds standardized duration, time-of-day (sin/cos), meeting
  size, and a back-to-back flag to the design matrix. With one week of data
  (~18 meetings) that's ~13 predictors — expect heavy shrinkage and read
  nothing into small differences; a warning fires when predictors > n/2.
  Controls become reasonable with several weeks of data.

## What this is not

One or two weeks of observational, confounded heart-rate data. Deadlines,
coffee, sleep debt, and who happens to schedule the worst time slots all land
on the people in the invite. Error bars and warnings make the uncertainty
visible; they don't make the design causal. Keep names masked.

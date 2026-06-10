// Golden-parity test: the JS engine must reproduce the Python tool's
// numbers exactly (to CSV precision) on the demo dataset.
//
//   python3 whoops.py --demo --no-color --out-dir /tmp/parity   (generate goldens)
//   node test/parity.mjs

import { readFileSync } from 'node:fs';
import {
  binMinutes, binSteps, buildExcluded, scoreMeetings, personTable, daySummary,
} from '../src/analysis.js';
import { loadHeartRate, loadCalendar, loadContext, parseCsv } from '../src/parsers.js';
import { dayKey, dateIso } from '../src/tz.js';

const GOLDEN_ROOT = process.env.GOLDEN_DIR || 'test/golden';
const FIX = '../tests/fixtures';
const TZ = 'UTC'; // matches the Python default for naive timestamps

const fileOf = (path, name) => new File([readFileSync(path)], name);

let failures = 0;
const check = (what, ok, detail = '') => {
  if (!ok) { failures++; console.error(`FAIL  ${what}  ${detail}`); }
  else console.log(`ok    ${what}`);
};

// --- parser fixtures (mirrors tests/test_whoops.py) ---
{
  const apple = (src) => loadHeartRate(fileOf(`${FIX}/apple_health.xml`, 'export.xml'), TZ, src);
  const { samples: whoopS } = await apple('whoop');
  check('apple: exact type match excludes HRV/recovery records',
    JSON.stringify(whoopS.map((s) => s[1]).sort((a, b) => a - b)) === '[62,64,66]',
    JSON.stringify(whoopS.map((s) => s[1])));
  const { samples: anyS } = await apple('any');
  check('apple: any-source adds watch HR only',
    JSON.stringify(anyS.map((s) => s[1]).sort((a, b) => a - b)) === '[62,64,66,95]');
  const { samples: fb, notes } = await apple('garmin');
  check('apple: missing source falls back with note', fb.length === 4 && notes.length > 0);

  const { samples: messy } = await loadHeartRate(fileOf(`${FIX}/hr_messy.json`, 'hr.json'), TZ);
  check('json: NaN/garbage rows skipped',
    JSON.stringify(messy.map((s) => s[1])) === '[62,68]', JSON.stringify(messy));

  const lo = Date.UTC(2026, 5, 1) / 1000, hi = Date.UTC(2026, 5, 15) / 1000;
  const { meetings: ics } = await loadCalendar(
    fileOf(`${FIX}/cal.ics`, 'cal.ics'), 'America/New_York', { me: 'ed@corp.com', lo, hi });
  const standups = ics.filter((m) => m.title === 'standup');
  check('ics: recurrence minus override minus cancel = 4 standups', standups.length === 4,
    `got ${standups.length}`);
  const wed = standups.find((m) => new Date(m.start * 1000).getUTCDay() === 3);
  check('ics: wednesday standup moved to 14:00 NY (18:00 UTC)',
    wed && new Date(wed.start * 1000).getUTCHours() === 18);
  check('ics: declines/rooms/self excluded',
    ics.every((m) => m.attendees.every((a) => !/room|declined|^ed$/.test(a))));
}

// --- run the JS pipeline on the demo inputs, per golden variant ---
const near = (a, b, eps) => Math.abs(a - b) <= eps;
const nearNullable = (jsVal, pyStr, eps) => {
  if (pyStr === '' || pyStr === undefined) return jsVal === null;
  return jsVal !== null && near(jsVal, parseFloat(pyStr), eps);
};

const { samples } = await loadHeartRate(fileOf('public/demo/hr.csv', 'hr.csv'), TZ);
const minutes = binMinutes(samples);
const lo = Math.min(...minutes.keys()) * 60;
const hi = Math.max(...minutes.keys()) * 60 + 60;
const { meetings } = await loadCalendar(
  fileOf('public/demo/calendar_events.json', 'calendar_events.json'), TZ, { lo, hi });

const ctx = { daily: new Map(), workouts: [], stepRecs: [] };
for (const f of ['steps.csv', 'workouts.csv', 'daily.csv']) {
  const got = await loadContext(fileOf(`public/demo/${f}`, f), TZ,
    (sec) => dateIso(sec, TZ));
  for (const [k, v] of got.daily) ctx.daily.set(k, v);
  ctx.workouts.push(...got.workouts);
  ctx.stepRecs.push(...got.stepRecs);
}
check('context: 7 days recovery, 3 workouts, steps present',
  ctx.daily.size === 7 && ctx.workouts.length === 3 && ctx.stepRecs.length > 100,
  `daily=${ctx.daily.size} workouts=${ctx.workouts.length} steps=${ctx.stepRecs.length}`);

function compareVariant(name, scored, persons) {
  const goldMeet = parseCsv(readFileSync(`${GOLDEN_ROOT}/${name}/meeting_scores.csv`, 'utf-8'));
  const goldPers = parseCsv(readFileSync(`${GOLDEN_ROOT}/${name}/person_scores.csv`, 'utf-8'));
  check(`[${name}] meeting count`, scored.length === goldMeet.length,
    `js=${scored.length} py=${goldMeet.length}`);
  let meetOk = 0;
  scored.forEach((s, i) => {
    const g = goldMeet[i];
    const ok = g && s.meeting.title === g.title
      && near(s.dbpm, parseFloat(g.dbpm), 0.005 + 1e-9)
      && near(s.z, parseFloat(g.z), 0.005 + 1e-9)
      && near(s.elev * 100, parseFloat(g.elev_pct), 0.5 + 1e-9)
      && near(s.base, parseFloat(g.baseline_bpm), 0.05 + 1e-9)
      && near(s.active * 100, parseFloat(g.active_pct), 0.5 + 1e-9)
      && (s.modeled ? '1' : '0') === g.modeled
      && nearNullable(s.pre, g.pre_dbpm, 0.005 + 1e-9)
      && nearNullable(s.linger, g.linger_min, 0.5 + 1e-9)
      && (s.meeting.organizer || '') === g.organizer
      && String(s.meeting.attendees.length) === g.size
      && (s.meeting.b2b ? '1' : '0') === g.b2b;
    if (ok) meetOk++;
    else check(`[${name}] meeting[${i}] ${g ? g.title : '?'}`, false,
      g ? `js dbpm=${s.dbpm.toFixed(3)}/act=${(s.active * 100).toFixed(0)}/pre=${s.pre} `
        + `py=${g.dbpm}/${g.active_pct}/${g.pre_dbpm}` : 'missing');
  });
  check(`[${name}] all ${goldMeet.length} meeting rows match`, meetOk === goldMeet.length);

  check(`[${name}] person count`, persons.length === goldPers.length);
  let persOk = 0;
  persons.forEach((p, i) => {
    const g = goldPers[i];
    const ok = g && p.attendee === g.attendee
      && p.n === parseInt(g.n_meetings, 10)
      && near(p.naive, parseFloat(g.naive_dbpm), 0.005 + 1e-9)
      && near(p.ridge, parseFloat(g.ridge_dbpm), 0.005 + 1e-9)
      && nearNullable(Number.isFinite(p.ci) ? p.ci : null, g.ridge_ci, 0.005 + 1e-9)
      && p.rel === g.reliability && p.label === g.label;
    if (ok) persOk++;
    else check(`[${name}] person[${i}] ${g ? g.attendee : '?'}`, false,
      g ? `js ridge=${p.ridge.toFixed(3)}±${p.ci.toFixed(2)} '${p.label}' `
        + `py=${g.ridge_dbpm}±${g.ridge_ci} '${g.label}'` : 'missing');
  });
  check(`[${name}] all ${goldPers.length} person rows match`, persOk === goldPers.length);
}

{ // plain: hr + cal only
  const { scored } = scoreMeetings(minutes, meetings, 90, 0.5);
  const { rows } = personTable(scored, 1.0);
  compareVariant('plain', scored, rows);
}
const stepsMap = binSteps(ctx.stepRecs);
const excluded = buildExcluded(stepsMap, ctx.workouts);
{ // default: motion filter + context
  const { scored } = scoreMeetings(minutes, meetings, 90, 0.5, excluded);
  const { rows } = personTable(scored, 1.0);
  compareVariant('default', scored, rows);
  const walk = scored.find((s) => s.meeting.title === 'walk & talk 1:1');
  check('walking meeting flagged + unmodeled', walk && walk.active > 0.9 && !walk.modeled);
}
{ // controls: + context covariates
  const { scored } = scoreMeetings(minutes, meetings, 90, 0.5, excluded);
  const { rows, warnings } = personTable(scored, 1.0, true);
  compareVariant('controls', scored, rows);
  check('controls small-n warning fires', warnings.length > 0);
}

// day summary sanity (counts + partial-wear flag)
const days = daySummary(minutes, (m) => dayKey(m, TZ));
check('day count', days.length === 7, `got ${days.length}`);
check('saturday partial wear', days[5].pts === 1041 && days[5].partial,
  JSON.stringify(days[5]));
check('total points', days.reduce((s, d) => s + d.pts, 0) === minutes.size);

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nall parity checks passed — JS engine matches Python output');

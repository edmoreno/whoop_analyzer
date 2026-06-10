// File parsing: heart rate (csv / whoop json / Apple Health zip+xml) and
// calendars (ics / Google export zip / json / csv). Everything runs in the
// browser — no file contents ever leave the page.

import { unzipSync, Unzip, UnzipInflate } from 'fflate';
import { parseTs, zonedEpoch, localHour } from './tz.js';

const TIME_KEYS = ['timestamp', 'time', 'datetime', 'date', 'ts', 'start',
  'timestamp_gmt', 'time_utc', 'datetime_utc'];
const BPM_KEYS = ['bpm', 'hr', 'heart_rate', 'heartrate', 'value', 'data',
  'beats_per_minute', 'heart_rate_bpm'];

const pick = (keys, candidates) => {
  const low = new Map(keys.map((k) => [k.trim().toLowerCase(), k]));
  for (const c of candidates) if (low.has(c)) return low.get(c);
  return null;
};

// ---- csv ------------------------------------------------------------------

/** Minimal RFC-4180-ish CSV -> array of objects keyed by header. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const o = {};
    header.forEach((h, i) => { o[h] = r[i] ?? ''; });
    return o;
  });
}

function samplesFromCsv(text, tz) {
  const recs = parseCsv(text);
  if (!recs.length) return [];
  const keys = Object.keys(recs[0]);
  const tk = pick(keys, TIME_KEYS), bk = pick(keys, BPM_KEYS);
  if (!tk || !bk) return [];
  const out = [];
  for (const r of recs) {
    const bpm = parseFloat(r[bk]);
    if (Number.isNaN(bpm)) continue;
    try { out.push([parseTs(r[tk], tz), bpm]); } catch { /* skip bad row */ }
  }
  return out;
}

function samplesFromJson(text, tz) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(data)) data = data.values || data.records || [];
  const out = [];
  for (const row of data) {
    try {
      let ts = null, bpm = NaN;
      if (Array.isArray(row) && row.length >= 2) {
        ts = parseTs(row[0], tz); bpm = parseFloat(row[1]);
      } else if (row && typeof row === 'object') {
        const tk = pick(Object.keys(row), TIME_KEYS);
        const bk = pick(Object.keys(row), BPM_KEYS);
        if (tk && bk) { ts = parseTs(row[tk], tz); bpm = parseFloat(row[bk]); }
      }
      if (ts !== null && Number.isFinite(ts) && Number.isFinite(bpm)) out.push([ts, bpm]);
    } catch { /* skip bad row */ }
  }
  return out;
}

// ---- Apple Health (streaming, handles multi-GB exports) --------------------

const APPLE_DT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/;

function appleEpoch(s) {
  const m = (s || '').match(APPLE_DT);
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, sign, oh, om] = m;
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec) / 1000
    - (sign === '-' ? -1 : 1) * (+oh * 3600 + +om * 60);
}

function makeRecordScanner(source, onSample, onStep, onWorkout) {
  const want = (source || 'whoop').toLowerCase();
  const decoder = new TextDecoder();
  let carry = '';
  let matched = 0, otherCount = 0;
  const others = [];
  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`${name}="([^"]*)"`));
    return m ? m[1] : '';
  };
  // keywords include the closing quote so HKQuantityTypeIdentifierHeartRate
  // can never match HeartRateVariabilitySDNN / HeartRateRecoveryOneMinute
  const KEYS = [
    'HKQuantityTypeIdentifierHeartRate"',
    'HKQuantityTypeIdentifierStepCount"',
    '<Workout ',
  ];
  const handle = (tag, key) => {
    if (key === 2) {
      const s = appleEpoch(attr(tag, 'startDate'));
      const e = appleEpoch(attr(tag, 'endDate'));
      if (s !== null && e !== null && onWorkout) {
        const label = (attr(tag, 'workoutActivityType') || 'workout')
          .replace('HKWorkoutActivityType', '').toLowerCase();
        onWorkout([s, e, label]);
      }
      return;
    }
    if (!tag.startsWith('<Record')) return;
    const type = attr(tag, 'type');
    const epoch = appleEpoch(attr(tag, 'startDate'));
    const val = parseFloat(attr(tag, 'value'));
    if (epoch === null || Number.isNaN(val)) return;
    if (key === 0 && type === 'HKQuantityTypeIdentifierHeartRate') {
      const src = attr(tag, 'sourceName').toLowerCase();
      if (want === 'any' || src.includes(want)) { onSample([epoch, val]); matched++; }
      else { others.push([epoch, val]); otherCount++; }
    } else if (key === 1 && type === 'HKQuantityTypeIdentifierStepCount') {
      const end = appleEpoch(attr(tag, 'endDate'));
      if (end !== null && onStep) onStep([epoch, end, val]);
    }
  };
  const scan = (chunkText, final) => {
    let buf = carry + chunkText;
    const stop = final ? buf.length : buf.lastIndexOf('>') + 1;
    carry = buf.slice(stop);
    buf = buf.slice(0, stop);
    for (let key = 0; key < KEYS.length; key++) {
      let from = 0;
      for (;;) {
        const i = buf.indexOf(KEYS[key], from);
        if (i === -1) break;
        const lt = key === 2 ? i : buf.lastIndexOf('<', i);
        const gt = buf.indexOf('>', i);
        from = gt === -1 ? buf.length : gt + 1;
        if (lt === -1 || gt === -1) continue;
        handle(buf.slice(lt, gt + 1), key);
      }
    }
  };
  return {
    push: (bytes, final) => scan(decoder.decode(bytes, { stream: !final }), final),
    done: () => ({ matched, others, otherCount }),
  };
}

function streamZipEntry(file, wantName, onChunk, onProgress) {
  return new Promise((resolve, reject) => {
    const uz = new Unzip();
    uz.register(UnzipInflate);
    let found = false;
    uz.onfile = (f) => {
      if (!f.name.endsWith(wantName)) return;
      found = true;
      f.ondata = (err, chunk, final) => {
        if (err) return reject(err);
        try { onChunk(chunk, final); } catch (e) { return reject(e); }
        if (final) resolve(true);
      };
      f.start();
    };
    const reader = file.stream().getReader();
    let read = 0;
    const pump = () => reader.read().then(({ done, value }) => {
      if (done) {
        uz.push(new Uint8Array(0), true);
        if (!found) resolve(false);
        return;
      }
      read += value.length;
      if (onProgress) onProgress(read / file.size);
      uz.push(value);
      pump();
    }).catch(reject);
    pump();
  });
}

// ---- heart-rate entry point -------------------------------------------------

/**
 * file: File/Blob with .name; returns {samples, stepRecs, workouts, notes}.
 * onProgress(0..1) fires while scanning large zips.
 */
export async function loadHeartRate(file, tz, source = 'whoop', onProgress) {
  const name = file.name.toLowerCase();
  const notes = [];
  let samples = [];
  const stepRecs = [];
  const workouts = [];
  const scanner = makeRecordScanner(source, (s) => samples.push(s),
    (s) => stepRecs.push(s), (w) => workouts.push(w));

  if (name.endsWith('.zip')) {
    const hadXml = await streamZipEntry(
      file, 'export.xml', (chunk, final) => scanner.push(chunk, final), onProgress);
    if (hadXml) {
      const { others } = scanner.done();
      notes.push('Apple Health export.xml');
      if (!samples.length && others.length) {
        samples = others;
        notes.push(`no '${source}' records — using all heart-rate sources`);
      }
    } else {
      // not Apple Health: scan zip members for HR csv/json (e.g. account exports)
      const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
      const memberNames = Object.keys(entries);
      for (const n of memberNames) {
        const base = n.split('/').pop();
        if (!base || base.startsWith('.')) continue;
        let got = [];
        if (n.toLowerCase().endsWith('.csv')) got = samplesFromCsv(strFrom(entries[n]), tz);
        else if (n.toLowerCase().endsWith('.json')) got = samplesFromJson(strFrom(entries[n]), tz);
        if (got.length) { samples.push(...got); notes.push(`${base} (${got.length.toLocaleString()} samples)`); }
      }
      if (!samples.length) {
        const summary = memberNames.some((n) => n.includes('physiological_cycles'));
        throw new Error(
          'No continuous heart rate found in this zip. '
          + (summary
            ? 'This looks like WHOOP’s summary export — drop it on the CONTEXT card '
              + 'instead (recovery, workouts, sleep). '
            : '')
          + 'Per-minute HR comes from the Apple Health export (export.zip) '
          + 'or whoop_fetch.py.');
      }
    }
  } else if (name.endsWith('.xml')) {
    scanner.push(new Uint8Array(await file.arrayBuffer()), true);
    const { others } = scanner.done();
    if (!samples.length && others.length) {
      samples = others;
      notes.push(`no '${source}' records — using all heart-rate sources`);
    }
  } else if (name.endsWith('.json')) {
    samples = samplesFromJson(await file.text(), tz);
  } else {
    samples = samplesFromCsv(await file.text(), tz);
  }

  if (!samples.length) throw new Error(`no heart-rate samples found in ${file.name}`);
  return { samples, stepRecs, workouts, notes };
}

const strFrom = (bytes) => new TextDecoder().decode(bytes);

// ---- context streams: steps / workouts / daily recovery ----------------------

const pickContains = (keys, needles) => {
  for (const k of keys) {
    const low = k.trim().toLowerCase();
    if (needles.some((n) => low.includes(n))) return k;
  }
  return null;
};

function stepRecsFromCsv(text, tz) {
  const recs = parseCsv(text);
  if (!recs.length) return [];
  const keys = Object.keys(recs[0]);
  const tk = pick(keys, TIME_KEYS);
  const sk = pick(keys, ['steps', 'steps_per_min', 'step_count', 'count', 'value']);
  if (!tk || !sk) throw new Error('could not find time/steps columns in steps CSV');
  const out = [];
  for (const r of recs) {
    try {
      const t = parseTs(r[tk], tz);
      const v = parseFloat(r[sk]);
      if (Number.isFinite(t) && Number.isFinite(v)) out.push([t, t + 60, v]);
    } catch { /* skip */ }
  }
  return out;
}

function workoutsFromRows(rows, tz, sk, ek, lk) {
  const out = [];
  for (const r of rows) {
    try {
      const s = parseTs(r[sk], tz), e = parseTs(r[ek], tz);
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
        out.push([s, e, ((lk && r[lk]) || 'workout').trim().toLowerCase()]);
      }
    } catch { /* skip */ }
  }
  return out;
}

function dailyFromRows(rows, tz, dk, rk, hk, rhrk, dateIso) {
  const daily = new Map();
  for (const r of rows) {
    let d;
    try { d = dateIso(parseTs(r[dk], tz)); } catch { continue; }
    const rec = {};
    for (const [key, col] of [['recovery', rk], ['hrv', hk], ['rhr', rhrk]]) {
      if (col && r[col] !== undefined && r[col] !== '') {
        const v = parseFloat(r[col]);
        if (Number.isFinite(v)) rec[key] = v;
      }
    }
    if (Object.keys(rec).length) daily.set(d, rec);
  }
  return daily;
}

/**
 * WHOOP summary export zip, or canonical daily.csv / workouts.csv / steps.csv.
 * dateIso(epochSec) -> "YYYY-MM-DD" in the working zone.
 * -> {daily: Map, workouts: [...], stepRecs: [...]}
 */
export async function loadContext(file, tz, dateIso) {
  const ctx = { daily: new Map(), workouts: [], stepRecs: [] };
  const name = file.name.toLowerCase();
  const consume = (base, text) => {
    const rows = parseCsv(text);
    if (!rows.length) return;
    const cols = Object.keys(rows[0]);
    if (pickContains(cols, ['recovery', 'hrv', 'resting'])) {
      const daily = dailyFromRows(
        rows, tz,
        pickContains(cols, ['cycle start', 'date', 'day', 'start']),
        pickContains(cols, ['recovery']),
        pickContains(cols, ['heart rate variability', 'hrv', 'variability']),
        pickContains(cols, ['resting heart rate', 'rhr', 'resting']), dateIso);
      for (const [k, v] of daily) ctx.daily.set(k, v);
    } else if (pickContains(cols, ['steps'])) {
      ctx.stepRecs.push(...stepRecsFromCsv(text, tz));
    } else if (pickContains(cols, ['start']) && pickContains(cols, ['end'])) {
      ctx.workouts.push(...workoutsFromRows(
        rows, tz, pickContains(cols, ['start']), pickContains(cols, ['end']),
        pickContains(cols, ['activity', 'sport', 'type', 'label'])));
    }
  };
  if (name.endsWith('.zip')) {
    const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
    for (const [n, bytes] of Object.entries(entries)) {
      const base = n.split('/').pop().toLowerCase();
      if (base.endsWith('.csv') && !base.startsWith('.')) consume(base, strFrom(bytes));
    }
  } else {
    consume(name, await file.text());
  }
  if (!ctx.daily.size && !ctx.workouts.length && !ctx.stepRecs.length) {
    throw new Error(`no recovery/workout/steps data recognized in ${file.name}`);
  }
  return ctx;
}

// ---- calendars ---------------------------------------------------------------

function icsUnfold(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length) {
      lines[lines.length - 1] += raw.slice(1);
    } else lines.push(raw);
  }
  return lines;
}

/** 'NAME;PARAM="a:b";P2=v:value' -> [name, params, value] */
function icsProp(line) {
  let name = '', key = null, buf = '', quoted = false;
  const params = {};
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { quoted = !quoted; continue; }
    if (!quoted && (c === ';' || c === ':')) {
      if (key === null) { if (!name) name = buf.toUpperCase(); else params[buf.toUpperCase()] = ''; }
      else params[key] = buf;
      if (c === ':') return [name, params, line.slice(i + 1)];
      key = null; buf = '';
      continue;
    }
    if (!quoted && c === '=' && key === null && name) { key = buf.toUpperCase(); buf = ''; continue; }
    buf += c;
  }
  return [name, params, ''];
}

/** -> {epoch, wall:{y,mo,d,h,mi,s}, zone} or null for all-day values. */
function icsDt(value, params, tz) {
  if (params.VALUE === 'DATE' || /^\d{8}$/.test(value)) return null; // all-day
  const m = value.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const wall = { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
  let zone = m[7] === 'Z' ? 'UTC' : (params.TZID || tz);
  let epoch;
  try { epoch = zonedEpoch(wall.y, wall.mo, wall.d, wall.h, wall.mi, wall.s, zone); }
  catch { zone = tz; epoch = zonedEpoch(wall.y, wall.mo, wall.d, wall.h, wall.mi, wall.s, tz); }
  return { epoch, wall, zone };
}

const DAYMAP = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };

// pure calendar-date helpers (no timezones involved)
const addDays = ({ y, mo, d }, n) => {
  const t = new Date(Date.UTC(y, mo - 1, d) + n * 86400000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
};
const dayNum = ({ y, mo, d }) => Date.UTC(y, mo - 1, d);
const dow0 = (date) => (new Date(dayNum(date)).getUTCDay() + 6) % 7; // Mon=0

/**
 * Expand DAILY/WEEKLY rules within [lo,hi] epoch seconds. Occurrences keep
 * the start's wall-clock time in its zone (so they survive DST changes).
 */
function expandRrule(rule, startDt, dur, lo, hi, exdates) {
  const parts = Object.fromEntries(rule.split(';').filter((p) => p.includes('=')).map((p) => p.split('=', 2)));
  if (parts.FREQ !== 'DAILY' && parts.FREQ !== 'WEEKLY') return [];
  const interval = parseInt(parts.INTERVAL || '1', 10);
  const count = parts.COUNT ? parseInt(parts.COUNT, 10) : null;
  let until = null;
  if (parts.UNTIL) {
    const m = parts.UNTIL.replace(/Z$/, '').match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/);
    if (m) {
      until = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000;
      if (!m[4]) until += 86399;
    }
  }
  const bydays = (parts.BYDAY || '').split(',').filter((d) => d in DAYMAP).map((d) => DAYMAP[d]);

  const { wall, zone } = startDt;
  const startDate = { y: wall.y, mo: wall.mo, d: wall.d };
  const occEpoch = (date) => zonedEpoch(date.y, date.mo, date.d, wall.h, wall.mi, wall.s, zone);

  const out = [];
  let n = 0;
  let cursor = startDate;
  for (let iter = 0; iter < 2000; iter++) {
    const cursorTs = occEpoch(cursor);
    if (cursorTs > hi || (until && cursorTs > until)) break;
    if (count !== null && n >= count) break;
    let hits, step;
    if (parts.FREQ === 'DAILY') {
      hits = [cursor];
      step = interval;
    } else {
      const monday = addDays(cursor, -dow0(cursor));
      const days = bydays.length ? [...bydays].sort((a, b) => a - b) : [dow0(startDate)];
      hits = days.map((d) => addDays(monday, d)).filter((dt) => dayNum(dt) >= dayNum(startDate));
      step = 7 * interval;
    }
    for (const dt of hits) {
      const ts = occEpoch(dt);
      if (until && ts > until) break;
      if (count !== null && n >= count) break;
      n++;
      if (ts >= lo && ts <= hi && !exdates.has(ts)) out.push([ts, ts + dur]);
    }
    cursor = addDays(cursor, step);
  }
  return out;
}

function calFromIcsText(text, tz, lo, hi) {
  const raw = [];
  let ev = null;
  for (const line of icsUnfold(text)) {
    if (line.startsWith('BEGIN:VEVENT')) { ev = { attendees: [], exdates: new Set() }; continue; }
    if (!ev) continue;
    if (line.startsWith('END:VEVENT')) { raw.push(ev); ev = null; continue; }
    const [name, params, value] = icsProp(line);
    if (name === 'SUMMARY') ev.summary = value.replace(/\\,/g, ',').replace(/\\n/g, ' ');
    else if (name === 'STATUS') ev.status = value.toUpperCase();
    else if (name === 'RRULE') ev.rrule = value;
    else if (name === 'UID') ev.uid = value;
    else if (name === 'RECURRENCE-ID') {
      const dt = icsDt(value, params, tz);
      if (dt) ev.recurid = dt.epoch;
    } else if (name === 'DTSTART' || name === 'DTEND') {
      const dt = icsDt(value, params, tz);
      if (dt) {
        if (name === 'DTSTART') { ev.start = dt.epoch; ev.startDt = dt; }
        else ev.end = dt.epoch;
      }
    } else if (name === 'EXDATE') {
      for (const v of value.split(',')) {
        const dt = icsDt(v, params, tz);
        if (dt) ev.exdates.add(dt.epoch);
      }
    } else if (name === 'ATTENDEE' || name === 'ORGANIZER') {
      if (params.CUTYPE === 'RESOURCE' || params.CUTYPE === 'ROOM') continue;
      if (params.PARTSTAT === 'DECLINED') continue;
      const cn = params.CN || '';
      const who = cn && cn !== value ? `${cn} <${value}>` : value;
      if (name === 'ORGANIZER' && who) ev.organizer = who;
      if (who && !ev.attendees.includes(who)) ev.attendees.push(who);
    }
  }

  // RECURRENCE-ID overrides replace the master rule's instance at that time
  const suppress = new Set(raw.filter((e) => e.recurid !== undefined)
    .map((e) => `${e.uid}|${e.recurid}`));
  const out = [];
  for (const e of raw) {
    if (e.start === undefined || e.status === 'CANCELLED') continue;
    const end = e.end !== undefined ? e.end : e.start + 1800;
    const title = e.summary || '(untitled)';
    if (e.rrule && e.recurid === undefined) {
      for (const [s, en] of expandRrule(e.rrule, e.startDt, end - e.start, lo, hi, e.exdates)) {
        if (!suppress.has(`${e.uid}|${s}`)) {
          out.push({ title, start: s, end: en, raw: e.attendees,
            organizer: e.organizer || null, recurring: true });
        }
      }
    } else {
      out.push({ title, start: e.start, end, raw: e.attendees,
        organizer: e.organizer || null, recurring: e.recurid !== undefined });
    }
  }
  return out;
}

function calFromJson(text, tz) {
  let data = JSON.parse(text);
  if (!Array.isArray(data)) data = data.events || data.items || [];
  const out = [];
  for (const ev of data) {
    let start = ev.start ?? ev.start_time ?? ev.begin;
    let end = ev.end ?? ev.end_time ?? ev.finish;
    if (start && typeof start === 'object') start = start.dateTime || start.date;
    if (end && typeof end === 'object') end = end.dateTime || end.date;
    if (!start || !end) continue;
    const att = (ev.attendees || []).map((a) =>
      a && typeof a === 'object' ? (a.email || a.name) : a).filter(Boolean);
    let org = ev.organizer;
    if (org && typeof org === 'object') org = org.email || org.name;
    out.push({
      title: ev.title || ev.summary || ev.name || '(untitled)',
      start: parseTs(start, tz), end: parseTs(end, tz), raw: att,
      organizer: org || null, recurring: Boolean(ev.recurring),
    });
  }
  return out;
}

function calFromCsv(text, tz) {
  const recs = parseCsv(text);
  if (!recs.length) return [];
  const keys = Object.keys(recs[0]);
  const tk = pick(keys, ['title', 'subject', 'summary', 'name', 'event']);
  const sk = pick(keys, ['start', 'start time', 'start_time', 'begin']);
  const ek = pick(keys, ['end', 'end time', 'end_time', 'finish']);
  const ak = pick(keys, ['attendees', 'required attendees', 'guests', 'people']);
  if (!sk || !ek) throw new Error('could not find start/end columns in calendar CSV');
  const out = [];
  for (const r of recs) {
    try {
      out.push({
        title: (tk && r[tk]) || '(untitled)',
        start: parseTs(r[sk], tz), end: parseTs(r[ek], tz),
        raw: (ak && r[ak] ? r[ak].split(/[;,]/) : []).map((s) => s.trim()).filter(Boolean),
        organizer: null, recurring: false,
      });
    } catch { /* skip bad row */ }
  }
  return out;
}

// ---- attendee normalization + meeting assembly --------------------------------

export function normAttendee(rawName, aliases = {}) {
  const s = String(rawName).trim().replace(/^"|"$/g, '').replace(/mailto:/gi, '');
  const low = s.toLowerCase();
  for (const [pat, label] of Object.entries(aliases)) {
    if (low.includes(pat.toLowerCase())) return label;
  }
  const email = s.match(/[\w.+%-]+@[\w.-]+/);
  let base = s.replace(/<[^>]*>/g, '').trim().replace(/^"|"$/g, '');
  if (!base && email) base = email[0];
  base = base.toLowerCase();
  if (base.includes('@')) base = base.split('@')[0];
  const label = base.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return label || null;
}

/**
 * file -> [{title, start, end, attendees:[label,..]}], filtered + deduped.
 * me: substring of your own email/name (excluded). lo/hi: HR data range.
 */
export async function loadCalendar(file, tz, { me = '', aliases = {}, lo = -Infinity, hi = Infinity, calName = '' } = {}) {
  const name = file.name.toLowerCase();
  let events = [];
  const notes = [];

  if (name.endsWith('.zip')) {
    const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
    let members = Object.keys(entries).filter((n) => /\.(ics|ical)$/i.test(n));
    if (calName) members = members.filter((n) => n.toLowerCase().includes(calName.toLowerCase()));
    if (!members.length) throw new Error(`no .ics files${calName ? ` matching '${calName}'` : ''} in ${file.name}`);
    for (const n of members) {
      const got = calFromIcsText(strFrom(entries[n]), tz, lo, hi);
      events.push(...got);
      notes.push(`${n.split('/').pop()}: ${got.length} events`);
    }
  } else if (name.endsWith('.ics') || name.endsWith('.ical')) {
    events = calFromIcsText(await file.text(), tz, lo, hi);
  } else if (name.endsWith('.json')) {
    events = calFromJson(await file.text(), tz);
  } else if (name.endsWith('.csv')) {
    events = calFromCsv(await file.text(), tz);
  } else {
    throw new Error(`unsupported calendar file type: ${file.name}`);
  }

  const meLow = me.trim().toLowerCase();
  const meetings = [];
  const seen = new Set();
  for (const ev of events) {
    const labels = [];
    for (const a of ev.raw) {
      const lab = normAttendee(a, aliases);
      if (!lab) continue;
      if (meLow && (lab.includes(meLow) || String(a).toLowerCase().includes(meLow))) continue;
      if (!labels.includes(lab)) labels.push(lab);
    }
    if (!labels.length) continue;
    const dur = ev.end - ev.start;
    if (dur < 5 * 60 || dur > 8 * 3600) continue;
    if (!(ev.end > lo && ev.start < hi)) continue;
    const key = `${Math.round(ev.start)}|${Math.round(ev.end)}|${ev.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let organizer = null;
    if (ev.organizer && !(meLow && String(ev.organizer).toLowerCase().includes(meLow))) {
      organizer = normAttendee(ev.organizer, aliases);
    }
    meetings.push({
      title: ev.title, start: ev.start, end: ev.end, attendees: labels,
      organizer, recurring: Boolean(ev.recurring),
      hour: localHour(ev.start, tz), b2b: false,
    });
  }
  meetings.sort((a, b) => a.start - b.start);
  let prevEnd = null;
  for (const m of meetings) {
    m.b2b = prevEnd !== null && (m.start - prevEnd) < 10 * 60;
    prevEnd = prevEnd === null ? m.end : Math.max(prevEnd, m.end);
  }
  return { meetings, notes };
}

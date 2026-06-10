// Core scoring + attendee model. Pure functions, no dependencies, no I/O —
// a line-for-line port of whoops.py so both implementations produce
// identical numbers on the same inputs.

// ---- per-minute binning -------------------------------------------------

/** samples: [[epochSec, bpm], ...] -> Map(epochMinute -> mean bpm) */
export function binMinutes(samples) {
  const sums = new Map();
  for (const [sec, bpm] of samples) {
    if (bpm < 25 || bpm > 230) continue;
    const m = Math.floor(sec / 60);
    const e = sums.get(m);
    if (e) { e[0] += bpm; e[1] += 1; } else sums.set(m, [bpm, 1]);
  }
  const out = new Map();
  for (const [m, [s, n]] of sums) out.set(m, s / n);
  return out;
}

// ---- meeting scoring ----------------------------------------------------

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

function pstdev(a) {
  const mu = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - mu) * (v - mu), 0) / a.length);
}

/** [[startSec, endSec, count]] -> Map(minute -> steps/min), max over overlaps. */
export function binSteps(recs) {
  const steps = new Map();
  for (const [s, e, v] of recs) {
    const span = Math.max(1, Math.round((e - s) / 60));
    const rate = v / span;
    const m0 = Math.floor(s / 60);
    for (let k = 0; k < span; k++) {
      const m = m0 + k;
      if ((steps.get(m) || 0) < rate) steps.set(m, rate);
    }
  }
  return steps;
}

/** Minutes that don't count toward meeting stress: walking or working out. */
export function buildExcluded(steps, workouts, stepThreshold = 30) {
  const excluded = new Set();
  for (const [m, v] of steps) if (v > stepThreshold) excluded.add(m);
  for (const [s, e] of workouts) {
    for (let t = Math.floor(s / 60); t < Math.ceil(e / 60); t++) excluded.add(t);
  }
  return excluded;
}

export const PRE_MIN = 15;
export const LINGER_MAX = 60;
export const ACTIVE_MODEL_CUTOFF = 0.5;

/**
 * meetings: [{title, start, end, attendees: [..]}] (epoch seconds)
 * Returns {scored: [...], skipped}
 */
export function scoreMeetings(minutes, meetings, baselineMin = 90, minCoverage = 0.5,
  excluded = new Set()) {
  const busy = new Set();
  for (const m of meetings) {
    const s = Math.floor(m.start / 60), e = Math.ceil(m.end / 60);
    for (let t = s; t < e; t++) busy.add(t);
  }
  const scored = [];
  let skipped = 0;
  for (const m of meetings) {
    const sMin = Math.floor(m.start / 60), eMin = Math.ceil(m.end / 60);
    const dur = eMin - sMin;
    const avail = [];
    for (let t = sMin; t < eMin; t++) if (minutes.has(t)) avail.push(t);
    if (dur <= 0 || avail.length < Math.max(8, minCoverage * dur)) { skipped++; continue; }
    const clean = avail.filter((t) => !excluded.has(t));
    const active = 1 - clean.length / avail.length;
    // score on motion-free minutes when there are enough of them,
    // otherwise score raw (and flag the meeting as active)
    const useClean = clean.length >= Math.max(8, minCoverage * dur);
    const inside = (useClean ? clean : avail).map((t) => minutes.get(t));
    const base = [];
    for (let t = sMin - baselineMin; t < sMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined && !busy.has(t) && !excluded.has(t)) base.push(v);
    }
    for (let t = eMin; t < eMin + baselineMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined && !busy.has(t) && !excluded.has(t)) base.push(v);
    }
    if (base.length < 20) { skipped++; continue; }
    const bmean = mean(base);
    const bsd = Math.max(pstdev(base), 1.5);
    const inMean = mean(inside);
    const dbpm = inMean - bmean;
    // share of scored minutes clearly above the baseline noise band
    const elev = inside.filter((v) => v > bmean + 1.5 * bsd).length / inside.length;

    // dread: were you already elevated before it started?
    const preVals = [];
    for (let t = sMin - PRE_MIN; t < sMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined && !busy.has(t) && !excluded.has(t)) preVals.push(v);
    }
    const pre = preVals.length >= 8 ? mean(preVals) - bmean : null;

    // linger: minutes after the end until HR settles halfway back
    let linger = dbpm <= 0 ? 0 : null;
    if (dbpm > 0) {
      const target = bmean + dbpm / 2;
      let window = [];
      for (let t = eMin; t < eMin + LINGER_MAX; t++) {
        if (busy.has(t)) break; // censored by the next meeting
        if (!minutes.has(t)) continue;
        window.push(minutes.get(t));
        window = window.slice(-5);
        if (window.length >= 3 && mean(window) <= target) {
          linger = t - eMin + 1;
          break;
        }
      }
    }

    scored.push({
      meeting: m, dbpm, z: dbpm / bsd, elev,
      base: bmean, baseSd: bsd, mean: inMean,
      coverage: avail.length / dur, minutes: dur,
      active, modeled: active <= ACTIVE_MODEL_CUTOFF, pre, linger,
    });
  }
  scored.sort((a, b) => b.dbpm - a.dbpm);
  return { scored, skipped };
}

// ---- ridge regression (Gaussian elimination, no deps) ---------------------

function solve(A, B) {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...B[i]]);
  const w = M[0].length;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) throw new Error('singular matrix');
    [M[col], M[piv]] = [M[piv], M[col]];
    const d = M[col][col];
    for (let j = 0; j < w; j++) M[col][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col || !M[r][col]) continue;
      const f = M[r][col];
      for (let j = 0; j < w; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row.slice(n));
}

function ridgeFit(X, y, lam) {
  const n = X.length, p = X[0].length;
  const cmeans = Array.from({ length: p }, (_, j) => mean(X.map((r) => r[j])));
  const ymean = mean(y);
  const Xc = X.map((r) => r.map((v, j) => v - cmeans[j]));
  const yc = y.map((v) => v - ymean);
  const XtX = Array.from({ length: p }, (_, a) =>
    Array.from({ length: p }, (_, b) => {
      let s = 0;
      for (let i = 0; i < n; i++) s += Xc[i][a] * Xc[i][b];
      return s + (a === b ? lam : 0);
    }));
  const Xty = Array.from({ length: p }, (_, a) => {
    let s = 0;
    for (let i = 0; i < n; i++) s += Xc[i][a] * yc[i];
    return [s];
  });
  return { beta: solve(XtX, Xty).map((r) => r[0]), Xc, yc };
}

function ridgeLoocv(X, y, grid = [0.5, 1, 2, 4, 8, 16, 32]) {
  const n = X.length, p = X[0].length;
  let best = grid[0], bestPress = Infinity;
  for (const lam of grid) {
    let fit;
    try { fit = ridgeFit(X, y, lam); } catch { continue; }
    const { beta, Xc, yc } = fit;
    const XtX = Array.from({ length: p }, (_, a) =>
      Array.from({ length: p }, (_, b) => {
        let s = 0;
        for (let i = 0; i < n; i++) s += Xc[i][a] * Xc[i][b];
        return s + (a === b ? lam : 0);
      }));
    const I = Array.from({ length: p }, (_, i) =>
      Array.from({ length: p }, (_, j) => (i === j ? 1 : 0)));
    const Minv = solve(XtX, I);
    let press = 0;
    for (let i = 0; i < n; i++) {
      let pred = 0, h = 0;
      for (let j = 0; j < p; j++) pred += Xc[i][j] * beta[j];
      for (let a = 0; a < p; a++) for (let b = 0; b < p; b++) h += Xc[i][a] * Minv[a][b] * Xc[i][b];
      const r = (yc[i] - pred) / Math.max(1e-6, 1 - h);
      press += r * r;
    }
    if (press < bestPress) { best = lam; bestPress = press; }
  }
  return best;
}

export function personLabel(effect, rel) {
  if (rel === 'low') return 'thin data';
  if (effect >= 4.0) return 'prime suspect';
  if (effect >= 1.75) return 'mild stressor';
  if (effect >= 0.6) return 'slightly raises HR';
  if (effect > -0.6) return 'neutral';
  return 'calming';
}

function standardize(col) {
  const mu = mean(col);
  const sd = pstdev(col);
  return col.map((v) => (sd > 1e-9 ? (v - mu) / sd : 0));
}

/** Standardized context covariates: duration, time-of-day, size, b2b. */
function controlMatrix(model) {
  const hours = model.map((s) => s.meeting.hour || 0);
  const cols = [
    standardize(model.map((s) => s.minutes)),
    standardize(hours.map((h) => Math.sin(2 * Math.PI * h / 24))),
    standardize(hours.map((h) => Math.cos(2 * Math.PI * h / 24))),
    standardize(model.map((s) => s.meeting.attendees.length)),
    standardize(model.map((s) => (s.meeting.b2b ? 1 : 0))),
  ];
  return model.map((_, i) => cols.map((c) => c[i]));
}

/** scored from scoreMeetings; lam number or 'auto'. -> {rows, lam, warnings} */
export function personTable(scored, lam = 1.0, controls = false) {
  const model = scored.filter((s) => s.modeled);
  const people = [...new Set(model.flatMap((s) => s.meeting.attendees))].sort();
  const n = model.length;
  let X = model.map((s) => people.map((p) => (s.meeting.attendees.includes(p) ? 1 : 0)));
  const y = model.map((s) => s.dbpm);
  const warnings = [];

  if (controls) {
    const ctrl = controlMatrix(model);
    X = X.map((row, i) => [...row, ...ctrl[i]]);
    if (X[0].length > n / 2) {
      warnings.push(`${X[0].length} predictors vs ${n} meetings — `
        + 'coefficients are heavily shrunk, treat with care');
    }
  }

  const lamUsed = lam === 'auto' ? ridgeLoocv(X, y) : Number(lam);
  const { beta } = ridgeFit(X, y, lamUsed);

  // leave-one-meeting-out jackknife -> deterministic CI per person
  const jk = [];
  for (let i = 0; i < n; i++) {
    const Xi = X.filter((_, k) => k !== i);
    const yi = y.filter((_, k) => k !== i);
    try { jk.push(ridgeFit(Xi, yi, lamUsed).beta); } catch { /* singular */ }
  }
  const ci = people.map((_, j) => {
    if (jk.length < 3) return Infinity;
    const vals = jk.map((b) => b[j]);
    const mu = mean(vals);
    const se = Math.sqrt((jk.length - 1) / jk.length
      * vals.reduce((s, v) => s + (v - mu) * (v - mu), 0));
    return 1.96 * se;
  });

  const rows = people.map((p, j) => {
    const att = y.filter((_, i) => X[i][j]);
    const rest = y.filter((_, i) => !X[i][j]);
    const naive = mean(att) - (rest.length ? mean(rest) : mean(y));
    const cnt = att.length;
    const rel = cnt <= 2 ? 'low'
      : ci[j] <= 1.5 ? 'high' : ci[j] <= 3.5 ? 'med' : 'low';
    return {
      attendee: p, n: cnt, naive, ridge: beta[j], ci: ci[j], rel,
      label: personLabel(beta[j], rel),
    };
  });
  rows.sort((a, b) => b.ridge - a.ridge);

  // co-attendance: flag pairs whose effects can't really be separated
  for (let a = 0; a < people.length; a++) {
    for (let b = a + 1; b < people.length; b++) {
      let both = 0, either = 0, na = 0, nb = 0;
      for (let i = 0; i < n; i++) {
        if (X[i][a] && X[i][b]) both++;
        if (X[i][a] || X[i][b]) either++;
        if (X[i][a]) na++;
        if (X[i][b]) nb++;
      }
      if (Math.min(na, nb) >= 3 && either && both / either >= 0.8) {
        warnings.push(`${people[a]} & ${people[b]} share `
          + `${Math.round((both / either) * 100)}% of their meetings — `
          + 'their effects are hard to separate');
      }
    }
  }
  return { rows, lam: lamUsed, warnings };
}

// ---- day coverage + redaction --------------------------------------------

/** Map(minute -> bpm), dayKey(minute) -> [{day, pts, partial}] in order */
export function daySummary(minutes, dayKey) {
  const days = new Map();
  for (const m of [...minutes.keys()].sort((a, b) => a - b)) {
    const d = dayKey(m);
    days.set(d, (days.get(d) || 0) + 1);
  }
  return [...days.entries()].map(([day, pts]) => ({ day, pts, partial: pts < 1440 * 0.8 }));
}

/** Deterministic pseudonyms; returns {meetings, map} (map: pseudonym -> real). */
export function redact(meetings) {
  const people = [...new Set(meetings.flatMap((m) => m.attendees))].sort();
  const ordered = [...meetings].sort((a, b) => a.start - b.start);
  const titles = [];
  for (const m of ordered) if (!titles.includes(m.title)) titles.push(m.title);
  const pmap = new Map(people.map((p, i) => [p, `person_${String(i + 1).padStart(2, '0')}`]));
  const tmap = new Map(titles.map((t, i) => [t, `meeting_${String(i + 1).padStart(2, '0')}`]));
  const out = meetings.map((m) => ({
    ...m,
    title: tmap.get(m.title),
    attendees: m.attendees.map((a) => pmap.get(a)),
    organizer: m.organizer ? pmap.get(m.organizer) || null : null,
  }));
  const map = {};
  for (const [k, v] of pmap) map[v] = k;
  for (const [k, v] of tmap) map[v] = k;
  return { meetings: out, map };
}

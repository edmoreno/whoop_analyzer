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

/**
 * meetings: [{title, start, end, attendees: [..]}] (epoch seconds)
 * Returns {scored: [...], skipped}
 */
export function scoreMeetings(minutes, meetings, baselineMin = 90, minCoverage = 0.5) {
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
    const inside = [];
    for (let t = sMin; t < eMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined) inside.push(v);
    }
    if (dur <= 0 || inside.length < Math.max(8, minCoverage * dur)) { skipped++; continue; }
    const base = [];
    for (let t = sMin - baselineMin; t < sMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined && !busy.has(t)) base.push(v);
    }
    for (let t = eMin; t < eMin + baselineMin; t++) {
      const v = minutes.get(t);
      if (v !== undefined && !busy.has(t)) base.push(v);
    }
    if (base.length < 20) { skipped++; continue; }
    const bmean = mean(base);
    const bsd = Math.max(pstdev(base), 1.5);
    const inMean = mean(inside);
    const dbpm = inMean - bmean;
    // share of meeting minutes clearly above the baseline noise band
    const elev = inside.filter((v) => v > bmean + 1.5 * bsd).length / inside.length;
    scored.push({
      meeting: m, dbpm, z: dbpm / bsd, elev,
      base: bmean, baseSd: bsd, mean: inMean,
      coverage: inside.length / dur, minutes: dur,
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

/** scored from scoreMeetings; lam number or 'auto'. */
export function personTable(scored, lam = 1.0) {
  const people = [...new Set(scored.flatMap((s) => s.meeting.attendees))].sort();
  const X = scored.map((s) => people.map((p) => (s.meeting.attendees.includes(p) ? 1 : 0)));
  const y = scored.map((s) => s.dbpm);
  const lamUsed = lam === 'auto' ? ridgeLoocv(X, y) : Number(lam);
  const { beta } = ridgeFit(X, y, lamUsed);

  const rows = people.map((p, j) => {
    const att = y.filter((_, i) => X[i][j]);
    const rest = y.filter((_, i) => !X[i][j]);
    const naive = mean(att) - (rest.length ? mean(rest) : mean(y));
    const n = att.length;
    const rel = n >= 6 ? 'high' : n >= 3 ? 'med' : 'low';
    return { attendee: p, n, naive, ridge: beta[j], rel, label: personLabel(beta[j], rel) };
  });
  rows.sort((a, b) => b.ridge - a.ridge);
  return { rows, lam: lamUsed };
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
    ...m, title: tmap.get(m.title), attendees: m.attendees.map((a) => pmap.get(a)),
  }));
  const map = {};
  for (const [k, v] of pmap) map[v] = k;
  for (const [k, v] of tmap) map[v] = k;
  return { meetings: out, map };
}

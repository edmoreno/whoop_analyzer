// Timezone helpers built on Intl — no date library needed.

const dtfCache = new Map();

function dtf(timeZone) {
  let f = dtfCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(timeZone, f);
  }
  return f;
}

function parts(epochMs, timeZone) {
  const out = {};
  for (const { type, value } of dtf(timeZone).formatToParts(new Date(epochMs))) {
    out[type] = value;
  }
  return out;
}

/** Offset (ms east of UTC) of `timeZone` at the given instant. */
function tzOffset(epochMs, timeZone) {
  const p = parts(epochMs, timeZone);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - epochMs;
}

/** Wall-clock time in a zone -> epoch seconds (DST-aware, 2 iterations). */
export function zonedEpoch(y, mo, d, h = 0, mi = 0, s = 0, timeZone = 'UTC') {
  const asUTC = Date.UTC(y, mo - 1, d, h, mi, s);
  let guess = asUTC;
  for (let i = 0; i < 2; i++) guess = asUTC - tzOffset(guess, timeZone);
  return guess / 1000;
}

/**
 * Parse epoch numbers or ISO-ish strings to epoch seconds.
 * Naive timestamps (no Z / offset) are interpreted in `timeZone`.
 */
export function parseTs(v, timeZone) {
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v;
  const s = String(v).trim();
  if (/^\d{10,13}(\.\d+)?$/.test(s)) return parseTs(parseFloat(s), timeZone);
  const m = s.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) {
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new Error(`unparseable timestamp: ${s}`);
    return t / 1000;
  }
  const [, y, mo, d, h, mi, sec, off] = m;
  if (!off) return zonedEpoch(+y, +mo, +d, +h, +mi, +(sec || 0), timeZone);
  if (off === 'Z') return Date.UTC(+y, +mo - 1, +d, +h, +mi, +(sec || 0)) / 1000;
  const sign = off[0] === '-' ? -1 : 1;
  const [oh, om] = off.slice(1).replace(':', '').match(/(\d{2})(\d{2})/).slice(1);
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, +(sec || 0)) / 1000 - sign * (+oh * 3600 + +om * 60);
}

/** epoch minute -> "Mon 2026-06-01" in zone (for the day coverage strip). */
export function dayKey(minute, timeZone) {
  const p = parts(minute * 60000, timeZone);
  const wd = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' })
    .format(new Date(minute * 60000));
  return `${wd} ${p.year}-${p.month}-${p.day}`;
}

/** epoch seconds -> "2026-06-01 09:30" in zone. */
export function fmtLocal(epochSec, timeZone) {
  const p = parts(epochSec * 1000, timeZone);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** epoch seconds -> fractional local hour (9.5 = 09:30). */
export function localHour(epochSec, timeZone) {
  const p = parts(epochSec * 1000, timeZone);
  return +p.hour + +p.minute / 60;
}

/** epoch seconds -> "YYYY-MM-DD" in zone. */
export function dateIso(epochSec, timeZone) {
  const p = parts(epochSec * 1000, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

export function browserZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
  catch { return 'UTC'; }
}

export function zoneList() {
  try {
    const zones = Intl.supportedValuesOf('timeZone');
    return zones.includes('UTC') ? zones : ['UTC', ...zones];
  } catch { return [browserZone(), 'UTC']; }
}

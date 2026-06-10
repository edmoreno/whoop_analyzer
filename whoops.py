#!/usr/bin/env python3
"""
whoops — which meeting (and which coworker) spikes your heart rate?

Joins per-minute WHOOP heart-rate data with your calendar, scores every
meeting against a local baseline, then fits a ridge regression on attendee
indicators to estimate each person's marginal effect on your heart rate.

  python3 whoops.py --hr hr.csv --cal calendar.ics
  python3 whoops.py --demo

Inputs (all loaded by file extension):
  --hr   .csv  columns like timestamp,bpm (header names auto-detected)
         .json unofficial WHOOP API dump {"values":[{"time": ms, "data": bpm}]}
               or a list of {"timestamp": ..., "bpm": ...}
         .xml / .zip  Apple Health export (HKQuantityTypeIdentifierHeartRate)
  --cal  .ics  Google Calendar / Outlook export (recurring events expanded)
         .json list of {"title", "start", "end", "attendees": [...]}
         .csv  columns like title,start,end,attendees ("a; b; c")

Outputs meeting_scores.csv and person_scores.csv next to where you run it.

This is a toy for personal curiosity. Heart rate is confounded by coffee,
deadlines, stairs, and life — do not use it for actual judgements of people.
"""

import argparse
import csv
import io
import json
import math
import os
import re
import statistics
import sys
import zipfile
from datetime import date, datetime, time as dtime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

# ---------------------------------------------------------------------------
# terminal colors
# ---------------------------------------------------------------------------

COLOR = sys.stdout.isatty() and os.environ.get("NO_COLOR") is None

BG = (40, 44, 52)          # assumed terminal background for blending
RED = (224, 108, 92)       # stress
GREEN = (152, 195, 121)    # calm
AMBER = (229, 192, 123)    # tags / warnings
SLATE = (124, 138, 160)    # attendee lists, secondary text
FAINT = (100, 108, 122)


def _fg(rgb, s):
    if not COLOR:
        return s
    r, g, b = rgb
    return f"\x1b[38;2;{r};{g};{b}m{s}\x1b[39m"


def _bg(rgb, s):
    if not COLOR:
        return s
    r, g, b = rgb
    return f"\x1b[48;2;{r};{g};{b}m{s}\x1b[49m"


def bold(s):
    return f"\x1b[1m{s}\x1b[22m" if COLOR else s


def dim(s):
    return _fg(FAINT, s)


def blend(c, t):
    """Blend terminal background toward color c by t in [0,1]."""
    t = max(0.0, min(1.0, t))
    return tuple(round(bg + (cc - bg) * t) for bg, cc in zip(BG, c))


def heat(value, vmax):
    """Color for a +/- value: red for positive (stress), green for negative."""
    if vmax <= 0:
        return FAINT
    t = min(1.0, abs(value) / vmax)
    return blend(RED if value >= 0 else GREEN, 0.25 + 0.75 * t)


# ---------------------------------------------------------------------------
# heart-rate loading -> {epoch_minute: bpm}
# ---------------------------------------------------------------------------

TIME_KEYS = ("timestamp", "time", "datetime", "date", "ts", "start")
BPM_KEYS = ("bpm", "hr", "heart_rate", "heartrate", "value", "data")


def parse_ts(v, tz):
    """Parse an epoch number or ISO string into aware UTC datetime."""
    if isinstance(v, (int, float)):
        sec = v / 1000.0 if v > 1e12 else float(v)
        return datetime.fromtimestamp(sec, tz=timezone.utc)
    s = str(v).strip().replace("Z", "+00:00")
    if re.fullmatch(r"\d{10,13}(\.\d+)?", s):
        return parse_ts(float(s), tz)
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz)
    return dt.astimezone(timezone.utc)


def _pick(keys, candidates):
    low = {k.strip().lower(): k for k in keys}
    for c in candidates:
        if c in low:
            return low[c]
    return None


def load_hr(path, tz):
    samples = []  # (epoch_sec, bpm)
    ext = os.path.splitext(path)[1].lower()
    if ext == ".csv":
        with open(path, newline="") as f:
            rdr = csv.DictReader(f)
            tk = _pick(rdr.fieldnames or [], TIME_KEYS)
            bk = _pick(rdr.fieldnames or [], BPM_KEYS)
            if not tk or not bk:
                raise SystemExit(f"could not find time/bpm columns in {path} "
                                 f"(saw {rdr.fieldnames})")
            for row in rdr:
                try:
                    t = parse_ts(row[tk], tz)
                    samples.append((t.timestamp(), float(row[bk])))
                except (ValueError, TypeError):
                    continue
    elif ext == ".json":
        data = json.load(open(path))
        if isinstance(data, dict):
            data = data.get("values") or data.get("records") or []
        for row in data:
            if isinstance(row, dict):
                tk = _pick(row.keys(), TIME_KEYS)
                bk = _pick(row.keys(), BPM_KEYS)
                if tk and bk:
                    t = parse_ts(row[tk], tz)
                    samples.append((t.timestamp(), float(row[bk])))
            elif isinstance(row, (list, tuple)) and len(row) >= 2:
                samples.append((parse_ts(row[0], tz).timestamp(), float(row[1])))
    elif ext in (".xml", ".zip"):
        samples = load_apple_health(path, tz)
    else:
        raise SystemExit(f"unsupported HR file type: {path}")
    if not samples:
        raise SystemExit(f"no heart-rate samples found in {path}")

    # bin to per-minute means
    by_min = {}
    for sec, bpm in samples:
        if 25 <= bpm <= 230:
            by_min.setdefault(int(sec // 60), []).append(bpm)
    return {m: sum(v) / len(v) for m, v in by_min.items()}


def load_apple_health(path, tz):
    from xml.etree.ElementTree import iterparse
    if path.lower().endswith(".zip"):
        zf = zipfile.ZipFile(path)
        name = next((n for n in zf.namelist() if n.endswith("export.xml")), None)
        if not name:
            raise SystemExit("no export.xml inside the Apple Health zip")
        fh = io.TextIOWrapper(zf.open(name), encoding="utf-8")
    else:
        fh = open(path, encoding="utf-8")
    out = []
    for _, el in iterparse(fh, events=("end",)):
        if el.tag == "Record":
            if el.get("type") == "HKQuantityTypeIdentifierHeartRate":
                src = (el.get("sourceName") or "").lower()
                if "whoop" in src or not src:
                    try:
                        t = datetime.strptime(el.get("startDate"),
                                              "%Y-%m-%d %H:%M:%S %z")
                        out.append((t.timestamp(), float(el.get("value"))))
                    except (ValueError, TypeError):
                        pass
            el.clear()
    return out


# ---------------------------------------------------------------------------
# calendar loading -> list of meetings
# ---------------------------------------------------------------------------

class Meeting:
    __slots__ = ("title", "start", "end", "attendees")

    def __init__(self, title, start, end, attendees):
        self.title = title
        self.start = start      # epoch seconds
        self.end = end
        self.attendees = attendees  # sorted tuple of labels


def norm_attendee(raw, aliases):
    """'Jane Q. Manager <jane@corp.com>' -> alias label or 'jane_q_manager'."""
    s = re.sub(r"mailto:", "", str(raw).strip().strip('"'), flags=re.I)
    low = s.lower()
    for pat, label in aliases.items():
        if pat in low:
            return label
    email = re.search(r"[\w.+%-]+@[\w.-]+", s)
    name = re.sub(r"<[^>]*>", "", s).strip().strip('"')
    base = (name or (email.group(0).split("@")[0] if email else "")).lower()
    if "@" in base:
        base = base.split("@")[0]
    label = re.sub(r"[^a-z0-9]+", "_", base).strip("_")
    return label or None


def load_calendar(path, tz, me, aliases, rng=None):
    ext = os.path.splitext(path)[1].lower()
    if ext == ".json":
        events = _cal_json(path, tz)
    elif ext == ".csv":
        events = _cal_csv(path, tz)
    elif ext in (".ics", ".ical"):
        events = _cal_ics(path, tz, rng)
    else:
        raise SystemExit(f"unsupported calendar file type: {path}")

    meetings = []
    for title, start, end, raw_attendees in events:
        labels = []
        for a in raw_attendees:
            lab = norm_attendee(a, aliases)
            if not lab:
                continue
            if me and (me in lab or me in str(a).lower()):
                continue
            if lab not in labels:
                labels.append(lab)
        if not labels:
            continue
        if end - start < 5 * 60 or end - start > 8 * 3600:
            continue
        meetings.append(Meeting(title or "(untitled)", start, end,
                                tuple(labels)))
    meetings.sort(key=lambda m: m.start)
    return meetings


def _cal_json(path, tz):
    data = json.load(open(path))
    if isinstance(data, dict):
        data = data.get("events") or data.get("items") or []
    out = []
    for ev in data:
        title = ev.get("title") or ev.get("summary") or ev.get("name")
        start = ev.get("start") or ev.get("start_time") or ev.get("begin")
        end = ev.get("end") or ev.get("end_time") or ev.get("finish")
        if isinstance(start, dict):  # Google API style {"dateTime": ...}
            start = start.get("dateTime") or start.get("date")
        if isinstance(end, dict):
            end = end.get("dateTime") or end.get("date")
        if not start or not end:
            continue
        att = ev.get("attendees") or []
        att = [a.get("email") or a.get("name") if isinstance(a, dict) else a
               for a in att]
        out.append((title, parse_ts(start, tz).timestamp(),
                    parse_ts(end, tz).timestamp(), att))
    return out


def _cal_csv(path, tz):
    out = []
    with open(path, newline="") as f:
        rdr = csv.DictReader(f)
        cols = rdr.fieldnames or []
        tk = _pick(cols, ("title", "subject", "summary", "name", "event"))
        sk = _pick(cols, ("start", "start time", "start_time", "begin"))
        ek = _pick(cols, ("end", "end time", "end_time", "finish"))
        ak = _pick(cols, ("attendees", "required attendees", "guests", "people"))
        if not (sk and ek):
            raise SystemExit(f"could not find start/end columns in {path}")
        for row in rdr:
            try:
                start = parse_ts(row[sk], tz).timestamp()
                end = parse_ts(row[ek], tz).timestamp()
            except (ValueError, TypeError):
                continue
            att = re.split(r"[;,]", row.get(ak) or "") if ak else []
            out.append((row.get(tk) or "(untitled)", start, end,
                        [a for a in att if a.strip()]))
    return out


# --- ICS ------------------------------------------------------------------

def _ics_unfold(text):
    lines = []
    for raw in text.splitlines():
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
        else:
            lines.append(raw)
    return lines


def _ics_prop(line):
    """Split 'NAME;PARAM="a:b";P2=v:value' -> (name, params, value)."""
    name = ""
    params = {}
    i, key, buf, quoted = 0, None, "", False
    while i < len(line):
        c = line[i]
        if c == '"':
            quoted = not quoted
        elif not quoted and c in ";:":
            if key is None:
                if not name:
                    name = buf.upper()
                else:
                    params[buf.upper()] = ""
            else:
                params[key] = buf.strip('"')
            if c == ":":
                return name, params, line[i + 1:]
            key, buf = None, ""
            i += 1
            continue
        elif not quoted and c == "=" and key is None and name:
            key, buf = buf.upper(), ""
            i += 1
            continue
        buf += c
        i += 1
    return name, params, ""


def _ics_dt(value, params, tz):
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        return None  # all-day, skipped
    v = value.strip()
    zone = tz
    if v.endswith("Z"):
        zone, v = timezone.utc, v[:-1]
    elif params.get("TZID") and ZoneInfo:
        try:
            zone = ZoneInfo(params["TZID"])
        except Exception:
            zone = tz
    dt = datetime.strptime(v, "%Y%m%dT%H%M%S")
    return dt.replace(tzinfo=zone)


def _expand_rrule(rule, start, dur, rng, exdates):
    """Expand DAILY/WEEKLY rules within rng=(lo,hi) epoch seconds."""
    parts = dict(p.split("=", 1) for p in rule.split(";") if "=" in p)
    freq = parts.get("FREQ")
    if freq not in ("DAILY", "WEEKLY"):
        return []
    interval = int(parts.get("INTERVAL", 1))
    count = int(parts["COUNT"]) if "COUNT" in parts else None
    until = None
    if "UNTIL" in parts:
        u = parts["UNTIL"].rstrip("Z")
        fmt = "%Y%m%dT%H%M%S" if "T" in u else "%Y%m%d"
        until = datetime.strptime(u, fmt).replace(tzinfo=timezone.utc).timestamp()
        if "T" not in u:
            until += 86399
    daymap = {"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}
    bydays = [daymap[d] for d in parts.get("BYDAY", "").split(",")
              if d in daymap]

    lo, hi = rng
    out, n, cur = [], 0, start
    for _ in range(2000):
        if cur.timestamp() > hi or (until and cur.timestamp() > until):
            break
        if count is not None and n >= count:
            break
        hits = []
        if freq == "DAILY":
            hits = [cur]
            step = timedelta(days=interval)
        else:
            week0 = cur - timedelta(days=cur.weekday())
            days = bydays or [start.weekday()]
            hits = [week0 + timedelta(days=d) for d in sorted(days)
                    if (week0 + timedelta(days=d)) >= start]
            step = timedelta(weeks=interval)
        for h in hits:
            ts = h.timestamp()
            if until and ts > until:
                break
            if count is not None and n >= count:
                break
            n += 1
            if lo <= ts <= hi and ts not in exdates:
                out.append(ts)
        cur = cur + step
    return [(t, t + dur) for t in out]


def _cal_ics(path, tz, rng):
    text = open(path, encoding="utf-8", errors="replace").read()
    out = []
    ev = None
    for line in _ics_unfold(text):
        if line.startswith("BEGIN:VEVENT"):
            ev = {"attendees": [], "exdates": set()}
            continue
        if ev is None:
            continue
        if line.startswith("END:VEVENT"):
            if ev.get("start") and ev.get("status") != "CANCELLED":
                end = ev.get("end") or ev["start"] + timedelta(minutes=30)
                dur = (end - ev["start"]).total_seconds()
                title = ev.get("summary", "(untitled)")
                if ev.get("rrule") and rng:
                    for s, e in _expand_rrule(ev["rrule"], ev["start"], dur,
                                              rng, ev["exdates"]):
                        out.append((title, s, e, list(ev["attendees"])))
                else:
                    out.append((title, ev["start"].timestamp(),
                                end.timestamp(), list(ev["attendees"])))
            ev = None
            continue
        name, params, value = _ics_prop(line)
        if name == "SUMMARY":
            ev["summary"] = value.replace("\\,", ",").replace("\\n", " ")
        elif name == "STATUS":
            ev["status"] = value.upper()
        elif name == "RRULE":
            ev["rrule"] = value
        elif name in ("DTSTART", "DTEND"):
            dt = _ics_dt(value, params, tz)
            if dt:
                ev["start" if name == "DTSTART" else "end"] = dt
        elif name == "EXDATE":
            for v in value.split(","):
                dt = _ics_dt(v, params, tz)
                if dt:
                    ev["exdates"].add(dt.timestamp())
        elif name in ("ATTENDEE", "ORGANIZER"):
            if params.get("CUTYPE") in ("RESOURCE", "ROOM"):
                continue
            if params.get("PARTSTAT") == "DECLINED":
                continue
            cn = params.get("CN", "")
            who = f"{cn} <{value}>" if cn and cn != value else value
            if who and who not in ev["attendees"]:
                ev["attendees"].append(who)
    return out


# ---------------------------------------------------------------------------
# scoring: each meeting vs its local baseline
# ---------------------------------------------------------------------------

class Score:
    __slots__ = ("m", "dbpm", "z", "elev", "base", "base_sd", "mean",
                 "coverage", "minutes")

    def __init__(self, **kw):
        for k, v in kw.items():
            setattr(self, k, v)


def busy_minutes(meetings):
    busy = set()
    for m in meetings:
        busy.update(range(int(m.start // 60), int(math.ceil(m.end / 60))))
    return busy


def score_meetings(minutes, meetings, baseline_min, min_coverage):
    busy = busy_minutes(meetings)
    scored, skipped = [], 0
    for m in meetings:
        s_min, e_min = int(m.start // 60), int(math.ceil(m.end / 60))
        inside = [minutes[t] for t in range(s_min, e_min) if t in minutes]
        dur = e_min - s_min
        if dur <= 0 or len(inside) < max(8, min_coverage * dur):
            skipped += 1
            continue
        base = []
        for t in range(s_min - baseline_min, s_min):
            if t in minutes and t not in busy:
                base.append(minutes[t])
        for t in range(e_min, e_min + baseline_min):
            if t in minutes and t not in busy:
                base.append(minutes[t])
        if len(base) < 20:
            skipped += 1
            continue
        bmean = statistics.fmean(base)
        bsd = max(statistics.pstdev(base), 1.5)
        mean = statistics.fmean(inside)
        dbpm = mean - bmean
        # share of meeting minutes clearly above the baseline noise band
        elev = sum(1 for v in inside if v > bmean + 1.5 * bsd) / len(inside)
        scored.append(Score(m=m, dbpm=dbpm, z=dbpm / bsd, elev=elev,
                            base=bmean, base_sd=bsd, mean=mean,
                            coverage=len(inside) / dur, minutes=dur))
    return scored, skipped


# ---------------------------------------------------------------------------
# attendee model: naive contrast + ridge regression (pure stdlib linalg)
# ---------------------------------------------------------------------------

def _solve(A, B):
    """Solve A X = B (A: n*n, B: n*m) by Gaussian elimination w/ pivoting."""
    n = len(A)
    M = [row[:] + Brow[:] for row, Brow in zip(A, B)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(M[r][col]))
        if abs(M[piv][col]) < 1e-12:
            raise ValueError("singular matrix")
        M[col], M[piv] = M[piv], M[col]
        d = M[col][col]
        M[col] = [v / d for v in M[col]]
        for r in range(n):
            if r != col and M[r][col]:
                f = M[r][col]
                M[r] = [a - f * b for a, b in zip(M[r], M[col])]
    return [row[n:] for row in M]


def ridge_fit(X, y, lam):
    """Ridge on column-centered X / centered y. Returns coefficients."""
    n, p = len(X), len(X[0])
    cmeans = [sum(X[i][j] for i in range(n)) / n for j in range(p)]
    ymean = sum(y) / n
    Xc = [[X[i][j] - cmeans[j] for j in range(p)] for i in range(n)]
    yc = [v - ymean for v in y]
    XtX = [[sum(Xc[i][a] * Xc[i][b] for i in range(n)) + (lam if a == b else 0)
            for b in range(p)] for a in range(p)]
    Xty = [[sum(Xc[i][a] * yc[i] for i in range(n))] for a in range(p)]
    beta = [row[0] for row in _solve(XtX, Xty)]
    return beta, Xc, yc


def ridge_loocv(X, y, grid=(0.5, 1, 2, 4, 8, 16, 32)):
    best, best_press = grid[0], float("inf")
    n, p = len(X), len(X[0])
    for lam in grid:
        try:
            beta, Xc, yc = ridge_fit(X, y, lam)
        except ValueError:
            continue
        XtX = [[sum(Xc[i][a] * Xc[i][b] for i in range(n)) +
                (lam if a == b else 0) for b in range(p)] for a in range(p)]
        Minv = _solve(XtX, [[1.0 if i == j else 0.0 for j in range(p)]
                            for i in range(p)])
        press = 0.0
        for i in range(n):
            pred = sum(Xc[i][j] * beta[j] for j in range(p))
            h = sum(Xc[i][a] * Minv[a][b] * Xc[i][b]
                    for a in range(p) for b in range(p))
            press += ((yc[i] - pred) / max(1e-6, 1 - h)) ** 2
        if press < best_press:
            best, best_press = lam, press
    return best


def person_table(scored, lam):
    people = sorted({a for s in scored for a in s.m.attendees})
    idx = {p: j for j, p in enumerate(people)}
    X = [[1.0 if p in s.m.attendees else 0.0 for p in people] for s in scored]
    y = [s.dbpm for s in scored]

    if lam == "auto":
        lam = ridge_loocv(X, y)
    beta, _, _ = ridge_fit(X, y, float(lam))

    rows = []
    for p in people:
        j = idx[p]
        att = [y[i] for i in range(len(y)) if X[i][j]]
        rest = [y[i] for i in range(len(y)) if not X[i][j]]
        naive = (statistics.fmean(att) -
                 (statistics.fmean(rest) if rest else statistics.fmean(y)))
        n = len(att)
        rel = "high" if n >= 6 else ("med" if n >= 3 else "low")
        rows.append({"attendee": p, "n": n, "naive": naive,
                     "ridge": beta[j], "rel": rel,
                     "label": person_label(beta[j], rel)})
    rows.sort(key=lambda r: -r["ridge"])
    return rows, float(lam)


def person_label(effect, rel):
    if rel == "low":
        return "thin data"
    if effect >= 4.0:
        return "prime suspect"
    if effect >= 1.75:
        return "mild stressor"
    if effect >= 0.6:
        return "slightly raises HR"
    if effect > -0.6:
        return "neutral"
    return "calming"


LABEL_COLOR = {
    "prime suspect": RED,
    "mild stressor": (226, 152, 102),
    "slightly raises HR": AMBER,
    "neutral": FAINT,
    "calming": GREEN,
    "thin data": FAINT,
}


# ---------------------------------------------------------------------------
# rendering
# ---------------------------------------------------------------------------

def tag(name):
    return _fg(AMBER, f"[{name}]".ljust(9))


def day_summary(minutes, tz):
    days = {}
    for m in sorted(minutes):
        d = datetime.fromtimestamp(m * 60, tz).date()
        days[d] = days.get(d, 0) + 1
    return days


def render(hr_path, cal_path, minutes, meetings, scored, skipped,
           persons, tz, hidden):
    out = []
    out.append(f"{tag('whoops')} {os.path.basename(hr_path)}  ->  "
               + dim("per-minute heart rate"))
    days = day_summary(minutes, tz)
    for d, n in days.items():
        line = f"          {d.strftime('%a %Y-%m-%d')}   {n:>6,} pts"
        if n < 1440 * 0.8:
            line += "    " + _fg(AMBER, "partial wear")
        out.append(line)
    out.append(f"{tag('whoops')} {bold(f'{len(minutes):,} HR points')}")
    out.append("")
    n_att = len({a for m in meetings for a in m.attendees})
    out.append(f"{tag('cal')} {os.path.basename(cal_path)}  ->  "
               + bold(f"{len(scored)} meetings, {n_att} attendees"))
    out.append(f"{tag('run')} scoring each meeting vs 90-min local baseline ...")
    out.append(f"{tag('run')} fitting attendee model (ridge) ...")
    if skipped:
        out.append(f"{tag('skip')} "
                   + dim(f"{skipped} meetings dropped (low HR coverage "
                         f"or no baseline)"))
    out.append("")

    # --- meeting table ---
    out.append(bold("MEETING STRESS") + "   "
               + dim("mean HR over surrounding baseline"))
    out.append("")
    hdr = f"  {'dbpm':>5}  {'z':>5}  {'elev':>4}  {'meeting':<18}  attendees"
    out.append(dim(hdr))
    vmax = max((abs(s.dbpm) for s in scored), default=1)
    for s in sorted(scored, key=lambda x: -x.dbpm):
        title = s.m.title[:17] + "…" if len(s.m.title) > 18 else s.m.title
        txt = (20, 22, 26) if abs(s.dbpm) / vmax > 0.55 else (225, 228, 232)
        cell = _bg(heat(s.dbpm, vmax), _fg(txt, f" {title:<17}"))
        d = _fg(heat(s.dbpm, vmax * 0.65), f"{s.dbpm:+5.1f}")
        att = _fg(SLATE, ", ".join(s.m.attendees))
        out.append(f"  {d}  {s.z:5.2f}  {s.elev * 100:3.0f}%  {cell}  {att}")
    out.append("")

    # --- person table ---
    out.append(bold("PER-PERSON") + "   "
               + dim("ranked by ridge marginal effect (bpm)"))
    out.append("")
    name_w = max([len(p['attendee']) for p in persons] + [8])
    half = 9
    axis = "calming".rjust(half - 1) + " 0 " + "stress"
    out.append(dim(f"  {'attendee':<{name_w}}  {'n':>3}  {'naive':>6}  "
                   f"{'ridge':>6}  {'rel':<4}  {axis}"))
    emax = max((abs(p["ridge"]) for p in persons), default=1) or 1
    for p in persons:
        L = round(min(1, abs(p["ridge"]) / emax) * (half - 1))
        if p["ridge"] >= 0:
            bar = (" " * (half - 1) + dim("|")
                   + _fg(heat(p["ridge"], emax), "█" * L)
                   + " " * (half - 1 - L))
        else:
            bar = " " * (half - 1 - L) + _fg(heat(p["ridge"], emax), "█" * L) + dim("|") + " " * (half - 1)
        ridge_c = _fg(heat(p["ridge"], emax * 0.8), f"{p['ridge']:6.2f}")
        label = _fg(LABEL_COLOR[p["label"]], p["label"])
        out.append(f"  {bold(p['attendee'].ljust(name_w))}  {p['n']:>3}  "
                   f"{p['naive']:6.2f}  {ridge_c}  {p['rel']:<4}  {bar}   {label}")
    if hidden:
        out.append(dim(f"  ( +{hidden} attendees seen in <2 meetings — "
                       f"kept in model, hidden here )"))
    out.append("")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# csv output
# ---------------------------------------------------------------------------

def write_csvs(scored, persons, tz, out_dir):
    mpath = os.path.join(out_dir, "meeting_scores.csv")
    with open(mpath, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["date", "start", "end", "title", "minutes", "coverage",
                    "baseline_bpm", "baseline_sd", "mean_bpm", "dbpm", "z",
                    "elev_pct", "attendees"])
        for s in sorted(scored, key=lambda x: -x.dbpm):
            st = datetime.fromtimestamp(s.m.start, tz)
            en = datetime.fromtimestamp(s.m.end, tz)
            w.writerow([st.date(), st.strftime("%H:%M"), en.strftime("%H:%M"),
                        s.m.title, s.minutes, f"{s.coverage:.2f}",
                        f"{s.base:.1f}", f"{s.base_sd:.1f}", f"{s.mean:.1f}",
                        f"{s.dbpm:.2f}", f"{s.z:.2f}", f"{s.elev * 100:.0f}",
                        "; ".join(s.m.attendees)])
    ppath = os.path.join(out_dir, "person_scores.csv")
    with open(ppath, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["attendee", "n_meetings", "naive_dbpm", "ridge_dbpm",
                    "reliability", "label"])
        for p in persons:
            w.writerow([p["attendee"], p["n"], f"{p['naive']:.2f}",
                        f"{p['ridge']:.2f}", p["rel"], p["label"]])
    return mpath, ppath


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def get_tz(name):
    if not name:
        return timezone.utc
    if ZoneInfo is None:
        raise SystemExit("zoneinfo not available; omit --tz")
    return ZoneInfo(name)


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="whoops", description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--hr", help="heart-rate file (.csv/.json/.xml/.zip)")
    ap.add_argument("--cal", help="calendar file (.ics/.json/.csv)")
    ap.add_argument("--tz", default=None,
                    help="IANA timezone for naive timestamps + day grouping "
                         "(default: UTC)")
    ap.add_argument("--me", default=None,
                    help="substring of your own email/name, excluded from "
                         "attendee lists")
    ap.add_argument("--aliases", default=None,
                    help="JSON file mapping email/name substrings to labels "
                         "(for masking coworkers)")
    ap.add_argument("--baseline", type=int, default=90, metavar="MIN",
                    help="baseline window on each side of a meeting "
                         "(default: 90)")
    ap.add_argument("--lam", default="1.0",
                    help="ridge penalty, or 'auto' for leave-one-out CV "
                         "(default: 1.0)")
    ap.add_argument("--min-coverage", type=float, default=0.5,
                    help="min fraction of meeting minutes with HR data")
    ap.add_argument("--min-n", type=int, default=2,
                    help="hide attendees with fewer meetings from the table")
    ap.add_argument("--out-dir", default=".")
    ap.add_argument("--demo", action="store_true",
                    help="generate a synthetic week in ./demo and run on it")
    ap.add_argument("--no-color", action="store_true")
    ap.add_argument("--color", action="store_true",
                    help="force color even when piping")
    args = ap.parse_args(argv)

    global COLOR
    if args.no_color:
        COLOR = False
    elif args.color:
        COLOR = True

    if args.demo:
        import make_demo
        args.hr, args.cal = make_demo.generate("demo")
        print(dim(f"demo data written to ./demo/"), file=sys.stderr)
    if not args.hr or not args.cal:
        ap.error("--hr and --cal are required (or use --demo)")

    tz = get_tz(args.tz)
    aliases = {}
    if args.aliases:
        aliases = {k.lower(): v for k, v in json.load(open(args.aliases)).items()}
    me = args.me.lower() if args.me else None

    minutes = load_hr(args.hr, tz)
    lo, hi = min(minutes) * 60, max(minutes) * 60 + 60
    meetings = load_calendar(args.cal, tz, me, aliases, rng=(lo, hi))
    meetings = [m for m in meetings if m.end > lo and m.start < hi]
    if not meetings:
        raise SystemExit("no meetings overlap the heart-rate data — "
                         "check --tz and date ranges")

    scored, skipped = score_meetings(minutes, meetings, args.baseline,
                                     args.min_coverage)
    if len(scored) < 3:
        raise SystemExit(f"only {len(scored)} scoreable meetings — "
                         f"not enough to fit anything")
    persons, lam = person_table(scored, args.lam)
    shown = [p for p in persons if p["n"] >= args.min_n]
    hidden = len(persons) - len(shown)

    print()
    print(render(args.hr, args.cal, minutes, [s.m for s in scored], scored,
                 skipped, shown, tz, hidden))
    mpath, ppath = write_csvs(scored, persons, tz, args.out_dir)
    print(dim(f"wrote {os.path.basename(mpath)}, {os.path.basename(ppath)}"))
    print()


if __name__ == "__main__":
    main()

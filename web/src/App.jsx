import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  binMinutes, binSteps, buildExcluded, scoreMeetings, personTable,
  daySummary, redact,
} from './analysis.js';
import { loadHeartRate, loadCalendar, loadContext } from './parsers.js';
import { browserZone, zoneList, dayKey, dateIso, fmtLocal } from './tz.js';
import {
  FileCard, DayStrip, MeetingTable, PersonBoard, Spinner,
} from './components.jsx';
import * as fitbit from './fitbit.js';
import { cacheGet, cacheSet, cacheClear, cacheCount } from './cache.js';

// parse heart-rate files in a worker so huge zips don't freeze the page
let hrWorker = null;
let hrSeq = 0;
const hrPending = new Map();
function loadHeartRateBg(file, tz, source, onProgress) {
  if (typeof Worker === 'undefined') return loadHeartRate(file, tz, source, onProgress);
  if (!hrWorker) {
    hrWorker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    hrWorker.onmessage = (e) => {
      const { id, progress, result, error } = e.data;
      const p = hrPending.get(id);
      if (!p) return;
      if (progress !== undefined) p.onProgress?.(progress);
      else {
        hrPending.delete(id);
        if (error) p.reject(new Error(error));
        else p.resolve(result);
      }
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++hrSeq;
    hrPending.set(id, { resolve, reject, onProgress });
    hrWorker.postMessage({ id, file, tz, source });
  });
}

const DEFAULTS = {
  tz: browserZone(), me: '', lam: '1.0', autoLam: false, controls: false,
  baseline: 90, minCoverage: 0.5, redact: false, hrSource: 'whoop',
  remember: false,
};

export default function App() {
  const [hrFile, setHrFile] = useState(null);
  const [calFile, setCalFile] = useState(null);
  const [ctxFiles, setCtxFiles] = useState([]);
  const [opts, setOpts] = useState(DEFAULTS);
  const [busy, setBusy] = useState(null);      // status text while parsing
  const [progress, setProgress] = useState(0); // 0..1 for big zips
  const [error, setError] = useState(null);
  const [results, setResults] = useState(null);
  const [selected, setSelected] = useState(null); // highlighted person
  const [cached, setCached] = useState(0);
  const hrCache = useRef({ key: null });
  useEffect(() => { cacheCount().then(setCached); }, []);

  const set = (k, v) => setOpts((o) => ({ ...o, [k]: v }));

  // recompute whenever inputs or options change
  useEffect(() => {
    let cancelled = false;
    if (!hrFile || !calFile) { setResults(null); return undefined; }
    (async () => {
      setError(null);
      setBusy('reading heart rate…');
      setProgress(0);
      try {
        const hrKey = `${hrFile.name}|${hrFile.size}|${hrFile.lastModified}|${opts.tz}|${opts.hrSource}`;
        let hr = hrCache.current.key === hrKey ? hrCache.current.value : null;
        if (!hr && opts.remember) hr = await cacheGet(hrKey);
        if (!hr) {
          hr = await loadHeartRateBg(hrFile, opts.tz, opts.hrSource,
            (p) => !cancelled && setProgress(p));
          if (opts.remember && hrFile.size > 1e6) {
            await cacheSet(hrKey, hr);
            cacheCount().then(setCached);
          }
        }
        if (cancelled) return;
        hrCache.current = { key: hrKey, value: hr };

        setBusy('reading context…');
        const iso = (sec) => dateIso(sec, opts.tz);
        const daily = new Map();
        let workouts = [...hr.workouts];
        let stepRecs = [...hr.stepRecs];
        for (const f of ctxFiles) {
          const got = await loadContext(f, opts.tz, iso);
          for (const [k, v] of got.daily) daily.set(k, v);
          workouts = workouts.concat(got.workouts);
          stepRecs = stepRecs.concat(got.stepRecs);
        }
        if (cancelled) return;
        const minutes = binMinutes(hr.samples);
        if (!minutes.size) throw new Error('no usable heart-rate samples');
        const excluded = buildExcluded(binSteps(stepRecs), workouts);

        setBusy('reading calendar…');
        const keys = [...minutes.keys()];
        const lo = Math.min(...keys) * 60, hi = Math.max(...keys) * 60 + 60;
        const cal = await loadCalendar(calFile, opts.tz, { me: opts.me, lo, hi });
        if (cancelled) return;
        let meetings = cal.meetings;
        if (!meetings.length) {
          throw new Error('no meetings with attendees overlap the heart-rate data — check the timezone and date ranges');
        }

        let redactMap = null;
        if (opts.redact) ({ meetings, map: redactMap } = redact(meetings));

        setBusy('scoring…');
        const { scored, skipped } = scoreMeetings(
          minutes, meetings, Number(opts.baseline) || 90, opts.minCoverage,
          excluded);
        if (scored.length < 3) {
          throw new Error(`only ${scored.length} scoreable meeting(s) — not enough to fit anything (is the strap data covering your meetings?)`);
        }
        const { rows: persons, lam, warnings } = personTable(
          scored, opts.autoLam ? 'auto' : Number(opts.lam) || 1.0, opts.controls);
        const days = daySummary(minutes, (m) => dayKey(m, opts.tz));
        let excludedCount = 0;
        for (const m of excluded) if (minutes.has(m)) excludedCount++;
        if (cancelled) return;
        setResults({
          days, daily, scored, persons, skipped, lam, redactMap, warnings,
          excludedCount,
          totalPts: minutes.size,
          attendees: new Set(scored.flatMap((s) => s.meeting.attendees)).size,
          notes: [...hr.notes, ...cal.notes],
        });
        setSelected(null);
      } catch (e) {
        if (!cancelled) { setResults(null); setError(e.message || String(e)); }
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => { cancelled = true; };
  }, [hrFile, calFile, ctxFiles, opts]);

  // complete the Fitbit OAuth redirect leg if we just came back from consent
  const [fitbitOn, setFitbitOn] = useState(Boolean(fitbit.getToken()));
  useEffect(() => {
    fitbit.handleRedirect()
      .then((did) => did && setFitbitOn(true))
      .catch((e) => setError(`Fitbit connect failed: ${e.message}`));
  }, []);

  const fetchFitbit = async (days) => {
    setError(null);
    setBusy('fetching from Fitbit…');
    setProgress(0);
    try {
      const { hrFile: hf, stepsFile } = await fitbit.fetchRange(
        days, (p) => setProgress(p));
      setCtxFiles((cur) => [...cur.filter((f) => f.name !== 'fitbit_steps.csv'), stepsFile]);
      setHrFile(hf);
    } catch (e) {
      setBusy(null);
      setError(e.message);
    }
  };

  const loadDemo = async () => {
    setError(null);
    setBusy('loading demo…');
    try {
      const get = async (n) => new File([await (await fetch(`demo/${n}`)).blob()], n);
      const [hr, cal, steps, workouts, daily] = await Promise.all(
        ['hr.csv', 'calendar_events.json', 'steps.csv', 'workouts.csv',
          'daily.csv'].map(get));
      setOpts((o) => ({ ...o, tz: 'UTC', me: '' }));
      setCtxFiles([steps, workouts, daily]);
      setHrFile(hr);
      setCalFile(cal);
    } catch {
      setBusy(null);
      setError('could not load the bundled demo files');
    }
  };

  const zones = useMemo(zoneList, []);

  return (
    <div className="app">
      <header>
        <div className="wordmark">whoops</div>
        <div className="tagline">which coworker spikes your heart rate?</div>
        <div className="pill" title="Open DevTools → Network if you don't believe it">
          🔒 100% local — your files never leave this page
        </div>
      </header>

      <section className="inputs">
        <FileCard
          kind="hr" file={hrFile} onFiles={(fs) => setHrFile(fs[0])}
          title="heart rate"
          hint="WHOOP hr.csv · Apple Health export.zip · any time+bpm CSV/JSON"
          accept=".csv,.json,.xml,.zip"
        />
        <FileCard
          kind="cal" file={calFile} onFiles={(fs) => setCalFile(fs[0])}
          title="calendar"
          hint="Google Calendar export .zip · .ics · events .json/.csv"
          accept=".ics,.ical,.json,.csv,.zip"
        />
        <FileCard
          kind="ctx" files={ctxFiles} multiple
          onFiles={(fs) => setCtxFiles((cur) => [...cur, ...fs])}
          onClear={() => setCtxFiles([])}
          title="context (optional)"
          hint="WHOOP summary export .zip · steps.csv · workouts.csv · daily.csv — enables the motion filter + recovery badges"
          accept=".csv,.zip"
        />
        <div className="card options">
          <div className="card-title">options</div>
          <label>timezone
            <select value={opts.tz} onChange={(e) => set('tz', e.target.value)}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </label>
          <label>you (excluded)
            <input placeholder="you@yourco.com" value={opts.me}
              onChange={(e) => set('me', e.target.value)} />
          </label>
          <div className="opt-row">
            <label>ridge λ
              <input type="number" step="0.5" min="0" value={opts.lam} disabled={opts.autoLam}
                onChange={(e) => set('lam', e.target.value)} />
            </label>
            <label className="check"><input type="checkbox" checked={opts.autoLam}
              onChange={(e) => set('autoLam', e.target.checked)} /> auto (LOO-CV)</label>
          </div>
          <div className="opt-row">
            <label>baseline ±min
              <input type="number" step="15" min="30" value={opts.baseline}
                onChange={(e) => set('baseline', e.target.value)} />
            </label>
            <label className="check"><input type="checkbox" checked={opts.redact}
              onChange={(e) => set('redact', e.target.checked)} /> redact names</label>
          </div>
          <div className="opt-row">
            <label className="check" title="duration, time of day, meeting size, back-to-back — careful with one week of data">
              <input type="checkbox" checked={opts.controls}
                onChange={(e) => set('controls', e.target.checked)} /> context controls
            </label>
            <label className="check" style={{ flex: 1 }}>
              <select value={opts.hrSource} style={{ marginTop: 0 }}
                onChange={(e) => set('hrSource', e.target.value)}>
                <option value="whoop">whoop only</option>
                <option value="any">any HR source</option>
              </select>
            </label>
          </div>
          <div className="opt-row">
            <label className="check" title="keep parsed heart-rate data in this browser's IndexedDB so big zips parse once; nothing leaves the device">
              <input type="checkbox" checked={opts.remember}
                onChange={(e) => set('remember', e.target.checked)} /> remember parsed data on this device
            </label>
            {cached > 0 && (
              <button className="clear-btn" style={{ marginTop: 0 }}
                onClick={() => cacheClear().then(() => setCached(0))}>
                ✕ clear stored data
              </button>
            )}
          </div>
        </div>
      </section>

      <FitbitPanel connected={fitbitOn} setConnected={setFitbitOn}
        onFetch={fetchFitbit} />

      {!hrFile && !calFile && !busy && (
        <div className="hero">
          <p>
            Drop your <b>WHOOP heart-rate data</b> and a <b>calendar export</b> above.
            Every meeting is scored against a ±{opts.baseline}-minute local baseline, then a
            ridge regression over attendees works out who <i>actually</i> moves your heart rate
            — with jackknife error bars, and walking meetings filtered out of the verdict.
          </p>
          <p>
            Everything — unzipping, parsing, regression — runs in your browser.
            No upload, no server, no LLM. It even works offline.
          </p>
          <button className="demo-btn" onClick={loadDemo}>▶ load the demo week</button>
        </div>
      )}

      {busy && <Spinner text={busy} progress={progress} />}
      {error && <div className="error">⚠ {error}</div>}

      {results && !busy && (
        <Results results={results} tz={opts.tz} controls={opts.controls}
          selected={selected} setSelected={setSelected} />
      )}

      <footer>
        a week of confounded observational heart-rate data is not a personality
        assessment — keep names masked, treat it as a conversation piece.
        · <a href="https://github.com/edmoreno/whoop_analyzer">source</a>
      </footer>
    </div>
  );
}

function FitbitPanel({ connected, setConnected, onFetch }) {
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState(fitbit.getClientId());
  const [days, setDays] = useState(7);
  return (
    <section className="fitbit">
      <button className="fitbit-toggle" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} fetch from Fitbit instead (optional)
        {connected && <span className="fitbit-ok"> · connected</span>}
      </button>
      {open && (
        <div className="fitbit-body">
          <p className="fitbit-note">
            The only network feature in this app, and it talks exclusively to
            fitbit.com to pull <i>your</i> 1-min heart rate + steps into the
            page; the token stays in this browser. Setup: dev.fitbit.com →
            register an app, type <b>Personal</b>, redirect URL =
            <code> {window.location.origin + window.location.pathname}</code>
          </p>
          {!connected ? (
            <div className="fitbit-row">
              <input placeholder="Fitbit client id" value={clientId}
                onChange={(e) => setClientId(e.target.value)} />
              <button disabled={!clientId.trim()}
                onClick={() => fitbit.beginAuth(clientId.trim())}>
                connect →
              </button>
            </div>
          ) : (
            <div className="fitbit-row">
              <label>last
                <input type="number" min="2" max="30" value={days}
                  onChange={(e) => setDays(Number(e.target.value) || 7)} />
                days
              </label>
              <button onClick={() => onFetch(days)}>⬇ fetch HR + steps</button>
              <button className="ghost"
                onClick={() => { fitbit.disconnect(); setConnected(false); }}>
                disconnect
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function Results({ results, tz, controls, selected, setSelected }) {
  const {
    days, daily, scored, persons, skipped, lam, redactMap, warnings,
    excludedCount, totalPts, attendees, notes,
  } = results;
  const dread = scored.filter((s) => s.pre !== null && s.pre > 1);
  const worstDread = dread.length
    ? dread.reduce((a, b) => (a.pre > b.pre ? a : b)) : null;
  return (
    <>
      <section className="summary-line">
        <span><b>{totalPts.toLocaleString()}</b> HR points</span>
        <span><b>{scored.length}</b> meetings scored{skipped ? ` (${skipped} skipped)` : ''}</span>
        <span><b>{attendees}</b> attendees</span>
        {excludedCount > 0 && (
          <span title="walking / workout minutes excluded from scores and baselines">
            <b>{excludedCount.toLocaleString()}</b> active min filtered
          </span>
        )}
        <span>ridge λ = <b>{lam}</b>{controls ? ' + controls' : ''}</span>
        {notes.map((n, i) => <span className="note" key={i}>{n}</span>)}
      </section>

      <DayStrip days={days} daily={daily} />

      <section className="card block">
        <div className="card-title">meeting stress
          <span className="sub">mean HR over the surrounding baseline</span>
        </div>
        <MeetingTable scored={scored} tz={tz} fmtLocal={fmtLocal} selected={selected} />
        {worstDread && (
          <div className="dread-note">
            most dreaded: <b>{worstDread.meeting.title}</b>
            <span className="dread-val"> +{worstDread.pre.toFixed(1)} bpm</span> before it even starts
          </div>
        )}
      </section>

      <section className="card block">
        <div className="card-title">the leaderboard
          <span className="sub">ridge marginal effect (bpm) ± jackknife 95% interval — click a row to trace their meetings</span>
        </div>
        <PersonBoard persons={persons} selected={selected} setSelected={setSelected} />
        {warnings.map((w, i) => <div className="warn" key={i}>⚠ {w}</div>)}
      </section>

      <section className="downloads">
        <button onClick={() => downloadCsv(meetingCsv(scored, tz), 'meeting_scores.csv')}>
          ⬇ meeting_scores.csv
        </button>
        <button onClick={() => downloadCsv(personCsv(persons), 'person_scores.csv')}>
          ⬇ person_scores.csv
        </button>
        {redactMap && (
          <button onClick={() => downloadCsv(JSON.stringify(redactMap, null, 2), 'redaction_map.json')}>
            ⬇ redaction_map.json <span className="keep">keep private</span>
          </button>
        )}
      </section>
    </>
  );
}

const csvEsc = (v) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function meetingCsv(scored, tz) {
  const head = 'date,start,end,title,minutes,coverage,baseline_bpm,baseline_sd,'
    + 'mean_bpm,dbpm,z,elev_pct,active_pct,modeled,pre_dbpm,linger_min,'
    + 'organizer,size,b2b,attendees';
  const rows = scored.map((s) => {
    const st = fmtLocal(s.meeting.start, tz), en = fmtLocal(s.meeting.end, tz);
    return [st.slice(0, 10), st.slice(11), en.slice(11), csvEsc(s.meeting.title),
      s.minutes, s.coverage.toFixed(2), s.base.toFixed(1), s.baseSd.toFixed(1),
      s.mean.toFixed(1), s.dbpm.toFixed(2), s.z.toFixed(2), (s.elev * 100).toFixed(0),
      (s.active * 100).toFixed(0), s.modeled ? 1 : 0,
      s.pre === null ? '' : s.pre.toFixed(2),
      s.linger === null ? '' : s.linger.toFixed(0),
      s.meeting.organizer || '', s.meeting.attendees.length, s.meeting.b2b ? 1 : 0,
      csvEsc(s.meeting.attendees.join('; '))].join(',');
  });
  return [head, ...rows].join('\n');
}

function personCsv(persons) {
  const head = 'attendee,n_meetings,naive_dbpm,ridge_dbpm,ridge_ci,reliability,label';
  return [head, ...persons.map((p) =>
    [csvEsc(p.attendee), p.n, p.naive.toFixed(2), p.ridge.toFixed(2),
      Number.isFinite(p.ci) ? p.ci.toFixed(2) : '', p.rel, p.label].join(','),
  )].join('\n');
}

function downloadCsv(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

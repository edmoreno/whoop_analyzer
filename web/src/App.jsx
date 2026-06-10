import React, { useEffect, useMemo, useRef, useState } from 'react';
import { binMinutes, scoreMeetings, personTable, daySummary, redact } from './analysis.js';
import { loadHeartRate, loadCalendar } from './parsers.js';
import { browserZone, zoneList, dayKey, fmtLocal } from './tz.js';
import { FileCard, DayStrip, MeetingTable, PersonBoard, Spinner } from './components.jsx';

const DEFAULTS = {
  tz: browserZone(), me: '', lam: '1.0', autoLam: false,
  baseline: 90, minCoverage: 0.5, redact: false, hrSource: 'whoop',
};

export default function App() {
  const [hrFile, setHrFile] = useState(null);
  const [calFile, setCalFile] = useState(null);
  const [opts, setOpts] = useState(DEFAULTS);
  const [busy, setBusy] = useState(null);      // status text while parsing
  const [progress, setProgress] = useState(0); // 0..1 for big zips
  const [error, setError] = useState(null);
  const [results, setResults] = useState(null);
  const [selected, setSelected] = useState(null); // highlighted person
  const hrCache = useRef({ key: null, samples: null, notes: [] });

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
        let { samples, notes } = hrCache.current.key === hrKey
          ? hrCache.current
          : await loadHeartRate(hrFile, opts.tz, opts.hrSource,
              (p) => !cancelled && setProgress(p));
        if (cancelled) return;
        hrCache.current = { key: hrKey, samples, notes };

        setBusy('reading calendar…');
        const minutes = binMinutes(samples);
        if (!minutes.size) throw new Error('no usable heart-rate samples');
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
          minutes, meetings, Number(opts.baseline) || 90, opts.minCoverage);
        if (scored.length < 3) {
          throw new Error(`only ${scored.length} scoreable meeting(s) — not enough to fit anything (is the strap data covering your meetings?)`);
        }
        const { rows: persons, lam } = personTable(scored, opts.autoLam ? 'auto' : Number(opts.lam) || 1.0);
        const days = daySummary(minutes, (m) => dayKey(m, opts.tz));
        if (cancelled) return;
        setResults({
          days, scored, persons, skipped, lam, redactMap,
          totalPts: minutes.size,
          attendees: new Set(scored.flatMap((s) => s.meeting.attendees)).size,
          notes: [...notes, ...cal.notes],
        });
        setSelected(null);
      } catch (e) {
        if (!cancelled) { setResults(null); setError(e.message || String(e)); }
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => { cancelled = true; };
  }, [hrFile, calFile, opts]);

  const loadDemo = async () => {
    setError(null);
    setBusy('loading demo…');
    try {
      const [hr, cal] = await Promise.all([
        fetch('demo/hr.csv').then((r) => r.blob()),
        fetch('demo/calendar_events.json').then((r) => r.blob()),
      ]);
      setOpts((o) => ({ ...o, tz: 'UTC', me: '' }));
      setHrFile(new File([hr], 'hr.csv'));
      setCalFile(new File([cal], 'calendar_events.json'));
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
          kind="hr" file={hrFile} onFile={setHrFile}
          title="heart rate"
          hint="WHOOP hr.csv · Apple Health export.zip · any time+bpm CSV/JSON"
          accept=".csv,.json,.xml,.zip"
        />
        <FileCard
          kind="cal" file={calFile} onFile={setCalFile}
          title="calendar"
          hint="Google Calendar export .zip · .ics · events .json/.csv"
          accept=".ics,.ical,.json,.csv,.zip"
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
          <label>Apple Health source
            <select value={opts.hrSource} onChange={(e) => set('hrSource', e.target.value)}>
              <option value="whoop">whoop only</option>
              <option value="any">any source</option>
            </select>
          </label>
        </div>
      </section>

      {!hrFile && !calFile && !busy && (
        <div className="hero">
          <p>
            Drop your <b>WHOOP heart-rate data</b> and a <b>calendar export</b> above.
            Every meeting is scored against a ±{opts.baseline}-minute local baseline, then a
            ridge regression over attendees works out who <i>actually</i> moves your heart rate.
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
        <Results results={results} tz={opts.tz} selected={selected} setSelected={setSelected} />
      )}

      <footer>
        a week of confounded observational heart-rate data is not a personality
        assessment — keep names masked, treat it as a conversation piece.
        · <a href="https://github.com/edmoreno/whoop_analyzer">source</a>
      </footer>
    </div>
  );
}

function Results({ results, tz, selected, setSelected }) {
  const { days, scored, persons, skipped, lam, redactMap, totalPts, attendees, notes } = results;
  return (
    <>
      <section className="summary-line">
        <span><b>{totalPts.toLocaleString()}</b> HR points</span>
        <span><b>{scored.length}</b> meetings scored{skipped ? ` (${skipped} skipped)` : ''}</span>
        <span><b>{attendees}</b> attendees</span>
        <span>ridge λ = <b>{lam}</b></span>
        {notes.map((n, i) => <span className="note" key={i}>{n}</span>)}
      </section>

      <DayStrip days={days} />

      <section className="card block">
        <div className="card-title">meeting stress
          <span className="sub">mean HR over the surrounding baseline</span>
        </div>
        <MeetingTable scored={scored} tz={tz} fmtLocal={fmtLocal} selected={selected} />
      </section>

      <section className="card block">
        <div className="card-title">the leaderboard
          <span className="sub">ranked by ridge marginal effect (bpm) — click a row to trace their meetings</span>
        </div>
        <PersonBoard persons={persons} selected={selected} setSelected={setSelected} />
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
  const head = 'date,start,end,title,minutes,coverage,baseline_bpm,baseline_sd,mean_bpm,dbpm,z,elev_pct,attendees';
  const rows = scored.map((s) => {
    const st = fmtLocal(s.meeting.start, tz), en = fmtLocal(s.meeting.end, tz);
    return [st.slice(0, 10), st.slice(11), en.slice(11), csvEsc(s.meeting.title),
      s.minutes, s.coverage.toFixed(2), s.base.toFixed(1), s.baseSd.toFixed(1),
      s.mean.toFixed(1), s.dbpm.toFixed(2), s.z.toFixed(2), (s.elev * 100).toFixed(0),
      csvEsc(s.meeting.attendees.join('; '))].join(',');
  });
  return [head, ...rows].join('\n');
}

function personCsv(persons) {
  const head = 'attendee,n_meetings,naive_dbpm,ridge_dbpm,reliability,label';
  return [head, ...persons.map((p) =>
    [csvEsc(p.attendee), p.n, p.naive.toFixed(2), p.ridge.toFixed(2), p.rel, p.label].join(','),
  )].join('\n');
}

function downloadCsv(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  URL.revokeObjectURL(url);
}

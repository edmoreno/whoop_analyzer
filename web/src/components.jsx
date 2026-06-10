import React, { useRef, useState } from 'react';

// same palette as the terminal version
const RED = [224, 108, 92];
const GREEN = [152, 195, 121];
const PANEL = [31, 35, 43];

function heat(value, vmax, alpha = 1) {
  if (!vmax) return 'transparent';
  const t = Math.min(1, Math.abs(value) / vmax);
  const c = value >= 0 ? RED : GREEN;
  const k = (0.25 + 0.75 * t) * alpha;
  const rgb = PANEL.map((bg, i) => Math.round(bg + (c[i] - bg) * k));
  return `rgb(${rgb.join(',')})`;
}

const solid = (value) => (value >= 0 ? `rgb(${RED.join(',')})` : `rgb(${GREEN.join(',')})`);

export function Spinner({ text, progress }) {
  return (
    <div className="spinner">
      <div className="dot-pulse" />
      <span>{text}</span>
      {progress > 0 && progress < 1 && (
        <div className="bar-wrap"><div className="bar" style={{ width: `${progress * 100}%` }} /></div>
      )}
    </div>
  );
}

export function FileCard({ kind, file, onFile, title, hint, accept }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  return (
    <div
      className={`card drop ${over ? 'over' : ''} ${file ? 'loaded' : ''}`}
      onClick={() => input.current.click()}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]);
      }}
    >
      <input ref={input} type="file" accept={accept} hidden
        onChange={(e) => e.target.files[0] && onFile(e.target.files[0])} />
      <div className="card-title">{kind === 'hr' ? '❤️' : '📅'} {title}</div>
      {file ? (
        <div className="file-loaded">
          <span className="fname">{file.name}</span>
          <span className="fsize">{(file.size / 1024).toFixed(0)} KB</span>
        </div>
      ) : (
        <div className="drop-hint">drop a file or click<br /><span>{hint}</span></div>
      )}
    </div>
  );
}

export function DayStrip({ days }) {
  return (
    <section className="daystrip">
      {days.map((d) => (
        <div key={d.day} className={`day ${d.partial ? 'partial' : ''}`}
          title={`${d.pts.toLocaleString()} HR points${d.partial ? ' — partial wear' : ''}`}>
          <div className="day-name">{d.day.slice(0, 3)}</div>
          <div className="day-date">{d.day.slice(9)}</div>
          <div className="day-fill"><div style={{ height: `${Math.min(100, (d.pts / 1440) * 100)}%` }} /></div>
          <div className="day-pts">{d.pts.toLocaleString()}</div>
          {d.partial && <div className="day-flag">partial</div>}
        </div>
      ))}
    </section>
  );
}

export function MeetingTable({ scored, tz, fmtLocal, selected }) {
  const [open, setOpen] = useState(null);
  const vmax = Math.max(...scored.map((s) => Math.abs(s.dbpm)), 0.1);
  return (
    <div className="mtable">
      <div className="mrow mhead">
        <span className="num">dbpm</span><span className="num">z</span>
        <span className="num">elev</span><span>meeting</span><span>attendees</span>
      </div>
      {scored.map((s, i) => {
        const dimmed = selected && !s.meeting.attendees.includes(selected);
        return (
          <div key={i}>
            <div
              className={`mrow ${dimmed ? 'dimmed' : ''} ${open === i ? 'open' : ''}`}
              onClick={() => setOpen(open === i ? null : i)}
            >
              <span className="num strong" style={{ color: solid(s.dbpm) }}>
                {s.dbpm >= 0 ? '+' : ''}{s.dbpm.toFixed(1)}
              </span>
              <span className="num">{s.z.toFixed(2)}</span>
              <span className="num">{Math.round(s.elev * 100)}%</span>
              <span className="mtitle">
                <span className="mbar" style={{
                  width: `${(Math.abs(s.dbpm) / vmax) * 100}%`,
                  background: heat(s.dbpm, vmax),
                }} />
                <span className="mtext">{s.meeting.title}</span>
              </span>
              <span className="chips">
                {s.meeting.attendees.map((a) => (
                  <span key={a} className={`chip ${a === selected ? 'hot' : ''}`}>{a}</span>
                ))}
              </span>
            </div>
            {open === i && (
              <div className="mdetail">
                {fmtLocal(s.meeting.start, tz)} → {fmtLocal(s.meeting.end, tz).slice(11)}
                {' · '}{s.minutes} min · coverage {(s.coverage * 100).toFixed(0)}%
                {' · '}baseline {s.base.toFixed(1)} ± {s.baseSd.toFixed(1)} bpm
                {' · '}meeting mean {s.mean.toFixed(1)} bpm
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const LABEL_CLASS = {
  'prime suspect': 'lbl-suspect',
  'mild stressor': 'lbl-stressor',
  'slightly raises HR': 'lbl-slight',
  neutral: 'lbl-neutral',
  calming: 'lbl-calming',
  'thin data': 'lbl-thin',
};

export function PersonBoard({ persons, selected, setSelected }) {
  const emax = Math.max(...persons.map((p) => Math.abs(p.ridge)), 1.0);
  return (
    <div className="pboard">
      <div className="prow phead">
        <span /><span>attendee</span><span className="num">n</span>
        <span className="num">naive</span><span className="num">ridge</span>
        <span className="axis"><i>calming</i><i>stress</i></span><span>verdict</span>
      </div>
      {persons.map((p, i) => (
        <div key={p.attendee}
          className={`prow ${selected === p.attendee ? 'selected' : ''}`}
          onClick={() => setSelected(selected === p.attendee ? null : p.attendee)}
        >
          <span className="rank">{i + 1}</span>
          <span className="pname">{p.attendee}</span>
          <span className="num">{p.n}</span>
          <span className="num naive" title="mean dbpm of their meetings minus everyone else's — confounded!">
            {p.naive.toFixed(2)}
          </span>
          <span className="num strong" style={{ color: solid(p.ridge) }}>{p.ridge.toFixed(2)}</span>
          <span className="diverge">
            <span className="half left">
              {p.ridge < 0 && <span className="dbar" style={{
                width: `${(Math.abs(p.ridge) / emax) * 100}%`, background: solid(p.ridge),
              }} />}
            </span>
            <span className="zero" />
            <span className="half">
              {p.ridge >= 0 && <span className="dbar" style={{
                width: `${(Math.abs(p.ridge) / emax) * 100}%`, background: solid(p.ridge),
              }} />}
            </span>
          </span>
          <span className={`label ${LABEL_CLASS[p.label] || ''}`}>{p.label}</span>
        </div>
      ))}
    </div>
  );
}

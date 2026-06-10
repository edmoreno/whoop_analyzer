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

const KIND_ICON = { hr: '❤️', cal: '📅', ctx: '🚶' };

export function FileCard({ kind, file, files, multiple, onFiles, onClear, title, hint, accept }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const loaded = multiple ? files && files.length > 0 : Boolean(file);
  return (
    <div
      className={`card drop ${over ? 'over' : ''} ${loaded ? 'loaded' : ''}`}
      onClick={() => input.current.click()}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const fs = [...e.dataTransfer.files];
        if (fs.length) onFiles(multiple ? fs : fs.slice(0, 1));
      }}
    >
      <input ref={input} type="file" accept={accept} hidden multiple={multiple}
        onChange={(e) => {
          const fs = [...e.target.files];
          if (fs.length) onFiles(multiple ? fs : fs.slice(0, 1));
          e.target.value = '';
        }} />
      <div className="card-title">{KIND_ICON[kind]} {title}</div>
      {loaded ? (
        <div className="file-loaded">
          {(multiple ? files : [file]).map((f) => (
            <div key={f.name + f.size}>
              <span className="fname">{f.name}</span>
              <span className="fsize">{(f.size / 1024).toFixed(0)} KB</span>
            </div>
          ))}
          {multiple && (
            <button className="clear-btn"
              onClick={(e) => { e.stopPropagation(); onClear(); }}>
              ✕ clear
            </button>
          )}
        </div>
      ) : (
        <div className="drop-hint">drop {multiple ? 'files' : 'a file'} or click<br /><span>{hint}</span></div>
      )}
    </div>
  );
}

function recoveryColor(pct) {
  return pct >= 67 ? `rgb(${GREEN.join(',')})`
    : pct >= 34 ? '#e5c07b' : `rgb(${RED.join(',')})`;
}

export function DayStrip({ days, daily }) {
  return (
    <section className="daystrip">
      {days.map((d) => {
        const rec = daily && daily.get(d.day.slice(4))?.recovery;
        return (
          <div key={d.day} className={`day ${d.partial ? 'partial' : ''}`}
            title={`${d.pts.toLocaleString()} HR points${d.partial ? ' — partial wear' : ''}`
              + (rec !== undefined ? ` — recovery ${rec}%` : '')}>
            <div className="day-name">{d.day.slice(0, 3)}</div>
            <div className="day-date">{d.day.slice(9)}</div>
            <div className="day-fill"><div style={{ height: `${Math.min(100, (d.pts / 1440) * 100)}%` }} /></div>
            <div className="day-pts">{d.pts.toLocaleString()}</div>
            {rec !== undefined && (
              <div className="day-rec" style={{ color: recoveryColor(rec) }}>
                ● {Math.round(rec)}%
              </div>
            )}
            {d.partial && <div className="day-flag">partial</div>}
          </div>
        );
      })}
    </section>
  );
}

export function MeetingTable({ scored, tz, fmtLocal, selected }) {
  const [open, setOpen] = useState(null);
  const vmax = Math.max(...scored.map((s) => Math.abs(s.dbpm)), 0.1);
  const hasMotion = scored.some((s) => s.active > 0);
  return (
    <div className="mtable">
      <div className={`mrow mhead ${hasMotion ? 'with-act' : ''}`}>
        <span className="num">dbpm</span><span className="num">z</span>
        <span className="num">elev</span>
        {hasMotion && <span className="num">act</span>}
        <span>meeting</span><span>attendees</span>
      </div>
      {scored.map((s, i) => {
        const dimmed = selected && !s.meeting.attendees.includes(selected);
        return (
          <div key={i}>
            <div
              className={`mrow ${hasMotion ? 'with-act' : ''} ${dimmed ? 'dimmed' : ''} ${s.modeled ? '' : 'unmodeled'} ${open === i ? 'open' : ''}`}
              onClick={() => setOpen(open === i ? null : i)}
            >
              <span className="num strong" style={{ color: solid(s.dbpm) }}>
                {s.dbpm >= 0 ? '+' : ''}{s.dbpm.toFixed(1)}
              </span>
              <span className="num">{s.z.toFixed(2)}</span>
              <span className="num">{Math.round(s.elev * 100)}%</span>
              {hasMotion && (
                <span className={`num ${s.active > 0 ? 'act-hot' : 'act-dim'}`}>
                  {Math.round(s.active * 100)}%
                </span>
              )}
              <span className="mtitle">
                <span className="mbar" style={{
                  width: `${(Math.abs(s.dbpm) / vmax) * 100}%`,
                  background: heat(s.dbpm, vmax),
                }} />
                <span className="mtext">
                  {!s.modeled && <span className="walk-badge" title="mostly walking/workout — shown, but kept out of the attendee model">🚶 </span>}
                  {s.meeting.title}
                </span>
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
                {s.active > 0 && <> · <b>{Math.round(s.active * 100)}% active</b>{s.modeled ? ' (filtered out of the score)' : ' — excluded from the model'}</>}
                {s.pre !== null && <> · dread {s.pre >= 0 ? '+' : ''}{s.pre.toFixed(1)} bpm</>}
                {s.linger !== null && s.linger > 0 && <> · lingered {s.linger.toFixed(0)} min after</>}
                {s.meeting.organizer && <> · organized by {s.meeting.organizer}</>}
                {s.meeting.b2b && <> · back-to-back</>}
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
  const emax = Math.max(
    ...persons.map((p) => Math.abs(p.ridge) + (Number.isFinite(p.ci) ? p.ci : 0)),
    1.0);
  const pct = (v) => Math.max(0, Math.min(100, 50 + (50 * v) / emax));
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
          <span className="num strong" style={{ color: solid(p.ridge) }}
            title={Number.isFinite(p.ci) ? `±${p.ci.toFixed(1)} bpm (jackknife 95%)` : 'interval unavailable'}>
            {p.ridge.toFixed(2)}
            {Number.isFinite(p.ci) && <span className="ci-txt"> ±{p.ci.toFixed(1)}</span>}
          </span>
          <span className="track">
            <span className="zero" />
            {Number.isFinite(p.ci) && (
              <span className="whisker" style={{
                left: `${pct(p.ridge - p.ci)}%`,
                width: `${pct(p.ridge + p.ci) - pct(p.ridge - p.ci)}%`,
              }} />
            )}
            <span className="dbar" style={{
              left: `${Math.min(50, pct(p.ridge))}%`,
              width: `${Math.abs(pct(p.ridge) - 50)}%`,
              background: solid(p.ridge),
            }} />
          </span>
          <span className={`label ${LABEL_CLASS[p.label] || ''}`}>{p.label}</span>
        </div>
      ))}
    </div>
  );
}

// A call's board, looked back at beside its conversation (the call report's page): the board shows
// what it showed when the line being read was over. Scrolling the conversation, or tapping a line,
// moves the board with it; 「回放」 goes through the lines by itself. The record is the one the
// service kept when the call ended (board-history.mjs), read with the report's own permission.
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Board} from './board.jsx';
import {boardAt, pageTurns, turnFrames} from '../board-replay.mjs';
import {spokenProgress} from '../board-scene.mjs';

// Where in the conversation's box a line counts as the one being read (a share of its height from the top).
const READING_LINE = .38;
// How long 「回放」 stays on a line: about as long as it takes to read, within bounds.
const dwell = text => Math.min(6000, Math.max(1600, Array.from(String(text ?? '')).length * 85));

// The thing on the page V was on about at the end of a line of V's (the mark the live page had then).
function focusOf(scene, turn) {
  if (turn?.role !== 'assistant' || !scene) return '';
  try { return spokenProgress(scene, turn.text, Array.from(turn.text).length).focus ?? ''; } catch { return ''; }
}

export function ReportReplay({report, record, loadPhoto, children}) {
  const turns = report.turns;
  const ended = report.endedAt ?? Infinity;
  const frames = useMemo(() => turnFrames(record, turns, ended), [record, turns, ended]);
  const marks = useMemo(() => pageTurns(record, turns, ended), [record, turns, ended]);
  const first = frames.findIndex(frame => frame >= 0);
  const [reading, setReading] = useState(Math.max(0, first));
  const [playing, setPlaying] = useState(false);
  const talk = useRef(null), quietUntil = useRef(0), frameAsked = useRef(0);
  const frame = frames[reading] ?? -1;
  const shown = useMemo(() => {
    if (frame < 0) return null;
    const value = boardAt(record, record.frames[frame].at);
    if (!value) return null;
    const focus = focusOf(value.scene, turns[reading]);
    return focus ? {...value, scene: {...value.scene, focus}, canvas: {...value.canvas, zones: value.canvas.zones.map(zone => zone.serial === value.scene.serial ? {...zone, focus} : zone)}} : value;
  }, [record, frame, reading, turns]);
  const works = useMemo(() => ({assets: new Map((record.assets ?? []).map(asset => [asset.id, asset]))}), [record]);

  // The line at the reading line of the conversation's box.
  const follow = () => {
    if (Date.now() < quietUntil.current) return;
    cancelAnimationFrame(frameAsked.current);
    frameAsked.current = requestAnimationFrame(() => {
      const box = talk.current;
      if (!box) return;
      const line = box.getBoundingClientRect().top + box.clientHeight * READING_LINE;
      let index = -1;
      for (const row of box.querySelectorAll('article[data-turn]')) if (row.getBoundingClientRect().top <= line) index = Number(row.dataset.turn);
      if (index >= 0) setReading(index);
      else if (box.scrollTop < 8) setReading(Math.max(0, first));
    });
  };
  useEffect(() => () => cancelAnimationFrame(frameAsked.current), []);
  const show = (index, behavior = 'smooth') => {
    const row = talk.current?.querySelector(`article[data-turn="${index}"]`);
    if (!row) return;
    quietUntil.current = Date.now() + 900;
    setReading(index);
    const box = talk.current;
    box.scrollTo?.({top: box.scrollTop + row.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight * READING_LINE + 12, behavior});
  };
  // 「回放」: from the line being read (or the first the board shows anything for) to the end.
  useEffect(() => {
    if (!playing) return;
    if (reading >= turns.length - 1) { setPlaying(false); return; }
    const timer = setTimeout(() => show(reading + 1), dwell(turns[reading]?.text));
    return () => clearTimeout(timer);
  }, [playing, reading, turns]);
  const play = () => {
    if (playing) { setPlaying(false); return; }
    if (reading >= turns.length - 1 || reading < first) show(Math.max(0, first), 'auto');
    setPlaying(true);
  };
  const stop = () => { if (playing) setPlaying(false); };

  return <div className="report-replay">
    <div className="report-replay-board">
      {shown ? <Board scene={shown.scene} canvas={shown.canvas} loadPhoto={loadPhoto} works={works} onClose={() => {}} />
        : <p className="report-replay-empty">{reading < first ? '这时画板上还没有内容' : '这段没有画板'}</p>}
      {first >= 0 && <button type="button" className="report-replay-play" aria-pressed={playing} onClick={play}>{playing ? '暂停' : '回放'}</button>}
    </div>
    <div className="report-replay-talk" ref={talk} onScroll={follow} onWheel={stop} onTouchStart={stop}>
      {children}
      <h3 className="report-transcript-heading">完整对话</h3>
      <div className="report-transcript">
        {turns.map((row, index) => <React.Fragment key={row.id}>
          {marks[index] && <span className="report-replay-mark">画板 · {marks[index]}</span>}
          <article data-role={row.role} data-turn={index} data-reading={index === reading || undefined} onClick={() => { stop(); show(index); }}>
            <span>{row.role === 'user' ? '你' : 'V'}{row.interrupted ? ' · 被打断' : ''}</span><p>{row.text}</p>
          </article>
        </React.Fragment>)}
        {!turns.length && <p className="session-muted">这通电话没有留下对话。</p>}
      </div>
    </div>
  </div>;
}

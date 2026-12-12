// Looking back at a call's board beside its conversation (the call report's page). Pure: shared by
// the page (ui/board-replay.jsx) and the service. The record is the one board-history.mjs keeps.
import {zoneId} from './board-scene.mjs';

/**
 * The board at time `at` of a kept record: {scene, canvas, frame} as the board component takes
 * them, or null before anything was drawn. `at` is milliseconds since the epoch, as a report's turns have it.
 */
export function boardAt(record, at) {
  const frames = Array.isArray(record?.frames) ? record.frames : [];
  let index = -1;
  for (let i = 0; i < frames.length && frames[i].at <= at; i += 1) index = i;
  if (index < 0) return null;
  const frame = frames[index], zones = frame.zones.map(id => record.pages?.[id]).filter(page => page && Array.isArray(page.blocks))
    .map(page => ({...page, rev: index + 1, focus: '', pending: null}));
  const scene = zones.find(page => zoneId(page) === frame.active) ?? zones.at(-1);
  return scene ? {scene, canvas: {zones, active: zoneId(scene)}, frame: index} : null;
}

/**
 * For each line of the conversation, the frame to show while it is read: the board as it stood when
 * the line was over, that is when the next one began (a line of V's carries the time it began, and
 * the board is drawn while it is said). -1: nothing was on the board yet.
 */
export function turnFrames(record, turns, endedAt = Infinity) {
  const frames = Array.isArray(record?.frames) ? record.frames : [];
  return (turns ?? []).map((turn, index) => {
    const until = (turns[index + 1]?.at ?? endedAt ?? Infinity) - 1;
    let found = -1;
    for (let i = 0; i < frames.length && frames[i].at <= until; i += 1) found = i;
    return found;
  });
}

/** Where the board moves to another page (or first shows anything) along the conversation: {index: page title}. */
export function pageTurns(record, turns, endedAt) {
  const at = turnFrames(record, turns, endedAt), marks = {};
  let shown = '';
  at.forEach((frame, index) => {
    if (frame < 0) return;
    const {active, zones} = record.frames[frame];
    const page = zones.map(id => record.pages[id]).find(item => item && zoneId(item) === active);
    const key = active + ':' + (page?.title ?? '');
    if (key !== shown) { shown = key; marks[index] = page?.title || '画板'; }
  });
  return marks;
}

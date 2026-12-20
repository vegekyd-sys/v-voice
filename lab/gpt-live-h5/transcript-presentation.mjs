import {transcriptEvent} from './events.mjs';

// The ASR offsets are UTF-16 offsets into exactly one complete transcript.
export function validRoomSpans(spans,text) {
  return Array.isArray(spans) && spans.length>1 && spans.at(-1)?.end===text.length &&
    spans.every((s,i)=>Number.isInteger(s.end) && s.end>(spans[i-1]?.end??0) &&
      (s.person==null || Number.isInteger(s.person) && s.person>=1 && s.person<=10));
}

// Completion is a state, not chronology. Keep overlapping speech and late
// finals in their original positions in UI, Reaction input and display receipts.
export function orderedTranscriptRows(snapshot) {
  const rows = [...(snapshot?.history ?? []), ...(snapshot?.current ?? [])];
  return rows.every(row => Number.isFinite(row.at)) ? rows.sort((a, b) => a.at - b.at) : rows;
}

export function formatTranscriptTime(at) {
  if (!Number.isFinite(at) || at < 0) return '';
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * One row per native turn, or source ASR utterance in speaker-gated calls.
 * Provider caption item IDs identify fragments,
 * not conversational turns. Text stays unchanged here; the view renders safe Markdown DOM.
 * This state lives in the page; it performs no persistence or network actions.
 */
export function createTranscriptPresentation() {
  let sequence = 0, room = false;
  const rows = [], nativeTurns = new Map(), openByRole = new Map(), fragments = new Map(), seenEvents = new Set(), speakers = new Map();
  // Judgements that arrived before their line (keyed by the service's turn ID only:
  // a text-only match could later catch an unrelated identical "好的").
  const pendingNotForV = [];
  const sameWords = (a, b) => typeof a === 'string' && typeof b === 'string' && a.replace(/\s+/gu, '') === b.replace(/\s+/gu, '') && a.trim() !== '';
  const view = row => ({
    key: row.key, role: row.role, speaker: row.sourceSpeakerId ? speakerLabel(row.sourceSpeakerId) : row.document ? 'V · 完整方案' : row.role === 'user' ? (row.unassigned ? '未区分' : '你') : 'V',
    ...(row.sourceSpeakerId?{speakerId:row.sourceSpeakerId,speakerTone:row.sourceSpeakerId.startsWith('room:') ? (Number(row.sourceSpeakerId.slice(5))-1)%5 : [...speakers.keys()].indexOf(row.sourceSpeakerId)%5,listenOnly:row.listenOnly===true}:{}),
    text: row.text, document: row.document === true, ...(row.document?{callId:row.callId}:{}), at: row.at, time: formatTranscriptTime(row.at), complete: row.complete,
    ...(row.listenOnly && !row.sourceSpeakerId ? {listenOnly:true} : {}),
    ...(row.notForV?{notForV:true}:{}),...(row.spoken?{spoken:true}:{}),
  });
  const speakerLabel = id => {
    const person=speakers.get(id);if(!person)return '说话人';
    return person.name ? `${person.certainty==='suggested'?'可能是 ':''}${person.name} · ${person.label}` : person.label;
  };
  // A single response can address several ASR spans. The underlying
  // turn stays intact so late decisions update all and only its bubbles.
  function bubbles(row) {
    if (row.mixed) return [{...view({...row,sourceSpeakerId:null}),speaker:'多人 · 未分句'}];
    if (!row.spans || row.spans.at(-1)?.end!==row.text.length) return [view(row)];
    let from=0;
    return row.spans.map(({end,person},i)=>{
      const text=row.text.slice(from,end);
      from=end;
      return view({...row,key:row.key+'-'+i,text,sourceSpeakerId:person?'room:'+person:null});
    });
  }
  const snapshot = () => ({
    history: rows.filter(row => row.complete && row.text.trim()).flatMap(bubbles),
    current: rows.filter(row => !row.complete && row.text.trim()).map(view),
  });
  const turnKey = (role, id) => `${role}:${id}`;
  const bind = (row, id) => {
    if (typeof id === 'string' && id) {
      row.nativeId = id;
      nativeTurns.set(turnKey(row.role, id), row);
    }
    return row;
  };
  const newRow = (role, at, id, activate = true) => {
    const row = {key: `turn-${++sequence}`, role, at, text: '', pieces: [], nativeId: null, complete: false};
    rows.push(row);
    if (activate) openByRole.set(role, row);
    return bind(row, id);
  };
  const resolve = (role, at, id, activate = true) => {
    const known = typeof id === 'string' && id ? nativeTurns.get(turnKey(role, id)) : null;
    if (known) return known;
    const open = openByRole.get(role);
    if (open && !open.complete && (!id || open.nativeId === null || open.nativeId === id)) return bind(open, id);
    return newRow(role, at, id, activate);
  };
  return {
    snapshot,
    consume(event, at = Date.now()) {
      if (!Number.isFinite(at) || at < 0) throw new RangeError('Transcript time must be a nonnegative finite timestamp');
      if (!event || typeof event !== 'object') return snapshot();
      // Local speaker identification can finish after V starts answering.
      // Its ID labels exactly one primary row, never another copy of the text.
      if (event.type==='listening.state') {
        const {kind,person,turnId}=event;
        if (kind==='room') room=event.reference!=='off';
        if (person>0 && person<=10 && Number.isInteger(person)) {
          const id='room:'+person;
          if (!speakers.has(id)) speakers.set(id,{id,label:'说话人 '+String.fromCharCode(64+person)});
          if (kind==='room' && event.reference==='matched') speakers.get(id).label='你';
          if (kind==='participant' && turnId) {
            const row=rows.findLast(r=>r.role==='user'&&r.sourceTurnId===turnId);
            if (row) {
              row.sourceSpeakerId=id;
              row.mixed=event.via==='mixed';
              const spans=event.spans;
              if (validRoomSpans(spans,row.text)) {
                for (const s of spans) if(s.person && !speakers.has('room:'+s.person))
                  speakers.set('room:'+s.person,{label:'说话人 '+String.fromCharCode(64+s.person)});
                row.spans=spans;
              }
            }
          }
        }
        if (turnId && (kind==='used' || kind==='waiting' || kind==='turn' && event.reason==='context')) {
          const row=rows.findLast(r=>r.role==='user'&&r.sourceTurnId===turnId);
          if (row && kind==='used') {
            row.used=true;
            row.listenOnly=row.notForV=false;
          } else if (row && !row.used) row.listenOnly=true;
        }
        return snapshot();
      }
      if (['speaker.utterance','speaker.decision'].includes(event.type)) {
        const turn=event.turn;
        if(!turn||typeof turn.text!=='string'||!turn.text.trim()||turn.speakerId===undefined||!Number.isFinite(turn.startMs)||!Number.isFinite(turn.endMs))return snapshot();
        for(const person of event.participants??[])if(person?.id)speakers.set(person.id,{...person});
        const id=String(turn.speakerId).startsWith('speaker:')?String(turn.speakerId):'speaker:'+turn.speakerId;
        if(!speakers.has(id))speakers.set(id,{id,label:'Speaker '+String.fromCharCode(65+speakers.size),name:null});
        // ASR timestamps anchor this exact utterance. Native replay can merge or
        // split captions, so never attach its latest speaker to unrelated rows.
        const key=`speaker-input:${turn.startMs}:${turn.endMs}`;
        const row=nativeTurns.get(turnKey('user',key))??newRow('user',at,key,false);
        row.sourceSpeakerId=id;row.text=turn.text;row.complete=true;
        if(event.type==='speaker.decision')row.listenOnly=!event.shouldRespond;
        return snapshot();
      }
      // The floor judge heard this caller line as side talk, not said to V. Only
      // that judgement marks a line; other ignored input (a timed release, V's
      // own echo) carries no reason and changes nothing. Prefer the service's
      // turn ID; otherwise the latest finished caller line with the same words.
      if (event.type === 'input.speech.ignored') {
        if (event.reason !== 'not-addressed') return snapshot();
        const turnId = typeof event.turnId === 'string' && event.turnId ? event.turnId : null;
        const user = rows.filter(row => row.role === 'user' && row.complete && (!row.sourceSpeakerId || row.sourceSpeakerId.startsWith('room:')));
        const row = (turnId && user.findLast(row => row.sourceTurnId === turnId)) ??
          user.slice(-4).findLast(row => (!turnId || !row.sourceTurnId) && sameWords(row.text, event.text));
        if (row) { if (!row.used) row.notForV = true; }
        else if (turnId && !pendingNotForV.includes(turnId)) { pendingNotForV.push(turnId); if (pendingNotForV.length > 8) pendingNotForV.shift(); }
        return snapshot();
      }
      if (event.type === 'backend.result') {
        if (typeof event.callId !== 'string' || !event.callId || typeof event.text !== 'string' || !event.text.trim()) return snapshot();
        const id = `backend-document:${event.callId}`;
        if (nativeTurns.has(turnKey('assistant', id))) return snapshot();
        const row = newRow('assistant', at, id, false);
        row.text = event.text; row.complete = true; row.document = true; row.callId=event.callId;
        return snapshot();
      }
      if (typeof event.event_id === 'string') {
        if (seenEvents.has(event.event_id)) return snapshot();
        seenEvents.add(event.event_id);
      }
      if (event.type === 'turn.created') {
        if (['user', 'assistant'].includes(event.turn?.role) && typeof event.turn.id === 'string' && event.turn.id)
          resolve(event.turn.role, at, event.turn.id);
        return snapshot();
      }
      if (event.type === 'turn.done') {
        const turn = event.turn;
        if (!['user', 'assistant'].includes(turn?.role) ||
            (!(typeof turn.id === 'string' && turn.id) && typeof turn.transcript !== 'string')) return snapshot();
        // A role/ID terminal is still terminal when no final body is supplied.
        // Keep the received captions, and never displace a newer active row
        // merely because an unseen older terminal arrived late.
        const row = resolve(turn.role, at, turn.id, false);
        if (typeof turn.transcript === 'string') row.text = turn.transcript;
        row.complete = true;
        // What V said aloud of a finished task (the lesson told from it): words, not a second copy of the report.
        if (turn.role === 'assistant' && turn.spoken === true) row.spoken = true;
        if (turn.role === 'user' && typeof turn.sourceTurnId === 'string' && turn.sourceTurnId) {
          row.sourceTurnId = turn.sourceTurnId;
          row.unassigned=room;
          const waiting = pendingNotForV.indexOf(turn.sourceTurnId);
          if (waiting >= 0) { pendingNotForV.splice(waiting, 1); row.notForV = true; }
        }
        if (openByRole.get(turn.role) === row) openByRole.delete(turn.role);
        return snapshot();
      }
      const item = transcriptEvent(event);
      if (!item || event.type === 'turn.delta') return snapshot();
      // A transcript.done finalizes a caption segment, not a native turn.
      const fragmentId = event.item_id ?? event.item?.id;
      const atomic = /\.(added|done)$/u.test(event.type);
      const key = atomic && typeof fragmentId === 'string' ? turnKey(item.role, fragmentId) : null;
      const previous = key ? fragments.get(key) : null;
      if (previous?.row.complete) return snapshot();
      // New fragments without turn_id have no provable turn ownership. Keep
      // their real receive order in the latest role stream; do not infer it
      // from text or silently drop user content. Known fragment IDs and an
      // explicit turn_id remain anchored to their original row.
      const row = resolve(item.role, at, event.turn_id);
      if (row.complete) return snapshot();
      if (previous) {
        previous.row.pieces[previous.index] = item.text;
        previous.row.text = previous.row.pieces.join('');
      } else {
        const index = row.pieces.push(item.text) - 1;
        row.text = row.pieces.join('');
        if (key) fragments.set(key, {row, index});
      }
      return snapshot();
    },
    reset() {
      sequence = 0; room=false; rows.length = 0;
      nativeTurns.clear(); openByRole.clear(); fragments.clear(); seenEvents.clear(); speakers.clear(); pendingNotForV.length = 0;
      return snapshot();
    },
  };
}

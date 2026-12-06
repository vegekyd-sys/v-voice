// Scores Candidate calls of app-media-eval.mjs itineraries for the SeedRealtime duplex A/B (docs/candidates/
// seedrealtime-duplex-path-20261205.md): what stopped V, how fast a stop worked, whether V talked through a side remark,
// whether lessons were cut or said on. Reads the eval's result JSON and the Candidate's own transcript log on V.
// Synthetic calls only; prints counts and times, and V's and the caller's words for reading (test content only).
//
//   node duplex-ab-report.mjs <transcripts dir> <result.json>...
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';

const [dir, ...results] = process.argv.slice(2);
if (!dir || !results.length) throw Error('usage: duplex-ab-report.mjs <transcripts dir> <result.json>...');
const rows = [];
for (const file of (await readdir(dir)).filter(f => f.endsWith('.jsonl')))
  for (const line of (await readFile(join(dir, file), 'utf8')).split('\n')) if (line) try { rows.push(JSON.parse(line)); } catch {}

const out = [];
for (const file of results) {
  const r = JSON.parse(await readFile(file, 'utf8'));
  const id = r.camera?.reservation;
  const log = r.log ?? [];
  const audit = rows.filter(e => e.voiceSessionId === id);
  const t0 = audit.find(e => e.type === 'call.created')?.at ?? 0;
  const count = (pred) => audit.filter(pred).length;
  const stages = {};
  for (const e of audit.filter(e => e.type === 'call.provider-status')) stages[e.stage] = (stages[e.stage] ?? 0) + 1;
  const clears = audit.filter(e => e.type === 'audio.clear').map(e => e.reason);
  const steps = log.filter(e => e.type === 'itinerary.step' || e.type === 'itinerary.skipped');
  const plays = log.filter(e => e.type === 'play');
  const speakingAt = at => { let s = false; for (const p of plays) { if (p.at > at) break; s = p.speaking; } return s; };
  const clientClears = log.filter(e => e.type === 'audio.clear');
  const turns = [];
  for (const step of steps.filter(s => s.voice)) {
    const next = steps.find(s => s.at > step.at && s.voice)?.at ?? Infinity;
    const clear = clientClears.find(c => c.at >= step.at && c.at < next);
    const stoppedAt = plays.find(p => p.at >= step.at && !p.speaking)?.at;
    // Side talk while V is quiet: did V start speaking within 12 s of the line (before the next one)?
    const startedAt = plays.find(p => p.at >= step.at && p.at < Math.min(next, step.at + 12000) && p.speaking)?.at;
    turns.push({voice: step.voice, at: step.at, skipped: step.type === 'itinerary.skipped', speakingAtStart: speakingAt(step.at),
      clearMs: clear ? clear.at - step.at : null, droppedMs: clear?.droppedMs ?? null, stoppedMs: stoppedAt != null && stoppedAt < next ? stoppedAt - step.at : null,
      repliedMs: startedAt != null ? startedAt - step.at : null,
      // A side remark: is V still speaking 4 s after it began (the clip is about 4 s)?
      speakingAfter4s: speakingAt(step.at + 4000)});
  }
  const judged = audit.filter(e => e.type === 'floor.judged').map(e => e.outcome);
  const tools = audit.filter(e => e.type === 'tool.call').map(e => e.name);
  const said = audit.filter(e => e.type === 'transcript' && e.final !== false && e.text).map(e => ({s: Math.round((e.at - t0) / 100) / 10, who: e.role === 'user' ? (e.playbackEcho ? 'echo' : e.own ? 'own' : '来电者') : 'V' + (e.source ? '·' + e.source : ''), text: e.text.slice(0, 70)}));
  out.push({file: file.split('/').pop(), commit: r.buildCommit, voiceSessionId: id, documents: log.filter(e => e.type === 'document.present').length,
    clientClears: clientClears.length, droppedMs: clientClears.reduce((n, c) => n + (c.droppedMs ?? 0), 0), clears, stages, judged, tools,
    lessons: tools.filter(n => n === 'explain_on_board').length, turns, said});
}
console.log(JSON.stringify(out, null, 1));

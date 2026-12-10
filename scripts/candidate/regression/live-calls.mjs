// Is anyone on this Candidate right now? Reads only the Candidate's own audit log on V: a call created in the last
// six hours, not closed, with a row in the last two minutes, is live. Prints {"live": n} (ids are not printed) and
// exits 3 when n > 0, so a regression run never dials into a Candidate a person is using.
//
//   node live-calls.mjs <Candidate transcripts dir>
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';

const dir = process.argv[2];
if (!dir) throw Error('usage: live-calls.mjs <transcripts dir>');
const now = Date.now(), calls = new Map();
const files = (await readdir(dir)).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(f)).sort().slice(-2);
for (const file of files)
  for (const line of (await readFile(join(dir, file), 'utf8')).split('\n')) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!e.voiceSessionId || !(e.at > now - 6 * 3600e3)) continue;
    const call = calls.get(e.voiceSessionId) ?? {created: false, closed: false, last: 0};
    if (e.type === 'call.created') call.created = true;
    if (e.type === 'call.closed') call.closed = true;
    call.last = Math.max(call.last, e.at);
    calls.set(e.voiceSessionId, call);
  }
const live = [...calls.values()].filter(c => c.created && !c.closed && c.last > now - 120e3).length;
console.log(JSON.stringify({live}));
process.exit(live ? 3 : 0);

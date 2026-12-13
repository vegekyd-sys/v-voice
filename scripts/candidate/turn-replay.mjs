// Local only. Run with node scripts/candidate/turn-replay.mjs BASE.mjs NEW.mjs DAY.jsonl...
// Compare two playback-echo modules on the host holding the private transcripts.
// Only aggregate counts leave this process. No provider, tools, network or writes.
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';

async function replay(before, after, files) {
  const models = new Set(['seedrealtime','gpt-live-11','ultra']);
  const calls = new Map(), totals = {};
  for (const file of files) {
    const lines = createInterface({input: createReadStream(file), crlfDelay: Infinity});
    for await (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!models.has(e.provider) || !e.voiceSessionId) continue;
      const key = e.voiceSessionId;
      if (e.type === 'call.created') {
        const stats = totals[e.provider] ??= {calls:0, user:0, checks:0, changed:0, echoes:0, repeatedFirst:0};
        stats.calls++;
        calls.set(key,{stats,old:before.createPlaybackText(),next:after.createPlaybackText(),ids:new Set()});
      }
      const call = calls.get(key);
      if (!call) continue;
      const {stats, old, next, ids} = call;
      if (e.type === 'call.closed') calls.delete(key);
      if (e.type === 'audio.delivery' && e.phase === 'first' && e.responseId) {
        if (ids.has(e.responseId)) stats.repeatedFirst++;
        ids.add(e.responseId);
      }
      if (e.type !== 'transcript' || typeof e.text !== 'string') continue;
      if (e.role === 'assistant') {
        old.observe(e.text,e);
        next.observe(e.text,e);
      } else if (e.final && e.role === 'user') {
        stats.user++;
        // A compatibility check of both predicates, even where the live adapter uses neither.
        // These are not labels for whether a person actually interrupted.
        for (const late of [false,true]) {
          const wanted = late ? before.playbackEchoAfterLike(e.text,old.recent) : before.playbackEchoLike(e.text,old.text);
          const actual = next.echo(e.text,{after:late});
          stats.checks++;
          if (wanted) stats.echoes++;
          if (wanted !== actual) stats.changed++;
        }
      }
    }
  }
  console.log(JSON.stringify(totals));
  if (!Object.keys(totals).length || Object.values(totals).some(t => t.changed)) process.exitCode = 1;
}
const [base, candidate, ...paths] = process.argv.slice(2);
if (!paths.length) throw Error('Expected two playback-echo modules and transcript files');
await replay(await import(pathToFileURL(base)), await import(pathToFileURL(candidate)), paths);

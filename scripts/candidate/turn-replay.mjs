// Local only. Run with node scripts/candidate/turn-replay.mjs [--prefixes] BASE.mjs NEW.mjs DAY.jsonl...
// Compare two playback-echo modules on the host holding the private transcripts.
// Only aggregate counts leave this process. No provider, tools, network or writes.
import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';

// Prefixes approximate streaming ASR. They do not reconstruct the actual partials.
const prefixes = process.argv.includes('--prefixes');
function comparePrefixes(call, text, before) {
  const inputs = [];
  let prefix = '';
  for (const c of text) {
    if (inputs.length >= 96) break;
    prefix += c;
    if (prefix !== text) inputs.push(prefix);
  }
  const stats = call.stats;
  const evaluate = (base) => {
    const start = performance.now();
    const values = base
      ? inputs.map(p => before.playbackEchoAfterLike(p, call.old.recent))
      : inputs.map(p => call.next.echo(p, {after: true}));
    stats[base ? 'oldMs' : 'newMs'] += performance.now() - start;
    return values;
  };
  // Alternate order so neither implementation always pays the first-use cost.
  const a = evaluate(stats.user % 2 === 0), b = evaluate(stats.user % 2 !== 0);
  stats.prefixes += inputs.length;
  for (let i=0; i<inputs.length; i++) if (a[i] !== b[i]) stats.changedPrefixes++;
}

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
        const stats = totals[e.provider] ??= {calls:0, user:0, checks:0, changed:0, echoes:0, repeatedFirst:0,
          ...(prefixes ? {prefixes:0, changedPrefixes:0, oldMs:0, newMs:0} : {})};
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
        if (prefixes) comparePrefixes(call, e.text, before);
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
  if (prefixes) for (const t of Object.values(totals)) {
    t.oldMs = Math.round(t.oldMs);
    t.newMs = Math.round(t.newMs);
  }
  console.log(JSON.stringify(totals));
  if (!Object.keys(totals).length || Object.values(totals).some(t => t.changed || t.changedPrefixes)) process.exitCode = 1;
}
const [base, candidate, ...paths] = process.argv.slice(2).filter(arg => arg !== '--prefixes');
if (!paths.length) throw Error('Expected two playback-echo modules and transcript files');
await replay(await import(pathToFileURL(base)), await import(pathToFileURL(candidate)), paths);

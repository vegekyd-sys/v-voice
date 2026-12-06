// Gate before each synthetic call (batch.sh, on V, as the Candidate's account): a scenario that may hand work to V's
// backend (delegate_to_v, media jobs, anything the Gateway agent then does in the mapped Feishu session: cards in the
// group, calendar entries) runs only into a named test session. A Candidate's calls go to the Feishu session its entry
// maps to (today: the real one), so without a named test session those scenarios are skipped.
//
//   node gate.mjs <itinerary.json> <Candidate transcripts dir> [<sha256 of the test sessionKey>]
//   exit 0: dial; exit 3: skip (the reason on stdout; no session key is printed).
//
// Safe: only lines whose labels never ask for backend work. Any other label (task, again, image, image-fail, or a label
// from someone else's scenarios) counts as backend work.
import {readFile, readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

export const SAFE_LABELS = new Set(['lesson', 'question', 'tail', 'recall', 'continue', 'backchannel', 'fragment', 'ack', 'bystander']);

/** Labels of an itinerary that may start backend work (empty: safe without a test session). */
export const backendLabels = itinerary => [...new Set((itinerary.actions ?? []).filter(a => a.voice || a.label).map(a => a.label ?? '(none)'))]
  .filter(l => !SAFE_LABELS.has(l));

/** The sessionKey of the Candidate's latest audit row (where its calls go), or null. */
export async function latestSessionKey(dir) {
  const files = (await readdir(dir).catch(() => [])).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(f)).sort().reverse();
  for (const f of files) {
    const lines = (await readFile(join(dir, f), 'utf8')).split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"sessionKey"')) continue;
      try { const k = JSON.parse(lines[i]).sessionKey; if (k) return k; } catch {}
    }
  }
  return null;
}

export async function gate(itinerary, dir, testSessionHash) {
  const labels = backendLabels(itinerary);
  if (!labels.length) return {dial: true, why: 'no backend work'};
  if (!/^[0-9a-f]{64}$/u.test(testSessionHash ?? '')) return {dial: false, why: `may hand work to V's backend (${labels.join(', ')}); no --test-session`};
  const key = await latestSessionKey(dir);
  if (!key) return {dial: false, why: 'no earlier call on this Candidate shows which session its calls go to'};
  if (createHash('sha256').update(key).digest('hex') !== testSessionHash) return {dial: false, why: "this Candidate's calls go to another session than --test-session"};
  return {dial: true, why: 'into the named test session'};
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [itineraryFile, dir, hash] = process.argv.slice(2);
  const r = await gate(JSON.parse(await readFile(itineraryFile, 'utf8')), dir, hash);
  console.log(r.why);
  process.exit(r.dial ? 0 : 3);
}

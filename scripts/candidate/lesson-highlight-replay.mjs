// How well the board's mark followed V's voice in calls already made, replayed from a Candidate's (or production's)
// own audit with a given board-scene.mjs. Run on V as root; prints numbers only (no words of the call):
//
//   node lesson-highlight-replay.mjs --scene <board-scene.mjs> --dir <transcripts dir> [--model <provider>] [--from-script] <voiceSessionId|result.json>...
//
// For every answer of V's that played for 6 s or more and had pictures with quotes (`q`) on the board: the answer's
// words are taken as heard in proportion to its audio (as the page's spoken cursor does), the board as it stood at
// that moment (ops applied in the order they were drawn), and `spokenProgress(scene, words, index).focus` asked at
// every character. An item counts for that answer when its quote is found in the answer's words (longest common
// subsequence over a window of the quote's length, at least 60% of the quote: a measure of where the words were
// said, kept different from any matching the page itself does), at a place that was played. Items that hang on the
// same quote ("红", "橙", … on one sentence) are one place: the mark goes to one of them there, by design. Covered: an
// item of that place had the mark at some point; offset: when it first had it minus when its words began.
import {readFileSync, readdirSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); if (at < 0) return null; const [value] = args.splice(at, 2).slice(1); return value; };
const scenePath = option('--scene'), dir = option('--dir'), onlyModel = option('--model');
// --from-script: as if the lesson's page had been put up from its script before V read it (every sentence of the
// script one item, quoted the way the director quotes: its first eight characters), so the quotes are the script's
// and the words are what V actually said. Shows what a reading in other words does to the mark.
const fromScript = args.includes('--from-script') && Boolean(args.splice(args.indexOf('--from-script'), 1));
if (!scenePath || !dir || !args.length) throw Error('usage: --scene <board-scene.mjs> --dir <transcripts dir> <call|result.json>...');
const {applyOp, emptyScene, normalizeOp, spokenProgress, loose} = await import(pathToFileURL(scenePath).href);

const ms = at => typeof at === 'number' ? at : Date.parse(at);
const calls = args.map(arg => arg.endsWith('.json') ? JSON.parse(readFileSync(arg, 'utf8')).voiceSessionId : arg).filter(Boolean);
const want = new Set(calls);
const rows = new Map(calls.map(id => [id, []]));
for (const name of readdirSync(dir).filter(name => /^(board-)?\d{4}-\d\d-\d\d\.jsonl$/u.test(name))) {
  for (const line of readFileSync(`${dir}/${name}`, 'utf8').split('\n')) {
    if (!line) continue;
    const id = line.match(/"voiceSessionId":"([^"]+)"/u)?.[1];
    if (!id || !want.has(id)) continue;
    try { const row = JSON.parse(line); row.ms = ms(row.at); rows.get(id).push(row); } catch {}
  }
}

// Where in `text` the quote was said: the start of the window of the quote's length (±2) with the longest common
// subsequence with it, if that is at least 60% of the quote. -1 if nowhere.
function said(quote, text) {
  const q = Array.from(quote), t = Array.from(text);
  if (q.length < 3) return -1;
  let best = 0, where = -1;
  for (let start = 0; start + q.length - 2 <= t.length; start++) {
    const w = t.slice(start, start + q.length + 2);
    const row = new Array(w.length + 1).fill(0);
    for (const c of q) { let prev = 0; for (let j = 1; j <= w.length; j++) { const keep = row[j]; row[j] = c === w[j - 1] ? prev + 1 : Math.max(row[j], row[j - 1]); prev = keep; } }
    if (row[w.length] > best) { best = row[w.length]; where = start; }
  }
  return best >= 0.6 * q.length ? where : -1;
}
const median = list => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

const out = [];
for (const [id, list] of rows) {
  list.sort((a, b) => a.ms - b.ms);
  const model = list.find(r => r.type === 'call.created')?.provider ?? null;
  if (onlyModel && model !== onlyModel) continue;
  const ops = list.filter(r => r.type === 'board.run').flatMap(r => (r.drawn ?? []).map(op => ({at: r.ms, op})));
  const sceneAt = t => { let scene = emptyScene(); for (const {at, op} of ops) { if (at > t) break; const normal = normalizeOp(op); if (normal) scene = applyOp(scene, normal); } return scene; };
  // V's answers: the first and last of their audio, and their words.
  const answers = new Map();
  for (const r of list) {
    if (r.type === 'audio.delivery' && r.responseId) {
      const a = answers.get(r.responseId) ?? {id: r.responseId, first: null, audioMs: 0, text: ''};
      if (r.phase === 'first' && a.first === null) a.first = r.ms;
      if (r.phase !== 'first') a.audioMs = Math.max(a.audioMs, r.audioMs ?? 0);
      answers.set(r.responseId, a);
    }
  }
  const finals = list.filter(r => r.type === 'transcript' && r.role === 'assistant' && r.final && r.text);
  for (const a of answers.values()) {
    // (The service's own reading is captioned without a response id: the caption that came with its first audio.)
    a.text = finals.find(r => r.responseId === a.id)?.text ?? finals.filter(r => !r.responseId && a.first !== null && Math.abs(r.ms - a.first) < 1500).at(-1)?.text ?? '';
    const clear = list.find(r => r.type === 'audio.clear' && r.retiredResponseId === a.id);
    a.playedMs = clear ? Math.min(a.audioMs, clear.ms - a.first) : a.audioMs;
  }
  const stats = {call: id.slice(0, 8), model, answers: 0, items: 0, covered: 0, reworded: 0, rewordedCovered: 0, offsets: []};
  for (const a of answers.values()) {
    if (a.first === null || a.playedMs < 6000 || Array.from(a.text).length < 30) continue;
    const chars = Array.from(a.text), end = a.first + a.playedMs, timeOf = i => a.first + i / chars.length * a.audioMs;
    const lessonRow = fromScript ? list.filter(r => r.type === 'board.lesson' && r.ok && Array.isArray(r.say) && r.ms <= a.first + 3000).at(-1) : null;
    if (fromScript && (!lessonRow || a.first - lessonRow.ms > 20000)) continue;
    const scripted = lessonRow ? applyOp(applyOp(emptyScene(), normalizeOp({op: 'scene', title: 'lesson', lesson: true, late: true})),
      normalizeOp({op: 'put', block: {id: 's', t: 'list', items: lessonRow.say.slice(0, 10).map((line, i) => ({id: `i${i}`, h: `第${i + 1}句`, q: Array.from(loose(line)).slice(0, 8).join('')}))}})) : null;
    const final = scripted ?? sceneAt(end);
    const places = new Map();
    for (const block of final.blocks) for (const item of (block.t === 'compare' ? block.cols : block.t === 'flow' ? block.nodes : block.items ?? []).filter(item => item.q)) {
      const quote = loose(item.q), place = places.get(quote) ?? {keys: [], at: said(quote, loose(a.text)), exact: loose(a.text).includes(quote)};
      place.keys.push(`${block.id}/${item.id}`); places.set(quote, place);
    }
    const items = [...places.values()];
    // (Positions of the quote in the loose words, carried back to the words as they are: loose drops punctuation.)
    const looseIndex = []; chars.forEach((c, i) => { if (loose(c)) looseIndex.push(i); });
    const eligible = items.filter(item => item.at >= 0 && timeOf(looseIndex[item.at] ?? chars.length) <= end);
    if (!eligible.length) continue;
    stats.answers++;
    const marked = new Map();
    let last = -1, scene = null;
    for (let i = 0; i <= chars.length; i++) {
      const t = timeOf(i);
      if (t > end) break;
      if (scripted) scene = scripted;
      else if (!scene || Math.floor(t / 250) !== last) { scene = sceneAt(t); last = Math.floor(t / 250); }
      const focus = spokenProgress(scene, a.text, i).focus;
      if (focus && !marked.has(focus)) marked.set(focus, t);
    }
    for (const item of eligible) {
      stats.items++;
      if (!item.exact) stats.reworded++;
      const when = item.keys.map(key => marked.get(key)).filter(t => t !== undefined);
      if (!when.length) continue;
      stats.covered++;
      if (!item.exact) stats.rewordedCovered++;
      stats.offsets.push(Math.round(Math.min(...when) - timeOf(looseIndex[item.at])));
    }
  }
  out.push({...stats, offsetMedianMs: median(stats.offsets), offsetAbsMedianMs: median(stats.offsets.map(Math.abs)), lateOver2s: stats.offsets.filter(v => v > 2000).length});
}
const total = out.reduce((t, s) => ({items: t.items + s.items, covered: t.covered + s.covered, reworded: t.reworded + s.reworded, rewordedCovered: t.rewordedCovered + s.rewordedCovered}), {items: 0, covered: 0, reworded: 0, rewordedCovered: 0});
for (const s of out) console.log(JSON.stringify(s));
console.log(JSON.stringify({total: true, calls: out.length, ...total, coverage: total.items ? Math.round(total.covered / total.items * 100) / 100 : null}));

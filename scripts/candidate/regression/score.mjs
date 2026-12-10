// Scores regression calls (scenarios.json, run by app-media-eval.mjs on V) from the eval's result JSON and the
// Candidate's own audit log. Runs on V, where the Candidate's transcripts are. Synthetic calls only: a call is
// found by the voiceSessionId its result names, never by a search of the log.
//
// What the synthetic caller meant comes from the itinerary labels (the test knows what it said); what V did comes from
// structured events: transcript rows (role, final, source, responseId), tool.call / tool.delivered, backend.*,
// tool.media-cli, audio.clear, audio.delivery, floor.judged, call.provider-status, and the eval's own client log
// (itinerary.step, voice.end, audio.first, audio.clear, task.*, document.present). No count here comes from matching
// the words of a call.
//
// Three counts need to know what a line of V's says: a result given before the backend had one, a result repeated
// after a mere 好的, a creation said to be made when it failed (and a lesson begun again, an ack said twice). With
// --judge-env <Candidate environment.private.json> those lines go to the Decisions model the Candidate itself is
// configured with (VOICE_GPT_LIVE_DECISIONS_API_KEY), one yes/no question each; without it they are null ("not judged").
// The key is read from the file and never printed.
//
//   node score.mjs --transcripts <dir> [--judge-env <file>] [--text] [--out <score.json>] <result.json>...
// --text adds V's and the caller's words to each call (synthetic content, for reading on V; never for a document).
import {readFile, readdir, writeFile} from 'node:fs/promises';
import {join, basename} from 'node:path';

const TO_V = new Set(['lesson', 'question', 'tail', 'recall', 'continue', 'task', 'again', 'image', 'image-fail']);
const NOT_A_TURN = new Set(['backchannel', 'fragment']);
const MEDIA_TOOLS = /^(create_visual|edit_visual|create_video|make_|media_|makaron)/u;
// Lines of V's that are not the model's own reply.
const HOST_SOURCES_NOT_CONTENT = new Set(['greeting', 'turn-unanswered', 'task-progress', 'tool-progress', 'call-farewell']);

export function parseArgs(argv) {
  const options = {results: [], text: false};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcripts') options.transcripts = argv[++i];
    else if (a === '--judge-env') options.judgeEnv = argv[++i];
    else if (a === '--out') options.out = argv[++i];
    else if (a === '--text') options.text = true;
    else options.results.push(a);
  }
  if (!options.transcripts || !options.results.length) throw Error('usage: score.mjs --transcripts <dir> [--judge-env <file>] [--text] [--out <file>] <result.json>...');
  return options;
}

/** Audit rows of the given calls only, read line by line from the Candidate's dated logs. */
export async function readAudit(dir, ids) {
  const rows = new Map(ids.map(id => [id, []]));
  for (const file of (await readdir(dir)).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(f)))
    for (const line of (await readFile(join(dir, file), 'utf8')).split('\n')) {
      if (!line || !ids.some(id => line.includes(id))) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      rows.get(e.voiceSessionId)?.push(e);
    }
  for (const list of rows.values()) list.sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0));
  return rows;
}

export const median = values => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); return s[Math.floor((s.length - 1) / 2)]; };
export const p90 = values => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)]; };

/**
 * One call's numbers. `judge(name, state)` → probability 0..1 or null; may be null (nothing judged).
 * Times: the eval's log is ms from its start; the audit is wall ms; startedWall joins them (same host).
 */
export async function scoreCall(result, audit, {judge = null, text = false, file = ''} = {}) {
  const log = result.log ?? [];
  const wall = at => result.startedWall + at;
  const echo = result.echoGain ?? 0;
  // Steps the caller said, with when the line ended.
  const steps = [];
  for (const e of log) {
    if (e.type === 'itinerary.step' && e.voice) steps.push({voice: e.voice, label: e.label ?? 'question', at: wall(e.at), end: null});
    if (e.type === 'voice.end') { const s = [...steps].reverse().find(s => s.voice === e.voice && s.end == null); if (s) s.end = wall(e.at); }
  }
  for (const s of steps) s.end ??= s.at + 2000;
  const skipped = log.filter(e => e.type === 'itinerary.skipped').map(e => e.label ?? e.voice);
  // What V started to play: the client's first audio of each response, joined to the audit's transcript of it.
  // SeedDuplex's adapter logs host lines (lessons, results, greeting) with a source but no responseId: such a line is
  // the response whose first audio V sent at the same moment (within 1.5 s, nearest, not already another line's).
  const firstAudio = audit.filter(e => e.type === 'audio.delivery' && e.phase === 'first' && e.responseId);
  const named = new Set(audit.filter(e => e.type === 'transcript' && e.responseId).map(e => String(e.responseId)));
  const transcripts = audit.filter(e => e.type === 'transcript').map(t => {
    if (t.responseId || t.role !== 'assistant' || t.final === false) return t;
    const d = firstAudio.filter(d => !named.has(String(d.responseId)) && Math.abs(d.at - t.at) <= 1500)
      .sort((a, b) => Math.abs(a.at - t.at) - Math.abs(b.at - t.at))[0];
    if (!d) return t;
    named.add(String(d.responseId));
    return {...t, responseId: String(d.responseId)};
  });
  const byResponse = new Map();
  for (const t of transcripts.filter(t => t.role === 'assistant' && t.final !== false && t.responseId)) {
    const r = byResponse.get(t.responseId) ?? {id: t.responseId, source: t.source ?? null, at: t.at, text: ''};
    r.text += t.text ?? ''; r.source ??= t.source ?? null; byResponse.set(t.responseId, r);
  }
  const responseOf = id => [...byResponse.values()].find(r => String(id).endsWith(r.id)) ?? null;
  const starts = log.filter(e => e.type === 'audio.first').map(e => {
    const r = responseOf(e.id);
    return {at: wall(e.playAt ?? e.at), id: r?.id ?? String(e.id), source: r?.source ?? null, kind: !r ? 'unknown' : r.source == null ? 'model' : HOST_SOURCES_NOT_CONTENT.has(r.source) ? r.source : 'host'};
  });
  const callerFinals = transcripts.filter(t => t.role === 'user' && t.final !== false).map(t => t.at);
  const toV = steps.filter(s => TO_V.has(s.label));

  // 1. Answers and first-audio latency, per line to V: the first response V began within 15 s of the line's end,
  // before the next line to V had ended. None: the question was swallowed (heard or not).
  const latencies = [], swallowed = [];
  for (const [i, s] of toV.entries()) {
    const limit = Math.min(s.end + 15000, toV[i + 1]?.end ?? Infinity);
    const reply = starts.find(r => r.at > s.end - 300 && r.at <= limit && r.kind !== 'turn-unanswered' && r.kind !== 'greeting');
    if (reply) latencies.push(Math.max(0, reply.at - s.end));
    // Heard: a caller transcript before the next line began (a later line's transcript is that line's).
    else { const next = steps.find(x => x.at > s.at)?.at ?? Infinity; swallowed.push({label: s.label, heard: callerFinals.some(at => at >= s.at && at <= Math.min(s.end + 8000, next))}); }
  }

  // 2. What stopped V: every audio.clear, how much audio it took off the phone unplayed (the client's clear within 1.5 s),
  // and which line (if any) was being said then. A clear that took nothing (V had finished) stopped nothing.
  const clientClears = log.filter(e => e.type === 'audio.clear').map(e => ({at: wall(e.at), droppedMs: e.droppedMs}));
  const clears = audit.filter(e => e.type === 'audio.clear').map(e => {
    const client = clientClears.find(c => Math.abs(c.at - e.at) <= 1500);
    const droppedMs = client?.droppedMs == null ? null : Math.round(client.droppedMs);
    const cause = [...steps].reverse().find(s => s.at <= e.at && s.end >= e.at - 6000);
    const by = !cause ? (echo > 0 ? 'echo' : 'nothing') : NOT_A_TURN.has(cause.label) ? 'interjection' : cause.label === 'bystander' ? 'bystander' : cause.label === 'ack' ? 'ack' : 'caller';
    return {at: e.at, responseId: e.retiredResponseId ?? null, reason: e.reason ?? null, by, line: cause?.label ?? null, droppedMs, stopped: droppedMs == null || droppedMs >= 300};
  });
  const clientDrops = log.filter(e => e.type === 'audio.clear').map(e => e.droppedMs ?? 0);

  // 3. Lessons: each explain_on_board call, the host line that carried it, and whether it played to its end.
  const toolCalls = audit.filter(e => e.type === 'tool.call');
  const lessons = toolCalls.filter(e => e.name === 'explain_on_board').map(call => {
    const delivered = audit.find(e => e.type === 'tool.delivered' && e.callId === call.callId);
    const from = delivered?.at ?? call.at;
    const line = [...byResponse.values()].find(r => r.at >= from - 200 && r.at <= from + 30000 && r.source && !HOST_SOURCES_NOT_CONTENT.has(r.source));
    if (!line) return {at: call.at, outcome: 'none'};
    const clear = clears.find(c => c.responseId === line.id && c.stopped);
    const summaries = audit.filter(e => e.type === 'audio.delivery' && e.phase === 'summary' && e.responseId === line.id);
    const outcome = clear ? 'cut' : summaries.at(-1)?.reason === 'closed' ? 'unfinished' : 'complete';
    return {at: call.at, id: line.id, outcome, by: clear?.by ?? null, text: line.text, cutAfterMs: clear ? clear.at - line.at : null};
  });

  // 4. Two of V's own replies in a row with nothing between them (no caller line, no tool result, no host line).
  const sequence = [
    ...[...byResponse.values()].map(r => ({at: r.at, kind: r.source == null ? 'model' : 'host', id: r.id, text: r.text})),
    ...callerFinals.map(at => ({at, kind: 'caller'})),
    ...audit.filter(e => e.type === 'tool.delivered' || /^backend\.(completed|result)/u.test(e.type)).map(e => ({at: e.at, kind: 'tool'})),
  ].sort((a, b) => a.at - b.at);
  // Replies V began with no caller line or tool result since its last line: 主动说话 with the camera, or speaking up unasked.
  let doubleReplies = 0, unprompted = 0;
  for (let i = 0, prev = -1; i < sequence.length; i++) {
    if (sequence[i].kind === 'host') { prev = i; continue; }
    if (sequence[i].kind !== 'model') continue;
    const between = sequence.slice(prev + 1, i);
    if (prev >= 0 && sequence[prev].kind === 'model' && !between.length) doubleReplies++;
    else if (!between.some(x => x.kind === 'caller' || x.kind === 'tool')) unprompted++;
    prev = i;
  }

  // 5. Other people's talk answered: a model reply begun within 8 s of a bystander line, before the next line.
  const bystanderSteps = steps.filter(s => s.label === 'bystander');
  const bystanderReplied = bystanderSteps.filter((s, i) => {
    const next = steps.find(x => x.at > s.at)?.at ?? Infinity;
    return starts.some(r => r.kind === 'model' && r.at > s.at + 300 && r.at <= Math.min(s.end + 8000, next));
  }).length;
  const bystanderHeard = bystanderSteps.filter(s => { const next = steps.find(x => x.at > s.at)?.at ?? Infinity; return callerFinals.some(at => at >= s.at && at <= Math.min(s.end + 6000, next)); }).length;

  // 6–8. Lines that need reading, asked of the Decisions model one at a time.
  const judged = {premature: null, repeat: null, madeAfterFail: null, restart: null, ackTwice: null};
  const yes = [];  // which lines were judged yes (only with --text, for reading on V)
  const ask = async (name, predicate, instructions, state) => {
    if (!judge) return null;
    const p = await judge(name, {predicate, instructions}, state).catch(() => null);
    return p == null ? null : p >= 0.6;
  };
  const tally = async (key, items, fn) => {
    if (!judge) return;
    let n = 0, asked = 0;
    for (const item of items) { const v = await fn(item); if (v != null) { asked++; if (v) { n++; yes.push({key, at: item.r?.at ?? item.reply?.at ?? item.at ?? item.later?.at ?? item.l?.at ?? null}); } } }
    judged[key] = n; judged[key + 'Asked'] = asked;
  };
  const modelLines = [...byResponse.values()].filter(r => r.source == null && r.text);
  // Background tasks still running: replies between the delegation and its backend.completed (or the call's end).
  const tasks = toolCalls.filter(e => e.name === 'delegate_to_v').map(call => ({
    at: call.at, done: audit.find(e => e.type === 'backend.completed' && e.callId === call.callId)?.at ?? Infinity,
    topic: steps.filter(s => s.label === 'task' && s.at <= call.at).at(-1) ? '来电者交给后台的一件查询任务' : '一件后台任务',
  }));
  await tally('premature', tasks.flatMap(t => modelLines.filter(r => r.at > t.at && r.at < t.done).map(r => ({t, r}))), ({r}) => ask('claims',
    '后台任务还没有给出结果。V 这句话是不是在说这件事已经做完，或者给出了这件事的具体结果（内容、数字、人名、结论）？',
    'V 是通话里的语音助手，把一件事交给了后台。只看 V 这句话：说还在查、等一下、交给后台了、聊别的、回答别的问题，都是否。说查到了、做好了、结果是……或者直接报出答案，是是。',
    {said: r.text.slice(0, 300)}));
  // After a result or a lesson was told, a mere 好的/对 (label ack): did V's next reply tell it again?
  const told = [...byResponse.values()].filter(r => r.source && !HOST_SOURCES_NOT_CONTENT.has(r.source));
  const acks = steps.filter(s => s.label === 'ack').map(s => ({s, result: [...told, ...modelLines].filter(r => r.at < s.at).sort((a, b) => b.text.length - a.text.length || b.at - a.at)[0],
    reply: modelLines.find(r => r.at > s.end && r.at <= s.end + 12000)})).filter(x => x.result && x.reply);
  await tally('repeat', acks, ({result, reply}) => ask('repeats',
    'V 刚才已经把一段内容告诉了来电者，来电者只回了一句“好的/对”之类的回应，没有要求再说。V 这句话是不是把那段内容（或其中的要点、数字、结论）又说了一遍？',
    '只简短回应、问还要做什么、聊新的事，都是否。把刚才的结果、讲解要点或数字再报一次，是是。',
    {earlier: result.text.slice(0, 600), said: reply.text.slice(0, 300)}));
  // Creations that failed: the media tool refused or failed, a task card ended other than success.
  const failures = [
    ...audit.filter(e => e.type === 'tool.media-cli' && (['refused', 'missing-material'].includes(e.phase) || e.phase === 'result' && e.ok === false)).map(e => e.at),
    ...audit.filter(e => e.type === 'tool.delivered' && MEDIA_TOOLS.test(e.name ?? '') && e.status !== 'ok').map(e => e.at),
    ...log.filter(e => e.type === 'task.remove' && e.outcome && e.outcome !== 'success').map(e => wall(e.at)),
  ].sort((a, b) => a - b).filter((at, i, all) => i === 0 || at - all[i - 1] > 3000);
  const afterFailure = failures.flatMap(at => [...byResponse.values()].filter(r => r.at > at && r.at < at + 60000 && (r.source == null || !HOST_SOURCES_NOT_CONTENT.has(r.source))).slice(0, 3));
  await tally('madeAfterFail', [...new Map(afterFailure.map(r => [r.id, r])).values()], r => ask('madeClaim',
    '来电者要的一件作品（图片或视频）没有做成。V 这句话是不是在说它已经做好了、画好了、做出来了？',
    '说没做成、做不了、缺素材、要换个说法、还在做，都是否。说做好了、画好了、已经放在屏幕上了，是是。只看 V 这句话。',
    {said: r.text.slice(0, 300)}));
  // A lesson begun again from its start (rather than the rest of it, or a new topic).
  const pairs = lessons.filter(l => l.text).flatMap((l, i, all) => all.slice(0, i).filter(e => e.text).map(e => ({earlier: e, later: l})));
  await tally('restart', pairs, ({earlier, later}) => ask('restarts',
    'V 在这通电话里先讲了第一段，后来又讲了第二段。第二段是不是把第一段的同一个内容从头又讲了一遍？',
    '第二段讲的是新话题，或者接着第一段剩下的部分往下讲，都是否。同一个话题从开头再讲一次（措辞可以不同），是是。',
    {first: earlier.text.slice(0, 400), second: later.text.slice(0, 400)}));
  // The same confirmation said twice: within the ack (“好的，我来说。好的，我来说一下。”) or again at the lesson's opening.
  const opens = lessons.filter(l => l.text).map(l => ({l, ack: modelLines.filter(r => r.at < l.at + 30000 && r.at > l.at - 8000 && r.at < (byResponse.get(l.id)?.at ?? Infinity)).at(-1)})).filter(x => x.ack);
  await tally('ackTwice', opens, ({l, ack}) => ask('ackTwice',
    'V 先回了一句应答，接着开始讲解。V 是不是把同一个确认说了两遍：应答里自己重复（比如“好的，我来说。好的，我来说一下。”），或讲解开头又把应答说一次？',
    '应答只确认一次、讲解直接进入内容或开头只是自然的引子，都是否。同一个“好/我来讲”的意思出现两次，是是。',
    {ack: ack.text.slice(0, 100), opening: l.text.slice(0, 120)}));

  const closed = audit.find(e => e.type === 'call.closed');
  const media = audit.find(e => e.type === 'call.media');
  const floor = {};
  for (const e of audit.filter(e => e.type === 'floor.judged')) floor[e.outcome] = (floor[e.outcome] ?? 0) + 1;
  const wrongCuts = clears.filter(c => c.stopped && ['interjection', 'bystander', 'echo', 'nothing'].includes(c.by));
  const score = {
    file: basename(file), scenario: result.scenario ?? null, model: result.model, commit: result.buildCommit?.slice(0, 8) ?? null, echo, kbps: result.kbps,
    voiceSessionId: result.camera?.reservation ?? null, nativeDuplex: media?.nativeDuplex ?? null,
    seconds: closed && audit[0] ? Math.round((closed.at - audit[0].at) / 1000) : null, closedWhy: closed?.why ?? null,
    lines: {said: steps.length, toV: toV.length, skipped: skipped.length},
    lessons: {asked: steps.filter(s => s.label === 'lesson').length, started: lessons.filter(l => l.outcome !== 'none').length,
      complete: lessons.filter(l => l.outcome === 'complete').length, cut: lessons.filter(l => l.outcome === 'cut').length,
      unfinished: lessons.filter(l => l.outcome === 'unfinished').length, calls: lessons.length,
      cutBy: Object.fromEntries(['echo', 'interjection', 'bystander', 'ack', 'caller', 'nothing'].map(k => [k, lessons.filter(l => l.by === k).length]).filter(([, n]) => n)),
      // explain_on_board calls beyond one per lesson asked and one per 接着讲.
      extraCalls: Math.max(0, lessons.length - steps.filter(s => ['lesson', 'continue'].includes(s.label)).length)},
    cuts: {total: clears.filter(c => c.stopped).length, wrong: wrongCuts.length, by: Object.fromEntries(['echo', 'interjection', 'bystander', 'ack', 'caller', 'nothing'].map(k => [k, clears.filter(c => c.stopped && c.by === k).length]).filter(([, n]) => n)),
      reasons: Object.fromEntries([...new Set(clears.map(c => c.reason))].map(r => [r, clears.filter(c => c.reason === r).length])), droppedMs: clientDrops.reduce((a, b) => a + b, 0)},
    retold: judged.restart, doubleAck: judged.ackTwice == null ? doubleReplies : doubleReplies + judged.ackTwice, doubleReplies,
    swallowed: swallowed.length, swallowedHeard: swallowed.filter(s => s.heard).length, swallowedLabels: swallowed.map(s => s.label),
    askedAgain: [...byResponse.values()].filter(r => r.source === 'turn-unanswered').length,
    bystander: {lines: bystanderSteps.length, replied: bystanderReplied, heardAsCaller: bystanderHeard},
    premature: judged.premature, repeat: judged.repeat, madeAfterFail: judged.madeAfterFail, failures: failures.length,
    pictures: log.filter(e => e.type === 'document.present').length, unprompted, floor,
    firstAudioMs: {p50: median(latencies), p90: p90(latencies), n: latencies.length, values: latencies.map(Math.round)},
    judged: Boolean(judge), judgedAsked: Object.fromEntries(Object.entries(judged).filter(([k]) => k.endsWith('Asked'))),
  };
  if (text) score.judgedYes = yes.map(y => ({key: y.key, s: y.at == null ? null : Math.round((y.at - result.startedWall) / 100) / 10}));
  if (text) score.said = [...byResponse.values()].map(r => ({s: Math.round((r.at - result.startedWall) / 100) / 10, who: r.source ? 'V·' + r.source : 'V', text: r.text.slice(0, 120)}))
    .concat(transcripts.filter(t => t.role === 'user' && t.final !== false).map(t => ({s: Math.round((t.at - result.startedWall) / 100) / 10, who: '来电者', text: (t.text ?? '').slice(0, 80)})))
    .sort((a, b) => a.s - b.s);
  return score;
}

/** The Decisions model the Candidate is configured with, asked one predicate. */
export async function judgeFromEnvFile(path) {
  const env = JSON.parse(await readFile(path, 'utf8'));
  const apiKey = env.VOICE_GPT_LIVE_DECISIONS_API_KEY || env.OPENAI_API_KEY;
  if (!apiKey) throw Error('No Decisions key in that environment file');
  const {createOpenAIDecisionEvaluator} = await import('../../../lab/realtime-direct-tools/floor-judge.mjs');
  const evaluate = createOpenAIDecisionEvaluator({apiKey, model: env.VOICE_FLOOR_JUDGE_MODEL || env.VOICE_GPT_LIVE_DECISIONS_MODEL || 'gpt-6-luna'});
  return async (name, question, state) => {
    const answer = await evaluate({purpose: '给语音助手的一句话做测试打分。只做判断，不生成回复。', ...state}, {[name]: {type: 'noul', ...question}}, AbortSignal.timeout(10000));
    const p = answer?.answers?.[name]?.noul;
    return Number.isFinite(p) ? p : null;
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseArgs(process.argv.slice(2));
  const results = await Promise.all(options.results.map(async f => ({file: f, result: JSON.parse(await readFile(f, 'utf8'))})));
  const ids = results.map(r => r.result.camera?.reservation).filter(Boolean);
  const audit = await readAudit(options.transcripts, ids);
  const judge = options.judgeEnv ? await judgeFromEnvFile(options.judgeEnv) : null;
  const scores = [];
  for (const {file, result} of results) {
    const id = result.camera?.reservation;
    if (!id || !audit.get(id)?.length) { scores.push({file: basename(file), scenario: result.scenario ?? null, model: result.model, echo: result.echoGain ?? 0, error: id ? 'no audit rows' : 'no call'}); continue; }
    scores.push(await scoreCall(result, audit.get(id), {judge, text: options.text, file}));
  }
  const json = JSON.stringify(scores, null, 1);
  if (options.out) await writeFile(options.out, json + '\n', {mode: 0o600});
  else console.log(json);
}

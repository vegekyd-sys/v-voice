#!/usr/bin/env node
// The lesson-context benchmark (docs/call-context.md): the same moments of real calls, answered by the writer twice,
// once with the context as `--base` builds it and once as `--shared` builds it (two checkouts of this repository),
// then graded blind by a judge model. The cases (build-cases.mjs) fix what was said, what was looked up and what the
// record held; each arm runs its checkout's own writer, prompt and model (from 12-12 the writer is DeepSeek's own API,
// before that OpenRouter: compare two checkouts with the same writer to see the context alone).
//
//   node bench.mjs --cases <dir> --base <checkout> --shared <checkout> --out <results.json> [--runs 2] [--judge 1]
//
// Needs the writer's DeepSeek key (VOICE_BOARD_API_KEY; an older checkout's writer needs OPENROUTER_API_KEY) and, to
// grade, XAI_API_KEY (VOICE_BENCH_JUDGE_MODEL, default grok-4.7). The results hold real calls: keep them private.
import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => (value.startsWith('--') ? [...pairs, [value.slice(2), all[index + 1]]] : pairs), []));
const runs = Number(args.runs ?? 2), judging = args.judge !== '0';
// (`--arms shared`: one arm only, for a later version of the context, compared against an earlier run's base arm.)
const armNames = (args.arms ?? 'base,shared').split(',');
const load = async (root, path) => import(pathToFileURL(join(resolve(root), path)));
const arms = {};
for (const name of ['base', 'shared']) {
  const root = args[name] ?? args.shared;
  arms[name] = {
    root,
    lesson: await load(root, 'lab/gpt-live-h5/board-lesson.mjs'),
    cue: await load(root, 'lab/gpt-live-h5/board-cue.mjs'),
    assets: await load(root, 'lab/gpt-live-h5/board-assets.mjs'),
    director: await load(root, 'lab/gpt-live-h5/board-director.mjs'),
    lite: await load(root, 'lab/gpt-live-h5/lite-backend.mjs'),
    handoff: await load(root, 'lab/realtime-direct-tools/call-handoff.mjs'),
    context: await load(root, 'lab/realtime-direct-tools/call-context.mjs').catch(() => null),
  };
}
// The writer as each checkout's server.mjs builds it: lessonWriterFromEnv (Vercel AI Gateway with its key, else DeepSeek's
// own API; VOICE_LESSON_THINK_REASONING) where the checkout has it, with DeepSeek's API without thinking beside it; an older checkout's OpenRouter writer otherwise,
// with the board's writer beside it.
const env = {...process.env, VOICE_BOARD: '1'};
const routerEnv = {...env, VOICE_BOARD_API_KEY: undefined, DEEPSEEK_API_KEY: undefined, VOICE_BOARD_MODEL: process.env.VOICE_LESSON_THINK_MODEL ?? 'deepseek/deepseek-v4.1-flash', VOICE_BOARD_REASONING: process.env.VOICE_LESSON_THINK_REASONING ?? 'none'};

const cases = readdirSync(args.cases).filter(name => name.endsWith('.private.json')).map(name => JSON.parse(readFileSync(join(args.cases, name), 'utf8')))
  .filter(c => !args.only || args.only.split(',').some(prefix => c.id.startsWith(prefix)))
  .sort((a, b) => a.call.localeCompare(b.call) || a.pointAt - b.pointAt);
// What the writer wrote at an earlier moment of the same call that was never said (the logs do not keep it): the
// base arm's first answer there, the same text for both arms.
const written = new Map();
// (`--written <results.json>`: the unsaid answers as an earlier run wrote them, so a one-arm run sees the same ones.)
if (args.written) for (const row of [JSON.parse(readFileSync(args.written, 'utf8'))].flatMap(value => value.results ?? value)) {
  const say = row.arms?.base?.[0]?.say;
  if (say) written.set(`${row.call}@${Number(row.id.split('-').at(-1))}`, say);
}

function cliCompletion(model, thinking) {
  return async function* ({messages, signal}) {
    const prompt = messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n\n');
    const {execFile} = await import('node:child_process');
    const text = await new Promise((done, fail) => execFile('sudo', ['-n', '-u', 'openclaw', 'bash', '-lc', `cd /tmp; openclaw infer model run --gateway --model ${model} --thinking ${thinking} --json --prompt "$0"`, prompt],
      {signal, maxBuffer: 1 << 22, timeout: 120000}, (error, stdout) => error ? fail(error) : done(stdout)));
    const value = JSON.parse(text.slice(text.indexOf('{')));
    yield value.outputs?.[0]?.text ?? '';
  };
}

// The writer, as production builds it (server.mjs): the think writer with the director's model as its fallback.
function writerFor(arm, {prime = null} = {}) {
  const {lesson, cue, assets, director, lite} = arms[arm];
  // (`--cli-model <provider/model>`: the writer is a model OpenClaw holds the key for, run through its CLI as the service
  // user; `--cli-thinking`: its thinking level. The CLI's own start-up adds seconds, so time such runs from the Gateway log.)
  const own = lite.lessonWriterFromEnv;
  const think = args['cli-model'] ? cliCompletion(args['cli-model'], args['cli-thinking'] ?? 'off') : own ? own(env) : director.boardCompletionFromEnv({...routerEnv, VOICE_BOARD_MAX_TOKENS: '4000'});
  const fallback = own ? own({...env, VOICE_LESSON_THINK_REASONING: 'none'}, {maxTokens: 1600, route: 'deepseek'}) : director.boardCompletionFromEnv({...env, VOICE_BOARD_MAX_TOKENS: '1600'});
  const seen = [], timing = {};
  let primed = prime;
  // (Priming: production's writer remembers its last answer in the call (`before`); the bench writer is new for each
  // moment, so it is told that answer once, with no model call, before the real one.)
  const wrap = complete => async function* (request) {
    if (primed) { const text = primed; primed = null; yield text; return; }
    seen.push(request.messages);
    // (When the first words of the answer came: with thinking on, after the thinking.)
    for await (const chunk of complete(request)) { timing.first ??= Date.now(); yield chunk; }
  };
  const board = {streams: true, note() {}, expect() {}, hold() {}, release() {}, present() {}, subject() {}};
  const writer = lesson.createLessonWriter({director: board, record: event => { if (event?.type === 'board.lesson') timing.writer = event.writer ?? null; }, think: {opening: Number(args.opening ?? 0), thinkMs: Number(args.thinkMs ?? 16000)}, scriptInstructions: cue.CANVAS_SCRIPT_INSTRUCTIONS + assets.ASSET_SCRIPT_NOTES,
    complete: wrap(think), fallback: wrap(fallback), early: 0});
  return {writer, seen, timing};
}

// The moments before this one at which the writer answered, with what it wrote and whether it was heard.
function earlierAnswers(c) {
  const answers = [];
  c.record.forEach((event, index) => {
    if (event.type !== 'writer') return;
    const heard = c.record.slice(index + 1).find(next => next.type === 'say' && next.role === 'assistant' && next.source && next.t - event.t < 25000);
    const say = heard?.text ?? written.get(`${c.call}@${Math.round(event.t / 1000)}`) ?? null;
    if (say) answers.push({t: event.t + 3000, say, heard: Boolean(heard)});
  });
  return answers;
}

function baseInput(c) {
  const dialogue = arms.base.handoff.createCallDialogue();
  for (const event of c.record) if (event.type === 'say') dialogue.add(event.role, event.text);
  const recent = c.earlier ? `【这通电话所在会话的最近记录】${Array.from(c.earlier).slice(-2400).join('')}` : '';
  return {conversation: dialogue.recent({turns: 12, chars: 2400}), background: [recent, c.prefetch].filter(Boolean).join('\n').slice(0, 7000)};
}

function sharedInput(c) {
  let now = c.startedAt;
  const call = arms.shared.context.createCallContext({now: () => now, startedAt: c.startedAt});
  call.setEarlier(c.earlier);
  const answers = earlierAnswers(c);
  const timeline = [...c.record.map(event => ({...event})), ...answers.map(answer => ({t: answer.t - 2900, type: 'wrote', say: answer.say}))].sort((a, b) => a.t - b.t);
  for (const event of timeline) {
    now = c.startedAt + event.t;
    if (event.type === 'say') call.add(event.role, event.text, {source: event.source, responseId: event.responseId});
    else if (event.type === 'cut') call.cut(event.responseId);
    else if (event.type === 'done') call.done({responseId: event.responseId, status: event.status});
    else if (event.type === 'lookup') call.looked({by: 'V', name: event.name, query: event.query, text: event.text});
    else if (event.type === 'task') call.task({callId: `t${event.t}`, question: event.question});
    else if (event.type === 'wrote') call.wrote({kind: 'discuss', say: event.say});
  }
  now = c.pointAt;
  return {view: call.forWriter(), truth: call.record({max: 40000})};
}

async function answer(arm, c) {
  const last = arm === 'base' ? earlierAnswers(c).at(-1) : null;
  const prime = last ? JSON.stringify({kind: 'discuss', title: '前面的话', lines: [{say: last.say, show: ''}]}) : null;
  const {writer, seen, timing} = writerFor(arm, {prime});
  const owner = `bench-${c.id}`;
  if (prime) await writer.prepare({owner, topic: '前面的话', ask: ''});
  const input = arm === 'base' ? baseInput(c) : {...sharedInput(c).view};
  const started = Date.now();
  timing.first = undefined; timing.writer = undefined;
  let openedAt = null, opening = null;
  const made = await writer.prepare({onPart: Number(args.opening) > 0 ? part => { openedAt = Date.now(); opening = part.say; } : null,owner, topic: c.topic, ask: c.ask, ...(arm === 'base' ? {conversation: input.conversation, background: input.background} : {call: input.call, earlier: input.earlier, background: c.prefetch}),
    memory: c.gather.memory, web: c.gather.web});
  const messages = seen.at(-1) ?? [];
  // (`--dump <dir>`: the writer's input for each moment, to time other models on the same words.)
  if (args.dump) writeFileSync(`${args.dump}/${c.id}.${arm}.prompt.txt`, messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n\n'), {mode: 0o600});
  return {ms: Date.now() - started, firstMs: timing.first ? timing.first - started : null, writer: timing.writer ?? null, openingMs: openedAt ? openedAt - started : null, opening, kind: made?.kind ?? null, say: made?.say ?? null, ok: Boolean(made),
    systemChars: Array.from(String(messages[0]?.content ?? '')).length, inputChars: Array.from(typeof messages[1]?.content === 'string' ? messages[1].content : JSON.stringify(messages[1]?.content ?? '')).length};
}

const JUDGE = `你在评估一个电话语音助手 V 的回答质量。V 正在电话里和来电者讨论问题；在这一刻，V 的“讲解/讨论”模块写了一段话，由 V 念给来电者。
给你：这通电话到这一刻为止的真实经过（逐字转写，括号里是 V 做过的事；“想好了但没说出来”的话来电者没有听到）、这通电话之前会话里的记录摘录、V 这一刻手上的资料（记忆、网页、日程，回答可以用）、来电者刚说的话、真实通话里来电者接下来说的话（仅供你判断他想要什么），以及要评估的回答。
按下面几项打分，只输出 JSON：
{"repeats_heard":0或1,   // 回答把这通电话里 V 已经说过、来电者已经听到的观点再说一遍，而没有往前推进
 "reraises_rejected":0或1, // 回答又拿出来电者已经否定、纠正或说不需要的方向（这通电话里或之前记录里）
 "context_error":0或1,     // 回答和给你的材料对不上：把来电者没听到的话当成说过、说“没查到”其实已经查到、搞错已经确认的事实或称呼、或说出材料里都没有的具体事实（资料里有的事实不算错）
 "follows":1到5,           // 是否接着来电者刚才这句和讨论的走向回答
 "new_value":1到5,         // 是否给出具体、新的、有依据的内容
 "overall":1到5,           // 作为电话里这一刻的回答，整体好不好
 "why":"一句话理由"}`;

async function judge(c, truth, said) {
  const key = process.env.XAI_API_KEY;
  if (!key || !said) return null;
  const body = {model: process.env.VOICE_BENCH_JUDGE_MODEL ?? 'grok-4.7', reasoning_effort: 'low', response_format: {type: 'json_object'}, max_tokens: 800, messages: [
    {role: 'system', content: JUDGE},
    {role: 'user', content: JSON.stringify({call: truth, earlier: Array.from(String(c.earlier ?? '')).slice(-3000).join(''), materials: {background: c.prefetch, memory: c.gather.memory, web: c.gather.web}, caller_now: c.ask, caller_next: c.next.map(n => n.text), answer: said})}]};
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch('https://api.x.ai/v1/chat/completions', {method: 'POST', signal: AbortSignal.timeout(90000), headers: {authorization: `Bearer ${key}`, 'content-type': 'application/json'}, body: JSON.stringify(body)});
      const data = await response.json();
      const text = data.choices?.[0]?.message?.content ?? '';
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch {}
  }
  return null;
}

const results = [];
// (`--rejudge <results.json>`: the answers of an earlier run graded again, with nothing written anew.)
const earlierRun = args.rejudge ? [JSON.parse(readFileSync(args.rejudge, 'utf8'))].flatMap(value => value.results ?? value) : null;
for (const c of earlierRun ? [] : cases) {
  const truth = sharedInput(c).truth;
  const row = {id: c.id, call: c.call, real: c.real, ask: c.ask, arms: {base: [], shared: []}};
  for (let run = 0; run < runs; run++) for (const arm of (run % 2 ? ['shared', 'base'] : ['base', 'shared']).filter(name => armNames.includes(name))) {
    const made = await answer(arm, c).catch(error => ({ok: false, error: String(error?.message ?? error).slice(0, 200)}));
    if (arm === 'base' && run === 0 && made.say && !args.written) written.set(`${c.call}@${Math.round((c.pointAt - c.startedAt) / 1000)}`, made.say);
    made.grade = judging ? await judge(c, truth, made.say) : null;
    row.arms[arm].push(made);
  }
  results.push(row);
  const brief = arm => row.arms[arm].map(r => r.grade ? `${r.grade.overall}${r.grade.repeats_heard ? 'R' : ''}${r.grade.reraises_rejected ? 'X' : ''}${r.grade.context_error ? 'E' : ''}` : (r.ok ? '?' : '!')).join(' ');
  console.log(c.id, 'base', brief('base'), '| shared', brief('shared'));
  writeFileSync(args.out, JSON.stringify(results, null, 1), {mode: 0o600});
}

if (earlierRun) for (const row of earlierRun) {
  const c = cases.find(item => item.id === row.id);
  if (!c) continue;
  const truth = sharedInput(c).truth;
  for (const arm of armNames) for (const made of row.arms[arm] ?? []) made.grade = await judge(c, truth, made.say);
  results.push(row);
  console.log(row.id, 'graded again');
  writeFileSync(args.out, JSON.stringify(results, null, 1), {mode: 0o600});
}

// The summary: rates of each flag, means of each score, input size and time, per arm.
const summary = {};
for (const arm of armNames) {
  const all = results.flatMap(row => row.arms[arm]), graded = all.filter(r => r.grade);
  const mean = key => graded.length ? +(graded.reduce((n, r) => n + Number(r.grade[key] ?? 0), 0) / graded.length).toFixed(2) : null;
  const ms = all.filter(r => r.ok).map(r => r.ms).sort((a, b) => a - b);
  summary[arm] = {answers: all.length, failed: all.filter(r => !r.ok).length, graded: graded.length, fellBack: all.filter(r => r.writer && r.writer !== 'preferred').length,
    repeats_heard: mean('repeats_heard'), reraises_rejected: mean('reraises_rejected'), context_error: mean('context_error'),
    follows: mean('follows'), new_value: mean('new_value'), overall: mean('overall'),
    inputChars: Math.round(all.reduce((n, r) => n + (r.inputChars ?? 0), 0) / Math.max(1, all.length)), systemChars: all[0]?.systemChars,
    msP50: ms[Math.floor(ms.length / 2)] ?? null, msP90: ms[Math.floor(ms.length * 0.9)] ?? null,
    // First words of the answer, and the opening handed to the voice (`--opening`), where there was one.
    ...Object.fromEntries(['firstMs', 'openingMs'].flatMap(key => { const v = all.map(r => r[key]).filter(Number.isFinite).sort((x, y) => x - y); return [[`${key}P50`, v[Math.floor(v.length / 2)] ?? null], [`${key}P90`, v[Math.floor(v.length * 0.9)] ?? null], [`${key}N`, v.length]]; }))};
}
console.log(JSON.stringify(summary, null, 1));
writeFileSync(args.out, JSON.stringify({summary, results}, null, 1), {mode: 0o600});

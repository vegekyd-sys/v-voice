#!/usr/bin/env node
// One lesson written the way a call writes it, to compare models on the board's 3D model (board-model.mjs):
// the lesson writer's script with its picture notes (CANVAS_SCRIPT_INSTRUCTIONS), then the illustrator
// drawing that script's page in one run (CANVAS_CUE_INSTRUCTIONS), as board-director.mjs does once a
// script's notes arrive. Prints nothing private: the result goes to --out as JSON.
// --writer ultra: the explanation as Ultra gives it on a call (explains:'speech'): its own words with a 〔hint〕 after each
// sentence (ultra-voice-provider.mjs), on the Vercel gateway key (VOICE_LESSON_THINK_GATEWAY_API_KEY). The call's own
// persona and context are left out; --persona adds a line for them.
//   node scripts/board-model-eval.mjs --topic "…" --writer direct:deepseek-flash --illustrator openrouter:openai/gpt-6.2-sol --out result.json
// Providers: direct (VOICE_BOARD_API_KEY or DEEPSEEK_API_KEY, DeepSeek's endpoint) or openrouter (OPENROUTER_API_KEY).
import {readFile, writeFile} from 'node:fs/promises';
import {parseArgs} from 'node:util';
import {createChatCompletionStream, boardRequest, SCRIPT_BUDGET} from '../lab/gpt-live-h5/board-director.mjs';
import {parseScript, spokenScript} from '../lab/gpt-live-h5/board-lesson.mjs';
import {CANVAS_CUE_INSTRUCTIONS, CANVAS_SCRIPT_INSTRUCTIONS, cueTurns, refineCueOp} from '../lab/gpt-live-h5/board-cue.mjs';
import {applyOp, createLineParser, emptyScene, normalizeOp} from '../lab/gpt-live-h5/board-scene.mjs';
import {SCRIPT_INSTRUCTIONS, voiceHintRules} from '../lab/gpt-live-h5/board-lesson.mjs';
import {ULTRA_BOARD_HINT_FRAME, ULTRA_OWN_WORDS_RULES, ULTRA_SPEECH_RULES, createHintSplitter, createUltraChat} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';

const {values: args} = parseArgs({options: {topic: {type: 'string'}, ask: {type: 'string'}, audience: {type: 'string', default: '成年人'}, writer: {type: 'string', default: 'direct:deepseek-flash'},
  illustrator: {type: 'string', default: 'direct:deepseek-flash'}, out: {type: 'string'}, from: {type: 'string'}, persona: {type: 'string', default: '你是 V，用户的朋友和助手，正在和用户打电话。'}, timeout: {type: 'string', default: '90000'}}});
if (!args.topic || !args.out) throw Error('--topic and --out are required');

function writer(spec, maxTokens) {
  // (`model@low`: a model that must think, at that effort, as VOICE_BOARD_LESSON_REASONING does.)
  const [provider, ...rest] = spec.split(':'), [model, effort] = rest.join(':').split('@');
  const timeoutMs = Number(args.timeout);
  if (provider === 'direct') return createChatCompletionStream({apiKey: process.env.VOICE_BOARD_API_KEY ?? process.env.DEEPSEEK_API_KEY, endpoint: process.env.VOICE_BOARD_ENDPOINT ?? 'https://api.deepseek.com/chat/completions', model, extra: {thinking: {type: 'disabled'}}, maxTokens, timeoutMs});
  // gateway: Vercel AI Gateway (VOICE_LESSON_THINK_GATEWAY_API_KEY), Ultra's own route; thinking off unless `model@low` names an effort
  // (the gateway thinks by default, and its thinking alone filled a page's 3000 tokens: 12-15).
  if (provider === 'gateway') return createChatCompletionStream({apiKey: process.env.VOICE_LESSON_THINK_GATEWAY_API_KEY, endpoint: 'https://ai-gateway.vercel.sh/v1/chat/completions', model,
    extra: {reasoning_effort: effort || 'none'}, maxTokens: Math.max(maxTokens, SCRIPT_BUDGET) + (effort && effort !== 'none' ? 12000 : 0), timeoutMs});
  if (provider === 'openrouter') return createChatCompletionStream({apiKey: process.env.OPENROUTER_API_KEY, endpoint: 'https://openrouter.ai/api/v1/chat/completions', model, extra: {reasoning: effort ? {effort} : {enabled: false}}, maxTokens: effort ? Math.max(maxTokens, SCRIPT_BUDGET) + 4000 : maxTokens, timeoutMs});
  throw Error(`unknown provider ${provider}`);
}
async function collect(complete, messages, budget) {
  const started = Date.now();
  let text = '', first = null;
  const lines = [];
  for await (const chunk of complete({messages, ...(budget ? {budget} : {})})) {
    first ??= Date.now() - started;
    text += chunk;
    const done = text.split('\n').length - 1;
    while (lines.length < done) lines.push(Date.now() - started);
  }
  return {text, firstMs: first, totalMs: Date.now() - started, lineMs: lines};
}

const ask = args.ask ?? args.topic;
const today = new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'});
async function ultra() {
  const chat = createUltraChat({apiKey: process.env.VOICE_LESSON_THINK_GATEWAY_API_KEY, effort: process.env.VOICE_ULTRA_REASONING || 'low', timeoutMs: Number(args.timeout)});
  if (!chat) throw Error('VOICE_LESSON_THINK_GATEWAY_API_KEY is required for --writer ultra');
  const system = [args.persona, ULTRA_SPEECH_RULES, ULTRA_OWN_WORDS_RULES, `${ULTRA_BOARD_HINT_FRAME}\n${voiceHintRules(SCRIPT_INSTRUCTIONS)}`].join('\n\n');
  const split = createHintSplitter(), started = Date.now();
  let text = '', first = null;
  for await (const event of chat({messages: [{role: 'system', content: system}, {role: 'user', content: ask}]})) {
    if (event.type !== 'text') continue;
    first ??= Date.now() - started; text += event.text; split.push(event.text);
  }
  const lines = split.flush();
  return {script: {text, firstMs: first, totalMs: Date.now() - started}, lesson: lines.length ? {title: split.title || args.topic, say: lines.map(line => line.say), show: lines.map(line => line.show)} : null};
}
// --from: the script of an earlier run (its JSON), to compare page illustrators on the same words.
const {script, lesson} = args.from ? await (async () => { const {script} = JSON.parse(await readFile(args.from, 'utf8')); return {script: {firstMs: 0, totalMs: 0}, lesson: script}; })() : args.writer === 'ultra' ? await ultra() : await (async () => {
  const script = await collect(writer(args.writer, 1600), [{role: 'system', content: CANVAS_SCRIPT_INSTRUCTIONS},
    {role: 'user', content: JSON.stringify({topic: args.topic, audience: args.audience, today, ask})}]);
  return {script, lesson: parseScript(script.text)};
})();
if (!lesson) { await writeFile(args.out, JSON.stringify({ok: false, stage: 'script', script}, null, 2)); throw Error('no script'); }
const said = spokenScript(lesson.say);

const turns = [{role: 'user', text: ask}, {role: 'assistant', text: said}];
const request = boardRequest({trigger: 'assistant_end', scene: emptyScene(), turns: cueTurns(turns), evidence: [], notes: {title: lesson.title, lines: lesson.say.map((say, index) => ({say, show: lesson.show[index]}))},
  recent: [], page: {id: 'z1', room: 8}, canvas: []});
const ops = [];
let scene = emptyScene();
const parser = createLineParser(raw => {
  const op = refineCueOp(normalizeOp(raw), {said, trigger: 'assistant_end', raw});
  if (!op) return;
  ops.push(op);
  scene = applyOp(scene, op);
});
const drawn = await collect(writer(args.illustrator, 900), [{role: 'system', content: CANVAS_CUE_INSTRUCTIONS}, {role: 'user', content: request}], SCRIPT_BUDGET);
parser.feed(drawn.text); parser.end();
const model = scene.blocks.find(block => block.t === 'model') ?? null;
const rawLines = drawn.text.split('\n');
const modelLine = rawLines.findIndex(line => line.includes('"model"'));
await writeFile(args.out, JSON.stringify({ok: true, topic: args.topic, writer: args.writer, illustrator: args.illustrator,
  script: {title: lesson.title, say: lesson.say, show: lesson.show, firstMs: script.firstMs, totalMs: script.totalMs},
  page: {firstMs: drawn.firstMs, totalMs: drawn.totalMs, chars: drawn.text.length, modelAtMs: modelLine >= 0 ? drawn.lineMs[modelLine] ?? drawn.totalMs : null, ops: ops.length, raw: drawn.text},
  scene, model, said}, null, 2));
console.log(JSON.stringify({ok: true, sentences: lesson.say.length, scriptMs: script.totalMs, pageMs: drawn.totalMs, modelAtMs: modelLine >= 0 ? drawn.lineMs[modelLine] ?? drawn.totalMs : null,
  blocks: scene.blocks.map(block => block.t), parts: model?.parts.length ?? 0, steps: model?.items.length ?? 0, anchored: model?.items.filter(item => item.q).length ?? 0}));

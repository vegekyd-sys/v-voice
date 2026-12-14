// Phase-0 bench for the lesson tool as a lite backend (lab/gpt-live-h5/lite-backend.mjs): for each case, the
// lookups it would run (prefetch once, then the topic in memory and on the web, side by side) and, for each writer
// model, how fast the answer comes: first token, the kind, the first whole sentence, every sentence, the end.
// Run on V as a Candidate's service user, with its environment (it reads the Gateway token and the model keys from
// it and prints none of them):
//   node launch.private.cjs environment.private.json node voice/scripts/candidate/lite-backend-bench.mjs CASES OUT MODELS|all SESSION_KEY
// CASES is a JSON list of {id, topic, ask, conversation:[{role,text}], audience}; real calls stay private (OUT).
// MODELS is a comma list of writer ids below (default: all). Prints timings only; the answers go to OUT.
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const {thinkInstructions, thoughtOf, createLiteLookups} = await import(join(root, 'lab/gpt-live-h5/lite-backend.mjs'));
const {CANVAS_SCRIPT_INSTRUCTIONS} = await import(join(root, 'lab/gpt-live-h5/board-cue.mjs'));
const {parseScript} = await import(join(root, 'lab/gpt-live-h5/board-lesson.mjs'));
const {connectGatewayClient} = await import(join(root, 'lib/gateway-client.mjs'));
const {VOICE_CONTEXT_HISTORY_REQUEST, voiceConversationContext} = await import(join(root, 'lab/realtime-direct-tools/conversation-context.mjs'));

const [casesFile, out, only, sessionArg] = process.argv.slice(2);
const cases = JSON.parse(await readFile(casesFile, 'utf8'));
await mkdir(out, {recursive: true, mode: 0o700});
const session = sessionArg ?? process.env.LITE_BENCH_SESSION_KEY;
if (!session) throw Error('LITE_BENCH_SESSION_KEY: the session the lookups run for (the 1005 test group)');

const OR = 'https://openrouter.ai/api/v1/chat/completions';
const WRITERS = {
  'deepseek-flash': {endpoint: process.env.VOICE_BOARD_ENDPOINT ?? 'https://api.deepseek.com/chat/completions', key: process.env.VOICE_BOARD_API_KEY, model: 'deepseek-flash', extra: {thinking: {type: 'disabled'}}},
  'sonnet-5.5': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-sonnet-5.5', extra: {reasoning: {enabled: false}}},
  'sonnet-5.5-low': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-sonnet-5.5', extra: {reasoning: {effort: 'low'}}},
  'sonnet-5.5-medium': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-sonnet-5.5', extra: {reasoning: {effort: 'medium'}}},
  'opus-5.5-low': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-opus-5.5', extra: {reasoning: {effort: 'low'}}},
  'opus-5.5-medium': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-opus-5.5', extra: {reasoning: {effort: 'medium'}}},
  'gpt-6.2-sol-low': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'openai/gpt-6.2-sol', extra: {reasoning: {effort: 'low'}}},
  'gpt-6.2-sol-medium': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'openai/gpt-6.2-sol', extra: {reasoning: {effort: 'medium'}}},
  'haiku-5.5': {endpoint: OR, key: process.env.OPENROUTER_API_KEY, model: 'anthropic/claude-haiku-5.5', extra: {reasoning: {enabled: false}}},
};
const chosen = (only && only !== 'all' ? only.split(',') : Object.keys(WRITERS)).filter(name => WRITERS[name]?.key);

const config = JSON.parse(await readFile(process.env.OPENCLAW_CONFIG_PATH, 'utf8'));
const token = () => String(config.gateway.auth.token).replace(/\$\{([^}]+)\}/gu, (_, key) => process.env[key] ?? '');
const gateway = await connectGatewayClient({url: `ws://127.0.0.1:${config.gateway.port}`, token: token(), getToken: async () => token(), scopes: ['operator.read', 'operator.write'], caps: [], subscribeSessions: false, onEvent: () => {}});
const invoke = (name, args, {timeoutMs = 8000} = {}) => gateway.request('tools.invoke', {agentId: 'makaron', sessionKey: session, name, args}, {timeoutMs});
const events = [];
// The session's conversation record, as a call loads it when it begins (session.mjs prepareConnectionEnvironment).
const context = process.env.LITE_BENCH_CONTEXT === '0' ? '' : await gateway.request('chat.history', {sessionKey: session, ...VOICE_CONTEXT_HISTORY_REQUEST}, {timeoutMs: 10000})
  .then(history => voiceConversationContext(history.messages ?? []), () => '');
console.log(`context ${context.length} chars`);
const lookups = createLiteLookups({invoke, record: event => events.push(event), context: () => context,
  capMs: Number(process.env.LITE_BENCH_CAP_MS ?? 1500), memoryCapMs: Number(process.env.LITE_BENCH_MEMORY_MS ?? 3000)});

// One streamed completion, timed: first reasoning token, first content token, kind, first sentence, all sentences, end.
async function write(writer, messages) {
  const started = Date.now(), at = {};
  let text = '', reasoning = 0;
  const response = await fetch(writer.endpoint, {method: 'POST', headers: {authorization: `Bearer ${writer.key}`, 'content-type': 'application/json'},
    body: JSON.stringify({model: writer.model, messages, stream: true, temperature: 0.3, max_tokens: 4000, ...writer.extra})});
  if (!response.ok || !response.body) return {error: `HTTP ${response.status} ${(await response.text()).slice(0, 200)}`, ms: Date.now() - started};
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, {stream: true});
    let cut;
    while ((cut = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, cut).trim(); buffer = buffer.slice(cut + 1);
      if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
      let delta; try { delta = JSON.parse(line.slice(5))?.choices?.[0]?.delta; } catch { continue; }
      if (delta?.reasoning || delta?.reasoning_content) { reasoning += String(delta.reasoning ?? delta.reasoning_content).length; at.reason ??= Date.now() - started; }
      if (typeof delta?.content === 'string' && delta.content) {
        text += delta.content; at.token ??= Date.now() - started;
        if (at.kind == null && /"kind"\s*:\s*"[a-z]+"/u.test(text)) at.kind = Date.now() - started;
        const says = [...text.matchAll(/"say"\s*:\s*"((?:[^"\\]|\\.)*)"/gu)].length;
        if (says >= 1 && at.first == null) at.first = Date.now() - started;
        if (/"lines"\s*:\s*\[[\s\S]*\]\s*[,}]/u.test(text) && at.lines == null) at.lines = Date.now() - started;
      }
    }
  }
  at.end = Date.now() - started;
  const script = parseScript(text), {kind, handoff} = thoughtOf(text);
  return {at, reasoningChars: reasoning, chars: text.length, kind, handoff: Boolean(handoff), sentences: script?.say.length ?? 0, sayChars: script ? script.say.join('').length : 0, text};
}

const catalog = await gateway.request('tools.catalog', {agentId: 'makaron', sessionKey: session}, {timeoutMs: 8000}).catch(error => ({error: String(error?.message ?? error)}));
const schemas = (catalog?.groups ?? []).flatMap(group => group.tools ?? []).filter(tool => ['memory_search', 'web_search', 'feishu_calendar'].includes(tool.id ?? tool.name));
await writeFile(join(out, 'tool-schemas.json'), JSON.stringify(schemas, null, 1), {mode: 0o600});
const pre = Date.now();
await lookups.prefetch('bench');
console.log(`prefetch ${Date.now() - pre} ms`, JSON.stringify(events.at(-1)?.lookups));
const system = thinkInstructions(CANVAS_SCRIPT_INSTRUCTIONS);
const rows = [];
for (const item of cases) {
  const found = await lookups.gather('bench', {topic: item.topic, ask: item.ask});
  console.log(`${item.id}: lookups`, JSON.stringify(events.at(-1)));
  const input = {topic: item.topic, audience: item.audience ?? '成年人', today: new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'}), ask: item.ask,
    conversation: item.conversation ?? [], ...(found.background ? {background: found.background} : {}), ...(found.memory ? {memory: found.memory} : {}), ...(found.web ? {web: found.web} : {})};
  const messages = [{role: 'system', content: system}, {role: 'user', content: JSON.stringify(input)}];
  await writeFile(join(out, `${item.id}--input.json`), JSON.stringify(input, null, 1), {mode: 0o600});
  for (const name of chosen) {
    const made = await write(WRITERS[name], messages).catch(error => ({error: String(error?.message ?? error)}));
    rows.push({case: item.id, writer: name, lookupMs: events.at(-1)?.ms, ...made});
    const {text, ...timing} = made;
    console.log(`  ${name.padEnd(20)} ${JSON.stringify(timing)}`);
    await writeFile(join(out, `${item.id}--${name}.txt`), text ?? made.error ?? '', {mode: 0o600});
  }
}
await writeFile(join(out, 'results.json'), JSON.stringify({events, rows: rows.map(({text, ...row}) => row)}, null, 1), {mode: 0o600});
process.exit(0);

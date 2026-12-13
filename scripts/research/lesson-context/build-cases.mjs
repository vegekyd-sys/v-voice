#!/usr/bin/env node
// Builds replay cases for the lesson-context benchmark (docs/call-context.md) from a day of production call records.
// Run on V, as the service user: it reads the day's transcript file and the conversation's history, and repeats the
// read-only lookups (memory_search, web_search, feishu_calendar) through the Gateway, once, so both arms of the
// benchmark see the very same findings. The cases hold real calls: write them only to a private directory, never
// into this repository.
//
//   node build-cases.mjs --transcripts <day.jsonl> --history <chat.history.json> --points <points.json> --out <dir>
//     points.json: [{"call": "<voiceSessionId prefix>", "at": <seconds into the call of the caller's turn>, "real": true|false}]
//
// What the logs do not keep is approximated, and said so in each case's `approximations`:
//   - a lookup the voice model made is repeated with the caller's turn before it as its query (the arguments are not
//     logged); its findings are today's, not the call's;
//   - the writer's topic is the caller's own words (the voice model's topic is not logged);
//   - what the writer wrote and was never said is not logged: the benchmark fills it in from its own first run.
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => (value.startsWith('--') ? [...pairs, [value.slice(2), all[index + 1]]] : pairs), []));
const root = resolve(args.code ?? new URL('../../..', import.meta.url).pathname);
const {voiceConversationContext, VOICE_CONTEXT_HISTORY_REQUEST} = await import(pathToFileURL(join(root, 'lab/realtime-direct-tools/conversation-context.mjs')));
const {lookupText} = await import(pathToFileURL(join(root, 'lab/gpt-live-h5/lite-backend.mjs')));

const READ = new Set(['memory_search', 'web_search', 'feishu_calendar']);
const events = readFileSync(args.transcripts, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
const rawHistory = readFileSync(args.history, 'utf8');
const history = JSON.parse(rawHistory.slice(rawHistory.indexOf('{'))).messages ?? [];
const points = JSON.parse(readFileSync(args.points, 'utf8'));
mkdirSync(args.out, {recursive: true, mode: 0o700});

const invoke = (agentId, sessionKey, name, toolArgs) => {
  try {
    const out = execFileSync('openclaw', ['gateway', 'call', 'tools.invoke', '--json', '--timeout', '45000', '--params', JSON.stringify({agentId, sessionKey, name, args: toolArgs})], {encoding: 'utf8', maxBuffer: 32 << 20, timeout: 60000});
    const value = JSON.parse(out.slice(out.indexOf('{')));
    return value.ok ? lookupText(value, 2400) : '';
  } catch { return ''; }
};
const cache = new Map();
const lookup = (agentId, sessionKey, name, toolArgs) => {
  const key = JSON.stringify([sessionKey, name, toolArgs]);
  if (!cache.has(key)) cache.set(key, invoke(agentId, sessionKey, name, toolArgs));
  return cache.get(key);
};
const year = new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'}).slice(0, 4);
const clip = (text, max) => Array.from(String(text ?? '')).slice(0, max).join('');

for (const point of points) {
  const mine = events.filter(event => event.voiceSessionId?.startsWith(point.call));
  const created = mine.find(event => event.type === 'call.created');
  if (!created) { console.error(`no call ${point.call}`); continue; }
  const startedAt = mine[0].at, sessionKey = created.sessionKey, agentId = /^agent:([^:]+):/u.exec(sessionKey)?.[1] ?? 'main';
  const pointAt = startedAt + Math.round(point.at * 1000);
  const record = [];
  let lastCaller = '';
  for (const event of mine) {
    if (event.at > pointAt + 400) break;
    const t = event.at - startedAt;
    if (event.type === 'transcript' && event.final && typeof event.text === 'string' && !event.playbackEcho && !event.own) {
      record.push({t, type: 'say', role: event.role, text: event.text, ...(event.source ? {source: event.source} : {}), ...(event.responseId ? {responseId: event.responseId} : {})});
      if (event.role === 'user') lastCaller = event.text;
    } else if (event.type === 'audio.clear' && event.retiredResponseId) record.push({t, type: 'cut', responseId: event.retiredResponseId});
    else if (event.type === 'response.done' && event.responseId) record.push({t, type: 'done', responseId: event.responseId, status: event.status});
    else if (event.type === 'tool.call' && event.at < pointAt - 200) {
      if (READ.has(event.name)) {
        const toolArgs = event.name === 'feishu_calendar' ? {action: 'list', days: 7} : event.name === 'web_search' ? {query: `${clip(lastCaller, 120)} ${year}`, count: 5} : {query: clip(lastCaller, 160)};
        record.push({t, type: 'lookup', name: event.name, query: clip(lastCaller, 80), text: lookup(agentId, sessionKey, event.name, toolArgs)});
      } else if (event.name === 'explain_on_board') record.push({t, type: 'writer', ask: lastCaller});
      else if (event.name === 'delegate_to_v') record.push({t, type: 'task', question: lastCaller});
    }
  }
  const ask = [...record].reverse().find(event => event.type === 'say' && event.role === 'user')?.text ?? '';
  // What the caller said next in the real call: for the judge, never for the writer.
  const next = mine.filter(event => event.type === 'transcript' && event.final && event.role === 'user' && !event.playbackEcho && event.at > pointAt + 400).slice(0, 2).map(event => ({t: event.at - startedAt, text: event.text}));
  const before = history.filter(message => (message.timestamp ?? 0) < startedAt).slice(-VOICE_CONTEXT_HISTORY_REQUEST.limit);
  const earlier = voiceConversationContext(before, {now: startedAt});
  const prefetch = [
    ['memory_search', lookup(agentId, sessionKey, 'memory_search', {query: '用户是谁 家人 偏好 工作 公司'})],
    ['memory_search', lookup(agentId, sessionKey, 'memory_search', {query: '最近在做的项目 进展 现状 发布 问题'})],
    ['feishu_calendar', lookup(agentId, sessionKey, 'feishu_calendar', {action: 'list', days: 7})],
  ].filter(([, text]) => text).map(([name, text]) => `【${name}】${text}`).join('\n').slice(0, 7000);
  const topic = clip(ask, 160);
  const gather = {memory: lookup(agentId, sessionKey, 'memory_search', {query: topic}), web: lookup(agentId, sessionKey, 'web_search', {query: `${topic} ${year}`, count: 5})};
  const id = `${point.call}-${String(Math.round(point.at)).padStart(4, '0')}`;
  const value = {id, call: point.call, real: Boolean(point.real), startedAt, pointAt, ask, topic, record, next, earlier, prefetch, gather,
    approximations: ['voice-model lookups repeated with the caller turn before them as query, with today\'s findings', 'topic is the caller\'s words', 'unsaid writer answers are filled from the benchmark\'s own first run']};
  writeFileSync(join(args.out, `${id}.private.json`), JSON.stringify(value, null, 1), {mode: 0o600});
  console.log(id, `record ${record.length}`, `earlier ${Array.from(earlier).length}`, `memory ${gather.memory.length}`, `web ${gather.web.length}`);
}

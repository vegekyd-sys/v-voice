// Read-only views over what the Voice service already records: who is on a
// call now (service memory), recent calls grouped by conversation, and what was
// said in one conversation or call. Reads the private audit log
// (voice-text-audit-v1, one Asia/Shanghai day per file) and call reports.
// Never writes, never contacts the Gateway or a model.
import {createReadStream} from 'node:fs';
import {readdir,readFile,lstat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {join} from 'node:path';

import {CALL_ENTRY_KINDS as ENTRY_KINDS} from './voice-cli-contract.mjs';
const DAY_MS = 86400000;
const MAX_DAYS = 31;
const MAX_TEXT = 4000;

// Which kind of entry a binding is. Only the server's own binding decides this.
import {recordMedia} from './voice-media-trace.mjs';
export function bindingEntryKind(binding) {
  if (!binding) return 'other';
  if (binding.cliManaged) return 'cli';
  if (binding.permissionProfile === 'unidentified') return binding.id === 'public' ? 'public' : 'guest';
  if (binding.permissionProfile === 'personal-tianyi') return 'fixed';
  if (binding.permissionProfile === 'feishu-current') return binding.kind === 'group' ? 'feishu-group' : 'feishu-direct';
  return 'fixed';
}

// For calls recorded before `call.entry` existed: the session key shape only.
export function sessionKeyEntryKind(sessionKey) {
  if (typeof sessionKey !== 'string') return 'other';
  if (/^agent:[^:]+:feishu:group:/u.test(sessionKey)) return 'feishu-group';
  if (/^agent:[^:]+:feishu:direct:/u.test(sessionKey)) return 'feishu-direct';
  if (/^voice:guest:/u.test(sessionKey)) return 'guest';
  return 'other';
}

// "24h", "7d", "90m", or an ISO date/time. Bounded to MAX_DAYS.
export function parseSince(value, now = Date.now()) {
  if (value === undefined) return null;
  const relative = /^(\d{1,4})([mhd])$/u.exec(value);
  let at;
  if (relative) at = now - Number(relative[1]) * {m: 60000, h: 3600000, d: DAY_MS}[relative[2]];
  else if (/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/u.test(value)) at = Date.parse(/T|\s/u.test(value) ? value.replace(' ', 'T') : value + 'T00:00:00+08:00');
  if (!Number.isFinite(at)) throw Object.assign(Error('Invalid --since'), {code: 'INVALID_ARGUMENT'});
  if (at < now - MAX_DAYS * DAY_MS) throw Object.assign(Error('--since is limited to 31 days'), {code: 'INVALID_ARGUMENT'});
  return at;
}

const shanghaiDay = at => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(at));
export function dayFiles(since, until) {
  const days = [];
  for (let at = since; at < until + DAY_MS; at += DAY_MS) {
    const day = shanghaiDay(Math.min(at, until));
    if (!days.includes(day)) days.push(day);
  }
  return days.map(day => day + '.jsonl');
}

async function privateFile(path) {
  try {
    const stat = await lstat(path);
    return stat.isFile() && (stat.mode & 0o077) === 0;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Streams the audit rows of every day in [since, until], oldest first.
async function* auditRows(directory, since, until) {
  for (const name of dayFiles(since, until)) {
    const path = join(directory, name);
    if (!await privateFile(path)) continue;
    const lines = createInterface({input: createReadStream(path, {encoding: 'utf8'}), crlfDelay: Infinity});
    for await (const line of lines) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.schema !== 'voice-text-audit-v1' || typeof row.voiceSessionId !== 'string' || !Number.isFinite(row.at)) continue;
      if (row.at < since || row.at > until) continue;
      yield row;
    }
  }
}

// Call reports carry the conversation's display name; keyed by voiceSessionId.
export async function readCallNames(directory, since) {
  const names = new Map();
  if (!directory) return names;
  let files;
  try { files = await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return names; throw error; }
  for (const name of files) {
    if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue;
    const path = join(directory, name);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.mode & 0o077 || stat.mtimeMs < since || stat.size > 4_000_000) continue;
      const report = JSON.parse(await readFile(path, 'utf8'));
      if (typeof report.ownerId === 'string') names.set(report.ownerId, {
        label: typeof report.name === 'string' && report.name ? report.name.slice(0, 120) : null,
        fixed: report.entry === 'tianyi',
      });
    } catch {}
  }
  return names;
}

// `model` is the id a caller picks (as calls active shows it); `modelVersion` is what the provider reported.
const newCall = row => ({voiceSessionId: row.voiceSessionId, sessionKey: row.sessionKey ?? null,
  model: row.provider === 'openai' ? 'gpt-live' : row.provider ?? row.model ?? null, modelVersion: row.model ?? null, startedAt: row.at, endedAt: null, durationMs: null, ended: null, entryKind: null, terminal: null,
  surface: null, userTurns: 0, assistantTurns: 0, toolCalls: 0});

function applyRow(call, row) {
  if (row.type === 'call.media' && typeof row.surface === 'string') call.surface = row.surface;
  else if (row.type === 'call.entry') { call.entryKind = ENTRY_KINDS.includes(row.entryKind) ? row.entryKind : call.entryKind; call.terminal = row.terminal ?? call.terminal; }
  else if (row.type === 'device.call' && row.stage === 'answered' && row.ref && !call.reportRef) {
    call.reportRef = row.ref;
    call.startedAt = row.at;
  }
  else if (row.type === 'goal.closed' && row.kind === 'reservation' && row.rehearsal === true) {
    const outcome = row.status === 'confirmed' ? '模拟登记已确认' : row.status === 'not-booked' ? '未留位' : '结果未确认';
    const fee = row.fee ? (Number.isFinite(row.amount) ? '额外收费 '+row.amount+' 元' : '额外费用待确认') : '';
    call.minutes = ['订位演练（非实际订单）',outcome,row.status === 'confirmed' ? row.time : '',fee,row.waitlist ? '可候补，未代排队' : ''].filter(Boolean).join(' · ');
  }
  else if (row.type === 'call.closed') { call.endedAt = row.at; call.durationMs = row.at - call.startedAt; call.ended = row.why ?? 'closed'; }
  else if (row.type === 'transcript' && row.final && !row.playbackEcho && !row.source) { if (row.role === 'user') call.userTurns++; else call.assistantTurns++; }
  else if (row.type === 'tool.call') call.toolCalls++;
}

function finishCall(call, names) {
  const known = names.get(call.voiceSessionId);
  const kind = call.entryKind ?? (call.surface === 'speaker' ? 'device' : known?.fixed ? 'fixed' : sessionKeyEntryKind(call.sessionKey));
  return {...call, entryKind: kind, terminal: call.terminal ?? (call.surface === 'speaker' ? 'device' : null), label: known?.label ?? null};
}

// One row per recorded call in the window, oldest first.
export async function readCalls({directory, reportsDirectory, since, until = Date.now()}) {
  const calls = new Map();
  for await (const row of auditRows(directory, since, until)) {
    if (row.type === 'call.created') { calls.set(row.voiceSessionId, newCall(row)); continue; }
    const call = calls.get(row.voiceSessionId);
    if (call) applyRow(call, row);
  }
  const names = await readCallNames(reportsDirectory, since - DAY_MS);
  return [...calls.values()].map(call => finishCall(call, names));
}

// Like OpenClaw's session list: one row per conversation (sessionKey), newest first.
export function groupSessions(calls, {entry, limit = 50} = {}) {
  const sessions = new Map();
  for (const call of calls) {
    if (entry && call.entryKind !== entry) continue;
    const key = call.sessionKey ?? 'unknown';
    const row = sessions.get(key) ?? {sessionKey: key, entryKind: call.entryKind, label: null, calls: 0, totalMs: 0, models: [], terminals: [], lastCall: null};
    row.calls++;
    row.totalMs += call.durationMs ?? 0;
    if (call.model && !row.models.includes(call.model)) row.models.push(call.model);
    if (call.terminal && !row.terminals.includes(call.terminal)) row.terminals.push(call.terminal);
    if (call.label) row.label = call.label;
    if (!row.lastCall || call.startedAt >= row.lastCall.startedAt) {
      row.entryKind = call.entryKind;
      row.lastCall = {voiceSessionId: call.voiceSessionId, startedAt: call.startedAt, durationMs: call.durationMs, model: call.model, ended: call.ended, userTurns: call.userTurns, assistantTurns: call.assistantTurns, toolCalls: call.toolCalls};
    }
    sessions.set(key, row);
  }
  const rows = [...sessions.values()].sort((a, b) => b.lastCall.startedAt - a.lastCall.startedAt);
  return {sessions: rows.slice(0, limit), total: rows.length, truncated: rows.length > limit};
}

const clip = text => text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…' : text;

// What was said, in order. Assistant speech uses the final transcript of each
// response; a response cut off before its final keeps its streamed words, marked partial.
export async function readMessages({directory, reportsDirectory, since, until = Date.now(), sessionKey, voiceSessionId, limit = 500}) {
  const calls = new Map(), messages = [], open = new Map();
  // When a group and a call are supplied, neither selector overrides the other.
  const take = row => voiceSessionId && sessionKey == null ? row.voiceSessionId === voiceSessionId :
    calls.has(row.voiceSessionId) && row.sessionKey === sessionKey;
  const flush = id => {
    for (const [key, partial] of open) if (partial.voiceSessionId === id) {
      if (partial.text.trim()) messages.push({at: partial.at, voiceSessionId: id, role: 'assistant', text: clip(partial.text), partial: true});
      open.delete(key);
    }
  };
  for await (const row of auditRows(directory, since, until)) {
    if (row.type === 'call.created' && (voiceSessionId ? row.voiceSessionId === voiceSessionId && (sessionKey == null || row.sessionKey === sessionKey) : row.sessionKey === sessionKey)) calls.set(row.voiceSessionId, newCall(row));
    if (!take(row)) continue;
    const call = calls.get(row.voiceSessionId);
    if (call && row.type !== 'call.created') applyRow(call, row);
    if (row.type === 'transcript' && typeof row.text === 'string') {
      if (row.role === 'user') {
        if (row.final && !row.playbackEcho) messages.push({at: row.at, voiceSessionId: row.voiceSessionId, role: 'user', text: clip(row.text), ...(row.source ? {source: row.source} : {})});
        continue;
      }
      const key = row.voiceSessionId + '\u0000' + (row.responseId ?? row.source ?? 'anonymous');
      if (row.final) {
        open.delete(key);
        messages.push({at: row.at, voiceSessionId: row.voiceSessionId, role: 'assistant', text: clip(row.text), ...(row.source ? {source: row.source} : {})});
      } else {
        const partial = open.get(key) ?? {at: row.at, voiceSessionId: row.voiceSessionId, text: ''};
        partial.text += row.text;
        open.set(key, partial);
      }
    } else if (row.type === 'tool.call') {
      messages.push({at: row.at, voiceSessionId: row.voiceSessionId, role: 'tool', tool: {name: row.name ?? null, callId: row.callId ?? null, status: 'started'}});
    } else if (row.type === 'tool.media-cli') {
      const started=messages.findLast(m=>m.role==='tool'&&m.tool.callId===row.callId&&m.voiceSessionId===row.voiceSessionId);
      if(started)recordMedia(started.tool,row);
    } else if (row.type === 'tool.delivered') {
      const started = messages.findLast(m => m.role === 'tool' && m.tool.callId === row.callId && m.voiceSessionId === row.voiceSessionId);
      if (started) { started.tool.status = row.status ?? 'ok'; started.tool.doneAt = row.at; }
    } else if (row.type === 'call.closed') flush(row.voiceSessionId);
  }
  for (const id of new Set([...open.values()].map(p => p.voiceSessionId))) flush(id);
  messages.sort((a, b) => a.at - b.at);
  const names = await readCallNames(reportsDirectory, since - DAY_MS);
  return {calls: [...calls.values()].map(call => finishCall(call, names)),
    messages: messages.slice(-limit), total: messages.length, truncated: messages.length > limit};
}

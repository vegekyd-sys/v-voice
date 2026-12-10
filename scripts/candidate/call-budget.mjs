// The daily minute budget every paid synthetic Candidate call draws from (docs/call-budget.md). One ledger on V,
// shared by every session and every dial script: each call is reserved before it dials (refused when the model's
// minutes for the day, Asia/Taipei, would run out), capped at a hard length, and closed with the seconds it really
// took. Calls a Candidate's own audit shows but no ledger entry covers (an older copy of a script, a browser harness
// that does not reserve, a real phone on a Candidate) count against the same minutes.
//
//   node call-budget.mjs status [--day YYYY-MM-DD] [--json]       today's minutes by model, candidate and session
//   node call-budget.mjs grant --model <id> --minutes <n> --approval "<who agreed, when, where>" --session <name>
//                                                                  more minutes for one model today, after Tianyi's yes
//
// A dial script calls reserveCall() just before it dials. Environment it reads:
//   VOICE_CALL_SESSION   who is calling (the Claude session's short name); required
//   VOICE_CALL_PURPOSE   what the call is for (one line)
//   VOICE_CALL_CANDIDATE the Candidate's name; by default the directory holding the entry file
//   VOICE_CALL_MAX_SECONDS  hard length of this call (default 90); a longer call is an explicit choice, kept in the ledger
//   VOICE_CALL_MODEL     the model, for browser harnesses that let the page pick it
//   VOICE_CALL_BUDGET_DIR  the ledger's directory (default /var/lib/v-voice-candidates/call-budget)
//   VOICE_CALL_CANDIDATES_ROOT  where Candidates keep their audit (default /var/lib/v-voice-candidates)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const TIME_ZONE = 'Asia/Taipei';
export const DEFAULT_ROOT = '/var/lib/v-voice-candidates';
export const DEFAULT_DIR = DEFAULT_ROOT + '/call-budget';
export const DEFAULT_MAX_SECONDS = 90;
export const MAX_ALLOWED_SECONDS = 900;
// Minutes per model per day (Tianyi, 2026-12-11). Any model not named has the default.
export const LIMITS = Object.freeze({seedrealtime: 40, 'gpt-live-11': 15, default: 10});
// A reserved call with no end this long after its cap is over is counted at its cap (its script died).
const STALE_GRACE_MS = 120_000;

const dayFormat = new Intl.DateTimeFormat('en-CA', {timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'});
export const dayOf = ms => dayFormat.format(new Date(ms));
export const limitMinutes = model => LIMITS[model] ?? LIMITS.default;
const minutes = seconds => Math.round(seconds / 6) / 10;

export function readLedger(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return raw.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

// The calls of one day from ledger records: one row per reserved call, with the seconds it counts for.
export function ledgerCalls(records, day, now = Date.now()) {
  const ends = new Map(records.filter(r => r.type === 'call.end').map(r => [r.id, r]));
  return records.filter(r => r.type === 'call.start' && r.day === day).map(start => {
    const end = ends.get(start.id);
    const state = end ? 'done' : now > start.at + start.maxSeconds * 1000 + STALE_GRACE_MS ? 'lost' : 'live';
    // A live call holds its whole cap; a lost one (no end) is counted at its cap too.
    const seconds = end ? Math.min(end.seconds, start.maxSeconds + 30) : start.maxSeconds;
    return {...start, state, seconds, endAt: end?.at ?? null, outcome: end?.outcome ?? null, voiceSessionId: end?.voiceSessionId ?? start.voiceSessionId ?? null};
  });
}

// Calls on Candidates for one day, from their audit (voice-text-audit-v1): call.created .. call.closed per call
// (voiceSessionId; a captureId spans a whole service run).
export function auditCalls(root, day, {skip = new Set()} = {}) {
  const calls = new Map(), unreadable = [];
  let names = [];
  try { names = fs.readdirSync(root, {withFileTypes: true}).filter(d => d.isDirectory() && !skip.has(d.name)).map(d => d.name); }
  catch (error) { return {calls: [], unreadable: [root + ': ' + error.code]}; }
  for (const candidate of names) {
    for (const sub of ['transcripts', 'state/transcripts']) {
      const dir = path.join(root, candidate, sub);
      let files;
      try { files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl') && !f.startsWith('board-')); }
      catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') unreadable.push(`${candidate}/${sub}: ${error.code}`); continue; }
      for (const file of files) {
        // Files are named by day; a call can run past midnight into the next file.
        const date = file.match(/\d{4}-\d{2}-\d{2}/u)?.[0];
        if (date && (date < shiftDay(day, -1) || date > shiftDay(day, 1))) continue;
        let raw;
        try { raw = fs.readFileSync(path.join(dir, file), 'utf8'); } catch (error) { unreadable.push(`${candidate}/${sub}/${file}: ${error.code}`); continue; }
        for (const line of raw.split('\n')) {
          if (!line.includes('"captureId"')) continue;
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e.schema !== 'voice-text-audit-v1' || !e.voiceSessionId || !Number.isFinite(e.at)) continue;
          const key = candidate + '/' + e.voiceSessionId;
          let call = calls.get(key);
          if (!call) calls.set(key, call = {candidate, captureId: e.captureId, voiceSessionId: e.voiceSessionId, model: e.provider ?? null, createdAt: null, closedAt: null, lastAt: e.at});
          if (e.type === 'call.created') call.createdAt = e.at;
          if (e.type === 'call.closed') call.closedAt = e.at;
          call.model ??= e.provider ?? null;
          call.lastAt = Math.max(call.lastAt, e.at);
        }
      }
    }
  }
  return {calls: [...calls.values()].filter(c => c.createdAt !== null && dayOf(c.createdAt) === day)
    .map(c => ({...c, seconds: Math.max(0, ((c.closedAt ?? c.lastAt) - c.createdAt) / 1000)})), unreadable};
}

function shiftDay(day, delta) {
  const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + delta); return d.toISOString().slice(0, 10);
}

// An audit call belongs to a ledger call on the same Candidate whose window holds its start.
export function unledgered(audit, calls) {
  return audit.filter(a => !calls.some(c => c.candidate === a.candidate && (
    (c.voiceSessionId && c.voiceSessionId === a.voiceSessionId) ||
    (a.createdAt >= c.at - 10_000 && a.createdAt <= (c.endAt ?? c.at + c.maxSeconds * 1000) + 10_000))));
}

// Today's minutes by model: ledger calls, audit-only calls and grants.
export function summarize({records, audit = [], day, now = Date.now()}) {
  const calls = ledgerCalls(records, day, now), extra = unledgered(audit, calls);
  const grants = records.filter(r => r.type === 'grant' && r.day === day);
  const refusals = records.filter(r => r.type === 'call.refused' && r.day === day);
  const models = new Map();
  const model = id => { if (!models.has(id)) models.set(id, {model: id, limitSeconds: limitMinutes(id) * 60, grantedSeconds: 0, ledgerSeconds: 0, auditOnlySeconds: 0, calls: 0, live: 0, auditOnlyCalls: 0, refused: 0}); return models.get(id); };
  for (const c of calls) { const m = model(c.model); m.ledgerSeconds += c.seconds; m.calls++; if (c.state === 'live') m.live++; }
  for (const a of extra) { const m = model(a.model ?? 'unknown'); m.auditOnlySeconds += a.seconds; m.auditOnlyCalls++; }
  for (const g of grants) model(g.model).grantedSeconds += g.minutes * 60;
  for (const r of refusals) model(r.model).refused++;
  for (const m of models.values()) { m.usedSeconds = m.ledgerSeconds + m.auditOnlySeconds; m.allowedSeconds = m.limitSeconds + m.grantedSeconds; }
  return {day, timeZone: TIME_ZONE, models: [...models.values()], calls, auditOnly: extra, grants, refusals};
}

// Whether a call of `maxSeconds` on `model` still fits in the day.
export function decide(summary, model, maxSeconds) {
  const m = summary.models.find(x => x.model === model) ?? {usedSeconds: 0, allowedSeconds: limitMinutes(model) * 60, grantedSeconds: 0};
  return {ok: m.usedSeconds + maxSeconds <= m.allowedSeconds, usedSeconds: m.usedSeconds, allowedSeconds: m.allowedSeconds};
}

// A lock directory: mkdir is atomic. One left behind by a dead process is taken over after 30 s.
function withLock(dir, work) {
  const lock = path.join(dir, 'ledger.lock');
  const end = Date.now() + 15_000;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) { fs.rmSync(lock, {recursive: true, force: true}); continue; } } catch {}
      if (Date.now() > end) throw Error('Call budget ledger is locked: ' + lock);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try { return work(); } finally { fs.rmSync(lock, {recursive: true, force: true}); }
}

const append = (file, record) => fs.appendFileSync(file, JSON.stringify(record) + '\n', {mode: 0o660});
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

function resolveOptions(options, env) {
  const dir = options.dir ?? env.VOICE_CALL_BUDGET_DIR ?? DEFAULT_DIR;
  const root = options.root ?? env.VOICE_CALL_CANDIDATES_ROOT ?? DEFAULT_ROOT;
  const session = options.session ?? env.VOICE_CALL_SESSION;
  const model = options.model ?? env.VOICE_CALL_MODEL;
  let candidate = options.candidate ?? env.VOICE_CALL_CANDIDATE;
  if (!candidate && options.entryFile) {
    const relative = path.relative(root, path.resolve(options.entryFile));
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) candidate = relative.split(path.sep)[0];
  }
  const maxText = options.maxSeconds ?? env.VOICE_CALL_MAX_SECONDS;
  const maxSeconds = maxText === undefined || maxText === '' ? DEFAULT_MAX_SECONDS : Number(maxText);
  return {dir, root, session, model, candidate, maxSeconds, purpose: options.purpose ?? env.VOICE_CALL_PURPOSE ?? ''};
}

export class CallBudgetRefused extends Error {}

// Reserve one paid call before dialing. Returns {id, maxSeconds, finish(outcome, extra)}; throws CallBudgetRefused.
// onLimit runs when the call reaches its cap (end the call there); 20 s later the process is ended regardless.
export function reserveCall(options = {}, env = process.env) {
  const o = resolveOptions(options, env), script = options.script ?? path.basename(process.argv[1] ?? 'unknown');
  const refuse = text => { throw new CallBudgetRefused(text + '\nSee docs/call-budget.md.'); };
  if (!o.session) refuse('VOICE_CALL_SESSION is required: the name of the session placing this paid call.');
  if (!o.model) refuse('The model of this call is unknown: pass it, or set VOICE_CALL_MODEL.');
  if (!o.candidate) refuse('The Candidate of this call is unknown: set VOICE_CALL_CANDIDATE.');
  if (!Number.isFinite(o.maxSeconds) || o.maxSeconds < 10 || o.maxSeconds > MAX_ALLOWED_SECONDS) refuse(`VOICE_CALL_MAX_SECONDS: 10..${MAX_ALLOWED_SECONDS}.`);
  if (!fs.existsSync(o.dir)) refuse(`No call budget ledger at ${o.dir}; paid Candidate calls are placed on V only.`);
  const file = path.join(o.dir, 'ledger.jsonl');
  const at = Date.now(), day = dayOf(at), id = newId();
  const base = {at, day, model: o.model, candidate: o.candidate, session: o.session, purpose: o.purpose, script, maxSeconds: o.maxSeconds,
    ...(o.maxSeconds > DEFAULT_MAX_SECONDS ? {raisedCap: true} : {}), host: os.hostname(), user: os.userInfo().username, pid: process.pid};
  // The audit is read outside the lock (it can take a second); only the ledger decision is serialized.
  const audit = options.audit ?? auditCalls(o.root, day, {skip: new Set([path.basename(o.dir)])}).calls;
  const verdict = withLock(o.dir, () => {
    const verdict = decide(summarize({records: readLedger(file), audit, day, now: at}), o.model, o.maxSeconds);
    append(file, verdict.ok ? {type: 'call.start', id, ...base} : {type: 'call.refused', ...base, usedSeconds: Math.round(verdict.usedSeconds), allowedSeconds: verdict.allowedSeconds});
    return verdict;
  });
  if (!verdict.ok) refuse(`Call budget: ${o.model} has used ${minutes(verdict.usedSeconds)} of ${minutes(verdict.allowedSeconds)} minutes on ${day} (${TIME_ZONE}); `
    + `a call of up to ${o.maxSeconds} s does not fit. Ask Tianyi; once he agrees, record it:\n`
    + `  node ${fileURLToPath(import.meta.url)} grant --model ${o.model} --minutes <n> --approval "<who agreed, when, where>" --session ${o.session}`);
  let ended = false;
  const finish = (outcome = 'done', extra = {}) => {
    if (ended) return; ended = true;
    clearTimeout(limitTimer); clearTimeout(killTimer);
    // Not under the lock: an end record is one short append, and a reader treats a missing end as the full cap.
    try { append(file, {type: 'call.end', id, at: Date.now(), seconds: Math.round((Date.now() - at) / 100) / 10, outcome, ...extra}); }
    catch (error) { process.stderr.write(`call-budget: could not close the call in the ledger (${error.code ?? error.message}); it counts at its cap\n`); }
  };
  const limitTimer = setTimeout(() => { process.stderr.write(`call-budget: cap of ${o.maxSeconds} s reached, ending the call\n`); try { options.onLimit?.(); } catch {} }, o.maxSeconds * 1000);
  const killTimer = setTimeout(() => { finish('killed-at-cap'); process.exit(4); }, (o.maxSeconds + 20) * 1000);
  limitTimer.unref(); killTimer.unref();
  process.once('exit', code => finish(code === 0 ? 'done' : 'exit-' + code));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { finish('signal-' + signal); process.exit(130); });
  process.stderr.write(`call-budget: ${o.model} call reserved for up to ${o.maxSeconds} s (${minutes(verdict.usedSeconds)}/${minutes(verdict.allowedSeconds)} min used on ${day})\n`);
  return {id, maxSeconds: o.maxSeconds, finish};
}

export function grant({dir, model, minutes: count, approval, session, at = Date.now()}) {
  if (!model || !(count > 0 && count <= 120) || !approval || !session) throw Error('grant needs --model, --minutes 1..120, --approval and --session');
  const file = path.join(dir, 'ledger.jsonl');
  const record = {type: 'grant', id: newId(), at, day: dayOf(at), model, minutes: count, approval, session, user: os.userInfo().username};
  withLock(dir, () => append(file, record));
  return record;
}

export function formatStatus(s) {
  const lines = [`${s.day} (${s.timeZone})`];
  const pad = (v, n) => String(v).padEnd(n);
  lines.push(pad('model', 14) + pad('used/allowed min', 18) + pad('calls', 8) + 'audit-only');
  for (const m of s.models) lines.push(pad(m.model, 14) + pad(`${minutes(m.usedSeconds)}/${minutes(m.allowedSeconds)}${m.grantedSeconds ? ` (+${minutes(m.grantedSeconds)})` : ''}`, 18)
    + pad(m.calls + (m.live ? ` (${m.live} live)` : ''), 8) + (m.auditOnlyCalls ? `${m.auditOnlyCalls} / ${minutes(m.auditOnlySeconds)} min` : '-') + (m.refused ? `  refused ${m.refused}` : ''));
  if (!s.models.length) lines.push('(no calls)');
  const groups = new Map();
  for (const c of s.calls) { const k = `${c.candidate}\t${c.session}\t${c.model}`; const g = groups.get(k) ?? {calls: 0, seconds: 0}; g.calls++; g.seconds += c.seconds; groups.set(k, g); }
  if (groups.size) { lines.push('', 'by candidate / session:'); for (const [k, g] of groups) { const [candidate, session, model] = k.split('\t'); lines.push(`  ${pad(candidate, 30)} ${pad(session, 24)} ${pad(model, 13)} ${g.calls} calls ${minutes(g.seconds)} min`); } }
  const extra = new Map();
  for (const a of s.auditOnly) { const k = `${a.candidate}\t${a.model}`; const g = extra.get(k) ?? {calls: 0, seconds: 0}; g.calls++; g.seconds += a.seconds; extra.set(k, g); }
  if (extra.size) { lines.push('', 'audit only (no ledger entry: an older script, a browser harness or a real phone):'); for (const [k, g] of extra) { const [candidate, model] = k.split('\t'); lines.push(`  ${pad(candidate, 30)} ${pad(model, 13)} ${g.calls} calls ${minutes(g.seconds)} min`); } }
  if (s.grants.length) { lines.push('', 'grants:'); for (const g of s.grants) lines.push(`  ${g.model} +${g.minutes} min  ${g.session}: ${g.approval}`); }
  return lines.join('\n');
}

function args(argv) {
  const out = {_: []};
  for (let i = 0; i < argv.length; i++) { if (argv[i].startsWith('--')) { const k = argv[i].slice(2); out[k] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i]; } else out._.push(argv[i]); }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const a = args(process.argv.slice(2)), env = process.env;
  const dir = a.dir ?? env.VOICE_CALL_BUDGET_DIR ?? DEFAULT_DIR, root = a.root ?? env.VOICE_CALL_CANDIDATES_ROOT ?? DEFAULT_ROOT;
  const command = a._[0] ?? 'status';
  if (command === 'status') {
    const day = typeof a.day === 'string' ? a.day : dayOf(Date.now());
    const audit = auditCalls(root, day, {skip: new Set([path.basename(dir)])});
    const summary = summarize({records: readLedger(path.join(dir, 'ledger.jsonl')), audit: audit.calls, day});
    if (a.json) console.log(JSON.stringify({...summary, unreadable: audit.unreadable}, null, 2));
    else { console.log(formatStatus(summary)); if (audit.unreadable.length) console.log(`\n(unreadable audit: ${audit.unreadable.length}; run as openclaw)`); }
  } else if (command === 'grant') {
    console.log(JSON.stringify(grant({dir, model: a.model, minutes: Number(a.minutes), approval: a.approval, session: a.session})));
  } else { console.error('usage: call-budget.mjs status [--day YYYY-MM-DD] [--json] | grant --model <id> --minutes <n> --approval "<…>" --session <name>'); process.exit(2); }
}

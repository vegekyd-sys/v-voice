// The shared minute budget for paid Candidate calls (scripts/candidate/call-budget.mjs). Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditCalls, CallBudgetRefused, dayOf, grant, ledgerCalls, readLedger, reserveCall, summarize} from '../scripts/candidate/call-budget.mjs';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'call-budget-'));
  const dir = path.join(root, 'call-budget');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(root, 'cand-a'));
  fs.writeFileSync(path.join(root, 'cand-a', 'entry-link.private'), 'https://cand-a.example/voice/#access=x');
  return {root, dir, file: path.join(dir, 'ledger.jsonl'), entryFile: path.join(root, 'cand-a', 'entry-link.private')};
}
const env = {VOICE_CALL_SESSION: 'test-session', VOICE_CALL_PURPOSE: 'unit test'};
const start = (id, at, model, seconds, extra = {}) => [
  {type: 'call.start', id, at, day: dayOf(at), model, candidate: 'cand-a', session: 's1', maxSeconds: 90, ...extra},
  ...(seconds === null ? [] : [{type: 'call.end', id, at: at + seconds * 1000, seconds, outcome: 'done'}])];
const write = (file, records) => fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');

test('days follow Asia/Taipei', () => {
  assert.equal(dayOf(Date.parse('2026-03-01T15:59:00Z')), '2026-03-01');
  assert.equal(dayOf(Date.parse('2026-03-01T16:01:00Z')), '2026-03-02');
});

test('a call needs a session, a model and a ledger on V', () => {
  const s = sandbox();
  assert.throws(() => reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, {}), CallBudgetRefused);
  assert.throws(() => reserveCall({dir: s.dir, root: s.root, entryFile: s.entryFile, audit: []}, env), /model/u);
  assert.throws(() => reserveCall({dir: path.join(s.root, 'missing'), root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, env), /No call budget ledger/u);
  assert.throws(() => reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, {...env, VOICE_CALL_MAX_SECONDS: '5000'}), /VOICE_CALL_MAX_SECONDS/u);
});

test('a reserved call is written with its Candidate and closed with its real length', () => {
  const s = sandbox();
  const call = reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, script: 'unit', audit: []}, env);
  call.finish('done', {voiceSessionId: 'vs-1'});
  call.finish('again');
  const records = readLedger(s.file);
  assert.equal(records.length, 2);
  assert.deepEqual([records[0].type, records[0].candidate, records[0].session, records[0].maxSeconds, records[0].purpose], ['call.start', 'cand-a', 'test-session', 90, 'unit test']);
  assert.equal(records[1].type, 'call.end');
  assert.equal(records[1].voiceSessionId, 'vs-1');
  assert.ok(records[1].seconds < 5);
});

test('a call that would pass the day\'s minutes is refused, kept in the ledger, and allowed after a grant', () => {
  const s = sandbox(), now = Date.now();
  // 26 finished SeedRealtime calls of 90 s = 39 minutes.
  write(s.file, Array.from({length: 26}, (_, i) => start('c' + i, now - 3_600_000 + i * 100_000, 'seedrealtime', 90)).flat());
  assert.throws(() => reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, env), /39 of 40 minutes[\s\S]*grant --model seedrealtime/u);
  assert.equal(readLedger(s.file).at(-1).type, 'call.refused');
  // A shorter cap still fits; another model has its own minutes.
  reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, {...env, VOICE_CALL_MAX_SECONDS: '60'}).finish();
  reserveCall({dir: s.dir, root: s.root, model: 'gpt-live-11', entryFile: s.entryFile, audit: []}, env).finish();
  grant({dir: s.dir, model: 'seedrealtime', minutes: 10, approval: 'invented approval', session: 'test-session'});
  reserveCall({dir: s.dir, root: s.root, model: 'seedrealtime', entryFile: s.entryFile, audit: []}, env).finish();
  const summary = summarize({records: readLedger(s.file), day: dayOf(now)});
  const sr = summary.models.find(m => m.model === 'seedrealtime');
  assert.equal(sr.allowedSeconds, 50 * 60);
  assert.equal(sr.refused, 1);
  assert.equal(summary.models.find(m => m.model === 'gpt-live-11').limitSeconds, 15 * 60);
});

test('a raised cap is marked; a call with no end counts at its cap', () => {
  const s = sandbox(), now = Date.now();
  const call = reserveCall({dir: s.dir, root: s.root, model: 'grok', entryFile: s.entryFile, audit: []}, {...env, VOICE_CALL_MAX_SECONDS: '240'});
  assert.equal(readLedger(s.file)[0].raisedCap, true);
  call.finish();
  const calls = ledgerCalls(start('lost', now - 600_000, 'seedrealtime', null), dayOf(now), now);
  assert.deepEqual([calls[0].state, calls[0].seconds], ['lost', 90]);
  assert.equal(ledgerCalls(start('live', now - 10_000, 'seedrealtime', null), dayOf(now), now)[0].state, 'live');
});

test('calls in a Candidate\'s audit that no ledger entry covers count against the same minutes', () => {
  const s = sandbox(), now = Date.now(), day = dayOf(now);
  const audit = path.join(s.root, 'cand-a', 'transcripts');
  fs.mkdirSync(audit);
  // One service run (one captureId) holds many calls.
  const line = (call, at, type, provider) => JSON.stringify({schema: 'voice-text-audit-v1', captureId: 'run-1', sequence: 1, at, voiceSessionId: 'vs-' + call, provider, type});
  fs.writeFileSync(path.join(audit, day + '.jsonl'), [
    // Placed by a ledgered call (same window): not counted twice.
    line('k1', now - 100_000, 'call.created', 'seedrealtime'), line('k1', now - 40_000, 'call.closed', 'seedrealtime'),
    // Placed by something that did not reserve: 120 s of GPT Live.
    line('k2', now - 900_000, 'call.created', 'gpt-live-11'), line('k2', now - 840_000, 'transcript', 'gpt-live-11'), line('k2', now - 780_000, 'call.closed', 'gpt-live-11'),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(audit, 'board-' + day + '.jsonl'), line('b', now, 'call.created', 'seedrealtime') + '\n');
  write(s.file, start('c1', now - 101_000, 'seedrealtime', 61));
  const found = auditCalls(s.root, day, {skip: new Set(['call-budget'])});
  assert.equal(found.calls.length, 2);
  const summary = summarize({records: readLedger(s.file), audit: found.calls, day, now});
  const gpt = summary.models.find(m => m.model === 'gpt-live-11'), sr = summary.models.find(m => m.model === 'seedrealtime');
  assert.deepEqual([gpt.auditOnlyCalls, gpt.usedSeconds], [1, 120]);
  assert.deepEqual([sr.auditOnlyCalls, sr.usedSeconds], [0, 61]);
  // The audit-only minutes are part of the check before the next call.
  write(s.file, Array.from({length: 8}, (_, i) => start('g' + i, now - 3_000_000 + i * 100_000, 'gpt-live-11', 90)).flat());
  assert.throws(() => reserveCall({dir: s.dir, root: s.root, model: 'gpt-live-11', entryFile: s.entryFile}, env), /14 of 15 minutes/u);
});

// Offline replay of a call's audit into the SeedRealtime adapter (scripts/replay/audit-replay.mjs). Invented calls only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {extractCall, originalMetrics, replayCase, upstreamTimeline} from '../scripts/replay/audit-replay.mjs';

const T0 = Date.parse('2026-01-05T10:00:00Z');
// An invented audit: greeting, one question answered, a hand-off to the backend, then the service reopening an
// unfinished caller turn every 0.4 s while nothing answers it, and the call reconnected for it.
function inventedAudit({calls = 1} = {}) {
  const rows = [];
  let seq = 0;
  const row = (t, type, fields = {}, call = 'call-a') => rows.push(JSON.stringify({schema: 'voice-text-audit-v1', captureId: 'run-1', sequence: ++seq, at: T0 + t,
    voiceSessionId: call, provider: 'seedrealtime', model: '1.3.0.0', type, ...fields}));
  const pe = (t, providerEventType, fields) => row(t, 'provider.event', {providerEventType, ...fields});
  row(0, 'call.created');
  row(1, 'call.media', {surface: 'phone', nativeDuplex: true, inputSampleRate: 24000});
  pe(500, 'response.created'); pe(520, 'response.output_audio.started', {responseId: 'g1'});
  row(800, 'transcript', {role: 'assistant', text: '你好，我在。', final: true, source: 'greeting'});
  row(900, 'client.playback-state', {speaking: true});
  row(950, 'audio.delivery', {phase: 'summary', responseId: 'g1', packets: 3, audioMs: 1200});
  row(960, 'response.done', {responseId: 'g1', status: 'completed'});
  row(2100, 'client.playback-state', {speaking: false});
  pe(4000, 'conversation.item.input_audio_transcription.started');
  pe(5500, 'conversation.item.input_audio_transcription.completed');
  row(5510, 'transcript', {role: 'user', text: '帮我查一下明天的安排', final: true});
  pe(5600, 'response.created'); pe(5700, 'response.output_audio.started', {responseId: 'a1'});
  row(5800, 'tool.call', {callId: 'task-1', name: 'delegate_to_v'});
  row(6400, 'backend.started', {callId: 'task-1'});
  row(6500, 'audio.delivery', {phase: 'summary', responseId: 'a1', packets: 2, audioMs: 900});
  row(6600, 'transcript', {role: 'assistant', text: '好，我去看看。', final: true});
  row(6700, 'client.playback-state', {speaking: true});
  row(7700, 'client.playback-state', {speaking: false});
  // The same turn, opened again and again (no words come of it).
  for (let t = 9000; t < 26000; t += 400) pe(t, 'conversation.item.input_audio_transcription.started');
  row(21100, 'call.provider-status', {stage: 'turn-stuck', openMs: 12100});
  row(21100, 'call.provider-status', {stage: 'reconnecting', attempt: 1});
  row(21100, 'audio.clear', {reason: 'reconnecting'});
  row(40000, 'backend.completed', {callId: 'task-1'});
  row(30000, 'call.closed', {why: 'requested'});
  if (calls > 1) row(31000, 'call.created', {}, 'call-b');
  return rows;
}

test('a call is cut out of its audit by voiceSessionId, or by a run that held only it', () => {
  const c = extractCall(inventedAudit(), 'call-a');
  assert.equal(c.provider, 'seedrealtime');
  assert.equal(c.durationMs, 40000);
  assert.equal(c.events[0].t, 0);
  assert.deepEqual(extractCall(inventedAudit(), 'run-1').voiceSessionId, 'call-a');
  assert.throws(() => extractCall(inventedAudit({calls: 2}), 'run-1'), /holds 2 calls/u);
  assert.throws(() => extractCall(inventedAudit(), 'nope'), /No call/u);
});

test('the upstream stream is rebuilt from the audit: ids, the caller\'s words, V\'s audio, the host\'s own tasks', () => {
  const c = extractCall(inventedAudit(), 'call-a');
  const steps = upstreamTimeline(c);
  const events = steps.filter(s => s.event).map(s => s.event);
  assert.equal(events.find(e => e.type === 'conversation.item.input_audio_transcription.completed').transcript, '帮我查一下明天的安排');
  assert.equal(events.filter(e => e.type === 'response.output_audio.delta' && e.response_id === 'g1').length, 3);
  assert.ok(events.some(e => e.type === 'response.function_call_arguments.done' && e.items[0].call_id === 'task-1'));
  assert.ok(steps.some(s => s.act === 'background' && s.callId === 'task-1' && !s.host));
  // Every reopening is the same caller turn.
  assert.equal(new Set(events.filter(e => e.type === 'conversation.item.input_audio_transcription.started' && steps.find(s => s.event === e).t > 8000).map(e => e.item_id)).size, 1);
});

test('replayed offline, the code under test decides on the same stream: here the stuck turn is reconnected', async () => {
  const c = extractCall(inventedAudit(), 'call-a');
  assert.deepEqual([originalMetrics(c).reconnects, originalMetrics(c).stages['turn-stuck']], [1, 1]);
  const m = await replayCase(c, {trace: true});
  assert.deepEqual(m.errors, []);
  assert.equal(m.callerTurns, 1);
  assert.equal(m.stages['turn-stuck'], 1);
  assert.equal(m.reconnects, 1);
  const stuck = m.trace.find(e => e.stage === 'turn-stuck');
  assert.ok(stuck.t > 21000 && stuck.t < 22000, `turn-stuck at ${stuck.t} ms`);
  // A different watch (here: a much longer stuck-turn limit) shows in the same numbers.
  const patient = await replayCase(c, {bridgeOptions: {stuckTurnMs: 60_000}});
  assert.equal(patient.stages['turn-stuck'] ?? 0, 0);
  assert.equal(patient.reconnects, 0);
});

// Raw protocol probe: a noisy line (a taxi, 12-11 call 16450357) makes SeedRealtime's recognizer open a caller turn
// every second or so and recognise scraps of words. Each turn stops whatever V is making at that moment (a lesson
// committed with speech_text_buffer.commit, or the model's own answer), so V says nothing at all for as long as the
// noise lasts. Does muting the input (input_audio_mute.commit) while V's speech is being made let it be made in full,
// and does the line come back after input_audio_unmute.commit?
// The way seeduplex-realtime-provider.mjs drives the service (session.create, 16 kHz frames every 20 ms), one session
// per scene, straight to Volcengine (no Gateway, no Feishu, no call). Prints one JSON line per recognition/answer
// event (types, times, sizes, the recognised text of made-up audio) and a summary line per scene.
//
// Run on V as root with production's key in the environment (never printed):
//   KEY_FROM_PID=<pid> node seed-storm-probe.mjs <dir> [scene ...]
// <dir> holds made-up 24 kHz PCM16 mono speech (macOS voices, never a recording of a call):
//   ask.pcm a question with a long answer · radio.pcm a made-up traffic-radio announcement (looped as background)
// Scenes: <what>-<noise>[-mute]. what: script (a made-up lesson of about 150 characters committed at 4 s) | ask (the
// caller asks ask.pcm at 4 s). noise: quiet | blip (a faint 70 ms voiced burst every 420 ms, as app-media-eval-noise.mjs)
// | radio (radio.pcm looped RADIO_GAIN under the caller, with a low rumble). -mute: input_audio_mute.commit as V's
// speech starts being made (the script's commit, or the answer's response.created), input_audio_unmute.commit once
// its output_audio.done comes or MUTE_CAP_MS passes; no frames are sent while muted. -atten: the same window, but the
// line keeps being sent 40 dB down (no mute events). -gate: every frame quieter than GATE_DB goes 30 dB down (400 ms hang).
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
const require = createRequire(process.env.WS_FROM || '/opt/openclaw-2026.9.1-v/openclaw/package.json');
const WebSocket = require('ws');
const dir = process.argv[2];
const scenes = process.argv.slice(3).length ? process.argv.slice(3) : ['script-quiet', 'script-blip', 'script-blip-mute'];
const key = process.env.KEY ?? Object.fromEntries(fs.readFileSync(`/proc/${process.env.KEY_FROM_PID}/environ`, 'utf8').split('\0').filter(Boolean)
  .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])).VOLCENGINE_REALTIME_API_KEY;
const url = 'wss://openspeech.bytedance.com/api/v3/realtime';
const SECONDS = Number(process.env.SECONDS ?? 40), MUTE_CAP_MS = Number(process.env.MUTE_CAP_MS ?? 12_000), RADIO_GAIN = Number(process.env.RADIO_GAIN ?? 0.25), BLIP = Number(process.env.BLIP ?? 500);
const SCRIPT = '好，我结合几个条件给你理一下。第一，周末下雨的话，优先选室内的地方，比如科技馆和图书馆，孩子能动手又不累。第二，中午吃饭找离地铁近的店，提前订位，避免排队。第三，下午留一段空白时间，让孩子休息，不要排得太满。最后，出门前看一眼天气，带好雨具和替换衣服，这样一天会轻松很多。';
const to16 = pcm => { const n = Math.floor(pcm.length / 6), o = Buffer.alloc(n * 4); for (let g = 0; g < n; g++) { o.writeInt16LE(pcm.readInt16LE(g * 6), g * 4); o.writeInt16LE(Math.round((pcm.readInt16LE(g * 6 + 2) + pcm.readInt16LE(g * 6 + 4)) / 2), g * 4 + 2); } return o; };
const clip = name => to16(fs.readFileSync(path.join(dir, name + '.pcm')));
// 16 kHz background: faint hiss always; blips; or radio with rumble.
const blip = (() => { const n = 16 * 70, b = new Int16Array(n); for (let i = 0; i < n; i++) { const t = i / 16000; let x = 0; for (let h = 1; h <= 6; h++) x += Math.sin(2 * Math.PI * 180 * h * t) / h; b[i] = Math.round(x * Math.sin(Math.PI * i / n) * BLIP); } return b; })();
let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
function background(kind, sample) { // sample index at 16 kHz
  let x = rnd() * 40;
  if (kind === 'blip') { const k = sample % (16 * 420); if (k < blip.length) x += blip[k]; }
  if (kind === 'radio') { x += radio.readInt16LE((sample % (radio.length / 2)) * 2) * RADIO_GAIN; rumble = rumble * 0.995 + rnd() * 60; x += rumble; }
  return x;
}
let rumble = 0, radio = Buffer.alloc(2);
const gatedFrames = new Map();

function run(scene) {
  return new Promise(resolve => {
    const [what, noise, ...opts] = scene.split('-'), gate = opts.includes('gate') ? Number(process.env.GATE_DB ?? 68) : null, atten = opts.includes('atten'), mute = opts.includes('mute') || atten;
    if (noise === 'radio') radio = clip('radio');
    const t0 = Date.now(), at = () => +((Date.now() - t0) / 1000).toFixed(2);
    const events = [], log = (type, f = {}) => { const line = {scene, s: at(), type, ...f}; events.push(line); console.log(JSON.stringify(line)); };
    const ws = new WebSocket(url, {headers: {'X-Api-Key': key, 'X-Api-Connect-Id': randomUUID()}, maxPayload: 8 << 20, perMessageDeflate: false});
    const send = m => { if (ws.readyState === 1) ws.send(JSON.stringify({event_id: `event_${randomUUID()}`, ...m})); };
    let mic = Buffer.alloc(0), gateOpenUntil = 0, gated = 0, timer = null, done = false, sample = 0, muted = null, target = null, targetArmed = false;
    const finish = () => { if (done) return; done = true; gatedFrames.set(scene, gated); clearInterval(timer); try { ws.close(); } catch {} resolve(summarize(scene, events, target)); };
    const doMute = () => { if (!mute || muted) return; if (!atten) send({type: 'input_audio_mute.commit'}); muted = {at: Date.now()}; log(atten ? '> atten' : '> mute'); };
    const unmute = why => { if (!muted) return; if (!atten) send({type: 'input_audio_unmute.commit'}); log('> unmute', {why, mutedMs: Date.now() - muted.at}); muted = null; };
    ws.on('unexpected-response', (_q, r) => { log('http', {status: r.statusCode}); finish(); });
    ws.on('error', e => { log('ws.error', {message: String(e.message).slice(0, 80)}); finish(); });
    ws.on('close', finish);
    ws.on('open', () => send({type: 'session.create', session: {model: '1.3.0.0', instructions: '你是 V，一个中文语音助手，回答要具体。',
      audio: {input: {format: {type: 'pcm', rate: 16000}}, output: {format: {type: 'pcm_s16le', rate: 24000}, voice: 'zh_female_xiaohe_jupiter_bigtts'}}, tools: [], ...JSON.parse(process.env.SESSION_EXTRA ?? '{}')}}));
    ws.on('message', raw => {
      let e; try { e = JSON.parse(raw); } catch { return; }
      const t = e.type;
      if (t === 'session.created') {
        log('session.created');
        timer = setInterval(() => {
          if (muted && Date.now() - muted.at > MUTE_CAP_MS) unmute('cap');
          if (muted && !atten) return; // nothing is sent while muted (the phone's audio would be held back or dropped)
          const gain = muted ? 0.01 : 1; // -atten: the line is sent 40 dB down instead
          const frame = Buffer.alloc(640), speech = mic.subarray(0, 640); mic = mic.subarray(speech.length);
          for (let i = 0; i < 320; i++) { const s = i * 2 < speech.length ? speech.readInt16LE(i * 2) : 0; frame.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((s + background(noise, sample + i)) * gain))), i * 2); }
          sample += 320;
          // -gate: frames quieter than GATE_DB (dB re 1 LSB) go 30 dB down, unless a louder frame came in the last 400 ms.
          if (gate !== null) { let e2 = 0; for (let i = 0; i < 320; i++) e2 += frame.readInt16LE(i * 2) ** 2; const level = 10 * Math.log10(e2 / 320 + 1e-9);
            if (level >= gate) gateOpenUntil = Date.now() + 400;
            if (Date.now() >= gateOpenUntil) { gated += 1; for (let i = 0; i < 320; i++) frame.writeInt16LE(Math.round(frame.readInt16LE(i * 2) * 0.03), i * 2); } }
          send({type: 'input_audio_buffer.append', audio: frame.toString('base64')});
        }, 20);
        setTimeout(() => {
          if (what === 'script') { targetArmed = true; doMute(); send({type: 'speech_text_buffer.commit', text: SCRIPT}); log('> script'); }
          else { mic = Buffer.concat([mic, clip('ask')]); log('> ask'); setTimeout(() => { targetArmed = true; }, clip('ask').length / 32 - 300); if (process.env.COMMIT_AFTER_ASK) setTimeout(() => { send({type: 'input_audio_buffer.commit'}); log('> commit'); }, clip('ask').length / 32 + 600); }
        }, 4_000);
        setTimeout(finish, SECONDS * 1000);
        return;
      }
      if (t === 'response.created') {
        if (targetArmed && !target) { target = {id: e.response?.id ?? e.response_id ?? null, at: at(), audioMs: 0, end: null}; if (what === 'ask') doMute(); }
        return log('response.created', target && !target.end ? {target: true} : {});
      }
      if (t === 'response.output_audio.delta') {
        const ms = Buffer.from(e.delta ?? '', 'base64').length / 48;
        if (target && !target.end) { if (!target.audioMs) log('first-audio'); target.audioMs += ms; target.lastAt = at(); }
        return;
      }
      if (t === 'response.output_audio.done') { if (target && !target.end && target.audioMs) { target.end = 'audio.done'; unmute('done'); } return log('audio.done'); }
      if (t === 'response.done' || t === 'response.canceled') { if (target && !target.end && target.audioMs) { target.end = t; unmute(t); } return log(t); }
      if (t === 'conversation.item.input_audio_transcription.started') return log('asr.started');
      if (t === 'conversation.item.input_audio_transcription.completed') { if (process.env.MANUAL && String(e.transcript ?? '').length > 4) setTimeout(() => { send({type: 'response.create'}); log('> response.create'); }, 300); return log('asr.completed', {text: String(e.transcript ?? '').slice(0, 30)}); }
      if (t === 'error') return log('error', {message: String(e.error?.message ?? e.message ?? '').slice(0, 120)});
      if (/^response\.(output_audio_transcript|output_text)/.test(t)) return;
      log(t);
    });
  });
}

function summarize(scene, events, target) {
  const before = target ? events.filter(e => e.s < target.at) : events;
  const out = {scene, summary: true, asrStarted: events.filter(e => e.type === 'asr.started').length, asrCompleted: events.filter(e => e.type === 'asr.completed').length,
    target: target ? {createdAt: target.at, audioMs: Math.round(target.audioMs), end: target.end, lastAudioAt: target.lastAt ?? null} : null,
    turnsBeforeTarget: before.filter(e => e.type === 'asr.completed').length,
    afterUnmute: (() => { const u = events.find(e => e.type === '> unmute'); return u ? events.filter(e => e.s > u.s && e.type === 'asr.completed').length : null; })(),
    errors: events.filter(e => e.type === 'error').map(e => e.message)};
  if (gatedFrames.has(scene)) out.gatedFrames = gatedFrames.get(scene);
  console.log(JSON.stringify(out));
  return out;
}

for (const scene of scenes) await run(scene);

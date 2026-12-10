// Long-call latency on a narrow uplink, through a Candidate's own call page. Explicit paid
// Candidate run on V (it calls the real voice model); never part of npm test.
//
// The page's relay socket is given a link that carries `kbps` and holds the rest in a queue the
// page cannot see (as a phone's own TCP buffer does: `bufferedAmount` stays 0). The microphone is
// synthetic speech: the same few short questions in turn, one after each answer, for `minutes`.
// For every question it records when the recording ended, when the caller's final transcript and
// the first audio of the answer reached the page, and how much was waiting on the link.
//
//   VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE=<entry-link.private> VOICE_TEST_AUDIO_DIR=<dir with q1..q4.pcm>
//   VOICE_TEST_OUT=<result.json> VOICE_TEST_PLAYWRIGHT_MODULE=<playwright-core> VOICE_TEST_CHROMIUM=/usr/bin/google-chrome
//   node uplink-lag-eval.mjs <variant> <kbps|0> <minutes> [model]
//
// variant: `new` the page as it is; `pcm` without libopus (raw PCM, the service's lag guard on);
// `old` without libopus and without the page's lag marks (the page before this change).
// The call is written down in the shared minute ledger and cut at its cap (call-budget.mjs, docs/call-budget.md):
//   VOICE_CALL_SESSION=<session name> [VOICE_CALL_PURPOSE=…] [VOICE_CALL_MAX_SECONDS=90] — `minutes` is cut to the cap;
//   without [model], VOICE_CALL_MODEL names the page's default model.
const {chromium} = await import(process.env.VOICE_TEST_PLAYWRIGHT_MODULE ?? 'playwright');
import {readFile, writeFile} from 'node:fs/promises';
import {reserveCall} from './call-budget.mjs';

const {VOICE_TEST_ENTRY_FILE: entryFile, VOICE_TEST_AUDIO_DIR: dir, VOICE_TEST_OUT: out} = process.env;
if (process.env.VOICE_TEST_ALLOW_PAID !== '1' || !entryFile || !dir || !out) throw Error('Explicit paid Candidate entry file, audio directory and output path required');
const [variant = 'new', kbps = '0', minutes = '6', model = ''] = process.argv.slice(2);
if (!['new', 'pcm', 'old'].includes(variant)) throw Error('variant: new | pcm | old');
const entry = (await readFile(entryFile, 'utf8')).trim();
const questions = await Promise.all([1, 2, 3, 4].map(async i => ({name: 'q' + i, pcm: (await readFile(`${dir}/q${i}.pcm`)).toString('base64')})));

const browser = await chromium.launch({headless: true, ...(process.env.VOICE_TEST_CHROMIUM ? {executablePath: process.env.VOICE_TEST_CHROMIUM} : {}),
  // VOICE_TEST_HOST_RULES: e.g. "MAP <candidate host> <edge IP>", so a Mac behind a fake-IP proxy dials the home line directly.
  args: ['--autoplay-policy=no-user-gesture-required', ...(process.env.VOICE_TEST_HOST_RULES ? ['--no-proxy-server', `--host-resolver-rules=${process.env.VOICE_TEST_HOST_RULES}`] : [])]});
const ctx = await browser.newContext({viewport: {width: 390, height: 844}, permissions: ['microphone']});
if (variant !== 'new') await ctx.route('**/assets/opus-0.1.1/**', route => route.abort());
await ctx.addInitScript(({bytesPerSecond, dropMarks}) => {
  const probe = window.__probe = {wire: [], playing: false, queue: 0, peakQueue: 0, sentBytes: 0};
  const now = () => performance.now();
  const AudioCtx = window.AudioContext ?? window.webkitAudioContext;
  navigator.mediaDevices.getUserMedia = async () => {
    const ac = new AudioCtx({sampleRate: 48000}), dest = ac.createMediaStreamDestination();
    await ac.resume(); probe.mic = {ac, dest}; return dest.stream;
  };
  const OriginalNode = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends OriginalNode {
    constructor(ac, name, options) {
      super(ac, name, options);
      if (name === 'v-direct-speaker') {
        this.port.addEventListener('message', ({data}) => { if (data?.type === 'playback') probe.playing = Boolean(data.playing); });
        this.port.start();
      }
    }
  };
  const OriginalSocket = window.WebSocket, originalSend = OriginalSocket.prototype.send;
  window.WebSocket = class extends OriginalSocket {
    constructor(url, ...rest) {
      const target = new URL(String(url), location.href);
      super(url, ...rest);
      this.relay = target.pathname.endsWith('/api/relay') || target.searchParams.has('dialVersion');
      if (!this.relay) return;
      this.addEventListener('message', ({data}) => {
        let e; try { e = JSON.parse(data); } catch { return; }
        if (e.type === 'audio') { if (!probe.wire.some(w => w.type === 'audio' && w.responseId === e.responseId)) probe.wire.push({type: 'audio', responseId: e.responseId, at: now()}); }
        else if (['transcript', 'audio.done', 'uplink.lag', 'input.codec.ready', 'ready', 'tool.call'].includes(e.type))
          probe.wire.push({type: e.type, role: e.role, final: e.final, behind: e.behind, lagMs: e.lagMs, codec: e.codec, at: now()});
      });
      if (bytesPerSecond > 0) {
        // A link that carries `bytesPerSecond`; what does not fit waits here, out of the page's sight.
        this.held = []; let credit = 0, last = now();
        this.pump = setInterval(() => {
          const t = now(); credit = Math.min(credit + (t - last) / 1000 * bytesPerSecond, 8192); last = t;
          while (this.held.length && credit >= this.held[0].bytes) {
            const {data, bytes} = this.held.shift(); credit -= bytes; probe.queue -= bytes; probe.sentBytes += bytes;
            if (this.readyState === 1) originalSend.call(this, data);
          }
        }, 5);
        this.addEventListener('close', () => clearInterval(this.pump));
      }
    }
    send(data) {
      if (!this.relay) return originalSend.call(this, data);
      if (dropMarks && typeof data === 'string' && data.includes('"uplink.mark"')) return;
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength;
      if (!this.held) { probe.sentBytes += bytes; return originalSend.call(this, data); }
      this.held.push({data, bytes}); probe.queue += bytes; probe.peakQueue = Math.max(probe.peakQueue, probe.queue);
    }
  };
  probe.say = async (pcmBase64, name) => {
    const {ac, dest} = probe.mic; await ac.resume();
    const raw = Uint8Array.from(atob(pcmBase64), c => c.charCodeAt(0)), pcm = new Int16Array(raw.buffer);
    const buffer = ac.createBuffer(1, pcm.length, 24000), data = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 32768;
    const node = ac.createBufferSource(); node.buffer = buffer; node.connect(dest);
    probe.wire.push({type: 'test.start', name, at: now(), queue: probe.queue});
    await new Promise(resolve => { node.onended = resolve; node.start(); });
    probe.wire.push({type: 'test.end', name, at: now(), queue: probe.queue});
  };
}, {bytesPerSecond: Number(kbps) * 125, dropMarks: variant === 'old'});

const page = await ctx.newPage(), errors = [];
page.on('pageerror', e => errors.push(e.message));
const result = {variant, kbps: Number(kbps), minutes: Number(minutes), model: model || 'default', turns: [], errors};
let callBudget = null;
try {
  await page.goto(entry);
  await page.locator('#start').waitFor({state: 'visible', timeout: 30000});
  await page.waitForFunction(() => !document.querySelector('#start')?.disabled, {}, {timeout: 30000});
  if (model) {
    // Chosen the way a caller does, in the page's own model menu (`gpt-live-11` -> the item naming 1.1).
    await page.locator('#modelTrigger').click();
    await page.locator('#modelMenu button', {hasText: {'gpt-live-11': '1.1', seeduplex: '豆包', grok: 'Grok'}[model] ?? model}).first().click();
  }
  callBudget = reserveCall({model: model || undefined, entryFile, script: 'uplink-lag-eval', onLimit: () => page.locator('#stop').click({timeout: 2000}).catch(() => {})});
  await page.locator('#start').click();
  await page.waitForFunction(() => document.querySelector('#stop')?.getAttribute('aria-label') === '结束通话', {}, {timeout: 40000});
  const connectedAt = await page.evaluate(() => performance.now());
  await page.waitForTimeout(6000); // the greeting
  const deadline = Date.now() + Math.min(Number(minutes) * 60000, (callBudget.maxSeconds - 20) * 1000);
  for (let i = 0; Date.now() < deadline; i++) {
    const q = questions[i % questions.length];
    await page.evaluate(({pcm, name}) => window.__probe.say(pcm, name), q);
    // The answer: its first audio, then the page's playback finishing (or give up after 60 s).
    await page.waitForFunction(() => {
      const p = window.__probe, end = p.wire.findLast(e => e.type === 'test.end').at;
      return p.wire.some(e => e.type === 'audio.done' && e.at > end) && !p.playing;
    }, {}, {timeout: 60000, polling: 100}).catch(() => {});
    const turn = await page.evaluate(({name, connectedAt}) => {
      const p = window.__probe, start = p.wire.findLast(e => e.type === 'test.start'), end = p.wire.findLast(e => e.type === 'test.end');
      const after = type => p.wire.find(e => e.type === type && e.at > end.at && (type !== 'transcript' || e.role === 'user' && e.final));
      const audio = after('audio'), heard = after('transcript');
      return {name, callSec: Math.round((end.at - connectedAt) / 1000), firstAudioMs: audio ? Math.round(audio.at - end.at) : null,
        transcriptMs: heard ? Math.round(heard.at - end.at) : null, queuedBytesAtEnd: end.queue, peakQueue: p.peakQueue,
        guard: p.wire.filter(e => e.type === 'uplink.lag' && e.at > start.at).map(e => ({behind: e.behind, lagMs: e.lagMs}))};
    }, {name: q.name, connectedAt});
    result.turns.push(turn);
    console.log(JSON.stringify(turn));
    await page.waitForTimeout(2500);
  }
  result.codec = await page.evaluate(() => window.__probe.wire.find(e => e.type === 'input.codec.ready')?.codec ?? 'pcm');
  result.sentBytes = await page.evaluate(() => window.__probe.sentBytes);
} catch (error) {
  result.failure = error.message;
  console.log(JSON.stringify({failure: error.message, text: (await page.locator('body').innerText().catch(() => '')).slice(0, 300)}));
} finally {
  await page.locator('#stop').click({timeout: 2000}).catch(() => {});
  await page.waitForTimeout(800);
  callBudget?.finish(result.failure ? 'failed' : 'done');
  await writeFile(out, JSON.stringify(result, null, 1), {mode: 0o600});
  await browser.close();
}

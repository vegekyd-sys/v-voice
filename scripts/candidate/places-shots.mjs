// The places page on three phone sizes, from a real Candidate call (docs/places.md). Explicit paid Candidate run on
// V (it calls the real voice model); never part of npm test. Synthetic input: the caller's questions are recorded
// speech, the microphone is the page's own, and the relay link carries `kbps` (the rest waits out of the page's
// sight, as a phone's TCP buffer does). Not a real-phone acceptance.
//
// For each question it waits for V's answer to play out, then, when the board has a places block, takes one
// screenshot per size with the page resized in place (same call), and records whether any card, pin or button is
// cut off or covered by the call's own controls.
//
//   VOICE_TEST_ALLOW_PAID=1 VOICE_TEST_ENTRY_FILE=<entry-link.private> VOICE_TEST_AUDIO_DIR=<dir with q1..qN.pcm, 24 kHz>
//   VOICE_TEST_OUT=<dir> VOICE_TEST_PLAYWRIGHT_MODULE=<playwright-core> VOICE_TEST_CHROMIUM=/usr/bin/google-chrome
//   node places-shots.mjs <kbps|0> <questions> [model]
// The call is written down in the shared minute ledger and cut at its cap (call-budget.mjs, docs/call-budget.md):
//   VOICE_CALL_SESSION=<session name> [VOICE_CALL_PURPOSE=…] [VOICE_CALL_MAX_SECONDS=90]; without [model], VOICE_CALL_MODEL
//   names the page's default model.
const {chromium} = await import(process.env.VOICE_TEST_PLAYWRIGHT_MODULE ?? 'playwright');
import {readFile, writeFile} from 'node:fs/promises';
import {reserveCall} from './call-budget.mjs';

const {VOICE_TEST_ENTRY_FILE: entryFile, VOICE_TEST_AUDIO_DIR: dir, VOICE_TEST_OUT: out} = process.env;
if (process.env.VOICE_TEST_ALLOW_PAID !== '1' || !entryFile || !dir || !out) throw Error('Explicit paid Candidate entry file, audio directory and output directory required');
const [kbps = '96', count = '2', model = ''] = process.argv.slice(2);
const SIZES = [{width: 375, height: 667}, {width: 393, height: 852}, {width: 430, height: 932}];
const entry = (await readFile(entryFile, 'utf8')).trim();
const questions = await Promise.all(Array.from({length: Number(count)}, async (_, i) => ({name: 'q' + (i + 1), pcm: (await readFile(`${dir}/q${i + 1}.pcm`)).toString('base64')})));

const browser = await chromium.launch({headless: true, ...(process.env.VOICE_TEST_CHROMIUM ? {executablePath: process.env.VOICE_TEST_CHROMIUM} : {}), args: ['--autoplay-policy=no-user-gesture-required']});
const ctx = await browser.newContext({viewport: SIZES[1], deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ['microphone']});
await ctx.addInitScript(({bytesPerSecond}) => {
  const probe = window.__probe = {wire: [], playing: false};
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
      if (name === 'v-direct-speaker') { this.port.addEventListener('message', ({data}) => { if (data?.type === 'playback') probe.playing = Boolean(data.playing); }); this.port.start(); }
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
        if (['transcript', 'audio.done', 'tool.call'].includes(e.type)) probe.wire.push({type: e.type, role: e.role, final: e.final, at: now()});
        if (e.type === 'audio' && !probe.wire.some(w => w.type === 'audio' && w.responseId === e.responseId)) probe.wire.push({type: 'audio', responseId: e.responseId, at: now()});
      });
      if (bytesPerSecond > 0) {
        this.held = []; let credit = 0, last = now();
        this.pump = setInterval(() => {
          const t = now(); credit = Math.min(credit + (t - last) / 1000 * bytesPerSecond, 8192); last = t;
          while (this.held.length && credit >= this.held[0].bytes) { const {data, bytes} = this.held.shift(); credit -= bytes; if (this.readyState === 1) originalSend.call(this, data); }
        }, 5);
        this.addEventListener('close', () => clearInterval(this.pump));
      }
    }
    send(data) {
      if (!this.relay || !this.held) return originalSend.call(this, data);
      this.held.push({data, bytes: typeof data === 'string' ? new TextEncoder().encode(data).length : data.byteLength});
    }
  };
  probe.say = async (pcmBase64, name) => {
    const {ac, dest} = probe.mic; await ac.resume();
    const raw = Uint8Array.from(atob(pcmBase64), c => c.charCodeAt(0)), pcm = new Int16Array(raw.buffer);
    const buffer = ac.createBuffer(1, pcm.length, 24000), data = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 32768;
    const node = ac.createBufferSource(); node.buffer = buffer; node.connect(dest);
    probe.wire.push({type: 'test.start', name, at: now()});
    await new Promise(resolve => { node.onended = resolve; node.start(); });
    probe.wire.push({type: 'test.end', name, at: now()});
  };
}, {bytesPerSecond: Number(kbps) * 125});

// Whether everything of the places block that should be seen is inside the window and not under the call's controls.
const layout = () => page.evaluate(() => {
  const block = document.querySelector('.board-places');
  if (!block) return null;
  const view = {w: innerWidth, h: innerHeight}, rect = el => el.getBoundingClientRect();
  const controls = [...document.querySelectorAll('#stop, #start, .call-controls, [data-call-controls]')].filter(el => rect(el).width > 0).map(rect);
  const covered = r => controls.some(c => r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top);
  const map = block.querySelector('.board-place-map'), cards = [...block.querySelectorAll('.board-place-cards > *')];
  // The card V is on, else (V has finished) the one the strip shows: the strip stays where V left it.
  const strip = block.querySelector('.board-place-cards'), shown = card => { const a = rect(card), b = rect(strip); return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) / a.width; };
  const focus = cards.find(card => card.dataset.now !== undefined) ?? [...cards].sort((a, b) => shown(b) - shown(a))[0];
  const inside = r => r.left >= -1 && r.right <= view.w + 1 && r.top >= -1 && r.bottom <= view.h + 1;
  const parts = [map, focus, ...(focus ? [...focus.querySelectorAll('a, button')] : [])].filter(Boolean);
  return {view, cards: cards.length, inked: cards.filter(card => card.querySelector('[data-ink="true"]') || card.dataset.ink === 'true').length,
    mapInside: map ? inside(rect(map)) : null, focusInside: focus ? inside(rect(focus)) : null,
    cutOrCovered: parts.filter(el => !inside(rect(el)) || covered(rect(el))).map(el => el.className || el.tagName),
    text: block.innerText.slice(0, 400)};
});

const page = await ctx.newPage(), errors = [], result = {kbps: Number(kbps), model: model || 'default', turns: [], errors};
let callBudget = null;
page.on('pageerror', e => errors.push(e.message));
try {
  await page.goto(entry);
  await page.locator('#start').waitFor({state: 'visible', timeout: 30000});
  await page.waitForFunction(() => !document.querySelector('#start')?.disabled, {}, {timeout: 30000});
  callBudget = reserveCall({model: model || undefined, entryFile, script: 'places-shots', onLimit: () => page.locator('#stop').click({timeout: 2000}).catch(() => {})});
  await page.locator('#start').click();
  await page.waitForFunction(() => document.querySelector('#stop')?.getAttribute('aria-label') === '结束通话', {}, {timeout: 40000});
  await page.waitForTimeout(6000);
  for (const q of questions) {
    await page.evaluate(({pcm, name}) => window.__probe.say(pcm, name), q);
    await page.waitForFunction(() => {
      const p = window.__probe, end = p.wire.findLast(e => e.type === 'test.end').at;
      return p.wire.some(e => e.type === 'audio.done' && e.at > end) && !p.playing;
    }, {}, {timeout: 70000, polling: 200}).catch(() => {});
    // A tool's result follows V's short first line: the answer is over when V has been quiet for a while.
    await page.waitForFunction(() => {
      const p = window.__probe, last = Math.max(0, ...p.wire.filter(e => e.type === 'audio' || e.type === 'audio.done').map(e => e.at));
      return !p.playing && performance.now() - last > 7000;
    }, {}, {timeout: 60000, polling: 250}).catch(() => {});
    const turn = {name: q.name, shots: []};
    turn.firstAudioMs = await page.evaluate(() => { const p = window.__probe, end = p.wire.findLast(e => e.type === 'test.end'); const a = p.wire.find(e => e.type === 'audio' && e.at > end.at); return a ? Math.round(a.at - end.at) : null; });
    for (const size of SIZES) {
      await page.setViewportSize(size); await page.waitForTimeout(1200);
      const file = `${out}/${q.name}-${size.width}x${size.height}.png`;
      await page.screenshot({path: file});
      turn.shots.push({size, file, layout: await layout()});
    }
    await page.setViewportSize(SIZES[1]);
    result.turns.push(turn); console.log(JSON.stringify({name: turn.name, firstAudioMs: turn.firstAudioMs, layouts: turn.shots.map(s => s.layout && {w: s.layout.view.w, cards: s.layout.cards, inked: s.layout.inked, cut: s.layout.cutOrCovered})}));
    await page.waitForTimeout(2500);
  }
} catch (error) {
  result.failure = error.message; console.log(JSON.stringify({failure: error.message}));
} finally {
  await page.locator('#stop').click({timeout: 2000}).catch(() => {});
  await page.waitForTimeout(800);
  callBudget?.finish(result.failure ? 'failed' : 'done');
  await writeFile(`${out}/result.json`, JSON.stringify(result, null, 1), {mode: 0o600});
  await browser.close();
}

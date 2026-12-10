// 主动说话 over the camera, one synthetic call against a Candidate page, run on V (headless Chrome).
// The caller says the rule once ("接下来你读出画面上的数字"), then says nothing and holds up digit cards
// in turn; V should read each new digit on its own. All material is made up: the digit cards are drawn
// (empty.jpg, digit1.jpg …), the rule is a synthesized recording (rule24.pcm, 24 kHz PCM16 mono).
// Synthetic input: this is not an acceptance on a real phone, camera or microphone.
//
//   ENTRY=<file with the entry url> DIR=<folder with the material> PROACTIVE=1|0 DIGITS=1,2,3,4 HOLD=7 GAP=2 \
//   OUT=<folder> RUN=<tag> [SHOT=1] node proactive-digits-eval.cjs
//   with VOICE_CALL_SESSION=<session name> [VOICE_CALL_PURPOSE=…] [VOICE_CALL_MAX_SECONDS=90] (docs/call-budget.md)
// Prints one JSON line per event and a final {type:"summary"} line (also appended to OUT/summary.jsonl).
// The page itself keeps the call alive (its heartbeat); the entry token is exchanged once and the
// cookie kept beside the material (storage.private.json), as /api/access is rate limited.
const fs = require('node:fs'), path = require('node:path');
const {chromium} = require(process.env.PW || '/opt/openclaw-2026.9.1-v/openclaw/node_modules/playwright-core');
const dir = process.env.DIR || __dirname, out = process.env.OUT || dir, run = process.env.RUN || String(Date.now());
const DIGITS = (process.env.DIGITS || '1,2,3,4').split(',').map(Number);
const HOLD = Number(process.env.HOLD || 7) * 1000, GAP = Number(process.env.GAP || 2) * 1000;
const PROACTIVE = process.env.PROACTIVE !== '0';
const NUMERALS = '零一二三四五六七八九';
(async () => {
  const browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox']});
  const ctx = await browser.newContext({permissions: ['microphone', 'camera'], viewport: {width: 390, height: 844}, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'});
  const jar = path.join(dir, 'storage.private.json');
  if (fs.existsSync(jar)) await ctx.addCookies(JSON.parse(fs.readFileSync(jar)).cookies);
  const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  const started = Date.now(); let opened = false, callBudget = null;
  const events = [], replies = [], bursts = []; let lastAudio = 0, scene = null, sceneAt = 0, ended = false;
  const print = (type, fields = {}) => { const line = {ms: Date.now() - started, type, ...fields}; events.push(line); console.log(JSON.stringify(line)); };
  const scenes = Object.fromEntries(['empty', ...DIGITS.map(d => 'digit' + d)].map(n => [n, fs.readFileSync(path.join(dir, n + '.jpg')).toString('base64')]));
  await page.addInitScript(({scenes}) => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const images = Object.fromEntries(Object.entries(scenes).map(([k, b64]) => { const im = new Image(); im.src = 'data:image/jpeg;base64,' + b64; return [k, im]; }));
    let output, ac; window.qaScene = 'empty';
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (constraints.video && !constraints.audio) {
        const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
        const draw = () => canvas.getContext('2d').drawImage(images[window.qaScene], 0, 0);
        draw(); const stream = canvas.captureStream(10), timer = setInterval(draw, 100);
        stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer), {once: true}); return stream;
      }
      if (constraints.audio && !constraints.video) {
        ac = new AudioContext({sampleRate: 24000}); await ac.resume(); output = ac.createMediaStreamDestination();
        const silence = ac.createConstantSource(); silence.offset.value = 0; silence.connect(output); silence.start();
        return output.stream;
      }
      return get(constraints);
    };
    window.qaSay = async b64 => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const arr = new Int16Array(bytes.buffer), buf = ac.createBuffer(1, arr.length, 24000);
      buf.copyToChannel(Float32Array.from(arr, v => v / 32768), 0);
      const s = ac.createBufferSource(); s.buffer = buf; s.connect(output); await ac.resume();
      await new Promise(resolve => { s.onended = resolve; s.start(); });
    };
  }, {scenes});
  page.on('pageerror', e => print('pageerror', {message: String(e.message).slice(0, 200)}));
  page.on('request', q => { if (q.url().includes('/api/proactive')) print('proactive.request'); });
  // Camera frames the page sent, and how many the service took (direct) or turned away.
  const frames = {sent: 0, taken: 0, refused: 0};
  // One frame of each scene as the page sent it (SHOT=1), to see what the model was shown.
  const kept = new Set();
  page.on('request', q => { if (!process.env.SHOT || !q.url().includes('/api/reference-image') || kept.has(scene)) return; kept.add(scene);
    const body = q.postDataBuffer(); if (body) fs.writeFileSync(path.join(out, run + '-sent-' + (scene ?? 'start') + '.jpg'), body); });
  page.on('response', async r => { if (!r.url().includes('/api/reference-image')) return; frames.sent++;
    try { if ((await r.json()).direct === true) frames.taken++; else frames.refused++; } catch { frames.refused++; } });
  page.on('websocket', ws => ws.on('framereceived', v => { try {
    const e = JSON.parse(v.payload);
    // V's voice in bursts (a new one after 400 ms without audio). A line's text can come before or after its audio,
    // so a line is put to the scene showing when it came, and timed from that scene to the first burst in it.
    if (e.type === 'audio') { const now = Date.now(); if (now - lastAudio > 400) { bursts.push(now); print('v.audio', {scene, afterSceneMs: sceneAt ? now - sceneAt : null}); } lastAudio = now; }
    if (e.type === 'transcript' && e.final) {
      print('transcript', {role: e.role, text: e.text});
      if (e.role === 'assistant') {
        const now = Date.now(), first = bursts.find(at => at >= sceneAt && at <= now + 1000) ?? now;
        replies.push({text: e.text, scene, firstAudioAfterSceneMs: sceneAt ? Math.min(first, now) - sceneAt : null, at: now});
      }
    }
    if (['ready', 'error', 'call.ended'].includes(e.type)) { print(e.type, {message: e.message}); if (e.type === 'call.ended') ended = true; }
  } catch {} }));
  const show = async name => { scene = name; sceneAt = Date.now(); await page.evaluate(n => { window.qaScene = n; }, name); print('scene', {name}); };
  let failure = null, switchState = null;
  try {
    const url = new URL(fs.readFileSync(process.env.ENTRY, 'utf8').trim());
    if (fs.existsSync(jar)) url.hash = '';
    await page.goto(url.href, {waitUntil: 'domcontentloaded', timeout: 45000});
    await page.locator('#modelTrigger').waitFor({timeout: 30000});
    fs.writeFileSync(jar, JSON.stringify(await ctx.storageState()), {mode: 0o600});
    await page.locator('#modelTrigger').click();
    await page.getByRole('menuitemradio', {name: '豆包 SeedRealtime 1.0'}).click();
    if (await page.locator('#stop:visible').count()) throw Error('candidate busy');
    // The shared daily minute budget (call-budget.mjs, docs/call-budget.md); the call is ended at its cap.
    const {reserveCall} = await import('./call-budget.mjs');
    callBudget = reserveCall({model: 'seedrealtime', entryFile: process.env.ENTRY, script: 'proactive-digits-eval', onLimit: () => page.locator('#stop').click({timeout: 2000}).catch(() => {})});
    await page.locator('#start').click(); opened = true;
    await page.waitForFunction(() => !!document.querySelector('#stop:not([hidden])'), null, {timeout: 30000});
    // The greeting.
    for (let i = 0; i < 60 && !(replies.length && Date.now() - lastAudio > 1000); i++) await page.waitForTimeout(250);
    await page.waitForTimeout(800);
    await page.getByRole('button', {name: '分享相机', exact: true}).click();
    await page.waitForFunction(() => document.querySelector('.photo-camera[data-sharing=true]'), null, {timeout: 20000});
    print('camera.sharing');
    const toggle = page.locator('.camera-live');
    if (PROACTIVE) {
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
      await page.waitForFunction(() => document.querySelector('.camera-live[aria-pressed=true]'), null, {timeout: 15000});
      print('proactive.on');
    } else if (await toggle.count() && await toggle.getAttribute('aria-pressed') === 'true') {
      await toggle.click();
      await page.waitForFunction(() => document.querySelector('.camera-live[aria-pressed=false]'), null, {timeout: 15000});
    }
    switchState = await toggle.count() ? await toggle.getAttribute('aria-pressed') : 'absent';
    if (process.env.SHOT) await page.screenshot({path: path.join(out, run + '-camera.png')});
    await page.waitForTimeout(2500);
    print('rule.start');
    await page.evaluate(b64 => window.qaSay(b64), fs.readFileSync(path.join(dir, 'rule24.pcm')).toString('base64'));
    print('rule.end');
    const ruleEnd = Date.now();
    // V answers the rule; then the cards.
    for (let i = 0; i < 40 && !(replies.some(r => r.at > ruleEnd) && Date.now() - lastAudio > 1000); i++) await page.waitForTimeout(250);
    await page.waitForTimeout(1500);
    for (const d of DIGITS) {
      await show('digit' + d);
      await page.waitForTimeout(HOLD);
      if (process.env.SHOT && d === DIGITS[0]) await page.screenshot({path: path.join(out, run + '-digit.png')});
      if (GAP) { await show('empty'); await page.waitForTimeout(GAP); }
      if (ended) break;
    }
    await page.waitForTimeout(4000);
    // Closing the camera turns 主动说话 off again.
    await page.getByRole('button', {name: '关闭相机分享'}).click();
    await page.waitForTimeout(1500);
  } catch (error) { failure = String(error.message).replace(/access=[^\s&#]+/g, 'access=…').slice(0, 300); print('failure', {message: failure}); }
  finally {
    if (opened) await page.locator('#stop').click({timeout: 2500}).catch(() => {});
    callBudget?.finish();
    const read = DIGITS.map(d => {
      const r = replies.find(x => x.scene === 'digit' + d && new RegExp(`${d}|${NUMERALS[d]}`).test(x.text));
      return {digit: d, read: Boolean(r), latencyMs: r?.firstAudioAfterSceneMs ?? null, text: r?.text ?? null};
    });
    const summary = {run, proactive: PROACTIVE, switchState, failure, ended, frames, read, readCount: read.filter(r => r.read).length, replies: replies.map(r => ({scene: r.scene, text: r.text, ms: r.firstAudioAfterSceneMs}))};
    print('summary', summary);
    fs.appendFileSync(path.join(out, 'summary.jsonl'), JSON.stringify({at: new Date().toISOString(), ...summary}) + '\n');
    await browser.close();
  }
})();

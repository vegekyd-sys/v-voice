// One synthetic call against a Candidate page (run on V, headless Chrome): the caller shares the camera, holds up a
// made-up card with small print, and asks V to read it out. Measures what the page sent (frames by kind, bytes,
// upload time) and whether V read the card right. Run it against the branch and against main to compare.
// All material is made up (scripts/candidate/frame-readability-material.py with FR_MASTER=1): the room, the cards,
// their codes and phrases; the question is a synthesized recording (ask24.pcm, 24 kHz PCM16 mono).
// Synthetic input: this is not an acceptance on a real phone, camera, uplink or microphone.
//
//   ENTRY=<file with the entry url> DIR=<material> CARD=master-s09-0.jpg HOLD=5 OUT=<folder> RUN=<tag> node frame-detail-eval.cjs
// Prints one JSON line per event and a final {type:"summary"} line (also appended to OUT/summary.jsonl).
// The page keeps the call alive itself (its heartbeat); the entry token is exchanged once and the cookie kept beside
// the material (storage-<host>.private.json), as /api/access is rate limited.
const fs = require('node:fs'), path = require('node:path');
const {chromium} = require(process.env.PW || '/opt/openclaw-2026.9.1-v/openclaw/node_modules/playwright-core');
const dir = process.env.DIR || __dirname, out = process.env.OUT || dir, run = process.env.RUN || String(Date.now());
const MODEL = process.env.MODEL || 'SeedRealtime';
const FRONT=process.env.FRONT==='1';
const CARD = process.env.CARD || 'master-s09-0.jpg', HOLD = Number(process.env.HOLD || 5) * 1000;
const truth = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).find(c => c.file.endsWith(CARD.replace(/^master-/, '')));
const DIGIT = {零: '0', 〇: '0', 一: '1', 幺: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9'};
const digits = text => String(text).replace(/[零〇一幺二两三四五六七八九]/gu, c => DIGIT[c]).replace(/\D/gu, '');
const han = text => String(text).replace(/[^\p{Script=Han}]/gu, '');
(async () => {
  const browser = await chromium.launch({executablePath: '/usr/bin/google-chrome', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox']});
  const ctx = await browser.newContext({permissions: ['microphone', 'camera'], viewport: {width: 390, height: 844}, isMobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'});
  const url = new URL(fs.readFileSync(process.env.ENTRY, 'utf8').trim());
  const jar = path.join(dir, `storage-${url.host.replace(/[^a-z0-9.-]/giu, '')}.private.json`);
  if (fs.existsSync(jar)) await ctx.addCookies(JSON.parse(fs.readFileSync(jar)).cookies);
  const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  const started = Date.now(); let opened = false;
  const replies = []; let asked = 0, cameraOn = 0;
  const print = (type, fields = {}) => console.log(JSON.stringify({ms: Date.now() - started, type, ...fields}));
  const scenes = Object.fromEntries([['room', 'room.jpg'], ['card', CARD]].map(([k, f]) => [k, fs.readFileSync(path.join(dir, f)).toString('base64')]));
  await page.addInitScript(({scenes,old,front}) => {
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const images = Object.fromEntries(Object.entries(scenes).map(([k, b64]) => { const im = new Image(); im.src = 'data:image/jpeg;base64,' + b64; return [k, im]; }));
    let output, ac; window.qaScene = 'room';
    if(front)navigator.mediaDevices.enumerateDevices=async()=>['user','environment'].map(deviceId=>({kind:'videoinput',deviceId}));
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (constraints.video && !constraints.audio) {
        // A phone held upright: 1080 x 1440 is the 3:4 part of its 1080 x 1920 picture.
        const canvas = document.createElement('canvas'); canvas.width = 1080; canvas.height = 1440;
        const draw = () => { const im = images[window.qaScene]; if (im.complete) canvas.getContext('2d').drawImage(im, 0, 0, 1080, 1440); };
        draw(); const stream = canvas.captureStream(10), timer = setInterval(draw, 100);
        if(front){const track=stream.getVideoTracks()[0],settings=track.getSettings.bind(track);
          track.getSettings=()=>({...settings(),facingMode:constraints.video.facingMode?.ideal||'environment'});}
        stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer), {once: true}); return stream;
      }
      if (constraints.audio && !constraints.video) {
        ac = new AudioContext({sampleRate: 24000}); await ac.resume(); output = ac.createMediaStreamDestination();
        const silence = ac.createConstantSource(); silence.offset.value = 0; silence.connect(output); silence.start();
        return output.stream;
      }
      return get(constraints);
    };
    // What the page uploads as camera frames (a Blob body, which the browser's request log does not carry): kind and size.
    window.qaFrames = [];
    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = String(input?.url ?? input);
      if (!url.includes('/api/reference-image') || !(init?.body instanceof Blob)) return send(input, init);
      const head = new Uint8Array(await init.body.slice(0, 64).arrayBuffer());
      const kind = head[3] === 0xfe ? (/v-frame:(\w+)/.exec(String.fromCharCode(...head.subarray(6)))?.[1] ?? 'live') : 'live';
      const at = performance.now(), row = {kind, bytes: init.body.size, still: url.includes('still=1')};
      row.previewMirrored=head[3]===0xfe&&/:m\b/.test(String.fromCharCode(...head));
      window.qaFrames.push(row);
      if(front&&kind!=='same'&&window.qaScene==='card'){
        const stream=new Uint8Array(await init.body.arrayBuffer());
        window.qaLastCamera=[...stream];
      }
      if(old && kind === 'detail'){
        // A web control where only the live feed reaches the model.
        row.status=409;
        return new Response('{}',{status:409});
      }
      const response = await send(input, init);
      row.tookMs = Math.round(performance.now() - at); row.status = response.status;
      return response;
    };
    window.qaSay = async b64 => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const arr = new Int16Array(bytes.buffer), buf = ac.createBuffer(1, arr.length, 24000);
      buf.copyToChannel(Float32Array.from(arr, v => v / 32768), 0);
      const s = ac.createBufferSource(); s.buffer = buf; s.connect(output); await ac.resume();
      await new Promise(resolve => { s.onended = resolve; s.start(); });
    };
  }, {scenes,old:process.env.LIVE_ONLY==='1',front:FRONT});
  page.on('pageerror', e => print('pageerror', {message: String(e.message).slice(0, 200)}));
  let frames = [];
  page.on('websocket', ws => ws.on('framereceived', v => { try {
    const e = JSON.parse(v.payload);
    if (e.type === 'transcript' && e.final) { print('transcript', {role: e.role, text: e.text}); if (e.role === 'assistant') replies.push({text: e.text, at: Date.now()}); }
    if (['ready', 'error', 'call.ended'].includes(e.type)) print(e.type, {message: e.message});
  } catch {} }));
  let failure = null, heard = '';
  try {
    if (fs.existsSync(jar)) url.hash = '';
    await page.goto(url.href, {waitUntil: 'domcontentloaded', timeout: 45000});
    await page.locator('#modelTrigger').waitFor({timeout: 30000});
    fs.writeFileSync(jar, JSON.stringify(await ctx.storageState()), {mode: 0o600});
    await page.locator('#modelTrigger').click();
    await page.getByRole('menuitemradio', {name: MODEL==='Gemini' ? /Gemini 4 Live/u : /SeedRealtime/u}).click();
    if (await page.locator('#stop:visible').count()) throw Error('candidate busy');
    await page.locator('#start').click(); opened = true;
    await page.waitForFunction(() => !!document.querySelector('#stop:not([hidden])'), null, {timeout: 30000});
    for (let i = 0; i < 60 && !replies.length; i++) await page.waitForTimeout(250);
    await page.waitForTimeout(2500);
    await page.getByRole('button', {name: '分享相机', exact: true}).click();
    await page.waitForFunction(() => document.querySelector('.photo-camera[data-sharing=true]'), null, {timeout: 20000});
    if(FRONT){
      await page.getByRole('button',{name:'翻转镜头'}).click();
      await page.locator('.photo-camera[data-mirrored=true][data-sharing=true]').waitFor();
    }
    cameraOn = Date.now(); print('camera.sharing',{front:FRONT});
    await page.waitForTimeout(3000);
    await page.evaluate(() => { window.qaScene = 'card'; }); print('scene', {name: 'card'});
    await page.waitForTimeout(HOLD);
    if(process.env.SCREENSHOT==='1')await page.locator('.photo-camera').screenshot({path:path.join(out,run+'-camera.png')});
    if(FRONT){
      const frame=await page.evaluate(()=>window.qaLastCamera);
      if(frame)fs.writeFileSync(path.join(out,run+'-wire.jpg'),Buffer.from(frame),{mode:0o600});
    }
    print('ask.start'); asked = Date.now();
    await page.evaluate(b64 => window.qaSay(b64), fs.readFileSync(path.join(dir, 'ask24.pcm')).toString('base64'));
    print('ask.end');
    // V's answer: what it says until it has been quiet for 3 s (or 25 s).
    for (let i = 0; i < 100; i++) { await page.waitForTimeout(250); const last = replies.filter(r => r.at > asked).at(-1); if (last && Date.now() - last.at > 3000) break; }
    heard = replies.filter(r => r.at > asked).map(r => r.text).join(' ');
  } catch (e) { failure = String(e.message).slice(0, 200); print('failure', {message: failure}); }
  const cameraMs = Date.now() - cameraOn;
  try { frames = (await page.evaluate(() => window.qaFrames)).map(f => ({...f, taken: f.status === 200})); for (const f of frames) print('frame', f); } catch {}
  if (opened) { try { await page.locator('#stop').click({timeout: 5000}); await page.waitForTimeout(1500); } catch {} }
  await browser.close();
  const byKind = {};
  for (const f of frames) { const k = byKind[f.kind] ??= {n: 0, bytes: 0, taken: 0, tookMs: []}; k.n++; k.bytes += f.bytes; k.taken += f.taken; k.tookMs.push(f.tookMs); }
  for (const k of Object.values(byKind)) { k.meanKB = Math.round(k.bytes / k.n / 102.4) / 10; k.medianTookMs = k.tookMs.sort((a, b) => a - b)[k.tookMs.length >> 1]; delete k.tookMs; }
  const total = frames.reduce((n, f) => n + f.bytes, 0);
  const summary = {type: 'summary', run, model:MODEL, card: CARD, failure, heard, codeRead: truth ? digits(heard).includes(truth.code) : null,
    phraseRead: truth ? han(heard).includes(truth.phrase) : null, truth: truth && {code: truth.code, phrase: truth.phrase, share: truth.share},
    frames: byKind, cameraSeconds: Math.round(cameraMs / 1000), uplinkKBps: cameraMs > 0 ? Math.round(total / cameraMs * 1000 / 102.4) / 10 : null};
  console.log(JSON.stringify(summary));
  fs.appendFileSync(path.join(out, 'summary.jsonl'), JSON.stringify(summary) + '\n');
})();

import {scriptedUltra} from '../../scripts/candidate/scripted-ultra.mjs';
import {createUltraChat} from '../realtime-direct-tools/ultra-voice-provider.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { createLiveH5Server } from "./server.mjs";
import { GPT_LIVE_PERSONAL_SESSION_KEY } from "./personal-session.mjs";
import { createVoiceAccess, REMEMBERED_TTL_MS } from "./access.mjs";

const token = "private-test-token-with-at-least-32-characters";
const origin = "https://openclaw.tianyi.live";
async function fixture(t, options = {}) {
  const calls = [];
  let id = 0;
  const bridge = createLiveH5Server({ basePath: "/voice", publicOrigin: origin, accessToken: token,
    ...options, gateway: { ownerWorkspace:options.ownerWorkspace, labTools:options.labTools, request: async (method, params) => {
      calls.push({ method, params });
      if (options.request) return options.request(method, params);
      return method === "talk.client.create" ? { voiceSessionId: `voice-${++id}`, model: "gpt-live-1-codex", transport: "webrtc", offerUrl: "/plugins/openai/realtime/calls", clientSecret: "server-only" } : { ok: true };
    } }, offer: async () => "v=0\r\nanswer" });
  await new Promise(resolve => bridge.server.listen(0, "127.0.0.1", resolve));
  t.after(() => bridge.dispose());
  const url = `http://127.0.0.1:${bridge.server.address().port}`;
  const request = (path, cookie, body, extra = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(url + path, { method: body === undefined ? "GET" : "POST",
      headers: { host: new URL(origin).host, origin, ...(cookie ? { cookie } : {}), "content-type": "application/json", ...extra } },
      response => resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers })));
    req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const visitor = async () => {
    const response = await request("/voice/api/access", "", { access: token });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /Path=\/voice\/; HttpOnly; SameSite=Strict; Max-Age=31536000; Secure/u);
    return cookie.split(";", 1)[0];
  };
  return { bridge, calls, request, visitor };
}

test('a fresh phone link prepares libopus before fragment login without exposing a status',async t=>{
  const f=await fixture(t,{directVoice:{dispose(){}}});
  const page=await f.request('/voice/?entry=tianyi');
  const html=await page.text();
  assert.equal(page.status,200);
  assert.equal(page.headers.get('cache-control'),'no-store');
  assert.equal(page.headers.get('content-encoding'),null);
  assert.doesNotMatch(html,/id="voiceEntryStatus"/);
  assert.equal(html.includes(token),false);
  assert.match(html,/<link rel="modulepreload"[^>]+data-phone-opus>/);
  assert.doesNotMatch(html,/<link[^>]+decoder\.wasm/);
  assert.equal((await f.request('/voice/api/status?entry=tianyi')).status,401);
  assert.deepEqual(f.calls,[]);
});

test("the current page is personal; it keeps link access and cannot open a public session", async t => {
  const f = await fixture(t);
  const page = await f.request("/voice/");
  assert.equal(page.headers.get("set-cookie"), null);
  assert.equal((await f.request("/voice/api/status")).status, 401);
  assert.equal((await f.request("/voice/?entry=visitor")).status, 404);
  const owner = await f.visitor();
  const ownerCall = await (await f.request("/voice/api/session", owner, { entry: "visitor", speaker: "other", sessionKey: "agent:makaron:main" })).json();
  const creates = f.calls.filter(row => row.method === "talk.client.create");
  assert.equal(creates[0].params.sessionKey, GPT_LIVE_PERSONAL_SESSION_KEY);
  assert.equal((await f.request("/voice/api/session?entry=visitor", owner, {})).status, 404);
  assert.equal((await (await f.request("/voice/api/status?entry=tianyi", owner)).json()).activeCall, true);
  const samePage = await f.request("/voice/", owner);
  assert.equal(samePage.headers.get("set-cookie"), null);
  assert.equal((await f.request("/voice/api/close?entry=tianyi", owner, ownerCall)).status, 200);
});

test("original /voice/ path serves assets without creating a call and protects all APIs", async t => {
  const f = await fixture(t);
  const redirect = await f.request("/voice"); assert.equal(redirect.status, 308); assert.equal(redirect.headers.get("location"), "/voice/");
  for (const name of ["", "app.js", "styles.css", "events.mjs", "assets/v-idle-nohat-20260922.png"]) assert.equal((await f.request(`/voice/${name}`)).status, 200);
  assert.equal((await f.request("/api/status")).status, 404);
  assert.equal((await f.request("/voice/api/status?entry=tianyi")).status, 401);
  assert.equal((await f.request("/voice/api/access", "", { access: "wrong" })).status, 403);
  assert.equal((await f.request("/voice/api/access", "", { access: token }, { origin: "https://other.example" })).status, 403);
  assert.equal((await f.request("/voice/api/access", "", { access: token }, { origin: "" })).status, 403);
  assert.equal(f.calls.length, 0);
});

test('iOS interface release is public static UI, uncached and does not authorize a call',async t=>{
  const f=await fixture(t);
  const response=await f.request('/voice/ios-shell-release.json');
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(response.headers.get('set-cookie'),null);
  const release=await response.json();assert.equal(release.schema,1);assert.ok(release.files.length>50);
  assert.ok(release.files.every(file=>!file.path.startsWith('api/')));
  assert.equal(f.calls.length,0);
  assert.equal((await f.request('/voice/api/session','',{})).status,401);
});

test("redial keeps the group conversation but gets a new voice owner; another device cannot replace or close it", async t => {
  const f = await fixture(t);
  const payload = `${"a".repeat(32)}.${Date.now() + 60000}`;
  const oldCookie = `v_voice_access=${payload}.${createHmac("sha256", token).update(payload).digest("base64url")}`;
  assert.equal((await f.request("/voice/api/status?entry=tianyi", oldCookie)).status, 200);
  const second = await f.visitor();
  const a = await (await f.request("/voice/api/session?entry=tianyi", oldCookie, {})).json();
  assert.equal((await f.request("/voice/api/session?entry=tianyi", second, {})).status, 409);
  const creates = f.calls.filter(row => row.method === "talk.client.create");
  assert.equal(creates.length, 1);
  assert.equal((await f.request("/voice/api/close?entry=tianyi", second, { voiceSessionId: a.voiceSessionId })).status, 409);
  assert.equal((await f.request("/voice/api/close?entry=tianyi", oldCookie, a)).status, 200);
  const redial = await (await f.request("/voice/api/session?entry=tianyi", oldCookie, {})).json();
  assert.notEqual(redial.voiceSessionId, a.voiceSessionId);
  assert.equal(f.calls.filter(row => row.method === "talk.client.create")[1].params.sessionKey, creates[0].params.sessionKey);
  assert.equal(creates[0].params.sessionKey, GPT_LIVE_PERSONAL_SESSION_KEY);
  assert.equal((await f.request("/voice/api/close?entry=tianyi", oldCookie, a)).status, 200);
  assert.equal((await (await f.request("/voice/api/status?entry=tianyi", oldCookie)).json()).activeCall, true);
});

test("global admission counts a pending reservation and never evicts someone else's call", async t => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { maxActiveSessions: 1, maxActiveSessionsPerIp: 1, request: async method => {
    if (method === "talk.client.create") { began(); await held; return { voiceSessionId: "voice-held", model: "gpt-live-1-codex", transport: "webrtc", offerUrl: "/plugins/openai/realtime/calls" }; }
    return { ok: true };
  } });
  const a = await f.visitor(), b = await f.visitor();
  const first = f.request("/voice/api/session?entry=tianyi", a, {}); await started;
  assert.equal((await f.request("/voice/api/session?entry=tianyi", b, {})).status, 409);
  assert.equal((await f.request("/voice/api/session?entry=tianyi", a, {})).status, 409);
  release(); assert.equal((await first).status, 200);
  assert.equal(f.calls.filter(row => row.method === "talk.client.create").length, 1);
});

test("SSE tool events only reach the cookie owning the voice session", async t => {
  const f = await fixture(t), a = await f.visitor(), b = await f.visitor();
  const voiceA = await (await f.request("/voice/api/session?entry=tianyi", a, {})).json();
  const readerA = (await f.request("/voice/api/events?entry=tianyi", a)).body.getReader();
  const readerB = (await f.request("/voice/api/events?entry=tianyi", b)).body.getReader();
  await readerA.read(); await readerB.read();
  f.bridge.emit({ event: "talk.event", payload: { voiceSessionId: voiceA.voiceSessionId, talkEvent: { type: "tool.call", callId: "only-a" } } });
  const textA = new TextDecoder().decode((await readerA.read()).value);
  assert.match(textA, /only-a/u); assert.doesNotMatch(textA, /only-b/u);
  assert.equal(await Promise.race([readerB.read().then(() => "leaked"), new Promise(resolve => setTimeout(() => resolve("quiet"), 30))]), "quiet");
  await readerA.cancel(); await readerB.cancel();
});

test('first-frame styles are exact and only verified cookies receive an entry hint',async t=>{
 const f=await fixture(t);
 const anonymous=await f.request('/voice/');const publicHtml=await anonymous.text();
 assert.equal(anonymous.headers.get('cache-control'),'no-store');
 assert.match(publicHtml,/<style data-voice-entry>/u);
 assert.doesNotMatch(publicHtml,/id="voiceEntryStatus"/u);
 const css=await (await f.request('/voice/styles.css')).text();
 assert.equal(publicHtml.split('<style data-voice-entry>')[1].split('</style>')[0],css);
 const cookie=await f.visitor();
 const html=await (await f.request('/voice/',cookie)).text();
 const hint=JSON.parse(html.match(/id="voiceEntryStatus">([^<]+)<\/script>/u)[1]);
 assert.equal(hint.accessContext.entryKind,'fixed');
 assert.equal(hint.accessContext.mode,'connected');
 const {accessContext,...legacyHint}=hint;
 assert.deepEqual(legacyHint,{ready:true,preview:false,defaultModel:'gpt-live',conversation:{name:'我的 V',kind:'group',replySync:false,accountLabel:'预配置账号',entryKind:'fixed',scopeNote:'账号、通话人和会话由此入口预配置；切换浏览器账号不会替换它们。'},iosBindingAvailable:true,models:[{id:'gpt-live',label:'GPT Live One',available:true,nativeTransport:'webrtc'}]});
 assert.doesNotMatch(html,new RegExp(token));
 const denied=await (await f.request('/voice/',cookie+'broken')).text();
 assert.doesNotMatch(denied,/id="voiceEntryStatus"/u);
 assert.equal((await f.request('/voice/api/session',cookie+'broken',{})).status,401);
 assert.equal(f.calls.length,0);
});

test('pre-generated listening samples require entry access and never create a voice session',async t=>{
 const accesses=[];const f=await fixture(t,{listening:{manifest:{schema:'voice-listening-v1',clips:[{id:'clip'}]},audio:async(id,range)=>{accesses.push({id,range});return id==='clip'?{status:206,headers:{'content-type':'audio/wav','content-range':'bytes 0-3/10','content-length':'4'},body:Buffer.from('RIFF')}:null;}}});
 assert.equal((await f.request('/voice/api/comparison')).status,401);assert.equal((await f.request('/voice/api/comparison/audio/clip')).status,401);assert.equal(accesses.length,0);
 const cookie=await f.visitor();assert.equal((await f.request('/voice/api/comparison',cookie)).status,200);
 const audio=await f.request('/voice/api/comparison/audio/clip',cookie,undefined,{range:'bytes=0-3'});assert.equal(audio.status,206);assert.equal(await audio.text(),'RIFF');assert.deepEqual(accesses,[{id:'clip',range:'bytes=0-3'}]);
 assert.equal((await f.request('/voice/api/comparison/audio/unknown',cookie)).status,404);assert.equal(f.calls.length,0);
});
test('candidate release notes are opt-in, inert JSON and preserve hosted admission',async t=>{
 const release={version:'linux-candidate',date:'2026-10-18',title:'Linux candidate',items:['A </script> tag stays text']};
 const f=await fixture(t,{candidateRelease:release});const html=await(await f.request('/voice/')).text();
 const raw=html.match(/id="voiceCandidateRelease">([^<]+)<\/script>/u)[1];
 assert.deepEqual(JSON.parse(raw),release);assert.doesNotMatch(raw,/<\/script>/u);
 assert.equal((await f.request('/voice/api/status')).status,401);
 const normal=await fixture(t);assert.doesNotMatch(await(await normal.request('/voice/')).text(),/id="voiceCandidateRelease"/u);
});

test("a camera device's photo upload reaches the device endpoint outside the page path, only on the public host", async t => {
  const uploads = [];
  const deviceEndpoint = { path: "/device/voice", otaPath: null, visionPath: "/device/vision", activeCalls: () => 0, busy: () => false, dispose: async () => {},
    handleVision: (req, res) => { uploads.push(req.headers.host); res.writeHead(200, { "content-type": "application/json" }); res.end('{"success":true,"result":"ok"}'); } };
  const f = await fixture(t, { deviceEndpoint });
  // Firmware sends no browser Origin and may omit the port from Host.
  const upload = await f.request("/device/vision", "", {}, { origin: "", host: new URL(origin).hostname });
  assert.equal(upload.status, 200);
  assert.deepEqual(await upload.json(), { success: true, result: "ok" });
  assert.equal((await f.request("/device/vision", "", {}, { host: "attacker.example" })).status, 403);
  assert.equal(uploads.length, 1);
});


test('a retired direct transport releases its visitor lock before heartbeat expiry, without evicting a live or cleanup-pending call',async t=>{
 const live=new Set();let id=0;const directVoice={models:()=>[{id:'seeduplex',available:true}],reserve:async()=>{const voiceSessionId='direct-'+(++id);live.add(voiceSessionId);return {voiceSessionId,transport:'gateway-relay'};},hasSession:id=>live.has(id),close:async id=>live.delete(id),dispose:async()=>{}};
 const f=await fixture(t,{directVoice}),a=await f.visitor(),b=await f.visitor();
 const old=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 assert.equal((await f.request('/voice/api/session?entry=tianyi',b,{model:'seeduplex'})).status,409);
 // The transport has finished its own cleanup, while the dead phone cannot POST close.
 live.delete(old.voiceSessionId);
 const status=await(await f.request('/voice/api/status?entry=tianyi',a)).json();assert.equal(status.activeCall,false);assert.equal(status.releaseReadiness.activeCalls,0);
 const next=await(await f.request('/voice/api/session?entry=tianyi',b,{model:'seeduplex'})).json();assert.notEqual(next.voiceSessionId,old.voiceSessionId);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,old)).status,200);
 assert(live.has(next.voiceSessionId));
});

test('a direct call with no API request for 45 s ends as heartbeat-timeout, not as a hang-up',async t=>{
 // A client that dials and keeps its socket busy but never sends a heartbeat is ended by the 15 s sweep.
 t.mock.timers.enable({apis:['setInterval','Date'],now:Date.now()});
 const live=new Set(),closes=[];let id=0;
 const directVoice={models:()=>[{id:'seeduplex',available:true}],reserve:async()=>{const voiceSessionId='idle-'+(++id);live.add(voiceSessionId);return {voiceSessionId,transport:'gateway-relay'};},hasSession:id=>live.has(id),close:async(id,why)=>{closes.push([id,why]);live.delete(id);},dispose:async()=>{}};
 const f=await fixture(t,{directVoice}),a=await f.visitor();
 const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
 // One sweep at a time, each finished before the next, as 15 s apart in service.
 const advance=async ms=>{for(let at=0;at<ms;at+=15000){t.mock.timers.tick(15000);await settle();}};
 const call=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 await advance(30000);
 assert.equal((await f.request('/voice/api/heartbeat?entry=tianyi',a,call)).status,200);
 await advance(45000);
 assert.deepEqual(closes,[],'A heartbeat 45 s ago keeps the call');
 await advance(15000);
 assert.deepEqual(closes,[[call.voiceSessionId,'heartbeat-timeout']]);
 const next=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,next)).status,200);
 assert.deepEqual(closes.at(-1),[next.voiceSessionId,'requested'],'A hang-up keeps its own reason');
});

test('close acknowledges only this visitor\'s confirmed retired call and never closes a newer owner',async t=>{
 const live=new Set(),closes=[];let id=0;
 const directVoice={models:()=>[{id:'seeduplex',available:true}],reserve:async()=>{const voiceSessionId='retired-'+(++id);live.add(voiceSessionId);return {voiceSessionId,transport:'gateway-relay'};},hasSession:id=>live.has(id),close:async id=>{closes.push(id);live.delete(id);},dispose:async()=>{}};
 const f=await fixture(t,{directVoice}),a=await f.visitor(),b=await f.visitor();
 const old=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 // Socket cleanup completed before the native app's later HTTP close arrives.
 live.delete(old.voiceSessionId);
 for(let i=0;i<2;i++)assert.equal((await f.request('/voice/api/close?entry=tianyi',a,old)).status,200);
 assert.deepEqual(closes,[],'Already retired transport must not be closed again');
 assert.equal((await f.request('/voice/api/close?entry=tianyi',b,old)).status,409);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,{voiceSessionId:'unknown'})).status,409);
 assert.equal((await f.request('/voice/api/heartbeat?entry=tianyi',a,old)).status,409);
 const next=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,old)).status,200);
 assert(live.has(next.voiceSessionId));assert.deepEqual(closes,[]);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,next)).status,200);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,next)).status,200);
 assert.deepEqual(closes,[next.voiceSessionId]);
});

test('a failed direct cleanup remains owned and cannot receive an already-closed acknowledgement',async t=>{
 const live=new Set();let closes=0;
 const directVoice={models:()=>[{id:'seeduplex',available:true}],reserve:async()=>{live.add('pending');return {voiceSessionId:'pending',transport:'gateway-relay'};},hasSession:id=>live.has(id),close:async id=>{if(++closes===1)throw Error('cleanup failed');live.delete(id);},dispose:async()=>{}};
 const f=await fixture(t,{directVoice}),a=await f.visitor(),b=await f.visitor();
 const owner=await(await f.request('/voice/api/session?entry=tianyi',a,{model:'seeduplex'})).json();
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owner)).status,500);
 assert.equal((await f.request('/voice/api/session?entry=tianyi',b,{model:'seeduplex'})).status,409);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owner)).status,200);
 assert.equal(closes,2,'Failed cleanup must be retried, not acknowledged from the completed-call cache');
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owner)).status,200);
 assert.equal(closes,2);
});

test('completed-close acknowledgements expire and retain at most four IDs per visitor',async t=>{
 const f=await fixture(t),a=await f.visitor(),owners=[];
 for(let i=0;i<5;i++){
  const owner=await(await f.request('/voice/api/session?entry=tianyi',a,{})).json();owners.push(owner);
  assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owner)).status,200);
 }
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owners[0])).status,409);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owners[1])).status,200);
 const now=Date.now();t.mock.method(Date,'now',()=>now+300001);
 assert.equal((await f.request('/voice/api/close?entry=tianyi',a,owners[4])).status,409);
});

test('the call board streams only to the owner of a live call on the fixed personal entry', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const prompts = [];
  const board = createBoardDirector({complete: async function* ({messages}) {
    prompts.push(JSON.parse(messages[1].content));
    yield '{"op":"scene","title":"夜班"}\n{"op":"put","block":{"id":"k","t":"stats","items":[{"label":"在产","value":12}]}}\n';
    yield '{"op":"put","block":{"id":"x","t":"html","text":"<script>"}}\n';
  }});
  const f = await fixture(t, {board});
  const cookie = await f.visitor(), other = await f.visitor();
  assert.equal((await (await f.request('/voice/api/status?entry=tianyi', cookie)).json()).board, true);
  const body = {trigger: 'user', rev: 0, turns: [{role: 'user', text: '夜班现在怎么样'}]};
  assert.equal((await f.request('/voice/api/board?entry=tianyi', cookie, {...body, voiceSessionId: 'none'})).status, 409, 'no call yet');
  const call = await (await f.request('/voice/api/session?entry=tianyi', cookie, {})).json();
  assert.equal((await f.request('/voice/api/board?entry=tianyi', other, {...body, voiceSessionId: call.voiceSessionId})).status, 409, 'another visitor');
  assert.equal((await f.request('/voice/api/board?entry=tianyi', cookie, {...body, trigger: 'tool', voiceSessionId: call.voiceSessionId})).status, 400);
  const response = await f.request('/voice/api/board?entry=tianyi', cookie, {...body, voiceSessionId: call.voiceSessionId});
  assert.deepEqual([response.status, response.headers.get('content-type'), response.headers.get('cache-control')], [200, 'text/event-stream', 'no-store, no-transform']);
  const events = (await response.text()).split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /u, '')));
  assert.deepEqual(events.map(event => [event.op, event.rev]), [['scene', 1], ['put', 2], ['done', 2]]);
  assert.equal(events[2].reason, 'drawn');
  assert.deepEqual(prompts[0].conversation, body.turns);
  assert.equal((await f.request('/voice/api/close?entry=tianyi', cookie, call)).status, 200);
  assert.equal(board.scene(call.voiceSessionId).rev, 0, 'the picture ends with the call');
});

test('without a board director the page is told nothing and the endpoint does not exist', async t => {
  const f = await fixture(t);
  const cookie = await f.visitor();
  assert.equal('board' in await (await f.request('/voice/api/status?entry=tianyi', cookie)).json(), false);
  const call = await (await f.request('/voice/api/session?entry=tianyi', cookie, {})).json();
  assert.equal((await f.request('/voice/api/board?entry=tianyi', cookie, {trigger: 'user', rev: 0, turns: [{role: 'user', text: 'x'}], voiceSessionId: call.voiceSessionId})).status, 404);
});

test('a board photograph that could not be looked for just now is 503, one there is none of is 404', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const board = createBoardDirector({complete: async function* () { yield '{"op":"put","block":{"id":"g","t":"list","look":"gallery","items":[{"id":"a","h":"甲","img":"没有这张"},{"id":"b","h":"乙","img":"搜索被拒"}]}}\n'; }});
  const boardPhotos = {find: async () => null, settled: query => query === '没有这张'};
  const f = await fixture(t, {board, boardPhotos});
  const cookie = await f.visitor();
  const call = await (await f.request('/voice/api/session?entry=tianyi', cookie, {})).json();
  await (await f.request('/voice/api/board?entry=tianyi', cookie, {voiceSessionId: call.voiceSessionId, trigger: 'user', rev: 0, turns: [{role: 'user', text: '找几张图'}]})).text();
  const ask = query => f.request('/voice/api/board-image?entry=tianyi', cookie, {voiceSessionId: call.voiceSessionId, query});
  assert.equal((await ask('没有这张')).status, 404);
  assert.equal((await ask('搜索被拒')).status, 503);
});

test('a board photograph is served only for a picture the director put on this call\'s board', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const board = createBoardDirector({complete: async function* () { yield '{"op":"put","block":{"id":"p","t":"photo","query":"埃菲尔铁塔","caption":"巴黎"}}\n'; }});
  const asked = [];
  const boardPhotos = {find: async query => { asked.push(query); return query === '埃菲尔铁塔' ? {bytes: Buffer.from([255, 216, 255]), type: 'image/jpeg', title: query, source: 'test'} : null; }};
  const f = await fixture(t, {board, boardPhotos});
  const cookie = await f.visitor(), other = await f.visitor();
  const call = await (await f.request('/voice/api/session?entry=tianyi', cookie, {})).json();
  const ask = (who, query) => f.request('/voice/api/board-image?entry=tianyi', who, {voiceSessionId: call.voiceSessionId, query});
  assert.equal((await ask(cookie, '埃菲尔铁塔')).status, 404, 'not on the board yet');
  await (await f.request('/voice/api/board?entry=tianyi', cookie, {voiceSessionId: call.voiceSessionId, trigger: 'user', rev: 0, turns: [{role: 'user', text: '讲讲埃菲尔铁塔'}]})).text();
  const response = await ask(cookie, '埃菲尔铁塔');
  assert.deepEqual([response.status, response.headers.get('content-type'), response.headers.get('cache-control'), [...new Uint8Array(await response.arrayBuffer())]], [200, 'image/jpeg', 'no-store', [255, 216, 255]]);
  assert.equal((await ask(cookie, '别的东西')).status, 404, 'arbitrary lookups are refused');
  assert.equal((await ask(other, '埃菲尔铁塔')).status, 409, 'another visitor');
  assert.deepEqual(asked, ['埃菲尔铁塔']);
});

test("the owner's own device stays remembered while it is used; nothing else is renewed", async () => {
  const DAY = 86400000; let at = 0;
  const jar = () => ({ cookie: null, setHeader(name, value) { this.cookie = value; } });
  const req = cookie => ({ headers: { cookie: cookie.split(";", 1)[0] } });
  const own = createVoiceAccess(token, "/voice", () => at, { entry: "tianyi", ttlMs: REMEMBERED_TTL_MS, renews: true });
  const first = jar(), visitor = own.issue(first);
  assert.match(first.cookie, /Max-Age=31536000; Secure$/u);
  assert.equal(own.renew(req(first.cookie), jar()), null, "not twice in a day");
  at = 30 * DAY; const later = jar();
  assert.equal(own.renew(req(first.cookie), later).id, visitor.id, "the same visitor");
  at = 380 * DAY;
  assert.equal(own.read(req(first.cookie)), null); assert.ok(own.read(req(later.cookie)));
  at = 400 * DAY; const none = jar();
  assert.equal(own.renew(req(later.cookie), none), null, "an expired cookie is never renewed"); assert.equal(none.cookie, null);
  assert.equal(createVoiceAccess("r".repeat(40), "/voice", () => 0).read(req(later.cookie)), null, "a rotated token ends every device");
  at = 0; const other = createVoiceAccess("o".repeat(40), "/voice", () => at, { entry: "phone-test-dm" }), seven = jar();
  other.issue(seven); assert.match(seven.cookie, /Max-Age=604800; Secure$/u);
  at = 5 * DAY; assert.equal(other.renew(req(seven.cookie), jar()), null);
  at = 8 * DAY; assert.equal(other.read(req(seven.cookie)), null);
});

test("opening the personal page renews a cookie from before, through the real status route", async t => {
  const f = await fixture(t);
  const old = { cookie: null, setHeader(name, value) { this.cookie = value; } };
  const before = createVoiceAccess(token, "/voice").issue(old), cookie = old.cookie.split(";", 1)[0];
  const status = await f.request("/voice/api/status?entry=tianyi", cookie);
  assert.equal(status.status, 200);
  assert.match(status.headers.get("set-cookie"), /^v_voice_access=.*Max-Age=31536000; Secure$/u);
  assert.equal(createVoiceAccess(token, "/voice").read({ headers: { cookie: status.headers.get("set-cookie").split(";", 1)[0] } }).id, before.id);
  assert.equal((await f.request("/voice/api/status?entry=tianyi", status.headers.get("set-cookie").split(";", 1)[0])).headers.get("set-cookie"), null);
  const refused = await f.request("/voice/api/status?entry=tianyi");
  assert.equal(refused.status, 401); assert.equal(refused.headers.get("set-cookie"), null);
});

test('a lesson\'s link signs a browser in for that lesson only: no ordinary call, no other API, no list of every lesson', async t => {
  const {mkdtemp} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {createLessonStore} = await import('./lesson-store.mjs');
  const {createTeachService} = await import('./lesson-teach.mjs');
  const store = createLessonStore({dir: await mkdtemp(join(tmpdir(), 'lessons-'))});
  const made = await store.create({title: '影子是怎么来的', audience: '小朋友', minutes: 5, screens: [{id: 's1', title: '影子', say: ['手电筒一照，墙上就有一只小兔子。'], blocks: [{id: 'n', t: 'sticky', text: '光被挡住 = 影子'}]}]});
  await store.publish(made.id);
  const other = await store.create({title: '另一堂课', audience: '小朋友', minutes: 5, screens: [{id: 's1', title: '别的', say: ['这是另一堂课。'], blocks: [{id: 'n', t: 'sticky', text: '别的'}]}]});
  const {request, visitor} = await fixture(t, {lessons: {store, playUrl: () => ''}, teach: createTeachService()});
  const lesson = await store.read(made.id);
  const page = await request(`/voice/?lesson=${made.id}&k=${encodeURIComponent(lesson.token)}`);
  assert.equal(page.status, 200);
  const set = page.headers.get('set-cookie') ?? '';
  assert.match(set, /^v_voice_lesson=/u, 'the lesson cookie, not the entry\'s own');
  const cookie = set.split(';', 1)[0];
  // An ordinary call and the entry's other APIs are closed to it.
  const call = await request('/voice/api/session', cookie, {model: 'gpt-live'});
  assert.equal(call.status, 403);
  assert.equal((await request('/voice/api/access', cookie, {})).status, 403);
  // The lessons desk (every lesson with its key) is the entry's own.
  const desk = await request(`/voice/lessons?k=${encodeURIComponent(lesson.token)}`, cookie);
  assert.doesNotMatch(await desk.text(), new RegExp((await store.read(other.id)).token));
  const own = await visitor();
  const full = await request('/voice/lessons', own);
  assert.match(await full.text(), new RegExp((await store.read(other.id)).token), 'the entry\'s own browser still sees them all');
});

test('lesson link: isolated call, chosen screen and teacher, concurrent ordinary call', async t=>{
  const {mkdtemp}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {createLessonStore}=await import('./lesson-store.mjs');
  const {createTeachService}=await import('./lesson-teach.mjs');
  const store=createLessonStore({dir:await mkdtemp(tmpdir()+'/classroom-')});
  const lesson=await store.create({title:'光',screens:['one','two'].map(id=>({id,title:id,say:['光的故事'],blocks:[{id:'a',t:'sticky',text:'光'}]}))});
  await store.publish(lesson.id);
  const reservations=[],teach=createTeachService();
  const directVoice={attach:()=>true,models:()=>[{id:'ultra',available:true}],reserve:async options=>{
    reservations.push(options);
    return {voiceSessionId:'test-'+reservations.length,provider:'ultra',transport:'gateway-relay'};
  },close:async()=>{},hasSession:()=>true,dispose:async()=>{}};
  const f=await fixture(t,{lessons:{store},teach,directVoice});
  const page=await f.request('/voice/?lesson='+lesson.id+'&k='+lesson.token);
  const cookie=page.headers.get('set-cookie').split(';')[0];
  const dial=(cookie,opts)=>f.request('/voice/api/session',cookie,{model:'ultra',...opts});
  const params={lesson:lesson.id,lessonKey:lesson.token,lessonScreen:1,lessonMode:'silent'};
  assert.equal((await dial(cookie,{...params,lessonScreen:2})).status,400);
  const res=await dial(cookie,params);
  assert.equal(res.status,200);
  const guest=reservations[0];
  assert.equal(guest.unidentified,true);
  assert.equal(guest.gateway.publicVoice,true);
  assert.equal(guest.replyTarget,undefined);
  assert.equal(guest.ownerMedia,undefined);
  assert.equal(guest.openClass,undefined);
  assert.equal(teach.state('test-1').screenIndex,1);
  assert.equal(teach.state('test-1').mode,'silent');
  const own=await f.visitor();
  assert.equal((await dial(own,{})).status,200);
  assert.notEqual(reservations[1].sessionKey,guest.sessionKey);
  assert.equal(reservations[1].transferClass('test-2',await store.published(lesson.id)),true);
  assert.equal((await dial(own,{lessonFrom:'test-2'})).status,200);
  assert.equal(reservations[2].teachLesson.id,lesson.id);
  assert.equal((await dial(own,{lessonFrom:'test-2'})).status,409);
  const {WebSocket}=await import('ws');
  const search=new URLSearchParams({...params,model:'ultra',dialVersion:'2'});
  const socket=new WebSocket('ws://127.0.0.1:'+f.bridge.server.address().port+'/voice/api/dial?'+search,{
    origin,headers:{host:new URL(origin).host,cookie}
  });
  t.after(()=>socket.terminate());
  const reservation=await new Promise((resolve,reject)=>{
    socket.once('error',reject);
    socket.once('message',raw=>resolve(JSON.parse(raw)));
  });
  socket.close();
  assert.equal(reservation.type,'reservation');
  const state=teach.state(reservation.voiceSessionId);
  assert.deepEqual([state.screenIndex,state.mode],[1,'silent']);
});

test('public class catalog: anonymous preview and classroom only, no draft, credentials or ordinary call', async t => {
  const {mkdtemp} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {createLessonStore} = await import('./lesson-store.mjs');
  const {createTeachService} = await import('./lesson-teach.mjs');
  const store = createLessonStore({dir: await mkdtemp(tmpdir()+'/public-courses-')});
  const raw = {title:'月相',screens:[{id:'one',title:'新月',say:['看月亮。'],blocks:[{id:'a',t:'sticky',text:'月亮'}]}]};
  const draft = await store.create({...raw,title:'未公开'}, {id:'draft-only'});
  const live = await store.create({...raw,notes:'制作备注'}, {id:'moon'});
  await store.publish(live.id);
  await store.replace(live.id,{...raw,title:'修改中的标题'});
  const reservations = [];
  const directVoice={attach:()=>true,models:()=>[{id:'ultra',available:true}],reserve:async options=>{
    reservations.push(options);
    return {voiceSessionId:'test-catalog',provider:'ultra',transport:'gateway-relay'};
  },close:async()=>{},hasSession:()=>true,dispose:async()=>{}};
  const {request} = await fixture(t,{lessons:{store},teach:createTeachService(),directVoice});
  assert.equal((await request('/voice/lessons')).status,403);
  await store.setConfig({publicCatalog:true});
  for (const path of ['lessons','api/lessons?manage=1','api/lesson/moon','lesson/moon']) {
    const response = await request('/voice/'+path);
    assert.equal(response.status,200);
    const body = await response.text();
    assert.match(body,/月相/);
    for (const privateText of [live.token,draft.token,'未公开','修改中的标题','制作备注','?k=','&k=']) assert.ok(!body.includes(privateText));
  }
  const list = await (await request('/voice/api/lessons')).json();
  assert.equal(list.lessons.length,1);
  assert.equal(list.lessons[0].play,'./?lesson=moon');
  assert.equal(list.lessons[0].href,'./lesson/moon');
  assert.equal((await request('/voice/lesson/draft-only')).status,404);
  const page = await request('/voice/?lesson=moon');
  assert.equal(page.status,200);
  const cookie=page.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/voice/api/lesson/moon/publish',cookie,{rev:2})).status,404);
  assert.equal((await request('/voice/api/session',cookie,{model:'ultra'})).status,403);
  assert.equal((await request('/voice/api/session',cookie,{model:'ultra',lesson:'moon'})).status,200);
  assert.equal(reservations[0].teachLesson.title,live.title);
  assert.equal(reservations[0].lessonGuest,true);
  assert.equal(reservations[0].gateway.publicVoice,true);
  await store.unpublish('moon');
  assert.deepEqual((await (await request('/voice/api/lessons')).json()).lessons,[]);
  assert.equal((await request('/voice/lesson/moon',cookie)).status,404);
});

test('standalone Public: ordinary dial, chat, then a spoken lesson request on the same socket', {timeout:12000}, async t=>{
  const {mkdtemp}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {createLessonStore,resolvePublishedLesson}=await import('./lesson-store.mjs');
  const {createTeachService}=await import('./lesson-teach.mjs');
  const {createDirectVoiceService}=await import('../realtime-direct-tools/session.mjs');
  const wsModule=await import('ws');
  const store=createLessonStore({dir:await mkdtemp(tmpdir()+'/catalog-dial-')});
  const lesson=await store.create({title:'用宝可梦讲明白进化论',screens:[
    {id:'one',title:'侦探任务',say:['侦探任务来啦！'],ask:'它们是一家人吗？',blocks:[{id:'a',t:'sticky',text:'进化'}]}]});
  await store.publish(lesson.id);
  const ask='现在开始给12上那个宝可梦的课';
  for(const text of [ask,ask.replace('12','十二'),'宝可梦的课','宝可梦','宝可梦进化论']) {
    assert.equal((await resolvePublishedLesson(store,text))?.id,lesson.id);
  }
  const teach=createTeachService(), turns=[], pages=[], rates=[], spoken=[];
  const directVoice=createDirectVoiceService({wsModule,apiKeys:{},
    gateway:{request:async()=>({groups:[]})},loadContext:async()=>assert.fail('no personal history'),
    playLesson:name=>resolvePublishedLesson(store,name),
    lessonGoal:id=>teach.goalOf(id),onSessionEvent:(id,event)=>teach.voiceEvent(id,event),onLessonEnd:id=>teach.close(id),
    ultra:{asrKey:'fixture',speculateMs:0,createAsr(){return {connect:async()=>{},append(){},close(){}};},
      async *chat(req){
        turns.push(req);
        if(turns.length===2) yield {type:'tools',calls:[{id:'open',name:'play_lesson',arguments:JSON.stringify({name:ask})}]};
        else yield {type:'text',text:turns.length===1?'你好，今天过得怎么样？':turns.length===3?'十二，咱们来上宝可梦课啦！':'侦探任务来啦！'};
      },async speak(text,{onPcm,speechRate}){spoken.push(text);rates.push(speechRate);onPcm(Buffer.alloc(4800,1));}}
  });
  const f=await fixture(t,{lessons:{store,publicPhone:true},iosPublicEntry:true,teach,directVoice,
    board:{available:true,page:(id,ops)=>pages.push({id,ops})}});
  const path='/voice/?phone=public';
  const entry=await f.request(path);
  assert.equal(entry.status,200);
  const cookie=entry.headers.get('set-cookie').split(';')[0];
  const status=await (await f.request('/voice/api/status?phone=public',cookie)).json();
  assert.equal(status.unidentified,true);
  assert.equal(status.defaultModel,'ultra');
  assert.equal((await f.request('/voice/api/status',cookie)).status,401);
  const socket=new wsModule.WebSocket('ws://127.0.0.1:'+f.bridge.server.address().port+'/voice/api/dial?phone=public&model=ultra&dialVersion=2',{
    origin,headers:{host:new URL(origin).host,cookie}
  });
  t.after(()=>socket.terminate());
  const messages=[];
  socket.on('message',(raw,binary)=>{if(!binary)messages.push(JSON.parse(raw));});
  socket.on('error',()=>{});
  const wait=async predicate=>{for(let i=0;i<150;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20));} assert.fail('timeout: '+messages.map(x=>x.type).join(','));};
  await wait(()=>messages.some(e=>e.type==='ready'));
  const {voiceSessionId,lessonFeed}=messages.find(e=>e.type==='reservation');
  assert.equal(lessonFeed,true);
  socket.send(JSON.stringify({type:'text',text:'你好，聊聊天吧'}));
  await wait(()=>turns.length===1&&messages.some(e=>e.type==='audio.done'));
  assert.equal(teach.state(voiceSessionId),null);
  assert.ok(turns[0].tools.some(x=>x.function.name==='play_lesson'));
  assert.ok(!turns[0].tools.some(x=>['memory_search','exec','feishu_calendar'].includes(x.function.name)));
  socket.send(JSON.stringify({type:'text',text:ask}));
  await wait(()=>rates.includes(-8)&&pages.length>0&&spoken.join('').includes('一家人吗'));
  const state=await f.request('/voice/api/teach?phone=public&voiceSessionId='+voiceSessionId,cookie);
  assert.equal(state.status,200);
  assert.equal((await state.json()).state.lessonId,lesson.id);
  assert.equal(pages[0].id,voiceSessionId);
  assert.deepEqual(turns[2].tools,[]);
  assert.ok(!turns[2].messages.some(m=>m.content?.includes('侦探任务来啦')));
  assert.equal(turns.length,3,'no second prompt that could turn the handoff into spoken instructions');
  assert.equal(spoken.join('').replace(/\s/gu,''),'你好，今天过得怎么样？十二，咱们来上宝可梦课啦！侦探任务来啦！它们是一家人吗？');
  assert.ok(teach.goalOf(voiceSessionId).tools.some(x=>x.name==='lesson_next'));
  assert.equal(rates[1],0);
  assert.match(turns[2].messages.at(-1).content,/从聊天带入课里/);
  assert.ok(turns[2].messages.some(x=>x.role==='user' && x.content===ask));
  await wait(()=>rates.includes(-8));
  assert.equal(rates[0],0);
  assert.equal(rates.at(-1),-8);
  socket.close();
});

test('a public catalog alone does not enable the standalone Public phone',async t=>{
  const f=await fixture(t,{iosPublicEntry:true});
  assert.equal((await f.request('/voice/?phone=public')).status,401);
});

test('a trial link cannot turn a regular service into X or confer a workspace',async t=>{
  const directVoice={
    models:()=>['ultra','x'].map(id=>({id,label:id,available:true,nativeTransport:'gateway-relay'})),
    reserve(){assert.fail('an ineligible request reached the project');},dispose(){}
  };
  assert.throws(()=>createLiveH5Server({directVoice,defaultModel:'x',gateway:{}}),/Invalid default/);
  const f=await fixture(t,{directVoice,defaultModel:'ultra'});
  const cookie=await f.visitor();
  const status=await (await f.request('/voice/api/status?model=x',cookie)).json();
  assert.equal(status.defaultModel,'ultra');
  assert.equal(status.models.some(m=>m.id==='x'),false);
  assert.equal((await f.request('/voice/api/session',cookie,{model:'x',workspaceOwner:true})).status,403);
});

test('the authenticated X phone can dial audio-only on a host with no camera provider',async t=>{
  const {createDirectVoiceService}=await import('../realtime-direct-tools/session.mjs');
  const directVoice=createDirectVoiceService({wsModule:await import('ws'),apiKeys:{},gateway:{request:async()=>({groups:[]})},
    ultra:{workspaceSocket:'/tmp/no-workspace-in-this-test.sock',asrKey:'fixture',chat:async function*(){},speak:async()=>{}}});
  const f=await fixture(t,{directVoice,defaultModel:'ultra',candidateRelease:{label:'X'}});
  const cookie=await f.visitor();
  const status=await (await f.request('/voice/api/status',cookie)).json();
  assert.equal(status.directVision,undefined);
  assert.equal(status.models.some(m=>m.id==='x'&&m.available&&!m.directVision),true);
  const dial=await f.request('/voice/api/session?entry=tianyi',cookie,{model:'x'});
  assert.equal(dial.status,200);
  const {voiceSessionId,provider}=await dial.json();
  assert.equal(provider,'x');
  assert.equal((await f.request('/voice/api/close',cookie,{voiceSessionId})).status,200);
});

test('the personal H5 dial offers X beside default Ultra and keeps workspace tools when the browser supports live video', async t => {
  const wsModule=await import('ws');
  const {createDirectVoiceService}=await import('../realtime-direct-tools/session.mjs');
  const requests=[], frames=[];
  let reservation;
  const directVoice=createDirectVoiceService({wsModule,apiKeys:{seedrealtime:'fixture'},gateway:{request:async()=>({groups:[]})},
    loadContext:async()=>'',ultra:{workspaceSocket:'/tmp/voice-no-server-for-tool-list.sock',asrKey:'fixture',speculateMs:0,
      createAsr(){return {connect:async()=>{},append(){},close(){}};},
      chat:scriptedUltra(createUltraChat,async function* (req){requests.push(req);
        yield requests.length===1 ? {type:'tools',calls:[{id:'widget',name:'show_app',args:{action:'open',title:'互动',html:'<button>试试</button>'}}]} : {type:'text',text:'好。'};}),
      async speak(_, {onPcm}){onPcm(Buffer.alloc(4800,1));}}});
  const f=await fixture(t,{directVoice,director:async()=>assert.fail('video must not start'),defaultModel:'ultra',candidateRelease:{label:'test'}});
  const cookie=await f.visitor();
  const status=await (await f.request('/voice/api/status',cookie)).json();
  assert.equal(status.improvLive,true);
  assert.equal(status.defaultModel,'ultra');
  assert.equal(status.webDialVersion,2);
  assert.deepEqual(status.models.filter(m=>['ultra','x'].includes(m.id)&&m.available).map(m=>m.label),['Ultra','X']);
  const nativeDial=await f.request('/voice/api/session',cookie,{model:'x',nativeRuntimeVersion:1,nativeMediaVersion:1});
  assert.equal(nativeDial.status,200);
  const ios=await nativeDial.json();
  assert.equal(ios.provider,'x');
  assert.equal(ios.nativeRuntime.version,1);
  assert.equal((await f.request('/voice/api/close',cookie,{voiceSessionId:ios.voiceSessionId})).status,200);
  const query=new URLSearchParams({model:'x',dialVersion:status.webDialVersion,improvLive:'1'});
  const socket=new wsModule.WebSocket('ws://127.0.0.1:'+f.bridge.server.address().port+'/voice/api/dial?'+query,
    {origin,headers:{host:new URL(origin).host,cookie}});
  t.after(()=>socket.terminate());
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('no authenticated Ultra answer')),5000);
    t.after(()=>clearTimeout(timeout));
    socket.on('error',reject);
    socket.on('message',(raw,binary)=>{
      if(binary)return;
      const e=JSON.parse(raw);
      if(e.type==='reservation')reservation=e.voiceSessionId;
      if(e.type==='board.app'){
        // The browser drops anything not addressed to this reservation.
        if(!reservation || e.voiceSessionId!==reservation)return reject(Error('missing live call envelope'));
        frames.push(e);
        if(e.action==='open')socket.send(JSON.stringify({type:'board.app.receipt',id:e.id,shown:true,text:'试试'}));
      }
      if(e.type==='ready')socket.send(JSON.stringify({type:'text',text:'给我做一个能运行的网页。'}));
      if(e.type==='dial.error'||e.type==='error')reject(Error(JSON.stringify(e)));
      if(requests.length===2)resolve();
    });
  });
  assert.deepEqual(frames.map(e=>e.action),['preparing','open']);
  assert.equal(frames[1].saved,false);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).shown,true);
  const names=requests[0].tools.map(t=>t.function.name);
  for(const name of ['improv_live','show_app','write_file','bash'])assert.ok(names.includes(name),name+' missing');
  for(const name of ['exec','process','openclaw_tool'])assert.ok(!names.includes(name),name+' must be absent');
});

test('iPhone fast dial on a device grant transports X commands by owner id and returns screen receipts',async t=>{
  const wsModule=await import('ws');
  const {createDirectVoiceService}=await import('../realtime-direct-tools/session.mjs');
  const requests=[],signals=[];
  const ownerWorkspace={projectSession:GPT_LIVE_PERSONAL_SESSION_KEY,ready:true,request:async()=>({groups:[]}),
    openProject:()=>({project:'projects/voice-x',list:async()=>[],attach(){},focus(){},close(){},
      save:async()=>'widgets/互动.html'}),
    openLibrary:key=>{
      assert.equal(key,GPT_LIVE_PERSONAL_SESSION_KEY);
      return Object.assign(async()=>({ok:true}),{native:true});
    },
    readProjectAsset:async(_,id)=>id==='file'?{mime:'image/png',bytes:Buffer.from([65,66])}:
      id==='clip'?{mime:'video/mp4',bytes:Buffer.from('clip')}:null};
  const directVoice=createDirectVoiceService({wsModule,gateway:{ownerWorkspace,request:ownerWorkspace.request},
    apiKeys:{},loadContext:async()=>'',ultra:{nativeWorkspace:true,asrKey:'fixture',speculateMs:0,
      createAsr(){return {connect:async()=>{},append(){},close(){}};},
      chat:scriptedUltra(createUltraChat,async function* (req){requests.push(req);
        yield requests.length===1 ? {type:'tools',calls:[{id:'widget',name:'show_app',args:{action:'open',title:'互动',html:'<button>试试</button>'}}]} : {type:'text',text:'好。'};}),
      async speak(_, {onPcm}){onPcm(Buffer.alloc(4800,1));}}});
  const f=await fixture(t,{directVoice,ownerWorkspace,defaultModel:'ultra'});
  const web=await f.visitor();
  const issued=await (await f.request('/voice/api/ios-binding',web,{})).json();
  const url=new URL(issued.bindingUrl);
  const token=new URLSearchParams(url.hash.slice(1)).get('bind');
  const {deviceAccess}=await (await f.request('/voice/api/ios-binding/redeem'+url.search,'',{token})).json();
  const device=await f.request('/voice/api/ios-binding/access'+url.search,'',{deviceAccess});
  const cookie=device.headers.get('set-cookie').split(';')[0];
  const query=new URLSearchParams(url.search);
  for(const [key,value] of Object.entries({model:'x',dialVersion:1,nativeRuntimeVersion:1,nativeMediaVersion:1,nativeFeatures:'caption,resume'})) query.set(key,value);
  const ws=new wsModule.WebSocket('ws://127.0.0.1:'+f.bridge.server.address().port+'/voice/api/dial?'+query,
    {origin,headers:{host:new URL(origin).host,cookie}});
  t.after(()=>ws.terminate());
  let voiceSessionId,pendingSound,verified=false;
  const page=(name,body,key=cookie)=>f.request('/voice/api/page/'+name+url.search,key,{voiceSessionId,...body});
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('no screen receipt')),6500);
    t.after(()=>clearTimeout(timer));
    ws.on('error',reject);
    ws.on('message',async(raw,binary)=>{
      if(binary)return;
      try {
        const e=JSON.parse(raw);
        if(e.type==='reservation'){
          assert.equal(e.provider,'x');
          assert.equal(e.nativeRuntime.version,1);
          voiceSessionId=e.voiceSessionId;
        }
        if(e.type==='ready')ws.send(JSON.stringify({type:'text',text:'做一个能运行的互动网页。'}));
        if(['dial.error','error'].includes(e.type))throw Error(JSON.stringify(e));
        assert.ok(!raw.toString().includes('<button>'));
        for(const effect of e.effects??[]) {
          if(effect.op!=='task.upsert')continue;
          signals.push(effect.activity);
          if(effect.activity!=='boardApp'||effect.stage!=='open')continue;
          const id=effect.id;
          assert.equal((await page('board-app',{id,voiceSessionId:'stale'})).status,409);
          assert.notEqual((await page('board-app',{id},web)).status,200);
          const {event}=await (await page('board-app',{id})).json();
          assert.equal(event.html,'<button>试试</button>');
          const chunk=await (await page('board-media',{id:'file',offset:1})).json();
          assert.deepEqual(chunk,{mime:'image/png',bytes:'Qg==',total:2});
          assert.equal((await page('board-media',{id:'file',sound:true})).status,400);
          assert.equal((await page('board-media',{id:'missing',sound:true})).status,404);
          const sound=async()=>new URL((await (await page('board-media',{id:'clip',sound:true})).json()).url).pathname;
          const once=await sound();
          assert.equal(await (await f.request(once)).text(),'clip');
          assert.equal((await f.request(once)).status,404);
          pendingSound=await sound();
          assert.equal((await page('board-media',{id:'file',offset:-1})).status,400);
          const receipt={shown:true,text:'屏幕已更新'};
          assert.equal((await page('board-app',{id,receipt})).status,200);
          assert.equal((await page('board-app',{id,receipt})).status,404);
          verified=true;
        }
        if(verified && requests.length>=2)resolve();
      }catch(err){reject(err);}
    });
  });
  assert.ok(signals.includes('workspace'));
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).text,'屏幕已更新');
  const names=requests[0].tools.map(t=>t.function.name);
  for(const name of ['show_app','openclaw_search','openclaw_skill','openclaw'])assert.ok(names.includes(name),name);
  assert.equal((await f.request('/voice/api/close'+url.search,cookie,{voiceSessionId})).status,200);
  assert.equal((await page('board-media',{id:'file',offset:0})).status,409);
  assert.equal((await f.request(pendingSound)).status,404);
});

test('Google bases are scoped to the active call and its server-created maps on both Web and the inline iOS bridge', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {placeBlocks} = await import('./board-places.mjs');
  const {normalizeOp} = await import('./board-scene.mjs');
  const board = createBoardDirector({complete: async function* () {}});
  const served = [], searched = [], previews = [];
  board.places = {async preview(owner, block, focus) {
    previews.push([owner, block.here.lat, focus]);
    return {spot: block.spots[focus].id};
  }};
  const renderBoardMap = async ({block, focus}) => {
    served.push({focus, lat: block.spots[0].lat});
    return {bytes: Buffer.from([1, 2, 3]), type: 'image/png'};
  };
  const f = await fixture(t, {board, renderBoardMap, boardPhotos: {find: async q => { searched.push(q); return null; }}});
  const cookie = await f.visitor(), other = await f.visitor();
  const {voiceSessionId} = await (await f.request('/voice/api/session?entry=tianyi', cookie, {})).json();
  const ask = (who, query, extra = {}) => f.request('/voice/api/board-image?entry=tianyi', who, {voiceSessionId, query, ...extra});
  const {map} = placeBlocks({cards: [{key: 'k', googlePlaceId: 'ChIJ_fixture', name: '駅前', lat: 35.6, lng: 139.7}],
    picks: [{n: 1}], datum: 'wgs84', from: 'named', center: {lat: 35.64, lng: 139.71}});
  assert.equal((await ask(cookie, map.mapRef)).status, 404);
  board.page(voiceSessionId, [normalizeOp({op: 'scene', title: '东京'}), normalizeOp({op: 'put', block: map})], 1000);
  assert.equal((await ask(other, map.mapRef)).status, 409);
  for (const bad of ['gmap:free', map.mapRef + ':2', map.mapRef + ':0', map.mapRef + '?lat=1']) assert.equal((await ask(cookie, bad)).status, 404);
  assert.equal((await ask(other, map.mapRef + ':1', {preview: true})).status, 409);
  assert.equal((await ask(cookie, map.mapRef, {preview: true})).status, 404);
  const preview = await ask(cookie, map.mapRef + ':1', {preview: true, inline: true, lat: 1, lng: 2});
  assert.deepEqual(await preview.json(), {route: {spot: 'p1'}});
  assert.deepEqual(previews, [[voiceSessionId, 35.64, 0]]);
  const web = await ask(cookie, map.mapRef, {lat: 1, lng: 2});
  assert.deepEqual([web.status, web.headers.get('cache-control'), web.headers.get('content-type'), [...new Uint8Array(await web.arrayBuffer())]],
    [200, 'no-store', 'image/png', [1, 2, 3]]);
  assert.deepEqual(await (await ask(cookie, map.mapRef + ':1', {inline: true})).json(), {type: 'image/png', data: 'AQID'});
  assert.deepEqual(served, [{focus: -1, lat: 35.6}, {focus: 0, lat: 35.6}]);
  assert.deepEqual(searched, [], 'no photo search, storage or arbitrary image proxy');
});

test('an authenticated call can fetch each of 24 album photos but not another call’s', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const board = createBoardDirector({complete:async function*(){}});
  const boardPhotos = {find:async query=>({bytes:Buffer.from(query),type:'image/jpeg'})};
  const f = await fixture(t,{board,boardPhotos});
  const cookie = await f.visitor(), other = await f.visitor();
  const {voiceSessionId} = await (await f.request('/voice/api/session?entry=tianyi',cookie,{})).json();
  const items = Array.from({length:24},(_,i)=>({name:'花'+i,query:'花'+i}));
  board.gallery(voiceSessionId,'花',items);
  const ask = (who,query) => f.request('/voice/api/board-image?entry=tianyi',who,{voiceSessionId,query});
  assert.deepEqual(board.canvas(voiceSessionId).zones.map(page=>page.blocks[0].items.length),[6,6,6,6]);
  for (const {query} of items) assert.equal(await (await ask(cookie,query)).text(),query);
  assert.equal((await ask(other,'花1')).status,409);
  assert.equal((await ask(cookie,'花99')).status,404);
});

test('only the active VLab call can re-use image search for a board correction',async t=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const board=createBoardDirector({complete:async function*(){yield '{"op":"put","block":{"id":"p","t":"photo","query":"云雀 照片","caption":"云雀"}}\n';}});
  let capability;
  const boardPhotos={find:async()=>({bytes:Buffer.from([255,216,255]),type:'image/jpeg'})};
  const boardAssets={found:(_,item)=>{capability=item.search;}};
  const f=await fixture(t,{board,boardAssets,boardPhotos,labTools:new Set(['web_search'])});
  const cookie=await f.visitor();
  const call=await (await f.request('/voice/api/session?entry=tianyi',cookie,{})).json();
  await (await f.request('/voice/api/board?entry=tianyi',cookie,{voiceSessionId:call.voiceSessionId,trigger:'user',rev:0,
    turns:[{role:'user',text:'看云雀'}]})).text();
  const resp=await f.request('/voice/api/board-image?entry=tianyi',cookie,{voiceSessionId:call.voiceSessionId,query:'云雀 照片'});
  assert.equal(resp.status,200);
  await capability('云雀');
  assert.equal((await f.request('/voice/api/close?entry=tianyi',cookie,call)).status,200);
  assert.throws(()=>capability('云雀'),/通话已结束/);
});

test('deployed X shares the authenticated owner binding across web and iOS with a matching live workspace',async t=>{
  const {createDirectVoiceService}=await import('../realtime-direct-tools/session.mjs');
  const ownerWorkspace={projectSession:GPT_LIVE_PERSONAL_SESSION_KEY,ready:true,request:async()=>({groups:[]})};
  const gateway={ownerWorkspace,request:async()=>({groups:[]})};
  const directVoice=createDirectVoiceService({gateway,wsModule:await import('ws'),apiKeys:{},
    ultra:{nativeWorkspace:true,asrKey:'fixture',chat:async function*(){},speak:async()=>{}}});
  const other={id:'other-phone',agentId:'makaron',accountId:'fixture',callerId:'tianyi',permissionProfile:'personal-tianyi',
    sessionKey:GPT_LIVE_PERSONAL_SESSION_KEY,kind:'group',accessToken:'another-private-test-token-at-least-32-characters'};
  const f=await fixture(t,{directVoice,ownerWorkspace,defaultModel:'ultra',conversationEntries:[other]});
  const cookie=await f.visitor();
  const status=async(k=cookie,q='?model=x')=>(await f.request('/voice/api/status'+q,k)).json();
  const observed=await status();
  assert.equal(observed.defaultModel,'ultra');
  assert.ok(observed.models.some(m=>m.id==='x'&&m.available));
  assert.ok(!JSON.stringify(observed).includes(GPT_LIVE_PERSONAL_SESSION_KEY));
  const dial=await f.request('/voice/api/session',cookie,{model:'x'});
  assert.equal(dial.status,200);
  const {voiceSessionId,provider}=await dial.json();
  assert.equal(provider,'x');
  await f.request('/voice/api/close',cookie,{voiceSessionId});
  // Older installations use a personal-link cookie. New ones exchange a
  // short-lived grant and must lose access immediately when revoked.
  const issued=await (await f.request('/voice/api/ios-binding',cookie,{})).json();
  const url=new URL(issued.bindingUrl);
  const token=new URLSearchParams(url.hash.slice(1)).get('bind');
  const grant=await f.request('/voice/api/ios-binding/redeem'+url.search,'',{token});
  assert.equal(grant.status,200);
  const {deviceAccess}=await grant.json();
  const loginDevice=await f.request('/voice/api/ios-binding/access'+url.search,'',{deviceAccess});
  assert.equal(loginDevice.status,200);
  const device=loginDevice.headers.get('set-cookie').split(';')[0];
  const native={model:'x',nativeRuntimeVersion:1,nativeMediaVersion:1};
  for(const [key,query] of [[cookie,''],[device,url.search]]) {
    const catalog=await status(key,query);
    assert.equal(catalog.defaultModel,'ultra');
    assert.ok(catalog.models.some(m=>m.id==='x'&&m.available&&m.nativeTransport==='gateway-relay'));
    const pick=await f.request('/voice/api/page/model-choice'+query,key,{model:'x'});
    assert.equal(pick.status,400);
    const initial=await (await f.request('/voice/api/page/default-model'+query,key,{})).json();
    assert.equal(initial.defaultModel,'ultra');
    const response=await f.request('/voice/api/session'+query,key,native);
    assert.equal(response.status,200);
    const entry=await response.json();
    assert.equal(entry.provider,'x');
    assert.equal(entry.nativeRuntime.version,1);
    assert.equal((await f.request('/voice/api/close'+query,key,{voiceSessionId:entry.voiceSessionId})).status,200);
  }
  const {devices}=await (await f.request('/voice/api/ios-binding',cookie)).json();
  assert.equal(devices.length,1);
  assert.equal((await f.request('/voice/api/ios-binding/revoke',cookie,{deviceId:devices[0].id})).status,200);
  assert.equal((await f.request('/voice/api/status'+url.search,device)).status,401);
  assert.equal((await f.request('/voice/api/session'+url.search,device,native)).status,401);
  assert.equal((await f.request('/voice/api/session','',native)).status,401);
  const q='?phone=other-phone&entry=tianyi&model=x';
  const login=await f.request('/voice/api/access'+q,'',{access:other.accessToken});
  assert.equal(login.status,200);
  const alt=login.headers.get('set-cookie').split(';')[0];
  assert.ok(!(await status(alt,q)).models.some(m=>m.id==='x'));
  assert.equal((await f.request('/voice/api/session'+q,alt,{model:'x',workspaceOwner:true})).status,403);
  assert.equal((await f.request('/voice/api/session'+q,alt,native)).status,403);
  for(const bad of [{ready:false},{ready:true,projectSession:other.sessionKey+'-wrong'}]){
    Object.assign(ownerWorkspace,bad);
    const rejected=await status();
    assert.ok(!rejected.models.some(m=>m.id==='x'));
    assert.equal(rejected.defaultModel,'ultra');
    assert.equal((await f.request('/voice/api/session',cookie,{model:'x'})).status,403);
  }
});

test('a committed alternate is served under its own call-bound reference and undo restores the original bytes', async t => {
  const {createBoardDirector} = await import('./board-director.mjs');
  const {createAssetShelf} = await import('./board-assets.mjs');
  const {createPhotoFinder} = await import('./board-photo.mjs');
  const board = createBoardDirector({followUps:true,stream:{canvas:true},complete:async function*(){
    yield '{"ops":[{"op":"undo"}]}';
  }});
  const boardAssets = board.shelf = createAssetShelf({director:board});
  const boardPhotos = createPhotoFinder({languages:['zh','en'],lookup:async()=>[{address:'93.184.216.34'}],
    fetchImpl:async url=>{
      if (url.includes('api.php')) {
        const source = 'https://upload.wikimedia.org/' + (url.includes('//zh.') ? 'first' : 'second') + '.jpg';
        return Response.json({query:{pages:{1:{title:'湿地',thumbnail:{source}}}}});
      }
      const jpg = Buffer.alloc(8000, url.includes('first') ? 1 : 2);
      jpg.set([255,216,255]);
      return new Response(jpg,{headers:{'content-type':'image/jpeg'}});
    }});
  const f=await fixture(t,{board,boardPhotos,boardAssets});
  const cookie=await f.visitor(), other=await f.visitor();
  const {voiceSessionId:id}=await (await f.request('/voice/api/session?entry=tianyi',cookie,{})).json();
  const picture=(query,who=cookie)=>f.request('/voice/api/board-image?entry=tianyi',who,{voiceSessionId:id,query});
  const get=async query=>{
    const response=await picture(query);
    assert.equal(response.status,200);
    return new Uint8Array(await response.arrayBuffer()).at(-1);
  };
  const ask=text=>{board.dialogue.turn(id,text);return board.dialogue.ask(id,text,{ask:text});};
  board.page(id,[{op:'scene',title:'湖泊'},{op:'put',block:{id:'wet',t:'photo',query:'湿地'}}]);
  assert.equal(await get('湿地'),1);
  const result=await ask('请换一张图片');
  assert.equal(result.changed,true,result.error);
  const variant=board.scene(id).blocks[0].query;
  assert.notEqual(variant,'湿地');
  assert.equal(await get(variant),2);
  assert.equal((await picture(variant,other)).status,409);
  assert.equal((await picture('湿地')).status,404);
  assert((await ask('撤销')).changed);
  assert.equal(await get('湿地'),1);
  assert.equal((await picture(variant)).status,404);
});

test('a newly illustrated node uses ordinary authenticated photo delivery; undo revokes the display reference',async t=>{
  const {createBoardDirector}=await import('./board-director.mjs');
  const {normalizeOp}=await import('./board-scene.mjs');
  const fetched=[];
  const boardPhotos={find:async name=>{
    fetched.push(name);
    return {type:'image/jpeg',bytes:Buffer.from([255,216,255,3,4])};
  }};
  const board=createBoardDirector({followUps:true,stream:{canvas:true},prefetch:q=>boardPhotos.find(q),
    complete:async function*({messages}){
      const {paper,ask}=JSON.parse(messages[1].content);
      if(ask==='撤销')yield '{"op":"undo"}';
      else yield JSON.stringify({op:'patch',n:paper[0].n,part:'sky',value:{icon:null,img:'雨后天空'}});
    }});
  const f=await fixture(t,{board,boardPhotos});
  const cookie=await f.visitor(), stranger=await f.visitor();
  const {voiceSessionId:id}=await (await f.request('/voice/api/session?entry=tianyi',cookie,{})).json();
  const picture=(who=cookie)=>f.request('/voice/api/board-image?entry=tianyi',who,{voiceSessionId:id,query:'雨后天空'});
  const ask=text=>{board.dialogue.turn(id,text);return board.dialogue.ask(id,text,{ask:text});};
  board.page(id,[{op:'scene',title:'雨天'},normalizeOp({op:'put',block:{t:'flow',id:'a',
    nodes:[{id:'sky',label:'天空',icon:'🌤'},{id:'water',label:'积水'}],edges:[['sky','water']]}})]);
  assert.equal((await picture()).status,404);
  assert((await ask('把天空的表情换成照片，保留关系。')).changed);
  assert.deepEqual(fetched,['雨后天空']);
  assert.equal((await picture(stranger)).status,409);
  const res=await picture();
  assert.equal(res.status,200);
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())],[255,216,255,3,4]);
  assert((await ask('撤销')).changed);
  assert.equal((await picture()).status,404);
  assert.equal(board.scene(id).blocks[0].nodes[0].icon,'🌤');
});

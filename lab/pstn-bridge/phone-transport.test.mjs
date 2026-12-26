import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {createSecureServer} from 'node:http2';
import {createServer} from 'node:https';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPhoneTransport} from './phone-transport.mjs';
import {createUltraChat} from '../realtime-direct-tools/ultra-voice-provider.mjs';

// Exercise the real POST + SSE + AbortSignal path. No external requests,
// persistent keys, insecure process-wide TLS settings or timing thresholds.
async function fixture(t, {h2 = true, chat = true} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-alpn-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-days','1',
    '-keyout','key.pem','-out','cert.pem'], {cwd:dir, stdio:'ignore'});
  const cert = readFileSync(join(dir, 'cert.pem'));
  const tls = {key:readFileSync(join(dir,'key.pem')),cert};
  const server = h2 ? createSecureServer({...tls,allowHTTP1:true}) : createServer(tls);
  const sessions = new Set(), requests = [];
  const pending = Promise.withResolvers();
  server.on('session', session => sessions.add(session));
  server.on('request', (req,res) => {
    req.resume();
    requests.push({version:req.httpVersion,method:req.method});
    if (req.url === '/pending') { pending.resolve(); return; }
    res.writeHead(200, {'content-type':'text/event-stream'});
    const content = req.url.slice(1);
    res.write('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n');
    if (content !== 'draft') res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'https://127.0.0.1:' + server.address().port;
  const dispatcher = createPhoneTransport({connect:{ca:cert}, ...(chat && {chatOrigin:origin})});
  t.after(async () => {
    await dispatcher.destroy();
    for (const session of sessions) session.destroy();
    server.close();
  });
  const stream = (name,signal) => createUltraChat({fetchImpl:(_url,init)=>fetch(origin+'/'+name,init)})({messages:[],signal,dispatcher});
  return {stream,sessions,requests,received:pending.promise};
}

test('replacing a streaming draft keeps the same encrypted chat session', {timeout:10000}, async t => {
  const {stream,sessions,requests} = await fixture(t);
  for (let i=0; i<3; i++) {
    const controller = new AbortController();
    const draft = stream('draft', controller.signal);
    assert.equal((await draft.next()).value.text, 'draft');
    const pending = draft.next();
    controller.abort();
    await assert.rejects(pending,{name:'AbortError'});
    assert.deepEqual(await Array.fromAsync(stream('final')), [{type:'text',text:'final'}]);
  }
  assert.equal(requests.length,6);
  assert(requests.every(r=>r.version==='2.0' && r.method==='POST'));
  assert.equal(sessions.size,1);
});

for (const [name,options] of [['chat without h2',{h2:false}],['non-chat origin',{chat:false}]]) {
  test(name + ' still streams over HTTP/1.1', {timeout:10000}, async t => {
    const {stream,requests} = await fixture(t,options);
    assert.deepEqual(await Array.fromAsync(stream('final')), [{type:'text',text:'final'}]);
    assert.deepEqual(requests,[{version:'1.1',method:'POST'}]);
  });
}

test('a final can replace the draft even before response headers arrive', {timeout:10000}, async t => {
  const {stream,received,sessions} = await fixture(t);
  const controller = new AbortController();
  const draft = stream('pending',controller.signal).next();
  await received;
  controller.abort();
  const next = Array.fromAsync(stream('final'));
  await assert.rejects(draft, {name:'AbortError'});
  assert.deepEqual(await next, [{type:'text',text:'final'}]);
  assert.equal(sessions.size,1);
});

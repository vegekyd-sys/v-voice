// Synthetic: a fake Poki phone (its own Ed25519 key, made-up screens) dials a real relay; the
// backend entry is served over real HTTP on loopback. Proves the entry's gate and that it gives the
// lease's iphone.* operations to the local backend outside any call, not a real iPhone.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtempSync, writeFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync, sign, randomBytes} from 'node:crypto';
import WebSocket from 'ws';
import {createPokiRelay, base32, secretHash} from '../lib/iphone/poki-relay.mjs';
import {createPokiWorker} from '../lib/iphone/worker.mjs';
import {backendTokenFile, createIphoneBackendEntry, IPHONE_BACKEND_PATH} from '../lib/iphone/backend-entry.mjs';

function phoneKey() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const raw = publicKey.export({format: 'der', type: 'spki'}).subarray(12);
  return {raw, privateKey, label: base32(raw)};
}

async function dialPhone(port, key, secret, answer) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/${key.label}/connect`);
  const calls = [];
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.t === 'challenge') {
        const message = Buffer.concat([Buffer.from(`poki-relay-v1:${key.label}:`), Buffer.from(frame.nonce, 'base64')]);
        ws.send(JSON.stringify({t: 'hello', v: 1, key: key.raw.toString('base64'), sig: sign(null, message, key.privateKey).toString('base64'), access: [secretHash(secret)], app: '0.5.2'}));
      } else if (frame.t === 'ready') resolve();
      else if (frame.t === 'req') {
        const body = JSON.parse(frame.body);
        const reply = result => ws.send(JSON.stringify({t: 'res', id: frame.id, status: result === null ? 202 : 200,
          headers: {'content-type': 'application/json', 'mcp-session-id': 's1'}, body: result === null ? '' : JSON.stringify({jsonrpc: '2.0', id: body.id, result})}));
        if (body.method === 'initialize') reply({protocolVersion: '2025-06-18', capabilities: {tools: {}}});
        else if (body.method === 'notifications/initialized') reply(null);
        else if (body.method === 'tools/call') { calls.push(body.params); reply({content: [{type: 'text', text: answer(body.params)}], isError: false}); }
      }
    });
  });
  return {ws, calls};
}

async function setup(t, {withToken = true, phone = true} = {}) {
  const key = phoneKey(), secret = randomBytes(32).toString('base64url');
  const relay = createPokiRelay({phones: [{label: key.label, secretHash: secretHash(secret)}]});
  const operator = createPokiWorker({relay, label: key.label});
  const dir = mkdtempSync(join(tmpdir(), 'iphone-backend-'));
  const tokenPath = join(dir, 'token');
  const secretToken = randomBytes(32).toString('hex');
  if (withToken) { writeFileSync(tokenPath, secretToken + '\n', {mode: 0o600}); chmodSync(tokenPath, 0o600); }
  const entry = createIphoneBackendEntry({operator, token: backendTokenFile(tokenPath)});
  const server = http.createServer((req, res) => entry.handles(new URL(req.url, 'http://x').pathname) ? entry.handle(req, res) : res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dialled = phone ? await dialPhone(port, key, secret, ({name, arguments: args}) =>
    name === 'look' ? 'app: 设置   read: 2026-12-06T12:00:00Z (300 ms)\n  1 Button "无线局域网" [0,0,10,10]'
      : name === 'do' ? `app: 设置   read: 2026-12-06T12:00:01Z (310 ms)\nintent=${args.intent}`
        : args.check ? 'result: done: 已打开\n亮度 40%\nPoki said: 好了' : 'working: started') : null;
  t.after(() => { dialled?.ws.close(); relay.close(); server.close(); });
  const post = (body, headers = {}) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({host: '127.0.0.1', port, path: IPHONE_BACKEND_PATH, method: 'POST',
      headers: {'content-type': 'application/json', authorization: `Bearer ${secretToken}`, 'content-length': Buffer.byteLength(data), ...headers}}, res => {
      let out = ''; res.on('data', c => { out += c; }); res.on('end', () => resolve({status: res.statusCode, body: out ? JSON.parse(out) : null}));
    });
    req.on('error', reject); req.end(data);
  });
  return {post, calls: dialled?.calls ?? [], port};
}

test('look, do with intent, ask and check reach the phone outside any call', async t => {
  const h = await setup(t);
  const look = await h.post({operation: 'iphone.look', args: {}});
  assert.equal(look.status, 200);
  assert.equal(look.body.status, 'ok');
  assert.equal(look.body.result.front, '设置');
  assert.match(look.body.result.text, /无线局域网/u);
  const done = await h.post({operation: 'iphone.do', args: {actions: [{tap: 1}], intent: '打开无线局域网设置'}});
  assert.equal(done.body.status, 'ok');
  assert.deepEqual(h.calls[1], {name: 'do', arguments: {actions: [{tap: 1}], picture: false, intent: '打开无线局域网设置'}});
  const ask = await h.post({operation: 'iphone.ask', args: {task: '把亮度调到 40%'}});
  assert.match(ask.body.result.text, /^working:/u);
  const check = await h.post({operation: 'iphone.ask', args: {check: true}});
  assert.match(check.body.result.text, /亮度 40%/u);
  assert.deepEqual(h.calls.map(c => c.name), ['look', 'do', 'ask_poki', 'ask_poki']);
  const status = await h.post({operation: 'iphone.status'});
  assert.deepEqual(status.body.result, {configured: true, connected: true});
});

test('do without an intent is refused before the phone', async t => {
  const h = await setup(t);
  const r = await h.post({operation: 'iphone.do', args: {actions: [{tap: 1}]}});
  assert.equal(r.status, 400);
  assert.equal(h.calls.length, 0);
});

test('wrong token, proxy headers, a browser Origin or a public Host are refused', async t => {
  const h = await setup(t);
  assert.equal((await h.post({operation: 'iphone.look'}, {authorization: 'Bearer ' + 'x'.repeat(64)})).status, 401);
  assert.equal((await h.post({operation: 'iphone.look'}, {authorization: ''})).status, 401);
  assert.equal((await h.post({operation: 'iphone.look'}, {'cf-connecting-ip': '1.2.3.4'})).status, 403);
  assert.equal((await h.post({operation: 'iphone.look'}, {'x-forwarded-for': '1.2.3.4'})).status, 403);
  assert.equal((await h.post({operation: 'iphone.look'}, {origin: 'https://evil.example'})).status, 403);
  assert.equal((await h.post({operation: 'iphone.look'}, {host: 'voice.example.com'})).status, 403);
  assert.equal(h.calls.length, 0);
});

test('without a token file the entry is closed', async t => {
  const h = await setup(t, {withToken: false});
  assert.equal((await h.post({operation: 'iphone.look'})).status, 404);
  assert.equal(h.calls.length, 0);
});

test('a phone that is not connected answers offline, not an error', async t => {
  const h = await setup(t, {phone: false});
  const r = await h.post({operation: 'iphone.look'});
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'offline');
});

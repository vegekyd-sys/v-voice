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
        : name === 'skills' ? `skills: saved "${args.name}" (1 steps). do {run: "${args.name}"} repeats it.`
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
  return {post, calls: dialled?.calls ?? [], port, operator};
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

test('skills: the library actions reach the phone; memory-writing and whole-library actions do not', async t => {
  const h = await setup(t);
  const saved = await h.post({operation: 'iphone.skills', args: {action: 'save', name: '开无线局域网', description: '设置里打开无线局域网', expect: ['无线局域网']}});
  assert.equal(saved.body.status, 'ok');
  assert.match(saved.body.result.text, /saved "开无线局域网"/u);
  assert.deepEqual(h.calls.at(-1), {name: 'skills', arguments: {action: 'save', name: '开无线局域网', description: '设置里打开无线局域网', expect: ['无线局域网']}});
  for (const args of [{action: 'export'}, {action: 'import', data: '{}'}, {action: 'remember', text: 'x'}, {action: 'write_page', text: 'x'}, {action: 'save'}, {action: 'list', name: 1}]) {
    assert.equal((await h.post({operation: 'iphone.skills', args})).status, 400, JSON.stringify(args));
  }
  assert.equal(h.calls.length, 1);
});

test('do: no actions only to finish', async t => {
  const h = await setup(t);
  assert.equal((await h.post({operation: 'iphone.do', args: {actions: [], intent: '收尾'}})).status, 400);
  const r = await h.post({operation: 'iphone.do', args: {actions: [], intent: '收尾', finish: true}});
  assert.equal(r.body.status, 'ok');
  assert.deepEqual(h.calls.at(-1), {name: 'do', arguments: {actions: [], picture: false, intent: '收尾', finish: true}});
});

test('the backend and a voice task do not work the phone at the same time', async () => {
  let clock = 0, release;
  const calls = [];
  const relay = {connected: () => true, async callTool(_label, name, args) {
    calls.push(name);
    if (name === 'ask_poki' && !args.check && release === undefined) await new Promise(r => { release = r; });
    return {content: [{type: 'text', text: name === 'ask_poki' ? 'result: done: 好了\nPoki said: 好了' : 'app: 设置   read: x (1 ms)'}]};
  }};
  const worker = createPokiWorker({relay, label: 'p', now: () => clock, backendHoldMs: 1000, statusEveryMs: 1e9});
  // The backend's look holds the phone: a voice task is told busy until the hold ends or a do finishes.
  assert.equal((await worker.run('look', {}, {holder: 'backend'})).status, 'observed');
  assert.equal((await worker.run('task', {task: '放首歌'})).status, 'busy');
  clock = 500;
  assert.equal((await worker.run('do', {actions: [], intent: '收尾', finish: true}, {holder: 'backend'})).status, 'observed');
  // A voice task under way: the backend is told busy, and the phone sees nothing from it.
  const voice = worker.run('task', {task: '放首歌'});
  await new Promise(r => setImmediate(r));
  const before = calls.length;
  assert.equal((await worker.run('look', {}, {holder: 'backend'})).status, 'busy');
  assert.equal(calls.length, before);
  release();
  assert.equal((await voice).status, 'done');
  // A task handed to Poki by the backend holds the phone while Poki says it is working, past the usual hold.
  let working = true;
  const asking = createPokiWorker({relay: {connected: () => true, async callTool(_l, name, args) {
    return {content: [{type: 'text', text: name === 'ask_poki' && (args.task || working) ? 'working: started' : 'result: done: 好了\nPoki said: 好了'}]};
  }}, label: 'p', now: () => clock, backendHoldMs: 1000, maxMs: 300_000, statusEveryMs: 1e9});
  clock = 10_000;
  assert.equal((await asking.run('ask', {task: '读待办'}, {holder: 'backend'})).status, 'observed');
  clock += 120_000;
  assert.equal((await asking.run('task', {task: '放首歌'})).status, 'busy', 'still Poki\'s task: the voice waits');
  working = false;
  assert.match((await asking.run('ask', {check: true}, {holder: 'backend'})).text, /^result: done/u);
  clock += 1001;
  assert.equal((await asking.run('task', {task: '放首歌'})).status, 'done', 'answered: the usual hold, then the voice goes');
  // Without a finish the hold lapses on its own.
  await worker.run('look', {}, {holder: 'backend'});
  assert.equal((await worker.run('task', {task: '再放一首'})).status, 'busy');
  clock += 1001;
  assert.equal((await worker.run('task', {task: '再放一首'})).status, 'done');
});

test('a token file that is not private keeps the entry closed and says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'iphone-backend-'));
  const file = join(dir, 'token');
  writeFileSync(file, 'k'.repeat(64), {mode: 0o644});
  chmodSync(file, 0o644);
  const warned = [];
  assert.equal(backendTokenFile(file, {log: {warn: m => warned.push(m)}})(), '');
  assert.match(warned[0], /chmod 600/u);
  assert.doesNotMatch(warned[0], /k{8}/u);
});

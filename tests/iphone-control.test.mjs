// Synthetic: a fake Poki phone (its own Ed25519 key, made-up screens) dials the relay over a real
// WebSocket. This proves the protocol and the operator's rules, not a real iPhone.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {generateKeyPairSync, sign, randomBytes} from 'node:crypto';
import WebSocket from 'ws';
import {createPokiRelay, base32, secretHash, parseConnectorURL} from '../lib/iphone/poki-relay.mjs';
import {createIphoneOperator} from '../lib/iphone/operator.mjs';
import {readScreen} from '../lib/iphone/screen.mjs';
import {iphoneCall, iphoneOperation} from '../lib/iphone/tools.mjs';

function phoneKey() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const raw = publicKey.export({format: 'der', type: 'spki'}).subarray(12);
  return {raw, privateKey, label: base32(raw)};
}

const screenText = (app, lines = [], extra = '') => `app: ${app}   read: 2026-12-06T12:00:00Z (420 ms)${extra}\n${lines.join('\n')}`;

/** A phone that answers MCP like PokiCore: initialize, then tools/call through `answer`. */
async function dialPhone(port, key, secret, answer, {access} = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/${key.label}/connect`);
  const calls = [];
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.t === 'challenge') {
        const message = Buffer.concat([Buffer.from(`poki-relay-v1:${key.label}:`), Buffer.from(frame.nonce, 'base64')]);
        ws.send(JSON.stringify({t: 'hello', v: 1, key: key.raw.toString('base64'), sig: sign(null, message, key.privateKey).toString('base64'),
          access: access ?? [secretHash(secret)], app: '0.5.2'}));
      } else if (frame.t === 'ready') resolve();
      else if (frame.t === 'req') {
        const body = JSON.parse(frame.body);
        const reply = result => ws.send(JSON.stringify({t: 'res', id: frame.id, status: result === null ? 202 : 200,
          headers: {'content-type': 'application/json', 'mcp-session-id': 's1'}, body: result === null ? '' : JSON.stringify({jsonrpc: '2.0', id: body.id, result})}));
        if (body.method === 'initialize') reply({protocolVersion: '2025-06-18', capabilities: {tools: {}}});
        else if (body.method === 'notifications/initialized') reply(null);
        else if (body.method === 'tools/call') {
          calls.push(body.params);
          Promise.resolve(answer(body.params)).then(text => text !== undefined && reply({content: [{type: 'text', text}], isError: false}));
        }
      }
    });
    ws.on('close', code => reject(Object.assign(Error('closed'), {code})));
  });
  return {ws, calls};
}

async function harness(t, options = {}) {
  const key = phoneKey(), secret = randomBytes(32).toString('base64url');
  const relay = createPokiRelay({phones: [{label: key.label, secretHash: secretHash(secret)}], ...options});
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { relay.close(); server.close(); });
  return {key, secret, relay, port: server.address().port};
}

const model = decisions => {
  const seen = [];
  const complete = async function* ({messages}) { seen.push(messages.at(-1).content); yield JSON.stringify(decisions.shift() ?? {stuck: 'no plan'}); };
  return {complete, seen};
};

test('connector URL keeps only the label and the secret hash', () => {
  const key = phoneKey();
  const parsed = parseConnectorURL(`https://relay.example/v1/${key.label}/${'a'.repeat(43)}/mcp`);
  assert.equal(parsed.label, key.label);
  assert.equal(parsed.secretHash, secretHash('a'.repeat(43)));
  assert.equal(parseConnectorURL('https://relay.example/v1/short/secret/mcp'), null);
});

test('a phone with the right key and connector is accepted and answers tools/call', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, () => screenText('Calculator'));
  t.after(() => phone.ws.close());
  assert.equal(h.relay.connected(h.key.label), true);
  const result = await h.relay.callTool(h.key.label, 'look', {picture: false});
  assert.equal(readScreen(result).app, 'Calculator');
  assert.equal(readScreen(result).readMs, 420);
});

test('a phone whose connector list lacks V is refused', async t => {
  const h = await harness(t);
  await assert.rejects(dialPhone(h.port, h.key, h.secret, () => '', {access: [secretHash('someone else')]}), error => error.code === 4401);
  assert.equal(h.relay.connected(h.key.label), false);
});

test('a key that does not match the label is refused', async t => {
  const h = await harness(t);
  const stranger = phoneKey();
  await assert.rejects(dialPhone(h.port, {...stranger, label: h.key.label}, h.secret, () => ''), error => error.code === 4401);
});

test('open with a search: launch, then the model drives until done; time is split by leg', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, params => params.name === 'do' && params.arguments.actions[0]?.launch
    ? screenText('示例点评', ['  1 SearchField "搜索商户"', '  2 Button "附近"'])
    : screenText('示例点评', ['+ 7 Cell "示例川菜馆 4.8分"', '+ 8 Cell "示例面馆 4.5分"']));
  t.after(() => phone.ws.close());
  const {complete, seen} = model([{do: [{type: '川菜', ref: 1}, {key: 'return'}], why: '搜索'}, {done: true, result: '搜索结果页，第一家示例川菜馆 4.8 分'}]);
  const records = [];
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete, record: e => records.push(e)});
  const outcome = await operator.run(...iphoneCall('iphone_open', {app: '示例点评', query: '川菜'}));
  assert.equal(outcome.status, 'observed');
  assert.match(outcome.result, /示例川菜馆/u);
  assert.equal(phone.calls.length, 2, 'one launch and one action batch; no extra look or connection check');
  assert.match(seen[0], /搜索「川菜」/u);
  const [record] = records;
  assert.equal(record.timing.pokiCalls, 2);
  assert.equal(record.timing.phoneReadMs, 840);
  assert.ok(!JSON.stringify(record).includes('示例川菜馆'), 'screen content stays out of the timing record');
});

test('a draft stops at the text: Return is refused and nothing after typing is sent', async t => {
  const h = await harness(t);
  const text = '我晚十分钟到，示例消息';
  const phone = await dialPhone(h.port, h.key, h.secret, params => {
    const actions = params.arguments.actions ?? [];
    if (actions[0]?.launch) return screenText('示例聊天', ['  3 Cell "示例好友"']);
    if (actions.some(a => a.type)) return screenText('示例聊天', ['  9 TextField "输入框"'], `\nthe field now reads "${text}"`);
    return screenText('示例聊天', ['  9 TextField "输入框"', ' 10 Button "发送"']);
  });
  t.after(() => phone.ws.close());
  const {complete} = model([
    {do: [{tap: 3}], why: '打开对话'},
    {do: [{type: text, ref: 9}, {tap: 10}], why: '填好并发送'},
    {do: [{key: 'return'}], why: '发送'},
  ]);
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete});
  const outcome = await operator.run(...iphoneCall('iphone_send', {app: '示例聊天', to: '示例好友', text}));
  assert.equal(outcome.status, 'draft_ready');
  assert.equal(outcome.text, text);
  const sent = phone.calls.flatMap(call => call.arguments.actions ?? []);
  assert.ok(!sent.some(a => a.tap === 10), 'the tap after typing was cut from the batch');
  assert.ok(!sent.some(a => a.key === 'return'), 'Return is never sent while drafting');
});

test('a locked phone stops the task and says so', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, () => screenText('Home screen', [], '\nscreen: locked (the owner has to unlock the phone before anything can be done)'));
  t.after(() => phone.ws.close());
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete: model([]).complete});
  const outcome = await operator.run('play', {app: '示例音乐', what: '示例歌'});
  assert.equal(outcome.status, 'locked');
});

test('no phone connected answers offline at once', async t => {
  const h = await harness(t);
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete: model([]).complete});
  assert.equal((await operator.run('screen', {})).status, 'offline');
});

test('a phone that drops mid-action reports unknown, never success', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, () => { setTimeout(() => phone.ws.terminate(), 20); return undefined; });
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete: model([]).complete});
  const outcome = await operator.run('open', {app: '示例音乐'});
  assert.equal(outcome.status, 'unknown');
});

test('done is not believed when another app is in front', async t => {
  const h = await harness(t);
  let n = 0;
  const phone = await dialPhone(h.port, h.key, h.secret, () => (n++ === 0 ? screenText('示例音乐') : screenText('示例浏览器')));
  t.after(() => phone.ws.close());
  const {complete} = model([{do: [{tap: 4}], why: '播放'}, {done: true, result: '在播放'}]);
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete});
  const outcome = await operator.run('play', {app: '示例音乐', what: '示例歌'});
  assert.equal(outcome.status, 'unconfirmed');
});

test('tool arguments are checked; backend raw do needs an intent', () => {
  assert.throws(() => iphoneCall('iphone_play', {what: '示例歌'}), /App/u);
  assert.deepEqual(iphoneCall('iphone_screen', {}), ['screen', {}]);
  assert.throws(() => iphoneOperation('iphone.do', {actions: [{tap: 1}]}), /intent/u);
  assert.deepEqual(iphoneOperation('iphone.look', {}), ['look', {full: false}]);
  assert.throws(() => iphoneOperation('iphone.pay', {}), /Unknown/u);
});

test('sockets that never say hello are bounded; the owner phone still gets in once they go', async t => {
  const h = await harness(t, {maxWaiting: 2});
  const silent = [];
  const closes = [];
  for (let i = 0; i < 3; i++) {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/v1/${h.key.label}/connect`);
    silent.push(ws);
    closes.push(new Promise(resolve => ws.on('close', code => resolve(code))));
    // The first two get a challenge; the third is closed before one is sent.
    await Promise.race([new Promise(resolve => ws.on('message', resolve)), closes[i]]);
  }
  const third = await Promise.race([closes[2], new Promise(r => setTimeout(() => r('open'), 1000))]);
  assert.equal(third, 4429, 'the third waiting socket is refused');
  for (const ws of silent) ws.terminate();
  await Promise.all(closes.slice(0, 2));
  const phone = await dialPhone(h.port, h.key, h.secret, () => screenText('示例音乐'));
  t.after(() => phone.ws.close());
  assert.equal(h.relay.connected(h.key.label), true);
});

test('the private config can hold the hash alone, and must be private', async t => {
  const {mkdtemp, writeFile, chmod} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {readIphoneConfig} = await import('../lib/iphone/tools.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'iphone-config-'));
  const key = phoneKey(), file = join(dir, 'phones.json');
  await writeFile(file, JSON.stringify({phones: [{owner: 'owner-fixture', label: key.label, secretHash: secretHash('fixture-secret')}]}), {mode: 0o600});
  assert.deepEqual(readIphoneConfig(file).phones, [{owner: 'owner-fixture', label: key.label, secretHash: secretHash('fixture-secret')}]);
  await chmod(file, 0o644);
  assert.throws(() => readIphoneConfig(file), /private/u);
});

test('a captured hello cannot be replayed: the secret hash alone gets nobody in', async t => {
  const h = await harness(t);
  // A real phone connects once; an eavesdropper keeps its hello (key, signature, access hashes).
  let captured;
  {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/v1/${h.key.label}/connect`);
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('message', data => {
        const frame = JSON.parse(data.toString());
        if (frame.t === 'challenge') {
          const message = Buffer.concat([Buffer.from(`poki-relay-v1:${h.key.label}:`), Buffer.from(frame.nonce, 'base64')]);
          captured = {t: 'hello', v: 1, key: h.key.raw.toString('base64'), sig: sign(null, message, h.key.privateKey).toString('base64'), access: [secretHash(h.secret)], app: '0.5.2'};
          ws.send(JSON.stringify(captured));
        } else if (frame.t === 'ready') resolve();
      });
    });
    ws.close();
  }
  // Replaying it on a new connection answers a different nonce, so the signature no longer verifies.
  const replay = new WebSocket(`ws://127.0.0.1:${h.port}/v1/${h.key.label}/connect`);
  const code = await new Promise(resolve => {
    replay.on('message', data => { if (JSON.parse(data.toString()).t === 'challenge') replay.send(JSON.stringify(captured)); });
    replay.on('close', resolve);
  });
  assert.equal(code, 4401);
  // Nor does the hash with any other key: the label pins the phone's public key.
  const stranger = phoneKey();
  await assert.rejects(dialPhone(h.port, {...stranger, label: h.key.label}, h.secret, () => ''), error => error.code === 4401);
  assert.equal(h.relay.connected(h.key.label), false);
});

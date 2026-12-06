// Synthetic: a fake Poki phone (its own Ed25519 key, made-up screens) dials the relay over a real
// WebSocket. This proves the protocol and the operator's rules, not a real iPhone.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {generateKeyPairSync, sign, randomBytes} from 'node:crypto';
import WebSocket from 'ws';
import {createPokiRelay, base32, secretHash, parseConnectorURL} from '../lib/iphone/poki-relay.mjs';
import {createIphoneOperator, parseDecision} from '../lib/iphone/operator.mjs';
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
          Promise.resolve(answer(body.params)).then(out => {
            if (out === undefined) return;
            // A string is the text alone; {text, image} adds a screenshot as Poki attaches it.
            const content = typeof out === 'string' ? [{type: 'text', text: out}]
              : [{type: 'text', text: out.text}, ...(out.image ? [{type: 'image', data: out.image, mimeType: 'image/jpeg'}] : [])];
            reply({content, isError: false});
          });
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

test('the connector file is read again: a phone added after start gets in, a removed one is dropped', async t => {
  const {mkdtempSync, writeFileSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {iphoneFromEnv, relayHostFromEnv} = await import('../lib/iphone/from-env.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'iphone-reload-')), file = join(directory, 'connector.json');
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  writeFileSync(file, JSON.stringify({phones: []}), {mode: 0o600});
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + clock;
  t.after(() => { Date.now = realNow; });
  const quiet = {info() {}, warn() {}};
  const iphone = iphoneFromEnv({VOICE_IPHONE_CONNECTOR_FILE: file, VOICE_IPHONE_OWNER: 'owner-fixture', RTC_H5_PUBLIC_ORIGIN: 'https://made-up.example'}, {log: quiet});
  assert.ok(iphone, 'the relay is on while the file is named, before it lists a phone');
  assert.equal(iphone.host, 'made-up.example');
  assert.equal(iphone.operator.configured(), false);
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => iphone.relay.handleUpgrade(req, socket, head));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { iphone.relay.close(); server.close(); });
  const port = server.address().port, key = phoneKey(), secret = randomBytes(32).toString('base64url');

  await assert.rejects(dialPhone(port, key, secret, () => screenText('Calculator')), /404/u);
  assert.equal(iphone.relay.handles(`/v1/${key.label}/connect`), false, 'closed: no phone in the file, the path is not taken');
  writeFileSync(file, JSON.stringify({phones: [{owner: 'owner-fixture', label: key.label, secretHash: secretHash(secret)}]}), {mode: 0o600});
  clock += 1500;
  const phone = await dialPhone(port, key, secret, () => screenText('Calculator'));
  t.after(() => phone.ws.close());
  assert.equal(iphone.operator.configured(), true);
  assert.equal(iphone.operator.connected(), true);
  assert.equal(iphone.relay.handles(`/v1/${key.label}/connect`), true);

  writeFileSync(file, JSON.stringify({phones: []}), {mode: 0o600});
  clock += 1500;
  assert.equal(iphone.relay.handles(`/v1/${key.label}/connect`), false, 'removal closes the relay at the next dial');
  assert.equal(iphone.operator.connected(), false);
  assert.deepEqual(iphone.relay.labels(), []);

  // Two phones in the file; one removed: that one is refused at its next dial, the other still gets in.
  const other = phoneKey(), otherSecret = randomBytes(32).toString('base64url');
  const both = [{owner: 'owner-fixture', label: key.label, secretHash: secretHash(secret)}, {owner: 'someone', label: other.label, secretHash: secretHash(otherSecret)}];
  writeFileSync(file, JSON.stringify({phones: both}), {mode: 0o600});
  clock += 1500;
  const again = await dialPhone(port, key, secret, () => screenText('Calculator'));
  t.after(() => again.ws.close());
  writeFileSync(file, JSON.stringify({phones: both.slice(1)}), {mode: 0o600});
  clock += 1500;
  await assert.rejects(dialPhone(port, key, secret, () => screenText('Calculator')), /404/u);
  assert.equal(iphone.relay.connected(key.label), false, 'its live link is dropped too');
  const kept = await dialPhone(port, other, otherSecret, () => screenText('Calculator'));
  t.after(() => kept.ws.close());

  assert.equal(relayHostFromEnv({VOICE_IPHONE_RELAY_HOST: 'relay.example', RTC_H5_PUBLIC_ORIGIN: 'https://other.example'}), 'relay.example');
  assert.equal(relayHostFromEnv({}), '');
  assert.equal(iphoneFromEnv({}), null);
});

// A made-up "screenshot": random bytes standing in for a JPEG; only its passage is checked.
const fakePicture = () => randomBytes(3000).toString('base64');

test('each step the model sees the screenshot beside the elements; the record keeps its size only', async t => {
  const h = await harness(t);
  const picture = fakePicture();
  const phone = await dialPhone(h.port, h.key, h.secret, params => params.arguments.picture === false
    ? screenText('示例音乐')
    : {text: params.arguments.actions?.[0]?.launch ? screenText('示例音乐', ['  1 SearchField "搜索"']) : screenText('示例音乐', ['+ 4 Button "暂停"']), image: picture});
  t.after(() => phone.ws.close());
  const asked = [];
  const complete = async function* ({messages}) { asked.push(messages.at(-1).content); yield JSON.stringify(asked.length === 1 ? {do: [{tap: [120, 640]}], why: '点封面'} : {done: true, result: '正在播放示例歌曲'}); };
  const records = [];
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete, record: e => records.push(e)});
  const outcome = await operator.run(...iphoneCall('iphone_play', {app: '示例音乐', what: '示例歌曲'}));
  assert.equal(outcome.status, 'observed');
  assert.ok(phone.calls.every(call => call.arguments.picture === true), 'pictures are asked for on every driven step');
  assert.deepEqual(phone.calls[1].arguments.actions, [{tap: [120, 640]}], 'a point the model read off the picture is passed through');
  for (const content of asked) {
    assert.ok(Array.isArray(content));
    assert.equal(content[1].image_url.url, `data:image/jpeg;base64,${picture}`);
  }
  const text = JSON.stringify(records);
  assert.ok(!text.includes(picture.slice(0, 40)), 'the picture never reaches the record');
  assert.equal(records[0].segments.find(s => s.kind === 'poki').pictureBytes, 3000);
});

test('opening an app without a search asks for no picture; a screen question is answered from one', async t => {
  const h = await harness(t);
  const picture = fakePicture();
  const phone = await dialPhone(h.port, h.key, h.secret, params => params.arguments.picture
    ? {text: screenText('示例相册', ['  1 Image "照片"']), image: picture} : screenText('示例相册', ['  1 Image "照片"']));
  t.after(() => phone.ws.close());
  const asked = [];
  const complete = async function* ({messages}) { asked.push(messages.at(-1).content); yield '照片里是一只编造的橘猫。'; };
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete});
  assert.equal((await operator.run(...iphoneCall('iphone_open', {app: '示例相册'}))).status, 'observed');
  assert.equal(phone.calls[0].arguments.picture, false);
  assert.equal(asked.length, 0);

  const plain = await operator.run(...iphoneCall('iphone_screen', {}));
  assert.equal(phone.calls[1].arguments.picture, false, 'labels only when nothing is asked');
  assert.equal(plain.answer, undefined);

  const outcome = await operator.run(...iphoneCall('iphone_screen', {question: '照片里是什么'}));
  assert.equal(phone.calls[2].arguments.picture, true);
  assert.equal(outcome.answer, '照片里是一只编造的橘猫。');
  assert.match(asked[0][0].text, /照片里是什么/u);
  assert.equal(asked[0][1].image_url.url, `data:image/jpeg;base64,${picture}`);

  const noPictures = createIphoneOperator({relay: h.relay, label: h.key.label, complete, pictures: false});
  await noPictures.run(...iphoneCall('iphone_screen', {question: '照片里是什么'}));
  assert.equal(phone.calls[3].arguments.picture, false, 'VOICE_IPHONE_PICTURES=0 keeps to the elements');
});

test('a slow cold start whose answer has no screen is checked with a look before it is called a failure', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, params => params.name === 'do' && params.arguments.actions[0]?.launch
    ? 'launch: still waiting for the app'
    : params.name === 'look' ? screenText('示例音乐', ['  1 SearchField "搜索"']) : screenText('示例音乐', ['  9 Button "暂停"']));
  t.after(() => phone.ws.close());
  const {complete} = model([{do: [{type: '示例歌', ref: 1}], why: '搜索'}, {done: true, result: '正在播放示例歌'}]);
  const records = [];
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete, record: e => records.push(e)});
  const outcome = await operator.run('play', {app: '示例音乐', what: '示例歌'});
  assert.equal(outcome.status, 'observed');
  assert.deepEqual(phone.calls.map(c => c.name), ['do', 'look', 'do']);
  assert.equal(records[0].segments[0].noScreen, true);
});

test('a reply that is not an action is asked for once more; its kind is recorded, its words are not', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, () => screenText('示例音乐', ['  1 Button "播放"']));
  t.after(() => phone.ws.close());
  const replies = ['好的，我来点播放。', JSON.stringify({do: [{tap: 1}], why: '点播放'}), JSON.stringify({done: true, result: '在播放'})];
  const complete = async function* () { yield replies.shift(); };
  const records = [], stages = [];
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete, record: e => records.push(e)});
  const outcome = await operator.run('play', {app: '示例音乐', what: '示例歌'}, {onStage: s => stages.push(s)});
  assert.equal(outcome.status, 'observed');
  assert.deepEqual(records[0].segments.filter(s => s.kind === 'model').map(s => s.decision), ['unparsed', 'do', 'done']);
  assert.ok(!JSON.stringify(records[0]).includes('我来点播放'));
  assert.deepEqual(stages, ['手机：打开示例音乐', '手机：点播放']);
});

test('the operator model failing is said as such, not as a dropped phone', async t => {
  const h = await harness(t);
  const phone = await dialPhone(h.port, h.key, h.secret, () => screenText('示例音乐'));
  t.after(() => phone.ws.close());
  const complete = async function* () { throw Error('board model HTTP 502'); };
  const operator = createIphoneOperator({relay: h.relay, label: h.key.label, complete});
  const outcome = await operator.run('play', {app: '示例音乐', what: '示例歌'});
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.message, /模型/u);
});

test('the first whole JSON object is read: fences, a second object and braces in strings', () => {
  assert.deepEqual(parseDecision('```json\n{"do":[{"tap":1}],"why":"a}"}\n```\n{"done":true}'), {do: [{tap: 1}], why: 'a}'});
  assert.equal(parseDecision('没有 JSON'), null);
});

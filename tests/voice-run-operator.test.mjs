import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomBytes} from 'node:crypto';
import {connectOperator} from '../scripts/candidate/run-operator.mjs';
import {nexusModel} from '../lab/realtime-direct-tools/cloud-wire.mjs';

test('trial operator reads a fresh invoker on renewal and retries failed handshakes without dropping active work', async (t) => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1700000000000});
  const origin = 'https://trial.run.app';
  const make = (aud = origin) =>
    't.' + Buffer.from(JSON.stringify({aud, exp: Date.now() / 1000 + 3600})).toString('base64url') + '.test';
  const sockets = [],
    events = [];
  let credential = make();
  class Socket extends EventEmitter {
    constructor(url, {headers}) {
      super();
      this.bearer = headers['x-serverless-authorization'];
      this.readyState = 1;
      this.responses = [];
      sockets.push(this);
    }
    ready() {
      this.emit('message', JSON.stringify({event: 'ready', model: nexusModel}));
    }
    send(data) {
      this.responses.push(JSON.parse(data));
    }
    terminate() {
      this.close();
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  const response = Promise.withResolvers();
  const opts = {
    origin,
    token: randomBytes(32).toString('hex'),
    Socket,
    jwt: () => credential,
    observe: (e) => events.push(e),
    adapter: {
      endpoint: 'https://api.fireworks.ai/inference/v1/chat/completions',
      modelId: nexusModel,
      nexusFetch: () => response.promise,
    },
  };
  assert.throws(() => connectOperator({...opts, jwt: make('https://other.run.app')}), /Invalid invoker/);
  assert.throws(() => connectOperator({...opts, jwt: 'private invalid value'}), /^Error: Invalid invoker$/);
  const operator = connectOperator(opts);
  t.after(() => operator.stop());
  const tick = (ms) => t.mock.timers.tick(ms);
  assert.equal(sockets[0].bearer, 'Bearer ' + credential);
  sockets[0].ready();
  tick(44 * 60000 - 1000);
  const id = '1'.repeat(36);
  sockets[0].emit(
    'message',
    JSON.stringify({
      id,
      request: {
        model: nexusModel,
        messages: [{role: 'user', content: 'fixture'}],
        stream: true,
        reasoning_effort: 'low',
      },
    }),
  );
  const first = credential;
  credential = make('https://other.run.app');
  tick(1000);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].readyState, 1);
  credential = make();
  tick(3500);
  assert.equal(sockets[1].bearer, 'Bearer ' + credential);
  sockets[1].close();
  tick(3500);
  sockets[2].ready();
  const receipt = JSON.stringify({model: nexusModel, choices: [], usage: {prompt_tokens: 2}});
  response.resolve(new Response('data: ' + receipt + '\n\ndata: [DONE]\n\n'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(sockets[0].responses.some((r) => r.id === id && r.end));
  assert.equal(sockets[2].responses.length, 0);
  sockets[0].close();
  tick(20 * 60000);
  assert.equal(sockets.length, 3);
  credential = first;
  sockets[2].close();
  tick(3500);
  assert.equal(sockets.length, 3);
  credential = make();
  tick(3500);
  assert.equal(sockets[3].bearer, 'Bearer ' + credential);
  tick(15000);
  assert.equal(sockets[3].readyState, 3);
  tick(3500);
  sockets[4].ready();
  operator.refresh();
  operator.refresh();
  assert.equal(sockets.length, 6);
  sockets[5].ready();
  operator.stop();
  operator.refresh();
  tick(60 * 60000);
  assert.equal(sockets.length, 6);
  assert.ok(sockets.every((ws) => ws.readyState === 3));
  assert.doesNotMatch(JSON.stringify(events), /Bearer|\.test|fixture/);
});

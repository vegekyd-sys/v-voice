import test from 'node:test';
import assert from 'node:assert/strict';
import {createAssetsClient} from './board-assets-client.mjs';

// 12/06 production: a picture was on the phone's screen, but the page only said so 47 s later, together with the next
// thing made. It loaded while a request was on its way; that request did not carry it, and once the shelf had been
// quiet for a few seconds nothing asked again until the next tool event.
test('a picture shown while a request is on its way is told right after that request', async () => {
  let clock = 0, release;
  const timers = [], bodies = [];
  const client = createAssetsClient({
    now: () => clock,
    setTimer: (fn, ms) => { const timer = {fn, at: clock + ms}; timers.push(timer); return timer; },
    clearTimer: timer => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    request: body => { bodies.push(body); return new Promise(resolve => { release = () => resolve({assets: [{id: 'a1', kind: 'image', state: 'ready', url: 'https://cdn.test/a1.png'}], stamp: 1, picked: '', busy: false}); }); },
  });
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const fire = async () => { const timer = timers.shift(); clock = Math.max(clock, timer.at); timer.fn(); await settle(); };
  // The shelf as the page first learns it.
  client.poke(); await fire(); release(); await settle();
  while (timers.length) { clock += 60000; await fire(); release(); await settle(); }
  const before = bodies.length;
  // A tool event asks again; the shelf has not changed (same stamp).
  client.poke(); await fire();
  assert.equal(bodies.length, before + 1);
  // The picture loads while that request is out, and the request comes back long after anything last changed.
  client.shown('a1', 4 / 3);
  clock += 60000;
  release(); await settle();
  assert.equal(timers.length, 1, 'asked again');
  await fire();
  assert.equal(bodies.length, before + 2);
  assert.deepEqual(bodies.at(-1).seen, ['a1']);
  release(); await settle();
  client.dispose();
});

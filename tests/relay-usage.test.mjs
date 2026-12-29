import {request} from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, writeFile, chmod, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLiveH5Server} from '../lab/gpt-live-h5/server.mjs';
import {createIosBindings} from '../lib/ios-bindings.mjs';
import {readRelayUsage} from '../lib/relay-usage.mjs';
import {planWindows} from '../scripts/relay-usage/nexus.mjs';

const digest = s => createHash('sha256').update(s).digest('hex');
const usageToken = s => digest('vvoice-usage-v1:' + digest(s));

test('only personal widget credentials can read the projected snapshot', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-usage-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const secret = 'owner-fixture-'.repeat(3);
  const file = join(directory, 'usage.json');
  const updated = Math.floor(Date.now() / 1000);
  await writeFile(file, JSON.stringify({version:1, updated, privateField:'private-fixture', providers:[
    {name:'Claude Code', state:'ready', windows:[{label:'周', used:0, reset:updated+60, email:'private-fixture'}]},
    {name:'Grok', state:'unavailable'},
  ]}), {mode:0o600});
  const bridge = createLiveH5Server({basePath:'/voice', publicOrigin:'https://voice.example.com',
    accessToken:secret, gateway:{}, relayUsageFile:file});
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  t.after(() => bridge.dispose());
  const url = 'http://127.0.0.1:' + bridge.server.address().port + '/voice/api/relay-usage';
  const read = (token, suffix='') => new Promise((resolve, reject) => {
    const req = request(url + suffix, {headers:{host:'voice.example.com', authorization:'Bearer '+token}}, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve(new Response(Buffer.concat(parts), {status:res.statusCode, headers:res.headers})));
    });
    req.on('error', reject);
    req.end();
  });
  for (const token of ['', secret, usageToken('guest')]) assert.equal((await read(token)).status, 403);
  assert.equal((await read(usageToken(secret), '?phone=public')).status, 403);
  const reply = await read(usageToken(secret));
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  const data = await reply.json();
  assert(!JSON.stringify(data).includes('private-fixture'));
  assert.equal(data.providers.find(p => p.name === 'Claude Code').windows[0].used, 0);
  assert.equal(data.providers.find(p => p.name === 'Grok').state, 'unavailable');
  await chmod(file, 0o644);
  assert.equal((await read(usageToken(secret))).status, 503);
});

test('a widget grant follows the owner device expiry, rotation and revocation', async () => {
  let at = 1000;
  const store = createIosBindings({now:()=>at, permits:()=>true, basePath:'/voice', publicOrigin:'https://voice.example.com'});
  const owner = {id:'tianyi', permissionProfile:'personal-tianyi', accessToken:'x'.repeat(40)};
  const principal = {type:'entry', entry:'tianyi'};
  const handoff = new URL(store.issue(owner,principal).bindingUrl);
  const device = await store.redeem(owner, new URLSearchParams(handoff.hash.slice(1)).get('bind'));
  const token = usageToken(device.deviceAccess);
  assert(store.allowsUsageWidget(owner,token));
  assert(!store.allowsUsageWidget({...owner,id:'group'},token));
  assert(!store.allowsUsageWidget({...owner,accessToken:'y'.repeat(40)},token));
  assert.equal(store.authorize(owner,token,{}),null);
  at = device.expiresAt;
  assert(!store.allowsUsageWidget(owner,token));
  at = 1001;
  await store.revoke(owner,principal,store.list(owner,principal)[0].id);
  assert(!store.allowsUsageWidget(owner,token));
});

test('the v1 widget takes four live subscriptions in priority order and keeps the balance separate', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-usage-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const file = join(directory, 'usage.json');
  const updated = Math.floor(Date.now()/1000);
  const window = {label:'周', used:0, reset:updated+300};
  const monthly = {label:'月', used:18.7, reset:updated+3600};
  const short = {label:'5 小时', used:100, reset:updated+75};
  const balance = {name:'DeepSeek', state:'ready', currency:'USD', balance:9};
  const names = ['Codex','Claude Code','Gemini','Fireworks','Grok'];
  const sample = async (overrides = {}) => {
    const rows = names.map(name => ({name, state:'ready',
      windows:name === 'Fireworks' ? [{...monthly, key:'private'}, short] : [window],
      ...overrides[name]}));
    await writeFile(file, JSON.stringify({version:1,updated,providers:[balance,...rows.reverse()]}), {mode:0o600});
    const result = await readRelayUsage(file);
    assert.deepEqual(result.providers.pop(), balance);
    assert.equal(result.providers.length, 4);
    return result.providers;
  };
  const all = await sample();
  assert.deepEqual(all.map(p=>p.name), ['Codex','Claude Code','Gemini','Fireworks']);
  assert.deepEqual(all[3].windows, [monthly,short]);
  for (const name of names) {
    const other = names.filter(n=>n !== name);
    for (const invalid of [{state:'unconfigured'}, {state:'unavailable'}, {windows:[]},
      {windows:[{...short,reset:updated-10}]}, {windows:[{...short,used:101}]}]) {
      assert.deepEqual((await sample({[name]:invalid})).map(p=>p.name), other, name);
    }
  }
  const few = await sample({'Claude Code':{state:'unavailable'}, Gemini:{state:'unconfigured'}});
  assert.deepEqual(few.map(p=>p.name), ['Codex','Fireworks','Grok','Claude Code']);
  assert.equal(few[3].state,'unavailable');
  assert.deepEqual((await sample()).map(p=>p.name), all.map(p=>p.name));
});

test('Fireworks uses the verified user’s actual plan limits and ignores unrelated details', async () => {
  const now = Date.parse('2026-12-10T04:00:00Z');
  const endTime = '2026-12-10T05:00:00Z';
  const resource = 'accounts/test/users/owner';
  const calls = [];
  const identity = new Response(null,{headers:{'x-fireworks-account-id':'accounts/test',
    'x-fireworks-developer-email':'owner+app@example.org'}});
  const user = {name:resource,email:'owner+app@example.org'};
  const monthly = {usedPercent:0,endTime:'2027-01-01T00:00:00Z'};
  const rollingWindow = {usedPercent:103.1,endTime};
  const get = async path => {
    calls.push(path);
    if (path === '/verifyApiKey') return identity;
    if (path.startsWith('/v1/accounts/test/users?')) return Response.json({users:[user]});
    assert.equal(path,'/v1/' + resource + '/nexusPlanUsage');
    return Response.json({monthly,rollingWindow,name:resource,overageStatus:'ACTIVE'});
  };
  assert.deepEqual(await planWindows(get,now), [
    {label:'月',used:0,reset:Date.parse(monthly.endTime)/1000},
    {label:'5 小时',used:100,reset:Date.parse(endTime)/1000},
  ]);
  assert.equal(new URLSearchParams(calls[1].split('?')[1]).get('filter'),'email="owner+app@example.org"');
  assert.equal((await planWindows(get,Date.parse(endTime))).length,1);
  monthly.usedPercent = '10';
  await assert.rejects(planWindows(get,Date.parse(endTime)),/No active/);
  for (const users of [[], [user,user], [{name:'accounts/other/users/owner'}],
    [{...user,email:'someone@example.org'}], [{name:resource+'/../admin'}]]) {
    await assert.rejects(planWindows(async path => path === '/verifyApiKey' ? identity : Response.json({users}), now),
      /Ambiguous/);
  }
  await assert.rejects(planWindows(async () => new Response(null),now),/Missing/);
});

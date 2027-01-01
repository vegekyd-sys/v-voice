#!/usr/bin/env node
// Verify the two immutable artifacts, including the installed phone's own
// authentication, catalog and media path against the test-only engine doubles.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {copyFile,cp,mkdir,mkdtemp,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import assert from 'node:assert/strict';
import {verifyPortal} from './verify-portal.mjs';
import {exportRole} from './export-voice-role.mjs';

const root=resolve(import.meta.dirname,'..');
const digest=b=>createHash('sha256').update(b).digest('hex');
async function verify(dir,schema){
  const m=JSON.parse(await readFile(join(dir,'manifest.json')));
  assert.equal(m.schema,schema);
  assert.equal(digest(JSON.stringify(m.files)),m.filesSha256);
  for(const f of m.files){
    const path=resolve(dir,f.path);
    assert.ok(path.startsWith(dir+'/'));
    const data=await readFile(path);
    assert.equal(data.length,f.bytes);
    assert.equal(digest(data),f.sha256);
  }
  return m;
}
if(process.argv.length!==4)throw Error('Specify the cloud service and connector artifact directories');
const engine=resolve(process.argv[2]),site=resolve(process.argv[3]);
const service=await verify(engine,'v-voice-cloud-v1');
const connector=await verify(site,'v-voice-web-v1');
assert.equal(connector.commit,service.commit);
assert.equal(connector.version,service.version);
assert.match(connector.version,/^voice-cloud\./);
assert.ok(!connector.files.some(f=>/^(cloud\/|lab\/realtime-direct-tools\/(ultra-|qwen-|seed-asr\.mjs|seed3-speech))/.test(f.path)));
const browser=await readFile(join(site,'lab/gpt-live-h5/app-bundle.mjs'),'utf8');
assert.ok(!connector.files.some(f=>/\/(?:voice-workspace|voice-harness|workspace-worker|program-sound)\.mjs$|\/openclaw\//.test(f.path)));
assert.deepEqual(Object.keys(await import(join(site,'lab/voice-ai.mjs'))).sort(),['parseSSE','skillDirectory','stripFrontmatter']);
const three=await readFile(join(site,'lab/gpt-live-h5/board-three.js'));
assert.ok(browser.includes(digest(three)),'3D renderer hash must match the installed script');
assert.ok(browser.includes(connector.version));
assert.doesNotMatch(browser,/VOICE_RUN_|VOICE_CLOUD_TOKEN|VOICE_CLOUD_DEEPSEEK_KEY|VOICE_CALL_SUMMARY_API_KEY|VOICE_BOARD_API_KEY|X-Subscription-Token|VOICE_BOARD_BRAVE_KEY|VOICE_CLOUD_NEXUS_SOCKET|VOICE_CLOUD_REACTION_KEY|api\.deepseek\.com|v-operator-/i);
assert.ok(browser.includes('avatarReactionRequests')&&browser.includes('assets/')&&browser.includes('dataset.poses'));
assert.ok(!connector.files.some(f=>/v-operator-|\/poses\/|avatar-decision\.mjs|role\.json|avatar-(?:catalog|telemetry)/.test(f.path)));
for(const name of ['main.mjs','nexus-broker.mjs','portal-main.mjs','portal/portal.js','run.mjs'])execFileSync(process.execPath,['--check',join(engine,name)]);
const worker=await readFile(join(engine,'run.mjs'),'utf8');
assert.match(worker,/VOICE_RUN_DEEPSEEK_KEY/);
assert.match(worker,/deepseek-images/);
assert.doesNotMatch(worker,/@tanstack\/ai|voice-workspace-exec-v1/);
const comparison=service.comparisonOnly===true;
assert.equal(worker.includes('/qa/guarded-nexus'),comparison);
assert.equal(worker.includes('VOICE_RUN_GUARD_SHA256'),comparison);
assert.doesNotMatch(worker,/openrouter\.ai|VOICE_STRIPE_KEY|VOICE_PORTAL_CONFIG|VOICE_CLOUD_REACTION_KEY/i);
for(const name of ['Dockerfile','.dockerignore'])
  assert.equal(service.files.some(f=>f.path===name),!comparison);
if(!comparison){
  const [recipe,ignore]=await Promise.all(['Dockerfile','.dockerignore'].map(n=>readFile(join(engine,n),'utf8')));
  assert.match(recipe,/^USER 1000:1000$/m);
  assert.match(recipe,/^CMD \["node", "\/app\/run\.mjs"\]$/m);
  assert.deepEqual([...recipe.matchAll(/^COPY (\S+)/gm)].map(m=>m[1]).sort(),
    ['node_modules/opencc-js','node_modules/pinyin-pro','node_modules/undici','node_modules/ws','run.mjs']);
  assert.match(ignore,/^!node_modules\/undici\/\*\*$/m);
  assert.ok(service.files.some(f=>f.path==='node_modules/undici/index.js'));
  assert.ok(ignore.startsWith('**\n'));
  assert.doesNotMatch(ignore,/stripe|portal|main\.mjs|nexus-broker|admin/);
}
assert.ok(browser.includes('用量与充值'));
const js=await readFile(join(engine,'portal/portal.js'),'utf8');
assert.doesNotMatch(js,/VOICE_STRIPE_KEY|VOICE_STRIPE_WEBHOOK|VOICE_CLOUD_TOKEN|VOICE_CLOUD_REACTION_KEY|VOICE_PORTAL_SITE_KEY|sk_live_|whsec_/);
assert.ok(service.files.some(f=>f.path==='portal/wave.webp'));
const temp=await mkdtemp(join(tmpdir(),'voice-web-'));
try{
  await verifyPortal(engine,temp);
  const copy=join(temp,'phone');
  await cp(site,copy,{recursive:true});
  await symlink(join(root,'node_modules'),join(copy,'node_modules'),'dir');
  await symlink(join(root,'cloud'),join(copy,'cloud'),'dir');
  await mkdir(join(copy,'tests'));
  const tests=['tests/voice-cloud.test.mjs','tests/customer-web.test.mjs'];
  for(const test of tests)await copyFile(join(root,test),join(copy,test));
  // Exclude fleet-only imports. These tests assert the actual installed
  // session, authorization, TLS and board paths without any provider calls.
  execFileSync(process.execPath,['--test','--test-name-pattern=TLS|OAuth|hosted Ultra|installed region|unambiguous locator|verified phone|in a group|no account can be inferred|private hosted phones',...tests],
    {cwd:copy,env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,VOICE_AGENT_NAME:'示例助手'},stdio:'inherit'});
  for(const role of ['static','dynamic']){
    const gallery=role==='dynamic';
    const {env}=exportRole(join(temp,role),{name:gallery?'动态助手':'静态助手',gallery});
    execFileSync(process.execPath,['--test','--test-name-pattern=installed role','tests/customer-web.test.mjs'],
      {cwd:copy,env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,VOICE_VERIFY_ROLE:role,...env},stdio:'inherit'});
  }
} finally {await rm(temp,{recursive:true,force:true});}
console.log(JSON.stringify({verified:true,version:service.version,commit:service.commit}));

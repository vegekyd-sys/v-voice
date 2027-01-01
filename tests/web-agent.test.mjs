import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {agentIndex,browserText,compileText} from '../scripts/web-agent.mjs';
import {singlePortraitApp,singlePortraitBoard,singlePortraitServer} from '../scripts/web-portrait.mjs';
import {readAgentAvatar,serveAgentAvatar} from '../lab/gpt-live-h5/web-feishu/agent.mjs';

const h5='lab/gpt-live-h5/';
const file=name=>new URL('../'+name,import.meta.url);
const source=name=>readFile(file(name),'utf8');
async function browserModule(code,agent) {
  const document={documentElement:{dataset:{voiceAgent:agent}}};
  const url='data:text/javascript;base64,'+Buffer.from('const document='+JSON.stringify(document)+';\n'+
    code.replaceAll('globalThis.document','document')).toString('base64');
  return import(url);
}

test('compiled board libraries keep shader symbols and never import the agent',()=>{
  const js='(()=>{const label=" V ";})()';
  for (const name of [h5+'board-three.js','lab/voice-ai.mjs']) assert.equal(compileText(name,js),js);
});

test('resolve only source labels. Never rewrite a caller, protocol role, URL or rendered transcript',async()=>{
  const text=compileText(h5+'call-view.mjs',[
    "export const title = '和 V 通话', label='V 的声音', site='V Voice';",
    "export const message = q=>`${q}\\nV：收到`;",
    "export const backend = {backend:'V', key:'delegate_to_v', id:'V-backend-summary', code:'V12', url:'/v-voice'};",
  ].join('\n'));
  const input='V 说「V Voice」，请打开 /V/，成本为 $&。';
  for(const [name,title,label] of [['小顾','和小顾通话','小顾的声音'],['Luna','和 Luna 通话','Luna 的声音'],
    [undefined,'和助手通话','助手的声音'],['V Clone','和 V Clone 通话','V Clone 的声音']]) {
    const mod=await browserModule(text,name);
    assert.equal(mod.title,title);
    assert.equal(mod.label,label);
    assert.equal(mod.site,'语音通话');
    assert.equal(mod.message(input),input+'\n'+(name||'助手')+'：收到');
    assert.deepEqual(mod.backend,{backend:'V',key:'delegate_to_v',id:'V-backend-summary',code:'V12',url:'/v-voice'});
  }
  const jsx=await browserText(h5+'ui/call-ui.jsx','export const view = q=><div aria-label="V">V<span>{q}</span></div>');
  assert.match(jsx,/voiceAgent/);
  assert.doesNotMatch(jsx,/["']V["']|process\.env/);
});

test('the first HTML, title, accessible name, and React use the same text before and after hydration',async()=>{
  const html=agentIndex(await source(h5+'index.html'));
  const module=file(h5+'web-feishu/agent.mjs').href;
  for (const [name,title] of [['小顾','和小顾通话'],['','和助手通话'],['R&D','和 R&amp;D 通话'],
    ['<x>"$&','和 &lt;x&gt;&quot;$&amp; 通话']]) {
    const result=execFileSync(process.execPath,['--input-type=module','-e',
      "import {readFileSync} from 'node:fs';import {renderAgentPage} from '"+module+
      "';process.stdout.write(renderAgentPage(readFileSync(0,'utf8')));"],{env:{VOICE_AGENT_NAME:name},input:html,encoding:'utf8'});
    assert.ok(result.includes('<title>'+title+'</title>'),title);
    assert.doesNotMatch(result,/__VOICE_|<x>|v-operator|V VOICE|v-voice-icon/);
    assert.equal(result.match(/<img [^>]*agent-avatar/gu)?.length,1);
    assert.match(result,/data-voice-agent="[^"]+"/u);
  }
});

test('one digest-checked public avatar with a neutral default and no path in the response',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'voice-avatar-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const fallback=readAgentAvatar({});
  assert.equal(fallback.type,'image/svg+xml');
  assert.doesNotMatch(fallback.bytes.toString(),/script|href=|image |tianyi|v-operator|animation|animate/iu);
  const picture=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const filename=join(dir,'original-private-name.png');
  await writeFile(filename,picture);
  const env={VOICE_AGENT_AVATAR:filename,VOICE_AGENT_AVATAR_SHA256:createHash('sha256').update(picture).digest('hex')};
  const avatar=readAgentAvatar(env);
  assert.equal(avatar.type,'image/png');
  assert.deepEqual(avatar.bytes,picture);
  const response={writeHead(status,headers){this.status=status;this.headers=headers},end(bytes){this.bytes=bytes}};
  serveAgentAvatar(response,avatar);
  assert.equal(response.status,200);
  assert.equal(response.headers['cache-control'],'no-store');
  assert.equal(response.headers['x-content-type-options'],'nosniff');
  assert.doesNotMatch(JSON.stringify(response.headers),/private-name/);
  assert.deepEqual(response.bytes,picture);
  await writeFile(filename,'<svg></svg>');
  assert.throws(()=>readAgentAvatar(env),/changed/);
  assert.throws(()=>readAgentAvatar({...env,VOICE_AGENT_AVATAR_SHA256:createHash('sha256').update('<svg></svg>').digest('hex')}),/Unsupported/);
});

test('static portrait drops reactions and original character descriptions while keeping the board and task state',async()=>{
  const app=singlePortraitApp(await source(h5+'app.js'));
  assert.doesNotMatch(app,/avatarReactions|avatarTelemetry|avatarContext|mountAvatar|avatar\?\./u);
  assert.match(app,/function taskState/);
  const server=singlePortraitServer(await source(h5+'server.mjs'));
  assert.doesNotMatch(server,/\/api\/avatar|AVATAR_FILES|avatarOwners|v-operator/);
  assert.match(server,/taskActivity/);
  assert.match(server,/serveAgentAvatar/);
  assert.match(server,/\/api\/board/);
  const board=compileText(h5+'board-assets.mjs',singlePortraitBoard(await source(h5+'board-assets.mjs')));
  assert.doesNotMatch(board,/V的头像|小何的\|V的|银白长发|v-avatar\.jpg/u);
  assert.match(board,/__voiceAgentName/u);
  assert.throws(()=>singlePortraitApp(app),/Review/);
});

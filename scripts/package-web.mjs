// npm run package -- --web DIR. The same source revision as fleet, built
// without private entry points, native shells, TV hardware or device installers.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,chmod} from 'node:fs/promises';
import {dirname,join,posix,relative} from 'node:path';
import {build} from 'esbuild';
import {CLOUD_UPDATES,WEB_FEISHU_UPDATES} from '../lab/gpt-live-h5/web-feishu/changelog.mjs';
import {buildUi} from './build-ui.mjs';
import {buildBrowser,buildEntryBootstrap} from './build-browser.mjs';

import {agentIndex,browserText,compileText} from './web-agent.mjs';
import {omit,singlePortraitApp,installedPortraitApp,singlePortraitBoard,singlePortraitServer} from './web-portrait.mjs';
import {AVATAR_CATALOG} from '../lab/gpt-live-h5/avatar-catalog.mjs';

const h5='lab/gpt-live-h5/';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const offline=`const disabled=()=>{throw Error('This release is for web and Feishu only');};
export const createIosBindings=disabled, iosAppDownload=disabled, createConversationEntries=disabled;
export const personalSessionKey=disabled, createOwnerWorkspace=disabled, createPhoneHarness=disabled;
export const PROJECT_RULES='',WORKSPACE_RULES='',voiceWorkspace=disabled,workspaceActivity=disabled,workspaceDisplay=disabled;
export const nativeWorkspaceDisplay=disabled,programSound=disabled;
export class IosBindingAuthorizationError extends Error {}
`;
function excluded(name) {
  if (/^lab\/(?:robot\/|rtc-h5\/assets\/v-|realtime-direct-tools\/device-endpoint\.mjs)/u.test(name) ||
      /^lab\/gpt-live-h5\/(?:assets\/v-|avatar(?!-state\.mjs))/u.test(name)) return true;
  return name==='lab/realtime-direct-tools/tv-control-policy.mjs' || /^(?:scripts|skills)\//u.test(name) ||
    /^lib\/(?:ios-bindings|phone-provisioning|private-phone-file|conversation-entries)\.mjs$/u.test(name) ||
    (name.startsWith(h5) && /^(?:tv-|assets\/tv-|ios-|personal-session\.|program-sound\.)/u.test(name.slice(h5.length)));
}

export function webCss(css) {
  css=omit(css,'/* TV: the shared page','/* ---------- call board:');
  css=omit(css,'/* Keep small print legible on the software-rendered TV','/* The live picture sits');
  css=omit(css,'/* Home already enlarges the portrait','/* The camera occupies the same stage');
  css=css.replace(/^ *html\[data-tv-layout="full"\] [^{}\n]+\{[^{}\n]*\}$/gmu,'');
  if (/data-tv-|\.tv-(island|avatar|return)/u.test(css)) throw Error('Review remaining TV styles');
  return css+'\n.avatar-name { max-width: min(84vw, 460px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }\n'+
    '.report-transcript article>span, .camera-who, .session-eyebrow { overflow-wrap: anywhere; }\n';
}
function browserOnly(js) {
  // No TV bridge, startup sound, home-screen requests or standby socket.
  // Regular browser dialEndpoint, capture, device tools and redial are shared.
  js=omit(js,'const tvHost=installTvHost(','const contentView =');
  js=omit(js,'function discardDesktopRequest()','const speakerCandidate=');
  js=omit(js,'  if(tvHost)console.info(\'VTVAudio stats','  if (speakerCandidate()||RELAY_MODELS.includes(chosenModel))');
  return js.replaceAll(/^\s*try \{ window\.VTVStartupCue[^\n]*$/gmu,'')
    .replace(/^    standbyEnabled=Boolean\(tvHost.*\n    if\(standbyEnabled\).*\n/mu,'')
    .replace('standby:standbyEnabled?takeTvTransport():null,','')
    .replace('const parallelTvCapture=Boolean(tvHost&&hasTvArrayCapture());','const parallelTvCapture=false;')
    .replace(/\btvHost\b/gu,'null');
}

// Only applied to reviewed release source, never to a customer's instructions,
// call history, names, environment or conversation data.
export function standaloneText(text) {
  return text.replaceAll('https://openclaw.tianyi.live','')
    .replaceAll('，并可连接 iOS App。','。')
    .replace(/https:\/\/testflight\.apple\.com\/join\/[a-z0-9]+/giu,'')
    .replaceAll('Your long-term partnership is with Tianyi (Chinese name: 天懿).','Respect the signed-in caller and the current conversation.')
    .replaceAll('You are Tianyi\'s partner, not Tianyi\'s voice.', 'Speak for yourself. Do not impersonate the caller.')
    .replaceAll('Tianyi\'s self-evolving AI partner','a self-evolving AI partner')
    .replaceAll('电话入口属于天懿的账号，当前说话人可能是天懿或一起聊天的人。','以当前会话核实的身份为准，发言者也可能是身边的人。')
    .replaceAll('正在和天懿交流的 V','正在接听电话的 V')
    .replaceAll('天懿（Tianyi）的自我进化 AI 伙伴','这个工作区的 AI 伙伴')
    .replaceAll('天懿的 AI 伙伴','这个工作区的 AI 伙伴')
    .replaceAll('查天懿的个人记忆','查当前会话有权使用的记忆')
    .replaceAll('查询天懿本人的飞书日程','查询当前已授权账号的飞书日程')
    .replaceAll('Tianyi（天懿）','机主').replaceAll('天懿','机主')
    .replaceAll('Tianyi','the owner').replaceAll('tianyi','legacy-owner');
}

export async function packageWeb({connector=false,root,commit,names,target}) {
  const source=async name=>readFile(join(root,name),'utf8');
  // Only the three board helpers belong in a customer's web package. Import
  // them directly so even side effects from the workspace SDK are excluded.
  const boardHelpers=await build({absWorkingDir:root,stdin:{resolveDir:root,contents:[
    "export {skillDirectory} from '@tanstack/ai-skills/node';",
    "export {stripFrontmatter} from '@tanstack/ai-skills';",
    "export {parseSSE} from '@tanstack/ai-utils/http';",
  ].join('\n')},bundle:true,platform:'node',target:'node22',format:'esm',minify:true,write:false,
    legalComments:'eof',footer:{js:'/* '+await source('node_modules/@tanstack/ai-skills/LICENSE')+'*/'}});
  const notes=await source(h5+'changelog.mjs');
  const start=notes.indexOf('export function mountChangelog('),end=notes.indexOf('export const ',start);
  if(start<0 || end<start) throw Error('Review the web changelog renderer');
  const changelog='export const VOICE_UPDATES = '+JSON.stringify(connector?[...CLOUD_UPDATES,...WEB_FEISHU_UPDATES]:WEB_FEISHU_UPDATES,null,2)+';\n'+notes.slice(start,end);
  // The native shells hash the shared JSX, application and changelog sources.
  // Keep those sources byte-identical. Derive the installed UI at build time,
  // before minification, and reject drift instead of silently shipping controls.
  const state=(await source(h5+'avatar-state.mjs')).split('export const ACTIVITY_LABELS =');
  if(state.length!==2) throw Error('Review task activity boundary');
  const tasks='export const ACTIVITY_LABELS ='+state[1];
  const frames=await source(h5+'web-feishu/frames.mjs');
  const poses=JSON.stringify(AVATAR_CATALOG.map(({id,label,scene,frame})=>({id,label,scene,frame})));
  const textPlugin={name:'standalone-identity',setup(build) {
    build.onLoad({filter:/\/lab\/gpt-live-h5\/.*\.(?:mjs|jsx)$/},async ({path})=>{
      if (/\/(?:assets|vendor)\/|bundle\.mjs$/u.test(path)) return;
      const name=relative(root,path);
      const contents=name===h5+'avatar-state.mjs'?tasks+(connector?'\n'+frames:''):
        connector&&name===h5+'avatar-catalog.mjs'
          ?`const byId=new Map(${poses}.map(item=>[item.id,item]));export const avatarPicture=id=>byId.get(id)??null;`
          :await browserText(name,await source(name));
      return {contents,resolveDir:dirname(path),loader:'js'};
    });
  }};
  const installed={name:'standalone-ui',setup(build){
    build.onLoad({filter:/\/ui\/call-ui\.jsx$/},async ({path})=>{
      const jsx=await readFile(path,'utf8');
      const settings=/<section className="settings-section" aria-labelledby="settingsDeviceTitle">[\s\S]*?<\/section>/gu;
      if (jsx.match(settings)?.length!==1 || !jsx.includes('state.iosBindingAvailable&&') ||
          !jsx.includes("binding=value.kind==='binding'")) throw Error('Review native-only UI boundaries');
      const page=jsx
        .replaceAll('v-operator-home-1024.webp','agent-avatar')
        .replace('<img id="avatarPrevious" alt="" hidden />',connector?'$&':'')
        .replace('className="avatar-name" href=', 'className="avatar-name" title="V" href=')
        .replace("Array.from(context.accountLabel)[0]:'V'","Array.from(context.accountLabel)[0]:'访'")
        .replace(settings,connector?`{(['/console/','/voice/console/'].includes(document.body.dataset.voicePortal)||
          document.body.dataset.voicePortal?.startsWith('https://'))&&
          <section className="settings-section">
            <h3>V Voice</h3>
            <a className="access-option" target="_blank" rel="noopener noreferrer" href={document.body.dataset.voicePortal}>
              <span>用量与充值<small>登录后查看语音账单、可用积分与充值记录</small></span>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><path d="M3 13L13 3M4 3h9v9"/></svg>
            </a>
          </section>}`:'')
        .replaceAll('state.tvHost','false')
        .replace('state.iosBindingAvailable&&','false&&')
        .replace("value?.kind==='binding'&&",'false&&')
        .replace("binding=value.kind==='binding'",'binding=false')
        .replace(/\bbinding\?/gu,'false?');
      return {resolveDir:dirname(path),loader:'js',contents:await browserText(relative(root,path),page)};
    });
  }};
  const ui=Buffer.from(await buildUi(undefined,{plugins:[installed,textPlugin]}));
  const lesson=Buffer.from(await buildUi(join(root,h5+'ui/lesson-app.jsx'),{plugins:[textPlugin]}));
  const relay=(await source(h5+'relay-audio.mjs')).replace(/^ +if\(buffered\)console\.info\('VTVAudio stats [^\n]*\n/mu,'');
  const web={name:'web-only',setup(build){
    build.onLoad({filter:/\/app\.js$/},async({path})=>{
      const js=await readFile(path,'utf8');
      const nativeAction=/^    (?:open|create|copy|revoke)Binding: .*IosBinding\(.*$/gmu;
      if (js.match(nativeAction)?.length!==4) throw Error('Review native-only phone actions');
      const contents=(connector?installedPortraitApp:singlePortraitApp)(browserOnly(js.replace(nativeAction,'')));
      return {contents:await browserText(relative(root,path),contents),resolveDir:dirname(path)};
    });
    build.onLoad({filter:/\/relay-audio\.mjs$/},({path})=>({contents:relay,resolveDir:dirname(path)}));
    build.onLoad({filter:/\/ui-bundle\.mjs$/},()=>({contents:ui}));
    build.onLoad({filter:/\/tv-host\.mjs$/},()=>({contents:'export const installTvHost=()=>null, tvDefaultModel=()=>({});'}));
    build.onLoad({filter:/\/tv-array-capture\.mjs$/},()=>({contents:'export const captureTvArray=()=>null, hasTvArrayCapture=()=>false, warmTvAudio=()=>{}, tvArraySupportsModel=()=>false;'}));
    build.onLoad({filter:/\/changelog\.mjs$/},()=>({contents:compileText(h5+'changelog.mjs',changelog,{browser:true})}));
  }};
  const session=(await source('lab/realtime-direct-tools/session.mjs'))
    .replace('./voice-workspace.mjs','../../lib/fleet-adapters.mjs')
    .replace('./tv-control-policy.mjs','./tool-write-policy.mjs')
    .replace("import {ROBOT_PRESENTATION_INSTRUCTIONS} from '../robot/robot-semantics.mjs';","const ROBOT_PRESENTATION_INSTRUCTIONS='';");
  const overrides=new Map([
    ['lab/voice-ai.mjs',Buffer.from(boardHelpers.outputFiles[0].contents)],
    [h5+'web-feishu/agent.mjs',await source(h5+'web-feishu/agent.mjs')],
    [h5+'web-feishu/role.mjs',await source(h5+'web-feishu/role.mjs')],
    [h5+'web-feishu/agent-avatar.svg',await source(h5+'web-feishu/agent-avatar.svg')],
    [h5+'avatar-state.mjs',tasks],
    [h5+'board-assets.mjs',singlePortraitBoard(await source(h5+'board-assets.mjs'))],
    [h5+'index.html',agentIndex(await source(h5+'index.html'))],
    [h5+'comparison.html',(await source(h5+'comparison.html')).replace('听听 V 的不同表达','试听不同表达').replace('V VOICE · ','').replace('v-voice-icon.svg','agent-avatar')],
    [h5+'lesson-routes.mjs',(await source(h5+'lesson-routes.mjs')).replace('type="image/svg+xml" href="./assets/v-voice-icon.svg"','href="./assets/agent-avatar"').replace('<html lang="zh-CN">','<html lang="zh-CN" data-voice-agent="${agentHtml}">')
      .replace(/^/u,"import {agentHtml} from './web-feishu/agent.mjs';\n")],
    [h5+'lesson-bundle.mjs',lesson],
    ['lib/fleet-adapters.mjs',offline],
    ['lab/realtime-direct-tools/session.mjs',session],
    [h5+'styles.css',webCss(await source(h5+'styles.css'))],
    [h5+'phone-echo-worker.js',(await source(h5+'phone-echo-worker.js')).replace('assets/tv-aec/','assets/phone-aec/')],
    [h5+'app.js',"import './app-bundle.mjs';\n"],
    [h5+'ui-bundle.mjs',ui],
    [h5+'app-bundle.mjs',Buffer.from(await buildBrowser({plugins:[web,textPlugin]}))],
    [h5+'changelog.mjs',changelog],
    [h5+'entry-bootstrap.js',Buffer.from(await buildEntryBootstrap({plugins:[textPlugin]}))],
    // This codec is also used by the phone relay. It is in the browser bundle.
    [h5+'entry-startup.mjs',(await source(h5+'entry-startup.mjs')).replace('./tv-opus.mjs','./phone-codec.mjs')],
    [h5+'relay-audio.mjs',relay.replace('./tv-opus.mjs','./phone-codec.mjs')],
    [h5+'phone-codec.mjs',await source(h5+'tv-opus.mjs')],
    [h5+'server.mjs',singlePortraitServer(await source(h5+'server.mjs'),connector).replaceAll('tv-opus.mjs','phone-codec.mjs').replaceAll('assets/tv-aec/','assets/phone-aec/')],
  ]);
  if (!connector) {
    const provider='lab/realtime-direct-tools/ultra-voice-provider.mjs';
    overrides.set(provider,(await source(provider)).replace('./voice-harness.mjs','../../lib/fleet-adapters.mjs'));
  }
  if (connector) {
    // No engine or local fallback in the hosted distribution.
    const server=overrides.get(h5+'server.mjs');
    const start=server.indexOf('    const cloud=Boolean(web && process.env.VOICE_CLOUD_URL)');
    const end=server.indexOf('    const conversation={traitsFor,floorJudge',start);
    if(start<0||end<0)throw Error('Review cloud boundary');
    overrides.set(h5+'server.mjs',server.slice(0,start)+`    const cloud=true;
    if (!web?.login || web.publicCalls || lessons) throw Error('Private phone required');
    const ultraVoice=await (await import('../realtime-direct-tools/cloud-connector.mjs')).hostedVoice(process.env);
`+server.slice(end));
    const path='lab/realtime-direct-tools/session.mjs';
    const code=overrides.get(path).replace("import {UltraVoiceBridge, ULTRA_MODEL} from './ultra-voice-provider.mjs';",
      "const ULTRA_MODEL='ultra-cloud';");
    const from=code.indexOf('      if(ultra.bridge)return ultra.bridge(owned,voiceOptions);');
    const to=code.indexOf('    const makeBridge=',from);
    if(from<0||to<0)throw Error('Review cloud bridge boundary');
    overrides.set(path,code.slice(0,from)+'      return ultra.bridge(owned,voiceOptions);\n    };\n'+code.slice(to));
    names=names.filter(name=>!/^lab\/(?:pstn-bridge\/|realtime-direct-tools\/(?:ultra-|seed-asr\.mjs|seed3-(?:ogg|speech)|qwen-))/u.test(name));
  }
  // Mobile browsers use AEC3 for models with selfInterrupts. Include its
  // runtime and license independently of the excluded TV microphone array.
  for(const name of ['webrtcaec3-0.3.0.js','webrtcaec3-0.3.0.wasm','license.js','source.json'])
    overrides.set(h5+'assets/phone-aec/'+name,await readFile(join(root,h5+'assets/tv-aec/'+name)));
  const packaged=new Set([...names,'bin/v-lesson.mjs',...overrides.keys()].filter(name=>!excluded(name)));
  const files=[];
  const aliases=new Map([[h5+'speaker-routing.mjs','lab/speaker-native/client.mjs'],['lab/speaker-native/relay-audio.mjs',h5+'relay-audio.mjs']]);
  await mkdir(dirname(target),{recursive:true});
  await mkdir(target,{recursive:false});
  for(const name of [...packaged].sort()) {
    const file=join(target,name);
    let bytes=Buffer.from(overrides.get(name)??await readFile(join(root,name)));
    if(/\.(?:m?js|css|html|py|json|txt)$/u.test(name)){
      const raw=bytes.toString('utf8');
      const safe=standaloneText(raw);
      const text=/\.m?js$/u.test(name)?compileText(name,safe):safe;
      if(/v-operator-|v-avatar\.jpg|v-voice-icon|银白长发、齐刘海|\/api\/avatar-events|VOICE_CLOUD_REACTION_KEY/u.test(text)||
          (!connector&&text.includes('avatarReactionRequests')))throw Error('Review legacy portrait in '+name);
      if(/(?:\b(?:ou|oc|cli)_[a-z0-9]{16,}|tianyi|天懿|testflight\.apple|\/Users\/)/iu.test(text))throw Error('Review personal data in '+name);
      if (name === 'lib/feishu-card-confirmation.mjs' && /iOS App|TestFlight/u.test(text))
        throw Error('Native handoff in Feishu confirmation');
      if (name.endsWith('-bundle.mjs') && /vVoiceTV|VTV(?:Audio|Startup|Array)|电视阵列|电视语音|api\/dial-standby|iOS 绑定|TestFlight|在 iPhone 继续|ios-binding|下载 V Voice/u.test(text))
        throw Error('Native handoff in '+name);
      bytes=Buffer.from(text);
      if(/\.m?js$/u.test(name))for(const [,spec] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/gu)){
        const dep=posix.join(posix.dirname(name),spec.split(/[?#]/u,1)[0]);
        if(!packaged.has(aliases.get(dep)??dep))throw Error(name+' requires missing '+dep);
      }
    }
    await mkdir(dirname(file),{recursive:true});
    await writeFile(file,bytes,{flag:'wx'});await chmod(file,name.startsWith('bin/')?0o755:0o644);
    files.push({path:name,sha256:digest(bytes),bytes:bytes.length});
  }
  const manifest={schema:'v-voice-web-v1',version:(connector?CLOUD_UPDATES:WEB_FEISHU_UPDATES)[0].version,commit,clients:{web:true,feishu:true},gatewayProtocol:4,
    entrypoint:h5+'server.mjs',files,filesSha256:digest(JSON.stringify(files))};
  await writeFile(join(target,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({artifact:target,commit,files:files.length,bytes:files.reduce((sum,f)=>sum+f.bytes,0),filesSha256:manifest.filesSha256}));
}

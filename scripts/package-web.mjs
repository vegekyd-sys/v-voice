// npm run package -- --web DIR. The same source revision as fleet, built
// without private entry points, native shells, TV hardware or device installers.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,chmod} from 'node:fs/promises';
import {dirname,join,posix} from 'node:path';
import {WEB_FEISHU_UPDATES} from '../lab/gpt-live-h5/web-feishu/changelog.mjs';
import {buildUi} from './build-ui.mjs';
import {buildBrowser,buildEntryBootstrap} from './build-browser.mjs';

const h5='lab/gpt-live-h5/';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const offline=`const disabled=()=>{throw Error('This release is for web and Feishu only');};
export const createIosBindings=disabled, iosAppDownload=disabled, createConversationEntries=disabled;
export class IosBindingAuthorizationError extends Error {}
`;
function excluded(name) {
  return /^(?:scripts|skills)\//u.test(name) ||
    /^lib\/(?:ios-bindings|phone-provisioning|private-phone-file|conversation-entries)\.mjs$/u.test(name) ||
    (name.startsWith(h5) && /^(?:tv-|assets\/tv-|ios-|personal-session\.)/u.test(name.slice(h5.length)));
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

export async function packageWeb({root,commit,names,target}) {
  const source=async name=>readFile(join(root,name),'utf8');
  const notes=await source(h5+'changelog.mjs');
  const start=notes.indexOf('export function mountChangelog('),end=notes.indexOf('export const ',start);
  if(start<0 || end<start) throw Error('Review the web changelog renderer');
  const changelog='export const VOICE_UPDATES = '+JSON.stringify(WEB_FEISHU_UPDATES,null,2)+';\n'+notes.slice(start,end);
  // The native shells hash the shared JSX, application and changelog sources.
  // Keep those sources byte-identical. Derive the installed UI at build time,
  // before minification, and reject drift instead of silently shipping controls.
  const installed={name:'standalone-ui',setup(build){
    build.onLoad({filter:/\/ui\/call-ui\.jsx$/},async ({path})=>{
      const jsx=await readFile(path,'utf8');
      const settings=/<section className="settings-section" aria-labelledby="settingsDeviceTitle">[\s\S]*?<\/section>/gu;
      if (jsx.match(settings)?.length!==1 || !jsx.includes('state.iosBindingAvailable&&') ||
          !jsx.includes("binding=value.kind==='binding'")) throw Error('Review native-only UI boundaries');
      return {resolveDir:dirname(path),loader:'jsx',contents:jsx
        .replace(settings,'')
        .replace('state.iosBindingAvailable&&','false&&')
        .replace("value?.kind==='binding'&&",'false&&')
        .replace("binding=value.kind==='binding'",'binding=false')
        .replace(/\bbinding\?/gu,'false?')};
    });
  }};
  const ui=Buffer.from(await buildUi(undefined,{plugins:[installed]}));
  const web={name:'web-only',setup(build){
    build.onLoad({filter:/\/app\.js$/},async({path})=>{
      const js=await readFile(path,'utf8');
      const nativeAction=/^    (?:open|create|copy|revoke)Binding: .*IosBinding\(.*$/gmu;
      if (js.match(nativeAction)?.length!==4) throw Error('Review native-only phone actions');
      return {contents:js.replace(nativeAction,''),resolveDir:dirname(path)};
    });
    build.onLoad({filter:/\/ui-bundle\.mjs$/},()=>({contents:ui}));
    build.onLoad({filter:/\/tv-host\.mjs$/},()=>({contents:'export const installTvHost=()=>null, tvDefaultModel=()=>({});'}));
    build.onLoad({filter:/\/tv-array-capture\.mjs$/},()=>({contents:'export const captureTvArray=()=>null, hasTvArrayCapture=()=>false, warmTvAudio=()=>{}, tvArraySupportsModel=()=>false;'}));
    build.onLoad({filter:/\/changelog\.mjs$/},()=>({contents:changelog}));
  }};
  const overrides=new Map([
    ['lib/fleet-adapters.mjs',offline],
    [h5+'app.js',"import './app-bundle.mjs';\n"],
    [h5+'ui-bundle.mjs',ui],
    [h5+'app-bundle.mjs',Buffer.from(await buildBrowser({plugins:[web]}))],
    [h5+'changelog.mjs',changelog],
    [h5+'entry-bootstrap.js',Buffer.from(await buildEntryBootstrap())],
    // This codec is also used by the phone relay. It is in the browser bundle.
    [h5+'relay-audio.mjs',(await source(h5+'relay-audio.mjs')).replace('./tv-opus.mjs','./phone-codec.mjs')],
    [h5+'phone-codec.mjs',await source(h5+'tv-opus.mjs')],
    [h5+'server.mjs',(await source(h5+'server.mjs')).replaceAll('tv-opus.mjs','phone-codec.mjs')],
  ]);
  const packaged=new Set([...names,'bin/v-lesson.mjs',...overrides.keys()].filter(name=>!excluded(name)));
  const files=[];
  const aliases=new Map([[h5+'speaker-routing.mjs','lab/speaker-native/client.mjs'],['lab/speaker-native/relay-audio.mjs',h5+'relay-audio.mjs']]);
  await mkdir(dirname(target),{recursive:true});
  await mkdir(target,{recursive:false});
  for(const name of [...packaged].sort()) {
    const file=join(target,name);
    let bytes=Buffer.from(overrides.get(name)??await readFile(join(root,name)));
    if(/\.(?:m?js|css|html|py|json|txt)$/u.test(name)){
      const text=standaloneText(bytes.toString('utf8'));
      if(/(?:\b(?:ou|oc|cli)_[a-z0-9]{16,}|tianyi|天懿|testflight\.apple|\/Users\/)/iu.test(text))throw Error('Review personal data in '+name);
      if (name === 'lib/feishu-card-confirmation.mjs' && /iOS App|TestFlight/u.test(text))
        throw Error('Native handoff in Feishu confirmation');
      if (name.endsWith('-bundle.mjs') && /iOS 绑定|TestFlight|在 iPhone 继续|ios-binding|下载 V Voice/u.test(text))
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
  const manifest={schema:'v-voice-web-v1',version:WEB_FEISHU_UPDATES[0].version,commit,clients:{web:true,feishu:true},gatewayProtocol:4,
    entrypoint:h5+'server.mjs',files,filesSha256:digest(JSON.stringify(files))};
  await writeFile(join(target,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({artifact:target,commit,files:files.length,bytes:files.reduce((sum,f)=>sum+f.bytes,0),filesSha256:manifest.filesSha256}));
}

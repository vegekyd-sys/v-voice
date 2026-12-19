// npm run package -- --web DIR. The same source revision as fleet, built
// without private entry points, native shells, TV hardware or device installers.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,chmod} from 'node:fs/promises';
import {dirname,join,posix} from 'node:path';
import {buildBrowser,buildEntryBootstrap} from './build-browser.mjs';

const h5='lab/gpt-live-h5/';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const offline=`const disabled=()=>{throw Error('This release is for web and Feishu only');};
export const createIosBindings=disabled, iosAppDownload=disabled, createConversationEntries=disabled;
export class IosBindingAuthorizationError extends Error {}
`;
const updates=[{
  date:'2026-12-19',title:'网页与飞书语音通话',
  items:['在飞书单聊或群聊打开电话，确认身份后接着原来的对话聊。','通过浏览器拨号，通话时可查看文字和讲解板。可用的语音模型、相机和课件取决于本站配置。']
}];

function excluded(name) {
  return /^(?:scripts|skills)\//u.test(name) ||
    /^lib\/(?:ios-bindings|phone-provisioning|private-phone-file|conversation-entries)\.mjs$/u.test(name) ||
    (name.startsWith(h5) && /^(?:tv-|assets\/tv-|ios-|personal-session\.)/u.test(name.slice(h5.length)));
}

// Only applied to reviewed release source, never to a customer's instructions,
// call history, names, environment or conversation data.
export function standaloneText(text) {
  return text.replaceAll('https://openclaw.tianyi.live','')
    .replaceAll('Your long-term partnership is with Tianyi (Chinese name: 天懿).','Respect the signed-in caller and the current conversation.')
    .replaceAll('You are Tianyi\'s partner, not Tianyi\'s voice.', 'Speak for yourself. Do not impersonate the caller.')
    .replaceAll('Tianyi\'s self-evolving AI partner','a self-evolving AI partner')
    .replaceAll('Tianyi（天懿）','机主').replaceAll('天懿','机主')
    .replaceAll('Tianyi','the owner').replaceAll('tianyi','legacy-owner');
}

export async function packageWeb({root,commit,names,target}) {
  const source=async name=>readFile(join(root,name),'utf8');
  const notes=await source(h5+'changelog.mjs');
  const start=notes.indexOf('export function mountChangelog('),end=notes.indexOf('export const ',start);
  if(start<0 || end<start) throw Error('Review the web changelog renderer');
  const changelog='export const VOICE_UPDATES = '+JSON.stringify(updates,null,2)+';\n'+notes.slice(start,end);
  const web={name:'web-only',setup(build){
    build.onLoad({filter:/\/tv-host\.mjs$/},()=>({contents:'export const installTvHost=()=>null, tvDefaultModel=()=>({});'}));
    build.onLoad({filter:/\/tv-array-capture\.mjs$/},()=>({contents:'export const captureTvArray=()=>null, hasTvArrayCapture=()=>false, warmTvAudio=()=>{}, tvArraySupportsModel=()=>false;'}));
    build.onLoad({filter:/\/changelog\.mjs$/},()=>({contents:changelog}));
  }};
  const overrides=new Map([
    ['lib/fleet-adapters.mjs',offline],
    [h5+'app.js',"import './app-bundle.mjs';\n"],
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
      if(/(?:\b(?:ou|oc|cli)_[a-z0-9]{16,}|tianyi|天懿|\/Users\/)/iu.test(text))throw Error('Review personal data in '+name);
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
  const manifest={schema:'v-voice-web-v1',commit,clients:{web:true,feishu:true},gatewayProtocol:4,
    entrypoint:h5+'server.mjs',files,filesSha256:digest(JSON.stringify(files))};
  await writeFile(join(target,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({artifact:target,commit,files:files.length,bytes:files.reduce((sum,f)=>sum+f.bytes,0),filesSha256:manifest.filesSha256}));
}

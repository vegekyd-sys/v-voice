#!/usr/bin/env node
// Server artifact only. The installed phone is built separately with --connector.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cp,lstat,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {isBuiltin} from 'node:module';
import {build} from 'esbuild';
import {buildPortal} from './build-portal.mjs';
import {CLOUD_UPDATES} from '../lab/gpt-live-h5/web-feishu/changelog.mjs';

const root=resolve(import.meta.dirname,'..');
const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
if(!process.argv[2])throw Error('Specify a new directory for the private service artifact');
if(git('status','--porcelain'))throw Error('Commit and test the exact source before packaging');
const commit=git('rev-parse','HEAD'),target=resolve(process.argv[2]);
await mkdir(target,{recursive:false});
const dependencies=['ws','pinyin-pro','opencc-js','stripe','undici','postgres'];
const compare=process.argv[3]==='--guarded-comparison';
if(process.argv[3]&&!compare)throw Error('Unknown service build profile');
const output=await build({
  absWorkingDir:root,entryPoints:['cloud/main.mjs','cloud/nexus-broker.mjs','cloud/portal-main.mjs','cloud/run.mjs'],
  define:{VOICE_CLOUD_BUILD:'true',VOICE_GUARDED_COMPARISON:String(compare)},minifySyntax:true,
  platform:'node',target:'node22',format:'esm',charset:'utf8',bundle:true,packages:'external',
  // The personal service's unused lazy loader is tree-shaken. No operator
  // adapter, private configuration or local path is bundled into either entry.
  external:['/opt/*'],metafile:true,outdir:target,outExtension:{'.js':'.mjs'},
  plugins:[{name:'hosted-identity',setup(builder){
    // The personal X workspace SDK must never be part of the cloud engine.
    builder.onLoad({filter:/\/voice-harness\.mjs$/},()=>({
      contents:"export function createPhoneHarness(){throw Error('Personal workspace unavailable');}",
    }));
    // Remove fleet-specific names from provider defaults before bundling.
    // The installed site's per-call instructions and greeting supply its identity.
    builder.onLoad({filter:/\/(?:ultra-voice|seeduplex-realtime|grok)-provider\.mjs$/},async({path})=>({
      contents:(await readFile(path,'utf8'))
        .replaceAll('天懿，你好，我是 V，在呢。','你好，我在呢。')
        .replaceAll('你是正在和天懿交流的 V','你是正在接听电话的助手')
        .replaceAll('用 V 的声音','用你的声音')
        .replaceAll('刚接通免提电话的 V','刚接通免提电话的助手')
        .replaceAll('V 后台没有完成','后台没有完成'),
    }));
  }}],
});
for(const meta of Object.values(output.metafile.outputs)){
  for(const dependency of meta.imports){
    if(!isBuiltin(dependency.path)&&!dependencies.includes(dependency.path.split('/')[0]))
      throw Error('Review external service import '+dependency.path);
  }
}
for(const name of ['main.mjs','nexus-broker.mjs','portal-main.mjs','run.mjs']){
  const text=await readFile(join(target,name),'utf8');
  if((text.includes('/qa/guarded-nexus'))!==(compare&&name==='run.mjs'))throw Error('Review comparison build profile');
  // Fireworks returns account resource names containing lowercase "/users/".
  if(/openrouter\.ai\/api|\/opt\/openclaw-voice|天懿|prepareSecretsRuntimeSnapshot/iu.test(text)||text.includes('/Users/'))
    throw Error('Review service-only build boundary in '+name);
}
// A validation build has an extra restricted transport. Never ship it with
// the deployment recipe for a self-contained worker.
if(!compare) {
  await cp(join(root,'cloud/run.Dockerfile'),join(target,'Dockerfile'));
  await cp(join(root,'cloud/run.dockerignore'),join(target,'.dockerignore'));
}
for(const file of ['admin.css','index.html','admin.mjs'])await cp(join(root,'cloud/admin',file),join(target,'admin',file));
await buildPortal(join(target,'portal'));
const lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
for(const name of dependencies){
  const path='node_modules/'+name,source=join(root,path);
  const pkg=JSON.parse(await readFile(join(source,'package.json'),'utf8'));
  if(pkg.version!==lock.packages[path].version||Object.keys(pkg.dependencies??{}).length)
    throw Error('Review runtime dependencies for '+name);
  await cp(source,join(target,path),{recursive:true,dereference:true});
}
const digest=data=>createHash('sha256').update(data).digest('hex');
const files=[];
async function inspect(dir){
  for(const name of (await readdir(join(target,dir))).sort()){
    const path=join(dir,name);
    const stat=await lstat(join(target,path));
    if(stat.isDirectory())await inspect(path);
    else if(stat.isFile()){
      const data=await readFile(join(target,path));
      files.push({path,bytes:data.length,sha256:digest(data)});
    }else throw Error('Unexpected service file '+path);
  }
}
await inspect('');
const manifest={schema:'v-voice-cloud-v1',version:CLOUD_UPDATES[0].version,commit,files,filesSha256:digest(JSON.stringify(files))};
if(compare)manifest.comparisonOnly=true;
await writeFile(join(target,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
console.log(JSON.stringify({artifact:target,commit,files:files.length,filesSha256:manifest.filesSha256}));

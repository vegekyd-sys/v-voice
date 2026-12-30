// Only the server gets read-only mounts. No library mounts in bash, no
// resources or scripts, no paths from the caller. A guide is data, never a
// grant to run a command or make a new tool available.
import {constants as fs} from 'node:fs';
import {open,readlink} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {fileURLToPath} from 'node:url';
import {basename,dirname,join} from 'node:path';

const maxBytes=192*1024;
const page=3600;
const namePattern=/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u;
const privateText=/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\b(?:(?:sk|pk|ghp|gho|ghs|xox[baprs]|cli|ou|oc)[_-]|AKIA|LTAI)[\w-]{18,}\b)|\bbearer\s+[a-z\d+./_=-]{10,}|(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|密码|密钥)["']?\s*[=:：]\s*["']?[a-z\d+./_-]{8,}|(?:https?:\/\/)[^/\s:@]+:[^/\s@]+@/iu;
export function summary(s) {
  return typeof s==='string'&&!privateText.test(s) ? s.replace(/[\s\p{Cf}]+/gu,' ').trim().slice(0,240) : '';
}

export function skillIndex(report) {
  if (report?.agentId!=='makaron' || !report.workspaceDir || !report.managedSkillsDir) throw Error('Unavailable');
  const root=dirname(dirname(report.workspaceDir));
  const sources=new Map([
    ['openclaw-workspace',join(report.workspaceDir,'skills')],
    ['agents-skills-project',join(report.workspaceDir,'.agents/skills')],
    ['openclaw-managed',report.managedSkillsDir],
    ['openclaw-bundled',join(root,'runtime/openclaw/skills')],
    ['openclaw-extra',join(root,'state/plugin-skills')],
  ]);
  const byName=new Map();
  for (const s of report.skills) {
    if (!s.modelVisible || !s.eligible || s.disabled || s.blockedByAllowlist || s.blockedByAgentFilter ||
        !namePattern.test(s.name) || privateText.test(s.name) || typeof s.filePath!=='string' || !sources.has(s.source)) continue;
    const folder=basename(dirname(s.filePath));
    const managed=s.source==='openclaw-managed' && s.filePath===join(root,'.agents/skills',folder,'SKILL.md');
    if (!namePattern.test(folder) || (!managed && s.filePath!==join(sources.get(s.source),folder,'SKILL.md'))) continue;
    // Ambiguous names must never select a different guide by accident.
    byName.set(s.name,byName.has(s.name) ? null : {
      skill:s.name,description:summary(s.description),folder,source:s.source,
      bins:[s.requirements?.bins,s.requirements?.anyBins].flatMap(a=>Array.isArray(a)?a:[]).filter(b=>typeof b==='string')
    });
  }
  return [...byName.values()].filter(Boolean);
}

// The parent guide must itself admit a relative Markdown link. No URLs,
// dot segments, scripts or independent file lookup, even in this namespace.
function documents(text) {
  const links=new Set();
  for (const [,path] of text.matchAll(/\]\((?:\.\/)?((?:[\p{L}\p{N}_-]{1,64}\/){0,3}[\p{L}\p{N}_-]{1,80}\.md)\)/gu)) {
    if (path!=='SKILL.md' && path.length<=144 && !privateText.test(path)) links.add(path);
    if (links.size===128) break;
  }
  return links;
}

// Some manuals contain a sample API key inside a fenced command. Omit
// that entire example before extracting links, headings or page slices.
// Unclosed samples and all remaining suspicious text fail closed.
function withoutKeyExamples(text) {
  if (!privateText.test(text)) return text;
  const lines=text.split('\n');
  let start=-1;
  for (let i=0;i<lines.length;i++) {
    if (start<0) {
      if (/^\x60{3}[^\x60]*$/u.test(lines[i])) start=i;
    } else if (/^\x60{3}\s*$/u.test(lines[i])) {
      const code=lines.slice(start,i+1).join('\n');
      const match=privateText.exec(code)?.[0];
      if (match && /api[_-]?key/iu.test(match) && /x{4}|\.{3}/iu.test(match)) {
        lines.fill('',start,i+1);
        lines[start]='[已省略含密钥示例的代码段]';
      }
      start=-1;
    }
  }
  return lines.join('\n');
}

// Hold each directory open while descending so renames cannot redirect
// an in-flight request. Darwin has O_NOFOLLOW_ANY instead of procfs.
const any=process.platform==='darwin'?0x20000000:0;
async function pinned(path,read) {
  if (any) return read(path);
  const dir=await open(path,fs.O_RDONLY|fs.O_DIRECTORY|fs.O_NOFOLLOW);
  try { return await read('/proc/self/fd/'+dir.fd); }
  finally { await dir.close(); }
}
async function markdown(parent,[name,...rest]) {
  if (rest.length) return pinned(join(parent,name),child=>markdown(child,rest));
  const file=await open(join(parent,name),fs.O_RDONLY|fs.O_NONBLOCK|(any||fs.O_NOFOLLOW));
  try {
    const st=await file.stat();
    if (!st.isFile() || st.nlink!==1 || !st.size || st.size>maxBytes) throw Error('Invalid guide');
    const {buffer,bytesRead}=await file.read(Buffer.alloc(st.size+1),0,st.size+1,0);
    const after=await file.stat();
    if (bytesRead!==st.size || after.ctimeMs!==st.ctimeMs || after.nlink!==1) throw Error('Guide changed');
    const text=withoutKeyExamples(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead)));
    if (privateText.test(text) || text.includes('\0')) throw Error('Unavailable');
    return text;
  } finally { await file.close(); }
}

async function readGuide(mount,{source,folder,reference},offset,aliases) {
  if (!['openclaw-workspace','openclaw-managed','openclaw-bundled','agents-skills-project','openclaw-extra'].includes(source) ||
      typeof folder!=='string' || !namePattern.test(folder) || !Number.isSafeInteger(offset) || offset<0) throw Error('Invalid guide');
  let path=join(mount,source,folder);
  const alias=aliases[source+'/'+folder];
  if (alias && await readlink(path)===alias.link) path=join(mount,alias.root,folder);
  return pinned(path,async parent=>{
    const main=await markdown(parent,['SKILL.md']);
    const links=documents(main);
    if (reference!==undefined && !links.has(reference)) throw Error('Unlisted document');
    const text=reference ? await markdown(parent,reference.split('/')) : main;
    if (offset>=text.length) throw Error('Unavailable');
    const next=offset+page;
    const result={guide:text.slice(offset,next),...(next<text.length&&{next})};
    if (reference) result.reference=reference;
    else if (links.size) result.links=[...links].slice(0,8);
    if (!offset && result.next) {
      const sections=[];
      for (const m of text.matchAll(/^#{1,3}[ \t]+([^\n]{1,100})$/gmu)) {
        if (m.index>=page) sections.push({offset:m.index,title:m[1].trim().slice(0,56)});
        if (sections.length===12) break;
      }
      if (sections.length) result.sections=sections;
    }
    return result;
  });
}

// VLab's guides include owner-only files. A small unprivileged process
// sees the read-only roots, but has neither network nor Gateway credentials.
// The web service and terminal never mount those roots or run their scripts.
export function guideReader(mount,aliases={}) {
  return createServer(async (req,res)=>{
    try {
      if (req.method!=='GET' || req.url.length>1024) throw Error();
      const [source,folder,offset,reference]=JSON.parse(decodeURIComponent(req.url.slice(1)));
      res.end(JSON.stringify(await readGuide(mount,{source,folder,reference},offset,aliases)));
    } catch { res.writeHead(404).end(); }
  });
}

export function guidePage(socketPath,{source,folder,reference},offset,signal) {
  const path='/'+encodeURIComponent(JSON.stringify(reference===undefined?[source,folder,offset]:[source,folder,offset,reference]));
  return new Promise((resolve,reject)=>{
    request({socketPath,path,signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])},async res=>{
      try {
        if (res.statusCode!==200) throw Error('Guide unavailable');
        let body='';
        for await (const chunk of res.setEncoding('utf8')) body+=chunk;
        const result=JSON.parse(body);
        if (result.reference!==reference) throw Error('Unexpected document');
        resolve(result);
      } catch(e) { reject(e); }
    }).on('error',reject).end();
  });
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const dir=process.env.RUNTIME_DIRECTORY;
  if (!/^\/run\/voice-d-[a-z0-9-]{1,18}-guides$/u.test(dir) || !process.getuid()) throw Error('Expected isolated reader');
  guideReader('/opt/guides',JSON.parse(process.env.VOICE_LAB_ALIASES??'{}')).listen(join(dir,'guide.sock'));
}

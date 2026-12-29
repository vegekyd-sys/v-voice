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
        !namePattern.test(s.name) || typeof s.filePath!=='string' || !sources.has(s.source)) continue;
    const folder=basename(dirname(s.filePath));
    const managed=s.source==='openclaw-managed' && s.filePath===join(root,'.agents/skills',folder,'SKILL.md');
    if (!namePattern.test(folder) || (!managed && s.filePath!==join(sources.get(s.source),folder,'SKILL.md'))) continue;
    // Ambiguous names must never select a different guide by accident.
    byName.set(s.name,byName.has(s.name) ? null : {
      skill:s.name,description:summary(s.description),folder,source:s.source
    });
  }
  return [...byName.values()].filter(Boolean);
}

async function readGuide(mount,{source,folder},offset,aliases) {
  if (!['openclaw-workspace','openclaw-managed','openclaw-bundled','agents-skills-project','openclaw-extra'].includes(source) ||
      typeof folder!=='string' || !namePattern.test(folder) || !Number.isSafeInteger(offset) || offset<0) throw Error('Invalid guide');
  let path=join(mount,source,folder);
  const alias=aliases[source+'/'+folder];
  // Only pre-resolved, read-only plugin skill roots. Refuse a retargeted link.
  if (alias && await readlink(path)===alias.link) path=join(mount,alias.root,folder);
  // Pin the immediate parent before opening its only allowed file. Linux
  // procfs here refers to this process's own fd, not a model-supplied path.
  // Darwin provides O_NOFOLLOW_ANY (sys/fcntl.h) instead of procfs.
  const any=process.platform==='darwin'?0x20000000:0;
  const dir=any?null:await open(path,fs.O_RDONLY|fs.O_DIRECTORY|fs.O_NOFOLLOW);
  try {
    const file=await open(join(dir?'/proc/self/fd/'+dir.fd:path,'SKILL.md'),fs.O_RDONLY|fs.O_NONBLOCK|(any||fs.O_NOFOLLOW));
    try {
      const st=await file.stat();
      if (!st.isFile() || st.nlink!==1 || !st.size || st.size>maxBytes) throw Error('Invalid guide');
      const {buffer,bytesRead}=await file.read(Buffer.alloc(st.size+1),0,st.size+1,0);
      const after=await file.stat();
      if (bytesRead!==st.size || after.ctimeMs!==st.ctimeMs || after.nlink!==1) throw Error('Guide changed');
      const text=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead));
      if (privateText.test(text) || text.includes('\0') || offset>=text.length) throw Error('Unavailable');
      const next=offset+page;
      return {guide:text.slice(offset,next),...(next<text.length&&{next})};
    } finally { await file.close(); }
  } finally { await dir?.close(); }
}

// VLab's guides include owner-only files. A small unprivileged process
// sees the read-only roots, but has neither network nor Gateway credentials.
// The web service and terminal never mount those roots or run their scripts.
export function guideReader(mount,aliases={}) {
  return createServer(async (req,res)=>{
    try {
      if (req.method!=='GET' || req.url.length>1024) throw Error();
      const [source,folder,offset]=JSON.parse(decodeURIComponent(req.url.slice(1)));
      res.end(JSON.stringify(await readGuide(mount,{source,folder},offset,aliases)));
    } catch { res.writeHead(404).end(); }
  });
}

export function guidePage(socketPath,{source,folder},offset,signal) {
  const path='/'+encodeURIComponent(JSON.stringify([source,folder,offset]));
  return new Promise((resolve,reject)=>{
    request({socketPath,path,signal:AbortSignal.any([signal,AbortSignal.timeout(2000)])},async res=>{
      try {
        if (res.statusCode!==200) throw Error('Guide unavailable');
        let body='';
        for await (const chunk of res.setEncoding('utf8')) body+=chunk;
        resolve(JSON.parse(body));
      } catch(e) { reject(e); }
    }).on('error',reject).end();
  });
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const dir=process.env.RUNTIME_DIRECTORY;
  if (!/^\/run\/voice-d-[a-z0-9-]{1,18}-guides$/u.test(dir) || !process.getuid()) throw Error('Expected isolated reader');
  guideReader('/opt/guides',JSON.parse(process.env.VOICE_LAB_ALIASES??'{}')).listen(join(dir,'guide.sock'));
}

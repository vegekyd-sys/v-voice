// Skill visibility comes from skills.status, content from OpenClaw read.
import {basename,dirname,join} from 'node:path';

const page=3600;
const namePattern=/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u;
const privateText=/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\b(?:(?:sk|pk|ghp|gho|ghs|xox[baprs]|cli)[_-]|AKIA|LTAI)[\w-]{18,}\b)|\bbearer\s+[a-z\d+./_=-]{10,}|(?:password|api[_-]?key|access[_-]?token|client[_-]?secret|密码|密钥)["']?\s*[=:：]\s*["']?[a-z\d+./_-]{8,}|(?:https?:\/\/)[^/\s:@]+:[^/\s@]+@/iu;
export function summary(s) {
  return typeof s==='string'&&!privateText.test(s) ? s.replace(/[\s\p{Cf}]+/gu,' ').trim().slice(0,240) : '';
}

export function skillIndex(report) {
  if (report?.agentId!=='makaron') throw Error('Unavailable');
  const byName=new Map();
  for (const s of report.skills) {
    if (!s.modelVisible || !s.eligible || s.disabled || s.blockedByAllowlist || s.blockedByAgentFilter ||
        !namePattern.test(s.name) || privateText.test(s.name) || typeof s.filePath!=='string') continue;
    const folder=basename(dirname(s.filePath));
    // Ambiguous names must never select a different guide by accident.
    byName.set(s.name,byName.has(s.name) ? null : {
      skill:s.name,filePath:s.filePath,description:summary(s.description),folder,source:s.source,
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

// Always resolve the path from the current skill report. A linked page
// is also a native read and carries no separate filesystem permissions.
export async function guidePage(read,entry,reference,offset) {
  const main=await read(entry.filePath);
  if (!main.ok) return main;
  const links=documents(main.text);
  if (reference && !links.has(reference)) return {ok:false,error:'请使用指南列出的引用路径。'};
  const result=reference ? await read(join(dirname(entry.filePath),reference)) : main;
  if (!result.ok) return result;
  const text=withoutKeyExamples(result.text);
  if (!text || privateText.test(text) || offset>=text.length) return {ok:false,error:'未取得该页内容。'};
  const next=offset+page;
  const sections=[];
  if (!offset && next<text.length) {
    for (const m of text.matchAll(/^#{1,3}[ \t]+([^\n]{1,100})$/gmu)) {
      if (m.index>=page) sections.push({offset:m.index,title:m[1].trim().slice(0,56)});
      if (sections.length===12) break;
    }
  }
  return {ok:true,skill:entry.skill,guide:text.slice(offset,next),...(next<text.length && {next}),
    ...(sections.length && {sections}),...(reference && {reference}),
    ...(!reference && links.size && {readWithSkill:[...links].slice(0,8).map(x=>entry.skill+'/'+x)})};
}

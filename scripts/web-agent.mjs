// Apply the installed identity while compiling the web distribution. The fleet
// shell (including its signed native resources) stays byte-for-byte unchanged.
// Work only on literal text in our sources, before any customer text exists.
// Never replace in a rendered string, a session, a document, or a built bundle.
import {parse} from 'acorn';
import {transform} from 'esbuild';
import {posix} from 'node:path';

const person = /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))V(?![A-Za-z0-9_]|-backend\b)/gu;
const h5 = 'lab/gpt-live-h5/';
const variable = '__voiceAgentName';
const slot = '\u0000';
const userInterface = /^(?:app\.js|call-view\.mjs|content-view\.mjs|entry-startup\.mjs|transcript-presentation\.mjs|ui\/.*\.jsx)$/u;
const htmlModules = new Set(['lesson-trial.mjs','lesson-routes.mjs','lesson-admin.mjs']);
const isInternal = (value,parent) =>
  value === 'V' && parent?.type === 'Property' && ['backend','source'].includes(parent.key.name) ||
  value.startsWith('VVoiceBoard/') || value.startsWith('V-backend');

// These are product headings, not the caller's or the agent's names.
function siteText(value, name) {
  if (name.endsWith('/ultra-voice-provider.mjs') && value==='V Voice') return slot; // ASR hotword
  if (name.endsWith('/customer-web.mjs') && value==='V Voice') return slot;
  if (name.endsWith('/provider.mjs') && value==='V GPT Live') return 'GPT Live';
  if (value==='V Voice GPT Live adapter') return 'GPT Live adapter';
  if (value==='a V Voice telephone') return 'a voice call';
  return value.replaceAll('V Voice CLI','Voice CLI')
    .replaceAll('V Voice 课件','互动课件')
    .replaceAll('V Voice','语音通话').replaceAll('V VOICE','语音通话')
    .replaceAll('V电话通话已结束','V 的通话已结束')
    .replaceAll('V正在电话通话','V 正在通话')
    .replaceAll('连接 V 电话身份','连接到 V 的通话')
    .replaceAll('机主，你好，我是 V，在呢。','你好，我是 V，在呢。')
    .replaceAll(person,slot);
}

export function compileText(name, source, {browser = false}={}) {
  // Both libraries are already bundled. Three is a classic script containing
  // shader variable names, and its original bytes are hashed by the UI.
  if (name===h5+'board-three.js' || name==='lab/voice-ai.mjs') return source;
  if (!source.match(person) || /(?:\/vendor\/|\/assets\/|bundle\.mjs$|entry-bootstrap\.js$)/u.test(name)) return source;
  const local = name.startsWith(h5) ? name.slice(h5.length) : '';
  const html = htmlModules.has(local) || name==='lib/feishu-phone-login.mjs';
  const usePage = browser || userInterface.test(local);
  const edits = [];
  let dynamic = false, before = false, after = false;
  function visit(node, parent) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visit(item, parent); return; }
    if (node.type === 'Literal' || node.type === 'TemplateElement') {
      const template = node.type === 'TemplateElement';
      const value = template ? node.value.raw : node.value;
      if (typeof value !== 'string' || !value.match(person) || isInternal(value,parent)) return;
      if (value.includes(slot) || parent?.type === 'TaggedTemplateExpression' ||
          parent?.type==='Property' && parent.key===node || parent?.type==='ImportDeclaration')
        throw Error('Review agent text at '+name+':'+node.start);
      const parts = siteText(value,name).split(slot);
      let result;
      if (parts.length > 1) dynamic = true;
      // The English name in "和 V 通话" needs spacing. A Chinese one
      // reads as "和小顾通话". Only touch spaces in our literal copy.
      const items=[];
      for (let n=0; n<parts.length;n++) {
        if (n) items.push(template ? '${'+variable+'}' : variable);
        let part=parts[n];
        const left=n>0 && /^ \p{Script=Han}/u.test(part);
        const right=n+1<parts.length && /\p{Script=Han} $/u.test(part);
        if (left) {
          after=true;
          items.push(template?'${__voiceAfter}':'__voiceAfter');
          part=part.slice(1);
        }
        if (right) part=part.slice(0,-1);
        if (part) items.push(template?part:JSON.stringify(part));
        if (right) {
          before=true;
          items.push(template?'${__voiceBefore}':'__voiceBefore');
        }
      }
      // Acorn's offsets exclude the template delimiters and interpolations.
      result = template ? items.join('') : items.length===1 ? items[0] : '('+items.join(' + ')+')';
      edits.push({start:node.start,end:node.end,result});
      return;
    }
    for (const child of Object.values(node)) if (child && typeof child==='object') visit(child,node);
  }
  visit(parse(source,{ecmaVersion:'latest',sourceType:'module'}));
  for (const {start,end,result} of edits.sort((a,b)=>b.start-a.start))
    source=source.slice(0,start)+result+source.slice(end);
  if (!dynamic) return source;
  const relative = posix.relative(posix.dirname(name),h5+'web-feishu/agent.mjs');
  const header = usePage
    ? 'const '+variable+' = globalThis.document?.documentElement?.dataset?.voiceAgent || "助手";'
    : 'import { '+(html?'agentHtml':'agentName')+' as '+variable+' } from '+JSON.stringify(relative.startsWith('.')?relative:'./'+relative)+';';
  const spacing = (before?'\nconst __voiceBefore = /^\\p{Script=Han}/u.test('+variable+') ? "" : " ";':'') +
    (after?'\nconst __voiceAfter = /\\p{Script=Han}$/u.test('+variable+') ? "" : " ";':'');
  const at = source.startsWith('#!') ? source.indexOf('\n')+1 : 0;
  return source.slice(0,at)+header+spacing+'\n'+source.slice(at);
}

// Lower JSX first so a title, text node, or aria label is the same kind of
// string as the rest of the UI. React still owns all text escaping.
export async function browserText(name, source) {
  if (name.endsWith('.jsx'))
    source=(await transform(source,{loader:'jsx',jsx:'automatic',charset:'utf8'})).code;
  return compileText(name,source,{browser:true});
}

export function agentIndex(html) {
  return html.replace('<html lang="zh-CN">','<html lang="zh-CN" data-voice-agent="__VOICE_AGENT__">')
    .replace(/<link rel="icon" [^>]+v-voice-icon\.svg" \/>/u,'<link rel="icon" href="./assets/agent-avatar" />')
    .replace(/ *<link rel="icon" [^>]+v-voice-icon-32\.png" \/>\n/u,'')
    .replaceAll('v-voice-apple-touch.png','agent-avatar')
    .replaceAll('v-operator-home-1024.webp','agent-avatar')
    .replaceAll('和 V 通话','__VOICE_TITLE__')
    .replaceAll('V VOICE','语音通话').replaceAll(person,'__VOICE_AGENT__');
}

// A scoped projection of the authenticated Gateway. No directory dump,
// paths or guides in the dial-time prompt.
import {pinyin} from 'pinyin-pro';
import {guidePage,skillIndex,summary} from './skills.mjs';
import {argumentHints,gatewayCalls,nativeRequest,readGuide} from './native.mjs';

const object=x=>x && typeof x==='object' && Object.getPrototypeOf(x)===Object.prototype;
const only=(obj,fields)=>object(obj) && Object.keys(obj).every(k=>fields.includes(k));
const word=s=>typeof s==='string' && s.trim().length && s.length<=120;
const records=r=>(r.groups??[]).flatMap(g=>g.tools??[]);
const invalid={ok:false,status:'invalid-input',submission:'not-submitted',retryable:true,
  error:'参数格式有误，未执行。请删去其余字段再试。每次只选一项。检索用 openclaw_search {"query":"关键词"}，读指南用 openclaw_skill {"skill":"原名"}，执行用 openclaw {"tool":"原名","args":{}}，命令用 {"tool":"exec","args":{"command":"程序名 --help"}}。分页才加 offset。'};
const unavailable={ok:false,status:'unavailable',error:'本次未取得可用结果，不能当作成功。'};
// Search and hint presentation do not participate in dispatch.
function toolIndex(effective,hints) {
  if (effective.agentId!=='makaron') throw Error('Unexpected agent');
  return records(effective).map(t=>({
    tool:t.id,description:summary(t.rawDescription||t.description||''),hint:hints.get(t.id)
  }));
}

function describe(x,exact=false) {
  if (!x.tool) return {skill:x.skill,description:x.description.slice(0,160)};
  return {tool:x.tool,description:x.description.slice(0,160),
    ...(x.hint && {args:x.hint.args.slice(0,exact?900:240).replace(/\bsessionKey(\??)=string/gu,'sessionKey$1=current') || '无参数'})};
}

// Soundex suggests missing Latin names after a lookup. These are never
// aliases for a read or an invocation. Callers still need the exact id.
function soundex(name) {
  const word=name.toLowerCase().replace(/[^a-z]/g,'');
  if (word.length<4) return;
  const group=c=>['aeiouy','bfpv','cgjkqsxz','dt','l','mn','r'].findIndex(s=>s.includes(c));
  let last=group(word[0]), key=word[0];
  for (const c of word.slice(1)) {
    const next=group(c);
    if (next<0) continue; // h and w do not separate repeated consonants.
    if (next && next!==last) key+=next;
    if (key.length===4) break;
    last=next;
  }
  return key.padEnd(4,'0');
}

// Within an equally relevant family, prefer an entry that can be opened
// without a resource ID. Preserve searchability of every other operation.
function entryOrder(a,b) {
  if (!a.tool || !b.tool) return 0;
  const cost=x=>!x.hint ? 1 : /(?:^|, )[\w.-]+=/u.test(x.hint.args)?1:0;
  return cost(a)-cost(b) || a.tool.length-b.tool.length || a.tool.localeCompare(b.tool);
}

// Keyword ranking only runs after the model chooses to search. No matching
// against speech, no automatic dispatch or extra model on a normal turn.
function results(items,query,offset) {
  const q=query.trim().toLowerCase();
  const words=new Set(q.match(/[a-z0-9]+|[\p{Script=Han}]+/gu));
  for (const w of [...words]) if (/^\p{Script=Han}/u.test(w))
    for (let i=1;i<w.length;i++) words.add(w.slice(i-1,i+1));
  function score(x) {
    const name=(x.tool??x.skill).toLowerCase(),body=x.description.toLowerCase();
    if (q==='*') return 1;
    if (name===q) return 10000;
    if (x.bins?.includes(q)) return 9000;
    let n=body.includes(q)?12:0;
    for (const w of words) n+=name.includes(w)?10:body.includes(w)?2:0;
    return n ? n+(x.hint?3:0)+(name.includes(q)?50:0) : 0;
  }
  const all=items.map(x=>[score(x),x]).filter(([n])=>n).sort(([a,x],[b,y])=>b-a || entryOrder(x,y));
  const rows=all.slice(offset,offset+6).map(([,x])=>describe(x,x.tool?.toLowerCase()===q));
  return {matches:rows,total:all.length,...(offset+rows.length<all.length && {next:offset+rows.length})};
}

// A voice transcript may be in a different language than a plugin's
// description. A partial hit in another skill can mask an entire family.
// Prefer one short, complete identifier per family. Never infer an action.
function alternatives(items) {
  const seen=new Set(), names=[];
  for (const {tool,skill} of [...items].sort((a,b)=>a.tool?entryOrder(a,b):a.skill.length-b.skill.length)) {
    const name=tool??skill;
    const [family]=name.toLowerCase().split(/[-_. ]/u);
    if (seen.has(family) || name.length>32) continue;
    seen.add(family);
    names.push(name);
    if (names.length===80) break;
  }
  return names.join(', ');
}

export const WORKSPACE_CAPS=Object.freeze(['voice-direct-tools','voice-workspace-exec-v1']);

export function createLibrary({client,sessionKey,enter,preview,now=Date.now}) {
  const scope={agentId:'makaron',sessionKey};
  const hints=argumentHints(preview);
  const request=nativeRequest({client,scope,enter});
  const effective=()=>client.request('tools.effective',scope,{timeoutMs:20000});
  const skills=async()=>skillIndex(await client.request('skills.status',scope,{timeoutMs:5000}));
  // A single warm-up on the service, never on the call path. Subsequent
  // refreshes are coalesced. A miss doesn't disable project tools or calls.
  let snapshot,pending;
  function tools() {
    if (snapshot && now()-snapshot.at<60000) return Promise.resolve(snapshot.list);
    return pending??=effective()
      .then(r=>{
        const list=toolIndex(r,hints);
        snapshot={at:now(),list};
        return list;
      }).finally(()=>{ pending=null; });
  }
  const warm=()=>{void tools().catch(()=>{});};
  if (client.ready!==false) warm();
  async function search(query,offset,miss=false) {
    const [t,s]=await Promise.all([tools().catch(()=>null),skills().catch(()=>null)]);
    if (!t && !s) return unavailable;
    const hits=results([...(t??[]),...(s??[])],query,offset);
    const term=query.trim().toLowerCase();
    // A short transcribed name can match only the middle of an unrelated
    // word. Keep those hits, but offer the same names as on a miss.
    const weak=/^[a-z0-9]+$/.test(term) && !hits.matches.some(m=>
      (m.tool??m.skill).toLowerCase().includes(term) || m.description.toLowerCase().split(/[^a-z0-9]+/).includes(term));
    const mixed=/[a-z]/.test(term)&&/\p{Script=Han}/u.test(term);
    if (!offset && (miss || weak || !hits.total || mixed) && /^[a-z ._\p{Script=Han}-]{3,39}$/u.test(term)) {
      const letters=mixed ? pinyin(term,{toneType:'none',type:'array'}).join('') : term;
      const key=soundex(letters);
      if (key) {
        const ranked=[...(s??[]),...(t??[])].map(x=>{
          const name=x.tool??x.skill, code=soundex(name);
          // A mixed-script transcript can change the initial. In that
          // case require all three consonant groups, without padding.
          const sameTail=!key.includes('0') && code?.slice(1)===key.slice(1);
          const rank=code===key ? 2 : sameTail ? 1 : 0;
          return {x,rank,length:name.length};
        }).filter(m=>m.rank).sort((a,b)=>b.rank-a.rank||Number(!!b.x.hint)-Number(!!a.x.hint)||a.length-b.length);
        if (ranked.length) hits.similarNames=results(ranked.slice(0,4).map(m=>m.x),'*',0).matches;
      }
    }
    const suggest=(miss || weak || !hits.total) && !offset;
    const broad=!offset && term!=='*' && !hits.matches.some(x=>(x.tool??x.skill).toLowerCase()===term);
    return {ok:true,...hits,...(!t||!s?{partial:true}:{}),
      ...(suggest && s?.length && {skillNames:alternatives(s)}),
      ...((suggest || broad) && t?.length && {toolNames:alternatives(t)})};
  }

  async function execute(input,signal,dispatch,trace) {
    if (!object(input)) return invalid;
    input={...input};
    // Some models emit empty optional fields. Never dispatch a mixed request.
    for (const k of ['query','skill','tool','offset','args','separate'])
      if (input[k]==null || input[k]==='') delete input[k];
    if (only(input.args,[])) delete input.args;
    if (input.separate===false) delete input.separate;
    if (input.offset===0) delete input.offset;
    const {query,skill,tool,offset=0}=input;
    if (!Number.isSafeInteger(offset)||offset<0) return invalid;
    if (word(query)) {
      if (only(input,['query','offset'])) return search(query,offset);
      // Even a mixed lookup can offer the real names. Never read a guide
      // or execute an action guessed in the same request as the search.
      const {matches}=await search(query,offset);
      return {...invalid,status:'mixed-query',matches,
        error:'只检索了目录，未执行。下一次删掉 query。读指南用 openclaw_skill {"skill":"原名"}，执行用 openclaw {"tool":"原名","args":{}}。'};
    }
    if (typeof skill==='string' && skill.length<=225 && only(input,['skill','offset'])) {
      const [name,...parts]=skill.trim().split('/');
      if (!word(name)) return invalid;
      const entry=(await skills()).find(s=>s.skill===name);
      if (!entry) return {...await search(name,0,true),ok:false,status:'not-found',error:'未找到该指南，请核对名称。'};
      const page=await guidePage(path=>readGuide(request,path,signal),entry,parts.join('/'),offset);
      if (!page.ok) return page;
      const mentions=new Set(page.guide.match(/[\w.-]+/gu));
      const related=(await tools().catch(()=>[])).filter(t=>mentions.has(t.tool)).slice(0,6);
      if (related.length) page.relatedTools=related.map(t=>describe(t));
      return page;
    }
    if (typeof tool!=='string' || !tool.trim() || !only(input,['tool','args','separate']) ||
        (input.separate!=null && input.separate!==true)) return invalid;
    const response=await dispatch(tool,input.args??{},signal,input.separate,trace);
    if (response.status==='not-found' || response.status==='not-started' && response.retryable) {
      const alternatives=await search(tool,0,true).catch(()=>({}));
      return {...alternatives,...response};
    }
    return response;
  }

  return {
    request,warm,
    openLibrary(target,audit,handlers) {
      if (target!==sessionKey) throw Error('Invalid project');
      const dispatch=gatewayCalls({request,sessionKey,turn:handlers?.turn});
      let suggestedTurn=Symbol();
      const invoke=async (input,signal,callId)=>{
        const start=now();
        const turn=handlers?.turn?.();
        signal.throwIfAborted();
        let route;
        const result=await execute(input,signal,dispatch,value=>{route=value;}).catch(()=>unavailable);
        signal.throwIfAborted();
        if (result.toolNames && input?.query) {
          if (suggestedTurn===turn) delete result.toolNames;
          else suggestedTurn=turn;
        }
        audit({callId,operation:input?.query?'search':input?.skill?'guide':'invoke',ok:result.ok,
          ...(route && {route}),
          ...(result.status && {status:result.status}),
          ...(result.ok && {name:result.skill??input.tool,matchCount:result.matches?.length}),
          ms:now()-start});
        return result;
      };
      return Object.assign(invoke,{native:true});
    }
  };
}

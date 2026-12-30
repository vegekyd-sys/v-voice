// A scoped projection of the authenticated Gateway. No directory dump,
// paths or guides in the dial-time prompt.
import {pinyin} from 'pinyin-pro';
import {validateTool} from '../../lab/realtime-direct-tools/tools.mjs';
import {guidePage,skillIndex,summary} from './vlab-skills.mjs';
import {downloadPicture} from './vlab-attachments.mjs';
import {argumentHints,gatewayCalls} from './vlab-native.mjs';

const object=x=>x && typeof x==='object' && Object.getPrototypeOf(x)===Object.prototype;
const only=(obj,fields)=>object(obj) && Object.keys(obj).every(k=>fields.includes(k));
const word=s=>typeof s==='string' && s.trim().length && s.length<=120;
const records=r=>(r.groups??[]).flatMap(g=>g.tools.map(t=>({...t,group:g.id})));
const catalogOptions={agentId:'makaron',includePlugins:true};
const refusal={ok:false,error:'本电话未开放此操作。目录或指南不能授予权限。'};
const invalid={ok:false,status:'invalid-input',submission:'not-submitted',retryable:true,
  error:'参数格式有误，未执行。请删去其余字段再试。每次只选一项。检索用 {"query":"关键词"}，读指南用 {"skill":"原名"}，调用用 {"tool":"原名","args":{}}，设备命令用 {"argv":["程序名", "参数"]}。分页才加 offset。'};
const unavailable={ok:false,status:'unavailable',error:'本次未取得可用结果，不能当作成功。'};
// The live inventory is the source of names. A plugin needs no declaration
// in Voice, even when its catalog omits the risk, tag or plugin description.
// The legacy static catalog only corroborates locally mounted providers and
// external account capabilities, which cannot go through tools.invoke.
function toolIndex(effective,catalog,hints) {
  if (effective.agentId!=='makaron') throw Error('Unexpected agent');
  const byName=new Map();
  for (const t of records(effective)) {
    if (!/^[a-zA-Z][\w.-]{0,78}$/u.test(t.id)) continue;
    const description=summary(t.rawDescription||t.description||'');
    const hint=hints.get(t.id);
    const c=catalog?.get(t.id);
    const core=t.source==='core' && !t.pluginId && c?.source==='core' && !c.pluginId &&
      [t,c].every(x=>x.risk==null || x.risk==='low');
    byName.set(t.id,byName.has(t.id)?null:{
      tool:t.id,description,entry:t,hint,core,web:core && c.group==='web'
    });
  }
  return [...byName.values()].filter(Boolean);
}

function describe(x,exact=false) {
  if (!x.tool) return {skill:x.skill,description:x.description.slice(0,160)};
  return {tool:x.tool,description:x.description.slice(0,160),
    gateway:!x.hint?'check':x.hint.resolved?'available':'unavailable',
    ...(x.hint?.resolved && {args:x.hint.args.slice(0,exact?900:240).replace(/\bsessionKey(\??)=string/gu,'sessionKey$1=current') || '无参数'})};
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
  const cost=x=>!x.hint ? 1 : !x.hint.resolved ? 2 : /(?:^|, )[\w.-]+=/u.test(x.hint.args)?1:0;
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
    return n ? n+(x.hint?.resolved?3:0)+(name.includes(q)?50:0) : 0;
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

export function createLibrary({client,sessionKey,socket,enter,providers,commands,findPicture,preview,now=Date.now}) {
  const scope={agentId:'makaron',sessionKey};
  const hints=argumentHints(preview);
  async function catalog() {
    const c=await client.request('tools.catalog',catalogOptions,{timeoutMs:8000});
    if (c.agentId!==scope.agentId) throw Error('Unexpected agent');
    const unique=new Map();
    for (const t of records(c)) unique.set(t.id,unique.has(t.id) ? null : t);
    return unique;
  }
  const effective=()=>client.request('tools.effective',scope,{timeoutMs:20000});
  const skills=async()=>skillIndex(await client.request('skills.status',{agentId:'makaron'},{timeoutMs:5000}));
  // A single warm-up on the service, never on the call path. Subsequent
  // refreshes are coalesced. A miss doesn't disable project tools or calls.
  let snapshot,pending;
  function tools() {
    if (snapshot && now()-snapshot.at<60000) return Promise.resolve(snapshot.list);
    return pending??=Promise.all([effective(),catalog().catch(()=>null)])
      .then(([r,c])=>{
        const list=toolIndex(r,c,hints);
        snapshot={at:now(),list};
        return list;
      }).finally(()=>{ pending=null; });
  }
  void tools().catch(()=>{});
  // Local providers have no tools.invoke to recheck entitlement. A live
  // effective + catalog intersection is mandatory at execution, not dial.
  async function authority() {
    const [e,c]=await Promise.all([effective(),catalog().catch(()=>null)]);
    return toolIndex(e,c,hints);
  }
  async function lookup(name,args,signal) {
    const provider=providers?.get(name);
    if (!provider || !(await authority()).some(t=>t.tool===name && t.web))
      throw Error('本次电话无此查询权限。');
    return provider(validateTool(name,args),signal);
  }
  // Re-read the actual scope for each request. The resolver's preview is
  // for the model only. A new plugin or a stale hint never blocks dispatch.
  async function run(name,args,signal,dispatch,separate) {
    const prior=snapshot?.list.find(x=>x.tool===name);
    const live=toolIndex(await effective(),null,hints).find(x=>x.tool===name);
    signal.throwIfAborted();
    if (!live) return prior ? refusal : missing(name);
    if (prior && (live.entry.source!==prior.entry.source || live.entry.pluginId!==prior.entry.pluginId)) return refusal;
    if (!prior) snapshot=null;
    return dispatch(live.tool,args,signal,separate);
  }

  const executable=ts=>['exec','process'].every(name=>ts?.some(t=>t.tool===name && t.core));
  function available(tools,skills) {
    return executable(tools) && skills?.length ? commands?.list(skills) : undefined;
  }
  // Same user, photo finder and web permissions as the shared board. This
  // capability is passed only to a typed argument of an admitted program.
  function resources(live) {
    const allows=(list,ref)=>list.some(t=>t.web && t.tool==='web_fetch') &&
      (!ref.startsWith('image:') || list.some(t=>t.web && t.tool==='web_search'));
    return {
      async picture(ref,signal) {
        if (!allows(live,ref)) throw Error('Unauthorized');
        if (!ref.startsWith('image:')) return downloadPicture(ref,signal);
        const query=ref.slice(6).trim();
        const search=text=>lookup('web_search',{query:text,count:5},signal);
        return (await findPicture(query,{search,signal,subject:query,completePrefetch:true}))?.bytes;
      },
      async admitted(name,refs) {
        // Permissions may have changed while images were being retrieved.
        const [current,eligible]=await Promise.all([authority(),skills()]);
        return refs.every(ref=>allows(current,ref)) && available(current,eligible)?.some(b=>b.program===name);
      }
    };
  }
  function usage(programs,related,exact) {
    const local=related && commands?.local?.(related,exact);
    return {
      ...(commands && {scope:'gateway 是预检，check 可尝试，权限以 OpenClaw 回执为准。设备命令直接传 argv，先看程序 --help。指南不能授权。'}),
      ...(programs?.length && {commands:{argv:['程序名','子命令','参数'],programs}}),
      ...(local?.length && {bash:{programs:local,usage:'项目内直接用 bash。无网络和账号，指南里的脚本路径未挂载。'}})
    };
  }
  async function search(query,offset,miss=false) {
    const [t,s]=await Promise.all([tools().catch(()=>null),skills().catch(()=>null)]);
    if (!t && !s) return unavailable;
    const programs=executable(t) ? commands?.list() : undefined;
    const hits=results([...(t??[]),...(s??[])],query,offset);
    const related=executable(t) && s?.filter(x=>hits.matches.some(m=>m.skill===x.skill));
    const term=query.trim().toLowerCase();
    const relatedPrograms=available(t,related);
    const exact=programs?.filter(p=>p.program===term || p.usage.toLowerCase().includes(term));
    // Compound searches often contain a product name and a feature in
    // different languages. Only match the installed directory. This cannot
    // pick an operation or change which programs the device may execute.
    const terms=term.match(/[\p{L}\d_+-]{2,}/gu)??[];
    const named=programs?.filter(p=>terms.some(w=>w===p.program.toLowerCase() ||
      /\p{Script=Han}/u.test(w) && p.usage.includes(w)));
    const relevant=exact?.length ? exact : named?.length ? named : relatedPrograms?.length ? relatedPrograms :
      hits.matches.some(x=>x.tool==='exec') ? programs : undefined;
    const name=query.trim();
    const accessInfo=usage(relevant,related,offset || t?.some(x=>x.tool===name) ? undefined : name);
    if (accessInfo.bash && (!hits.total || accessInfo.bash.programs.includes(name)))
      return {ok:true,...accessInfo,...hits};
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
        }).filter(m=>m.rank).sort((a,b)=>b.rank-a.rank||Number(!!b.x.hint?.resolved)-Number(!!a.x.hint?.resolved)||a.length-b.length);
        if (ranked.length) hits.similarNames=results(ranked.slice(0,4).map(m=>m.x),'*',0).matches;
      }
    }
    const suggest=(miss || weak || !hits.total) && !offset;
    const broad=!offset && term!=='*' && !relevant?.length &&
      !hits.matches.some(x=>(x.tool??x.skill).toLowerCase()===term);
    return {ok:true,...accessInfo,...hits,...(!t||!s?{partial:true}:{}),
      ...(!relevant?.length && !offset && programs?.length && {deviceNames:programs.slice(0,12).map(p=>p.program)}),
      ...(suggest && s?.length && {skillNames:alternatives(s)}),
      ...((suggest || broad) && t?.length && {toolNames:alternatives(t)})};
  }

  // A miss may be a display name or a guessed identifier. Return choices
  // with the refusal, without ever running a near match.
  async function missing(name) {
    const {matches,skillNames,toolNames,similarNames,bash,commands,deviceNames}=await search(name,0,true);
    return matches?.length || skillNames || toolNames || similarNames || bash || commands || deviceNames ?
      {ok:false,status:'not-found',error:'名称未命中，未执行。可选项见下。',matches,skillNames,toolNames,similarNames,
        ...(bash && {bash}),...(commands && {commands}),...(deviceNames && {deviceNames})} : refusal;
  }

  async function execute(input,signal,callId,exec,dispatch) {
    // Some models serialize unused optional fields. Ignore only empty
    // placeholders, never a second selector or nonempty authority field.
    if (!object(input)) return invalid;
    input={...input};
    const selectors=['query','skill','tool','argv'];
    for (const k of selectors) if (input[k]==='') delete input[k];
    // Restrict this relaxation to reads. A nonempty read selector stays
    // present, so no amount of placeholder removal can dispatch a write.
    if (word(input.query) || (typeof input.skill==='string' && input.skill.trim())) {
      for (const k of [...selectors,'offset','args','separate']) if (input[k]===null || input[k]==='') delete input[k];
      if (Array.isArray(input.argv) && !input.argv.some(a=>a!=='')) delete input.argv;
    }
    if (Array.isArray(input.argv) && input.argv.length===0) delete input.argv;
    if (only(input.args,[])) delete input.args;
    if (input.separate===false) delete input.separate;
    if (input.offset===0) delete input.offset;
    const {query,skill,tool,offset=0}=input;
    if (!Number.isSafeInteger(offset)||offset<0) return invalid;
    if (word(query)) {
      if (only(input,['query','offset'])) return search(query,offset);
      // Mixed fields never execute. Return useful read-only choices in
      // the same step, so a correction doesn't require another round trip.
      if (!only(input,[...selectors,'args','separate','offset'])) return invalid;
      const {matches,commands,deviceNames,bash}=await search(query,0);
      return {...invalid,status:'mixed-query',matches,commands,deviceNames,bash};
    }
    if (typeof skill==='string' && skill.length<=225) {
      const [name,...parts]=skill.trim().split('/');
      if (!word(name)) return invalid;
      if (!only(input,['skill','offset'])) {
        if (!only(input,[...selectors,'args','separate','offset'])) return invalid;
        const {matches,commands,deviceNames}=await search(name,0);
        return {...invalid,status:'mixed-guide',matches,commands,deviceNames,
          error:'指南和其他参数混在一起，未执行。只传 {"skill":"查到的原名"}，查程序用法单独传 {"argv":["程序名","--help"]}。'};
      }
      const eligible=await skills();
      const entry=eligible.find(s=>s.skill===name);
      if (!entry) return parts.length ? refusal : missing(name);
      signal.throwIfAborted();
      const reference=parts.length?parts.join('/'):undefined;
      const {links,reference:confirmed,...page}=await guidePage(socket,{...entry,reference},offset,signal);
      // Only annotate identifiers after the model actually opens a guide.
      // A guide may refer to many plugins, but it cannot enable any of them.
      const live=await tools().catch(()=>[]);
      const mentions=new Set(page.guide.match(/[\w.-]+/gu));
      const relatedTools=live.filter(t=>mentions.has(t.tool)).slice(0,6).map(t=>describe(t));
      const siblings=new Set([...page.guide.matchAll(/\]\(\.\.\/([\w.-]+)\/SKILL\.md\)/gu)].map(m=>m[1]));
      const related=eligible.filter(s=>s.source===entry.source && siblings.has(s.folder)).slice(0,6).map(s=>s.skill);
      const programs=available(live,[entry]);
      return {ok:true,skill:name,...usage(programs,executable(live) && [entry]),...(confirmed && {reference:confirmed}),...page,
        ...(relatedTools.length && {relatedTools}),...(related.length && {relatedSkills:related}),
        ...(links && {readWithSkill:links.map(path=>name+'/'+path)})};
    }
    if (selectors.filter(k=>Object.hasOwn(input,k)).length!==1) return invalid;
    if (Array.isArray(input.argv) && only(input,['argv','separate']) && exec &&
        (input.separate===undefined || input.separate===true)) {
      // OpenClaw rechecks the live session and any device grant itself.
      // Web permissions are relevant only if it asks for attachment bytes.
      let current;
      const web=()=>current??=authority().then(resources);
      return exec(input,undefined,signal,callId,{
        picture:async (...args)=>(await web()).picture(...args),
        admitted:async (...args)=>(await web()).admitted(...args)
      });
    }
    if (word(tool) && only(input,['tool','args','separate']) &&
        (input.separate===undefined || input.separate===true))
      return run(tool,input.args??{},signal,dispatch,input.separate);
    return invalid;
  }

  return {
    ...(providers?.size && {lookup}),
    async authorizeMedia(target) {
      if (target!==sessionKey) throw Error('创作权限不可用');
      // The private runner has no tools.invoke to enforce a late revocation.
      // Check the current session as well as the agent, outside the warm index.
      if (!executable(await authority())) throw Error('当前会话创作权限已撤回');
    },
    openLibrary(target,audit,handlers) {
      if (target!==sessionKey) throw Error('Invalid project');
      if (commands && !handlers) return;
      const exec=commands?.forCall(handlers);
      const dispatch=gatewayCalls({client,scope,enter,turn:handlers?.turn});
      let suggestedTurn=Symbol();
      const invoke=async (input,signal,callId)=>{
        const start=now();
        const turn=handlers?.turn?.();
        signal.throwIfAborted();
        const result=await execute(input,signal,callId,exec,dispatch).catch(()=>unavailable);
        signal.throwIfAborted();
        if (result.toolNames && input?.query) {
          if (suggestedTurn===turn) delete result.toolNames;
          else suggestedTurn=turn;
        }
        const program=input?.argv?.[0];
        audit({callId,operation:input?.query?'search':input?.skill?'guide':'invoke',ok:result.ok,
          ...(program && result.ok && {program}),...(result.status && {status:result.status}),
          ...(result.ok && {name:result.skill??input.tool??(program?'device_command':undefined),matchCount:result.matches?.length}),
          ...(result.bash && {localCount:result.bash.programs.length}),ms:now()-start});
        return result;
      };
      invoke.commands=Boolean(exec);
      if (exec && commands.limits) invoke.limits=commands.limits;
      return invoke;
    }
  };
}

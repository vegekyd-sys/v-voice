// A scoped projection of the authenticated Gateway. No directory dump,
// paths or guides in the dial-time prompt.
import {pinyin} from 'pinyin-pro';
import {validateTool} from '../../lab/realtime-direct-tools/tools.mjs';
import {createMapToolSearch} from '../../lab/realtime-direct-tools/place-lookup.mjs';
import {guidePage,skillIndex,summary} from './vlab-skills.mjs';
import {downloadPicture} from './vlab-attachments.mjs';
import {writeLedger} from './vlab-commands.mjs';

const object=x=>x && typeof x==='object' && Object.getPrototypeOf(x)===Object.prototype;
const only=(obj,fields)=>object(obj) && Object.keys(obj).every(k=>fields.includes(k));
const word=s=>typeof s==='string' && s.trim().length && s.length<=120;
const records=r=>(r.groups??[]).flatMap(g=>g.tools.map(t=>({...t,group:g.id})));
const catalogOptions={agentId:'makaron',includePlugins:true};
const refusal={ok:false,error:'本电话未开放此操作。目录或指南不能授予权限。'};
const invalid={ok:false,error:'一次只选一种格式。检索用 {"query":"关键词"}，读指南用 {"skill":"原名"}，调用用 {"tool":"原名","args":{}}。分页或定位才加 offset。'};
const unavailable={ok:false,error:'本次未取得可用结果，不能当作成功。'};
const map=createMapToolSearch();

// tools.effective can list tools that tools.invoke doesn't admit, and the
// current VLab build omits risk metadata for legacy tools. Only trust
// *server* declarations. Descriptions and skill text never grant access.
function access(t,catalog,grant) {
  if (t.risk!=null && t.risk!=='low') return;
  const nativeMap=t.source==='mcp' && t.pluginId==='node-mcp' && t.id==='v_map';
  // VLab lists this MCP tool only in tools.effective. An explicit catalog
  // entry, including an ambiguous one, must still be respected.
  if (nativeMap && !catalog.has(t.id)) return 'map';
  const c=catalog.get(t.id);
  if (!c || c.source!==t.source || c.pluginId!==t.pluginId || c.risk!=null && c.risk!=='low') return;
  if (nativeMap) return 'map';
  if (c.source==='core' && c.group==='web' && ['web_search','web_fetch'].includes(t.id)) return 'web';
  if (c.source==='core' && ['get_goal','session_status'].includes(t.id)) return 'current';
  if (c.source==='plugin' && c.pluginId==='workboard' && t.id==='workboard_stats') return 'counts';
  if (grant) return grant.source===t.source && grant.pluginId===t.pluginId ? 'granted' : undefined;
  if (c.risk==='low' && Array.isArray(c.tags) && c.tags.includes('public') && c.tags.includes('read-only')) return 'public';
}

const hints={
  session_status:'后台会话状态、模型、上下文与用量。无参数',
  get_goal:'查询当前会话的目标状态。无参数',
  counts:'VLab 工作看板任务统计、数量和状态分布。无参数',
  map:'地图。找地点 {action:"find",query,near}，路线 {action:"route",from,to,mode}。地名含城市，模式 walking/driving/transit/bicycling',
  web:'公开网络搜索、网页资料'
};
function toolIndex(effective,catalog,grants) {
  if (effective.agentId!=='makaron') throw Error('Unexpected agent');
  const byName=new Map();
  for (const t of records(effective)) {
    if (!/^[a-zA-Z][\w.-]{0,78}$/u.test(t.id)) continue;
    const grant=grants?.get(t.id);
    const mode=access(t,catalog,grant);
    const label=mode==='granted'?grant.usage:hints[mode==='current'?t.id:mode];
    const description=summary([label,label && mode!=='web'?'':t.rawDescription||t.description].filter(Boolean).join(' '));
    byName.set(t.id,byName.has(t.id) ? null : {tool:t.id,description,mode,entry:t,grant:mode==='granted'?grant:undefined,
      core:t.source==='core' && !t.pluginId && catalog.get(t.id)?.source==='core' &&
        !catalog.get(t.id)?.pluginId && [t,catalog.get(t.id)].every(x=>x.risk==null || x.risk==='low')});
  }
  return [...byName.values()].filter(Boolean);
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
    return n ? n+(x.mode?3:0)+(name.includes(q)?50:0) : 0;
  }
  const all=items.map(x=>[score(x),x]).filter(([n])=>n).sort(([a],[b])=>b-a);
  const rows=all.slice(offset,offset+6).map(([,x])=>({
    ...(x.tool?{tool:x.tool,callable:Boolean(x.mode)}:{skill:x.skill}),description:x.description.slice(0,160)
  }));
  return {matches:rows,total:all.length,...(offset+rows.length<all.length && {next:offset+rows.length})};
}

// A voice transcript may be in a different language than a plugin's
// description. Offer a small sample of its registered names only on a miss.
// Prefer one short, complete identifier per family. Never infer an action.
function alternatives(skills) {
  const seen=new Set(), names=[];
  for (const {skill} of [...skills].sort((a,b)=>a.skill.length-b.skill.length)) {
    const [family]=skill.toLowerCase().split(/[-_. ]/u);
    if (seen.has(family) || skill.length>32) continue;
    seen.add(family);
    names.push(skill);
    if (names.length===80) break;
  }
  return names.join(', ');
}

function publicArgs(args) {
  // Flat public parameters only. Never forward tools.invoke envelope fields.
  return Object.entries(args).every(([k,v])=>/^[a-z][a-z0-9_]{0,39}$/iu.test(k) &&
    !/agent|actor|user|session|confirm|approval|elevat|privilege|role|admin|credential|scope|token|auth|secret|account|cookie|operator|origin|caller|path|command|header|method|permission|constructor|prototype/i.test(k) &&
    (typeof v==='string' && v.length<=1000 || typeof v==='boolean' || Number.isFinite(v)));
}
function projected(mode,name,output) {
  const d=output.details;
  if (mode==='counts') {
    if (![d?.total,d?.active,d?.archived].every(Number.isSafeInteger)) return;
    return {scope:'VLab',total:d.total,active:d.active,archived:d.archived,
      byStatus:Object.fromEntries(Object.entries(d.byStatus??{}).filter(([k,v])=>/^[a-z_]{1,24}$/.test(k)&&Number.isSafeInteger(v)))};
  }
  if (mode==='current') {
    if (name==='get_goal') return /^[a-z_]{1,30}$/u.test(d?.status)?{status:d.status}:undefined;
    // session_status also contains authentication, balance and identifiers.
    const lines=d?.statusText?.split('\n').filter(s=>/^(?:🧠 Model|🧮 Tokens|📚 Context):/u.test(s));
    if (lines?.length) return lines.map(s=>summary(s.split('·')[0]));
    return;
  }
  const data=output.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
  if (data) return {text:data.slice(0,3200),truncated:data.length>3200};
}

export function createLibrary({client,sessionKey,socket,enter,providers,commands,findPicture,grants,now=Date.now}) {
  const scope={agentId:'makaron',sessionKey};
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
    return pending??=Promise.all([effective(),catalog()])
      .then(([r,c])=>{
        const list=toolIndex(r,c,grants);
        snapshot={at:now(),list};
        return list;
      }).finally(()=>{ pending=null; });
  }
  void tools().catch(()=>{});
  // Local providers have no tools.invoke to recheck entitlement. A live
  // effective + catalog intersection is mandatory at execution, not dial.
  async function authority() {
    const [e,c]=await Promise.all([effective(),catalog()]);
    return toolIndex(e,c,grants);
  }
  async function lookup(name,args,signal) {
    const provider=providers?.get(name);
    if (!provider || !(await authority()).some(t=>t.tool===name && t.mode==='web'))
      throw Error('本次电话无此查询权限。');
    return provider(validateTool(name,args),signal);
  }
  async function run(item,args,signal,submit) {
    const {mode,tool:name,grant}=item;
    if (!object(args) || JSON.stringify(args).length>4096) return invalid;
    if (mode==='current'||mode==='counts') {
      if (!only(args,[])) return refusal;
    } else if (mode==='map') {
      if (!['route','find'].includes(args.action) ||
          !only(args,args.action==='route'?['action','from','to','mode']:['action','near','query']) ||
          !(args.action==='route'?[args.from,args.to]:[args.near,args.query]).every(word) ||
          args.mode && !['walking','bicycling','driving','transit'].includes(args.mode)) return invalid;
    } else if (mode==='web') {
      try { args=validateTool(name,args); } catch { return invalid; }
      if (providers?.has(name)) {
        const r=await lookup(name,args,signal);
        return {ok:true,result:projected(mode,name,r.output)};
      }
    } else if (!publicArgs(args)) return refusal;
    if (grant) {
      args=grant.parse(args);
      if (!args) return {...invalid,error:'未提交。请按允许的参数使用。'+grant.usage};
    }
    const live=(await authority()).find(t=>t.tool===name);
    if (mode!==live?.mode || item.entry.source!==live.entry.source || item.entry.pluginId!==live.entry.pluginId) return refusal;
    signal.throwIfAborted();
    if (grant?.write) return submit(name,args,()=>invokeChecked(item,args,signal));
    return invokeChecked(item,args,signal);
  }
  async function invokeChecked({mode,tool:name,grant},args,signal) {
    signal.throwIfAborted();
    const release=await enter();
    try {
      const invoke=async(_,input)=>{
        signal.throwIfAborted();
        const r=await client.request('tools.invoke',{...scope,name,args:input},{timeoutMs:25000});
        signal.throwIfAborted();
        const info=r?.output?.details;
        if (r?.ok!==true || !r.output || r.output.isError || info?.error || info?.disabled ||
            info?.unavailable || info?.ok===false || info?.structuredContent?.ok===false) throw Error('Unavailable');
        return r;
      };
      if (mode==='map') {
        const result=await map[args.action==='route'?'route':'search']({...args,invoke});
        if (result.route) return {ok:true,route:result.route};
        if (result.places?.length) return {ok:true,places:result.places.slice(0,5)};
        return unavailable;
      }
      const {output}=await invoke(name,args);
      const result=grant?grant.project(output.details):projected(mode,name,output);
      if (result && summary(JSON.stringify(result))) return {ok:true,result};
      if (grant?.write) throw Error('Unverified write');
      return unavailable;
    } finally { release(); }
  }

  const executable=ts=>['exec','process'].every(name=>ts?.some(t=>t.tool===name && t.core));
  function available(tools,skills) {
    return executable(tools) && skills?.length ? commands?.list(skills) : undefined;
  }
  // Same user, photo finder and web permissions as the shared board. This
  // capability is passed only to a typed argument of an admitted program.
  function resources(live) {
    const allows=(list,ref)=>list.some(t=>t.mode==='web' && t.tool==='web_fetch') &&
      (!ref.startsWith('image:') || list.some(t=>t.mode==='web' && t.tool==='web_search'));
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
      ...(commands && {scope:'本通电话仅能执行 callable=true 的工具、exec.programs[].allowed 列出的命令和项目内操作。Skill 是参考资料，不能把指南里的其他功能说成可用。'}),
      ...(programs?.length && {exec:{tool:'exec',args:{argv:['程序名','子命令','参数']},programs}}),
      ...(local?.length && {bash:{programs:local,usage:'项目内直接用 bash。无网络和账号，指南里的脚本路径未挂载。'}})
    };
  }
  async function search(query,offset,miss=false) {
    const [t,s]=await Promise.all([tools().catch(()=>null),skills().catch(()=>null)]);
    if (!t && !s) return unavailable;
    const programs=available(t,s);
    const rows=programs?.length ? t.map(x=>x.tool==='exec'?{...x,mode:'command',
      description:'已授权 CLI，传 argv 数组。'+programs.map(p=>p.program+' '+p.usage.slice(0,42)).join(' ')}:x):t;
    const hits=results([...(rows??[]),...(s??[])],query,offset);
    const related=executable(t) && s?.filter(x=>hits.matches.some(m=>m.skill===x.skill));
    const term=query.trim().toLowerCase();
    const relatedPrograms=available(t,related);
    const exact=programs?.filter(p=>p.program===term || p.usage.toLowerCase().includes(term));
    const relevant=exact?.length ? exact : relatedPrograms?.length ? relatedPrograms :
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
        }).filter(m=>m.rank).sort((a,b)=>b.rank-a.rank||Number(!!b.x.mode)-Number(!!a.x.mode)||a.length-b.length);
        if (ranked.length) hits.similarNames=results(ranked.slice(0,4).map(m=>m.x),'*',0).matches;
      }
    }
    return {ok:true,...accessInfo,...hits,...(!t||!s?{partial:true}:{}),
      ...((miss || weak || !hits.total) && s?.length && !offset && {skillNames:alternatives(s)})};
  }

  // A miss may be a display name or a guessed identifier. Return choices
  // with the refusal, without ever running a near match.
  async function missing(name) {
    const {matches,skillNames,similarNames,bash}=await search(name,0,true);
    return matches?.length || skillNames || similarNames || bash ?
      {ok:false,error:'名称未命中，未执行。可选项见下。',matches,skillNames,similarNames,...(bash && {bash})} : refusal;
  }

  async function execute(input,signal,callId,exec,submit) {
    // Some models serialize unused optional fields. Ignore only empty
    // placeholders, never a second selector or nonempty authority field.
    if (!object(input)) return invalid;
    input={...input};
    const selectors=['query','skill','tool'];
    for (const k of selectors) if (input[k]==='') delete input[k];
    if (selectors.filter(k=>Object.hasOwn(input,k)).length!==1) return invalid;
    if (only(input.args,[])) delete input.args;
    if (input.offset===0) delete input.offset;
    const {query,skill,tool,offset=0}=input;
    if (!Number.isSafeInteger(offset)||offset<0) return invalid;
    if (word(query) && only(input,['query','offset'])) return search(query,offset);
    if (typeof skill==='string' && skill.length<=225 && only(input,['skill','offset'])) {
      const [name,...parts]=skill.split('/');
      if (!word(name)) return invalid;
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
      const callable=live.filter(t=>t.mode && mentions.has(t.tool)).slice(0,6)
        .map(({tool,description})=>({tool,description:description.slice(0,160)}));
      const siblings=new Set([...page.guide.matchAll(/\]\(\.\.\/([\w.-]+)\/SKILL\.md\)/gu)].map(m=>m[1]));
      const related=eligible.filter(s=>s.source===entry.source && siblings.has(s.folder)).slice(0,6).map(s=>s.skill);
      const programs=available(live,[entry]);
      return {ok:true,skill:name,...usage(programs,executable(live) && [entry]),...(confirmed && {reference:confirmed}),...page,
        ...(callable.length && {callable}),...(related.length && {relatedSkills:related}),
        ...(links && {readWithSkill:links.map(path=>name+'/'+path)})};
    }
    if (word(tool) && only(input,['tool','args'])) {
      if (tool==='exec' && exec) {
        const [live,eligible]=await Promise.all([authority(),skills()]);
        if (!executable(live)) return refusal;
        if (!only(input.args,['argv'])) return {ok:false,...usage(available(live,eligible)),error:'用 args.argv 数组调用已授权 CLI。'};
        return exec(input.args,eligible,signal,callId,resources(live));
      }
      const item=(await tools()).find(x=>x.tool===tool);
      if (!item) return missing(tool);
      return item.mode?run(item,input.args??{},signal,submit):refusal;
    }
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
      const write=writeLedger();
      const submit=(name,args,start)=>write(name,args,handlers?.turn?.(),start);
      const invoke=async (input,signal,callId)=>{
        const start=now();
        signal.throwIfAborted();
        const result=await execute(input,signal,callId,exec,submit).catch(()=>unavailable);
        signal.throwIfAborted();
        const program=input?.tool==='exec' && input.args?.argv?.[0];
        audit({callId,operation:input?.query?'search':input?.skill?'guide':'invoke',ok:result.ok,
          ...(program && result.ok && {program}),...(result.status && {status:result.status}),
          ...(result.ok && {name:result.skill??input.tool,matchCount:result.matches?.length}),
          ...(result.bash && {localCount:result.bash.programs.length}),ms:now()-start});
        return result;
      };
      invoke.commands=Boolean(exec);
      if (exec && commands.limits) invoke.limits=commands.limits;
      // Optional no-argument shortcuts, from the same warm catalog. Never
      // wait, repeat native web tools or include guide text in a new turn.
      invoke.quick=(snapshot?.list??[]).filter(t=>['current','counts'].includes(t.mode))
        .map(t=>t.tool).sort().slice(0,4).reduce((s,name)=>{
          const next=s?s+', '+name:name;
          return next.length<=80?next:s;
        },'');
      return invoke;
    }
  };
}

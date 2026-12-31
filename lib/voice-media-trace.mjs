// Same allow-list at write and at query. No prompt, caller text, arbitrary ID, URL or provider payload.
const one=(v,list)=>list.includes(v)?v:undefined;
const model=v=>one(v,['gpt-image-2.6-flare','gpt-image-2.6','gpt-image-2','fal-h3-max']);
const number=v=>Number.isSafeInteger(v)&&v>=0&&v<=86400000?v:undefined;
const label=v=>typeof v==='string'&&/^(?:[afp][0-9]{1,6}|v)$/.test(v)?v:undefined;
const compact=fields=>Object.fromEntries(Object.entries(fields).filter(([,v])=>v!==undefined));
export function mediaTrace(data){
  if(!data||typeof data!=='object')return {};
  const refs=Array.isArray(data.refs)?data.refs.slice(0,16).map(r=>compact({
    flag:one(r?.flag,['image','ref']),id:label(r?.id),
    source:one(r?.source,['live','shutter','album','upload','made','avatar','search','backend'])??'unknown',
    number:number(r?.number),frame:number(r?.frame),ageMs:number(r?.ageMs),sharp:typeof r?.sharp==='boolean'?r.sharp:undefined
  })):undefined;
  return compact({
    turn:number(data.turn),refusal:one(data.refusal,['source','intent','observation','prompt','planner','cancelled']),upper:one(data.upper,['exec','create_visual','delegate_to_v','video-intent']),
    speaker:one(data.speaker,['seedrealtime','ultra','other']),planner:one(data.planner,['ultra']),
    operation:one(data.operation,['edit','create','video create','video status']),
    requested:model(data.requested),confirmed:model(data.confirmed),stored:typeof data.stored==='boolean'?data.stored:undefined,
    mode:one(data.mode,['latest','continue','previous','other']),resultId:label(data.resultId),refs,
    ms:number(data.ms),state:one(data.state,['attempt','spawned','reused','superseded','failed','completed','refused'])
  });
}
export function receiptModel(text){
  // Only the success line in the ORIGINAL edit response, never the request or the storage receipt.
  const hits=String(text).split(/\r?\n/u).filter(x=>/^Image generated successfully\. \(model: [\w.-]+\)$/u.test(x));
  return hits.length===1?model(hits[0].split('model: ')[1].slice(0,-1)):undefined;
}
export function recordMedia(tool,row){
  const phase=one(row.phase,['attempt','spawned','superseded','start','result','published','refused','missing-material','to-chat','after-call','carried']);
  if(!phase)return;
  const media=tool.media??={events:[],confirmed:null};
  const data=mediaTrace(row.trace);
  Object.assign(media,data);
  const ok=typeof row.ok==='boolean'?row.ok:undefined;
  const shown=phase==='published'&&typeof row.shown==='boolean'?row.shown:undefined;
  const delivery=['to-chat','after-call'].includes(phase)?one(row.reason,['no-target','no-media','send-failed','already-sent'])??(ok?'sent':'unconfirmed'):undefined;
  if(shown!==undefined)media.shown=shown;
  if(delivery)media.chat=delivery;
  media.events.push(compact({phase,at:numberTime(row.at),ok,shown,delivery,generateMs:number(row.generateMs),storeMs:number(row.storeMs),ackMs:number(row.ackMs),state:data.state}));
}
const numberTime=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;

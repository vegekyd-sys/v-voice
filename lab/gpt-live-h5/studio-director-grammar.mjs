// Only bounded visual observations cross this boundary. Never send the call
// identity, playback buffers, tools, raw model replies or arbitrary fields.
import {joins,hands,variants,validReading} from './studio-repertoire.mjs';
import {attentionInput,paintedAttention} from './studio-attention.mjs';

const intents = ['listen','curiosity','joy','explain','yield','think','idea','shy','agree',
  'hold','wave','care','surprise'];
const sides = ['left','right'];
const subjects = ['neutral','pair','first','second','together','up','down','heart'];
const tones = ['soft','even','bright','rising','falling','animated','excited','tired'];
const paces = ['slow','even','fast'];
const phases = ['idle','rest','ready','rise','hold','release','brake','settle'];
const paths = ['rest','answer','listen','balance','offer','wave','point','second','sky','heart','ease'];
const types = ['accepted','started','held','completed','interrupted','skipped'];
const reasons = [...types,'ready','cut','replacement','clear','revise','aside','muted','reduced',
  'occupied','speaking','stale-revision','wrong-epoch','malformed','expired','late','no-memory',
  'no_memory','recent_repeat','context-lost','continuation','disabled','hidden','still','yield'];

export function createStudioGrammar({readings:allReadings,frames,expressive}) {
  const repertoire=Object.fromEntries(Object.entries(allReadings).filter(([,item])=>!item.face));
  // Only server-owned templates and a finite vocabulary can enter the system prompt.
  function framing(input,opening,named=true,smile=false) {
    let group=frames[named?1:0];
    if(named&&smile&&expressive){
      const gaze=input.pose?.attention;
      const activity=input.attention?.activity??gaze?.activity;
      const kind=['memory','web'].includes(activity)?activity:'other';
      const key=kind+Number(!!input.attention?.waiting)+Number(gaze?.aimX!==undefined);
      group=activity?expressive[key]:expressive.plain;
    }
    return input.speaking==='user'?group.user:opening?group.opening:group.reply;
  }

  const object = v => v && typeof v==='object' && !Array.isArray(v);
  const count = v => Number.isSafeInteger(v) && v>=0;
  const number = (v,lo=0,hi=1) => Number.isFinite(v) && v>=lo && v<=hi
    ? Math.round(v*100)/100 : undefined;
  const flag = v => typeof v==='boolean' ? v : undefined;
  const pick = (v,allowed) => allowed.includes(v) ? v : undefined;
  const prior = (v,revision) => count(v) && v>0 && v<revision;
  const knownEpoch = (e,epoch) => e.epoch===undefined || count(e.epoch) && e.epoch<=epoch;

  // Receipts can also come from an older renderer where the generic reading
  // was named after the intent. Never invent a reading from an earlier plan.
  function performed(value) {
    const id=value.reading;
    return typeof id==='string' && (id===value.intent && intents.includes(id) ||
      Object.hasOwn(allReadings,id) && allReadings[id].intent===value.intent) ? id : undefined;
  }
  function validStamp(s) {
    return object(s) && s.v===1 && count(s.epoch) && count(s.generation) &&
      (s.readings===undefined || s.readings===1) &&
      (s.smile===undefined || s.smile===1 && s.readings===1);
  }

  function wrist(value) {
    if (!object(value)) return;
    return {travel:number(value.travel), velocity:number(value.velocity,-50,50),
      phase:pick(value.phase,phases), contact:flag(value.contact), busy:flag(value.busy),
      path:pick(value.path,paths)};
  }
  function available(w) {
    if (w?.busy || w?.contact===false || w?.travel>0 ||
        ['rise','hold','release','brake','settle'].includes(w?.phase)) return 'busy';
    return w?.busy===false || w?.contact===true ? 'free' : 'unknown';
  }

  // One status per revision, oldest first. The final receipt at the same
  // instant supersedes "accepted" even when the browser clock is quantized.
  function history(recent,revision,epoch) {
    if (!Array.isArray(recent)) return [];
    const found=new Map();
    const events=recent.slice(-32).filter(e=>object(e) && types.includes(e.type) &&
      intents.includes(e.intent) && prior(e.revision,revision) && knownEpoch(e,epoch) &&
      number(e.ago,0,30)!==undefined).sort((a,b)=>b.ago-a.ago);
    for (const e of events) {
      found.delete(e.revision);
      found.set(e.revision,{intent:e.intent, reading:performed(e), join:pick(e.join,joins),
        hand:pick(e.hand,hands), type:e.type, ago:number(e.ago,0,30), revision:e.revision,
        reason:pick(e.reason,reasons)});
    }
    return [...found.values()].slice(-8);
  }

  // A measured stroke belongs to a wrist, not just a revision. A pair or a
  // two-handed wave may have two peaks, or only one before a real cut.
  function strokes(values,revision,epoch) {
    if (!Array.isArray(values)) return [];
    const found=new Map();
    for (const v of values.slice(-16)) {
      if (!object(v) || !prior(v.revision,revision) || !knownEpoch(v,epoch) || !intents.includes(v.intent) ||
          !sides.includes(v.hand) || !subjects.includes(v.subject) ||
          number(v.ago,0,48)===undefined || number(v.peak,.14,1)===undefined) continue;
      found.set(v.revision+v.hand,{intent:v.intent,reading:performed(v),join:pick(v.join,joins),
        subject:v.subject,hand:v.hand,path:pick(v.path,paths),ago:number(v.ago,0,48),peak:number(v.peak),revision:v.revision});
    }
    return [...found.values()].sort((a,b)=>b.ago-a.ago).slice(-8);
  }

  // Small rolling sample of started performances. Deliberately no ranking,
  // interval threshold, ban, arm substitution or cost in the decision path.
  function observedMotifs(items) {
    if(!Array.isArray(items))return;
    const motifs=[];
    for(const m of items.slice(-12)){
      if(!object(m)||typeof m.reading!=='string'||!Object.hasOwn(allReadings,m.reading)||m.reading==='hold'||
         !hands.includes(m.hand)||!count(m.count)||!m.count||m.count>10000||
         !count(m.completed)||!count(m.interrupted)||m.completed+m.interrupted>m.count||
         number(m.ago,0,180)===undefined)continue;
      const {reading,hand,count:n,completed,interrupted,ago}=m;
      motifs.push({reading,hand,count:n,completed,interrupted,ago:Math.round(ago)});
    }
    return motifs.length?motifs:undefined;
  }

  function visualInput(c,allowAttention=true) {
    const s=c?.studio;
    if (!validStamp(s) || c.glimmer!==true || c.spatial!==true ||
      !count(c.revision) || !c.revision ||
      [s.near,s.reduced,s.playing].some(k=>flag(k)===undefined) ||
      !Number.isFinite(s.playhead) || s.playhead<0 ||
      (c.partial!==undefined && flag(c.partial)===undefined) ||
      !Array.isArray(c.turns) || !c.turns.length || c.turns.length>6 ||
      c.turns.some(t=>!['user','assistant'].includes(t?.role) ||
        typeof t.text!=='string' || !t.text.trim() || t.text.length>600)) return null;
    const p=object(s.pose) && (s.pose.revision===undefined || s.pose.revision===0 ||
      prior(s.pose.revision,c.revision)) ? s.pose : {};
    const f=p.face, b=p.body;
    const enabled=allowAttention===true&&s.readings===1&&s.smile===1&&!s.reduced;
    const attention=enabled&&attentionInput(s.attention);
    const painted=enabled&&paintedAttention(p.attention);
    const first=pick(p.memory?.first,sides), second=pick(p.memory?.second,sides);
    const memory=first && first===second ? {} : {first,second};
    const pose={
      revision:prior(p.revision,c.revision)?p.revision:undefined,
      intent:pick(p.intent,intents), reading:performed(p), join:pick(p.join,joins),
      variant:pick(p.variant,variants), strength:number(p.strength), subject:pick(p.subject,subjects),
      elapsed:number(p.elapsed,0,60), duration:number(p.duration,0,60),
      peak:number(p.peak,0,60), release:number(p.release,0,60), lag:number(p.lag,0,60),
      role:pick(p.role,['user','assistant']), partial:flag(p.partial),
      phase:pick(p.phase,phases), progress:number(p.progress), hand:pick(p.hand,hands),
      reason:pick(p.reason,reasons), left:wrist(p.left), right:wrist(p.right), memory,
      ...(painted?{attention:painted}:{}),
      body:object(b)?{fore:number(b.fore,-1),side:number(b.side,-1),turn:number(b.turn,-1),
        drop:number(b.drop,-1)}:undefined,
      face:object(f)?{gazeX:number(f.gazeX,-2,2),gazeY:number(f.gazeY,-2,2),
        brow:number(f.brow),nod:number(f.nod,-2,2),
        ...(s.smile===1&&number(f.smileEyes)!==undefined?{smileEyes:number(f.smileEyes)}:{})}:undefined
    };
    const recent=history(p.recent,c.revision,s.epoch);
    const turns=c.turns.slice(-4).map(({role,text})=>({role,text:text.trim().slice(-220)}));
    const {from,heard}=object(s.phrase)?s.phrase:{};
    const samePhrase=s.readings===1&&prior(from,c.revision)&&count(heard)&&heard>0&&heard<=turns.at(-1).text.length
      ?{from,added:turns.at(-1).text.length-heard}:undefined;
    return {turns,speaking:turns.at(-1).role,partial:c.partial===true,...(samePhrase?{samePhrase}:{}),
      ...(attention?{attention}:{}),
      tone:pick(c.tone,tones)??'unknown',pace:pick(c.pace,paces)??'unknown',
      near:s.near,playing:s.playing,playhead:number(s.playhead,0,Number.MAX_SAFE_INTEGER),
      pose,recent,accents:strokes(p.accents,c.revision,s.epoch),
      ...(s.readings===1&&Array.isArray(p.motifs)?{motifs:observedMotifs(p.motifs)}:{}),
      hands:{left:available(pose.left),right:available(pose.right)}};
  }

  // Retransmission identity excludes moving floats, clock and age. New
  // speaker evidence, a new receipt or a real change of pose can inform a
  // fresh decision even when the spoken words are identical.
  function meaning(input) {
    const {pose,recent,turns,partial,tone,pace,near,playing,hands,accents}=input;
    return JSON.stringify([turns,partial,tone,pace,near,playing,hands,input.samePhrase,pose.memory,
      pose.revision,pose.reading,pose.join,pose.intent,pose.subject,pose.hand,pose.phase,pose.reason,
      recent.map(e=>[e.revision,e.type,e.reading,e.intent,e.hand,e.reason]),
      accents.map(e=>[e.revision,e.reading,e.hand,e.subject]),
      ...(input.attention?[[input.attention.activity,input.attention.pending,!!input.attention.waiting]]:[])]);
  }

  // The director may choose an action without redundantly filling an unused
  // hand slot, or continue the current beat without inventing a percentage.
  // A lead is supplied only by the selected asset. Side-specific paths still
  // require an explicit choice. V1 and recorded five-field decisions survive.
  function expand(a,catalogue){
    if(!Array.isArray(a))return a;
    const [name,level,beat,join,side]=a;
    if(name==='hold' && (a.length===1||a.length===2&&joins.includes(level)))
      return [name,0,'none','sustain',level??'flow'];
    if(a.length!==4 && !(a.length===5&&variants.includes(beat)))return a;
    if(typeof name!=='string'||!Object.hasOwn(catalogue,name))return a;
    const {hands:mode,lead}=catalogue[name];
    const hand=a.length===5?side:lead??(['optional','none'].includes(mode)?'none':undefined);
    return [name,level,hand,beat,join];
  }
  function decode(text,{legacy=true,smile=false}={}) {
    if (typeof text!=='string' || text.length>128) return null;
    let data;
    try { data=JSON.parse(text); } catch { return null; }
    const catalogue=smile&&!legacy?allReadings:repertoire;
    if(!legacy)data=expand(data,catalogue);
    if (!Array.isArray(data) || data.length!==5) return null;
    let [name,amount,hand,variant,last]=data;
    // A bilateral gesture may be specified without choosing a lead. Read the
    // authored lead from that asset only. No text, gesture substitution, or
    // recent-hand heuristic is used to decide what the speaker meant.
    if(!legacy && hand==='both' && typeof name==='string' && Object.hasOwn(catalogue,name)){
      const key=catalogue[name].bilateral??name;
      const item=catalogue[key];
      if(item?.hands==='both' && item.lead){
        name=key;
        hand=item.lead;
      }
    }
    if (typeof name!=='string' || !Number.isInteger(amount) || amount<0 || amount>100 ||
        !hands.includes(hand) || !variants.includes(variant)) return null;
    const strength=amount/100;
    if (joins.includes(last)) {
      if (!Object.hasOwn(catalogue,name)) return null;
      const {intent,subject}=catalogue[name];
      const choice={intent,strength,hand,variant,subject,reading:name,join:last};
      return validReading(catalogue,choice)?choice:null;
    }
    // A v1 replay used the final slot for a subject. It cannot author a
    // named movement. Never guess a new reading, join or hand on its behalf.
    if (!legacy || !intents.includes(name) || !subjects.includes(last)) return null;
    if (name==='hold' ? amount!==0 || hand!=='none' || variant!=='sustain' || last!=='neutral'
        : !amount || name==='wave' && hand==='none') return null;
    return {intent:name,strength,hand,variant,subject:last};
  }

  // Give the private caller a bounded reason when a response did not fit.
  // Never return or journal model text, including malformed array elements.
  function decisionField(text,smile=false) {
    let a;
    try { a=JSON.parse(text); } catch { return 'format'; }
    const catalogue=smile?allReadings:repertoire;
    a=expand(a,catalogue);
    if (!Array.isArray(a)||a.length!==5) return 'format';
    const [name,level,hand,variant,join]=a;
    if(typeof name!=='string'||!Object.hasOwn(catalogue,name))return 'reading';
    if(!Number.isInteger(level)||level<0||level>100||(name==='hold')!==(level===0))return 'strength';
    if(!joins.includes(join))return 'join';
    if(!variants.includes(variant)||name==='hold'&&variant!=='sustain')return 'variant';
    return hand==='both'?'bilateral':'hand';
  }

  function admit(proposal) {
    // The old renderer treats a wave with a spatial subject as an unrelated
    // path. Only a legacy packet can have this incompatible combination.
    if (proposal.reading===undefined && proposal.intent==='wave' && proposal.subject!=='neutral')
      return {proposal,choice:{...proposal,subject:'neutral'},adjustments:['wave_subject']};
    return {choice:proposal};
  }
  return {framing,visualInput,validStamp,meaning,decode,admit,decisionField};
}

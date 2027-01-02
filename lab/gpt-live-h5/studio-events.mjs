// Shared positive schema. A browser event is a report, never a command.
// No free text, transcripts, links, call IDs, media, model prompts or payloads.
import {validReading,joins} from './studio-repertoire.mjs';
const invalid=()=>{throw new TypeError('Invalid studio event')};
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
const one=words=>{
  const values=new Set(words.split(' '));
  return v=>values.has(v)?v:invalid();
};
const round=(v,min,max)=>Number.isFinite(v)&&v>=min&&v<=max?Math.round(v*10000)/10000:invalid();
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=2147483647?n:invalid();
const positive=n=>count(n)>0?n:invalid();
const boolean=v=>typeof v==='boolean'?v:invalid();
const ratio=v=>round(v,0,1);
const relative=v=>round(v,-8,8);
const intent=one('listen curiosity joy explain yield think idea shy agree hold wave care surprise');
const role=one('user assistant');
const hand=one('left right none');
const phase=one('idle rest ready rise hold release brake settle');
const adjustment=one('continuation occupied partial recent_repeat local_yield no_memory no_hand memory strength_cap wave_subject');
const reason=one('superseded bind mode shot mute epoch ended transport unavailable expired duplicate invalid reduced rate_limited hidden restored interrupted skipped held completed accepted started cut replacement revise clear occupied recent_repeat partial continuation local_yield no_memory no_hand memory strength_cap wave_subject context-lost wrong-epoch malformed stale-revision muted speaking still disabled aside yield unknown');
const mode=one('studio original reduced');
const variant=one('sustain accent rebound');
const subject=one('neutral pair first second together up down heart');
const path=one('rest answer listen balance offer wave point second sky heart ease other');

export function createStudioNormalizer(repertoire){
  const reading=one('explain listen '+Object.keys(repertoire).join(' '));
  const axis=v=>round(v,-1,1);
  const restAngle=v=>round(v,0,.2);
  const object=(required,optional={})=>value=>{
    if(!plain(value))invalid();
    const result={};
    for(const [key,check] of Object.entries(required)){
      if(!Object.hasOwn(value,key))invalid();
      result[key]=check(value[key]);
    }
    for(const key of Object.keys(value)){
      if(Object.hasOwn(required,key))continue;
      if(!Object.hasOwn(optional,key))invalid();
      result[key]=optional[key](value[key]);
    }
    return result;
  };
  const choiceFields=object({intent,hand,variant,subject,strength:ratio},{reading,join:one(joins.join(' '))});
  const choice=value=>{
    const c=choiceFields(value);
    if((Object.hasOwn(c,'reading')||Object.hasOwn(c,'join'))&&!validReading(repertoire,c))invalid();
    return c;
  };
  const arm=object({path,travel:ratio,velocity:v=>round(v,-100,100)});
  const memory=object({first:hand,second:hand});
  const adjustments=a=>Array.isArray(a)&&a.length<=8?a.map(adjustment):invalid();
  const base={seq:positive,ms:count};
  const rev={revision:positive,epoch:count};
  const activity=one('memory web calendar background phone');
  const pending=n=>count(n)<=99?n:invalid();
  const schemas={
    start:[{mode,near: boolean,edition:one('classic expressive ensemble')}],
    mode:[{mode,near:boolean,change:one('mode shot hidden restored pause resume')}],
    requested:[{...rev,role,partial:boolean,triggerMs:count,playheadMs:count,near:boolean},{waiting:activity}],
    // A command has no amplitude, geometry, task IDs or free text. The
    // separate post-draw attention event remains the only eye receipt.
    look:[{activity:one('memory web calendar background phone idle'),pending,immediate:boolean}],
    // This is an observed, local eye movement, independent of director revisions.
    attention:[{activity,pending,weight:ratio,gazeX:n=>round(n,-.6,.6),gazeY:n=>round(n,-.52,.52),brow:n=>round(n,0,.32)}],
    selected:[{...rev,decisionMs:count,proposal:choice,choice,adjustments},{serverMs:count,firstTokenMs:count,promptTokens:count,completionTokens:count}],
    skipped:[{reason},{revision:positive,epoch:count,decisionMs:count}],
    cancelled:[{revision:positive,epoch:count,reason}],
    receipt:[{...rev,ack:one('accepted started held completed interrupted skipped'),intent,hand},{reason,reading}],
    draw:[{...rev,latencyMs:count},{resumed:boolean}],
    motion:[{...rev,phase,progress:ratio,left:arm,right:arm,face:object({gazeX:relative,gazeY:relative,brow:relative,nod:relative},{smileEyes:ratio}),memory,frameMs:count,overlap:boolean},
      {reading,body:object({fore:axis,side:axis,turn:axis,drop:axis,plantL:restAngle,plantR:restAngle})}],
    observed:[{...rev,samples:positive,leftMax:ratio,rightMax:ratio,leftAt:count,rightAt:count,overlap:boolean}],
    gap:[{dropped:positive}],
    end:[{dropped:count}]
  };
  const checks=Object.fromEntries(Object.entries(schemas).map(([type,[required,optional]])=>
    [type,object({...base,type:one(type),...required},optional)]));
  return function normalizeStudioEvent(event){
    if(!plain(event)||typeof event.type!=='string'||!Object.hasOwn(checks,event.type))invalid();
    const row=checks[event.type](event);
    if(row.type==='look'&&((row.activity==='idle')!==(row.pending===0)||row.immediate&&row.pending))invalid();
    return row;
  };
}

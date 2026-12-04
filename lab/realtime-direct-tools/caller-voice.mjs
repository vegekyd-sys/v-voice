import {Pcm24To16Resampler} from '../seeduplex-realtime-provider.mjs';

const FRAME_MS = 20;
const ONSET_MS = 40;
const END_MS = 300;
const MAX_BUFFER_MS = 6000;
const REFERENCE_MS = 2000;
const MIN_REFERENCE_VOICED_MS = 700;
const MIN_REFERENCES = 2;
const MAX_REFERENCES = 4;
const PROBES_MS = [480, 560, 760, 960];

const affinity = (embedding,references) => references.reduce((sum,reference)=>
  sum+embedding.reduce((dot,value,i)=>dot+value*reference.embedding[i],0),0)/references.length;
const pcmRms = pcm => {
  let sum=0;
  for(let i=0;i+1<pcm.length;i+=2)sum+=pcm.readInt16LE(i)**2;
  return Math.sqrt(sum/(pcm.length/2));
};
const levelDb = frames => {
  const powers=frames.map(pcmRms).sort((a,b)=>b-a);
  const upper=powers.slice(0,Math.ceil(powers.length/2));
  return 20*Math.log10(upper.reduce((sum,rms)=>sum+rms,0)/upper.length||1);
};

// The reference and the mic windows belong to this call only. A text result
// does not enroll the speaker. Enrollment follows a reply to an ordinary turn.
export function createCallerVoice({sampleRate,embed,threshold,closeLevelDb=-5,strongThreshold=.74,onTurn=()=>{},onTurnEnd=()=>{},onMatch=()=>{},onAudit=()=>{},input}) {
  const frameBytes=sampleRate*FRAME_MS/500;
  let pending=Buffer.alloc(0),lead=[],active=null,latest=null,answered=null,closed=false,serial=0;
  const references=[];
  const pcm16=pcm=>sampleRate===16000?pcm:new Pcm24To16Resampler().push(pcm);

  function admit(turn){
    if(!input||!turn||turn.admitted||closed)return;
    turn.admitted=input.start(turn)!==false;
    if(!turn.admitted)return;
    for(const frame of turn.frames)input.send(frame,turn);
    if(turn.ended)input.end(turn);
  }

  function probe(turn) {
    if(turn.probing||turn.matched||references.length<MIN_REFERENCES||turn.voiced<200)return;
    const windowMs=PROBES_MS[turn.probes];
    if(!windowMs||turn.frames.length*FRAME_MS<windowMs)return;
    turn.probes++;
    turn.probing=true;
    const basis=references.slice();
    const frames=turn.frames.slice(0,windowMs/FRAME_MS);
    const audio=pcm16(Buffer.concat(frames));
    const relativeDb=levelDb(frames)-basis.reduce((sum,reference)=>sum+reference.db,0)/basis.length;
    const started=performance.now();
    void embed(audio).then(({embedding,inferenceMs})=>{
      if(closed||turn!==latest||turn.matched)return;
      const score=affinity(embedding,basis);
      const matched=score>=strongThreshold||score>=threshold&&relativeDb>=closeLevelDb;
      onAudit({phase:'probe',sequence:turn.id,windowMs,score,relativeDb,references:basis.length,inferenceMs,
        elapsedMs:Math.round(performance.now()-started),matched});
      if(matched){
        turn.matched=onMatch(turn)===true;
        if(turn.matched)admit(turn);
      }
    }).catch(()=>{}).finally(()=>{turn.probing=false;});
  }

  function push(pcm,responseId){
    if(closed)return;
    pending=Buffer.concat([pending,pcm]);
    let offset=0;
    for(;offset+frameBytes<=pending.length;offset+=frameBytes){
      const frame=Buffer.from(pending.subarray(offset,offset+frameBytes));
      const voiced=pcmRms(frame)>=500;
      if(!active){
        lead.push({frame,voiced});
        if(lead.length>3)lead.shift();
        if(lead.length<2||!lead.slice(-ONSET_MS/FRAME_MS).every(item=>item.voiced))continue;
        const turn=active=latest={id:++serial,responseId,startedAt:Date.now(),frames:lead.map(x=>x.frame),voiced:ONSET_MS,
          quiet:0,probes:0,matched:false,admitted:false,ended:false};
        lead=[];
        onTurn(turn);
        if(!responseId)admit(turn);
      }else{
        if(active.frames.length<MAX_BUFFER_MS/FRAME_MS)active.frames.push(frame);
        if(active.admitted)input.send(frame,active);
        if(voiced){active.voiced+=FRAME_MS;active.quiet=0;}
        else active.quiet+=FRAME_MS;
        if(active.responseId)probe(active);
        if(active.quiet>=END_MS){
          active.ended=true;
          if(active.admitted)input.end(active);
          onTurnEnd(active);
          active=null;
        }
      }
    }
    pending=pending.subarray(offset);
  }

  function transcribed(){
    if(latest?.responseId==null&&latest?.voiced>=MIN_REFERENCE_VOICED_MS&&!latest.enrolled)answered=latest;
  }

  function reply(){
    const turn=answered;answered=null;
    if(closed||!turn||turn.enrolled)return;
    turn.enrolled=true;
    const frames=turn.frames.slice(0,REFERENCE_MS/FRAME_MS);
    const pcm=pcm16(Buffer.concat(frames));
    const db=levelDb(frames);
    void embed(pcm).then(({embedding})=>{
      if(closed)return;
      // A newly addressed utterance from a substantially different voice
      // does not replace the reference mid-call.
      if(references.length&&affinity(embedding,references)<threshold)return;
      references.push({embedding,db});
      if(references.length>MAX_REFERENCES)references.shift();
      onAudit({phase:'reference',sequence:turn.id,references:references.length});
    }).catch(()=>{});
  }

  return {push,transcribed,reply,admit(turn){if(turn===latest)admit(turn);},close(){
    closed=true;references.length=0;lead=[];active=latest=answered=null;pending=Buffer.alloc(0);
  }};
}

import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';
import {Pcm24To16Resampler} from '../seeduplex-realtime-provider.mjs';

// Speech control only. This lane cannot admit a turn, invoke a tool, cancel a
// task, or gate the continuous audio sent to the native speech model.
const STOP_PHRASES=['等一下','等一等','等等','先停一下','先停','停一下','暂停一下','先别说','别说了','别讲了','不要讲了','打住','听我说'];
const STOP_PATTERN='(?:'+STOP_PHRASES.join('|')+')';

export function explicitSpeechStop(text,final=false){
  const value=String(text??'').replace(/[\s\p{P}\p{S}]/gu,'');
  // A partial "wait / stop" is also the start of ordinary television dialogue.
  // Only a direct address or an explicit reference to V's speech can take the
  // early path. Ambiguous standalone commands must finish first; later words
  // about a file, walking or another person cannot become playback authority.
  if(new RegExp('^(?:V|v|小V|小v|喂|微|维|小何)'+STOP_PATTERN,'u').test(value))return true;
  if(new RegExp('^'+STOP_PATTERN,'u').test(value)&&/(?:别讲故事|不要讲故事|别说故事|不用继续讲|换个问题|换一个问题|我还没说完)/u.test(value))return true;
  return final&&new RegExp('^(?:'+STOP_PATTERN+'|停|暂停){1,3}$','u').test(value);
}

// Evaluate complete command words, never a prefix of a longer word or clause.
// A single word can still be the opening of a draft such as 停车场 or "stop sign".
export function streamingSpeechStop(text,boundary=false){
  const value=String(text??'').normalize('NFKC').trim().toLowerCase().replace(/[.!?,。！？、，…]+$/u,'').trim();
  const chinese=value.replace(/\s+/gu,'').replace(/^(?:小?v|喂|微|维|小何)[,，、]?/u,'');
  if(STOP_PHRASES.includes(chinese)||/^(?:hold on|one moment|stop talking|please stop|attends un peu|arrête de parler|un instant)$/u.test(value))return true;
  return boundary&&/^(?:停|暂停|stop|wait|arr[eê]te|attends)$/u.test(chinese);
}

export class NativeInterruptAsr{
  constructor({apiKey,inputSampleRate=24000,isSpeaking=()=>false,getResponseId,onInterrupt=()=>{},onUtterance,onStatus=()=>{},settleMs=400,endWindowMs,createAsr=o=>new VolcAsrStream(o)}){
    if(!apiKey)throw Error('Native interruption ASR credential missing');
    if(![16000,24000].includes(inputSampleRate))throw Error('Unsupported speech-control input rate');
    this.apiKey=apiKey;this.inputSampleRate=inputSampleRate;this.isSpeaking=isSpeaking;this.getResponseId=getResponseId;this.windows=[];
    this.onInterrupt=onInterrupt;this.onUtterance=onUtterance;this.onStatus=onStatus;this.createAsr=createAsr;this.settleMs=settleMs;this.endWindowMs=endWindowMs;
    this.resampler=new Pcm24To16Resampler();this.inputBytes=0;this.offsetMs=0;
    this.lastControlStart=-Infinity;this.epoch=0;this.ready=false;this.closed=false;this.retries=[];
  }
  async connect(){
    if(this.closed)throw Error('Speech control is closed');
    const epoch=++this.epoch;
    const asr=this.createAsr({apiKey:this.apiKey,speakerInfo:false,nonstream:false,endWindowMs:this.endWindowMs,
      ...(this.endWindowMs==null?{}:{hotwords:[...STOP_PHRASES,'stop talking','hold on','arrête','attends']}),
      onResult:e=>{if(!this.closed&&epoch===this.epoch)this.result(e);},
      onError:()=>this.lost(epoch),onClose:()=>this.lost(epoch)});
    this.asr=asr;
    try{await asr.connect();}catch(error){asr.close();throw error;}
    if(this.closed||epoch!==this.epoch){asr.close();throw Error('Speech control connection superseded');}
    this.offsetMs=this.inputBytes/32;this.ready=true;this.onStatus('ready');
  }
  result(event){
    if(!this.ready)return;
    for(const turn of event.body?.result?.utterances??[]){
      const start=this.offsetMs+(turn.start_time??0);
      const owner=this.getResponseId?this.windows.findLast(x=>x.startMs<=start)?.responseId:null;
      if(this.onUtterance){
        if(Number.isFinite(start)&&owner&&owner===this.getResponseId()&&this.isSpeaking()&&turn.text)
          this.onUtterance({text:turn.text,final:turn.definite===true,responseId:owner});
        continue;
      }
      const early=explicitSpeechStop(turn.text,false);
      // Use the audio clock for short, clean controls. Ordinary draft text
      // still needs the endpoint from the recognizer to reach the floor judge.
      const paused=this.endWindowMs!=null&&this.lastVoiceMs>=start&&this.inputBytes/32-this.lastVoiceMs>=180;
      const final=(turn.definite===true||paused)&&explicitSpeechStop(turn.text,true);
      if(this.pending&&start>=this.pending.start-750&&(!final||Math.abs(start-this.pending.start)>750)){clearTimeout(this.settle);this.pending=null;}
      if(!Number.isFinite(start)||start<=this.lastControlStart+750||!(early||final))continue;
      // Mark even an idle control: replayed ASR history cannot later cancel a
      // new response just because V started speaking after the original words.
      // A delayed transcript must not cancel the answer to a newer user turn.
      if(!this.isSpeaking()||this.getResponseId&&(!owner||owner!==this.getResponseId())){this.lastControlStart=start;continue;}
      const fire=()=>{this.lastControlStart=start;if(!this.closed&&this.ready&&this.isSpeaking()&&(!this.getResponseId||owner===this.getResponseId()))this.onInterrupt();};
      if(early||this.settleMs===0){clearTimeout(this.settle);this.pending=null;fire();}
      else if(!this.pending){this.pending={start};this.settle=setTimeout(()=>{this.pending=null;fire();},this.settleMs);this.settle.unref?.();}
    }
  }
  append(audio){
    if(this.closed)return;
    const pcm=this.inputSampleRate===16000?audio:this.resampler.push(audio);
    if(this.getResponseId){this.windows.push({startMs:this.inputBytes/32,responseId:this.isSpeaking()?this.getResponseId():null});
      if(this.windows.length>1600)this.windows.splice(0,this.windows.length-1600);}
    this.inputBytes+=pcm.length;
    if(this.endWindowMs!=null){
      let power=0;
      for(let i=0;i+1<pcm.length;i+=2)power+=pcm.readInt16LE(i)**2;
      if(power>500**2*(pcm.length/2))this.lastVoiceMs=this.inputBytes/32;
    }
    if(this.ready){try{this.asr.append(pcm);}catch{this.lost(this.epoch);}}
  }
  lost(epoch){
    if(this.closed||epoch!==this.epoch)return;
    clearTimeout(this.settle);this.pending=null;
    const wasReady=this.ready;this.ready=false;this.epoch++;this.asr?.close();
    if(!wasReady)return; // Initial setup belongs to the caller's readiness check.
    this.onStatus('reconnecting');
    const now=Date.now();this.retries=this.retries.filter(at=>now-at<60000);
    const wait=this.retries.length>=5?Math.max(1000,60000-(now-this.retries[0])):500;
    this.retries.push(now);
    this.retry=setTimeout(()=>{if(this.closed)return;void this.connect().catch(()=>{
      if(!this.closed){this.ready=true;this.lost(this.epoch);}
    });},wait);this.retry.unref?.();
  }
  close(){if(this.closed)return;this.closed=true;this.ready=false;this.epoch++;clearTimeout(this.retry);clearTimeout(this.settle);this.pending=null;this.windows=[];this.asr?.close();}
}

import {VolcAsrStream} from '../volc-speaker/volc-asr.mjs';
import {VolcRealtimeAsrStream} from '../volc-speaker/volc-realtime-asr.mjs';
import {Pcm24To16Resampler} from '../seeduplex-realtime-provider.mjs';

// The auxiliary recognizer reports words and the response that was playing.
// The service decides whether that utterance is addressed to V.
export class NativeInterruptAsr{
  constructor({apiKey,inputSampleRate=24000,isSpeaking=()=>false,getResponseId,onUtterance=()=>{},onStatus=()=>{},endWindowMs,realtime=false,createAsr=o=>realtime?new VolcRealtimeAsrStream(o):new VolcAsrStream(o)}){
    if(!apiKey)throw Error('Native interruption ASR credential missing');
    if(![16000,24000].includes(inputSampleRate))throw Error('Unsupported speech-control input rate');
    this.apiKey=apiKey;this.inputSampleRate=inputSampleRate;this.isSpeaking=isSpeaking;this.getResponseId=getResponseId;this.windows=[];this.emitted=new Map();
    this.onUtterance=onUtterance;this.onStatus=onStatus;this.createAsr=createAsr;this.endWindowMs=endWindowMs;
    this.resampler=new Pcm24To16Resampler();this.inputBytes=0;this.offsetMs=0;
    this.epoch=0;this.ready=false;this.closed=false;this.retries=[];
  }
  async connect(){
    if(this.closed)throw Error('Speech control is closed');
    const epoch=++this.epoch;
    const asr=this.createAsr({apiKey:this.apiKey,speakerInfo:false,nonstream:false,endWindowMs:this.endWindowMs,
      onResult:e=>{if(!this.closed&&epoch===this.epoch)this.result(e);},
      onError:()=>this.lost(epoch),onClose:()=>this.lost(epoch)});
    this.asr=asr;
    try{await asr.connect();}catch(error){asr.close();throw error;}
    if(this.closed||epoch!==this.epoch){asr.close();throw Error('Speech control connection superseded');}
    this.offsetMs=this.inputBytes/32;this.emitted.clear();this.ready=true;this.onStatus('ready');
  }
  result(event){
    if(!this.ready)return;
    for(const turn of event.body?.result?.utterances??[]){
      const start=this.offsetMs+(turn.start_time??0);
      const owner=this.getResponseId?this.windows.findLast(x=>x.startMs<=start)?.responseId:null;
      if(!Number.isFinite(start)||!this.isSpeaking()||this.getResponseId&&(!owner||owner!==this.getResponseId()))continue;
      if(!turn.text)continue;
      const final=turn.definite===true,previous=this.emitted.get(start);
      if(previous?.final||previous?.text===turn.text&&!final)continue;
      this.emitted.set(start,{text:turn.text,final});
      if(this.emitted.size>32)this.emitted.delete(this.emitted.keys().next().value);
      this.onUtterance({text:turn.text,final,responseId:owner});
    }
  }
  append(audio){
    if(this.closed)return;
    const pcm=this.inputSampleRate===16000?audio:this.resampler.push(audio);
    if(this.getResponseId){this.windows.push({startMs:this.inputBytes/32,responseId:this.isSpeaking()?this.getResponseId():null});
      if(this.windows.length>1600)this.windows.splice(0,this.windows.length-1600);}
    this.inputBytes+=pcm.length;
    if(this.ready){try{this.asr.append(pcm);}catch{this.lost(this.epoch);}}
  }
  lost(epoch){
    if(this.closed||epoch!==this.epoch)return;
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
  close(){if(this.closed)return;this.closed=true;this.ready=false;this.epoch++;clearTimeout(this.retry);this.windows=[];this.asr?.close();}
}

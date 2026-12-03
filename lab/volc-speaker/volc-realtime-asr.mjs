import {WebSocket} from 'ws';

const URL='wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime';
const PREFIX='conversation.item.input_audio_transcription.';

// This endpoint returns recognition drafts while the caller speaks. Only the
// caller's words and timing are returned to the common interruption judge.
export class VolcRealtimeAsrStream {
  constructor({apiKey,endWindowMs=150,onResult=()=>{},onError=()=>{},onClose=()=>{},
    createWebSocket=(url,options)=>new WebSocket(url,options),setupTimeoutMs=7000}){
    Object.assign(this,{apiKey,endWindowMs,onResult,onError,onClose,createWebSocket,setupTimeoutMs});
    this.starts=new Map();
  }

  connect(){
    return new Promise((resolve,reject)=>{
      let settled=false;
      const settle=error=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        if(error)reject(error);else resolve(this);
      };
      const failed=error=>{settle(error);this.onError(error);};
      const timer=setTimeout(()=>{settle(Error('Realtime ASR initialization timed out'));this.close();},this.setupTimeoutMs);
      timer.unref?.();
      this.socket=this.createWebSocket(URL,{headers:{'X-Api-Key':this.apiKey},handshakeTimeout:this.setupTimeoutMs,maxPayload:1024*1024});
      this.socket.once('open',()=>this.send({type:'session.create',session:{type:'transcription',audio:{input:{
        format:{type:'pcm',rate:16000},
        transcription:{model:'seed-asr-realtime-2.0',delay:'low'},
        turn_detection:{type:'server_vad',silence_duration_ms:this.endWindowMs},
      }}}}));
      this.socket.on('message',data=>{
        let event;
        try{event=JSON.parse(data);}catch{return;}
        if(event.type==='session.created')settle();
        else if(event.type==='error'||event.type==='session.failed')failed(Error('Realtime ASR rejected the request'));
        else this.receive(event);
      });
      this.socket.on('error',failed);
      this.socket.once('close',()=>{settle(Error('Realtime ASR closed before initialization'));this.onClose();});
    });
  }

  receive(event){
    const id=event.item_id;
    if(typeof id!=='string')return;
    if(event.type==='input_audio_buffer.speech_started'&&Number.isFinite(event.audio_start_ms)){
      this.starts.set(id,event.audio_start_ms);
      if(this.starts.size>32)this.starts.delete(this.starts.keys().next().value);
      return;
    }
    const final=event.type===PREFIX+'completed';
    if(!final&&event.type!==PREFIX+'partial')return;
    const start=this.starts.get(id);
    if(final)this.starts.delete(id);
    const text=final?event.transcript:event.partial_transcript;
    if(start==null||typeof text!=='string'||!text.trim())return;
    this.onResult({body:{result:{utterances:[{start_time:start,text,definite:final}]}}});
  }

  send(payload){
    if(this.socket?.readyState===WebSocket.OPEN)this.socket.send(JSON.stringify(payload));
  }
  append(pcm){
    if(pcm.length)this.send({type:'input_audio_buffer.append',audio:pcm.toString('base64')});
  }
  close(){
    this.starts.clear();
    this.socket?.close();
  }
}

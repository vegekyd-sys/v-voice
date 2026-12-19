import {randomUUID} from 'node:crypto';
import {GptLivePeer} from './gpt-live-peer.mjs';

const URL='https://api.openai.com/v1/live/sessions';
const ATTACH='wss://api.openai.com/v1/live/sessions/';
const IDLE_MS=12000;

// Preserve roles across the boundary. Reserve space for UTF-8 text under the
// API's history token limit. No tool arguments, raw pictures or audio here.
export function liveHistory(turns){
  const input=[];
  let remaining=7200;
  for(const {role,text} of turns.slice().reverse()){
    if(!['user','assistant'].includes(role)||!text)continue;
    const value=Array.from(text).slice(-Math.floor(remaining/4)).join('');
    if(!value)continue;
    input.unshift({type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text:value}]});
    remaining-=Buffer.byteLength(value)+32;
    if(remaining<4)break;
  }
  return input;
}

// The public sideband provides timestamped transcript deltas and no turn.done.
// Keep independent speakers (they can overlap), finish on a pause or shutdown.
export class LiveTranscripts {
  constructor(emit){this.emit=emit;this.open=new Map();}
  add(role,delta){
    if(!delta||typeof delta!=='string')return;
    let turn=this.open.get(role);
    if(!turn){
      if(!delta.trim())return;
      turn={role,id:'live-'+randomUUID(),transcript:''};
      this.open.set(role,turn);
      this.emit({type:'turn.created',turn:{role,id:turn.id}});
    }
    turn.transcript+=delta;
    this.emit({type:'turn.delta',turn_id:turn.id,delta});
    clearTimeout(turn.timer);
    turn.timer=setTimeout(()=>this.finish(role),role==='assistant'?550:1200);
    turn.timer.unref?.();
  }
  finish(role){
    const turn=this.open.get(role);if(!turn)return;
    clearTimeout(turn.timer);this.open.delete(role);
    this.emit({type:'turn.done',turn:{role,id:turn.id,transcript:turn.transcript}});
  }
  stop(){
    this.finish('user');this.finish('assistant');
  }
}

// Only the media leg changes. The phone socket, subscription peer, tool
// ownership and conversation log belong to the original bridge for the call.
export class ApiVideoLeg {
  constructor({key,media,rate,fetchImpl,createWebSocket,instructions,history,event,diagnostic,release,activate,makePeer=opts=>new GptLivePeer(opts)}){
    Object.assign(this,{rate,fetchImpl,createWebSocket,instructions,history,event,diagnostic,release,activate});
    this.headers={Authorization:'Bearer '+key};
    this.abort=new AbortController();
    this.transcripts=new LiveTranscripts(e=>event(e));
    this.delegations=new Map();
    this.lines=[];this.pending=[];this.bytes=0;
    this.peer=makePeer({...media,inputSampleRate:rate,video:true,onAudio:()=>{}, // Only the original subscription peer may speak on the phone.
      onState:state=>{if(state==='connected')this.check();},onError:()=>this.fail(),
      onVideoState:state=>{if(this.active)this.diagnostic({stage:'video-'+state});}});
  }
  fail(){
    if(!this.closed){this.diagnostic({stage:'video-api-failure',step:this.phase});this.release('failed');}
  }
  check(){
    if(!this.closed&&this.started&&this.peer.connected&&this.peer.video)this.resume?.(true);
  }
  async open(){
    this.phase='offer';
    this.timer=setTimeout(()=>this.fail(),18000);
    this.timer.unref?.();
    try{
      const sdp=await this.peer.offer();
      if(this.closed)return false;
      const input=liveHistory(this.history());
      this.snapshot=true;
      const session={model:'gpt-live-1.2',delegation:{type:'client'},
        instructions:this.instructions+'\n这通电话正在进行，用户刚开启画面。沿用刚才的对话，不打招呼，不主动播报，等用户说话。用最新的视频帧直接回答画面里的问题，不要为看画面调用工具。',
        ...(input.length?{input}:{})};
      this.phase='create';
      const response=await this.fetchImpl(URL,{method:'POST',redirect:'error',signal:this.abort.signal,
        headers:{...this.headers,'content-type':'application/json'},body:JSON.stringify({session,transport:{type:'webrtc',sdp}})});
      if(this.closed)return false;
      if(!response.ok){this.diagnostic({stage:'video-api-refused',status:response.status});this.fail();return false;}
      const answer=await response.json();
      if(this.closed)return false;
      const id=answer.session?.id;
      if(!/^live_[\w-]{1,128}$/.test(id)||!answer.transport?.sdp)throw Error('invalid session');
      const ready=new Promise(resolve=>{this.resume=resolve;});
      // Attach immediately. The sideband replays only the last three seconds.
      this.phase='attach';
      const ws=this.socket=await this.createWebSocket(ATTACH+id+'/attach',{headers:this.headers,handshakeTimeout:8000,maxPayload:16777216,perMessageDeflate:false});
      ws.on('error',()=>this.fail());ws.on('close',()=>this.fail());
      if(this.closed){ws.close();return false;}
      ws.on('message',data=>{if(this.closed)return;try{this.receive(JSON.parse(data.toString()));}catch{this.fail();}});
      await this.peer.answer(answer.transport.sdp);
      if(this.closed||!this.peer.video)throw Error('no video');
      this.check();
      if(!await ready||this.closed)return false;
      return true;
    }catch{this.fail();return false;}
  }
  receive(e){
    if(e.type==='session.started'){this.phase='media';this.started=true;this.check();return;}
    if(e.type==='session.closed'||e.type==='error'){this.fail();return;}
    if(!this.active)return;
    if(e.type==='session.input_transcript.delta')this.transcripts.add('user',e.delta);
    if(e.type==='session.output_transcript.delta')this.transcripts.add('assistant',e.delta);
    if(e.type==='session.delegation.created'&&e.delegation?.target==='client'){
      const id=e.delegation.id;
      if(typeof id!=='string'||this.delegations.has(id))return;
      this.transcripts.finish('user');
      const user=this.lines.findLast(t=>t.role==='user');
      if(!user||user===this.delegated)return;
      this.delegated=user;
      const local='item_video_'+randomUUID();
      this.delegations.set(id,local);
      this.event({type:'delegation.created',item:{id:local,content:[{type:'input_text',text:user.text}]}});
    }
  }
  append(text,channel,local){
    const delegation_id=local?[...this.delegations].find(([,v])=>v===local)?.[0]??null:null;
    const type=channel==='speakable'?'session.commentary.append':'session.thinking.append';
    if(this.active&&this.socket?.readyState===1)this.socket.send(JSON.stringify({type,delegation_id,content:text}));
  }
  refresh(){
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.release('idle'),IDLE_MS);
    this.timer.unref?.();
  }
  sendAudio(bytes){
    if(this.active){this.peer.sendAudio(bytes);return;}
    // Microphone speech during setup belongs to one peer only. Bound this
    // queue to the peer's two-second input window.
    this.pending.push(bytes);this.bytes+=bytes.length;
    while(this.bytes>this.rate*4&&this.pending.length)this.bytes-=this.pending.shift().length;
  }
  drain(peer){
    for(const pcm of this.pending)peer.sendAudio(pcm);
    this.pending=[];this.bytes=0;
  }
  async sendImage(jpeg,options){
    if(this.closed||this.opening)return false;
    if(!this.active){
      this.opening=true;
      if(!await this.open()||this.closed)return false;
      this.phase='encode';
      if(!await this.peer.video.send(jpeg,options)||this.closed){this.fail();return false;}
      this.phase='active';this.opening=false;this.active=true;
      this.activate();
      this.diagnostic({stage:'video-api-active'});
      this.drain(this.peer);
    }else if(!await this.peer.video.send(jpeg,options)||this.closed)return false;
    this.refresh();return true;
  }
  async repeatImage(){
    if(!this.active||!await this.peer.video.repeat()||this.closed)return false;
    this.refresh();return true;
  }
  close(){
    if(this.closed)return;
    this.closed=true;this.active=false;clearTimeout(this.timer);this.abort.abort();this.resume?.(false);
    this.transcripts.stop();
    try{if(this.socket?.readyState===1)this.socket.send(JSON.stringify({type:'session.close'}));}catch{}
    this.socket?.close();this.peer.close();
  }
}

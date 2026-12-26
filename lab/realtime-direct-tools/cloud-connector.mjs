import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {commands,events,limit,readAudio,write} from './cloud-wire.mjs';
import {readOnly,statusProbe} from './conversation-tools.mjs';

export function cloudConnection(env) {
  const url = new URL(env.VOICE_CLOUD_URL);
  const token = env.VOICE_CLOUD_TOKEN;
  if (url.protocol!=='wss:' || url.pathname!=='/v1/ultra' || url.search || url.hash ||
      url.username || url.password || !/^[a-f0-9]{64}$/.test(token??'')) throw Error('Invalid Voice Cloud settings');
  const ca = env.VOICE_CLOUD_CA ? readFileSync(env.VOICE_CLOUD_CA) : undefined;
  return (probe=false)=>new WebSocket(probe ? new URL('/v1/probe',url) : url,{
    ca, servername:env.VOICE_CLOUD_SERVER_NAME || undefined, rejectUnauthorized:true, headers:{authorization:'Bearer '+token}, handshakeTimeout:6000,
    maxPayload:limit, perMessageDeflate:false, followRedirects:false
  });
}

export function cloudUltra(env) {
  const dial=cloudConnection(env);
  return {agentFloor:true,agentYield:true,
    // Run TLS alongside the admitted site's context read and browser handshake.
    // Send no instructions and start no provider before the browser actually joins.
    preconnect(){
      let ws=dial();
      ws.on('error',()=>{}); // a failed warmup is discarded at take()
      const close=()=>{ws?.close();ws=null;};
      const timer=setTimeout(close,8000);
      timer.unref();
      return {
        close(){clearTimeout(timer);close();},
        take(){
          clearTimeout(timer);
          const socket=ws;
          ws=null;
          return socket && socket.readyState<=WebSocket.OPEN ? socket : undefined;
        }
      };
    },
    bridge:(request,options)=>new CloudBridge(request,options,()=>options.warm?.take()??dial())};
}

export class CloudBridge {
  constructor(request,{speaker,agentFloor,resume},dial) {
    this.request=request;
    this.dial=dial;
    this.answersFloor=typeof request.onFloorAnswer==='function';
    this.agentFloor=Boolean(agentFloor&&this.answersFloor);
    this.ready=false;
    this.seen=new Set();
    const tools=(request.tools??[]).map(({name,description,parameters,type,[readOnly]:read,[statusProbe]:probe})=>
      ({name,description,parameters,type,read:read===true,probe:probe===true}));
    this.names=new Set(tools.map(t=>t.name));
    const {inputSampleRate=24000,wordless,instructions,boardHintRules,agentYield}=request;
    this.start={op:'open',version:1,speaker,inputSampleRate,wordless,instructions,tools,
      boardHintRules,board:!!request.onBoardNotes,agentYield,agentFloor:this.agentFloor,
      floor:this.answersFloor,resume:resume && {turns:resume.turns,remaining:resume.remaining}};
    for (const op of commands) this[op]=(...args)=>{
      if (this.ready) {
        write(this.ws,{op,args});
        if (op.startsWith('playback') || op==='floorVerdict') this.sync();
      }
    };
  }
  replyOpen(){return !!this.active;}
  sync(){
    const r=this.request;
    const state=JSON.stringify({op:'state',position:r.spokenSoFar?.(),paused:!!r.pausedOnDevice?.(),
      waiting:!!r.awaitingFloorAnswer?.(),scripted:!!r.scriptedPlaying?.()});
    if (state!==this.state) {this.state=state; write(this.ws,JSON.parse(state));}
  }
  connect(){
    if (this.closed) return Promise.reject(Error('通话已结束'));
    return this.connection??=new Promise((resolve,reject)=>{
      const ws=this.ws=this.dial();
      const failure=()=>this.fail();
      this.reject=reject;
      this.timer=setTimeout(failure,18000);
      ws.on('error',failure).on('close',failure);
      const begin=()=>{if(!this.closed) write(ws,this.start);};
      if (ws.readyState===WebSocket.OPEN) begin();
      else ws.once('open',begin);
      ws.on('ping',()=>this.ping=Date.now());
      ws.on('message',(data,binary)=>{
        if (this.closed) return;
        try {
          if (binary) {
            if (!this.ready) throw Error();
            this.request.onAudio?.(...readAudio(data));
            return;
          }
          const {op,args,active,responseId}=JSON.parse(data);
          if (!events.has(op)||!Array.isArray(args)) throw Error();
          if (op==='onReady') {
            if (this.ready) throw Error();
            this.ready=true;
            clearTimeout(this.timer);
            this.ping=Date.now();
            this.timer=setInterval(()=>{
              if (Date.now()-this.ping>30000) return failure();
              try { this.sync(); } catch { failure(); }
            },100);
            resolve();
          } else if (!this.ready && op!=='onDiagnostic') throw Error();
          this.active=active===true;
          this.audioResponseId=responseId;
          if (op==='onToolCall') {
            // Only provider arguments, never hostStarted, actor, routing or policy hints.
            const {name,callId,args:input}=args[0];
            if (typeof callId!=='string' || !callId || callId.length>256) throw Error();
            if (this.seen.has(callId)) return;
            this.seen.add(callId);
            if (!this.names.has(name) || !input || typeof input!=='object' || Array.isArray(input)) {
              this.submitToolResult(callId,{error:'当前通话不可用的工具或参数'});
              return;
            }
            this.request.onToolCall({name,callId,args:input});
          } else {
            const result=this.request[op]?.(...args);
            if (op==='onFloorAnswer' && result===false && args[0]) this.floorVerdict('cut');
            if (op==='onInputSpeech'||op==='onFloorAnswer') this.sync();
          }
        } catch { failure(); }
      });
    });
  }
  sendAudio(pcm){if (this.ready) write(this.ws,Buffer.from(pcm));}
  fail(){
    if (this.closed) return;
    const active=this.ready;
    this.close();
    if (active) this.request.onError?.(Error('语音云连接已中断，请重新拨号'));
  }
  close(){
    if (this.closed) return;
    this.closed=true;
    this.ready=false;
    clearInterval(this.timer);
    this.reject?.(Error('语音云暂时不可用'));
    this.ws?.close();
  }
}

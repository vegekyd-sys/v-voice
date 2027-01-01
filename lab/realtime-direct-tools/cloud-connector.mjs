import {request as httpsRequest} from 'node:https';
import {readFileSync} from 'node:fs';
import {WebSocket} from 'ws';
import {commands,events,limit,readAudio,write,nexusModel,writerFrames} from './cloud-wire.mjs';
import {readOnly,statusProbe} from './conversation-tools.mjs';

function credentials(env) {
  // Cloud installations must never inherit an alternative inference route.
  const endpoints=[env.VOICE_BOARD_ENDPOINT,env.VOICE_GPT_LIVE_ROUTER_ENDPOINT,env.VOICE_JEV_ENDPOINT];
  if(env.OPENROUTER_API_KEY||env.VOICE_JEV_API_KEY||env.VOICE_CALL_CONTROL_API_KEY||
      endpoints.some(v=>v&&/(^|\.)openrouter\.ai\.?$/i.test(new URL(v).hostname)))
    throw Error('Voice Cloud does not use OpenRouter');
  const url = new URL(env.VOICE_CLOUD_URL);
  const token = env.VOICE_CLOUD_TOKEN;
  if (url.protocol!=='wss:' || url.pathname!=='/v1/ultra' || url.search || url.hash ||
      url.username || url.password || !/^[a-f0-9]{64}$/.test(token??'')) throw Error('Invalid Voice Cloud settings');
  const ca = env.VOICE_CLOUD_CA ? readFileSync(env.VOICE_CLOUD_CA) : undefined;
  return {url,options:{ca,servername:env.VOICE_CLOUD_SERVER_NAME || undefined,
    rejectUnauthorized:true,headers:{authorization:'Bearer '+token}}};
}

export function cloudConnection(env) {
  const {url,options}=credentials(env);
  return (probe=false,model='ultra')=>new WebSocket(probe ? new URL('/v1/probe',url)
    :model==='ultra'?url:new URL('/v1/call/'+encodeURIComponent(model),url),{
    ...options,handshakeTimeout:6000,
    maxPayload:limit, perMessageDeflate:false, followRedirects:false
  });
}

export function siteRequest(env) {
  const {url,options}=credentials(env);
  const endpoint=new URL(url);
  endpoint.protocol='https:';
  return (path,data,signal)=>new Promise((resolve,reject)=>{
    const writer=path==='/v1/board'||path==='/v1/summary';
    if(!writer&&!['/v1/catalog','/v1/images','/v1/deepseek-images'].includes(path))throw Error('Unknown API');
    const timeout=path==='/v1/summary'?46000:writer?22000:data?9000:4000;
    const req=httpsRequest(new URL(path,endpoint),{...options,method:data?'POST':'GET',
      headers:{...options.headers,'content-type':'application/json'},
      signal:AbortSignal.any([AbortSignal.timeout(timeout),...(signal?[signal]:[])])},res=>{
      if(writer&&res.statusCode===200)return resolve({status:200,stream:res});
      const pieces=[];
      let length=0;
      res.on('error',reject);
      res.on('data',b=>{if((length+=b.length)>limit)res.destroy(Error('Cloud response too large'));else pieces.push(b);});
      res.on('end',()=>{
        try{resolve({status:res.statusCode,data:JSON.parse(Buffer.concat(pieces))});}
        catch{reject(Error('Cloud response invalid'));}
      });
    });
    req.on('error',reject);
    req.end(data?JSON.stringify(data):undefined);
  });
}

// Keep local logins on the site's own Gateway. The catalog receives a boolean
// only. A temporarily missing login can recover without restarting the phone.
export async function localSubscription(account,now=Date.now){
  if(!account)return null;
  let ready=false,checked,loading;
  const refresh=()=>loading??=Promise.resolve().then(()=>account.resolveAuth())
    .then(()=>{ready=true;},()=>{ready=false;})
    .finally(()=>{checked=now();loading=null;});
  await refresh();
  return {...account,available(){
    if(now()-checked>=60000)void refresh();
    return ready;
  }};
}

export async function hostedVoice(env){
  const request=siteRequest(env),voice=cloudUltra(env);
  let catalog,loading,last=0;
  const refresh=async()=>{
    try{
      const {status,data}=await request('/v1/catalog');
      if(status!==200||!Array.isArray(data.models))throw Error('未开通语音服务');
      // An older, unverified Ultra service must not silently receive calls.
      if(data.ultraModel!==nexusModel)data.models=data.models.filter(id=>id!=='ultra');
      catalog=data;
    }catch{catalog=null;}
    last=Date.now();
  };
  await refresh();
  const update=()=>{
    if(Date.now()-last>5000&&!loading)loading=refresh().finally(()=>{loading=null;});
    return loading;
  };
  const supports=id=>{update();return Boolean(catalog?.enabled&&catalog.models.includes(id));};
  async function* generate(kind,input,signal){
    await update();
    if(!supports(kind)||!catalog.funded)throw Error('Cloud writer unavailable');
    const {status,stream}=await request('/v1/'+kind,input,signal);
    if(status!==200)throw Error(kind+'-http-'+status);
    yield* writerFrames(stream);
  }
  return {...voice,
    model:nexusModel,
    refresh:update,
    supports,
    boardWriter(settings){
      const cap=Number(settings.VOICE_BOARD_MAX_TOKENS);
      return settings.VOICE_BOARD!=='1'?null:async function* ({messages,signal}){
        for await(const {text} of generate('board',{messages,...(cap>0?{maxTokens:cap}:{})},signal))
          if(text)yield text;
      };
    },
    async summarize(input,signal){
      let content='',finish;
      for await(const part of generate('summary',input,signal)){
        if(part.done)finish=part.finish;
        else content+=part.text;
      }
      return {choices:[{message:{content},finish_reason:finish}]};
    },
    async check(id){
      await update();
      if(!catalog)throw Error('暂时无法连接语音服务，请检查站点配置');
      if(!catalog.enabled)throw Error('语音服务已暂停，请联系管理员');
      if(!catalog.funded)throw Error('语音积分不足，请联系管理员充值');
      if(!catalog.models.includes(id))throw Error('该模型未开通，请刷新后重选');
    },
    async searchImages(query,signal){
      await update();
      const service=supports('deepseek-images')?'deepseek-images':'images';
      if(!supports(service)||!catalog.funded)throw Error('Cloud search unavailable');
      const {status,data}=await request('/v1/'+service,{query},signal);
      return {status,ok:status===200,headers:new Headers({'x-ratelimit-limit':String(data.perSecond??1)}),json:async()=>data};
    },
  };
}

export function cloudUltra(env) {
  const dial=cloudConnection(env);
  return {agentFloor:true,agentYield:true,
    // Run TLS alongside the admitted site's context read and browser handshake.
    // Send no instructions and start no provider before the browser actually joins.
    preconnect(model='ultra'){
      let ws=dial(false,model);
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
    bridge:(request,options)=>new CloudBridge(request,options,()=>options.warm?.take()??dial(false,options.modelId))};
}

export class CloudBridge {
  constructor(request,{speaker,agentFloor,resume,modelId='ultra',voice},dial) {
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
      ...(modelId==='ultra'?{}:{voice,nativeDuplex:request.nativeDuplex,yieldToModel:request.yieldToModel,
        greetingText:request.greetingText,contextFree:request.withoutContext?.(instructions)}),
      boardHintRules,board:!!request.onBoardNotes,agentYield,agentFloor:this.agentFloor,
      floorSync:modelId==='ultra'&&this.agentFloor&&agentYield===true,
      floor:this.answersFloor,resume:modelId==='ultra' && resume && {turns:resume.turns,remaining:resume.remaining}};
    this.sequence=0;
    if(['seedrealtime','seeduplex'].includes(modelId))this.sendTypedSpeech=text=>this.action('typed',text);
    if(['seedrealtime','gemini-4-live'].includes(modelId)){
      this.setProactive=on=>this.action('setProactive',on);
      this.sendImage=(jpeg,{still=false,hold=false}={})=>this.ready&&Buffer.isBuffer(jpeg)&&
        jpeg.length<limit*0.74&&write(this.ws,{op:'picture',jpeg:jpeg.toString('base64'),still,hold});
      this.holdFrame=jpeg=>this.sendImage(jpeg,{hold:true});
    }
    for (const op of commands) this[op]=(...args)=>{
      if (this.ready) {
        // JSON turns an omitted options argument into null inside an array.
        // Keep provider defaults (e.g. SeedDuplex lessons) and preserve
        // positional arguments and explicit nulls.
        while (args.length && args.at(-1)===undefined) args.pop();
        write(this.ws,{op,args});
        if (op.startsWith('playback') || op==='floorVerdict') this.sync();
      }
    };
  }
  action(op,value){
    if(!this.ready||this.pending)return Promise.reject(Error('上一条请求尚未完成'));
    return new Promise((resolve,reject)=>{
      const id=++this.sequence;
      const timer=setTimeout(()=>this.pending?.finish(false,true),20000);
      this.pending={id,finish:(result,error)=>{
        clearTimeout(timer);
        this.pending=null;
        if(error)reject(Error('语音操作未完成'));else resolve(result);
      }};
      if(!write(this.ws,{op,id,value}))this.pending.finish(false,true);
    });
  }
  replyOpen(){return !!this.active;}
  // Optional and independent of typed speech, tool actions and audio. A v1
  // server that did not advertise this extension never sees a new operation.
  reaction(context,slots){
    if(!this.ready||!this.supportsReactions||this.visual||this.ws.bufferedAmount>65536)return Promise.resolve(null);
    return new Promise(resolve=>{
      const id=++this.sequence;
      const finish=value=>{clearTimeout(timer);this.visual=null;resolve(value);};
      const timer=setTimeout(()=>finish(null),3000);
      this.visual={id,finish};
      try{if(!write(this.ws,{op:'reaction',id,context,slots}))finish(null);}catch{finish(null);}
    });
  }
  sync(){
    const r=this.request;
    const position=r.spokenSoFar?.();
    const id=this.start.floorSync&&(position?.responseId||this.audioResponseId);
    // Relay the actual playback queue's hold, scoped to the same reply. A
    // released promise wakes the engine without waiting for the next cursor.
    const wait=id&&r.synthesisWait?.(id);
    if(wait&&wait!==this.queueWait){
      this.queueWait=wait;
      const wake=()=>{if(this.ready&&wait===this.queueWait){this.queueWait=null;this.sync();}};
      wait.then(wake,wake);
    }
    const state=JSON.stringify({op:'state',position,paused:!!r.pausedOnDevice?.(),
      ...(this.start.floorSync&&{preview:id&&r.previewHeld?.(id)?id:null,backlog:wait?id:null}),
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
      ws.on('error',failure).on('close',code=>this.fail(code));
      const begin=()=>{if(!this.closed) write(ws,this.start);};
      if (ws.readyState===WebSocket.OPEN) begin();
      else ws.once('open',begin);
      ws.on('ping',()=>this.ping=Date.now());
      ws.on('message',(data,binary)=>{
        if (this.closed) return;
        try {
          if (binary) {
            if (!this.ready) throw Error();
            const [pcm,meta]=readAudio(data);
            this.request.onAudio?.(pcm,meta);
            if(this.start.floorSync&&this.request.pausedOnDevice?.()&&meta?.responseId){
              this.audioResponseId=meta.responseId;
              this.sync();
            }
            return;
          }
          const {op,args,active,responseId,id,value,error,reactions}=JSON.parse(data);
          if(op==='reactionResult'){
            if(this.visual&&this.visual.id===id)this.visual.finish(value);
            return;
          }
          if(op==='result'){
            if(this.pending?.id===id)this.pending.finish(value===true,error);
            return;
          }
          if (!events.has(op)||!Array.isArray(args)) throw Error();
          if (op==='onReady') {
            if (this.ready) throw Error();
            this.supportsReactions=reactions===1;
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
            // Optional trailing arguments become null when JSON encodes an array.
            if(op==='onTranscript'&&args[4]===null)args[4]=undefined;
            const result=this.request[op]?.(...args);
            if (op==='onFloorAnswer' && result===false && args[0]) this.floorVerdict('cut');
            if (op==='onInputSpeech'||op==='onFloorAnswer') this.sync();
          }
        } catch { failure(); }
      });
    });
  }
  sendAudio(pcm){if (this.ready) write(this.ws,Buffer.from(pcm));}
  fail(code){
    if (this.closed) return;
    const active=this.ready;
    this.close();
    if (active) this.request.onError?.(Error(code===4002?'语音积分已用完，请联系管理员充值':code===4003?'站点已停用或密钥已更新':'语音云连接已中断，请重新拨号'));
  }
  close(){
    if (this.closed) return;
    this.closed=true;
    this.visual?.finish(null);
    this.pending?.finish(false,true);
    this.ready=false;
    clearInterval(this.timer);
    this.reject?.(Error('语音云暂时不可用'));
    this.ws?.close();
  }
}

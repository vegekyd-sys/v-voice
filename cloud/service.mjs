import {createServer} from 'node:https';
import {identify,siteApi,permitted} from './http.mjs';
import {WebSocketServer} from 'ws';
import {UltraVoiceBridge} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {readOnly,statusProbe} from '../lab/realtime-direct-tools/conversation-tools.mjs';
import {createPlaybackText} from '../lab/realtime-direct-tools/playback-echo.mjs';
import {commands,events,limit,audioFrame,write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {metered} from './ledger.mjs';
import {grokTextMeter} from './api-prices.mjs';
import {isCall} from './catalog.mjs';
import {reactionChannel} from './reactions.mjs';

export function voiceService({tls,accounts,providers,ledger,run}) {
  for(const [sha256,account] of accounts??[])ledger.bootstrap({...account,sha256});
  const api=siteApi(ledger,providers);
  const server=run?run.createServer(api):createServer(tls,api);
  const sockets=new WebSocketServer({noServer:true,maxPayload:limit,perMessageDeflate:false});
  const active=new Map();
  server.on('upgrade',(req,socket,head)=>{
    if(run?.validation?.(req,socket,head))return;
    const account=identify(ledger,req);
    const probe=req.url==='/v1/probe';
    const model=req.url==='/v1/ultra'?'ultra':/^\/v1\/call\/([a-z0-9-]+)$/.exec(req.url)?.[1];
    if(!account?.enabled||(!probe&&(!isCall(model)||!permitted(account,providers).includes(model))))return socket.destroy();
    const {tenant,concurrency}=account;
    if(!probe&&run?.join({tenant,model,req,socket,head,sockets}))return;
    if(!probe&&((active.get(tenant)??0)>=concurrency||ledger.available(tenant)<=0))return socket.destroy();
    sockets.handleUpgrade(req,socket,head,raw=>{
      raw.on('error',()=>raw.terminate());
      const ws=run&&!probe?run.wrap(raw,tenant,model):raw;
      if (probe) {
        // Same authenticated PCM framing, no model, tool dispatch or ledger entry.
        const stop=setTimeout(()=>ws.terminate(),30000);
        ws.once('close',()=>clearTimeout(stop));
        ws.on('message',(pcm,binary)=>{
          if (!binary||pcm.length!==960) return ws.terminate();
          write(ws,audioFrame(pcm,{responseId:'probe'}));
        });
        return;
      }
      // ws writes in a burst may coalesce into a 16 KiB TLS record. Keep
      // records small too, so the first PCM message can actually be read
      // before the rest of a cold TCP window arrives.
      socket.setMaxSendFragment?.(2048);
      active.set(tenant,(active.get(tenant)??0)+1);
      let bridge,call,mark,textItems,reactions,alive=true,started=false,inputRate,outcome;
      let pendingAction=false,opening=false,closing=false;
      const stop=(status,code=1011)=>{
        if(closing)return;
        if(!outcome)outcome=status;
        if(ws.readyState===1)ws.close(code,status);
      };
      const progress=setInterval(()=>{
        try{
          const current=identify(ledger,req);
          if(!current?.enabled)return stop('revoked',4003);
          if(call&&!call.checkpoint())return stop('balance',4002);
          if(run && model==='ultra' && started && !closing && ws.readyState===1) providers.ultraMaintain?.();
        }catch{stop('accounting');}
      },1000);
      const heartbeat=setInterval(()=>{
        if (!alive) return ws.terminate();
        alive=false;
        ws.ping();
      },10000);
      ws.on('pong',()=>alive=true);
      const setup=setTimeout(()=>ws.terminate(),15000);
      ws.once('close',code=>{
        // Ultra calls onClose synchronously during teardown. Only a
        // provider close that preceded this event can change its outcome.
        closing=true;
        clearInterval(progress);
        clearTimeout(setup);
        clearInterval(heartbeat);
        reactions?.close();
        state.backlog?.resolve();
        try{bridge?.close();}catch{outcome??='provider-error';}
        active.set(tenant,active.get(tenant)-1);
        try {call?.settle(outcome??(!started?'setup-failed':code===1006?'interrupted':'complete'));} catch {console.error('Voice trial settlement failed',call?.id);}
      });
      const state={};
      const send=(op,args)=>write(ws,{op,args,active:bridge?.replyOpen?.(),responseId:bridge?.audioResponseId,
        ...(op==='onReady'&&reactions?{reactions:1}:{})});
      async function start(m) {
        if (run && model==='ultra' && providers.ultraReady) {
          await providers.ultraReady();
          if(closing || ws.readyState!==1)return;
        }
        // Warmup may straddle a key rotation, repricing or concurrency change.
        const current=identify(ledger,req);
        if (!current || current.tenant!==tenant || !permitted(current,providers).includes(model) ||
            active.get(tenant)>current.concurrency ||
            m.version!==1 || (model==='ultra' && !Object.values(SEEDUPLEX_VOICES).includes(m.speaker)) ||
            ![16000,24000].includes(m.inputSampleRate) || typeof m.instructions!=='string' ||
            !Array.isArray(m.tools) || m.tools.length>256) throw Error('Invalid call');
        const tools=m.tools.map(({name,description,parameters,type,read,probe})=>
          ({name,description,parameters,type,[readOnly]:read===true,[statusProbe]:probe===true}));
        const echo=createPlaybackText();
        inputRate=m.inputSampleRate;
        const request={
          instructions:m.instructions,inputSampleRate:m.inputSampleRate,tools,wordless:m.wordless,
          boardHintRules:m.boardHintRules,agentYield:m.agentYield===true,
          streamingPreviews:Boolean(run && model==='ultra' && m.floorSync===true),
          meterDelivery:model==='ultra',
          pausedOnDevice:()=>state.paused,spokenSoFar:()=>state.position,scriptedPlaying:()=>state.scripted,
          awaitingFloorAnswer:()=>state.waiting,isPlaybackEcho:(text,opts)=>echo.echo(text,opts),
          ...(m.floorSync===true&&{
            previewHeld:id=>Boolean(id&&state.preview===id),
            synthesisWait:id=>id&&state.backlog?.id===id?state.backlog.promise:undefined,
          }),
          onAudio(pcm,meta){
            if(ws.readyState!==1||!pcm.length)return;
            call.usage.outputBytes+=pcm.length;
            // Compare durations on the same reply, without syncing machine clocks.
            const first=mark===undefined ? meta : {...meta,engineMs:performance.now()-mark,blockBytes:pcm.length};
            mark=undefined;
            // A large first TTS block can take multiple TCP windows. ws only
            // delivers complete messages. Expose the first 40 ms immediately.
            const chunk=1920;
            for(let at=0;at<pcm.length;at+=chunk) {
              if(!write(ws,audioFrame(pcm.subarray(at,at+chunk),at===0?first:meta)))break;
            }
          },
          onClose:()=>stop('disconnected'),onError:()=>stop('provider-error'),
          onProtocolEvent:event=>{
            // Never forward a provider object (session handles, full prompts or raw audio).
            if(started&&['response.created','response.output_text.delta','response.output_audio.started'].includes(event.type))
              send('onProtocolEvent',[{type:event.type,response_id:event.response_id??event.response?.id}]);
          }
        };
        for (const op of events) {
          if (op==='onBoardNotes'&&!m.board || op==='onFloorAnswer'&&!m.floor) continue;
          if (op==='finalYield'&&m.floorSync!==true) continue;
          if(op==='onProtocolEvent')continue;
          request[op]=(...args)=>{
            if(!started&&op!=='onReady'&&op!=='onDiagnostic')return;
            if (op==='onTranscript'&&args[0]==='assistant') {
              const [,text,final,source,metadata]=args;
              echo.observe(text,{final,source,responseId:metadata?.responseId});
            }
            if (op==='onReady') {started=true;call.connected();clearTimeout(setup);}
            send(op,args);
            if (op==='onFloorRevision') return state.waiting;
            if (op==='previewYield'||op==='resumePlaying') return state.position?.responseId===args[0];
            // The owning session answers asynchronously with floorVerdict.
          };
        }
        call=ledger.open(tenant,current.rates,model,current.revision,model==='ultra'?providers.ultraModel:model,undefined,current.tariff);
        if(permitted(current,providers).includes('reactions'))reactions=reactionChannel({
          call,provider:providers.reactions,send:frame=>write(ws,frame),
          enabled:()=>{const a=identify(ledger,req);return !!a?.enabled&&a.tenant===tenant&&permitted(a,providers).includes('reactions');}
        });
        if(model==='grok')textItems=grokTextMeter(call.usage);
        bridge=model!=='ultra'?providers.native[model](request,m,call.usage)
          :new UltraVoiceBridge(request,{...metered(providers,call.usage),speaker:m.speaker,
          agentFloor:m.agentFloor===true,resume:m.resume});
        if(run&&m.continuation)run.restore(bridge,model,m.continuation);
        await bridge.connect();
        if(!started&&ws.readyState===1)request.onReady();
      }
      ws.on('message',(data,binary)=>{
        if(ws.readyState!==1)return;
        try {
          if (binary) {
            if (!started || !data.length || data.length>48000 || data.length%2) throw Error();
            call.usage.inputTicks+=data.length*24000/inputRate;
            bridge.sendAudio(data);
            return;
          }
          const m=JSON.parse(data);
          if (!opening && m.op==='open') {opening=true;void start(m).catch(()=>stop('setup-failed'));return;}
          if (!started) throw Error();
          if(run&&m.op==='run.checkpoint'){
            run.checkpoint(ws,model,bridge,state,pendingAction);
            return;
          }
          if(m.op==='reaction'){void reactions?.receive(m);return;}
          if (m.op==='benchmark.speechEnd') {mark=performance.now();return;}
          if(m.op==='picture'){
            if(!['seedrealtime','gemini-4-live'].includes(model)||typeof m.jpeg!=='string')throw Error();
            const jpeg=Buffer.from(m.jpeg,'base64');
            if(jpeg.length<4||jpeg[0]!==255||jpeg[1]!==216)throw Error();
            call.usage.frames++;
            if(m.hold)call.usage.heldFrames=(call.usage.heldFrames??0)+1;
            if(m.hold)bridge.holdFrame(jpeg);else bridge.sendImage(jpeg,{still:m.still===true});
            return;
          }
          if(m.op==='typed'||m.op==='setProactive'){
            if(pendingAction||!Number.isSafeInteger(m.id)||typeof bridge[m.op]!=='function'||
              (m.op==='typed'?(typeof m.value!=='string'||!m.value||m.value.length>4000):typeof m.value!=='boolean'))throw Error();
            pendingAction=true;
            Promise.resolve(bridge[m.op](m.value))
              .then(result=>write(ws,{op:'result',id:m.id,value:result===true}))
              .catch(()=>write(ws,{op:'result',id:m.id,error:true}))
              .finally(()=>pendingAction=false);
            return;
          }
          if (m.op==='state') {
            const {paused,position,scripted,waiting}=m;
            Object.assign(state,{paused,position,scripted,waiting});
            state.preview=paused&&typeof m.preview==='string'?m.preview:null;
            const id=paused&&typeof m.backlog==='string'?m.backlog:null;
            if(state.backlog?.id!==id){
              state.backlog?.resolve();
              state.backlog=id?{id,...Promise.withResolvers()}:null;
            }
          } else {
            if (!commands.has(m.op)||!Array.isArray(m.args)||m.args.length>4) throw Error();
            if(typeof bridge[m.op]==='function'){
              Promise.resolve(bridge[m.op](...m.args)).catch(()=>stop('command-error'));
              textItems?.(m);
            }
          }
        } catch {ws.terminate();}
      });
    });
  });
  return server;
}

import {createServer} from 'node:https';
import {createHash} from 'node:crypto';
import {WebSocketServer} from 'ws';
import {UltraVoiceBridge} from '../lab/realtime-direct-tools/ultra-voice-provider.mjs';
import {SEEDUPLEX_VOICES} from '../lab/seeduplex-realtime-provider.mjs';
import {readOnly,statusProbe} from '../lab/realtime-direct-tools/conversation-tools.mjs';
import {createPlaybackText} from '../lab/realtime-direct-tools/playback-echo.mjs';
import {commands,events,limit,audioFrame,write} from '../lab/realtime-direct-tools/cloud-wire.mjs';
import {metered} from './ledger.mjs';

export function voiceService({tls,accounts,providers,ledger}) {
  const server=createServer(tls,(_,res)=>res.writeHead(404).end());
  const sockets=new WebSocketServer({noServer:true,maxPayload:limit,perMessageDeflate:false});
  const active=new Set();
  server.on('upgrade',(req,socket,head)=>{
    const key=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1];
    const account=key&&accounts.get(createHash('sha256').update(key).digest('hex'));
    const probe=req.url==='/v1/probe';
    if (!account || req.headers.origin || (!probe && req.url!=='/v1/ultra')) return socket.destroy();
    const {tenant,rates}=account;
    if (!probe && (active.has(tenant)||ledger.balance(tenant)<=0)) return socket.destroy();
    sockets.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate());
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
      socket.setMaxSendFragment(2048);
      active.add(tenant);
      let bridge,call,mark,alive=true,started=false;
      const heartbeat=setInterval(()=>{
        if (!alive) return ws.terminate();
        alive=false;
        ws.ping();
      },10000);
      ws.on('pong',()=>alive=true);
      const setup=setTimeout(()=>ws.terminate(),15000);
      ws.once('close',()=>{
        clearTimeout(setup);
        clearInterval(heartbeat);
        bridge?.close();
        active.delete(tenant);
        try {call?.settle();} catch {console.error('Voice trial settlement failed',call?.id);}
      });
      const state={};
      const send=(op,args)=>write(ws,{op,args,active:bridge?.replyOpen(),responseId:bridge?.audioResponseId});
      async function start(m) {
        if (m.version!==1 || !Object.values(SEEDUPLEX_VOICES).includes(m.speaker) ||
            ![16000,24000].includes(m.inputSampleRate) || typeof m.instructions!=='string' ||
            !Array.isArray(m.tools) || m.tools.length>256) throw Error('Invalid call');
        const tools=m.tools.map(({name,description,parameters,type,read,probe})=>
          ({name,description,parameters,type,[readOnly]:read===true,[statusProbe]:probe===true}));
        const echo=createPlaybackText();
        const request={
          instructions:m.instructions,inputSampleRate:m.inputSampleRate,tools,wordless:m.wordless,
          boardHintRules:m.boardHintRules,agentYield:m.agentYield===true,
          pausedOnDevice:()=>state.paused,spokenSoFar:()=>state.position,scriptedPlaying:()=>state.scripted,
          awaitingFloorAnswer:()=>state.waiting,isPlaybackEcho:(text,opts)=>echo.echo(text,opts),
          onAudio(pcm,meta){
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
          onClose:()=>ws.close(),onError:()=>ws.close(1011)
        };
        for (const op of events) {
          if (op==='onBoardNotes'&&!m.board || op==='onFloorAnswer'&&!m.floor) continue;
          request[op]=(...args)=>{
            if (op==='onTranscript'&&args[0]==='assistant') {
              const [,text,final,source,metadata]=args;
              echo.observe(text,{final,source,responseId:metadata?.responseId});
            }
            if (op==='onReady') {started=true;clearTimeout(setup);}
            send(op,args);
            if (op==='onFloorRevision') return state.waiting;
            if (op==='previewYield'||op==='resumePlaying') return state.position?.responseId===args[0];
            // The owning session answers asynchronously with floorVerdict.
          };
        }
        call=ledger.open(tenant,rates);
        bridge=new UltraVoiceBridge(request,{...metered(providers,call.usage),speaker:m.speaker,
          agentFloor:m.agentFloor===true,resume:m.resume});
        await bridge.connect();
      }
      ws.on('message',(data,binary)=>{
        try {
          if (binary) {
            if (!started || !data.length || data.length>48000 || data.length%2) throw Error();
            bridge.sendAudio(data);
            return;
          }
          const m=JSON.parse(data);
          if (!bridge && m.op==='open') {void start(m).catch(()=>ws.terminate());return;}
          if (!started) throw Error();
          if (m.op==='benchmark.speechEnd') {mark=performance.now();return;}
          if (m.op==='state') {
            const {paused,position,scripted,waiting}=m;
            Object.assign(state,{paused,position,scripted,waiting});
          } else {
            if (!commands.has(m.op)||!Array.isArray(m.args)||m.args.length>4) throw Error();
            bridge[m.op](...m.args);
          }
        } catch {ws.terminate();}
      });
    });
  });
  return server;
}

// Reuse the product's actual adapters. No customer-supplied URLs, auth,
// upstream session IDs or WebSocket headers may enter provider options.
import {WebSocket} from 'ws';
import {SeeduplexRealtimeVoiceBridge,SEED_REALTIME_PROFILE,SEEDUPLEX_VOICES,seeduplexVoice} from '../lab/seeduplex-realtime-provider.mjs';
import {seedRealtimeVoice} from '../lab/realtime-direct-tools/seedrealtime-provider.mjs';
import {GeminiLiveBridge,GEMINI_LIVE_MODEL} from '../lab/realtime-direct-tools/gemini-live-provider.mjs';
import {GrokVoiceBridge} from '../lab/realtime-direct-tools/grok-provider.mjs';
import {createTypedSpeech,spokenPart,callerSpeaker} from '../lab/realtime-direct-tools/typed-speech.mjs';

export function nativeProviders(env,createWebSocket=async(url,options)=>new WebSocket(url,options)) {
  const seed=env.VOLCENGINE_REALTIME_API_KEY;
  const synthesize=createTypedSpeech({apiKey:seed});
  const duplex=(id,request,m,usage)=>{
    const video=id==='seedrealtime';
    const voice=video?seedRealtimeVoice(m.voice):seeduplexVoice(m.voice);
    const profile=video?{...SEED_REALTIME_PROFILE,speaker:voice}:null;
    const bridge=new SeeduplexRealtimeVoiceBridge({...request,
      providerConfig:{apiKey:seed,voice:video?'xiaohe':voice,model:profile?.model??'1.2.6.1'},
      language:'zh-CN',greetingText:m.greetingText||'你好，我在听。',
      nativeDuplex:m.nativeDuplex===true,forcedTurnEnd:video,noiseGate:true,yieldToModel:m.yieldToModel===true,
      ...(typeof m.contextFree==='string'?{withoutContext:()=>m.contextFree}:{}),
    },{createWebSocket,profile});
    bridge.typed=async text=>{
      const part=spokenPart(text).text;
      const audio=synthesize(part,{speaker:callerSpeaker(SEEDUPLEX_VOICES[voice])}).then(pcm=>{
        usage.ttsChars+=Array.from(part).length;
        usage.inputTicks+=pcm.length*1.5;
        return pcm;
      });
      audio.catch(()=>usage.ttsFailed++);
      return bridge.sendTypedSpeech(text,audio);
    };
    return bridge;
  };
  return {
    ...(seed?{
      seeduplex:(...args)=>duplex('seeduplex',...args),
      seedrealtime:(...args)=>duplex('seedrealtime',...args),
    }:{}),
    ...(env.GOOGLE_API_KEY?{[GEMINI_LIVE_MODEL]:(request,m)=>new GeminiLiveBridge(request,{
      createWebSocket,apiKey:env.GOOGLE_API_KEY,voice:m.voice,
    })}:{}),
    ...(env.XAI_API_KEY?{grok:(request,m)=>new GrokVoiceBridge(request,{
      createWebSocket,apiKey:env.XAI_API_KEY,voice:m.voice,
    })}:{}),
  };
}

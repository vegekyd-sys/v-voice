// The H5 acceptance scripts also run against older, unmodified release
// copies. Only load the optional adapters when explicitly requested.
import {VolcAsrStream} from '../../lab/volc-speaker/volc-asr.mjs';
import {createUltraSpeech} from '../../lab/realtime-direct-tools/ultra-voice-provider.mjs';

// Live calls propagate the ASR's device capability to the reservation.
// Do not spread the adapter itself: doing so could bypass replay metering.
export function probeOptions(adapter) {
  return adapter?.pairedVoiceProbe===true ? {pairedVoiceProbe:true} : {};
}

// H5 includes its entry selection in the query. Only inspect the
// endpoint, not the query or the identity fields of the response.
export function sessionResponse(response,origin) {
  if (response.status()!==200) return false;
  const url=new URL(response.url());
  return url.origin===origin && url.pathname==='/api/session';
}

export function verifyProbe(probe,server,device) {
  const expected=probe?.pairedVoiceProbe===true && server?.localSpeechYield==='pause';
  if (!server || expected!==(server.pairedVoiceProbe===true) || expected!==device)
    throw Error('Unexpected browser voice probe policy');
  return expected;
}

export async function replayVoices(env) {
  const speak=createUltraSpeech({apiKey:env.VOLCENGINE_REALTIME_API_KEY??env.DOUBAO_SPEECH_API_KEY,
    multilingual:env.VOICE_ULTRA_SEED_MULTILINGUAL==='1'});
  const asrModel=env.VOICE_ULTRA_ASR || 'volc';
  const ttsModel=env.VOICE_ULTRA_TTS || 'default';
  let createAsr, speech3, selected;
  if (asrModel==='volc') {
    if (env.VOLCENGINE_ASR_API_KEY) createAsr=options=>new VolcAsrStream({...options,apiKey:env.VOLCENGINE_ASR_API_KEY});
  } else {
    const {ultraAsrFromEnv}=await import('../../lab/realtime-direct-tools/qwen-asr.mjs');
    selected=await ultraAsrFromEnv(env);
    createAsr=selected?.createAsr;
  }
  if (ttsModel==='doubao-seed-tts-3.0') {
    const {createSeed3Speech}=await import('../../lab/realtime-direct-tools/seed3-speech.mjs');
    speech3=createSeed3Speech({apiKey:env.VOLCENGINE_TTS_API_KEY||env.VOLCENGINE_REALTIME_API_KEY,transport:'ws',retryHttp:true,...(selected?.timing?{openingRetryMs:3000,...(env.VOICE_ULTRA_TTS_SETUP==='shared'?{openingSetupMs:600,shareStandby:true}:{})}:{})});
  }
  if (!createAsr || !speak || (ttsModel!=='default' && !speech3))
    throw Error('Missing test configuration for the selected voice providers');
  const models={asrModel,ttsModel};
  // Keep the selected route separate from evidence of actual fallback.
  const counts={qwenStarted:0, seed3:0, seed3Http:0, legacy:0};
  const diagnostic=e=>{
    if (e.stage==='ultra-asr-seed-context' && ['sent','applied','disabled'].includes(e.kind)) {
      const check=counts.asrContext??={};
      check[e.kind]=(check[e.kind]??0)+1;
    }
    if(e.stage==='ultra-asr-qwen' && e.kind==='started')counts.qwenStarted++;
    if(e.stage==='ultra-asr-qwen' && e.kind==='renewed')counts.qwenRenewed=(counts.qwenRenewed??0)+1;
    if(e.stage==='ultra-asr-qwen' && e.kind==='renewal-failed')counts.qwenRenewFailed=(counts.qwenRenewFailed??0)+1;
    if(e.stage==='ultra-asr-qwen' && e.kind==='drain-failed')counts.qwenDrainFailed=(counts.qwenDrainFailed??0)+1;
    if(e.stage==='ultra-tts-seed3'){
      counts.seed3++;
      if(e.transport==='http')counts.seed3Http++;
    }
    if(e.stage==='ultra-tts-legacy')counts.legacy++;
  };
  if (asrModel==='seed-asr-realtime-2.5-261225') {
    // This route has timed words on its primary stream. The deployment may
    // retain the independent Qwen witness setting for a rollback.
    if (!selected?.timing || env.VOICE_TEST_WORD_TIMING==='volc')
      throw Error('Seed replay requires native word timing');
  } else if (env.VOICE_ULTRA_WORD_TIMING==='volc') {
    if (!selected?.timing || env.VOICE_TEST_WORD_TIMING==='volc')
      throw Error('Timing replay must use exactly one live adapter');
    const build=createAsr;
    createAsr=options=>{
      const stream=build(options);
      if (!stream.timingStats) throw Error('Timing replay needs a microphone clock');
      counts.timing=stream.timingStats;
      return stream;
    };
  } else if (env.VOICE_TEST_WORD_TIMING==='volc') {
    if (asrModel!=='qwen3.8-livetranslate-flash-realtime'||!env.VOLCENGINE_ASR_API_KEY)
      throw Error('Timing experiment requires both providers');
    const {withTiming}=await import('./ultra-timing82.mjs');
    const primary=createAsr;
    const secondary=opts=>new VolcAsrStream({...opts,apiKey:env.VOLCENGINE_ASR_API_KEY});
    counts.timing={};
    createAsr=options=>withTiming({primary,secondary,options,stats:counts.timing});
  }
  return {speak,speech3,createAsr,models,counts,diagnostic,probe:probeOptions(selected)};
}

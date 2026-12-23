// The H5 acceptance scripts also run against older, unmodified release
// copies. Only load the optional adapters when explicitly requested.
import {VolcAsrStream} from '../../lab/volc-speaker/volc-asr.mjs';
import {createUltraSpeech} from '../../lab/realtime-direct-tools/ultra-voice-provider.mjs';

export async function replayVoices(env) {
  const speak=createUltraSpeech({apiKey:env.VOLCENGINE_REALTIME_API_KEY??env.DOUBAO_SPEECH_API_KEY});
  const asrModel=env.VOICE_ULTRA_ASR || 'volc';
  const ttsModel=env.VOICE_ULTRA_TTS || 'default';
  let createAsr, speech3;
  if (asrModel==='volc') {
    if (env.VOLCENGINE_ASR_API_KEY) createAsr=options=>new VolcAsrStream({...options,apiKey:env.VOLCENGINE_ASR_API_KEY});
  } else {
    const {ultraAsrFromEnv}=await import('../../lab/realtime-direct-tools/qwen-asr.mjs');
    createAsr=(await ultraAsrFromEnv(env))?.createAsr;
  }
  if (ttsModel==='doubao-seed-tts-3.0') {
    const {createSeed3Speech}=await import('../../lab/realtime-direct-tools/seed3-speech.mjs');
    speech3=createSeed3Speech({apiKey:env.VOLCENGINE_TTS_API_KEY||env.VOLCENGINE_REALTIME_API_KEY,transport:'ws',retryHttp:true});
  }
  if (!createAsr || !speak || (ttsModel!=='default' && !speech3))
    throw Error('Missing test configuration for the selected voice providers');
  const models={asrModel,ttsModel};
  // Keep the selected route separate from evidence of actual fallback.
  const counts={qwenStarted:0, seed3:0, seed3Http:0, legacy:0};
  const diagnostic=e=>{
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
  return {speak,speech3,createAsr,models,counts,diagnostic};
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {probeOptions,verifyProbe,sessionResponse,replayVoices} from './ultra-h5-voices.mjs';

test('Seed replays with native timed words even when the Qwen witness is configured for rollback',async()=>{
  const env={VOICE_ULTRA_ASR:'seed-asr-realtime-2.5-261225',VOICE_ULTRA_WORD_TIMING:'volc',
    VOLCENGINE_REALTIME_API_KEY:'fixture',VOLCENGINE_ASR_API_KEY:'fixture',
    VOICE_ULTRA_CONTEXTUAL_LISTENING:'1',VOICE_ULTRA_GUARD_ENROLLMENT:'1',VOICE_ULTRA_PRESERVE_MIX:'1'};
  const voices=await replayVoices(env);
  const stream=voices.createAsr({speechEvidence:{},speakerInfo:true});
  assert.equal(stream.model,env.VOICE_ULTRA_ASR);
  assert.equal(voices.probe.pairedVoiceProbe,true);
  assert.equal(voices.counts.timing,undefined);
  stream.close();
  await assert.rejects(replayVoices({...env,VOICE_TEST_WORD_TIMING:'volc'}),/native word timing/);
});

test('H5 forwards only the selected device probe, not ASR internals or a test-only flag',()=>{
  assert.deepEqual(probeOptions(),{});
  assert.deepEqual(probeOptions({timing:true,pairedVoiceProbe:false}),{});
  assert.deepEqual(probeOptions({timing:false,createAsr(){},pairedVoiceProbe:true}),{pairedVoiceProbe:true});
});

test('the paired device probe must reach the browser on the assisted route',()=>{
  const enabled={pairedVoiceProbe:true};
  const on={localSpeechYield:'pause',pairedVoiceProbe:true};
  const off={localSpeechYield:'pause'};
  assert.equal(verifyProbe(enabled,on,true),true);
  assert.equal(verifyProbe({},off,false),false);
  assert.equal(verifyProbe(enabled,{localSpeechYield:'duck'},false),false);
  assert.throws(()=>verifyProbe(enabled,off,false),/probe/);
  assert.throws(()=>verifyProbe(enabled,on,false),/probe/);
  assert.throws(()=>verifyProbe(enabled,on,undefined),/probe/);
  assert.throws(()=>verifyProbe({},on,true),/probe/);
  assert.throws(()=>verifyProbe({},off,true),/probe/);
});

test('the replay observes a successful reservation with its normal entry query, local only',()=>{
  const origin='https://voice.example';
  const matches=(url,status=200)=>sessionResponse({url:()=>url,status:()=>status},origin);
  assert.equal(matches(origin+'/api/session?entry=test'),true);
  assert.equal(matches(origin+'/api/session'),true);
  assert.equal(matches(origin+'/api/session/close'),false);
  assert.equal(matches(origin+'/api/session',409),false);
  assert.equal(matches('https://other.example/api/session?entry=test'),false);
});

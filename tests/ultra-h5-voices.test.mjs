import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {replayVoices} from '../scripts/candidate/ultra-h5-voices.mjs';
import {VolcAsrStream} from '../lab/volc-speaker/volc-asr.mjs';
import {QWEN_STREAMING, QwenAsrStream} from '../lab/realtime-direct-tools/qwen-asr.mjs';

test('replay selects the same single recognizer as the service and reports only configured models and transport counts',async t=>{
  const env={VOLCENGINE_ASR_API_KEY:'fixture',VOLCENGINE_REALTIME_API_KEY:'fixture'};
  const original=await replayVoices(env);
  assert.ok(original.createAsr({}) instanceof VolcAsrStream);
  assert.equal(original.speech3,undefined);
  const cfg={...env,VOICE_ULTRA_ASR:QWEN_STREAMING,VOICE_ULTRA_TTS:'doubao-seed-tts-3.0'};
  await assert.rejects(replayVoices(cfg),/Missing test configuration/);
  const dir=await mkdtemp(join(tmpdir(),'replay-voice-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  cfg.VOICE_QWEN_ASR_CONFIG=join(dir,'settings');
  await writeFile(cfg.VOICE_QWEN_ASR_CONFIG,JSON.stringify({
    host:'ws-fixture.ap-southeast-1.maas.aliyuncs.com',apiKey:'private-test-fixture'}));
  delete cfg.VOLCENGINE_ASR_API_KEY;
  const v=await replayVoices(cfg);
  assert.ok(v.createAsr({}) instanceof QwenAsrStream);
  assert.equal(typeof v.speech3.forVoice,'function');
  const model='qwen3.8-livetranslate-flash-realtime';
  const live=await replayVoices({...cfg,VOICE_ULTRA_ASR:model});
  assert.equal(live.models.asrModel,model);
  assert.equal(live.createAsr({}).model,model);
  assert.deepEqual(v.models,{asrModel:QWEN_STREAMING,ttsModel:'doubao-seed-tts-3.0'});
  for(const e of [{stage:'ultra-asr-qwen',kind:'started'},{stage:'ultra-asr-qwen',kind:'usage'},
    {stage:'ultra-tts-seed3',transport:'http'},{stage:'ultra-tts-seed3',transport:'ws'},
    {stage:'ultra-tts-legacy'}])v.diagnostic({...e,message:'fixture'});
  assert.deepEqual(v.counts,{qwenStarted:1,seed3:2,seed3Http:1,legacy:1});
  await assert.rejects(replayVoices({...cfg,VOICE_ULTRA_TTS:'bad'}),/Missing test configuration/);
  await assert.rejects(replayVoices({...env,VOICE_ULTRA_ASR:'bad'}),/Missing test configuration/);
});

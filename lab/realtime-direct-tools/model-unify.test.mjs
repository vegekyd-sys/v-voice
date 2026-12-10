// What used to fork by a model's name, now asked of its traits (docs/research/model-unify-20261211): each test sets
// the old rule (as it was written, by name) beside the trait that replaced it, for every model, so a trait table edit
// that changes a model's behaviour shows here. Every line of text is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {MODEL_TRAITS,RELAY_MODELS,modelTraits,traitsWithTrials} from './capabilities.mjs';

test('F10 the page\'s playback buffer and greeting hold: the old rule by name, now the downlink and greetingHold traits',()=>{
  const before=provider=>{const realtimeVoice=provider==='gpt-live-11';const startBufferMs=provider==='grok'?400:realtimeVoice?320:120;
    return {startBufferMs,bufferGrowMs:realtimeVoice?120:0,bufferMaxMs:realtimeVoice?680:startBufferMs,greetingHeld:provider==='grok'};};
  const after=provider=>{const downlink=modelTraits(provider).downlink??{};const startBufferMs=downlink.startMs??120;
    return {startBufferMs,bufferGrowMs:downlink.growMs??0,bufferMaxMs:downlink.maxMs??startBufferMs,greetingHeld:modelTraits(provider).greetingHold===true};};
  for(const provider of [...RELAY_MODELS,'gpt-live','unknown'])assert.deepEqual(after(provider),before(provider),provider);
});

test('F10 the models a room device\'s microphone takes: the two lists by name, now the deviceInput trait',async()=>{
  const {DEVICE_MODELS}=await import('./device-endpoint.mjs');
  assert.deepEqual(DEVICE_MODELS,['seeduplex','grok']);
  const {tvArraySupportsModel}=await import('../gpt-live-h5/tv-array-capture.mjs');
  for(const model of [...RELAY_MODELS,'gpt-live'])assert.equal(tvArraySupportsModel(model),['seeduplex','grok'].includes(model),model);
});

test('F7 GPT Live\'s lesson scripts: no longer a name check in session.mjs but the trial gpt-live-scripted-lessons',()=>{
  assert.equal(modelTraits('gpt-live-11').explains,'speech');
  const traits=traitsWithTrials(['gpt-live-scripted-lessons']);
  assert.equal(traits('gpt-live-11').explains,'lesson');
  // Everything else of GPT Live's, and every other model, as before.
  assert.deepEqual({...traits('gpt-live-11'),explains:'speech'},{...modelTraits('gpt-live-11')});
  for(const model of RELAY_MODELS.filter(model=>model!=='gpt-live-11'))assert.equal(traits(model),modelTraits(model),model);
});

test('F11 whether a model sees the camera has one source: its directVision trait (the model list no longer says it too)',async()=>{
  const {DIRECT_MODELS}=await import('./session.mjs');
  for(const model of DIRECT_MODELS)assert.equal('directVision' in model,false,model.id);
  // As the list said before: SeedRealtime and Gemini 4 Live.
  assert.deepEqual(Object.keys(MODEL_TRAITS).filter(model=>MODEL_TRAITS[model].directVision),['seedrealtime','gemini-4-live']);
});

test('F16 speaker routing in front of the model: the old SeedDuplex-only check, now the speakerRouting trait',()=>{
  for(const model of [...RELAY_MODELS,'gpt-live'])assert.equal(modelTraits(model).speakerRouting===true,model==='seeduplex',model);
});

test('F4 where V\'s cut speech is picked up: the three copies of "back to the sentence start", now one, give the same place',async()=>{
  const {sentenceStart}=await import('./playback-position.mjs');
  const old=(chars,at)=>{let i=Math.max(0,Math.min(chars.length,at));while(i>0&&!/[。！？!?；;\n]/u.test(chars[i-1]))i--;return i;};
  const pieces=['灯塔','亮了。','小船！','到岸了？','ok!','慢慢地；','一\n','  ','好'];
  let seed=7;const rand=n=>(seed=(seed*1103515245+12345)%2147483648)%n;
  for(let k=0;k<500;k++){const chars=Array.from(Array.from({length:rand(12)},()=>pieces[rand(pieces.length)]).join(''));
    for(const at of [-3,0,1,rand(chars.length+1),chars.length,chars.length+4,2.5])assert.equal(sentenceStart(chars,Math.floor(at)),old(chars,Math.floor(at)),JSON.stringify([chars.join(''),at]));}
});

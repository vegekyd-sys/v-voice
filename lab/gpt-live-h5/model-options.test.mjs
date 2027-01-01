import test from 'node:test';
import assert from 'node:assert/strict';
import {phoneModelOptions} from './model-options.mjs';
const ordinary=[{id:'gpt-live',available:true},{id:'seeduplex',available:true}];
test('omitted Grok preference falls back to the advertised default without rebuilding the directory',()=>{
 const status={models:ordinary,defaultModel:'seeduplex'};
 assert.deepEqual(phoneModelOptions(status,'grok'),{models:ordinary,model:'seeduplex'});
 assert.equal(phoneModelOptions({models:ordinary},'grok').model,'seeduplex');
});
test('explicit test catalog keeps Grok selectable and visitors never inherit GPT fallback',()=>{
 const models=[...ordinary,{id:'grok',available:true,voices:[{id:'iris'}]}];
 assert.equal(phoneModelOptions({models,defaultModel:'grok'},'seeduplex').model,'grok');
 assert.equal(phoneModelOptions({models,unidentified:true},'grok').models.some(m=>m.id==='gpt-live'),false);
 assert.deepEqual(phoneModelOptions({models:[]},'grok'),{models:[],model:null});
});
test('GPT Live 1.1 is selectable only when the service advertises it',()=>{
 const models=[...ordinary,{id:'gpt-live-11',available:true}];
 assert.equal(phoneModelOptions({models,defaultModel:'gpt-live-11'},'seeduplex').model,'gpt-live-11');
 assert.equal(phoneModelOptions({models},'gpt-live-11').model,'gpt-live-11');
 assert.equal(phoneModelOptions({models:ordinary},'gpt-live-11').model,'seeduplex');
 assert.equal(phoneModelOptions({models:[{id:'gpt-live-11',available:false},{id:'seeduplex',available:true}]},'gpt-live-11').model,'seeduplex');
});

test('X is opt-in on an eligible personal entry, never a replacement for default Ultra',()=>{
 const models=['ultra','x'].map(id=>({id,optIn:true,available:true,nativeTransport:'gateway-relay'}));
 const status={defaultModel:'ultra',models};
 assert.equal(phoneModelOptions(status,'x').model,'ultra');
 assert.equal(phoneModelOptions({models:models.slice(1)},'x').model,null);
 assert.equal(phoneModelOptions(status,'ultra','x').model,'x');
 assert.equal(phoneModelOptions({...status,unidentified:true},'ultra','x').model,'ultra');
 assert.equal(phoneModelOptions({...status,models:models.slice(0,1)},'x','x').model,'ultra');
 assert.equal(phoneModelOptions({...status,models:[models[0],{...models[1],available:false}]},'x','x').model,'ultra');
});

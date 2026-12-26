import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {join} from 'node:path';
import {broker} from '../cloud/nexus-broker.mjs';
import {nexusRoute,nexusEndpoint,nexusModel} from '../cloud/nexus.mjs';

test('Cloud uses the pinned subscription adapter, no key or alternative provider on the wire',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexus-'));
  const env={VOICE_CLOUD_NEXUS_SOCKET:join(dir,'chat')};
  assert.throws(()=>nexusRoute({OPENROUTER_API_KEY:'never'}));
  assert.throws(()=>nexusRoute({...env,OPENROUTER_API_KEY:'never'}));
  assert.throws(()=>broker({endpoint:'https://wrong.invalid'}));
  const calls=[];
  const server=broker({modelId:nexusModel,endpoint:nexusEndpoint,
    nexusFetch:async(url,init)=>{
      calls.push({url,...init});
      return new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n' +
        'data: {"usage":{"prompt_tokens":32,"completion_tokens":1}}\ndata: [DONE]\n');
    }});
  server.listen(env.VOICE_CLOUD_NEXUS_SOCKET);
  await once(server,'listening');
  t.after(()=>{server.close();rmSync(dir,{recursive:true,force:true});});
  const route=nexusRoute(env);
  for(const disposition of [false,true]){
    const out=[];
    for await(const part of route.chat({messages:[{role:'user',content:'hi'}],disposition}))out.push(part);
    assert.equal(out[0].text,'好');
    assert.equal(out[1].usage.prompt_tokens,32);
    const request=calls.at(-1);
    assert.equal(request.url,nexusEndpoint);
    assert.deepEqual(request.headers,{'content-type':'application/json'});
    assert.equal(request.redirect,'error');
    const body=JSON.parse(request.body);
    assert.equal(body.model,nexusModel);
    assert.equal(body.provider,undefined);
    assert.equal(body.reasoning_effort,disposition?'none':'low');
  }
  assert.equal(calls.length,2);
});

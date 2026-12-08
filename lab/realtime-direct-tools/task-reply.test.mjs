import test from 'node:test';
import assert from 'node:assert/strict';
import {createTaskReplyWriter} from './task-reply.mjs';

// Made-up words only.
test('the line is what the model wrote from the call, its first line only, unquoted', async () => {
  let seen=null;
  const write=createTaskReplyWriter({complete:async function*({messages}){seen=messages;yield '「（模型写的一句）」\n解释';}});
  assert.equal(await write({request:'这几周出了多少',said:'记录里是一百多',dialogue:'来电者：这几周出了多少'}),'（模型写的一句）');
  assert.match(seen[0].content,/不能说已经查到/u);assert.match(seen[1].content,/一百多/u);
});
test('a slow, failed or rambling model says nothing', async () => {
  assert.equal(createTaskReplyWriter({}),null);
  const slow=createTaskReplyWriter({timeoutMs:20,complete:async function*({signal}){await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted'))));}});
  assert.equal(await slow({request:'x'}),'');
  assert.equal(await createTaskReplyWriter({complete:async function*(){throw Error('down');}})({request:'x'}),'');
  assert.equal(await createTaskReplyWriter({complete:async function*(){yield '很'.repeat(41);}})({request:'x'}),'');
});

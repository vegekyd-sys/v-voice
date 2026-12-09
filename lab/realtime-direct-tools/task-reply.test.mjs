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
test('a first hand-on is given what happens after the call, and may run longer to say it (12-08)', async () => {
  let seen=null;
  const write=createTaskReplyWriter({complete:async function*({messages}){seen=messages;yield '很'.repeat(60);}});
  assert.equal(await write({request:'查一下进展',after:'（交接后的情况）'}),'很'.repeat(60));
  assert.match(seen[0].content,/不用在电话上干等/u);assert.equal(JSON.parse(seen[1].content).after,'（交接后的情况）');
  assert.equal(await createTaskReplyWriter({complete:async function*(){yield '很'.repeat(71);}})({request:'x',after:'y'}),'');
});
// Candidate call 86d4b442 (12/09): asked to check, the voice model called nothing and said the check had come back.
test('when V said it had checked but nothing was looked up, the line owns up before going to check', async () => {
  let seen=null;
  const write=createTaskReplyWriter({complete:async function*({messages}){seen=messages;yield '（模型写的一句）';}});
  await write({request:'核对一下',said:'核对结果出来了，之后没有新发布。',dialogue:'来电者：核对一下'});
  assert.match(seen[0].content,/这一轮其实什么都没查，这句话先老实改口/u);
});
